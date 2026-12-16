// #99/X11: outside-host replacement and re-anchor (lib/strict-anchor-recovery.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors".
import test from "node:test";
import assert from "node:assert/strict";
import { anchorHeadOf, serializeAnchorHead } from "../lib/strict-anchor-head.mjs";
import { createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";
import { onBothStores } from "./strict-anchor-file-fixture.mjs";
import { createAnchorRecovery, REANCHORABLE_CODES } from "../lib/strict-anchor-recovery.mjs";

const ID = "a".repeat(64), NEW = "c".repeat(64), OTHER = "b".repeat(64), T1 = "1".repeat(64), CTX = "proj/s1";
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })) });
const valid = record => ({ state: "valid", record });
const text = n => serializeAnchorHead(anchorHeadOf("authority", authority(n)));

function fakeAnchor() {
  const entries = new Map(), pending = new Map(), events = [], writes = [], log = [];
  let locked = false;
  const inLock = name => { if (!locked) throw Error(`${name} outside the anchor lock`); };
  return {
    entries, pending, events, writes, log, isLocked: () => locked,
    withLock(fn) { if (locked) throw Error("anchor lock is not reentrant"); locked = true; try { return fn(); } finally { locked = false; } },
    readEntry(id) { inLock("readEntry"); return entries.get(id) ?? null; },
    readPending(ctx) { inLock("readPending"); return pending.get(ctx) ?? null; },
    readLiveEntries(ctx) { inLock("readLiveEntries"); return [...entries.values()].filter(e => e.status === "live" && e.ctx === ctx); },
    writeEntry(ctx, entry) { inLock("writeEntry"); writes.push([entry.status, entry.instanceId]); log.push(`write:${entry.status}`); entries.set(entry.instanceId, { ...entry, ctx }); },
    writePending(ctx, p) { inLock("writePending"); pending.set(ctx, p); },
    clearPending(ctx, p) { inLock("clearPending"); assert.deepEqual(pending.get(ctx), p); log.push("clear-pending"); pending.delete(ctx); },
    lose: id => entries.delete(id),
    checkEvents() { inLock("checkEvents"); },
    appendEvent(ctx, event) { inLock("appendEvent"); log.push(`event:${event.type}`); events.push({ ...event, ctx }); },
  };
}
const liveAt = (anchor, n, id = ID, ctx = CTX) => anchor.entries.set(id, { status: "live", instanceId: id, head: anchorHeadOf("authority", authority(n)), ctx });
let clock = 1000;
const recoveryFor = anchor => createAnchorRecovery(anchor, { now: () => ++clock });
const reanchorReq = (anchor, over = {}) => ({ kind: "authority", instanceId: ID, contextKey: CTX, snapshot: valid(authority(1)),
  confirm: () => { assert.equal(anchor.isLocked(), false, "confirm inside the lock"); return true; },
  prove: () => { assert.equal(anchor.isLocked(), false, "prove inside the lock"); }, ...over });
const read = (anchor, n, id = ID) => createAnchorCoordinator(anchor).verifyRead({ kind: "authority", instanceId: id, contextKey: CTX,
  snapshot: valid(authority(n)), locked: true, prove: () => {} });

test("re-anchor after rollback-detected: shows both heads, records the event, then opens (vector 13)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3);
  assert.equal(read(anchor, 1).code, "rollback-detected");
  let shown;
  const result = recoveryFor(anchor).reanchor(reanchorReq(anchor, { confirm: info => { shown = info; return true; } }));
  assert.deepEqual(result, { action: "accept", adoption: false });
  assert.deepEqual(shown, { code: "rollback-detected", anchoredHead: text(3), foundHead: text(1), adoption: false });
  assert.equal(anchor.events.length, 1);
  assert.deepEqual({ ...anchor.events[0], at: 0 }, { type: "reanchor", instanceId: ID, code: "rollback-detected", from: text(3), to: text(1), at: 0, ctx: CTX });
  assert.deepEqual(read(anchor, 1), { action: "accept" });
});

test("adoption of a pre-anchor store is a confirmed first re-anchor (vector 26)", () => {
  const anchor = fakeAnchor();
  assert.deepEqual(read(anchor, 2), { action: "refuse", code: "anchor-missing", reason: "no-entry" }); // never silently anchored
  const result = recoveryFor(anchor).reanchor(reanchorReq(anchor, { snapshot: valid(authority(2)) }));
  assert.deepEqual(result, { action: "accept", adoption: true });
  assert.equal(anchor.events[0].type, "adopt");
  assert.equal(anchor.events[0].from, null);
  assert.deepEqual(read(anchor, 2), { action: "accept" });
});

test("declined, stale, unneeded or non-re-anchorable requests change nothing", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3);
  const r = recoveryFor(anchor);
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { confirm: () => false })), { action: "refuse", code: "reanchor-declined", reason: null });
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { confirm: () => "yes" })), { action: "refuse", code: "reanchor-declined", reason: null });
  // The anchor moved between the human's confirmation and the write.
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { prove: () => liveAt(anchor, 4) })), { action: "refuse", code: "reanchor-stale", reason: null });
  liveAt(anchor, 3);
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { prove: () => { throw Error("EIO"); } })), { action: "refuse", code: "store-unsynced", reason: "reanchor" });
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { snapshot: valid(authority(3)) })), { action: "refuse", code: "reanchor-not-needed", reason: "accept" });
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { snapshot: { state: "invalid" } })), { action: "refuse", code: "store-invalid", reason: "not-reanchorable" });
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { snapshot: { state: "absent" } })), { action: "refuse", code: "store-missing", reason: "not-reanchorable" });
  assert.deepEqual(anchor.events, []);
  assert.deepEqual(anchor.writes, []);
  assert.deepEqual(REANCHORABLE_CODES, ["rollback-detected", "anchor-missing"]);
});

test("a pending enrollment for the context blocks re-anchor", () => {
  const anchor = fakeAnchor(); anchor.pending.set(CTX, { instanceId: OTHER, token: T1, initialHead: text(0) });
  assert.deepEqual(recoveryFor(anchor).reanchor(reanchorReq(anchor)), { action: "refuse", code: "enrollment-pending", reason: "pending-for-context" });
  assert.deepEqual(anchor.writes, []);
});

test("adoption never displaces another live instance under the context", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 5, OTHER);
  let asked = false;
  assert.deepEqual(recoveryFor(anchor).reanchor(reanchorReq(anchor, { confirm: () => { asked = true; return true; } })),
    { action: "refuse", code: "context-live", reason: null });
  assert.equal(asked, false, "the human is never asked to confirm a refused adoption");
  assert.deepEqual(anchor.writes, []);
});

test("replacement: retire, then enroll the new instance; the old one is retired forever (vectors 17, 26)", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 4);
  anchor.pending.set(CTX, { instanceId: OTHER, token: T1, initialHead: text(0) }); // stale pending, cancelled
  const r = recoveryFor(anchor);
  assert.deepEqual(r.retireContext({ contextKey: CTX }), { action: "retired", retired: [ID], cancelledPending: true });
  assert.deepEqual(anchor.events.map(e => e.type), ["cancel-pending", "retire"]);
  assert.equal(anchor.events[1].head, text(4));
  const enrolled = createAnchorCoordinator(anchor).enroll({ kind: "authority", contextKey: CTX, instanceId: NEW, token: T1,
    initialRecord: authority(0), storeAbsent: () => true, create: () => {}, prove: () => {} });
  assert.deepEqual(enrolled, { action: "accept" });
  assert.deepEqual(read(anchor, 0, NEW), { action: "accept" });
  assert.deepEqual(read(anchor, 4), { action: "refuse", code: "instance-retired", reason: null }); // old record restored
  // A retired instance can never be re-anchored or adopted.
  assert.deepEqual(r.reanchor(reanchorReq(anchor, { snapshot: valid(authority(4)) })), { action: "refuse", code: "instance-retired", reason: "not-reanchorable" });
});

test("restarts after each replacement step end completed or refusing, never with the old instance accepted (vector 29)", () => {
  // After step 1 (retired), possibly repeated.
  const anchor = fakeAnchor(); liveAt(anchor, 4);
  const r = recoveryFor(anchor);
  r.retireContext({ contextKey: CTX });
  assert.deepEqual(r.retireContext({ contextKey: CTX }), { action: "retired", retired: [], cancelledPending: false }); // idempotent
  assert.equal(read(anchor, 4).code, "instance-retired");
  // After step 2 (old directory moved aside): the old store is absent; the retired entry still wins.
  assert.equal(createAnchorCoordinator(anchor).verifyRead({ kind: "authority", instanceId: ID, contextKey: CTX,
    snapshot: { state: "absent" }, locked: true, prove: () => {} }).code, "instance-retired");
  // A crash inside step 3 after the pending write: the new store resumes, the old stays retired.
  const coordinator = createAnchorCoordinator(anchor);
  assert.throws(() => coordinator.enroll({ kind: "authority", contextKey: CTX, instanceId: NEW, token: T1, initialRecord: authority(0),
    storeAbsent: () => true, create: () => {}, prove: () => { throw Error("crash"); } }), /crash/);
  assert.equal(read(anchor, 4).code, "instance-retired");
  assert.deepEqual(read(anchor, 0, NEW), { action: "accept" }); // resumed from its pending enrollment
  // A stale pending enrollment for the context at retire time is cancelled and recorded, not resumed.
  const stale = fakeAnchor(); liveAt(stale, 2);
  stale.pending.set(CTX, { instanceId: NEW, token: T1, initialHead: text(0) });
  recoveryFor(stale).retireContext({ contextKey: CTX });
  assert.equal(stale.pending.size, 0);
  assert.equal(read(stale, 0, NEW).code, "anchor-missing");
});

// Stops the process after the nth durable step of one operation (0: before any).
// The file store has no event log yet, so events are kept here for both stores.
function crashAfter(store, events, n) {
  const stepped = { ...store, checkEvents() {}, appendEvent: (key, event) => { events.push(event.type); } };
  for (const name of ["appendEvent", "writeEntry", "clearPending"]) {
    const step = stepped[name];
    stepped[name] = (key, value) => {
      if (n === 0) throw Error("crash");
      step(key, value);
      if (--n === 0) throw Error("crash");
    };
  }
  return createAnchorRecovery(stepped, { now: () => 1 });
}

onBothStores(fakeAnchor)("retireContext: a crash at any step never lets a lost retired entry be enrolled again", newAnchor => {
  // State left by the crash, and what a read says once the entry is lost too.
  // Before the cancellation it is still the interrupted enrollment, so it resumes.
  const expected = [["live", true, "accept"], ["live", true, "accept"], ["live", false, "anchor-missing"],
    ["live", false, "anchor-missing"], ["retired", false, "anchor-missing"]];
  expected.forEach(([status, pending, afterLoss], n) => {
    for (const lost of [true, false]) {
      const anchor = newAnchor(), store = anchor.openStore?.(CTX) ?? anchor, events = [];
      // A conversion that crashed before its last step, with no locked read since.
      store.withLock(() => {
        store.writePending(CTX, { instanceId: ID, token: T1, initialHead: text(0) });
        store.writeEntry(CTX, { status: "live", instanceId: ID, head: anchorHeadOf("authority", authority(0)) });
      });
      const state = () => store.withLock(() => [store.readEntry(ID)?.status, store.readPending(CTX) !== null]);
      const reread = () => { const { action, code } = read(store, 0); return code ?? action; };
      assert.throws(() => crashAfter(store, events, n).retireContext({ contextKey: CTX }), /crash/);
      assert.deepEqual(state(), [status, pending], `after step ${n}`);
      if (lost) {
        anchor.lose(ID);
        assert.equal(reread(), afterLoss, `entry lost after step ${n}`);
        continue;
      }
      // A re-run completes the retirement, with both events recorded.
      crashAfter(store, events, Infinity).retireContext({ contextKey: CTX });
      assert.deepEqual(state(), ["retired", false], `re-run after step ${n}`);
      assert.deepEqual([...new Set(events)], ["cancel-pending", "retire"]);
      assert.equal(reread(), "instance-retired");
    }
  });
});

onBothStores(fakeAnchor)("a failed clear stops the retirement", newAnchor => {
  const anchor = newAnchor(), store = anchor.openStore?.(CTX) ?? anchor, events = [];
  store.withLock(() => {
    store.writePending(CTX, { instanceId: ID, token: T1, initialHead: text(0) });
    store.writeEntry(CTX, { status: "live", instanceId: ID, head: anchorHeadOf("authority", authority(0)) });
  });
  const failing = { ...store, checkEvents() {}, appendEvent: (key, event) => { events.push(event); }, clearPending() { throw Error("EIO"); } };
  assert.throws(() => createAnchorRecovery(failing, { now: () => 1 }).retireContext({ contextKey: CTX }), /EIO/);
  assert.deepEqual(events, [{ type: "cancel-pending", instanceId: ID, token: T1, at: 1 }]);
  assert.equal(store.withLock(() => store.readEntry(ID)).status, "live");
});

test("recovery input and store validation", () => {
  assert.throws(() => createAnchorRecovery({ withLock() {} }, { now: () => 1 }), /lacks/);
  const anchor = fakeAnchor();
  assert.throws(() => createAnchorRecovery(anchor), /clock/);
  assert.throws(() => recoveryFor(anchor).reanchor(reanchorReq(anchor, { instanceId: "x" })), /instance ID/);
  assert.throws(() => recoveryFor(anchor).reanchor(reanchorReq(anchor, { confirm: undefined })), /confirm and prove/);
  assert.throws(() => createAnchorRecovery(anchor, { now: () => -1 }).retireContext({ contextKey: CTX }), /clock/);
});

test("every recovery event is recorded before the anchor write it describes", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3);
  anchor.pending.set(CTX, { instanceId: NEW, token: T1, initialHead: text(0) });
  recoveryFor(anchor).retireContext({ contextKey: CTX });
  assert.deepEqual(anchor.log, ["event:cancel-pending", "clear-pending", "event:retire", "write:retired"]);
  const again = fakeAnchor(); liveAt(again, 3);
  recoveryFor(again).reanchor(reanchorReq(again));
  assert.deepEqual(again.log, ["event:reanchor", "write:live"]);
});

test("a retire between confirmation and the write refuses, and the instance stays retired", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3);
  const recovery = recoveryFor(anchor);
  const result = recovery.reanchor(reanchorReq(anchor, { confirm: () => { recovery.retireContext({ contextKey: CTX }); return true; } }));
  assert.deepEqual(result, { action: "refuse", code: "reanchor-stale", reason: null });
  assert.equal(anchor.entries.get(ID).status, "retired");
  assert.deepEqual(anchor.events.map(e => e.type), ["retire"]);
  assert.equal(read(anchor, 1).code, "instance-retired");
});

test("a pending enrollment that appears between confirmation and the write refuses", () => {
  const anchor = fakeAnchor(); liveAt(anchor, 3);
  const result = recoveryFor(anchor).reanchor(reanchorReq(anchor, { confirm: () => {
    anchor.pending.set(CTX, { instanceId: NEW, token: T1, initialHead: text(0) }); return true; } }));
  assert.deepEqual(result, { action: "refuse", code: "reanchor-stale", reason: null });
  assert.deepEqual(anchor.events, []);
  assert.equal(read(anchor, 1).code, "rollback-detected");
});

test("another instance enrolled while the human confirms an adoption refuses context-live under the lock", () => {
  const anchor = fakeAnchor();
  const coordinator = createAnchorCoordinator(anchor);
  const result = recoveryFor(anchor).reanchor(reanchorReq(anchor, { snapshot: valid(authority(2)), confirm: () => {
    const enrolled = coordinator.enroll({ kind: "authority", instanceId: OTHER, contextKey: CTX, token: T1,
      initialRecord: authority(0), storeAbsent: () => true, create: () => {}, prove: () => {} });
    assert.equal(enrolled.action, "accept");
    return true;
  } }));
  assert.deepEqual(result, { action: "refuse", code: "context-live", reason: null });
  assert.equal(anchor.entries.has(ID), false);
  assert.deepEqual(anchor.events, []);
});
