// #99/X11: anchor verification and enrollment decisions (lib/strict-anchor-verify.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors";
// these cover the decision tables only, not anchor storage, locks or syncs.
import test from "node:test";
import assert from "node:assert/strict";
import { anchorHeadOf, serializeAnchorHead } from "../lib/strict-anchor-head.mjs";
import { decideAnchorRead, decideEnrollmentConversion, decideEnrollmentStart, isInitialAnchorHead } from "../lib/strict-anchor-verify.mjs";

const ID = "a".repeat(64), OTHER = "b".repeat(64);
const TOKEN = "1".repeat(64);
const entryOf = i => ({ intent: { requestId: `r${i}` } });
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => entryOf(i)) });
const human = commandCap => ({ commands: [], policy: { commandCap } });
const pendingFor = (record = authority(0), kind = "authority") => ({ instanceId: ID, token: TOKEN,
  initialHead: serializeAnchorHead(anchorHeadOf(kind, record)) });
const valid = record => ({ state: "valid", record });
const live = (record, kind = "authority") => ({ status: "live", instanceId: ID, head: anchorHeadOf(kind, record) });
const read = over => decideAnchorRead({ kind: "authority", instanceId: ID, store: valid(authority(2)), entry: live(authority(2)),
  pending: null, locked: true, ...over });
const refusal = (code, reason = null) => ({ action: "refuse", code, reason });

test("live entry: accept, locked roll-forward, unlocked retry, rollback refuses (vectors 1, 3, 15, 33, 36)", () => {
  assert.deepEqual(read({}), { action: "accept" });
  const forward = read({ store: valid(authority(3)) });
  assert.equal(forward.action, "roll-forward"); // vectors 3 and 15: interrupted commit or older anchor
  assert.deepEqual(forward.head, anchorHeadOf("authority", authority(3)));
  assert.deepEqual(read({ store: valid(authority(3)), locked: false }), { action: "retry" }); // vector 36
  assert.deepEqual(read({ store: valid(authority(1)) }), refusal("rollback-detected", "journal-behind")); // vectors 1, 33
  assert.deepEqual(read({ store: valid(authority(1)), locked: false }), refusal("rollback-detected", "journal-behind"));
  // Stored entries may carry the canonical head text.
  assert.deepEqual(read({ entry: { ...live(authority(2)), head: serializeAnchorHead(anchorHeadOf("authority", authority(2))) } }),
    { action: "accept" });
});

test("retired, missing store and invalid store (vectors 14, 17, 35)", () => {
  const retired = { ...live(authority(2)), status: "retired" };
  assert.deepEqual(read({ entry: retired }), refusal("instance-retired")); // vector 17
  assert.deepEqual(read({ entry: retired, store: valid(authority(9)) }), refusal("instance-retired"));
  assert.deepEqual(read({ entry: retired, store: { state: "absent" } }), refusal("instance-retired"));
  assert.deepEqual(read({ store: { state: "absent" } }), refusal("store-missing")); // vector 14
  assert.deepEqual(read({ store: { state: "invalid" } }), refusal("store-invalid"));
  // Vector 35: a pending enrollment whose directory holds no valid record refuses; nothing cancels it.
  assert.deepEqual(read({ entry: null, store: { state: "invalid" }, pending: { instanceId: ID } }), refusal("store-invalid"));
});

test("no entry: anchor-missing however initial the store looks (vectors 13, 26, 27, 28)", () => {
  assert.deepEqual(read({ entry: null }), refusal("anchor-missing", "no-entry")); // vectors 13, 26
  assert.deepEqual(read({ entry: null, store: valid(authority(0)) }), refusal("anchor-missing", "no-entry")); // vector 27
  assert.deepEqual(read({ entry: null, store: valid(authority(0)), pending: { instanceId: OTHER } }),
    refusal("anchor-missing", "pending-names-other-instance")); // vector 28
});

test("pending enrollment resumes only the exact candidate at its initial head (vector 16)", () => {
  const pending = pendingFor();
  const resume = read({ entry: null, store: valid(authority(0)), pending });
  assert.equal(resume.action, "resume-enrollment");
  assert.ok(isInitialAnchorHead(resume.head));
  assert.deepEqual(read({ entry: null, store: valid(authority(0)), pending, locked: false }), { action: "retry" });
  assert.deepEqual(read({ entry: null, store: valid(authority(1)), pending }),
    refusal("anchor-missing", "pending-candidate-advanced"));
});

test("pending human enrollment requires the enrolled admission policy before resume", () => {
  const original = human(16);
  const pending = pendingFor(original, "human");
  const candidate = { kind: "human", entry: null, pending };
  assert.equal(read({ ...candidate, store: valid(original) }).action, "resume-enrollment");
  for (const locked of [true, false]) {
    assert.deepEqual(read({ ...candidate, store: valid(human(17)), locked }),
      refusal("anchor-missing", "pending-head-mismatch"));
  }
  assert.throws(() => read({ ...candidate, store: valid(original), pending: { ...pending, initialHead: undefined } }),
    /invalid anchor head/);
});

test("initial heads per store kind", () => {
  assert.ok(isInitialAnchorHead(anchorHeadOf("human", human(16))));
  assert.ok(!isInitialAnchorHead(anchorHeadOf("human", { ...human(16), finalOutput: { x: 1 } })));
  assert.ok(isInitialAnchorHead(anchorHeadOf("stop", { receipts: [], highestGeneration: 0 })));
  assert.ok(!isInitialAnchorHead(anchorHeadOf("stop", { receipts: [], highestGeneration: 1 })));
  assert.ok(!isInitialAnchorHead(anchorHeadOf("stop", { receipts: [], retiredGenerations: [{ s: 1 }], highestGeneration: 1 })));
  assert.ok(isInitialAnchorHead(anchorHeadOf("journal", { entries: [], pending: null })));
  assert.ok(!isInitialAnchorHead(anchorHeadOf("journal", { entries: [], pending: { requestId: "p" } })));
  assert.ok(!isInitialAnchorHead(anchorHeadOf("authority", authority(1))));
});

test("enrollment start never cancels a pending one or displaces a live instance (vectors 29, 34)", () => {
  assert.deepEqual(decideEnrollmentStart({ liveEntries: [], pending: null }), { action: "enroll" });
  assert.deepEqual(decideEnrollmentStart({ liveEntries: [], pending: { instanceId: OTHER } }), refusal("enrollment-pending")); // vector 34
  assert.deepEqual(decideEnrollmentStart({ liveEntries: [{ instanceId: OTHER }], pending: null }),
    refusal("context-live"));
});

test("enrollment conversion only for the exact pending entry (vector 34)", () => {
  const expected = pendingFor(human(16), "human");
  assert.deepEqual(decideEnrollmentConversion({ pendingNow: { ...expected }, expected }), { action: "convert" });
  assert.deepEqual(decideEnrollmentConversion({ pendingNow: null, expected }),
    refusal("enrollment-pending", "pending-cancelled")); // cancelled by the outside-host operation
  for (const pendingNow of [{ ...expected, instanceId: OTHER }, { ...expected, token: "2".repeat(64) },
    pendingFor(human(17), "human")]) {
    assert.deepEqual(decideEnrollmentConversion({ pendingNow, expected }), refusal("enrollment-pending", "pending-replaced"));
  }
  assert.throws(() => decideEnrollmentConversion({ pendingNow: expected, expected: { ...expected, token: undefined } }), /token/);
  assert.throws(() => decideEnrollmentConversion({ pendingNow: { ...expected, token: undefined }, expected }), /token/);
  assert.throws(() => decideEnrollmentConversion({ pendingNow: { ...expected, initialHead: undefined }, expected }), /invalid anchor head/);
});

test("malformed inputs throw instead of deciding", () => {
  assert.throws(() => read({ kind: "nope" }), /kind/);
  assert.throws(() => read({ locked: "yes" }), /locked/);
  assert.throws(() => read({ store: { state: "maybe" } }), /store state/);
  assert.throws(() => read({ entry: { ...live(authority(2)), status: "zombie" } }), /status/);
  assert.throws(() => read({ entry: { ...live(authority(2)), instanceId: "short" } }), /instance ID/);
  assert.throws(() => read({ instanceId: OTHER }), /another instance/);
  assert.throws(() => read({ entry: live({ entries: [], pending: null }, "journal") }), /kind mismatch/);
  assert.throws(() => read({ entry: { ...live(authority(2)), head: "{}" } }), /anchor head/);
  assert.throws(() => decideEnrollmentConversion({ pendingNow: null, expected: { token: "1".repeat(64) } }), /instance ID/);
});
