// #99/X11: outside-host replacement and re-anchor (MOCK-ONLY, wired into nothing).
//
// Orders docs/strict-anti-rollback.md "Instance replacement" step 1 and
// "Recovery" (re-anchor and adoption) over the same injected anchor store as
// lib/strict-anchor-coordinator.mjs, plus:
//   appendEvent(contextKey, event)   durable, append-only; never deleted here.
//   checkEvents(contextKey, events)  throws unless the log is usable and has
//     room for all of these events; changes nothing
// An event is recorded before the write it describes, so a re-run can record it again.
// Both operations are outside-host commands run with every writer stopped;
// this module cannot check that and does not try. How the human confirms a
// re-anchor (D4) is injected as confirm(); the tier (D1), location (D2) and
// cadence (D3) stay outside. Strict stays unverified.
//
// Not here: replacement step 2 (moving the old directory aside, the existing
// deliberate recovery procedure), step 3 (an ordinary enrollment through the
// coordinator), the adoption format migration, and re-anchoring a
// `store-missing` entry, whose meaning overlaps replacement and is left open.

import { serializeAnchorHead, anchorHeadOf } from "./strict-anchor-head.mjs";
import { decideAnchorRead } from "./strict-anchor-verify.mjs";

export const REANCHORABLE_CODES = Object.freeze(["rollback-detected", "anchor-missing"]);
const HEX64 = /^[0-9a-f]{64}$/;
const refuse = (code, reason = null) => Object.freeze({ action: "refuse", code, reason });

function requireStore(anchor) {
  for (const name of ["withLock", "readEntry", "readPending", "readLiveEntries", "writeEntry", "clearPending", "checkEvents", "appendEvent"]) {
    if (typeof anchor?.[name] !== "function") throw Error(`anchor store lacks ${name}`);
  }
  return anchor;
}
function headText(head) { return head === null || head === undefined ? null : typeof head === "string" ? head : serializeAnchorHead(head); }

export function createAnchorRecovery(anchorStore, { now } = {}) {
  const anchor = requireStore(anchorStore);
  if (typeof now !== "function") throw Error("recovery needs an injected clock");
  const at = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) throw Error("invalid clock value");
    return value;
  };

  /**
   * Replacement step 1, under the anchor lock: cancel a stale pending enrollment
   * for the context, then retire every live entry with its final head. It
   * never reads the old store, which may be corrupt. Idempotent on restart.
   */
  function retireContext({ contextKey }) {
    return anchor.withLock(() => {
      const timestamp = at();
      const pending = anchor.readPending(contextKey);
      const cancel = pending && Object.freeze({ type: "cancel-pending", instanceId: pending.instanceId, token: pending.token, at: timestamp });
      const retiring = anchor.readLiveEntries(contextKey).map(live => anchor.readEntry(live.instanceId))
        .filter(entry => entry?.status === "live").map(entry => ({ entry,
          event: Object.freeze({ type: "retire", instanceId: entry.instanceId, head: headText(entry.head), at: timestamp }) }));
      // Every event must fit before anything changes. Otherwise a nearly full
      // log could cancel the pending entry and then refuse each retirement.
      anchor.checkEvents(contextKey, [...(cancel ? [cancel] : []), ...retiring.map(item => item.event)]);
      // Cancel first. A pending enrollment that outlives a retirement would let
      // a later lost retired entry be enrolled again. A crash after this step
      // leaves the live entry, which still blocks enrollment until the re-run.
      if (cancel) {
        anchor.appendEvent(contextKey, cancel);
        anchor.clearPending(contextKey, pending);
      }
      for (const { entry, event } of retiring) {
        // Record first: a crash after the event and before the write leaves a
        // live entry that the idempotent re-run retires (and records again);
        // the reverse order could lose the event for good.
        anchor.appendEvent(contextKey, event);
        anchor.writeEntry(contextKey, Object.freeze({ status: "retired", instanceId: entry.instanceId, head: entry.head }));
      }
      return Object.freeze({ action: "retired", retired: Object.freeze(retiring.map(item => item.entry.instanceId)), cancelledPending: Boolean(pending) });
    });
  }

  /**
   * Re-anchor (or adopt) one store at the head it holds now.
   * request: { kind, instanceId, contextKey, snapshot, confirm, prove }
   *   snapshot  { state: "valid", record } pinned under the store lock
   *   confirm({ code, anchoredHead, foundHead, adoption })  -> true only when
   *             the human confirmed in the control window (D4); runs outside the lock
   *   prove()   establishes durability of exactly that snapshot
   */
  function reanchor({ kind, instanceId, contextKey, snapshot, confirm, prove }) {
    if (typeof instanceId !== "string" || !HEX64.test(instanceId)) throw Error("invalid instance ID");
    if (typeof confirm !== "function" || typeof prove !== "function") throw Error("re-anchor needs confirm and prove");
    if (snapshot?.state !== "valid") return refuse(snapshot?.state === "absent" ? "store-missing" : "store-invalid", "not-reanchorable");
    const foundHead = serializeAnchorHead(anchorHeadOf(kind, snapshot.record));
    const request = { kind, instanceId, store: snapshot, locked: true };
    const observe = () => {
      const entry = anchor.readEntry(instanceId), pending = anchor.readPending(contextKey);
      const othersLive = anchor.readLiveEntries(contextKey).some(e => e.instanceId !== instanceId);
      return { entry, pending, othersLive, decision: decideAnchorRead({ ...request, entry, pending }) };
    };
    const first = anchor.withLock(observe);
    if (first.decision.action !== "refuse") return refuse("reanchor-not-needed", first.decision.action);
    const code = first.decision.code;
    if (!REANCHORABLE_CODES.includes(code)) return refuse(code, "not-reanchorable");
    // A pending enrollment for the context belongs to an interrupted creator;
    // resolve it through enrollment or the outside-host cancellation first.
    if (first.pending) return refuse("enrollment-pending", "pending-for-context");
    const anchoredHead = headText(first.entry?.head ?? null);
    const adoption = first.entry === null;
    // Never displace another live instance under this context; refuse before
    // asking the human, and again under the lock below.
    if (adoption && first.othersLive) return refuse("context-live");
    const event = () => Object.freeze({ type: adoption ? "adopt" : "reanchor", instanceId, code, from: anchoredHead, to: foundHead, at: at() });
    // Don't ask the human to confirm what an unusable log will refuse. The
    // append below checks the log again, under the lock that does the write.
    anchor.withLock(() => anchor.checkEvents(contextKey, [event()]));
    if (confirm(Object.freeze({ code, anchoredHead, foundHead, adoption })) !== true) return refuse("reanchor-declined");
    try { prove(); } catch { return refuse("store-unsynced", "reanchor"); }
    return anchor.withLock(() => {
      // The human confirmed exactly this pair; anything that moved since refuses.
      const again = observe();
      if (again.decision.action !== "refuse" || again.decision.code !== code || again.pending
        || headText(again.entry?.head ?? null) !== anchoredHead || (again.entry?.status ?? null) !== (first.entry?.status ?? null)) {
        return refuse("reanchor-stale");
      }
      if (adoption && again.othersLive) return refuse("context-live");
      anchor.appendEvent(contextKey, event());
      anchor.writeEntry(contextKey, Object.freeze({ status: "live", instanceId, head: foundHead }));
      return Object.freeze({ action: "accept", adoption });
    });
  }

  return Object.freeze({ retireContext, reanchor });
}
