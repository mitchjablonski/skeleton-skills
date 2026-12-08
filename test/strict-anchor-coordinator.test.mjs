// #99/X11: anchor coordinator over an injected anchor store (lib/strict-anchor-coordinator.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors".
// The anchor store is an in-memory fake; interleavings are simulated inside
// the caller's prove()/create() callbacks.
import test from "node:test";
import assert from "node:assert/strict";
import { anchorHeadOf, serializeAnchorHead } from "../lib/strict-anchor-head.mjs";
import { createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";

const ID = "a".repeat(64), OTHER = "b".repeat(64), T1 = "1".repeat(64), T2 = "2".repeat(64), CTX = "proj/s1";
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })) });
const valid = record => ({ state: "valid", record });
const pendingFor = (token = T1) => ({ instanceId: ID, token,
  initialHead: serializeAnchorHead(anchorHeadOf("authority", authority(0))) });

function fakeAnchor() {
  const entries = new Map(), pending = new Map(), log = [];
  let locked = false;
  const inLock = name => { if (!locked) throw Error(`${name} outside the anchor lock`); };
  return {
    entries, pending, log,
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

test("malformed or advanced enrollments fail before writing pending state or creating a store", () => {
  const anchor = fakeAnchor();
  const c = createAnchorCoordinator(anchor);
  const request = { kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    create: () => assert.fail("invalid enrollment must not create"), prove: () => assert.fail("must not prove") };
  assert.throws(() => c.enroll({ ...request, instanceId: "bad" }), /instance ID/);
  assert.throws(() => c.enroll({ ...request, token: "bad" }), /enrollment token/);
  assert.throws(() => c.enroll({ ...request, initialRecord: authority(1) }), /head must be initial/);
  assert.throws(() => c.enroll({ ...request, prove: undefined }), /durability callbacks/);
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.pending.size, 0);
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
  assert.deepEqual(anchor.pending.get(CTX), pendingFor());
  assert.equal(anchor.entries.size, 0);
  // Restart: a locked read resumes the exact candidate after proving durability.
  let proofFails = true;
  const resumeAttempt = () => verify(c, { snapshot: valid(authority(0)), prove: () => { if (proofFails) throw Error("EIO"); } });
  assert.deepEqual(resumeAttempt(), { action: "refuse", code: "store-unsynced", reason: "resume-enrollment" });
  assert.deepEqual(anchor.pending.get(CTX), pendingFor()); // pending stays, no live entry
  assert.equal(anchor.entries.size, 0);
  proofFails = false;
  assert.deepEqual(resumeAttempt(), { action: "accept" });
  assert.equal(anchor.entries.get(ID).status, "live");
  assert.equal(anchor.pending.size, 0);
  // One step beyond the initial head with no live entry refuses (checked before resume in a fresh context).
  const fresh = fakeAnchor(); fresh.pending.set(CTX, pendingFor());
  assert.deepEqual(verify(createAnchorCoordinator(fresh), { snapshot: valid(authority(1)) }),
    { action: "refuse", code: "anchor-missing", reason: "pending-candidate-advanced" });
  assert.deepEqual(fresh.log, []);
});

test("resume refuses when the pending creator changes during proof", () => {
  const anchor = fakeAnchor();
  anchor.pending.set(CTX, pendingFor());
  const replacement = pendingFor(T2);
  const result = verify(createAnchorCoordinator(anchor), { snapshot: valid(authority(0)),
    prove: () => anchor.pending.set(CTX, replacement) });
  assert.deepEqual(result, { action: "refuse", code: "enrollment-pending", reason: "pending-replaced" });
  assert.deepEqual(anchor.log, []);
  assert.equal(anchor.pending.get(CTX), replacement);
});

test("an ordinary enrollment never displaces a live instance", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3, OTHER);
  const c = createAnchorCoordinator(anchor);
  const result = c.enroll({ kind: "authority", contextKey: CTX, instanceId: ID, token: T1, initialRecord: authority(0),
    create: () => assert.fail("must not create"), prove: () => {} });
  assert.deepEqual(result, { action: "refuse", code: "context-live", reason: null });
  assert.deepEqual(anchor.log, []);
});
