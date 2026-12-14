// #99/X11: tier-independent anchor core (lib/strict-anchor-head.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors";
// Includes offline entry bytes and descriptor reads. No Windows anchor or durability claims.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decideAnchorRead } from "../lib/strict-anchor-verify.mjs";
import { MAX_ANCHOR_ENTRY_BYTES, parseAnchorEntry, readAnchorEntry, serializeAnchorEntry } from "../lib/strict-anchor-entry.mjs";
import { createHumanAuthorityRecord, HUMAN_AUTHORITY_POLICY, parseHumanAuthorityRecord } from "../lib/strict-human-authority.mjs";
import {
  ANCHOR_HEAD_FORMAT, anchorHeadOf, authorityInstanceId, canonicalAnchorJson, compareAnchorHead,
  humanRecordInstanceId, journalInstanceId, parseAnchorHead, serializeAnchorHead, stopStoreInstanceId,
} from "../lib/strict-anchor-head.mjs";

const deepFreeze = value => {
  if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};
const entry = i => ({ intent: { requestId: `r${i}`, action: "approve" }, result: { kind: "committed", revision: i } });
const authority = n => deepFreeze({ protocolVersion: 2, initialState: { phase: "skeleton", revision: 0 }, state: { revision: n },
  journal: Array.from({ length: n }, (_, i) => entry(i)) });
const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
  commandCap: 16, authorityCap: 8 };
const human = (n, finalOutput) => deepFreeze({ format: "h", initial: { epoch: { epochId: "e0", keyHex: "aa" } },
  policy, commands: Array.from({ length: n }, (_, i) => ({ command: { requestId: `c${i}` }, at: i })),
  ...(finalOutput === undefined ? {} : { finalOutput }) });
const intent = (i, next = `v${i}`) => ({ requestId: `p${i}`, previous: i ? `v${i - 1}` : null, next });
const journal = (n, pending = null, format = 2) => deepFreeze({ format, projectId: "proj",
  entries: Array.from({ length: n }, (_, i) => intent(i)), pending });
const receipt = s => ({ generationSequence: s, kind: "graceful" });
const retirement = s => ({ generationSequence: s, kind: "aborted" });
const stop = ({ receipts = [], retired, highest }) => deepFreeze({ format: 1, context: { projectId: "proj", sessionId: "s" },
  highestGeneration: highest, activeGeneration: null, receipts: receipts.map(receipt),
  ...(retired === undefined ? {} : { retiredGenerations: retired.map(retirement) }) });

const cmp = (kind, anchoredRecord, current) => compareAnchorHead(anchorHeadOf(kind, anchoredRecord), current);
const refuses = (result, reason) => assert.deepEqual(result, { order: "refuse", reason });
const LATER = { order: "later", reason: null }, EQUAL = { order: "equal", reason: null };

test("authority record: equal, roll-forward, and vectors 1, 2 and 6 refuse", () => {
  assert.deepEqual(cmp("authority", authority(3), authority(3)), EQUAL);
  assert.deepEqual(cmp("authority", authority(3), authority(5)), LATER);
  refuses(cmp("authority", authority(3), authority(2)), "journal-behind"); // vector 1
  const rewritten = structuredClone(authority(3)); rewritten.journal[0].result.revision = 99;
  refuses(cmp("authority", authority(3), rewritten), "journal-diverged"); // vector 2
  const advancedOld = structuredClone(authority(5)); advancedOld.journal[1].intent.action = "reshape";
  refuses(cmp("authority", authority(3), advancedOld), "journal-diverged"); // vector 6
});

test("human record: finalOutput order (n,unset) < (n,F) < (m>n,F); vectors 10 and 11 refuse", () => {
  const F = { requestId: "fin", digest: "d1" }, G = { requestId: "fin", digest: "d2" };
  assert.deepEqual(cmp("human", human(2), human(2, F)), LATER); // vector 4 shape: no command added
  assert.deepEqual(cmp("human", human(2, F), human(3, F)), LATER);
  assert.deepEqual(cmp("human", human(2, F), human(2, F)), EQUAL);
  assert.deepEqual(cmp("human", human(2), human(4)), LATER);
  refuses(cmp("human", human(2, F), human(2)), "finalOutput-behind"); // vector 10
  refuses(cmp("human", human(2, F), human(2, G)), "finalOutput-diverged"); // vector 10
  refuses(cmp("human", human(2, F), human(3, G)), "finalOutput-diverged");
  const rewritten = structuredClone(human(3, F)); rewritten.commands[1].at = 42;
  refuses(cmp("human", human(3, F), rewritten), "commands-diverged"); // vector 11
  refuses(cmp("human", human(3, F), human(2, F)), "commands-behind");
});

test("human record: a different admission policy refuses for the same instance", () => {
  const state = { protocolVersion: 2, projectId: "project", sessionId: "session", reviewRoundId: "round",
    phase: "skeleton", revision: 0, reviewVersion: "a".repeat(64), captureVersion: "b".repeat(64),
    approvedVersion: null, approvedCaptureVersion: null };
  const epoch = { epochId: "epoch", reviewRoundId: state.reviewRoundId, keyHex: "c".repeat(64) };
  const original = parseHumanAuthorityRecord(createHumanAuthorityRecord({ state, epoch, policy }));
  const changed = parseHumanAuthorityRecord(createHumanAuthorityRecord({ state, epoch,
    policy: { ...policy, commandCap: policy.commandCap + 1 } }));
  assert.ok(original && changed);
  assert.equal(humanRecordInstanceId(original), humanRecordInstanceId(changed));
  const head = parseAnchorHead(serializeAnchorHead(anchorHeadOf("human", original)));
  assert.deepEqual(compareAnchorHead(head, original), EQUAL);
  refuses(compareAnchorHead(head, changed), "policy-mismatch");
  const missing = JSON.parse(serializeAnchorHead(head));
  delete missing.state.policy;
  assert.throws(() => parseAnchorHead(canonicalAnchorJson(missing)), /invalid/);
  // A policy rewrite that also appends a command still refuses (the policy is
  // checked at every later point, not only at the same command count).
  const rewrittenAhead = deepFreeze({ ...structuredClone(human(3)), policy: { ...policy, commandCap: 99 } });
  refuses(compareAnchorHead(anchorHeadOf("human", human(2)), rewrittenAhead), "policy-mismatch");
  // A malformed policy digest in stored head text refuses.
  const malformed = JSON.parse(serializeAnchorHead(head)); malformed.state.policy = "not-hex";
  assert.throws(() => parseAnchorHead(canonicalAnchorJson(malformed)), /invalid/);
  assert.throws(() => compareAnchorHead(malformed, original), /invalid/);
});

test("publication journal: pending order and vectors 5, 7, 8 and 24", () => {
  const P = intent(2), Q = intent(2, "other");
  assert.deepEqual(cmp("journal", journal(2), journal(2, P)), LATER); // vector 5 begin
  assert.deepEqual(cmp("journal", journal(2, P), journal(3)), LATER); // vector 5 complete
  assert.deepEqual(cmp("journal", journal(2, P), journal(4, intent(4))), LATER);
  assert.deepEqual(cmp("journal", journal(2, P), journal(2, P)), EQUAL);
  refuses(cmp("journal", journal(3), journal(2)), "entries-behind"); // vector 7: older sealed snapshot
  refuses(cmp("journal", journal(2, P), journal(2)), "pending-behind"); // vector 8
  refuses(cmp("journal", journal(2, P), journal(2, Q)), "pending-mismatch"); // vector 8
  const completedOther = structuredClone(journal(3)); completedOther.entries[2] = Q; // same requestId
  refuses(cmp("journal", journal(2, P), completedOther), "pending-mismatch"); // vector 24
  refuses(cmp("journal", journal(2, P), structuredClone({ ...completedOther, entries: [...completedOther.entries, intent(3)] })), "pending-mismatch");
});

test("stop store: componentwise order; vectors 12 and 25 refuse", () => {
  const base = stop({ receipts: [1], retired: [2], highest: 3 });
  assert.deepEqual(cmp("stop", base, base), EQUAL);
  assert.deepEqual(cmp("stop", base, stop({ receipts: [1], retired: [2], highest: 4 })), LATER);
  assert.deepEqual(cmp("stop", base, stop({ receipts: [1, 3], retired: [2], highest: 3 })), LATER);
  assert.deepEqual(cmp("stop", base, stop({ receipts: [1], retired: [2, 3], highest: 3 })), LATER);
  refuses(cmp("stop", base, stop({ receipts: [1], retired: [2], highest: 2 })), "generation-behind"); // vector 12
  refuses(cmp("stop", stop({ receipts: [1], retired: [2, 3], highest: 4 }), stop({ receipts: [1, 4], retired: [2], highest: 4 })),
    "incomparable"); // vector 25
  refuses(cmp("stop", base, stop({ receipts: [5], retired: [2], highest: 5 })), "receipts-diverged");
  refuses(cmp("stop", base, stop({ receipts: [], retired: [2], highest: 3 })), "receipts-behind");
  const rewrittenRetirement = structuredClone(base); rewrittenRetirement.retiredGenerations[0].kind = "checkpoint-restart";
  refuses(cmp("stop", base, rewrittenRetirement), "retirements-diverged");
  refuses(cmp("stop", base, stop({ receipts: [1], retired: [], highest: 3 })), "retirements-behind");
  // A v1 store with no retiredGenerations field has an empty retirement prefix.
  assert.deepEqual(cmp("stop", stop({ receipts: [1], highest: 1 }), stop({ receipts: [1], retired: [], highest: 1 })), EQUAL);
});

test("instance IDs: stable for one enrollment, new for each re-enrollment (vectors 17, 18, 23)", () => {
  const nonceA = Buffer.alloc(32, 1), nonceB = Buffer.alloc(32, 2);
  assert.equal(authorityInstanceId(authority(0), nonceA), authorityInstanceId(authority(7), nonceA)); // state moves, ID fixed
  assert.notEqual(authorityInstanceId(authority(0), nonceA), authorityInstanceId(authority(0), nonceB)); // vector 17
  const s = stop({ highest: 0 });
  assert.equal(stopStoreInstanceId(s, nonceA), stopStoreInstanceId(stop({ receipts: [1], highest: 1 }), nonceA.toString("hex")));
  assert.notEqual(stopStoreInstanceId(s, nonceA), stopStoreInstanceId(s, nonceB));
  const other = structuredClone(human(0)); other.initial.epoch.keyHex = "bb";
  assert.equal(humanRecordInstanceId(human(0)), humanRecordInstanceId(human(5, { x: 1 })));
  assert.notEqual(humanRecordInstanceId(human(0)), humanRecordInstanceId(other));
  const key = Buffer.alloc(32, 7);
  assert.equal(journalInstanceId(key, "proj"), journalInstanceId(key, "proj"));
  assert.notEqual(journalInstanceId(key, "proj"), journalInstanceId(key, "proj2")); // vector 18
  assert.notEqual(journalInstanceId(key, "proj"), journalInstanceId(Buffer.alloc(32, 8), "proj"));
  // Vector 23: the format-1-to-2 reseal changes neither the ID nor the head.
  assert.deepEqual(anchorHeadOf("journal", journal(2, null, 1)), anchorHeadOf("journal", journal(2, null, 2)));
  assert.throws(() => authorityInstanceId(authority(0), Buffer.alloc(16)), /32 bytes/);
  assert.throws(() => journalInstanceId(Buffer.alloc(31), "proj"), /key/);
});

test("vector 20: corrupt, oversized or non-canonical anchored heads refuse", () => {
  const head = anchorHeadOf("journal", journal(2, intent(2)));
  const text = serializeAnchorHead(head);
  assert.deepEqual(parseAnchorHead(text), head);
  assert.equal(JSON.parse(text).format, ANCHOR_HEAD_FORMAT);
  const reordered = JSON.stringify({ state: head.state, prefixes: head.prefixes, kind: head.kind, format: head.format });
  assert.throws(() => parseAnchorHead(reordered), /noncanonical/);
  assert.throws(() => parseAnchorHead(text + " "), /noncanonical/);
  assert.throws(() => parseAnchorHead(text.slice(0, -1)), /invalid/);
  assert.throws(() => parseAnchorHead(text.replace(/"digest":"[0-9a-f]/, '"digest":"G')), /invalid/);
  assert.throws(() => parseAnchorHead(" ".repeat(5000)), /invalid/);
  const extra = { ...JSON.parse(text), extra: 1 };
  assert.throws(() => parseAnchorHead(canonicalAnchorJson(extra)), /invalid/);
  const wrongKind = { ...JSON.parse(text), kind: "authority" }; // journal prefixes under another kind
  assert.throws(() => parseAnchorHead(canonicalAnchorJson(wrongKind)), /invalid/);
  const extraPrefix = JSON.parse(text); extraPrefix.prefixes.extra = { count: 0, digest: "0".repeat(64) };
  assert.throws(() => compareAnchorHead(extraPrefix, journal(2)), /invalid/);
  const extraState = JSON.parse(text); extraState.state.extra = null;
  assert.throws(() => compareAnchorHead(extraState, journal(2)), /invalid/);
  const extraPrefixField = JSON.parse(text); extraPrefixField.prefixes.entries.extra = 1;
  assert.throws(() => compareAnchorHead(extraPrefixField, journal(2)), /invalid/);
  const upper = JSON.parse(text); upper.prefixes.entries.digest = upper.prefixes.entries.digest.toUpperCase().replace(/^[0-9]/, "A");
  assert.throws(() => parseAnchorHead(canonicalAnchorJson(upper)), /invalid/);
  assert.throws(() => compareAnchorHead(upper, journal(2)), /invalid/);
  const negative = JSON.parse(text); negative.prefixes.entries.count = -1;
  assert.throws(() => compareAnchorHead(negative, journal(2)), /invalid/);
});

test("canonical encoding ignores key order and keeps unit boundaries", () => {
  assert.equal(canonicalAnchorJson({ b: 1, a: [true, null, "x"] }), canonicalAnchorJson({ a: [true, null, "x"], b: 1 }));
  assert.throws(() => canonicalAnchorJson({ a: undefined }), /undefined/);
  assert.throws(() => canonicalAnchorJson({ a: NaN }), /non-finite/);
  assert.throws(() => canonicalAnchorJson(new Map()), /non-plain/);
  // Same concatenated text, different unit boundaries: different heads.
  // [12] and [1,2] would collide on "12"/"1"+"2" without the per-unit length prefix.
  const one = anchorHeadOf("authority", { journal: [12] }), two = anchorHeadOf("authority", { journal: [1, 2] });
  assert.notEqual(one.prefixes.journal.digest, two.prefixes.journal.digest);
  // Kinds are domain-separated even with identical units.
  assert.notEqual(anchorHeadOf("authority", { journal: [] }).prefixes.journal.digest,
    anchorHeadOf("journal", { entries: [], pending: null }).prefixes.entries.digest);
});

test("comparison is pure: frozen inputs are read, never written", () => {
  const anchored = deepFreeze(structuredClone(anchorHeadOf("journal", journal(2, intent(2)))));
  const before = JSON.stringify(anchored);
  assert.deepEqual(compareAnchorHead(anchored, journal(3)), LATER);
  assert.equal(JSON.stringify(anchored), before);
});

const binding = { contextKey: "project/α", instanceId: "c".repeat(64), kind: "authority" };
const anchored = { status: "live", instanceId: binding.instanceId, head: anchorHeadOf("authority", authority(2)) };

test("X11 entry bytes round-trip every live and retired head into the verification table", () => {
  for (const [kind, record] of Object.entries({
    human: human(1, { version: 1 }), authority: authority(2),
    stop: stop({ receipts: [1], retired: [2], highest: 2 }), journal: journal(3, intent(3)),
  })) for (const status of ["live", "retired"]) {
    const { contextKey, instanceId } = binding;
    const head = anchorHeadOf(kind, record);
    const bytes = serializeAnchorEntry(contextKey, { status, instanceId, head });
    assert.deepEqual(serializeAnchorEntry(contextKey, { instanceId, head: serializeAnchorHead(head), status }), bytes);
    const entry = parseAnchorEntry(bytes, { ...binding, kind });
    assert.deepEqual(entry, { status, instanceId, head });
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.head));
    const outcome = decideAnchorRead({ kind, instanceId, store: { state: "valid", record }, entry, locked: true });
    assert.equal(status === "live" ? outcome.action : outcome.code, status === "live" ? "accept" : "instance-retired");
  }
});

test("X11 vector 18 binds instance, kind and opaque context independently", () => {
  const entries = ["a/1", "a/2", "b/1"].map((contextKey, i) => {
    const instanceId = String(i).repeat(64);
    const expected = { ...binding, instanceId, contextKey };
    return { expected, bytes: serializeAnchorEntry(contextKey, { ...anchored, instanceId }) };
  });
  for (const { expected, bytes } of entries) {
    assert.throws(() => parseAnchorEntry(bytes, { ...expected, kind: "human" }));
    for (const other of entries) if (expected !== other.expected) {
      for (const field of ["instanceId", "contextKey"]) {
        assert.throws(() => parseAnchorEntry(bytes, { ...expected, [field]: other.expected[field] }));
      }
    }
  }
  entries[0].bytes.fill(0);
  for (const { expected, bytes } of entries.slice(1)) assert.equal(parseAnchorEntry(bytes, expected).instanceId, expected.instanceId);
});

test("X11 vector 20 rejects ambiguous bytes and corrupt retired heads", () => {
  const bytes = serializeAnchorEntry(binding.contextKey, anchored);
  const text = bytes.toString(), raw = JSON.parse(text);
  const change = delta => Buffer.from(canonicalAnchorJson({ ...raw, ...delta }));
  for (const bad of [
    Buffer.alloc(0), Buffer.from([0xff]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]),
    bytes.subarray(1), Buffer.from(text + "\n"), Buffer.from('{"status":"live",' + text.slice(1)),
    Buffer.from(JSON.stringify(raw, null, 2)), Buffer.from(text.replace("α", "\\u03b1")),
    change({ format: "v2" }), change({ extra: true }), change({ status: "pending" }),
    change({ head: JSON.parse(raw.head) }), change({ head: raw.head + " " }),
    change({ status: "retired", head: "{}" }), change({ status: "retired", head: " " + raw.head }),
  ]) assert.throws(() => parseAnchorEntry(bad, binding), /^Error: invalid anchor entry$/);
  for (const instanceId of ["x", "F".repeat(64), "z".repeat(64), 1]) {
    assert.throws(() => serializeAnchorEntry(binding.contextKey, { ...anchored, instanceId }));
    assert.throws(() => parseAnchorEntry(change({ instanceId }), { ...binding, instanceId }));
  }
  for (const key of ["", null, "a\0b", "\ud800"]) assert.throws(() => serializeAnchorEntry(key, anchored));
  assert.throws(() => serializeAnchorEntry(binding.contextKey, { ...anchored, extra: true }));
  let reads = 0;
  for (const bad of [Object.assign([], anchored), Object.assign(new class Entry {}(), anchored),
    { ...anchored, [Symbol()]: true }, { ...anchored, get status() { reads++; return "live"; } }]) {
    assert.throws(() => serializeAnchorEntry(binding.contextKey, bad), /invalid anchor entry/);
  }
  assert.equal(reads, 0);
  const key = binding.contextKey + "a".repeat(MAX_ANCHOR_ENTRY_BYTES - bytes.length);
  const full = serializeAnchorEntry(key, anchored);
  assert.equal(full.length, MAX_ANCHOR_ENTRY_BYTES);
  assert.deepEqual(parseAnchorEntry(full, { ...binding, contextKey: key }), anchored);
  assert.throws(() => serializeAnchorEntry(key + "a", anchored));
  assert.throws(() => parseAnchorEntry(change({ contextKey: key + "a" }), { ...binding, contextKey: key + "a" }));
});

test("X11 vector 20 reads a pinned file without advancing, closing or repairing it", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "entry");
  const good = serializeAnchorEntry(binding.contextKey, anchored);
  for (const bytes of [good, Buffer.from("{"), Buffer.alloc(MAX_ANCHOR_ENTRY_BYTES + 1)]) {
    fs.writeFileSync(file, bytes);
    const fd = fs.openSync(file, "r");
    try {
      const byte = Buffer.alloc(1);
      fs.readSync(fd, byte, 0, 1, null);
      if (bytes === good) {
        assert.deepEqual(readAnchorEntry(fd, binding), anchored);
        fs.readSync(fd, byte, 0, 1, null);
        assert.equal(byte[0], good[1]);
      } else assert.throws(() => readAnchorEntry(fd, binding), /invalid anchor entry/);
      assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { fs.closeSync(fd); }
  }
  fs.writeFileSync(file, good);
  const fd = fs.openSync(file, "r");
  try {
    const alias = path.join(dir, "alias");
    fs.linkSync(file, alias);
    assert.throws(() => readAnchorEntry(fd, binding), /invalid anchor entry/);
    fs.unlinkSync(alias);
    assert.deepEqual(readAnchorEntry(fd, binding), anchored);
    const read = fs.readSync;
    let eof = false;
    const chunks = t.mock.method(fs, "readSync", (file, buffer, offset, size, position) =>
      eof ? 0 : read(file, buffer, offset, Math.min(size, 13), position));
    assert.deepEqual(readAnchorEntry(fd, binding), anchored);
    eof = true;
    assert.throws(() => readAnchorEntry(fd, binding), /invalid anchor entry/);
    chunks.mock.restore();
    const real = fs.fstatSync;
    let calls = 0;
    t.mock.method(fs, "fstatSync", (...args) => {
      const stat = real(...args);
      if (++calls === 2) stat.ctimeNs++;
      return stat;
    });
    assert.throws(() => readAnchorEntry(fd, binding), /invalid anchor entry/);
    assert.equal(calls, 2);
  } finally { fs.closeSync(fd); }
});

test("X11 oversized files refuse before a data read", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anchor-limit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "entry");
  fs.writeFileSync(file, Buffer.alloc(MAX_ANCHOR_ENTRY_BYTES + 1));
  const fd = fs.openSync(file, "r");
  try {
    const read = t.mock.method(fs, "readSync", () => 0);
    assert.throws(() => readAnchorEntry(fd, binding), /invalid anchor entry/);
    assert.equal(read.mock.callCount(), 0);
  } finally { fs.closeSync(fd); }
});
