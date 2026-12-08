// #99/X11: anchor coordinator over an injected anchor store (lib/strict-anchor-coordinator.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors".
// The anchor store is an in-memory fake; interleavings are simulated inside
// the caller's prove()/create() callbacks.
import test from "node:test";
import assert from "node:assert/strict";
import { anchorHeadOf, serializeAnchorHead } from "../lib/strict-anchor-head.mjs";
import { ANCHOR_COORDINATOR_REFUSAL_CODES, createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";

const ID = "a".repeat(64), OTHER = "b".repeat(64), T1 = "1".repeat(64), T2 = "2".repeat(64), CTX = "proj/s1";
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })) });
const valid = record => ({ state: "valid", record });
const INITIAL = serializeAnchorHead(anchorHeadOf("authority", authority(0)));

function fakeAnchor() {
  const entries = new Map(), pending = new Map(), log = [];
  let locked = false;
  const inLock = name => { if (!locked) throw Error(`${name} outside the anchor lock`); };
  return {
    entries, pending, log, isLocked: () => locked,
    withLock(fn) { if (locked) throw Error("anchor lock is not reentrant"); locked = true; try { return fn(); } finally { locked = false; } },
    readEntry(id) { inLock("readEntry"); return entries.get(id) ?? null; },
    readPending(ctx) { inLock("readPending"); return pending.get(ctx) ?? null; },
    readLiveEntries(ctx) { inLock("readLiveEntries"); return [...entries.values()].filter(e => e.status === "live" && e.ctx === ctx); },
    writeEntry(ctx, entry) { inLock("writeEntry"); log.push(["writeEntry", entry.instanceId, entry.head.prefixes.journal?.count]); entries.set(entry.instanceId, { ...entry, ctx }); },
    writePending(ctx, p) { inLock("writePending"); log.push(["writePending", p.instanceId]); pending.set(ctx, p); },
    clearPending(ctx, p) { inLock("clearPending"); assert.deepEqual(pending.get(ctx), p); log.push(["clearPending", p.instanceId]); pending.delete(ctx); },
    // Outside-host cancellation (writers stopped), for vector 34.
    cancel(ctx) { pending.delete(ctx); log.push(["cancel"]); },
  };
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
    create: () => steps.push(["create", anchor.log.length]), prove: () => steps.push(["prove", anchor.log.length]) });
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
    create: () => assert.fail("second creator must not create"), prove: () => {} });
  const result = c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    create: () => {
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
    create: () => {}, prove: () => { throw Error("EIO"); } }), /EIO/);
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
    create: () => assert.fail("must not create"), prove: () => {} });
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
    initialRecord: authority(0), create: freshOutside, prove: freshOutside }), { action: "accept" });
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
    create: () => assert.fail("must not create"), prove: () => {} });
  assert.deepEqual(attempt(), { action: "refuse", code: "instance-retired", reason: null });
  anchor.entries.set(ID, { status: "live", instanceId: ID, head: anchorHeadOf("authority", authority(3)), ctx: "other" });
  assert.deepEqual(attempt(), { action: "refuse", code: "context-live", reason: null });
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.entries.get(ID).ctx, "other");
});

test("enroll validates before writing anything durable", () => {
  const anchor = fakeAnchor();
  const c = createAnchorCoordinator(anchor);
  const base = { kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0), create: () => {}, prove: () => {} };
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
