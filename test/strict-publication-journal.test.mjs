import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createStrictPublicationJournal } from "../lib/strict-publication-journal.mjs";
import { planStrictPublicationRecovery } from "../lib/strict-publication.mjs";

const projectId = "example-project";
const key = Buffer.alloc(32, 42);
const journal = createStrictPublicationJournal(projectId, key);
const digest = digit => digit.repeat(64);
const pointer = sequence => ({ projectId, publicationId: `pub-${sequence}`, sequence, outputVersion: digest("a") });
const intent = (sequence, overrides = {}) => ({
  requestId: `req-${sequence}`, sessionId: "session", reviewRoundId: "round",
  approvedVersion: digest("1"), approvedCaptureVersion: digest("2"), finalCaptureVersion: digest("3"),
  coveragePolicyVersion: digest("4"), completionEvidenceVersion: digest("5"),
  previous: sequence === 1 ? null : pointer(sequence - 1), next: pointer(sequence), ...overrides,
});
const fixtureRecord = (entries, pending = null) => ({ format: 1, projectId, entries, pending });
function signedFixture(payload) {
  const mac = createHmac("sha256", key).update("skel/strict-publication-journal/v1\0").update(payload).digest("hex");
  return Buffer.from(mac + "\n" + payload);
}

test("journal retains one pending intent with exact coordinator recovery evidence", () => {
  const empty = journal.createEmpty();
  assert.deepEqual(journal.inspect(empty), { completed: null, pending: null });
  const first = intent(1);
  const pending = journal.begin(empty, first);
  assert.equal(pending.kind, "created");
  const view = journal.inspect(pending.bytes);
  assert.deepEqual(view, { completed: null, pending: first });
  assert.ok(Object.isFrozen(view.pending.next));
  assert.deepEqual(planStrictPublicationRecovery(projectId, {
    current: null, completed: view.completed, pending: { previous: view.pending.previous, next: view.pending.next },
  }),
    { kind: "replace-current", next: first.next });
  assert.deepEqual(journal.begin(pending.bytes, { ...first }), { kind: "pending", next: first.next });
  assert.throws(() => journal.begin(pending.bytes, intent(2)), /already pending/);
  assert.throws(() => journal.complete(pending.bytes, first.requestId, pointer(2)), /does not match/);
  assert.throws(() => journal.complete(pending.bytes, "other", first.next), /does not match/);
  const completed = journal.complete(pending.bytes, first.requestId, first.next);
  assert.deepEqual(journal.inspect(completed), { completed: first.next, pending: null });
  assert.deepEqual(planStrictPublicationRecovery(projectId, { ...journal.inspect(completed), current: first.next }),
    { kind: "settled", current: first.next });
  assert.deepEqual(journal.inspect(pending.bytes), view, "proposing completion does not mutate the old journal");
});

test("request identity binds the complete intent and keeps historical outcomes", () => {
  const one = journal.begin(journal.createEmpty(), intent(1));
  assert.throws(() => journal.begin(one.bytes, intent(1, { sessionId: "different" })), /request reused/);
  const doneOne = journal.complete(one.bytes, "req-1", pointer(1));
  const two = journal.begin(doneOne, intent(2));
  assert.equal(two.kind, "created");
  const doneTwo = journal.complete(two.bytes, "req-2", pointer(2));
  assert.deepEqual(journal.begin(doneTwo, intent(1)), { kind: "completed", next: pointer(1) });
  for (const [name, value] of [
    ["approvedVersion", digest("6")], ["finalCaptureVersion", digest("7")],
    ["completionEvidenceVersion", digest("8")], ["coveragePolicyVersion", digest("9")],
    ["next", { ...pointer(1), outputVersion: digest("0") }], ["previous", pointer(2)],
  ]) {
    assert.throws(() => journal.begin(doneTwo, intent(1, { [name]: value })), /request reused/, name);
  }
  assert.throws(() => journal.begin(doneTwo, intent(3, { next: { ...pointer(3), publicationId: "pub-1" } })), /conflicting/);
  assert.throws(() => journal.begin(doneTwo, intent(4)), /conflicting/);
  assert.throws(() => journal.begin(doneTwo, intent(3, { extra: true })), /invalid/);
});

test("the journal rejects unauthenticated, wrong-project and noncanonical bytes", () => {
  const bytes = journal.createEmpty();
  const edited = Buffer.from(bytes);
  edited[edited.length - 2] ^= 1;
  assert.throws(() => journal.inspect(edited), /authentication/);
  assert.throws(() => createStrictPublicationJournal(projectId, Buffer.alloc(32, 7)).inspect(bytes), /authentication/);
  assert.throws(() => createStrictPublicationJournal("different", key).inspect(bytes), /invalid publication journal history/);
  assert.throws(() => journal.inspect(bytes.subarray(0, 65)), /envelope/);
  assert.throws(() => journal.inspect(Buffer.alloc(4 * 1024 * 1024 + 1)), /envelope/);
  assert.throws(() => journal.inspect(signedFixture(" " + JSON.stringify(fixtureRecord([])))), /noncanonical/);
  assert.throws(() => journal.inspect(signedFixture(JSON.stringify(fixtureRecord([intent(2)])))), /conflicting/);
  assert.throws(() => journal.inspect(signedFixture(JSON.stringify(fixtureRecord([
    intent(1), intent(2, { requestId: "req-1" }),
  ])))), /conflicting/);
});

test("a full journal still resolves retained exact requests without evicting entries", () => {
  const entries = Array.from({ length: 1024 }, (_, i) => intent(i + 1));
  const full = signedFixture(JSON.stringify(fixtureRecord(entries)));
  assert.deepEqual(journal.inspect(full), { completed: pointer(1024), pending: null });
  assert.deepEqual(journal.begin(full, intent(1)), { kind: "completed", next: pointer(1) });
  assert.throws(() => journal.begin(full, intent(1, { reviewRoundId: "different" })), /request reused/);
  assert.throws(() => journal.begin(full, intent(1025)), /journal full/);
  const overLimit = signedFixture(JSON.stringify(fixtureRecord(entries, intent(1025))));
  assert.throws(() => journal.inspect(overLimit), /invalid publication journal history/);
});
