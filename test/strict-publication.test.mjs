import { test } from "node:test";
import assert from "node:assert/strict";
import { createStrictPublicationCoordinator, planStrictPublicationRecovery } from "../lib/strict-publication.mjs";

const project = "example-project";
const old = { projectId: project, publicationId: "pub-1", sequence: 1, outputVersion: "a".repeat(64) };
const next = { projectId: project, publicationId: "pub-2", sequence: 2, outputVersion: "b".repeat(64) };
const pending = { previous: old, next };
const plan = (current, completed, intent) => planStrictPublicationRecovery(project, { current, completed, pending: intent });

test("without an intent, only a pointer agreeing with durable completion settles", () => {
  assert.deepEqual(plan(null, null, null), { kind: "settled", current: null });
  assert.deepEqual(plan({ ...old }, old, null), { kind: "settled", current: old });
  assert.equal(plan(next, old, null).kind, "refused");
  assert.equal(plan(old, null, null).kind, "refused");
  assert.equal(plan(null, old, null).kind, "refused");
  assert.equal(plan(old, old, undefined).kind, "refused");
  const zero = { ...old, sequence: 0 };
  assert.equal(plan(zero, zero, null).kind, "refused");
});

test("a pending intent plans exact replacement or completion without settling", () => {
  const replacement = plan({ ...old }, old, pending);
  assert.deepEqual(replacement, { kind: "replace-current", next });
  assert.deepEqual(plan({ ...next }, old, pending), { kind: "complete-current", next });
  assert.ok(Object.isFrozen(replacement.next));
  assert.notEqual(replacement.next, next);
});

test("a first publication can recover before or after the first pointer write", () => {
  const first = { previous: null, next: old };
  assert.deepEqual(plan(null, null, first), { kind: "replace-current", next: old });
  assert.deepEqual(plan(old, null, first), { kind: "complete-current", next: old });
  assert.equal(plan(null, null, { ...first, next }).kind, "refused");
});

test("absent, forged or divergent pointer state refuses a pending transition", () => {
  for (const current of [
    null, undefined, { ...old, sequence: 3 }, { ...old, outputVersion: next.outputVersion },
    { ...next, publicationId: "other" }, { ...next, projectId: "wrong-project" },
  ]) {
    assert.equal(plan(current, old, pending).kind, "refused");
  }
  assert.equal(plan(old, next, pending).kind, "refused");
});

test("malformed or inconsistent journal projections fail closed", () => {
  for (const intent of [
    { next },
    { ...pending, extra: true },
    { ...pending, previous: { ...old, extra: true } },
    { ...pending, next: { ...next, outputVersion: "bad-digest" } },
    { ...pending, next: { ...next, publicationId: old.publicationId } },
    { ...pending, next: { ...next, sequence: 4 } },
  ]) {
    assert.equal(plan(old, old, intent).kind, "refused");
  }
  let read = false;
  const unreadable = { get next() { read = true; return next; }, previous: old };
  const accessor = { ...old, get outputVersion() { read = true; return old.outputVersion; } };
  assert.equal(plan(old, old, unreadable).kind, "refused");
  assert.equal(plan(accessor, old, null).kind, "refused");
  assert.equal(read, false);
});

function publicationFixture() {
  let coordinator;
  let locked = false;
  let state = { current: old, completed: old, pending: { previous: old, next } };
  let failAt;
  let verified = true;
  const observedDuringWrite = [];
  const writes = [];
  const fail = step => { if (failAt === step) throw new Error(step); };
  const transaction = {
    readState() { fail("read"); return state; },
    verifyVersion() { return verified; },
    verifyPending(pointer) { return verified && pointer.publicationId === next.publicationId; },
    replaceCurrent(pointer) {
      fail("replace");
      writes.push("replace");
      state = { ...state, current: pointer };
      observedDuringWrite.push(coordinator.resolve().kind);
    },
    syncCurrent(pointer) {
      assert.deepEqual(state.current, pointer);
      assert.ok(state.pending);
      fail("sync");
      writes.push("sync");
    },
    completePending(pointer) {
      fail("before-complete");
      writes.push("complete");
      state = { ...state, completed: pointer, pending: null };
      fail("after-complete");
    },
  };
  const storage = {
    withTransaction(action) {
      if (locked) throw new Error("storage busy");
      locked = true;
      try { return action(transaction); } finally { locked = false; }
    },
  };
  const reopen = () => { coordinator = createStrictPublicationCoordinator(project, storage); return coordinator; };
  return {
    reopen, observedDuringWrite, writes,
    failAt(step) { failAt = step; },
    setVerified(value) { verified = value; },
  };
}

test("the offline coordinator withholds selection until pointer sync and durable completion", () => {
  const fixture = publicationFixture();
  const api = fixture.reopen();
  assert.deepEqual(api.resolve(), { kind: "unavailable" });
  assert.deepEqual(api.recover(), { kind: "selection", current: next });
  assert.deepEqual(fixture.writes, ["replace", "sync", "complete"]);
  assert.deepEqual(fixture.observedDuringWrite, ["unavailable"]);
  assert.deepEqual(api.resolve(), { kind: "selection", current: next });
});

test("recovery after interrupted sync or completion does not replace the pointer again", () => {
  for (const step of ["sync", "before-complete"]) {
    const fixture = publicationFixture();
    fixture.failAt(step);
    assert.deepEqual(fixture.reopen().recover(), { kind: "unavailable" });
    assert.deepEqual(fixture.reopen().resolve(), { kind: "unavailable" });
    fixture.failAt(undefined);
    assert.deepEqual(fixture.reopen().recover(), { kind: "selection", current: next });
    assert.equal(fixture.writes.filter(write => write === "replace").length, 1);
    assert.equal(fixture.writes.at(-1), "complete");
  }
});

test("a lost completion acknowledgement reconciles without repeating a write", () => {
  const fixture = publicationFixture();
  fixture.failAt("after-complete");
  assert.deepEqual(fixture.reopen().recover(), { kind: "unavailable" });
  assert.deepEqual(fixture.writes, ["replace", "sync", "complete"]);
  assert.deepEqual(fixture.reopen().recover(), { kind: "selection", current: next });
  assert.deepEqual(fixture.writes, ["replace", "sync", "complete"]);
});

test("unreadable storage or unverifiable objects refuse without writes", () => {
  const fixture = publicationFixture();
  fixture.failAt("read");
  const api = fixture.reopen();
  assert.deepEqual(api.resolve(), { kind: "unavailable" });
  assert.deepEqual(api.recover(), { kind: "unavailable" });
  fixture.failAt(undefined);
  fixture.setVerified(false);
  assert.deepEqual(api.recover(), { kind: "unavailable" });
  assert.deepEqual(fixture.writes, []);
  fixture.setVerified(true);
  assert.equal(api.recover().kind, "selection");
  fixture.setVerified(false);
  assert.equal(api.resolve().kind, "unavailable");
});
