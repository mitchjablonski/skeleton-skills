import { test } from "node:test";
import assert from "node:assert/strict";
import { planStrictPublicationRecovery } from "../lib/strict-publication.mjs";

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
