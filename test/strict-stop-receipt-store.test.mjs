import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_STOP_RECEIPT_BYTES, stopReceiptFile } from "../lib/strict-authority-file.mjs";
import {
  MAX_STOP_MEMBERS,
  MAX_STOP_RECEIPTS,
  STOP_RECEIPT_DOMAIN,
  STOP_RECEIPT_FORMAT,
  StrictStopReceiptError,
  createStrictStopReceiptStore,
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "stop-receipt-store-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "stop-evidence");
  return { base, dir, file: path.join(dir, "stop-evidence.json"), lock: path.join(dir, ".stop-lock") };
}

test("non-Linux host refuses before inspecting directory or context", { skip: process.platform === "linux" }, () => {
  let touched = false;
  const dir = { toString() { touched = true; throw Error("should not inspect directory"); } };
  assert.throws(() => createStrictStopReceiptStore(dir, {}, {}), /Linux/);
  assert.throws(() => openStrictStopReceiptStore(dir, {}, {}), /Linux/);
  assert.equal(touched, false);
});

linux("parseStrictStopReceipt validates schema, computes canonical digest, and rejects bad data", () => {
  const input = makeReceiptInput();
  const parsed = parseStrictStopReceipt(input);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.outer), true);
  assert.equal(Object.isFrozen(parsed.members), true);
  assert.equal(Object.isFrozen(parsed.members[0]), true);
  assert.equal(Object.isFrozen(parsed.wrapperExit), true);
  assert.equal(Object.isFrozen(parsed.provedMembersExited), true);
  assert.match(parsed.stopEvidenceVersion, /^[a-f0-9]{64}$/);
  assert.equal(STOP_RECEIPT_FORMAT, 1);
  assert.equal(STOP_RECEIPT_DOMAIN, "skel/strict-stop-receipt/v1\0");
  assert.equal(MAX_STOP_RECEIPTS, 1024);
  assert.equal(MAX_STOP_MEMBERS, 64);

  // Round-trip with matching stopEvidenceVersion succeeds; reversed top-level key order succeeds.
  const entries = Object.entries(parsed).reverse();
  assert.deepEqual(parseStrictStopReceipt(Object.fromEntries(entries)), parsed);

  // Signal exit and forced stopKind are valid.
  const signalReceipt = parseStrictStopReceipt(makeReceiptInput({
    wrapperExit: { reaped: true, code: null, signal: 15 },
    stopKind: "finalization-forced",
  }));
  assert.equal(signalReceipt.wrapperExit.signal, 15);
  assert.equal(signalReceipt.stopKind, "finalization-forced");

  // Tampered digest throws STOP_RECEIPT_DIGEST.
  const badDigest = `${parsed.stopEvidenceVersion[0] === "a" ? "b" : "a"}${parsed.stopEvidenceVersion.slice(1)}`;
  assert.throws(
    () => parseStrictStopReceipt({ ...parsed, stopEvidenceVersion: badDigest }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_DIGEST",
  );

  // Reject Proxy, getter (uninvoked), non-plain prototype, symbol key, extra/missing keys, -0, booleans, non-finite.
  let getterCalled = false;
  const withGetter = makeReceiptInput();
  Object.defineProperty(withGetter, "bootId", { enumerable: true, get() { getterCalled = true; return input.bootId; } });
  assert.throws(() => parseStrictStopReceipt(withGetter), { code: "STOP_RECEIPT_INPUT" });
  assert.equal(getterCalled, false);

  assert.throws(() => parseStrictStopReceipt(new Proxy(makeReceiptInput(), {})), { code: "STOP_RECEIPT_INPUT" });
  class CustomReceipt {}
  Object.assign(CustomReceipt.prototype, {});
  const custom = Object.assign(new CustomReceipt(), makeReceiptInput());
  assert.throws(() => parseStrictStopReceipt(custom), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt({ ...makeReceiptInput(), [Symbol("x")]: 1 }), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt({ ...makeReceiptInput(), extra: 1 }), { code: "STOP_RECEIPT_INPUT" });
  const missingField = makeReceiptInput();
  delete missingField.stopKind;
  assert.throws(() => parseStrictStopReceipt(missingField), { code: "STOP_RECEIPT_INPUT" });

  // Bad integers, -0, booleans, non-finite.
  for (const badTicks of [-0, -1, 1.5, NaN, Infinity, true, "100"]) {
    assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ sinceTicks: badTicks })), { code: "STOP_RECEIPT_INPUT" });
  }
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ provedAtBootNs: -0 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ generationSequence: 0 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ generationSequence: 1_000_001 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ format: 2 })), { code: "STOP_RECEIPT_INPUT" });

  // Bad wrapperExit XOR & bounds.
  for (const wrapperExit of [
    { reaped: false, code: 0, signal: null },
    { reaped: true, code: null, signal: null },
    { reaped: true, code: 0, signal: 15 },
    { reaped: true, code: 256, signal: null },
    { reaped: true, code: -1, signal: null },
    { reaped: true, code: null, signal: 0 },
    { reaped: true, code: null, signal: 65 },
  ]) {
    assert.throws(() => parseStrictStopReceipt(makeReceiptInput({ wrapperExit })), { code: "STOP_RECEIPT_INPUT" });
  }

  // Bad members & provedMembersExited.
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
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    members: [
      { role: "init", pid: 1002, startTime: "12346" },
      { role: "init", pid: 1003, startTime: "12347" },
    ],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    provedMembersExited: ["init", "init"],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    provedMembersExited: ["init"],
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    namespaceScanEmpty: false,
  })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictStopReceipt(makeReceiptInput({
    stopKind: "restart",
  })), { code: "STOP_RECEIPT_INPUT" });
});

linux("store lifecycle, generation gating, idempotency, conflicts, and fork reopen", async t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  assert.deepEqual(Object.keys(store).sort(), ["readFinalizationReceipt", "recordStopReceipt", "registerGeneration"]);
  assert.equal(Object.isFrozen(store), true);
  assert.equal(fs.lstatSync(f.dir).mode & 0o7777, 0o700);
  assert.equal(fs.lstatSync(f.file).mode & 0o7777, 0o600);
  assert.throws(() => createStrictStopReceiptStore(f.dir, CONTEXT), { code: "EEXIST" });
  assert.throws(() => openStrictStopReceiptStore(f.dir, { ...CONTEXT, reviewRoundId: "other" }), { code: "STOP_RECEIPT_CONTEXT" });

  // Initially empty.
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.throws(() => store.registerGeneration(2), { code: "STOP_RECEIPT_GENERATION" });
  assert.throws(() => store.registerGeneration(0), { code: "STOP_RECEIPT_GENERATION" });

  // Register generation 1; idempotent retry works; readFinalizationReceipt refuses while active.
  assert.deepEqual(store.registerGeneration(1), { generationSequence: 1, active: true });
  assert.deepEqual(store.registerGeneration(1), { generationSequence: 1, active: true });
  assert.throws(() => store.registerGeneration(2), { code: "STOP_RECEIPT_GENERATION" });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);

  // Context mismatch and wrong generation fail cleanly.
  assert.throws(() => store.recordStopReceipt(makeReceiptInput({ sessionId: "other" })), { code: "STOP_RECEIPT_CONTEXT" });
  assert.throws(() => store.recordStopReceipt(makeReceiptInput({ generationSequence: 2 })), { code: "STOP_RECEIPT_GENERATION" });

  // Record generation 1 receipt; retry is idempotent; conflict is refused.
  const r1Input = makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") });
  const r1 = store.recordStopReceipt(r1Input);
  assert.equal(Object.isFrozen(r1), true);
  assert.deepEqual(store.recordStopReceipt(r1Input), r1);
  assert.throws(
    () => store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("b") })),
    { code: "STOP_RECEIPT_CONFLICT" },
  );

  // Read succeeds for generation 1.
  const final1 = store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") });
  assert.deepEqual(final1, {
    ...CONTEXT,
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    stopEvidenceVersion: r1.stopEvidenceVersion,
    receipt: r1,
  });
  assert.equal(Object.isFrozen(final1), true);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("b") }), null);

  // Reopen in fresh child process via fork() and verify finalization receipt survives.
  const helper = path.join(f.base, "reopen-child.mjs");
  fs.writeFileSync(helper, `
    import { openStrictStopReceiptStore } from ${JSON.stringify(new URL("../lib/strict-stop-receipt-store.mjs", import.meta.url).href)};
    process.on("message", msg => {
      const store = openStrictStopReceiptStore(msg.dir, msg.context);
      const found = store.readFinalizationReceipt(msg.query);
      process.send({ found });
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

  // Registering generation 2 invalidates generation 1 lookup and blocks while active.
  assert.deepEqual(store.registerGeneration(2), { generationSequence: 2, active: true });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);

  // Reusing finalCaptureVersion from generation 1 in generation 2 is refused.
  assert.throws(
    () => store.recordStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: digest("a") })),
    { code: "STOP_RECEIPT_CONFLICT" },
  );

  // Record generation 2 receipt; gen 2 resolves, gen 1 stays stale null.
  const r2 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: digest("b") }));
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: digest("b") }).stopEvidenceVersion, r2.stopEvidenceVersion);

  // Bad query inputs fail closed returning null.
  for (const badQuery of [
    null,
    new Proxy({ generationSequence: 2, finalCaptureVersion: digest("b") }, {}),
    { generationSequence: -0, finalCaptureVersion: digest("b") },
    { generationSequence: 2, finalCaptureVersion: "bad" },
    { generationSequence: 2, finalCaptureVersion: digest("b"), extra: 1 },
  ]) {
    assert.equal(store.readFinalizationReceipt(badQuery), null);
  }
});

linux("refuses abandoned lock, symlink, hardlink, unsafe modes, mixed namespaces, and corrupt records", t => {
  for (const mixedName of ["authority.json", "human-authority.json", "publication-journal", "publication-key", "current.json"]) {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
    fs.writeFileSync(path.join(f.dir, mixedName), "{}");
    assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /mixed stop evidence namespace/);
    assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  }

  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  const r1 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
  const validBytes = fs.readFileSync(f.file);

  // Abandoned lock never removed.
  fs.mkdirSync(f.lock, { mode: 0o700 });
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), { code: "EEXIST" });
  assert.throws(() => store.registerGeneration(2), { code: "EEXIST" });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
  assert.equal(fs.existsSync(f.lock), true);
  fs.rmdirSync(f.lock);

  // Unsafe directory mode 0o750.
  fs.chmodSync(f.dir, 0o750);
  assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), /unsafe stop evidence directory/);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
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

  // Restore valid file and verify recovery.
  fs.writeFileSync(f.file, validBytes, { mode: 0o600 });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }).stopEvidenceVersion, r1.stopEvidenceVersion);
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

  // 3. Post-rename parent-dir fsync failure: retry reconciles without rewriting.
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

  // 5. readFinalizationReceipt returns null if file fsync fails during read.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
    const fileStat = fs.statSync(f.file);
    let arm = false;
    let tripped = false;
    const faultyReader = openStrictStopReceiptStore(f.dir, CONTEXT, {
      fsyncSync(fd) {
        const st = fs.fstatSync(fd);
        if (arm && st.dev === fileStat.dev && st.ino === fileStat.ino) {
          tripped = true;
          throw Error("read fsync fail");
        }
        fs.fsyncSync(fd);
      },
    });
    arm = true;
    assert.equal(faultyReader.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: digest("a") }), null);
    assert.equal(tripped, true);
  }
});

linux("enforces MAX_STOP_RECEIPTS capacity limit", t => {
  const f = fixture(t);
  createStrictStopReceiptStore(f.dir, CONTEXT);
  const receipts = [];
  for (let i = 1; i <= MAX_STOP_RECEIPTS; i++) {
    const hex = i.toString(16).padStart(64, "0");
    receipts.push(parseStrictStopReceipt(makeReceiptInput({ generationSequence: i, finalCaptureVersion: hex })));
  }
  fs.writeFileSync(f.file, JSON.stringify({
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: MAX_STOP_RECEIPTS,
    activeGeneration: null,
    receipts,
  }) + "\n", { mode: 0o600 });

  const store = openStrictStopReceiptStore(f.dir, CONTEXT);
  assert.deepEqual(store.registerGeneration(MAX_STOP_RECEIPTS + 1), { generationSequence: MAX_STOP_RECEIPTS + 1, active: true });
  assert.throws(
    () => store.recordStopReceipt(makeReceiptInput({
      generationSequence: MAX_STOP_RECEIPTS + 1,
      finalCaptureVersion: (MAX_STOP_RECEIPTS + 1).toString(16).padStart(64, "0"),
    })),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
  );
});

linux("enforces MAX_STOP_RECEIPT_BYTES pre-write without bricking the store", t => {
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
  let totalBytes = 0;
  for (let i = 1; i <= MAX_STOP_RECEIPTS; i++) {
    const receipt = parseStrictStopReceipt(makeReceiptInput({
      generationSequence: i,
      finalCaptureVersion: i.toString(16).padStart(64, "0"),
      members: largeMembers,
      provedMembersExited: largeRoles,
    }));
    const candidate = {
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: i,
      activeGeneration: null,
      receipts: [...receipts, receipt],
    };
    const nextBytes = Buffer.byteLength(JSON.stringify(candidate) + "\n", "utf8");
    if (nextBytes > MAX_STOP_RECEIPT_BYTES) break;
    receipts.push(receipt);
    totalBytes = nextBytes;
  }
  assert.ok(receipts.length > 0 && receipts.length < MAX_STOP_RECEIPTS);
  assert.ok(totalBytes <= MAX_STOP_RECEIPT_BYTES);

  // 1. recordStopReceipt refuses before modifying disk when next receipt would exceed MAX_STOP_RECEIPT_BYTES.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    fs.writeFileSync(f.file, JSON.stringify({
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: receipts.length,
      activeGeneration: null,
      receipts,
    }) + "\n", { mode: 0o600 });

    const store = openStrictStopReceiptStore(f.dir, CONTEXT);
    const nextSeq = receipts.length + 1;
    assert.deepEqual(store.registerGeneration(nextSeq), { generationSequence: nextSeq, active: true });
    const before = fs.readFileSync(f.file);
    assert.throws(
      () => store.recordStopReceipt(makeReceiptInput({
        generationSequence: nextSeq,
        finalCaptureVersion: nextSeq.toString(16).padStart(64, "0"),
        members: largeMembers,
        provedMembersExited: largeRoles,
      })),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
    );
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.deepEqual(openStrictStopReceiptStore(f.dir, CONTEXT).registerGeneration(nextSeq), { generationSequence: nextSeq, active: true });
  }

  // 2. registerGeneration and stopReceiptFile.replace also refuse pre-write above MAX_STOP_RECEIPT_BYTES.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const rawFile = stopReceiptFile(f.dir, v => v);
    const oversized = {
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: receipts.length + 1,
      activeGeneration: receipts.length + 1,
      receipts: [...receipts, parseStrictStopReceipt(makeReceiptInput({
        generationSequence: receipts.length + 1,
        finalCaptureVersion: (receipts.length + 1).toString(16).padStart(64, "0"),
        members: largeMembers,
        provedMembersExited: largeRoles,
      }))],
    };
    assert.throws(() => rawFile.replace(oversized), /stop evidence byte limit/);
    assert.equal(JSON.parse(fs.readFileSync(f.file, "utf8")).highestGeneration, 0);

    // Seed right at MAX_STOP_RECEIPT_BYTES so registerGeneration(10000) (+2 bytes) crosses the limit.
    const exactReceipts = [];
    let nextSeq = 1;
    const tryAppend = receipt => {
      const candidate = {
        format: STOP_RECEIPT_FORMAT,
        context: CONTEXT,
        highestGeneration: 9999,
        activeGeneration: null,
        receipts: [...exactReceipts, receipt],
      };
      const size = Buffer.byteLength(JSON.stringify(candidate) + "\n", "utf8");
      if (size <= MAX_STOP_RECEIPT_BYTES - 1500) {
        exactReceipts.push(receipt);
        return size;
      }
      return -1;
    };
    while (tryAppend(parseStrictStopReceipt(makeReceiptInput({
      generationSequence: nextSeq,
      finalCaptureVersion: nextSeq.toString(16).padStart(64, "0"),
      members: largeMembers,
      provedMembersExited: largeRoles,
    }))) >= 0) {
      nextSeq++;
    }
    while (tryAppend(parseStrictStopReceipt(makeReceiptInput({
      generationSequence: nextSeq,
      finalCaptureVersion: nextSeq.toString(16).padStart(64, "0"),
    }))) >= 0) {
      nextSeq++;
    }

    const prefixBytes = Buffer.byteLength(JSON.stringify({
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: 9999,
      activeGeneration: null,
      receipts: exactReceipts,
    }) + "\n", "utf8");
    const targetReceiptBytes = MAX_STOP_RECEIPT_BYTES - prefixBytes - 1; // -1 for comma before last receipt
    assert.ok(targetReceiptBytes >= 1499 && targetReceiptBytes <= 2500);

    const makePaddedReceipt = (roleCount, lastRoleLen, startTimeLen) => {
      const extra = [];
      for (let idx = 0; idx < roleCount; idx++) {
        extra.push({ role: `${"r".repeat(95)}-${idx}`, pid: 3000 + idx, startTime: "30000" });
      }
      if (lastRoleLen > 0) {
        extra.push({ role: "x".repeat(lastRoleLen), pid: 3999, startTime: "30000" });
      }
      const members = [{ role: "init", pid: 1002, startTime: "12346" }, { role: "worker", pid: 1003, startTime: "12347" }, ...extra];
      return parseStrictStopReceipt(makeReceiptInput({
        generationSequence: 9999,
        finalCaptureVersion: (9999).toString(16).padStart(64, "0"),
        outer: { pid: 1001, startTime: "1".repeat(startTimeLen) },
        members,
        provedMembersExited: members.map(m => m.role),
      }));
    };
    let roleCount = 0;
    while (roleCount < MAX_STOP_MEMBERS - 3 &&
      targetReceiptBytes - Buffer.byteLength(JSON.stringify(makePaddedReceipt(roleCount + 1, 0, 1)), "utf8") >= 100) {
      roleCount++;
    }
    const baseFitLen = Buffer.byteLength(JSON.stringify(makePaddedReceipt(roleCount, 0, 1)), "utf8");
    const remForRole = targetReceiptBytes - baseFitLen;
    const lastRoleLen = Math.floor((remForRole - 45) / 2);
    assert.ok(lastRoleLen >= 1 && lastRoleLen <= 250, `unexpected lastRoleLen=${lastRoleLen}`);
    const afterRoleLen = Buffer.byteLength(JSON.stringify(makePaddedReceipt(roleCount, lastRoleLen, 1)), "utf8");
    const startTimeLen = 1 + (targetReceiptBytes - afterRoleLen);
    assert.ok(startTimeLen >= 1 && startTimeLen <= 20, `unexpected startTimeLen=${startTimeLen}`);
    const fitReceipt = makePaddedReceipt(roleCount, lastRoleLen, startTimeLen);
    const withFit = [...exactReceipts, fitReceipt];
    const fitRecord = {
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: 9999,
      activeGeneration: null,
      receipts: withFit,
    };
    const fitBytes = Buffer.byteLength(JSON.stringify(fitRecord) + "\n", "utf8");
    assert.equal(fitBytes, MAX_STOP_RECEIPT_BYTES);

    fs.writeFileSync(f.file, JSON.stringify(fitRecord) + "\n", { mode: 0o600 });
    const nearFullStore = openStrictStopReceiptStore(f.dir, CONTEXT);
    const beforeBytes = fs.readFileSync(f.file);
    assert.throws(
      () => nearFullStore.registerGeneration(10000),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
    );
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    assert.equal(openStrictStopReceiptStore(f.dir, CONTEXT).readFinalizationReceipt({
      generationSequence: 9999,
      finalCaptureVersion: fitReceipt.finalCaptureVersion,
    }).stopEvidenceVersion, fitReceipt.stopEvidenceVersion);
  }
});
