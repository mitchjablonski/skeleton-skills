// #99/X11: anchor coordinator over an injected anchor store (MOCK-ONLY, wired into nothing).
//
// Drives the decisions in lib/strict-anchor-verify.mjs through the durable
// steps of docs/strict-anti-rollback.md: "Roll-forward on read paths" and
// "Enrollment". Where the anchor lives (D2), its tier (D1), commit cadence
// (D3) and re-anchor confirmation (D4) stay outside: the caller injects an
// anchor store, and this module only orders the steps.
//
// Injected anchor store (all synchronous; every write durable before it returns):
//   withLock(fn)                 runs fn while holding the anchor lock
//   readEntry(instanceId)        -> { status, instanceId, head } | null
//   readPending(contextKey)      -> { instanceId, token, initialHead } | null
//   readLiveEntries(contextKey)  -> [{ instanceId }]
//   writeEntry(contextKey, entry)  live entry (status, instanceId, head)
//   writePending(contextKey, pending)
//   clearPending(contextKey, pending)  removes exactly that pending entry
// The read* calls are only made inside withLock.
//
// The caller holds the store's own lock for a locked read and supplies:
//   snapshot  { state, record } pinned once under that lock
//   prove()   establishes file, directory (and, for enrollment, parent)
//             durability of exactly that snapshot; throws on failure
// Strict stays unverified.

import { anchorHeadOf, serializeAnchorHead } from "./strict-anchor-head.mjs";
import { ANCHOR_REFUSAL_CODES, decideAnchorRead, isInitialAnchorHead, decideEnrollmentConversion, decideEnrollmentStart } from "./strict-anchor-verify.mjs";

export const ANCHOR_COORDINATOR_REFUSAL_CODES = Object.freeze([...ANCHOR_REFUSAL_CODES, "store-unsynced"]);
const HEX64 = /^[0-9a-f]{64}$/;

const accept = Object.freeze({ action: "accept" });
const retry = Object.freeze({ action: "retry" });
const refuse = (code, reason = null) => Object.freeze({ action: "refuse", code, reason });

function requireStore(anchor) {
  for (const name of ["withLock", "readEntry", "readPending", "readLiveEntries", "writeEntry", "writePending", "clearPending"]) {
    if (typeof anchor?.[name] !== "function") throw Error(`anchor store lacks ${name}`);
  }
  return anchor;
}

export function createAnchorCoordinator(anchorStore) {
  const anchor = requireStore(anchorStore);

  function decide(request) {
    const pending = anchor.readPending(request.contextKey);
    // With no valid store there may be no instance ID to look up; the table then
    // refuses store-missing or store-invalid. Any other ID goes to the store.
    const noInstance = request.instanceId === null && ["absent", "invalid"].includes(request.store?.state);
    const entry = noInstance ? null : anchor.readEntry(request.instanceId);
    return { pending, decision: decideAnchorRead({ ...request, entry, pending }) };
  }

  // A live entry spends the pending enrollment that created it. Left behind by a
  // crash before enrollment's last step, it would turn a later lost entry into a
  // fresh enrollment. Callers hold the anchor lock and have just read the live
  // entry. A failed clear throws, so nothing is accepted over it.
  function clearSpentPending({ contextKey, instanceId }, pending) {
    if (pending?.instanceId === instanceId) anchor.clearPending(contextKey, pending);
  }

  /**
   * Verify one store read. For a locked read, a later durable point is rolled
   * forward, a pending enrollment's exact candidate is resumed, and a pending
   * enrollment the live entry already spent is cleared before accepting.
   * request: { kind, instanceId, contextKey, snapshot, locked, prove }
   * Returns accept | retry | refuse(code, reason).
   */
  function verifyRead({ kind, instanceId, contextKey, snapshot, locked, prove }) {
    const request = { kind, instanceId, contextKey, store: snapshot, locked };
    const { pending: firstPending, decision: first } = anchor.withLock(() => {
      const seen = decide(request);
      if (locked && seen.decision.action === "accept") clearSpentPending(request, seen.pending);
      return seen;
    });
    if (first.action === "accept" || first.action === "retry" || first.action === "refuse") return first;
    // roll-forward or resume-enrollment: prove durability of the pinned
    // snapshot BEFORE the anchor may claim it (steps 1-2). A failed proof
    // leaves the anchor untouched; the store's writeback quarantine applies.
    if (typeof prove !== "function") throw Error("locked advance needs a durability proof");
    try { prove(); } catch { return refuse("store-unsynced", first.action); }
    // Steps 3-4: re-read and re-decide under the anchor lock; advance only if
    // the snapshot is still a later point (or still the exact candidate).
    return anchor.withLock(() => {
      const { pending: pendingNow, decision: again } = decide(request);
      if (again.action === "roll-forward") {
        clearSpentPending(request, pendingNow); // first: an advanced entry never has one
        anchor.writeEntry(contextKey, Object.freeze({ status: "live", instanceId, head: again.head }));
        return accept;
      }
      if (again.action === "resume-enrollment") {
        // Resume only the exact pending entry observed before the proof (same
        // token and initial head), never a different creator's entry that
        // happens to share the instance ID.
        if (first.action !== "resume-enrollment") return refuse("enrollment-pending", "pending-replaced");
        const conversion = decideEnrollmentConversion({ pendingNow, expected: firstPending });
        if (conversion.action !== "convert") return conversion;
        anchor.writeEntry(contextKey, Object.freeze({ status: "live", instanceId, head: again.head }));
        anchor.clearPending(contextKey, pendingNow);
        return accept;
      }
      // Another opener wrote the live entry first (idempotent), or it now
      // refuses. That opener may have failed before clearing the pending entry.
      if (again.action === "accept") clearSpentPending(request, pendingNow);
      return again.action === "retry" ? retry : again;
    });
  }

  /**
   * Enroll a new instance: pending entry, exclusive create, conversion.
   * request: { kind, contextKey, instanceId, token, initialRecord, storeAbsent, create, prove }
   *   storeAbsent()  true only if nothing exists at the store's path; throws if
   *             it can't tell. Runs under the anchor lock, so it takes no lock
   *   create()  performs the store's existing exclusive creation
   *   prove()   proves record, directory and parent durability after create
   */
  function enroll({ kind, contextKey, instanceId, token, initialRecord, storeAbsent, create, prove }) {
    // Validate before anything durable is written: a junk pending entry would
    // block the context until the outside-host cancellation.
    if (typeof instanceId !== "string" || !HEX64.test(instanceId)) throw Error("invalid enrollment instance ID");
    if (typeof token !== "string" || !HEX64.test(token)) throw Error("invalid enrollment token");
    if (typeof create !== "function" || typeof prove !== "function") throw Error("enrollment needs create and prove");
    if (typeof storeAbsent !== "function") throw Error("enrollment needs storeAbsent");
    const head = anchorHeadOf(kind, initialRecord);
    if (!isInitialAnchorHead(head)) throw Error("enrollment record must be at its initial head");
    // The pending entry binds the exact initial head, not only its shape: two
    // initial records of one instance can differ in immutable fields (policy).
    const pending = Object.freeze({ instanceId, token, initialHead: serializeAnchorHead(head) });
    const started = anchor.withLock(() => {
      // Any existing entry for this instance blocks enrollment; a retired one
      // is permanent. The journal's instance ID is deterministic per project,
      // so this is reachable.
      const existing = anchor.readEntry(instanceId);
      if (existing) return refuse(existing.status === "retired" ? "instance-retired" : "context-live");
      const gate = decideEnrollmentStart({ liveEntries: anchor.readLiveEntries(contextKey), pending: anchor.readPending(contextKey) });
      if (gate.action !== "enroll") return gate;
      // A store that exists with no entry is not ours to enroll. A pending entry
      // for it would let its next read resume as if it had just been created.
      if (storeAbsent() !== true) return refuse("anchor-missing", "store-exists");
      anchor.writePending(contextKey, pending);
      return gate;
    });
    if (started.action !== "enroll") return started;
    // A failure here leaves the pending entry: only the outside-host
    // operation may cancel it, and a partly created directory is never reused.
    create();
    prove();
    return anchor.withLock(() => {
      const conversion = decideEnrollmentConversion({ pendingNow: anchor.readPending(contextKey), expected: pending });
      if (conversion.action !== "convert") return conversion;
      anchor.writeEntry(contextKey, Object.freeze({ status: "live", instanceId, head }));
      anchor.clearPending(contextKey, pending);
      return accept;
    });
  }

  return Object.freeze({ verifyRead, enroll });
}
