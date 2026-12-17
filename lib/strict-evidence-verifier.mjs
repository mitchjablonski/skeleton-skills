// #78 C10/C16: host-side verifier for signed RuntimeEvidence (wired into nothing).
//
// Contract agreed on #76 (comments 7756822202, 7757209025, 7757258022). It is
// for the outside host only: there is no in-boundary endpoint, and status
// inside the boundary stays advice. Strict stays unverified.
//
// Pure: no file, environment or workspace reads, and no state. Every
// expectation is passed in, and the caller owns all of these duties:
// - pin publicKey, projectId, sessionId and launchGeneration outside the
//   workspace, and mint a new generation at every launch and restart;
// - keep one outstanding challenge, and consume it BEFORE calling this, so a
//   failed attempt uses it up too;
// - keep the accepted-sequence floor (0 for a new generation) and advance it to
//   the returned sequence only after this returns. Nothing here advances it.
//   Losing the floor invalidates the generation;
// - issue no more challenges for a generation once it has accepted `ended`;
// - refuse a serialized envelope over MAX_EVIDENCE_ENVELOPE_BYTES, or one with
//   duplicate keys, before parsing it. This function sees only the parsed object.
// A signed record proves origin and freshness at one instant, not liveness.

import { KeyObject, verify } from "node:crypto";
import { canonicalAnchorJson } from "./strict-anchor-head.mjs";
import { EVIDENCE_REASONS, MAX_EVIDENCE_AGE_MS, MAX_EVIDENCE_LIFETIME_MS } from "./strict-status.mjs";

export const EVIDENCE_FORMAT = "skel/strict-runtime-evidence/v1";
export const MAX_EVIDENCE_PAYLOAD_BYTES = 4096;
export const MAX_EVIDENCE_ENVELOPE_BYTES = 8192;
/** Every refusal is one of these, as `error.code`. Neither code nor message carries input. */
export const EVIDENCE_ERROR_CODES = Object.freeze([
  "expectations-invalid", "envelope-invalid", "envelope-size", "payload-size", "signature-invalid", "payload-invalid",
  "generation-mismatch", "project-mismatch", "session-mismatch", "challenge-mismatch", "sequence-replayed",
  "time-invalid", "evidence-expired", "observed-before-challenge",
]);

const DOMAIN = Buffer.from(`${EVIDENCE_FORMAT}\0`, "utf8");
const ENVELOPE_OVERHEAD = '{"payload":"","signature":""}'.length;
const COMMON = ["format", "kind", "projectId", "sessionId", "launchGeneration", "sequence", "challenge", "observedAt", "expiresAt"];
const KEYS = new Map([
  ["active", [...COMMON, "enforcementProfile", "revision"]],
  ["unverified", [...COMMON, "reason"]],
  ["ended", COMMON],
  ["unsupported", COMMON],
]);
const EXPECTED = ["publicKey", "projectId", "sessionId", "launchGeneration", "challenge", "issuedAt", "floor", "now"];

// Frozen, so a Proxy trap can't catch a nested refusal, rewrite it and throw it
// back. Only errors made here count as refusals, so it can't build its own either.
const issued = new WeakSet();
const refusal = (code) => {
  const error = Object.freeze(Object.assign(new Error(`strict evidence refused: ${code}`), { code }));
  issued.add(error);
  return error;
};
const need = (ok, code) => { if (!ok) throw refusal(code); };
// Whatever else throws inside (a Proxy trap, a decoder) becomes the fixed code.
const guarded = (code, run) => {
  try { return run(); } catch (error) { throw issued.has(error) ? error : refusal(code); }
};

const hex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const label = (v) => typeof v === "string" && v.trim() !== "" && Buffer.byteLength(v, "utf8") <= 256 && !/[\p{Cc}\p{Cs}]/u.test(v);
const millis = (v) => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return !Number.isNaN(ms) && new Date(ms).toISOString() === v ? ms : NaN;
};
// Own data properties only, each read once: no getter or prototype is consulted.
const ownValue = (obj, key) => {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  return d && Object.hasOwn(d, "value") ? d.value : undefined;
};
// Canonical padded standard base64, or null.
const decode = (text) => {
  const bytes = Buffer.from(text, "base64");
  return bytes.length > 0 && bytes.toString("base64") === text ? bytes : null;
};

function readExpectations(options) {
  const want = Object.fromEntries(EXPECTED.map((key) => [key, ownValue(options, key)]));
  const { publicKey } = want;
  need(publicKey instanceof KeyObject && publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519", "expectations-invalid");
  need(label(want.projectId) && label(want.sessionId) && hex64(want.launchGeneration) && hex64(want.challenge), "expectations-invalid");
  need(count(want.issuedAt) && count(want.floor) && count(want.now), "expectations-invalid");
  return want;
}

function readEnvelope(envelope) {
  need(envelope !== null && typeof envelope === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(envelope)), "envelope-invalid");
  need(Reflect.ownKeys(envelope).length === 2, "envelope-invalid");
  const payload = ownValue(envelope, "payload"), signature = ownValue(envelope, "signature");
  need(typeof payload === "string" && typeof signature === "string", "envelope-invalid");
  need(payload.length + signature.length + ENVELOPE_OVERHEAD <= MAX_EVIDENCE_ENVELOPE_BYTES, "envelope-size");
  const bytes = decode(payload), sig = decode(signature);
  need(bytes && sig && sig.length === 64, "envelope-invalid");
  need(bytes.length <= MAX_EVIDENCE_PAYLOAD_BYTES, "payload-size");
  return { bytes, sig };
}

function parseCanonical(bytes) {
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  // Re-encoding catches duplicate keys, key order, whitespace, escapes, a BOM and 1.0 or -0.
  need(raw !== null && typeof raw === "object" && Buffer.from(canonicalAnchorJson(raw), "utf8").equals(bytes), "payload-invalid");
  return raw;
}

function parsePayload(bytes) {
  const raw = parseCanonical(bytes);
  const keys = KEYS.get(raw.kind);
  need(keys && Object.keys(raw).length === keys.length && keys.every((key) => Object.hasOwn(raw, key)), "payload-invalid");
  need(raw.format === EVIDENCE_FORMAT && label(raw.projectId) && label(raw.sessionId), "payload-invalid");
  need(hex64(raw.launchGeneration) && hex64(raw.challenge) && count(raw.sequence) && raw.sequence >= 1, "payload-invalid");
  if (raw.kind === "active") need(label(raw.enforcementProfile) && count(raw.revision), "payload-invalid");
  if (raw.kind === "unverified") need(EVIDENCE_REASONS.includes(raw.reason), "payload-invalid");
  return raw;
}

// For the channel frame codec (strict-evidence-frame.mjs), so both apply one set of rules.
export { decode as decodeCanonicalBase64, hex64 as isHex64, label as isEvidenceId, parseCanonical as parseCanonicalJson, readEnvelope as readEvidenceEnvelope };

/**
 * Verify one signed envelope `{ payload, signature }` against the host's own
 * expectations `{ publicKey, projectId, sessionId, launchGeneration,
 * challenge, issuedAt, floor, now }` (issuedAt and now in epoch ms).
 *
 * Returns the frozen payload, which classifyEvidence accepts as it is, or
 * throws an Error whose `code` is in EVIDENCE_ERROR_CODES. It throws the same
 * way for every kind: classifyEvidence doesn't know about the generation and
 * binds nothing but `active`, so a mismatch must never reach it. The signature
 * is checked over the exact payload bytes before they are parsed.
 */
export function verifyRuntimeEvidence(envelope, options) {
  const want = guarded("expectations-invalid", () => readExpectations(options));
  const { bytes, sig } = guarded("envelope-invalid", () => readEnvelope(envelope));
  need(guarded("signature-invalid", () => verify(null, Buffer.concat([DOMAIN, bytes]), want.publicKey, sig)), "signature-invalid");
  const payload = guarded("payload-invalid", () => parsePayload(bytes));
  need(payload.launchGeneration === want.launchGeneration, "generation-mismatch");
  need(payload.projectId === want.projectId, "project-mismatch");
  need(payload.sessionId === want.sessionId, "session-mismatch");
  need(payload.challenge === want.challenge, "challenge-mismatch");
  need(payload.sequence > want.floor, "sequence-replayed");
  const observed = millis(payload.observedAt), expires = millis(payload.expiresAt);
  // The limits classifyEvidence applies to `active`, applied here to every kind.
  need(observed < expires && expires - observed <= MAX_EVIDENCE_LIFETIME_MS && observed <= want.now, "time-invalid");
  need(want.now < expires && want.now - observed <= MAX_EVIDENCE_AGE_MS, "evidence-expired");
  need(observed >= want.issuedAt, "observed-before-challenge");
  return Object.freeze(payload);
}
