// #99/X11: anchor coordinator over an injected anchor store (lib/strict-anchor-coordinator.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors".
// The anchor store is an in-memory fake (vector 18 also runs on files); interleavings are simulated inside
// the caller's prove()/create() callbacks.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ANCHOR_HEAD_FORMAT, anchorHeadOf, canonicalAnchorJson, humanRecordInstanceId, journalInstanceId, serializeAnchorHead,
} from "../lib/strict-anchor-head.mjs";
import { ANCHOR_COORDINATOR_REFUSAL_CODES, createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";
import { coordinatorFor, onBothStores } from "./strict-anchor-file-fixture.mjs";

const ID = "a".repeat(64), OTHER = "b".repeat(64), T1 = "1".repeat(64), T2 = "2".repeat(64), CTX = "proj/s1";
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })) });
const valid = record => ({ state: "valid", record });
const INITIAL = serializeAnchorHead(anchorHeadOf("authority", authority(0)));

const headCount = entry => Object.values(entry.head.prefixes)[0]?.count;
function fakeAnchor() {
  const entries = new Map(), pending = new Map(), log = [];
  let locked = false;
  const inLock = name => { if (!locked) throw Error(`${name} outside the anchor lock`); };
  const anchor = {
    entries, pending, log, isLocked: () => locked,
    withLock(fn) { if (locked) throw Error("anchor lock is not reentrant"); locked = true; try { return fn(); } finally { locked = false; } },
    readEntry(id) { inLock("readEntry"); return entries.get(id) ?? null; },
    readPending(ctx) { inLock("readPending"); return pending.get(ctx) ?? null; },
    readLiveEntries(ctx) { inLock("readLiveEntries"); return [...entries.values()].filter(e => e.status === "live" && e.ctx === ctx); },
    writeEntry(ctx, entry) { inLock("writeEntry"); log.push(["writeEntry", entry.instanceId, headCount(entry)]); entries.set(entry.instanceId, { ...entry, ctx }); },
    writePending(ctx, p) { inLock("writePending"); log.push(["writePending", p.instanceId]); pending.set(ctx, p); },
    clearPending(ctx, p) { inLock("clearPending"); assert.deepEqual(pending.get(ctx), p); log.push(["clearPending", p.instanceId]); anchor.beforeClear?.(); pending.delete(ctx); },
    // Outside-host cancellation (writers stopped), for vector 34.
    cancel(ctx) { pending.delete(ctx); log.push(["cancel"]); },
    pendingId: ctx => pending.get(ctx)?.instanceId ?? null,
    lose: id => entries.delete(id),
  };
  return anchor;
}
const liveAt = (anchor, n, id = ID) => anchor.entries.set(id, { status: "live", instanceId: id, head: anchorHeadOf("authority", authority(n)), ctx: CTX });
const verify = (coordinator, over = {}) => coordinator.verifyRead({ kind: "authority", instanceId: ID, contextKey: CTX,
  snapshot: valid(authority(2)), locked: true, prove: () => {}, ...over });

test("equal accepts without writing; an earlier point refuses and writes nothing (vectors 1, 33)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  const c = createAnchorCoordinator(anchor);
  assert.deepEqual(verify(c), { action: "accept" });
  assert.deepEqual(verify(c, { snapshot: valid(authority(1)) }), { action: "refuse", code: "rollback-detected", reason: "journal-behind" });
  assert.deepEqual(anchor.log, []);
});

test("a later durable point rolls forward only after the proof (vectors 3, 15, 31)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  const c = createAnchorCoordinator(anchor);
  const order = [];
  const result = verify(c, { snapshot: valid(authority(4)), prove: () => { order.push(["prove", anchor.log.length]); } });
  assert.deepEqual(result, { action: "accept" });
  assert.deepEqual(order, [["prove", 0]]); // proved before any anchor write
  assert.deepEqual(anchor.log, [["writeEntry", ID, 4]]);
  assert.deepEqual(verify(c, { snapshot: valid(authority(4)) }), { action: "accept" });
});

test("a failed durability proof leaves the anchor untouched (vector 30)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  const c = createAnchorCoordinator(anchor);
  const result = verify(c, { snapshot: valid(authority(3)), prove: () => { throw Error("EIO"); } });
  assert.deepEqual(result, { action: "refuse", code: "store-unsynced", reason: "roll-forward" });
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.entries.get(ID).head.prefixes.journal.count, 2);
});

test("an unlocked read never advances (vector 36)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  const c = createAnchorCoordinator(anchor);
  let proved = false;
  assert.deepEqual(verify(c, { snapshot: valid(authority(3)), locked: false, prove: () => { proved = true; } }), { action: "retry" });
  assert.equal(proved, false);
  assert.deepEqual(anchor.log, []);
});

test("two openers rolling the same instance forward leave one consistent entry (vector 19)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  const c = createAnchorCoordinator(anchor);
  // Opener B completes its whole roll-forward while A sits between proof and re-check.
  const a = verify(c, { snapshot: valid(authority(3)), prove: () => {
    assert.deepEqual(verify(c, { snapshot: valid(authority(3)) }), { action: "accept" });
  } });
  assert.deepEqual(a, { action: "accept" }); // A re-decides "equal" and does not write again
  assert.deepEqual(anchor.log, [["writeEntry", ID, 3]]);
  // A slower opener holding an older snapshot after the anchor moved past it refuses.
  const b = verify(c, { snapshot: valid(authority(4)), prove: () => { liveAt(anchor, 5); } });
  assert.deepEqual(b, { action: "refuse", code: "rollback-detected", reason: "journal-behind" });
});

test("a missing proof function is a caller bug, not an advance", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  assert.throws(() => verify(createAnchorCoordinator(anchor), { snapshot: valid(authority(3)), prove: undefined }), /durability proof/);
  assert.deepEqual(anchor.log, []);
  assert.throws(() => createAnchorCoordinator({ withLock() {} }), /lacks/);
});

test("enrollment: pending, create, prove, then convert under the lock", () => {
  const anchor = fakeAnchor();
  const c = createAnchorCoordinator(anchor);
  const steps = [];
  const result = c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    storeAbsent: () => true, create: () => steps.push(["create", anchor.log.length]), prove: () => steps.push(["prove", anchor.log.length]) });
  assert.deepEqual(result, { action: "accept" });
  assert.deepEqual(steps, [["create", 1], ["prove", 1]]); // after the pending write, before conversion
  assert.deepEqual(anchor.log, [["writePending", ID], ["writeEntry", ID, 0], ["clearPending", ID]]);
  assert.equal(anchor.pending.size, 0);
  assert.deepEqual(verify(c, { snapshot: valid(authority(0)) }), { action: "accept" });
});

test("a slow creator: a second enrollment refuses, and a cancelled pending fails conversion (vector 34)", () => {
  const anchor = fakeAnchor();
  const c = createAnchorCoordinator(anchor);
  const second = () => c.enroll({ kind: "authority", contextKey: CTX, instanceId: OTHER, token: T2, initialRecord: authority(0),
    storeAbsent: () => true, create: () => assert.fail("second creator must not create"), prove: () => {} });
  const result = c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    storeAbsent: () => true, create: () => {
      assert.deepEqual(second(), { action: "refuse", code: "enrollment-pending", reason: null });
      anchor.cancel(CTX); // the outside-host operation, writers stopped
    }, prove: () => {} });
  assert.deepEqual(result, { action: "refuse", code: "enrollment-pending", reason: "pending-cancelled" });
  assert.equal(anchor.entries.size, 0);
  // Its directory now opens as anchor-missing.
  assert.deepEqual(verify(c, { snapshot: valid(authority(0)) }), { action: "refuse", code: "anchor-missing", reason: "no-entry" });
});

test("an enrollment that fails after its pending write keeps the pending entry (vector 16)", () => {
  const anchor = fakeAnchor();
  const c = createAnchorCoordinator(anchor);
  assert.throws(() => c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    storeAbsent: () => true, create: () => {}, prove: () => { throw Error("EIO"); } }), /EIO/);
  assert.deepEqual(anchor.pending.get(CTX), { instanceId: ID, token: T1, initialHead: INITIAL });
  assert.equal(anchor.entries.size, 0);
  // Restart: a locked read resumes the exact candidate after proving durability.
  let proofFails = true;
  const resumeAttempt = () => verify(c, { snapshot: valid(authority(0)), prove: () => { if (proofFails) throw Error("EIO"); } });
  assert.deepEqual(resumeAttempt(), { action: "refuse", code: "store-unsynced", reason: "resume-enrollment" });
  assert.deepEqual(anchor.pending.get(CTX), { instanceId: ID, token: T1, initialHead: INITIAL }); // pending stays, no live entry
  assert.equal(anchor.entries.size, 0);
  proofFails = false;
  anchor.log.length = 0;
  assert.deepEqual(resumeAttempt(), { action: "accept" });
  // Live entry first, then the pending entry is cleared (crash-safe order).
  assert.deepEqual(anchor.log, [["writeEntry", ID, 0], ["clearPending", ID]]);
  assert.equal(anchor.entries.get(ID).status, "live");
  assert.equal(anchor.pending.size, 0);
  // One step beyond the initial head with no live entry refuses (checked before resume in a fresh context).
  const fresh = fakeAnchor(); fresh.pending.set(CTX, { instanceId: ID, token: T1, initialHead: INITIAL });
  assert.deepEqual(verify(createAnchorCoordinator(fresh), { snapshot: valid(authority(1)) }),
    { action: "refuse", code: "anchor-missing", reason: "pending-candidate-advanced" });
  assert.deepEqual(fresh.log, []);
});

test("an ordinary enrollment never displaces a live instance", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3, OTHER);
  const c = createAnchorCoordinator(anchor);
  const result = c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    storeAbsent: () => true, create: () => assert.fail("must not create"), prove: () => {} });
  assert.deepEqual(result, { action: "refuse", code: "context-live", reason: null });
  assert.deepEqual(anchor.log, []);
});

test("prove() always runs outside the anchor lock (read and enrollment paths)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  const c = createAnchorCoordinator(anchor);
  const outside = () => assert.equal(anchor.isLocked(), false, "prove inside the anchor lock");
  assert.deepEqual(verify(c, { snapshot: valid(authority(3)), prove: outside }), { action: "accept" });
  const fresh = fakeAnchor();
  const freshOutside = () => assert.equal(fresh.isLocked(), false, "create/prove inside the anchor lock");
  assert.deepEqual(createAnchorCoordinator(fresh).enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1,
    initialRecord: authority(0), storeAbsent: () => true, create: freshOutside, prove: freshOutside }), { action: "accept" });
});

test("resume re-decides after the proof: a pending entry cancelled meanwhile does not resume", () => {
  const anchor = fakeAnchor(); anchor.pending.set(CTX, { instanceId: ID, token: T1, initialHead: INITIAL });
  const c = createAnchorCoordinator(anchor);
  const result = verify(c, { snapshot: valid(authority(0)), prove: () => anchor.cancel(CTX) });
  assert.deepEqual(result, { action: "refuse", code: "anchor-missing", reason: "no-entry" });
  assert.equal(anchor.entries.size, 0);
});

test("enroll refuses an instance that already has an entry; a retired one stays retired", () => {
  const anchor = fakeAnchor();
  anchor.entries.set(ID, { status: "retired", instanceId: ID, head: anchorHeadOf("authority", authority(3)), ctx: "old" });
  const c = createAnchorCoordinator(anchor);
  const attempt = () => c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    storeAbsent: () => true, create: () => assert.fail("must not create"), prove: () => {} });
  assert.deepEqual(attempt(), { action: "refuse", code: "instance-retired", reason: null });
  anchor.entries.set(ID, { status: "live", instanceId: ID, head: anchorHeadOf("authority", authority(3)), ctx: "other" });
  assert.deepEqual(attempt(), { action: "refuse", code: "context-live", reason: null });
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.entries.get(ID).ctx, "other");
});

test("enroll validates before writing anything durable", () => {
  const anchor = fakeAnchor();
  const c = createAnchorCoordinator(anchor);
  const base = { kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0), storeAbsent: () => true, create: () => {}, prove: () => {} };
  assert.throws(() => c.enroll({ ...base, token: "bad" }), /token/);
  assert.throws(() => c.enroll({ ...base, instanceId: "short" }), /instance ID/);
  assert.throws(() => c.enroll({ ...base, prove: undefined }), /create and prove/);
  assert.throws(() => c.enroll({ ...base, initialRecord: authority(1) }), /initial head/);
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.pending.size, 0);
  assert.ok(ANCHOR_COORDINATOR_REFUSAL_CODES.includes("store-unsynced"));
});

test("resume converts only the exact pending entry seen before the proof (same ID and head, other token)", () => {
  const anchor = fakeAnchor(); anchor.pending.set(CTX, { instanceId: ID, token: T1, initialHead: INITIAL });
  const c = createAnchorCoordinator(anchor);
  const result = verify(c, { snapshot: valid(authority(0)), prove: () => {
    anchor.pending.set(CTX, { instanceId: ID, token: T2, initialHead: INITIAL }); // another creator's entry
  } });
  assert.deepEqual(result, { action: "refuse", code: "enrollment-pending", reason: "pending-replaced" });
  assert.equal(anchor.entries.size, 0);
  assert.deepEqual(anchor.pending.get(CTX), { instanceId: ID, token: T2, initialHead: INITIAL });
});

// The process dies between writing the live entry and clearing the pending one.
const enrollRequest = (over = {}) => ({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
  storeAbsent: () => true, create: () => {}, prove: () => {}, ...over });
function crashedConversion(newAnchor) {
  const anchor = newAnchor(), c = coordinatorFor(anchor);
  anchor.beforeClear = () => { throw Error("crash"); };
  assert.throws(() => c.enroll(enrollRequest()));
  anchor.beforeClear = null;
  assert.equal(anchor.pendingId(CTX), ID);
  assert.equal(anchor.entries.get(ID).head.prefixes.journal.count, 0);
  anchor.log.length = 0;
  return { anchor, c };
}
const at = n => ({ snapshot: valid(authority(n)) });
const MISSING = { action: "refuse", code: "anchor-missing", reason: "no-entry" };

onBothStores(fakeAnchor)("a pending entry left by a crashed conversion cannot revive a lost entry (route 1)", newAnchor => {
  for (const reads of [[5], [0], [0, 5]]) { // advance directly, only re-read, or both
    const { anchor, c } = crashedConversion(newAnchor);
    for (const n of reads) assert.deepEqual(verify(c, at(n)), { action: "accept" });
    anchor.lose(ID);
    anchor.log.length = 0;
    for (const n of [0, 3]) assert.deepEqual(verify(c, at(n)), MISSING, `after ${reads}, store at ${n}`);
    assert.deepEqual(anchor.log, []);
  }
});

onBothStores(fakeAnchor)("the pending entry is cleared before the anchor advances, and a failed clear is not an accept", newAnchor => {
  const { anchor, c } = crashedConversion(newAnchor);
  for (const n of [0, 2]) {
    anchor.beforeClear = () => { throw Error("crash again"); };
    assert.throws(() => verify(c, at(n)));
    assert.equal(anchor.entries.get(ID).head.prefixes.journal.count, 0);
    assert.equal(anchor.pendingId(CTX), ID);
  }
  anchor.beforeClear = null;
  anchor.log.length = 0;
  assert.deepEqual(verify(c, at(2)), { action: "accept" });
  assert.deepEqual(anchor.log, [["clearPending", ID], ["writeEntry", ID, 2]]);
});

onBothStores(fakeAnchor)("a resumed read that finds the entry already live also clears the spent pending entry", newAnchor => {
  const anchor = newAnchor(), c = coordinatorFor(anchor);
  assert.throws(() => c.enroll(enrollRequest({ prove: () => { throw Error("crash"); } })), /crash/);
  assert.deepEqual(verify(c, { ...at(0), prove: () => {
    anchor.beforeClear = () => { throw Error("EIO"); };
    assert.throws(() => verify(c, at(0)));
    anchor.beforeClear = null;
    assert.equal(anchor.pendingId(CTX), ID); // the other opener left both entries
  } }), { action: "accept" });
  assert.equal(anchor.pendingId(CTX), null);
  anchor.lose(ID);
  assert.deepEqual(verify(c, at(0)), MISSING);
});

onBothStores(fakeAnchor)("a resumed read that cannot clear the spent pending entry does not accept", newAnchor => {
  const anchor = newAnchor(), c = coordinatorFor(anchor);
  assert.throws(() => c.enroll(enrollRequest({ prove: () => { throw Error("crash"); } })), /crash/);
  let clears = 0;
  anchor.beforeClear = () => { clears++; throw Error("EIO"); };
  assert.throws(() => verify(c, { ...at(0), prove: () => { assert.throws(() => verify(c, at(0))); } }));
  anchor.beforeClear = null;
  assert.equal(clears, 2); // the other opener's, then this read's second check
  assert.equal(anchor.pendingId(CTX), ID);
});

onBothStores(fakeAnchor)("unlocked reads and refusals leave the stale pending entry alone", newAnchor => {
  const { anchor, c } = crashedConversion(newAnchor);
  assert.deepEqual(verify(c, { ...at(0), locked: false }), { action: "accept" });
  assert.deepEqual(verify(c, { ...at(2), locked: false }), { action: "retry" });
  assert.equal(verify(c, { ...at(2), prove: () => { throw Error("EIO"); } }).code, "store-unsynced");
  assert.equal(verify(c, { instanceId: OTHER, ...at(0) }).code, "anchor-missing");
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.pendingId(CTX), ID);
});

test("a pending entry naming another instance is never cleared by a read", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 2);
  anchor.pending.set(CTX, { instanceId: OTHER, token: T1, initialHead: INITIAL });
  const c = createAnchorCoordinator(anchor);
  for (const n of [2, 3]) assert.deepEqual(verify(c, at(n)), { action: "accept" });
  assert.equal(anchor.pendingId(CTX), OTHER);
});

onBothStores(fakeAnchor)("an enrollment over an existing store writes nothing (route 2)", newAnchor => {
  const anchor = newAnchor(), c = coordinatorFor(anchor);
  assert.deepEqual(c.enroll(enrollRequest()), { action: "accept" });
  assert.deepEqual(verify(c, at(5)), { action: "accept" });
  anchor.lose(ID);
  anchor.log.length = 0;
  const again = () => c.enroll(enrollRequest({ token: T2, storeAbsent: () => false, create: () => { throw Error("EEXIST"); } }));
  let result; try { result = again(); } catch { /* today's exclusive creation refusal */ }
  assert.deepEqual(verify(c, at(0)), MISSING);
  assert.deepEqual(result, { action: "refuse", code: "anchor-missing", reason: "store-exists" });
  // Only an explicit true counts, and a check that can't tell writes nothing either.
  for (const storeAbsent of [() => undefined, () => 1, async () => false, async () => true])
    assert.equal(c.enroll(enrollRequest({ storeAbsent })).code, "anchor-missing");
  let locked = null;
  c.enroll(enrollRequest({ storeAbsent: () => { locked = anchor.isLocked(); return false; } }));
  assert.equal(locked, true, "storeAbsent runs under the anchor lock");
  assert.throws(() => c.enroll(enrollRequest({ storeAbsent: () => { throw Error("EACCES"); } })), /EACCES/);
  assert.throws(() => c.enroll(enrollRequest({ storeAbsent: undefined })), /storeAbsent/);
  assert.deepEqual(anchor.log, []);
});

onBothStores(fakeAnchor)("an enrollment interrupted before its live entry still finishes (vector 16)", newAnchor => {
  const anchor = newAnchor(), c = coordinatorFor(anchor);
  assert.throws(() => c.enroll(enrollRequest({ prove: () => { throw Error("crash"); } })), /crash/);
  assert.equal(c.enroll(enrollRequest({ token: T2, storeAbsent: () => false })).code, "enrollment-pending");
  assert.deepEqual(verify(c, at(0)), { action: "accept" });
  assert.equal(anchor.pendingId(CTX), null);
  assert.deepEqual(verify(c, at(1)), { action: "accept" });
});

onBothStores(fakeAnchor)("a read with no instance ID refuses store-missing or store-invalid", newAnchor => {
  const anchor = newAnchor(), c = coordinatorFor(anchor);
  for (const [state, code] of [["absent", "store-missing"], ["invalid", "store-invalid"]]) {
    assert.deepEqual(verify(c, { instanceId: null, snapshot: { state } }), { action: "refuse", code, reason: null });
  }
  assert.throws(() => verify(c, { instanceId: null }), /anchor entry refused|invalid anchor digest|store instance ID/);
  assert.deepEqual(anchor.log, []);
});

onBothStores(fakeAnchor)("independent contexts: two projects and two sessions of one project do not interfere (vector 18)", newAnchor => {
  const anchor = newAnchor();
  const c = coordinatorFor(anchor);
  const idA1 = "c".repeat(64), idA2 = "d".repeat(64), idB1 = "e".repeat(64);
  for (const [contextKey, instanceId, token] of [
    ["projA/s1", idA1, T1],
    ["projA/s2", idA2, T2],
    ["projB/s1", idB1, "3".repeat(64)],
  ]) {
    assert.deepEqual(c.enroll({ kind: "authority", contextKey, instanceId, token, initialRecord: authority(0), storeAbsent: () => true, create: () => {}, prove: () => {} }),
      { action: "accept" });
  }
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idA1, contextKey: "projA/s1", snapshot: valid(authority(3)), locked: true, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idA2, contextKey: "projA/s2", snapshot: valid(authority(2)), locked: true, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idB1, contextKey: "projB/s1", snapshot: valid(authority(4)), locked: true, prove: () => {} }),
    { action: "accept" });

  // Stalled pending enrollment in another session of projA does not block other enrollments (projB/s2, projA/r1, projA/pub).
  assert.throws(() => c.enroll({ kind: "authority", contextKey: "projA/s3", instanceId: "f".repeat(64), token: T1,
    initialRecord: authority(0), storeAbsent: () => true, create: () => {}, prove: () => { throw Error("EIO"); } }), /EIO/);
  assert.deepEqual(c.enroll({ kind: "authority", contextKey: "projB/s2", instanceId: "4".repeat(64), token: T2,
    initialRecord: authority(0), storeAbsent: () => true, create: () => {}, prove: () => {} }), { action: "accept" });

  anchor.log.length = 0;
  // Rolling back projA/s1 refuses without affecting projA/s2 or projB/s1.
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idA1, contextKey: "projA/s1", snapshot: valid(authority(1)), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "journal-behind" });
  assert.deepEqual(anchor.log, []);
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idA2, contextKey: "projA/s2", snapshot: valid(authority(2)), locked: true, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idA2, contextKey: "projA/s2", snapshot: valid(authority(3)), locked: true, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.verifyRead({ kind: "authority", instanceId: idB1, contextKey: "projB/s1", snapshot: valid(authority(4)), locked: true, prove: () => {} }),
    { action: "accept" });

  // Derived human sessions and publication journals stay isolated too.
  const humanRec = (epochKey, count) => ({ initial: { epoch: { epochId: "e0", keyHex: epochKey } }, policy: { commandCap: 16 },
    commands: Array.from({ length: count }, (_, i) => ({ command: { requestId: `h${i}` }, at: i })) });
  const h1 = humanRecordInstanceId(humanRec("aa", 0)), h2 = humanRecordInstanceId(humanRec("bb", 0));
  const jKey = Buffer.alloc(32, 9);
  const jA = journalInstanceId(jKey, "projA"), jB = journalInstanceId(jKey, "projB");
  const journalRec = count => ({ entries: Array.from({ length: count }, (_, i) => ({ requestId: `j${i}` })), pending: null });
  assert.deepEqual(c.enroll({ kind: "human", contextKey: "projA/r1", instanceId: h1, token: T1, initialRecord: humanRec("aa", 0), storeAbsent: () => true, create: () => {}, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.enroll({ kind: "human", contextKey: "projA/r2", instanceId: h2, token: T2, initialRecord: humanRec("bb", 0), storeAbsent: () => true, create: () => {}, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.enroll({ kind: "journal", contextKey: "projA/pub", instanceId: jA, token: T1, initialRecord: journalRec(0), storeAbsent: () => true, create: () => {}, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.enroll({ kind: "journal", contextKey: "projB/pub", instanceId: jB, token: T2, initialRecord: journalRec(0), storeAbsent: () => true, create: () => {}, prove: () => {} }),
    { action: "accept" });

  assert.deepEqual(c.verifyRead({ kind: "human", instanceId: h1, contextKey: "projA/r1", snapshot: valid(humanRec("aa", 2)), locked: true, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.verifyRead({ kind: "journal", instanceId: jB, contextKey: "projB/pub", snapshot: valid(journalRec(2)), locked: true, prove: () => {} }),
    { action: "accept" });
  // Roll back both h1 and jB; h2 and jA stay unaffected.
  assert.equal(c.verifyRead({ kind: "human", instanceId: h1, contextKey: "projA/r1", snapshot: valid(humanRec("aa", 1)), locked: true, prove: () => {} }).code,
    "rollback-detected");
  assert.equal(c.verifyRead({ kind: "journal", instanceId: jB, contextKey: "projB/pub", snapshot: valid(journalRec(1)), locked: true, prove: () => {} }).code,
    "rollback-detected");
  assert.deepEqual(c.verifyRead({ kind: "human", instanceId: h2, contextKey: "projA/r2", snapshot: valid(humanRec("bb", 1)), locked: true, prove: () => {} }),
    { action: "accept" });
  assert.deepEqual(c.verifyRead({ kind: "journal", instanceId: jA, contextKey: "projA/pub", snapshot: valid(journalRec(1)), locked: true, prove: () => {} }),
    { action: "accept" });
});

test("corrupt, oversized or non-canonical anchor entries refuse and are never rewritten (vector 20)", () => {
  const head = anchorHeadOf("authority", authority(2));
  const canonicalText = serializeAnchorHead(head);
  // Control: canonical serialized head text is accepted and can roll forward.
  {
    const anchor = fakeAnchor();
    anchor.entries.set(ID, { status: "live", instanceId: ID, head: canonicalText, ctx: CTX });
    const c = createAnchorCoordinator(anchor);
    assert.deepEqual(verify(c, { snapshot: valid(authority(2)) }), { action: "accept" });
    assert.deepEqual(verify(c, { snapshot: valid(authority(3)) }), { action: "accept" });
    assert.equal(anchor.entries.get(ID).head.prefixes.journal.count, 3);
  }

  const parsed = JSON.parse(canonicalText);
  const reordered = JSON.stringify({ state: head.state, prefixes: head.prefixes, kind: head.kind, format: ANCHOR_HEAD_FORMAT });
  const badDigest = { ...structuredClone(head), prefixes: { journal: { count: 2, digest: "Z".repeat(64) } } };
  const wrongKind = canonicalAnchorJson({ ...parsed, kind: "journal" });
  const extraField = canonicalAnchorJson({ ...parsed, extra: 1 });
  const badFormat = canonicalAnchorJson({ ...parsed, format: "skel/other/v1" });
  const corruptEntries = [
    { name: "corrupt JSON", entry: { status: "live", instanceId: ID, head: "{not-json", ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "truncated JSON", entry: { status: "live", instanceId: ID, head: canonicalText.slice(0, -1), ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "empty object", entry: { status: "live", instanceId: ID, head: "{}", ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "extra field", entry: { status: "live", instanceId: ID, head: extraField, ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "wrong head format", entry: { status: "live", instanceId: ID, head: badFormat, ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "wrong kind", entry: { status: "live", instanceId: ID, head: wrongKind, ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "journal head for authority read", entry: { status: "live", instanceId: ID, head: anchorHeadOf("journal", { entries: [], pending: null }), ctx: CTX }, pattern: /kind mismatch/ },
    { name: "oversized string", entry: { status: "live", instanceId: ID, head: " ".repeat(5000), ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "oversized padded JSON", entry: { status: "live", instanceId: ID, head: canonicalText + " ".repeat(4100), ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "non-canonical reordered JSON", entry: { status: "live", instanceId: ID, head: reordered, ctx: CTX }, pattern: /noncanonical anchor head/ },
    { name: "non-canonical trailing space", entry: { status: "live", instanceId: ID, head: canonicalText + " ", ctx: CTX }, pattern: /noncanonical anchor head/ },
    { name: "non-canonical leading BOM", entry: { status: "live", instanceId: ID, head: "\uFEFF" + canonicalText, ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "non-canonical pretty JSON", entry: { status: "live", instanceId: ID, head: JSON.stringify(head, null, 2), ctx: CTX }, pattern: /noncanonical anchor head/ },
    { name: "corrupt object head", entry: { status: "live", instanceId: ID, head: badDigest, ctx: CTX }, pattern: /invalid anchor head/ },
    { name: "invalid status", entry: { status: "corrupt", instanceId: ID, head: canonicalText, ctx: CTX }, pattern: /status/ },
    { name: "invalid instanceId", entry: { status: "live", instanceId: "short", head: canonicalText, ctx: CTX }, pattern: /instance ID/ },
    { name: "mismatched instanceId", entry: { status: "live", instanceId: OTHER, head: canonicalText, ctx: CTX }, pattern: /another instance/ },
    { name: "raw string entry", entry: "garbage-entry", pattern: /status/ },
  ];

  for (const { name, entry, pattern } of corruptEntries) {
    for (const count of [2, 3]) {
      const anchor = fakeAnchor();
      const preserved = structuredClone(entry);
      anchor.entries.set(ID, structuredClone(entry));
      const c = createAnchorCoordinator(anchor);
      let proved = false;
      assert.throws(() => verify(c, { snapshot: valid(authority(count)), prove: () => { proved = true; } }), pattern, `${name} (${count})`);
      assert.equal(proved, false, `${name} must not prove`);
      assert.equal(anchor.isLocked(), false, `${name} must release lock`);
      assert.deepEqual(anchor.log, [], `${name} must not write`);
      assert.deepEqual(anchor.entries.get(ID), preserved, `${name} must preserve exact entry bytes`);
    }
    // Ordinary enroll also refuses to overwrite or run create/prove against an existing corrupt entry.
    if (typeof entry === "object" && entry !== null) {
      const anchor = fakeAnchor();
      const preserved = structuredClone(entry);
      anchor.entries.set(ID, structuredClone(entry));
      let created = false, proved = false;
      const res = createAnchorCoordinator(anchor).enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1,
        initialRecord: authority(0), storeAbsent: () => true, create: () => { created = true; }, prove: () => { proved = true; } });
      assert.equal(res.action, "refuse", `${name} enroll must refuse`);
      assert.equal(created, false);
      assert.equal(proved, false);
      assert.deepEqual(anchor.log, []);
      assert.deepEqual(anchor.entries.get(ID), preserved);
    }
  }

  // Entry becoming corrupt/oversized/non-canonical during prove() also refuses and is not overwritten.
  for (const badHead of ["{not-json", canonicalText + " ", " ".repeat(5000)]) {
    const anchor = fakeAnchor(); liveAt(anchor, 2);
    const corrupted = { status: "live", instanceId: ID, head: badHead, ctx: CTX };
    assert.throws(() => verify(createAnchorCoordinator(anchor), {
      snapshot: valid(authority(3)),
      prove: () => { anchor.entries.set(ID, structuredClone(corrupted)); },
    }), /anchor head/);
    assert.equal(anchor.isLocked(), false);
    assert.deepEqual(anchor.log, []);
    assert.deepEqual(anchor.entries.get(ID), corrupted);
  }

  // Corrupt pending entry when no live entry exists throws and is never modified or cleared.
  for (const badInitialHead of ["{not-json", INITIAL + " ", " ".repeat(5000)]) {
    const anchor = fakeAnchor();
    const pending = { instanceId: ID, token: T1, initialHead: badInitialHead };
    anchor.pending.set(CTX, structuredClone(pending));
    let proved = false;
    assert.throws(() => verify(createAnchorCoordinator(anchor), {
      snapshot: valid(authority(0)),
      prove: () => { proved = true; },
    }), /anchor head/);
    assert.equal(proved, false);
    assert.equal(anchor.isLocked(), false);
    assert.deepEqual(anchor.log, []);
    assert.deepEqual(anchor.pending.get(CTX), pending);
  }

  // Retired entry with corrupt head still refuses instance-retired and is never rewritten.
  {
    const anchor = fakeAnchor();
    const retiredCorrupt = { status: "retired", instanceId: ID, head: "{not-json", ctx: CTX };
    anchor.entries.set(ID, structuredClone(retiredCorrupt));
    assert.deepEqual(verify(createAnchorCoordinator(anchor), { snapshot: valid(authority(3)) }),
      { action: "refuse", code: "instance-retired", reason: null });
    assert.deepEqual(anchor.log, []);
    assert.deepEqual(anchor.entries.get(ID), retiredCorrupt);
  }
});
