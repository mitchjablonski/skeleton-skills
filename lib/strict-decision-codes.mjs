// #77: decision codes on the protected page, PROTOTYPE for the H3 proposal in
// docs/strict-human-channel.md (not adopted). Browser-safe: imports nothing.
//
// The authority (#76, Sol) will derive codes from a private round key and
// verify them in one serialized step. This module never derives, verifies or
// stores codes. It only checks that codes the host sent are well formed and
// bound to the capture this tab renders: approve to the selected pair, and
// reshape to the approved pair, which in fill must be the selected (rendered)
// pair too. So the page never shows a code beside bytes it isn't showing. Codes are typed by the human into the
// launcher control window: no production launcher exists, only the opt-in
// WSLg operator witness (test/live). No code is ever sent from the page.

const freeze = Object.freeze;

/** Fixed banner printed in the terminal tab that started the launcher. */
export const CONTROL_BANNER = "SKELETON STRICT CONTROL";
// The page names the control terminal by the banner it prints, not by a title.
// A banner or tab title can be written by anything on that terminal, so the
// copy never says either one proves which tab it is (sts-sj8i).
export const CONTROL_TAB = `the terminal tab showing the ${CONTROL_BANNER} banner`;
/** Capture characters shown for a human comparison, on the page and in the control terminal (sts-tij9). */
export const CAPTURE_PREFIX_LENGTH = 12;
/** The shown capture prefix: the same text on the page's status line and in the terminal's comparison prompt. */
export function capturePrefix(captureVersion) {
  return `${String(captureVersion).slice(0, CAPTURE_PREFIX_LENGTH)}…`;
}
// 8 Crockford base32 characters in two groups of four.
export const DECISION_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
// Actions a code may be offered for, by page phase. Finalize is out of v1.
export const CODE_ACTIONS_BY_PHASE = freeze({ scaffold: freeze(["approve"]), fill: freeze(["reshape"]), done: freeze([]) });
const ENTRY_KEYS = freeze(["code", "revision", "reviewVersion", "captureVersion"]);

function exact(value, names) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== names.length || keys.some((k) => !names.includes(k))) return null;
    const out = {};
    for (const k of names) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (!d || !d.enumerable || !("value" in d)) return null;
      out[k] = d.value;
    }
    return out;
  } catch { return null; }
}

/**
 * Check host-sent codes against an already parsed view model (from
 * parseStrictCaptureViewModel). Returns a frozen { approve?, reshape? } where
 * each entry is { code, revision, reviewVersion, captureVersion }, or null.
 * Rules: only actions allowed in the page phase; approve binds the selected
 * pair and is never offered while the binding says notes are pending; reshape
 * binds the approved pair and only when the rendered (selected) pair is that
 * approved pair; every entry names the same revision.
 */
export function parseDecisionCodes(raw, model) {
  if (!model || !model.binding) return null;
  const b = model.binding;
  const allowed = CODE_ACTIONS_BY_PHASE[b.phase];
  if (!allowed) return null;
  let keys;
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) return null;
    keys = Reflect.ownKeys(raw);
  } catch { return null; }
  if (keys.some((k) => !allowed.includes(k))) return null;
  const out = {};
  let revision = null;
  for (const action of keys) {
    const e = exact(Object.getOwnPropertyDescriptor(raw, action)?.value, ENTRY_KEYS);
    if (!e || typeof e.code !== "string" || !DECISION_CODE_RE.test(e.code)) return null;
    if (!Number.isSafeInteger(e.revision) || e.revision < 0) return null;
    if (revision !== null && e.revision !== revision) return null;
    revision = e.revision;
    const [rv, cv] = action === "approve" ? [b.reviewVersion, b.captureVersion] : [b.approvedVersion, b.approvedCaptureVersion];
    if (e.reviewVersion !== rv || e.captureVersion !== cv) return null;
    if (action === "approve" && b.pendingNotes) return null;
    if (action === "reshape" && (b.reviewVersion !== b.approvedVersion || b.captureVersion !== b.approvedCaptureVersion)) return null;
    out[action] = freeze(e);
  }
  return freeze(out);
}

/** The control-window command text for an entry, e.g. "approve K7M2-QX9D". */
export const commandFor = (action, entry) => `${action} ${entry.code}`;
/** The short binding shown beside a code; reshape names the approved pair. */
export const bindingLine = (entry, action = "approve") => {
  const a = action === "reshape" ? "approved " : "";
  return `${a}shape ${capturePrefix(entry.reviewVersion)} · ${a}capture ${capturePrefix(entry.captureVersion)} · revision ${entry.revision}`;
};

// sts-p09u: a lost historical outcome (docs/strict-decision-page.md, R3 and
// R6). The provider can report that an earlier decision's outcome can't be
// known: its record is missing or unreadable, the store reports the outcome
// as unknown, or history names a request the store no longer holds. The page
// then shows current state with no decision code, and never says the earlier
// decision was approved, reshaped or refused. There is no "settled" form:
// any outcome field at all means unknown, and an unrecognized reason still
// gets the unknown state (fail closed).
export const LOST_OUTCOME_REASONS = freeze(["record-unreadable", "outcome-unknown", "request-missing"]);
/** undefined when the provider reported nothing; otherwise a frozen { state: "unknown", reason }. */
export function parseLostOutcome(raw) {
  if (raw === undefined) return undefined;
  const e = exact(raw, ["state", "reason"]);
  const reason = e && e.state === "unknown" && LOST_OUTCOME_REASONS.includes(e.reason) ? e.reason : "unrecognized";
  return freeze({ state: "unknown", reason });
}
const LOST_LEAD = "An earlier decision's outcome is unknown. This page can't tell whether it was recorded, so it shows no decision code, and the capture below is the current state, which doesn't settle that outcome.";
const LOST_NEXT = freeze({
  "outcome-unknown": `Don't type a code again. In ${CONTROL_TAB}, type status to see the service's state. If it says an earlier request's outcome is unknown, type retry to ask for the original answer.`,
  "request-missing": `The service no longer holds that request, so its original answer can't be asked for again. Don't type a code again. In ${CONTROL_TAB}, type status to see the current state.`,
  "record-unreadable": "The strict record for this project can't be read, so every decision is refused, in this session and new ones, until the record is recovered outside this session. Don't edit or delete .skeleton/ to work around it.",
  unrecognized: `Don't type a code again. In ${CONTROL_TAB}, type status to see the service's state.`,
});
/** The page's copy for a lost outcome: what is unknown, then the safe next step. */
export function lostOutcomeCopy(outcome) {
  return `${LOST_LEAD} ${LOST_NEXT[outcome?.reason] ?? LOST_NEXT.unrecognized}`;
}
