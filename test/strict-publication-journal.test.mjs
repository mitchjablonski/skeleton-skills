import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createStrictPublicationJournal, readStrictPublicationIntent } from "../lib/strict-publication-journal.mjs";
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

const signed = (domain, record) => {
  const payload = JSON.stringify(record);
  return Buffer.from(createHmac("sha256", key).update(domain).update(payload).digest("hex") + "\n" + payload);
};
const V1 = "skel/strict-publication-journal/v1\0", V2 = "skel/strict-publication-journal/v2\0";
const payloadOf = bytes => JSON.parse(bytes.subarray(65).toString("utf8"));
// roundHistoryVersion sits directly after completionEvidenceVersion.
const withHistory = (sequence, roundHistoryVersion = digest("6"), overrides = {}) => {
  const { previous, next, ...rest } = intent(sequence, overrides);
  return { ...rest, roundHistoryVersion, previous, next };
};

test("v2 writes reseal legacy format-1 entries and admit history intents", () => {
  // Every write, including the empty journal, is format 2 under the v2 domain.
  assert.equal(payloadOf(journal.createEmpty()).format, 2);
  assert.deepEqual(journal.createEmpty().subarray(0, 64).toString(),
    signed(V2, { format: 2, projectId, entries: [], pending: null }).subarray(0, 64).toString());

  // A legacy journal (format 1, v1 domain) with one completed entry still replays.
  const legacy = signed(V1, fixtureRecord([intent(1)]));
  assert.deepEqual(journal.inspect(legacy), { completed: pointer(1), pending: null });
  assert.deepEqual(journal.begin(legacy, intent(1)), { kind: "completed", next: pointer(1) });

  // The first write reseals the legacy entry under v2 and may add a history intent.
  const second = withHistory(2);
  const created = journal.begin(legacy, second);
  assert.equal(created.kind, "created");
  const resealed = payloadOf(created.bytes);
  assert.equal(resealed.format, 2);
  assert.deepEqual(resealed.entries, [intent(1)]);
  assert.deepEqual(resealed.pending, second);
  assert.deepEqual(created.bytes, signed(V2, resealed));
  const done = journal.complete(created.bytes, "req-2", pointer(2));

  // Mixed entries replay; exact retries of both shapes return their outcomes.
  assert.deepEqual(journal.begin(done, intent(1)), { kind: "completed", next: pointer(1) });
  assert.deepEqual(journal.begin(done, { ...second }), { kind: "completed", next: pointer(2) });
  // A retry that adds, drops or changes the history digest is a reused request.
  assert.throws(() => journal.begin(done, withHistory(2, digest("7"))), /request reused/);
  assert.throws(() => journal.begin(done, intent(2)), /request reused/);
  assert.throws(() => journal.begin(done, withHistory(1)), /request reused/);
  // A legacy-shaped new intent is still accepted after history intents.
  assert.equal(journal.begin(done, intent(3)).kind, "created");
});

test("format and domain must agree, and format 1 holds only legacy intents", () => {
  const empty = { format: 2, projectId, entries: [], pending: null };
  // A v1-domain record claiming format 2, and a v2-domain record claiming format 1.
  assert.throws(() => journal.inspect(signed(V1, empty)), /history/);
  assert.throws(() => journal.inspect(signed(V2, { ...empty, format: 1 })), /history/);
  // A history intent inside a format-1 record is refused, as entry or pending.
  assert.throws(() => journal.inspect(signed(V1, fixtureRecord([withHistory(1)]))), /journal record/);
  assert.throws(() => journal.inspect(signed(V1, fixtureRecord([], withHistory(1)))), /journal record/);
  // The same intents are fine under format 2.
  assert.deepEqual(journal.inspect(signed(V2, { ...empty, entries: [withHistory(1)] })),
    { completed: pointer(1), pending: null });
  // Noncanonical key order (history digest before completionEvidenceVersion) is refused.
  const { roundHistoryVersion, ...rest } = withHistory(1);
  const reordered = { roundHistoryVersion, ...rest };
  assert.throws(() => journal.inspect(signed(V2, { ...empty, entries: [reordered] })), /noncanonical/);
  // A malformed history digest is refused.
  assert.throws(() => journal.begin(journal.createEmpty(), withHistory(1, "A".repeat(64))), /digest/);
  assert.throws(() => journal.begin(journal.createEmpty(), withHistory(1, null)), /digest/);
});

test("the shared intent reader admits the history shape only when asked", () => {
  const legacy = intent(1), history = withHistory(1);
  assert.deepEqual(readStrictPublicationIntent(legacy, projectId), legacy);
  // Default (used by the human authority until its v3 slice): history refused.
  assert.throws(() => readStrictPublicationIntent(history, projectId), /journal record/);
  assert.deepEqual(readStrictPublicationIntent(history, projectId, { history: "allowed" }), history);
  assert.deepEqual(readStrictPublicationIntent(legacy, projectId, { history: "allowed" }), legacy);
  assert.throws(() => readStrictPublicationIntent(legacy, projectId, { history: "required" }), /history option/);
});
