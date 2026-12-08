// #99/X11: anchor verification and enrollment decisions (MOCK-ONLY, wired into nothing).
//
// Pure decision tables from docs/strict-anti-rollback.md "Verification" and
// "Enrollment", over the heads in lib/strict-anchor-head.mjs. The caller looks
// up the anchor entries and reads the store; this module only decides. It
// performs no I/O, takes no locks and proves no durability: a "roll-forward"
// or "resume-enrollment" decision obliges the caller to run the design's
// durable steps (pin under the store lock, sync, re-check under the anchor
// lock) before writing anything. Anchor location, cadence (D3) and re-anchor
// confirmation (D4) are not here. Strict stays unverified.

import { ANCHOR_HEAD_KINDS, anchorHeadOf, compareAnchorHead, parseAnchorHead, serializeAnchorHead } from "./strict-anchor-head.mjs";

export const ANCHOR_REFUSAL_CODES = Object.freeze([
  "rollback-detected", "anchor-missing", "instance-retired", "store-missing", "store-invalid", "enrollment-pending",
  "context-live",
]);
const HEX64 = /^[0-9a-f]{64}$/;

function refuse(code, reason = null) { return Object.freeze({ action: "refuse", code, reason }); }
function tokenOf(value, what) {
  if (typeof value !== "string" || !HEX64.test(value)) throw Error(`invalid ${what} enrollment token`);
  return value;
}
function instanceIdOf(value, what) {
  if (typeof value !== "string" || !HEX64.test(value)) throw Error(`invalid ${what} instance ID`);
  return value;
}
// Stored entries carry canonical head text; in-memory heads are re-validated
// by compareAnchorHead itself.
function parseHead(head, kind) {
  const parsed = typeof head === "string" ? parseAnchorHead(head) : head;
  if (parsed === null || typeof parsed !== "object" || parsed.kind !== kind) throw Error("anchor entry kind mismatch");
  return parsed;
}

/** True when a head is the store's initial point (nothing appended, no state). */
export function isInitialAnchorHead(head) {
  const counts = Object.values(head.prefixes).every(prefix => prefix.count === 0);
  const s = head.state;
  switch (head.kind) {
    case "human": return counts && s.finalOutput === null;
    case "authority": return counts;
    case "stop": return counts && s.highestGeneration === 0;
    case "journal": return counts && s.pending === null;
    default: return false;
  }
}

function initialHeadText(value) {
  if (!isInitialAnchorHead(parseAnchorHead(value))) throw Error("pending enrollment head must be initial");
  return value;
}

export function preparePendingEnrollment({ instanceId, token, head }) {
  return Object.freeze({
    instanceId: instanceIdOf(instanceId, "pending"),
    token: tokenOf(token, "pending"),
    initialHead: initialHeadText(serializeAnchorHead(head)),
  });
}

/**
 * Decide what a store read does with respect to the anchor.
 *
 * kind:        one of ANCHOR_HEAD_KINDS.
 * instanceId:  the instance ID derived from the store record (null if no store).
 * store:       { state: "absent" } | { state: "invalid" } | { state: "valid", record }.
 *              "invalid" is a store directory whose own validation refused
 *              (including a partly created directory); it is never repaired here.
 * entry:       the anchor entry for instanceId, or null:
 *              { status: "live" | "retired", instanceId, head }.
 * pending:     the pending enrollment for the store's context, or null:
 *              { instanceId, token, initialHead }, with canonical head text.
 * locked:      true when the caller holds the store's own lock. Unlocked reads
 *              verify but never advance: a later point returns "retry".
 *
 * Returns one of:
 *  { action: "accept" }
 *  { action: "roll-forward", head }        locked, later durable-candidate point
 *  { action: "retry" }                     unlocked read saw a later point
 *  { action: "resume-enrollment", head }   locked, exact pending candidate at its initial head
 *  { action: "refuse", code, reason }
 */
export function decideAnchorRead({ kind, instanceId, store, entry, pending, locked }) {
  if (!ANCHOR_HEAD_KINDS.includes(kind)) throw Error("unknown anchor head kind");
  if (typeof locked !== "boolean") throw Error("locked must be boolean");
  if (!store || !["absent", "invalid", "valid"].includes(store.state)) throw Error("invalid store state");

  if (entry !== null && entry !== undefined) {
    if (!["live", "retired"].includes(entry.status)) throw Error("invalid anchor entry status");
    const id = instanceIdOf(entry.instanceId, "entry");
    if (store.state === "valid" && instanceIdOf(instanceId, "store") !== id) throw Error("anchor entry is for another instance");
    // A retired instance is refused permanently, whatever its store holds.
    if (entry.status === "retired") return refuse("instance-retired");
    const anchored = parseHead(entry.head, kind);
    if (store.state === "absent") return refuse("store-missing");
    if (store.state === "invalid") return refuse("store-invalid");
    const { order, reason } = compareAnchorHead(anchored, store.record);
    if (order === "equal") return Object.freeze({ action: "accept" });
    if (order === "refuse") return refuse("rollback-detected", reason);
    return locked
      ? Object.freeze({ action: "roll-forward", head: anchorHeadOf(kind, store.record) })
      : Object.freeze({ action: "retry" });
  }

  // No anchor entry names this instance.
  if (store.state === "absent") return refuse("store-missing");
  if (store.state === "invalid") {
    // A pending enrollment whose directory holds no valid record is never
    // cancelled here; it goes to deliberate recovery.
    return refuse("store-invalid");
  }
  const id = instanceIdOf(instanceId, "store");
  if (pending !== null && pending !== undefined && instanceIdOf(pending.instanceId, "pending") === id) {
    tokenOf(pending.token, "pending");
    const initial = initialHeadText(pending.initialHead);
    const head = anchorHeadOf(kind, store.record);
    // Only the exact candidate, still at its initial head, resumes; one step
    // beyond that with no live entry refuses.
    if (!isInitialAnchorHead(head)) return refuse("anchor-missing", "pending-candidate-advanced");
    if (serializeAnchorHead(head) !== initial) return refuse("anchor-missing", "pending-head-mismatch");
    return locked ? Object.freeze({ action: "resume-enrollment", head }) : Object.freeze({ action: "retry" });
  }
  // Legacy, unknown or pre-anchor instance: refuse however initial it looks.
  return refuse("anchor-missing", pending ? "pending-names-other-instance" : "no-entry");
}

/**
 * May a new enrollment start for a context? An ordinary enrollment never
 * cancels a pending one and never displaces a live instance (that is the
 * outside-host replacement operation).
 */
export function decideEnrollmentStart({ liveEntries, pending }) {
  if (!Array.isArray(liveEntries)) throw Error("liveEntries must be an array");
  if (pending !== null && pending !== undefined) return refuse("enrollment-pending");
  // Not a re-anchor case: displacing a live instance is the outside-host replacement.
  if (liveEntries.length > 0) return refuse("context-live");
  return Object.freeze({ action: "enroll" });
}

/**
 * Step 4 of enrollment, under the anchor lock: convert only if the pending
 * enrollment is still exactly the one this creator wrote.
 */
// The token is the creator's own random value written with its pending entry.
// It is required: the journal's instance ID is deterministic per project, so a
// matching ID alone does not prove the pending entry is exactly this one.
export function decideEnrollmentConversion({ pendingNow, expected }) {
  const want = instanceIdOf(expected?.instanceId, "expected");
  const token = tokenOf(expected.token, "expected");
  const initial = initialHeadText(expected.initialHead);
  if (pendingNow === null || pendingNow === undefined) return refuse("enrollment-pending", "pending-cancelled");
  if (instanceIdOf(pendingNow.instanceId, "pending") !== want) return refuse("enrollment-pending", "pending-replaced");
  if (tokenOf(pendingNow.token, "pending") !== token) return refuse("enrollment-pending", "pending-replaced");
  if (initialHeadText(pendingNow.initialHead) !== initial) return refuse("enrollment-pending", "pending-replaced");
  return Object.freeze({ action: "convert" });
}
