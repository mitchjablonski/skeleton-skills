import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  MAX_STOP_RECEIPT_BYTES,
  inspectStopReceiptStore,
  stopReceiptFile,
} from "../lib/strict-authority-file.mjs";
import { stopStoreInstanceId } from "../lib/strict-anchor-head.mjs";
import {
  MAX_SINGLE_RECEIPT_BYTES,
  MAX_STOP_MEMBERS,
  MAX_STOP_RECEIPTS,
  STOP_RECEIPT_DOMAIN,
  STOP_RECEIPT_FORMAT,
  StrictStopReceiptError,
  createStrictStopReceiptStore,
  openStrictStopReceiptRetirement,
  openStrictStopReceiptStore,
  parseStrictStopReceipt,
} from "../lib/strict-stop-receipt-store.mjs";

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const digest = ch => ch.repeat(64);
const CONTEXT = {
  projectId: "proj-1",
  sessionId: "sess-1",
  reviewRoundId: "round-1",
};
const KNOWN_VECTOR_DIGEST = "95da39052e62743857c14efbb42e91cead97922b9b38200be4798602b435af9d";

function makeReceiptInput(overrides = {}) {
  return {
    format: STOP_RECEIPT_FORMAT,
    projectId: CONTEXT.projectId,
    sessionId: CONTEXT.sessionId,
    reviewRoundId: CONTEXT.reviewRoundId,
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    bootId: "12345678-1234-4234-8234-123456789abc",
    pidNs: "pid:[4026531836]",
    sinceTicks: 100,
    outer: { pid: 1001, startTime: "12345" },
    init: { pid: 1002, startTime: "12346" },
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1003, startTime: "12347" },
    ],
    wrapperExit: { reaped: true, code: 0, signal: null },
    provedMembersExited: ["init", "worker"],
    namespaceScanEmpty: true,
    provedAtBootNs: 987654321,
    stopKind: "finalization-graceful",
    ...overrides,
  };
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "stop-receipt-store-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "stop-evidence");
  return { base, dir, file: path.join(dir, "stop-evidence.json"), lock: path.join(dir, ".stop-lock") };
}

test("non-Linux host refuses before inspecting directory or context", { skip: process.platform === "linux" }, () => {
  let touched = false;
  const dir = { toString() { touched = true; throw Error("should not inspect directory"); } };
  assert.throws(() => createStrictStopReceiptStore(dir, {}, {}), /Linux/);
  assert.throws(() => openStrictStopReceiptStore(dir, {}, {}), /Linux/);
  assert.throws(() => inspectStopReceiptStore(dir), /Linux/);
  assert.equal(touched, false);
});

plainTest("parseStrictStopReceipt validates schema, known-answer vector, canonical sorting, and rejects bad data", { skip: process.platform !== "linux" }, () => {
  const input = makeReceiptInput();
  const parsed = parseStrictStopReceipt(input);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.outer), true);
  assert.equal(Object.isFrozen(parsed.members), true);
  assert.equal(Object.isFrozen(parsed.members[0]), true);
  assert.equal(Object.isFrozen(parsed.wrapperExit), true);
  assert.equal(Object.isFrozen(parsed.provedMembersExited), true);
  assert.equal(parsed.stopEvidenceVersion, KNOWN_VECTOR_DIGEST);
  assert.equal(STOP_RECEIPT_FORMAT, 1);
  assert.equal(STOP_RECEIPT_DOMAIN, "skel/strict-stop-receipt/v1\0");
  assert.equal(MAX_STOP_RECEIPTS, 1024);
  assert.equal(MAX_STOP_MEMBERS, 64);
  assert.equal(MAX_SINGLE_RECEIPT_BYTES, 40 * 1024);

  // Domain separation and member mutation alter digest.
  const { stopEvidenceVersion: _drop, ...canonicalBody } = parsed;
  const unprefixed = createHash("sha256").update(JSON.stringify(canonicalBody), "utf8").digest("hex");
  assert.notEqual(unprefixed, KNOWN_VECTOR_DIGEST);
  const alteredMembers = parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1004, startTime: "12347" },
    ],
  }));
  assert.notEqual(alteredMembers.stopEvidenceVersion, KNOWN_VECTOR_DIGEST);

  // Canonical role sorting (B1): reversed member & exited arrays yield exact same digest.
  const unsorted = parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "worker", pid: 1003, startTime: "12347" },
      { role: "init", pid: 1002, startTime: "12346" },
    ],
    provedMembersExited: ["worker", "init"],
  }));
  assert.deepEqual(unsorted, parsed);
  assert.equal(unsorted.stopEvidenceVersion, KNOWN_VECTOR_DIGEST);
  assert.deepEqual(unsorted.members.map(m => m.role), ["init", "worker"]);
  assert.deepEqual(unsorted.provedMembersExited, ["init", "worker"]);

  // Round-trip with matching stopEvidenceVersion and requireDigest: true succeeds.
  const entries = Object.entries(parsed).reverse();
  assert.deepEqual(parseStrictStopReceipt(Object.fromEntries(entries), { requireDigest: true }), parsed);
  assert.throws(
    () => parseStrictStopReceipt(makeReceiptInput(), { requireDigest: true }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_DIGEST",
  );

  // Signal exit, forced stopKind, startTime "0", and reused pid with distinct startTime succeed.
  const signalReceipt = parseStrictStopReceipt(makeReceiptInput({
    outer: { pid: 1001, startTime: "0" },
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1002, startTime: "12347" },
    ],
    wrapperExit: { reaped: true, code: null, signal: 15 },
    stopKind: "finalization-forced",
  }));
  assert.equal(signalReceipt.wrapperExit.signal, 15);
  assert.equal(signalReceipt.stopKind, "finalization-forced");
  assert.equal(signalReceipt.outer.startTime, "0");

  // Tampered digest throws STOP_RECEIPT_DIGEST.
  const badDigest = `${parsed.stopEvidenceVersion[0] === "a" ? "b" : "a"}${parsed.stopEvidenceVersion.slice(1)}`;
  assert.throws(
    () => parseStrictStopReceipt({ ...parsed, stopEvidenceVersion: badDigest }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_DIGEST",
  );

  // Reject bare booleans, non-object booleans, Proxy, getter (uninvoked), non-plain prototype, symbol key, extra/missing keys.
  for (const bare of [true, false, { stopped: true }, { writersStopped: true }]) {
    assert.throws(() => parseStrictStopReceipt(bare), { code: "STOP_RECEIPT_INPUT" });
  }
  let getterCalled = false;
  const withGetter = makeReceiptInput();
  Object.defineProperty(withGetter, "bootId", { enumerable: true, get() { getterCalled = true; return input.bootId; } });
  assert.throws(() => parseStrictStopReceipt(withGetter), { code: "STOP_RECEIPT_INPUT" });
  assert.equal(getterCalled, false);

  assert.throws(() => parseStrictStopReceipt(new Proxy(makeReceiptInput(), {})), { code: "STOP_RECEIPT_INPUT" });
  class CustomReceipt {}
  const custom = Object.assign(new CustomReceipt(), makeReceiptInput());
  assert.throws(() => parseStrictStopReceipt(custom), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt({ ...makeReceiptInput(), [Symbol("x")]: 1 }), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt({ ...makeReceiptInput(), extra: 1 }), { code: "STOP_RECEIPT_INPUT" });
  const missingField = makeReceiptInput();
  delete missingField.stopKind;
  assert.throws(() => parseStrictStopReceipt(missingField), { code: "STOP_RECEIPT_INPUT" });

  // Bad integers, -0, booleans, non-finite, leading-zero startTime ("0001").
  for (const badTicks of [-0, -1, 1.5, NaN, Infinity, true, "100"]) {
    assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ sinceTicks: badTicks })), { code: "STOP_RECEIPT_INPUT" });
  }
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ provedAtBootNs: -0 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ generationSequence: 0 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ generationSequence: 1_000_001 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ format: 2 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ outer: { pid: 1001, startTime: "0001" } })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ init: { pid: 1002, startTime: "0001" } })), { code: "STOP_RECEIPT_INPUT" });

  // M8 / M9: reaped and namespaceScanEmpty must be literal boolean true.
  for (const badBool of [1, "true", false, null]) {
    assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
      wrapperExit: { reaped: badBool, code: 0, signal: null },
    })), { code: "STOP_RECEIPT_INPUT" });
    assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
      namespaceScanEmpty: badBool,
    })), { code: "STOP_RECEIPT_INPUT" });
  }

  // Bad wrapperExit XOR & bounds.
  for (const wrapperExit of [
    { reaped: true, code: null, signal: null },
    { reaped: true, code: 0, signal: 15 },
    { reaped: true, code: 256, signal: null },
    { reaped: true, code: -1, signal: null },
    { reaped: true, code: null, signal: 0 },
    { reaped: true, code: null, signal: 65 },
  ]) {
    assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ wrapperExit })), { code: "STOP_RECEIPT_INPUT" });
  }

  // M5 / M10: duplicate roles, duplicate (pid, startTime), missing init/worker, mismatched provedMembersExited.
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [{ role: "init", pid: 1002, startTime: "12346" }],
    provedMembersExited: ["init"],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 9999, startTime: "12346" },
      { role: "worker", pid: 1003, startTime: "12347" },
    ],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "helper", pid: 1003, startTime: "12347" },
    ],
    provedMembersExited: ["init", "helper"],
  })), { code: "STOP_RECEIPT_INPUT" });
  // Duplicate role in members (M5).
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1003, startTime: "12347" },
      { role: "worker", pid: 1004, startTime: "12348" },
    ],
    provedMembersExited: ["init", "worker"],
  })), { code: "STOP_RECEIPT_INPUT" });
  // Duplicate (pid, startTime) across distinct roles.
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1002, startTime: "12346" },
    ],
  })), { code: "STOP_RECEIPT_INPUT" });
  // Duplicate role in provedMembersExited (M5).
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    provedMembersExited: ["init", "init"],
  })), { code: "STOP_RECEIPT_INPUT" });
  // Missing escapee or extra role in provedMembersExited (M10).
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1003, startTime: "12347" },
      { role: "escapee", pid: 1004, startTime: "12348" },
    ],
    provedMembersExited: ["init", "worker"],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    provedMembersExited: ["init", "worker", "extra"],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    stopKind: "restart",
  })), { code: "STOP_RECEIPT_INPUT" });
  // M4: extra properties on array fields rejected.
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: Object.assign([...makeReceiptInput().members], { extra: 1 }),
  })), err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT");
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    provedMembersExited: Object.assign([...makeReceiptInput().provedMembersExited], { extra: 1 }),
  })), err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT");
});

linux("store lifecycle, generation gating, idempotency, conflicts, M24/M28, and fork reopen", async t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  assert.deepEqual(
    Object.keys(store).sort(),
    ["readFinalizationReceipt", "readInstanceIdentity", "readLatestFinalizationEvidence", "recordStopReceipt", "registerGeneration"],
  );
  assert.equal(Object.isFrozen(store), true);
  assert.equal(fs.lstatSync(f.dir).mode & 0o7777, 0o700);
  assert.equal(fs.lstatSync(f.file).mode & 0o7777, 0o600);
  assert.throws(() => createStrictStopReceiptStore(f.dir, CONTEXT), { code: "EEXIST" });
  assert.throws(() => openStrictStopReceiptStore(f.dir, { ...CONTEXT, reviewRoundId: "other" }), { code: "STOP_RECEIPT_CONTEXT" });

  // Initially empty.
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  assert.throws(() => store.registerGeneration(2), { code: "STOP_RECEIPT_GENERATION" });
  assert.throws(() => store.registerGeneration(0), { code: "STOP_RECEIPT_GENERATION" });

  // Register generation 1; idempotent retry works; read methods refuse while active.
  assert.deepEqual(store.registerGeneration(1), { generationSequence: 1, active: true });
  assert.deepEqual(store.registerGeneration(1), { generationSequence: 1, active: true });
  assert.throws(() => store.registerGeneration(2), { code: "STOP_RECEIPT_GENERATION" });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);

  // Context mismatch and wrong generation fail cleanly.
  assert.throws(() => store.recordStopReceipt(makeReceiptInput({ sessionId: "other" })), { code: "STOP_RECEIPT_CONTEXT" });
  assert.throws(() => store.recordStopReceipt(makeReceiptInput({ generationSequence: 2 })), { code: "STOP_RECEIPT_GENERATION" });

  // Record generation 1 receipt; unsorted retry is idempotent; conflicts (including M24) are refused.
  const r1Input = makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") });
  const r1 = store.recordStopReceipt(r1Input);
  assert.equal(Object.isFrozen(r1), true);
  assert.deepEqual(store.recordStopReceipt(makeReceiptInput({
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    members: [
      { role: "worker", pid: 1003, startTime: "12347" },
      { role: "init", pid: 1002, startTime: "12346" },
    ],
    provedMembersExited: ["worker", "init"],
  })), r1);

  const beforeConflict = fs.readFileSync(f.file);
  for (const conflicting of [
    makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("b") }),
    makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a"), bootId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a"), provedAtBootNs: 1 }),
    makeReceiptInput({
      generationSequence: 1,
      finalCaptureVersion: digest("a"),
      members: [
        { role: "init", pid: 1002, startTime: "12346" },
        { role: "worker", pid: 2003, startTime: "12347" },
      ],
    }),
  ]) {
    assert.throws(() => store.recordStopReceipt(conflicting), { code: "STOP_RECEIPT_CONFLICT" });
  }
  assert.deepEqual(fs.readFileSync(f.file), beforeConflict);

  // Read succeeds for generation 1 and never creates .stop-lock.
  const final1 = store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") });
  assert.deepEqual(final1, {
    ...CONTEXT,
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    stopEvidenceVersion: r1.stopEvidenceVersion,
    receipt: r1,
  });
  assert.equal(Object.isFrozen(final1), true);
  assert.deepEqual(store.readLatestFinalizationEvidence(digest("a")), {
    finalCaptureVersion: digest("a"),
    stopEvidenceVersion: r1.stopEvidenceVersion,
  });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("b") }), null);
  assert.equal(fs.existsSync(f.lock), false);
  // N32: re-registering an already finalized generation is refused.
  assert.throws(
    () => store.registerGeneration(1),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_GENERATION",
  );

  // Reopen in fresh child process via fork() and verify finalization receipt survives.
  const helper = path.join(f.base, "reopen-child.mjs");
  fs.writeFileSync(helper, `
    import { openStrictStopReceiptStore } from ${JSON.stringify(new URL("../lib/strict-stop-receipt-store.mjs", import.meta.url).href)};
    process.on("message", msg => {
      const store = openStrictStopReceiptStore(msg.dir, msg.context);
      const found = store.readFinalizationReceipt(msg.query);
      const latest = store.readLatestFinalizationEvidence(msg.query.finalCaptureVersion);
      process.send({ found, latest });
      setImmediate(() => process.disconnect());
    });
  `);
  const child = fork(helper, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.connected) child.kill(); });
  const childResult = await new Promise((resolve, reject) => {
    let msg;
    child.on("message", v => { msg = v; });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve(msg) : reject(Error(`child exited ${code}`)));
    child.send({ dir: f.dir, context: CONTEXT, query: { generationSequence: 1, finalCaptureVersion: digest("a") } });
  });
  assert.deepEqual(childResult.found, final1);
  assert.deepEqual(childResult.latest, { finalCaptureVersion: digest("a"), stopEvidenceVersion: r1.stopEvidenceVersion });

  // Registering generation 2 invalidates generation 1 lookup and blocks while active.
  assert.deepEqual(store.registerGeneration(2), { generationSequence: 2, active: true });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);

  // Record generation 2 receipt; M28 & readLatestFinalizationEvidence cross-generation binding checks.
  const r2 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: digest("b") }));
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("b") }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: digest("b") }).stopEvidenceVersion, r2.stopEvidenceVersion);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  const latest2 = store.readLatestFinalizationEvidence(digest("b"));
  assert.deepEqual(latest2, {
    finalCaptureVersion: digest("b"),
    stopEvidenceVersion: r2.stopEvidenceVersion,
  });
  assert.equal(Object.isFrozen(latest2), true);

  // Bad query inputs and bare booleans fail closed returning null.
  for (const badInput of [
    null,
    true,
    false,
    { stopped: true },
    { writersStopped: true },
    new Proxy({ generationSequence: 2, finalCaptureVersion: digest("b") }, {}),
    { generationSequence: -0, finalCaptureVersion: digest("b") },
    { generationSequence: 2, finalCaptureVersion: "bad" },
    { generationSequence: 2, finalCaptureVersion: digest("b"), extra: 1 },
  ]) {
    assert.equal(store.readFinalizationReceipt(badInput), null);
    assert.equal(store.readLatestFinalizationEvidence(badInput), null);
  }
  assert.equal(store.readLatestFinalizationEvidence("bad"), null);
});

linux("refuses M14-M19, non-contiguous disk state, and M29/M33 foreign store swap", t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  const r1 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
  store.registerGeneration(2);
  const r2 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: digest("b") }));
  const validBytes = fs.readFileSync(f.file);
  const baseObj = JSON.parse(validBytes.toString("utf8"));

  // M14: missing stopEvidenceVersion.
  const m14 = structuredClone(baseObj);
  delete m14.receipts[0].stopEvidenceVersion;
  // M15: wrong receipt context (resealed with valid digest for the wrong round so context check fires).
  const m15 = structuredClone(baseObj);
  m15.receipts[1] = parseStrictStopReceipt(makeReceiptInput({
    ...CONTEXT,
    reviewRoundId: "other-round",
    generationSequence: 2,
    finalCaptureVersion: digest("b"),
  }));
  // M16: out-of-order receipts [gen2, gen1].
  const m16 = structuredClone(baseObj);
  m16.receipts = [m16.receipts[1], m16.receipts[0]];
  // M17: receipt.generationSequence > highestGeneration.
  const m17 = structuredClone(baseObj);
  m17.highestGeneration = 1;
  // M18: activeGeneration === receipt.generationSequence.
  const m18 = structuredClone(baseObj);
  m18.activeGeneration = 2;
  // M19: activeGeneration !== highestGeneration.
  const m19 = structuredClone(baseObj);
  m19.highestGeneration = 3;
  m19.activeGeneration = 2;
  // Non-contiguous: highestGeneration: 7, activeGeneration: null, receipts: [].
  const nonContiguous = { format: STOP_RECEIPT_FORMAT, context: CONTEXT, highestGeneration: 7, activeGeneration: null, receipts: [] };

  for (const [tampered, expectedCode] of [
    [m14, "STOP_RECEIPT_DIGEST"],
    [m15, "STOP_RECEIPT_CONTEXT"],
    [m16, "STOP_RECEIPT_GENERATION"],
    [m17, "STOP_RECEIPT_GENERATION"],
    [m18, "STOP_RECEIPT_GENERATION"],
    [m19, "STOP_RECEIPT_GENERATION"],
    [nonContiguous, "STOP_RECEIPT_GENERATION"],
  ]) {
    fs.writeFileSync(f.file, JSON.stringify(tampered) + "\n", { mode: 0o600 });
    assert.throws(
      () => openStrictStopReceiptStore(f.dir, CONTEXT),
      err => err instanceof StrictStopReceiptError && err.code === expectedCode,
    );
    assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: digest("b") }), null);
    assert.equal(store.readLatestFinalizationEvidence(digest("b")), null);
  }
  fs.writeFileSync(f.file, validBytes, { mode: 0o600 });

  // M29 & M33: replace stop-evidence.json after open with another valid enrollment's store file.
  const foreignDir = path.join(f.base, "foreign-stop-evidence");
  const foreignContext = { ...CONTEXT, reviewRoundId: "round-foreign" };
  const foreignStore = createStrictStopReceiptStore(foreignDir, foreignContext);
  foreignStore.registerGeneration(1);
  foreignStore.recordStopReceipt(makeReceiptInput({
    ...foreignContext,
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
  }));
  const foreignBytes = fs.readFileSync(path.join(foreignDir, "stop-evidence.json"));
  fs.writeFileSync(f.file, foreignBytes, { mode: 0o600 });

  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  assert.throws(() => store.registerGeneration(2), { code: "STOP_RECEIPT_CONTEXT" });
  assert.throws(() => store.registerGeneration(3), { code: "STOP_RECEIPT_CONTEXT" });
  assert.throws(() => store.recordStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: digest("c") })), { code: "STOP_RECEIPT_CONTEXT" });
  assert.deepEqual(fs.readFileSync(f.file), foreignBytes);

  // Restore original bytes and verify recovery.
  fs.writeFileSync(f.file, validBytes, { mode: 0o600 });
  assert.equal(store.readLatestFinalizationEvidence(digest("b")).stopEvidenceVersion, r2.stopEvidenceVersion);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.notEqual(r1.stopEvidenceVersion, r2.stopEvidenceVersion);
});

linux("lock-free reads, inspectStopReceiptStore, mixed namespaces, symlink, hardlink, and unsafe modes", t => {
  const mixedNames = [
    "authority.json", "human-authority.json", "publication-journal", "publication-key", "current.json",
    ".authority-lock", ".publication-lock", ".version-lock",
  ];
  for (const mixedName of mixedNames) {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
    const target = path.join(f.dir, mixedName);
    if (mixedName.startsWith(".")) fs.mkdirSync(target, { mode: 0o700 });
    else fs.writeFileSync(target, "{}");
    assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /mixed stop evidence namespace/);
    assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
    assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  }

  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  const r1 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
  const validBytes = fs.readFileSync(f.file);

  // inspectStopReceiptStore: absent lock + orphan temp candidate detection.
  const orphanName = `.stop-evidence-${randomUUID()}.tmp`;
  fs.writeFileSync(path.join(f.dir, orphanName), "partial", { mode: 0o600 });
  const absentInfo = inspectStopReceiptStore(f.dir);
  assert.equal(absentInfo.lock, "absent");
  assert.equal(absentInfo.holder, null);
  assert.deepEqual(absentInfo.orphanTemps, [orphanName]);
  fs.unlinkSync(path.join(f.dir, orphanName));

  // inspectStopReceiptStore: empty .stop-lock -> unknown, never deleted; readers fail closed.
  fs.mkdirSync(f.lock, { mode: 0o700 });
  assert.equal(inspectStopReceiptStore(f.dir).lock, "unknown");
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /stop evidence lock held/);
  assert.throws(() => store.registerGeneration(2), { code: "EEXIST" });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  assert.equal(fs.existsSync(f.lock), true);

  // inspectStopReceiptStore: foreign bootId -> abandoned; live pid + bootId -> held.
  const procStat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const startTime = procStat.slice(procStat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const holderFile = path.join(f.lock, "holder.json");
  fs.writeFileSync(holderFile, JSON.stringify({ pid: process.pid, bootId: "00000000-0000-0000-0000-000000000000", startTime }), { mode: 0o600 });
  assert.equal(inspectStopReceiptStore(f.dir).lock, "abandoned");
  fs.writeFileSync(holderFile, JSON.stringify({ pid: process.pid, bootId, startTime }), { mode: 0o600 });
  assert.equal(inspectStopReceiptStore(f.dir).lock, "held");
  assert.equal(fs.existsSync(f.lock), true);
  fs.unlinkSync(holderFile);
  fs.rmdirSync(f.lock);

  // Unsafe directory mode 0o750.
  fs.chmodSync(f.dir, 0o750);
  assert.throws(() => inspectStopReceiptStore(f.dir), /unsafe stop evidence directory/);
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /unsafe stop evidence directory/);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  fs.chmodSync(f.dir, 0o700);

  // Unsafe file mode 0o640.
  fs.chmodSync(f.file, 0o640);
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /invalid stop evidence file/);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  fs.chmodSync(f.file, 0o600);

  // Hardlink nlink === 2 refused.
  const hardlink = path.join(f.base, "hardlink.json");
  fs.linkSync(f.file, hardlink);
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /invalid stop evidence file/);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  fs.unlinkSync(hardlink);

  // Symlink stop-evidence.json refused.
  const realTarget = path.join(f.base, "real.json");
  fs.renameSync(f.file, realTarget);
  fs.symlinkSync(realTarget, f.file);
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /invalid stop evidence file/);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  fs.unlinkSync(f.file);

  // Missing file refused.
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /stop evidence is missing/);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);

  // Tampered stopEvidenceVersion on disk refused.
  const parsedDisk = JSON.parse(validBytes.toString("utf8"));
  parsedDisk.receipts[0].stopEvidenceVersion = digest("f");
  fs.writeFileSync(f.file, JSON.stringify(parsedDisk) + "\n", { mode: 0o600 });
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), { code: "STOP_RECEIPT_DIGEST" });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);

  // Restore valid file and verify recovery without creating .stop-lock.
  fs.writeFileSync(f.file, validBytes, { mode: 0o600 });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }).stopEvidenceVersion, r1.stopEvidenceVersion);
  assert.equal(store.readLatestFinalizationEvidence(digest("a")).stopEvidenceVersion, r1.stopEvidenceVersion);
  assert.equal(fs.existsSync(f.lock), false);
});

linux("storage fault injection preserves atomicity and durability barriers", t => {
  // 1. Pre-rename failure leaves no change and cleans up temp file.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const broken = openStrictStopReceiptStore(f.dir, CONTEXT, {
      renameSync() { throw Error("before rename"); },
    });
    assert.throws(() => broken.registerGeneration(1), /before rename/);
    assert.deepEqual(fs.readdirSync(f.dir), ["stop-evidence.json"]);
    assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).highestGeneration, 0);
  }

  // 2. Temp file fsync failure prevents rename and cleans up temp file.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    let renamed = false;
    const broken = openStrictStopReceiptStore(f.dir, CONTEXT, {
      fsyncSync(fd) {
        if (path.basename(fs.readlinkSync(`/proc/self/fd/${fd}`)).startsWith(".stop-evidence-")) {
          throw Error("temp fsync fail");
        }
        fs.fsyncSync(fd);
      },
      renameSync(from, to) { renamed = true; fs.renameSync(from, to); },
    });
    assert.throws(() => broken.registerGeneration(1), /temp fsync fail/);
    assert.equal(renamed, false);
    assert.deepEqual(fs.readdirSync(f.dir), ["stop-evidence.json"]);
  }

  // 3. Post-rename parent-dir fsync failure on registerGeneration: retry reconciles without rewriting.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const parentStat = fs.statSync(f.base);
    let renamed = false;
    let tripped = false;
    const broken = openStrictStopReceiptStore(f.dir, CONTEXT, {
      renameSync(from, to) { fs.renameSync(from, to); renamed = true; },
      fsyncSync(fd) {
        const st = fs.fstatSync(fd);
        if (renamed && !tripped && st.dev === parentStat.dev && st.ino === parentStat.ino) {
          tripped = true;
          throw Error("post-rename parent sync");
        }
        fs.fsyncSync(fd);
      },
    });
    assert.throws(() => broken.registerGeneration(1), /post-rename parent sync/);
    assert.equal(tripped, true);
    const reopened = openStrictStopReceiptStore(f.dir, CONTEXT, {
      renameSync() { assert.fail("retry of registerGeneration must sync, not rewrite"); },
    });
    assert.deepEqual(reopened.registerGeneration(1), { generationSequence: 1, active: true });
  }

  // 4. Post-rename parent-dir fsync failure on recordStopReceipt: retry reconciles without rewriting.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    const parentStat = fs.statSync(f.base);
    let renamed = false;
    let tripped = false;
    const broken = openStrictStopReceiptStore(f.dir, CONTEXT, {
      renameSync(from, to) { fs.renameSync(from, to); renamed = true; },
      fsyncSync(fd) {
        const st = fs.fstatSync(fd);
        if (renamed && !tripped && st.dev === parentStat.dev && st.ino === parentStat.ino) {
          tripped = true;
          throw Error("post-rename record parent sync");
        }
        fs.fsyncSync(fd);
      },
    });
    const receiptInput = makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") });
    assert.throws(() => broken.recordStopReceipt(receiptInput), /post-rename record parent sync/);
    assert.equal(tripped, true);
    const reopened = openStrictStopReceiptStore(f.dir, CONTEXT, {
      renameSync() { assert.fail("retry of recordStopReceipt must sync, not rewrite"); },
    });
    const retried = reopened.recordStopReceipt(receiptInput);
    assert.equal(retried.finalCaptureVersion, digest("a"));
    assert.equal(reopened.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }).stopEvidenceVersion, retried.stopEvidenceVersion);
  }

  // 5. readFinalizationReceipt & readLatestFinalizationEvidence return null if file fsync fails during read.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
    const fileStat = fs.statSync(f.file);
    let arm = false;
    let tripped = 0;
    const faultyReader = openStrictStopReceiptStore(f.dir, CONTEXT, {
      fsyncSync(fd) {
        const st = fs.fstatSync(fd);
        if (arm && st.dev === fileStat.dev && st.ino === fileStat.ino) {
          tripped++;
          throw Error("read fsync fail");
        }
        fs.fsyncSync(fd);
      },
    });
    arm = true;
    assert.equal(faultyReader.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
    assert.equal(faultyReader.readLatestFinalizationEvidence(digest("a")), null);
    assert.equal(tripped, 2);
  }

  // 6. Mid-read replacement on a second handle (installing a new inode after read) causes unlocked readers to fail closed.
  for (const method of ["readFinalizationReceipt", "readLatestFinalizationEvidence"]) {
    const f = fixture(t);
    const writer = createStrictStopReceiptStore(f.dir, CONTEXT);
    writer.registerGeneration(1);
    writer.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
    const dirStat = fs.statSync(f.dir);
    let arm = false;
    let tripped = false;
    const racingReader = openStrictStopReceiptStore(f.dir, CONTEXT, {
      fsyncSync(fd) {
        const st = fs.fstatSync(fd);
        if (arm && !tripped && st.dev === dirStat.dev && st.ino === dirStat.ino) {
          tripped = true;
          writer.registerGeneration(2);
        }
        fs.fsyncSync(fd);
      },
    });
    arm = true;
    const out = method === "readFinalizationReceipt"
      ? racingReader.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") })
      : racingReader.readLatestFinalizationEvidence(digest("a"));
    assert.equal(out, null);
    assert.equal(tripped, true);
  }
});

linux("unlocked stop evidence keeps its read descriptor open through the final identity check", t => {
  const f = fixture(t);
  createStrictStopReceiptStore(f.dir, CONTEXT);
  const expected = fs.statSync(f.file);
  let readFd;
  const reader = stopReceiptFile(f.dir, record => record, {
    fsyncSync(fd) {
      const stat = fs.fstatSync(fd);
      if (stat.dev === expected.dev && stat.ino === expected.ino) readFd = fd;
      fs.fsyncSync(fd);
    },
  });

  const lstatSync = fs.lstatSync;
  let checkedWhileOpen = false;
  t.mock.method(fs, "lstatSync", target => {
    const stat = lstatSync(target);
    if (target === f.file && readFd !== undefined) {
      const pinned = fs.fstatSync(readFd);
      assert.deepEqual([pinned.dev, pinned.ino], [stat.dev, stat.ino]);
      checkedWhileOpen = true;
    }
    return stat;
  });

  assert.equal(reader.readUnlocked().highestGeneration, 0);
  assert.equal(checkedWhileOpen, true);
  assert.throws(() => fs.fstatSync(readFd), { code: "EBADF" });
});

linux("B2: registerGeneration refuses before wedging when MAX_STOP_RECEIPTS or byte budget is exhausted", t => {
  // 1. Count limit: 1024 contiguous receipts -> registerGeneration(1025) refuses BEFORE writing.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const receipts = [];
    for (let i = 1; i <= MAX_STOP_RECEIPTS; i++) {
      receipts.push(parseStrictStopReceipt(makeReceiptInput({
        generationSequence: i,
        finalCaptureVersion: i.toString(16).padStart(64, "0"),
      })));
    }
    fs.writeFileSync(f.file, JSON.stringify({
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: MAX_STOP_RECEIPTS,
      activeGeneration: null,
      receipts,
    }) + "\n", { mode: 0o600 });

    const beforeBytes = fs.readFileSync(f.file);
    const store = openStrictStopReceiptStore(f.dir, CONTEXT);
    assert.throws(
      () => store.registerGeneration(MAX_STOP_RECEIPTS + 1),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
    );
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    const lastCapture = MAX_STOP_RECEIPTS.toString(16).padStart(64, "0");
    assert.equal(store.readFinalizationReceipt({ generationSequence: MAX_STOP_RECEIPTS, finalCaptureVersion: lastCapture }).stopEvidenceVersion, receipts.at(-1).stopEvidenceVersion);
    assert.equal(store.readLatestFinalizationEvidence(lastCapture).stopEvidenceVersion, receipts.at(-1).stopEvidenceVersion);
  }

  // 2. Byte budget: registerGeneration reserves 1 + MAX_SINGLE_RECEIPT_BYTES pre-write, and stopReceiptFile.replace rejects > MAX_STOP_RECEIPT_BYTES.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const initial = JSON.parse(fs.readFileSync(f.file, "utf8"));
    const largeRole = i => `${"r".repeat(240)}-${i}`;
    const largeMembers = [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "worker", pid: 1003, startTime: "12347" },
      ...Array.from({ length: MAX_STOP_MEMBERS - 2 }, (_, idx) => ({
        role: largeRole(idx),
        pid: 2000 + idx,
        startTime: String(20000 + idx),
      })),
    ];
    const largeRoles = largeMembers.map(m => m.role);
    const receipts = [];
    for (let i = 1; i <= MAX_STOP_RECEIPTS; i++) {
      receipts.push(parseStrictStopReceipt(makeReceiptInput({
        generationSequence: i,
        finalCaptureVersion: i.toString(16).padStart(64, "0"),
        members: largeMembers,
        provedMembersExited: largeRoles,
      })));
      const nextCandidate = {
        ...initial,
        highestGeneration: i + 1,
        receipts,
      };
      if (Buffer.byteLength(JSON.stringify(nextCandidate) + "\n", "utf8") + 1 + MAX_SINGLE_RECEIPT_BYTES > MAX_STOP_RECEIPT_BYTES) {
        break;
      }
    }
    assert.ok(receipts.length > 0 && receipts.length < MAX_STOP_RECEIPTS);

    // Direct stopReceiptFile.replace limit check.
    const rawFile = stopReceiptFile(f.dir, v => v);
    const oversizedReceipts = [...receipts];
    while (Buffer.byteLength(JSON.stringify({
      ...initial,
      highestGeneration: oversizedReceipts.length,
      receipts: oversizedReceipts,
    }) + "\n", "utf8") <= MAX_STOP_RECEIPT_BYTES) {
      const next = oversizedReceipts.length + 1;
      oversizedReceipts.push(parseStrictStopReceipt(makeReceiptInput({
        generationSequence: next,
        finalCaptureVersion: next.toString(16).padStart(64, "0"),
        members: largeMembers,
        provedMembersExited: largeRoles,
      })));
    }
    assert.throws(() => rawFile.replace({
      ...initial,
      highestGeneration: oversizedReceipts.length,
      receipts: oversizedReceipts,
    }), /stop evidence byte limit/);
    assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).highestGeneration, 0);

    // Store-level reservation check: seed contiguous receipts right below budget threshold -> registerGeneration refuses cleanly.
    fs.writeFileSync(f.file, JSON.stringify({
      ...initial,
      highestGeneration: receipts.length,
      receipts,
    }) + "\n", { mode: 0o600 });
    const beforeBytes = fs.readFileSync(f.file);
    const store = openStrictStopReceiptStore(f.dir, CONTEXT);
    assert.throws(
      () => store.registerGeneration(receipts.length + 1),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
    );
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    const lastReceipt = receipts.at(-1);
    assert.equal(
      store.readFinalizationReceipt({ generationSequence: receipts.length, finalCaptureVersion: lastReceipt.finalCaptureVersion }).stopEvidenceVersion,
      lastReceipt.stopEvidenceVersion,
    );
    assert.equal(
      store.readLatestFinalizationEvidence(lastReceipt.finalCaptureVersion).stopEvidenceVersion,
      lastReceipt.stopEvidenceVersion,
    );
  }
});

linux("R2-B1: distinct generations can share finalCaptureVersion cleanly", t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  const captureA = digest("a");

  assert.deepEqual(store.registerGeneration(1), { generationSequence: 1, active: true });
  const r1 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: captureA }));

  assert.deepEqual(store.registerGeneration(2), { generationSequence: 2, active: true });
  const r2 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: captureA }));
  assert.notEqual(r2.stopEvidenceVersion, r1.stopEvidenceVersion);

  const reopened = openStrictStopReceiptStore(f.dir, CONTEXT);
  assert.equal(reopened.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: captureA }), null);
  const final2 = reopened.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: captureA });
  assert.deepEqual(final2, {
    ...CONTEXT,
    generationSequence: 2,
    finalCaptureVersion: captureA,
    stopEvidenceVersion: r2.stopEvidenceVersion,
    receipt: r2,
  });
  assert.deepEqual(reopened.readLatestFinalizationEvidence(captureA), {
    finalCaptureVersion: captureA,
    stopEvidenceVersion: r2.stopEvidenceVersion,
  });
  assert.deepEqual(reopened.registerGeneration(3), { generationSequence: 3, active: true });
});

plainTest("long-uptime provedAtBootNs canonical encoding boundaries and refusals", () => {
  const accepted = [
    0,
    9007199254740991,
    "9007199254740992",
    "9007199254740993",
    "9223372036854775807",
  ];
  const digests = new Set();
  for (const value of accepted) {
    const parsed = parseStrictStopReceipt(makeReceiptInput({ provedAtBootNs: value }));
    assert.strictEqual(parsed.provedAtBootNs, value);
    assert.deepEqual(parseStrictStopReceipt(parsed, { requireDigest: true }), parsed);
    digests.add(parsed.stopEvidenceVersion);
  }
  assert.equal(digests.size, accepted.length);

  const refused = [
    9007199254740992,
    9007199254740992n,
    -1,
    -0,
    1.5,
    NaN,
    Infinity,
    "0",
    "123",
    "1000000000000000",
    "9007199254740991",
    "9223372036854775808",
    "18446744073709551615",
    "09007199254740992",
    "+9007199254740992",
    "-9007199254740992",
    " 9007199254740992",
    "9007199254740992 ",
    "9007199254740992.0",
    "9007199254740992e0",
    "",
    null,
    true,
  ];
  for (const bad of refused) {
    assert.throws(
      () => parseStrictStopReceipt(makeReceiptInput({ provedAtBootNs: bad })),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
  }
});

linux("long-uptime provedAtBootNs durable lifecycle, conflict checks, and disk tamper refusals", t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  const boundaryValues = [
    9007199254740991,
    "9007199254740992",
    "9007199254740993",
    "9223372036854775807",
  ];

  for (let i = 0; i < boundaryValues.length; i++) {
    const seq = i + 1;
    const cap = seq.toString(16).padStart(64, "0");
    const bootNs = boundaryValues[i];
    store.registerGeneration(seq);
    const recorded = store.recordStopReceipt(makeReceiptInput({
      generationSequence: seq,
      finalCaptureVersion: cap,
      provedAtBootNs: bootNs,
    }));
    assert.strictEqual(recorded.provedAtBootNs, bootNs);

    const retried = store.recordStopReceipt(makeReceiptInput({
      generationSequence: seq,
      finalCaptureVersion: cap,
      provedAtBootNs: bootNs,
    }));
    assert.deepEqual(retried, recorded);

    const conflicts = bootNs === "9007199254740992"
      ? ["9007199254740993", 9007199254740991]
      : ["9007199254740992"];
    for (const conflictNs of conflicts) {
      assert.throws(
        () => store.recordStopReceipt(makeReceiptInput({
          generationSequence: seq,
          finalCaptureVersion: cap,
          provedAtBootNs: conflictNs,
        })),
        err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONFLICT",
      );
    }

    const reopened = openStrictStopReceiptStore(f.dir, CONTEXT);
    const final = reopened.readFinalizationReceipt({ generationSequence: seq, finalCaptureVersion: cap });
    assert.deepEqual(final.receipt, recorded);
    assert.strictEqual(final.receipt.provedAtBootNs, bootNs);
    assert.deepEqual(reopened.readLatestFinalizationEvidence(cap), {
      finalCaptureVersion: cap,
      stopEvidenceVersion: recorded.stopEvidenceVersion,
    });
  }

  // Tamper tests on stop-evidence.json on disk with recomputed valid stopEvidenceVersion SHA-256.
  const validBytes = fs.readFileSync(f.file);
  const baseObj = JSON.parse(validBytes.toString("utf8"));
  for (const badDiskBootNs of [
    "9007199254740991",
    "9223372036854775808",
    "09007199254740992",
    9007199254740992,
  ]) {
    const tampered = structuredClone(baseObj);
    const { stopEvidenceVersion: _drop, ...body } = tampered.receipts[1];
    body.provedAtBootNs = badDiskBootNs;
    const resealedDigest = createHash("sha256")
      .update(STOP_RECEIPT_DOMAIN + JSON.stringify(body), "utf8")
      .digest("hex");
    tampered.receipts[1] = { ...body, stopEvidenceVersion: resealedDigest };
    fs.writeFileSync(f.file, JSON.stringify(tampered) + "\n", { mode: 0o600 });

    assert.throws(
      () => openStrictStopReceiptStore(f.dir, CONTEXT),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
    assert.equal(store.readFinalizationReceipt({
      generationSequence: 4,
      finalCaptureVersion: "4".padStart(64, "0"),
    }), null);
  }
});

linux("readInstanceIdentity returns frozen identity across stop store lifecycle, never writes, and fails closed", t => {
  const f = fixture(t);
  const otherDir = path.join(f.base, "second-stop-evidence");
  const s1 = createStrictStopReceiptStore(f.dir, CONTEXT);
  const s2 = createStrictStopReceiptStore(otherDir, CONTEXT);
  const disk = JSON.parse(fs.readFileSync(f.file, "utf8"));

  const id1 = s1.readInstanceIdentity();
  assert.equal(Object.isFrozen(id1), true);
  assert.deepEqual(id1, {
    enrollmentNonce: disk.enrollmentNonce,
    instanceId: stopStoreInstanceId(disk, disk.enrollmentNonce),
  });

  const id2 = s2.readInstanceIdentity();
  assert.notEqual(id1.enrollmentNonce, id2.enrollmentNonce);
  assert.notEqual(id1.instanceId, id2.instanceId);

  const beforeBytes = fs.readFileSync(f.file);
  const beforeIno = fs.lstatSync(f.file).ino;
  assert.deepEqual(s1.readInstanceIdentity(), id1);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
  assert.equal(fs.lstatSync(f.file).ino, beforeIno);
  assert.equal(fs.existsSync(f.lock), false);

  s1.registerGeneration(1);
  assert.deepEqual(s1.readInstanceIdentity(), id1);
  s1.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
  assert.deepEqual(s1.readInstanceIdentity(), id1);

  s1.registerGeneration(2);
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence: () => ({
      ...CONTEXT,
      generationSequence: 2,
      bootId: "12345678-1234-4234-8234-123456789abc",
      pidNs: "pid:[4026531836]",
      sinceTicks: 200,
      outer: { pid: 2001, startTime: "22345" },
      init: { pid: 2002, startTime: "22346" },
      members: [
        { role: "init", pid: 2002, startTime: "22346" },
        { role: "worker", pid: 2003, startTime: "22347" },
      ],
      wrapperExit: { reaped: true, code: 0, signal: null },
      provedMembersExited: ["init", "worker"],
      namespaceScanEmpty: true,
      provedAtBootNs: 999888777,
      quiescenceKind: "non-finalizing-graceful",
    }),
  });
  retirement.retireGeneration({
    format: STOP_RECEIPT_FORMAT,
    ...CONTEXT,
    generationSequence: 2,
    bootId: "12345678-1234-4234-8234-123456789abc",
    pidNs: "pid:[4026531836]",
    sinceTicks: 200,
    outer: { pid: 2001, startTime: "22345" },
    init: { pid: 2002, startTime: "22346" },
    retirementKind: "checkpoint-restart",
  });
  assert.deepEqual(s1.readInstanceIdentity(), id1);
  assert.deepEqual(openStrictStopReceiptStore(f.dir, CONTEXT).readInstanceIdentity(), id1);

  fs.mkdirSync(f.lock, { mode: 0o700 });
  assert.throws(() => s1.readInstanceIdentity(), /stop evidence lock held/);
  fs.rmdirSync(f.lock);

  const wrongDir = path.join(f.base, "wrong-context-stop");
  createStrictStopReceiptStore(wrongDir, { ...CONTEXT, sessionId: "other-session" });
  const wrongBytes = fs.readFileSync(path.join(wrongDir, "stop-evidence.json"));
  fs.writeFileSync(f.file, wrongBytes, { mode: 0o600 });
  assert.throws(
    () => s1.readInstanceIdentity(),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONTEXT",
  );

  fs.writeFileSync(f.file, "{", { mode: 0o600 });
  assert.throws(() => s1.readInstanceIdentity());
  assert.equal(fs.readFileSync(f.file, "utf8"), "{");
});

linux("readInstanceIdentity returns null fields on legacy format-1 stop store before and after mutations", t => {
  const f = fixture(t);
  createStrictStopReceiptStore(f.dir, CONTEXT);
  const legacyRaw = JSON.stringify({
    format: 1,
    context: CONTEXT,
    highestGeneration: 0,
    activeGeneration: null,
    receipts: [],
  }) + "\n";
  fs.writeFileSync(f.file, legacyRaw, { mode: 0o600 });

  const store = openStrictStopReceiptStore(f.dir, CONTEXT);
  const initialId = store.readInstanceIdentity();
  assert.equal(Object.isFrozen(initialId), true);
  assert.deepEqual(initialId, { enrollmentNonce: null, instanceId: null });
  assert.equal(fs.readFileSync(f.file, "utf8"), legacyRaw);

  store.registerGeneration(1);
  const afterRegBytes = fs.readFileSync(f.file, "utf8");
  const afterRegId = store.readInstanceIdentity();
  assert.equal(Object.isFrozen(afterRegId), true);
  assert.deepEqual(afterRegId, { enrollmentNonce: null, instanceId: null });
  assert.equal(fs.readFileSync(f.file, "utf8"), afterRegBytes);

  store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
  const afterRecBytes = fs.readFileSync(f.file, "utf8");
  const disk = JSON.parse(afterRecBytes);
  assert.equal(disk.format, 1);
  assert.equal(Object.hasOwn(disk, "enrollmentNonce"), false);
  const afterRecId = store.readInstanceIdentity();
  assert.equal(Object.isFrozen(afterRecId), true);
  assert.deepEqual(afterRecId, { enrollmentNonce: null, instanceId: null });
  assert.deepEqual(openStrictStopReceiptStore(f.dir, CONTEXT).readInstanceIdentity(), {
    enrollmentNonce: null,
    instanceId: null,
  });
  assert.equal(fs.readFileSync(f.file, "utf8"), afterRecBytes);
});
