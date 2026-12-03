// Contract validation only. No I/O, credentials, authentication, state writes,
// listener, or production integration. Valid JSON is never transition authority.

export const STRICT_PROTOCOL_VERSION = 1;
// V1 remains disabled prototype compatibility. Future strict launchers must
// require V2; accepting a V1 envelope is never evidence of exact capture binding.
export const STRICT_EXACT_CAPTURE_PROTOCOL_VERSION = 2;
export const STRICT_ACTIONS = Object.freeze(["approve", "reshape", "finalize"]);
export const STRICT_REJECTIONS = Object.freeze([
  "stale-review", "revision-conflict", "invalid-transition",
  "unauthorized-channel", "session-ended", "unavailable", "request-reused",
]);
// Invisible, format, separator, surrogate, combining and default-ignorable
// code points that trusted UI surfaces must escape so text can't hide or fake content.
export const STRICT_HIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{M}\p{Default_Ignorable_Code_Point}]/u;

// Read data properties only: validation must not invoke untrusted accessors.
function record(value, fields) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== fields.length || keys.some(k => !fields.includes(k))) return null;
    const out = Object.create(null);
    for (const key of fields) {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !("value" in d) || !d.enumerable) return null;
      out[key] = d.value;
    }
    return out;
  } catch { return null; }
}

// Opaque identifiers, never paths, URLs, shell commands or secrets. The authority
// assigns canonical project/session IDs; the browser must not invent them.
const id = v => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(v);
const revision = v => Number.isSafeInteger(v) && v >= 0;
const digest = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const protocolOf = v => v.protocolVersion === 2 ? 2 : 1;
const binding = v => id(v.projectId) && id(v.sessionId) && id(v.reviewRoundId);
const copy = v => Object.freeze({ ...v });

/** Return a frozen validated copy, or null. This does not authenticate its source. */
export function parseStrictIntent(value) {
  const names = ["protocolVersion", "requestId", "action", "projectId",
    "sessionId", "reviewRoundId", "reviewVersion", "expectedRevision"];
  const v = record(value, names) ?? record(value, [...names, "captureVersion"]);
  return v && [1, 2].includes(v.protocolVersion)
    && (v.protocolVersion === 2 ? digest(v.reviewVersion) && digest(v.captureVersion) : !Object.hasOwn(v, "captureVersion"))
    && id(v.requestId) && (STRICT_ACTIONS.includes(v.action) || (v.protocolVersion === 2 && v.action === "recapture"))
    && binding(v) && id(v.reviewVersion) && revision(v.expectedRevision)
    ? copy(v) : null;
}

/** Public non-capability state. Read it from the human authority for decisions. */
export function parseAuthorityState(value) {
  const names = ["projectId", "sessionId", "reviewRoundId", "phase", "reviewVersion", "approvedVersion", "revision"];
  const v = record(value, names) ?? record(value, [...names, "protocolVersion", "captureVersion", "approvedCaptureVersion"]);
  if (!v || !binding(v) || !id(v.reviewVersion) || !revision(v.revision)) return null;
  if (Object.hasOwn(v, "protocolVersion") && (v.protocolVersion !== 2 || !digest(v.reviewVersion) || !digest(v.captureVersion))) return null;
  if (v.phase === "skeleton") {
    if (v.approvedVersion !== null || (protocolOf(v) === 2 && v.approvedCaptureVersion !== null)) return null;
  } else if (v.phase === "fill" || v.phase === "finalized") {
    if (!id(v.approvedVersion)) return null;
    if (protocolOf(v) === 2 && (!digest(v.approvedVersion) || !digest(v.approvedCaptureVersion))) return null;
  } else return null;
  return copy(v);
}

/** Committed replies echo the actual committed intent, not browser expectations. */
export function parseStrictResult(value) {
  // Probe kind without invoking an accessor, then validate the entire envelope.
  let kind;
  try { kind = Object.getOwnPropertyDescriptor(value, "kind")?.value; } catch { return null; }
  if (kind === "recaptured") {
    const v = record(value, ["kind", "requestId", "action", "protocolVersion", "reviewVersion", "captureVersion", "revision", "changed"]);
    return v && v.kind === "recaptured" && v.action === "recapture" && v.protocolVersion === 2
      && id(v.requestId) && digest(v.reviewVersion) && digest(v.captureVersion)
      && revision(v.revision) && typeof v.changed === "boolean" && (!v.changed || v.revision > 0) ? copy(v) : null;
  }
  if (kind === "committed") {
    const names = ["kind", "requestId", "action", "reviewVersion", "revision"];
    const v = record(value, names) ?? record(value, [...names, "protocolVersion", "captureVersion"]);
    return v && v.kind === "committed" && id(v.requestId) && STRICT_ACTIONS.includes(v.action) && id(v.reviewVersion)
      && (!Object.hasOwn(v, "protocolVersion") || (v.protocolVersion === 2 && digest(v.reviewVersion) && digest(v.captureVersion)))
      && revision(v.revision) && v.revision > 0 ? copy(v) : null;
  }
  if (kind === "rejected") {
    // Transport failures may not know a request ID. Unknown outcomes remain
    // unavailable, not proof the writer did nothing. Retry uses the same ID.
    const v = record(value, ["kind", "code", "requestId"])
      ?? record(value, ["kind", "code"]);
    return v && v.kind === "rejected" && STRICT_REJECTIONS.includes(v.code)
      && (!Object.hasOwn(v, "requestId") || id(v.requestId)) ? copy(v) : null;
  }
  return null;
}

/** Stable deduplication key material; writer must store this with the result. */
export function strictIntentIdentity(value) {
  const v = parseStrictIntent(value);
  if (!v) return null;
  return JSON.stringify([v.protocolVersion, v.requestId, v.action, v.projectId,
    v.sessionId, v.reviewRoundId, v.reviewVersion, v.expectedRevision, ...(protocolOf(v) === 2 ? [v.captureVersion] : [])]);
}

/** Pure preconditions, NOT authorization. Call only after private-channel auth.
 * The writer must also verify content and atomically compare/commit revision.
 */
export function strictIntentConflict(state, intent) {
  const s = parseAuthorityState(state), i = parseStrictIntent(intent);
  if (!s || !i) return "invalid-transition";
  if (protocolOf(s) !== protocolOf(i)) return "invalid-transition";
  if (s.projectId !== i.projectId || s.sessionId !== i.sessionId) return "unauthorized-channel";
  if (s.reviewRoundId !== i.reviewRoundId) return "stale-review";
  if (s.revision !== i.expectedRevision) return "revision-conflict";
  if (s.revision === Number.MAX_SAFE_INTEGER) return "invalid-transition";
  const selected = i.action === "approve" || i.action === "recapture";
  const version = selected ? s.reviewVersion : s.approvedVersion;
  if (version !== i.reviewVersion) return "stale-review";
  if (i.protocolVersion === 2 && (selected ? s.captureVersion : s.approvedCaptureVersion) !== i.captureVersion) return "stale-review";
  if (selected ? s.phase !== "skeleton" : s.phase !== "fill") return "invalid-transition";
  return null;
}
