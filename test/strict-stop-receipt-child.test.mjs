import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  MAX_SINGLE_RECEIPT_BYTES,
  STOP_RECEIPT_FORMAT,
  createStrictStopReceiptStore,
  openStrictStopReceiptRetirement,
  openStrictStopReceiptStore,
  parseStrictStopReceipt,
} from "../lib/strict-stop-receipt-store.mjs";
import {
  STOP_RECEIPT_CHILD_FORMAT,
  STOP_RECEIPT_CHILD_TIMEOUT_MS,
  STOP_RECEIPT_REPLY_MAX_BYTES,
  STOP_RECEIPT_REQUEST_MAX_BYTES,
  parseStopReceiptChildReply,
  parseStopReceiptRequest,
  receiveStopReceiptChild,
} from "../lib/strict-stop-receipt-child.mjs";

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const digest = ch => ch.repeat(64);
const CONTEXT = {
  projectId: "proj-1",
  sessionId: "sess-1",
  reviewRoundId: "round-1",
};
const BOOT_ID = "12345678-1234-4234-8234-123456789abc";
const PID_NS = "pid:[4026531836]";
const UNAVAILABLE = { kind: "rejected", code: "unavailable" };

function makeReceiptInput(overrides = {}) {
  return {
    format: STOP_RECEIPT_FORMAT,
    projectId: CONTEXT.projectId,
    sessionId: CONTEXT.sessionId,
    reviewRoundId: CONTEXT.reviewRoundId,
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    bootId: BOOT_ID,
    pidNs: PID_NS,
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

function makeRequest(receiptOverrides = {}, requestOverrides = {}) {
  return {
    format: STOP_RECEIPT_CHILD_FORMAT,
    operation: "recordStopReceipt",
    receipt: makeReceiptInput(receiptOverrides),
    ...requestOverrides,
  };
}

plainTest("retained host requests use the writer's bounded single-message framing", () => {
  const text = JSON.stringify(makeRequest());
  const bytes = Buffer.from(text);
  const shared = Buffer.from(new SharedArrayBuffer(bytes.length));
  bytes.copy(shared);
  assert.deepEqual(parseStopReceiptRequest(bytes), parseStrictStopReceipt(makeReceiptInput()));
  for (const bad of [null, text, makeRequest(), shared, new Proxy(bytes, {}),
    Buffer.alloc(0), Buffer.alloc(STOP_RECEIPT_REQUEST_MAX_BYTES + 1),
    Buffer.from("\uFEFF" + text), Buffer.from(text + "\n"), Buffer.from(text + text),
    Buffer.from(text.replace('"generationSequence":1', '"generationSequence":2,"generationSequence":1')),
    Buffer.from(text.replace('"generationSequence":1', '"generationSequence":1.0')),
    Buffer.from(text.replace('"format":1', '"format":2')),
    Buffer.from(text.replace("recordStopReceipt", "registerGeneration")),
    Buffer.from(JSON.stringify(makeRequest({}, { path: "/tmp" })))]) {
    assert.equal(parseStopReceiptRequest(bad), null);
  }
});

function makeEnrollment(dir, overrides = {}) {
  return {
    stopEvidenceDirectory: dir,
    expectedContext: { ...CONTEXT },
    expectedGenerationSequence: 1,
    expectedFinalCaptureVersion: digest("a"),
    ...overrides,
  };
}

function streamFromText(text, chunkSize = 0) {
  const pt = new PassThrough();
  const buf = Buffer.from(text, "utf8");
  if (chunkSize > 0) {
    for (let i = 0; i < buf.length; i += chunkSize) {
      pt.write(buf.subarray(i, i + chunkSize));
    }
    pt.end();
  } else {
    pt.end(buf);
  }
  return pt;
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "stop-receipt-child-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "stop-evidence");
  return { base, dir, file: path.join(dir, "stop-evidence.json"), lock: path.join(dir, ".stop-lock") };
}

plainTest("exports match contract constants", () => {
  assert.equal(STOP_RECEIPT_CHILD_FORMAT, 1);
  assert.equal(STOP_RECEIPT_REQUEST_MAX_BYTES, MAX_SINGLE_RECEIPT_BYTES + 1024);
  assert.equal(STOP_RECEIPT_REQUEST_MAX_BYTES, 41984);
  assert.equal(STOP_RECEIPT_REPLY_MAX_BYTES, 512);
  assert.equal(STOP_RECEIPT_CHILD_TIMEOUT_MS, 1000);
});

linux("1. ordinary offline success via chunked binary stream, canonicalization, and fresh reopen", async t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);

  const unsortedReceipt = makeReceiptInput({
    members: [
      { role: "worker", pid: 1003, startTime: "12347" },
      { role: "init", pid: 1002, startTime: "12346" },
    ],
    provedMembersExited: ["worker", "init"],
  });
  const canonical = parseStrictStopReceipt(unsortedReceipt);
  const input = streamFromText(JSON.stringify({
    format: STOP_RECEIPT_CHILD_FORMAT,
    operation: "recordStopReceipt",
    receipt: unsortedReceipt,
  }), 17);

  const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir));
  assert.equal(input.destroyed, true);
  assert.equal(Object.isFrozen(reply), true);
  assert.ok(Buffer.byteLength(JSON.stringify(reply), "utf8") <= STOP_RECEIPT_REPLY_MAX_BYTES);
  assert.deepEqual(reply, {
    kind: "recorded",
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    stopEvidenceVersion: canonical.stopEvidenceVersion,
  });
  assert.deepEqual(parseStopReceiptChildReply(reply), reply);

  const reopened = openStrictStopReceiptStore(f.dir, CONTEXT);
  const finalReceipt = reopened.readFinalizationReceipt({
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
  });
  const latestEvidence = reopened.readLatestFinalizationEvidence(digest("a"));
  assert.equal(finalReceipt.stopEvidenceVersion, reply.stopEvidenceVersion);
  assert.equal(latestEvidence.stopEvidenceVersion, reply.stopEvidenceVersion);

  // Large valid max-member receipt near MAX_SINGLE_RECEIPT_BYTES (fits within STOP_RECEIPT_REQUEST_MAX_BYTES)
  {
    const lf = fixture(t);
    const largeContext = {
      projectId: `p-${"a".repeat(254)}`,
      sessionId: `s-${"b".repeat(254)}`,
      reviewRoundId: `r-${"c".repeat(254)}`,
    };
    const lStore = createStrictStopReceiptStore(lf.dir, largeContext);
    lStore.registerGeneration(1);

    const extraMembers = Array.from({ length: 62 }, (_, i) => ({
      role: `m${String(i).padStart(2, "0")}-${"x".repeat(252)}`,
      pid: 2000 + i,
      startTime: "12345678901234567890",
    }));
    const members = [
      { role: "init", pid: 1002, startTime: "12345678901234567890" },
      { role: "worker", pid: 1003, startTime: "12345678901234567890" },
      ...extraMembers,
    ];
    const largeReceipt = makeReceiptInput({
      ...largeContext,
      init: { pid: 1002, startTime: "12345678901234567890" },
      members,
      provedMembersExited: members.map(m => m.role),
    });
    const largeReqJson = JSON.stringify({
      format: STOP_RECEIPT_CHILD_FORMAT,
      operation: "recordStopReceipt",
      receipt: largeReceipt,
    });
    const largeReqBytes = Buffer.byteLength(largeReqJson, "utf8");
    assert.ok(largeReqBytes > 35_000 && largeReqBytes <= STOP_RECEIPT_REQUEST_MAX_BYTES);

    const largeInput = streamFromText(largeReqJson, 4096);
    const largeReply = await receiveStopReceiptChild(largeInput, {
      stopEvidenceDirectory: lf.dir,
      expectedContext: largeContext,
      expectedGenerationSequence: 1,
      expectedFinalCaptureVersion: digest("a"),
    });
    assert.equal(largeReply.kind, "recorded");
    assert.equal(largeInput.destroyed, true);
  }
});

linux("2. mismatched bindings, extra path fields, forbidden ops, and wrong format/stopKind make zero store calls", async t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  const beforeBytes = fs.readFileSync(f.file);

  let fsyncCalls = 0;
  let renameCalls = 0;
  const spyOptions = {
    storageOperations: {
      fsyncSync() { fsyncCalls++; },
      renameSync() { renameCalls++; },
    },
  };

  const cases = [
    makeRequest({ projectId: "proj-other" }),
    makeRequest({ sessionId: "sess-other" }),
    makeRequest({ reviewRoundId: "round-other" }),
    makeRequest({ generationSequence: 2 }),
    makeRequest({ finalCaptureVersion: digest("b") }),
    makeRequest({ stopEvidenceVersion: digest("f") }),
    makeRequest({}, { stopEvidenceDirectory: f.dir }),
    makeRequest({}, { directory: f.dir }),
    makeRequest({}, { path: f.file }),
    makeRequest({ path: f.file }),
    makeRequest({}, { operation: "registerGeneration" }),
    makeRequest({}, { operation: "retireGeneration" }),
    makeRequest({}, { operation: "readFinalizationReceipt" }),
    makeRequest({}, { operation: "restart" }),
    makeRequest({}, { format: 0 }),
    makeRequest({}, { format: 2 }),
    makeRequest({}, { format: "1" }),
    makeRequest({}, { format: true }),
    makeRequest({ stopKind: "restart" }),
    makeRequest({ stopKind: "non-finalizing-graceful" }),
  ];

  for (const payload of cases) {
    const input = streamFromText(JSON.stringify(payload), 64);
    const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(Object.isFrozen(reply), true);
    assert.equal(input.destroyed, true);
  }
  assert.equal(fsyncCalls, 0);
  assert.equal(renameCalls, 0);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
});

linux("3. bounded request, framing, enrollment, and options refusals make zero store calls and destroy input", async t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  const beforeBytes = fs.readFileSync(f.file);

  let fsyncCalls = 0;
  let renameCalls = 0;
  const spyOptions = {
    storageOperations: {
      fsyncSync() { fsyncCalls++; },
      renameSync() { renameCalls++; },
    },
  };

  // Single oversized chunk (> STOP_RECEIPT_REQUEST_MAX_BYTES)
  {
    const input = new PassThrough();
    input.end(Buffer.alloc(STOP_RECEIPT_REQUEST_MAX_BYTES + 1, 0x20));
    const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
  }

  // Multi-chunk boundary crossing MAX vs MAX+1, and exact MAX (41984) consumed fully before schema rejection
  {
    const input = new PassThrough();
    input.write(Buffer.alloc(STOP_RECEIPT_REQUEST_MAX_BYTES, 0x20));
    input.write(Buffer.from([0x20]));
    input.end();
    const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
  }
  {
    const exactPadLen = STOP_RECEIPT_REQUEST_MAX_BYTES - '{"a":""}'.length;
    const exactJson = Buffer.from(JSON.stringify({ a: "x".repeat(exactPadLen) }), "utf8");
    assert.equal(exactJson.length, STOP_RECEIPT_REQUEST_MAX_BYTES);
    let yieldedExact = 0;
    let exactCompleted = false;
    let exactDestroyed = false;
    const exactStream = {
      async *[Symbol.asyncIterator]() {
        yieldedExact++;
        yield exactJson.subarray(0, 41980);
        yieldedExact++;
        yield exactJson.subarray(41980);
        exactCompleted = true;
      },
      destroy() { exactDestroyed = true; },
    };
    const exactReply = await receiveStopReceiptChild(exactStream, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(exactReply, UNAVAILABLE);
    assert.equal(Object.isFrozen(exactReply), true);
    assert.equal(yieldedExact, 2);
    assert.equal(exactCompleted, true);
    assert.equal(exactDestroyed, true);

    let yieldedOver = 0;
    let overCompleted = false;
    const overStream = {
      async *[Symbol.asyncIterator]() {
        yieldedOver++;
        yield Buffer.alloc(STOP_RECEIPT_REQUEST_MAX_BYTES, 0x7b);
        yieldedOver++;
        yield Buffer.from([0x7d]);
        yieldedOver++;
        yield Buffer.from([0x20]);
        overCompleted = true;
      },
      destroy() {},
    };
    const overReply = await receiveStopReceiptChild(overStream, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(overReply, UNAVAILABLE);
    assert.equal(yieldedOver, 2);
    assert.equal(overCompleted, false);
  }

  // Empty stream, invalid UTF-8, UTF-8 BOM, non-canonical JSON, non-Buffer chunk
  const validJson = JSON.stringify(makeRequest());
  const badBuffers = [
    Buffer.alloc(0),
    Buffer.from([0xff, 0xfe]),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validJson, "utf8")]),
    Buffer.from(` ${validJson}`, "utf8"),
    Buffer.from(`${validJson} `, "utf8"),
    Buffer.from(`${validJson}\n`, "utf8"),
    Buffer.from(JSON.stringify(makeRequest(), null, 2), "utf8"),
    Buffer.from(`${validJson}${validJson}`, "utf8"),
    Buffer.from(`{"format":1,"format":1,"operation":"recordStopReceipt","receipt":${JSON.stringify(makeReceiptInput())}}`, "utf8"),
    Buffer.from(validJson.replace('"sinceTicks":100', '"sinceTicks":1e2'), "utf8"),
    Buffer.from(validJson.replace('"sinceTicks":100', '"sinceTicks":-0'), "utf8"),
  ];
  for (const buf of badBuffers) {
    const input = new PassThrough();
    input.end(buf);
    const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
  }

  // Non-Buffer chunks (string mode & Uint8Array object mode)
  for (const input of [
    Readable.from([validJson]),
    Readable.from([new Uint8Array(Buffer.from(validJson, "utf8"))], { objectMode: true }),
  ]) {
    const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), spyOptions);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
  }

  // Invalid enrollment objects (including Proxy and uninvoked getter)
  let enrollmentGetterCalled = false;
  const getterEnrollment = makeEnrollment(f.dir);
  Object.defineProperty(getterEnrollment, "stopEvidenceDirectory", {
    enumerable: true,
    get() { enrollmentGetterCalled = true; return f.dir; },
  });
  class CustomEnrollment {}
  const customEnrollment = Object.assign(new CustomEnrollment(), makeEnrollment(f.dir));
  const nonEnumEnrollment = {
    expectedContext: { ...CONTEXT },
    expectedGenerationSequence: 1,
    expectedFinalCaptureVersion: digest("a"),
  };
  Object.defineProperty(nonEnumEnrollment, "stopEvidenceDirectory", { value: f.dir, enumerable: false });

  const badEnrollments = [
    null,
    "bad",
    [],
    new Proxy(makeEnrollment(f.dir), {}),
    getterEnrollment,
    customEnrollment,
    nonEnumEnrollment,
    { ...makeEnrollment(f.dir), extra: 1 },
    { ...makeEnrollment(f.dir), [Symbol("x")]: 1 },
    makeEnrollment(""),
    makeEnrollment("/tmp/\0bad"),
    makeEnrollment("x".repeat(4097)),
    makeEnrollment(f.dir, { expectedContext: { projectId: "proj-1", sessionId: "sess-1" } }),
    makeEnrollment(f.dir, { expectedContext: { ...CONTEXT, projectId: "../bad" } }),
    makeEnrollment(f.dir, { expectedGenerationSequence: 0 }),
    makeEnrollment(f.dir, { expectedGenerationSequence: -0 }),
    makeEnrollment(f.dir, { expectedGenerationSequence: 1_000_001 }),
    makeEnrollment(f.dir, { expectedFinalCaptureVersion: "a".repeat(63) }),
    makeEnrollment(f.dir, { expectedFinalCaptureVersion: "A".repeat(64) }),
  ];
  for (const badEnrollment of badEnrollments) {
    const input = streamFromText(validJson);
    const reply = await receiveStopReceiptChild(input, badEnrollment, spyOptions);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
  }
  assert.equal(enrollmentGetterCalled, false);

  // Invalid options objects
  let optionsGetterCalled = false;
  const getterOptions = {};
  Object.defineProperty(getterOptions, "timeoutMs", {
    enumerable: true,
    get() { optionsGetterCalled = true; return 50; },
  });
  const nonEnumOptions = {};
  Object.defineProperty(nonEnumOptions, "timeoutMs", { value: 50, enumerable: false });
  const badOptionsList = [
    null,
    123,
    [],
    new Proxy({}, {}),
    getterOptions,
    nonEnumOptions,
    { extra: 1 },
    { timeoutMs: 0 },
    { timeoutMs: -0 },
    { timeoutMs: 1001 },
    { timeoutMs: 1.5 },
    { timeoutMs: undefined },
  ];
  for (const badOpts of badOptionsList) {
    const input = streamFromText(validJson);
    const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), badOpts);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
  }
  assert.equal(optionsGetterCalled, false);

  // Invalid input stream argument (including async iterable lacking .destroy) does not throw
  assert.deepEqual(await receiveStopReceiptChild(null, makeEnrollment(f.dir), spyOptions), UNAVAILABLE);
  assert.deepEqual(await receiveStopReceiptChild({}, makeEnrollment(f.dir), spyOptions), UNAVAILABLE);
  let noDestroyEntered = false;
  const noDestroyInput = { async *[Symbol.asyncIterator]() { noDestroyEntered = true; yield Buffer.from("{}"); } };
  const noDestroyReply = await receiveStopReceiptChild(noDestroyInput, makeEnrollment(f.dir), spyOptions);
  assert.deepEqual(noDestroyReply, UNAVAILABLE);
  assert.equal(Object.isFrozen(noDestroyReply), true);
  assert.equal(noDestroyEntered, false);

  assert.equal(fsyncCalls, 0);
  assert.equal(renameCalls, 0);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
});

linux("4a. lost-reply reconciliation, conflicting retry, retired generation, and inactive generation", async t => {
  // Lost-reply reconciliation & conflicting retry
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);

    let firstRenames = 0;
    const firstReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest()), 32),
      makeEnrollment(f.dir),
      {
        storageOperations: {
          renameSync(from, to) {
            firstRenames++;
            fs.renameSync(from, to);
          },
        },
      },
    );
    assert.equal(firstReply.kind, "recorded");
    assert.equal(firstRenames, 1);

    const committedBytes = fs.readFileSync(f.file);
    let retryRenames = 0;
    const retryUnsorted = makeRequest({
      members: [
        { role: "worker", pid: 1003, startTime: "12347" },
        { role: "init", pid: 1002, startTime: "12346" },
      ],
      provedMembersExited: ["worker", "init"],
    });
    for (const retryPayload of [makeRequest(), retryUnsorted]) {
      const retryReply = await receiveStopReceiptChild(
        streamFromText(JSON.stringify(retryPayload), 32),
        makeEnrollment(f.dir),
        {
          storageOperations: {
            renameSync() { retryRenames++; },
          },
        },
      );
      assert.deepEqual(retryReply, firstReply);
    }
    assert.equal(retryRenames, 0);
    assert.deepEqual(fs.readFileSync(f.file), committedBytes);

    // Conflicting retry (different provedAtBootNs and different members) -> unavailable
    for (const conflict of [
      makeRequest({ provedAtBootNs: 111111111 }),
      makeRequest({
        members: [
          { role: "init", pid: 1002, startTime: "12346" },
          { role: "worker", pid: 1099, startTime: "12347" },
        ],
      }),
    ]) {
      const reply = await receiveStopReceiptChild(
        streamFromText(JSON.stringify(conflict)),
        makeEnrollment(f.dir),
      );
      assert.deepEqual(reply, UNAVAILABLE);
      assert.deepEqual(fs.readFileSync(f.file), committedBytes);
    }

    // Unregistered next generation 2 -> unavailable
    const inactiveReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest({ generationSequence: 2, finalCaptureVersion: digest("b") }))),
      makeEnrollment(f.dir, { expectedGenerationSequence: 2, expectedFinalCaptureVersion: digest("b") }),
    );
    assert.deepEqual(inactiveReply, UNAVAILABLE);
    assert.deepEqual(fs.readFileSync(f.file), committedBytes);
  }

  // Unregistered generation 1 on empty store -> unavailable
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const emptyBytes = fs.readFileSync(f.file);
    const reply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
    );
    assert.deepEqual(reply, UNAVAILABLE);
    assert.deepEqual(fs.readFileSync(f.file), emptyBytes);
  }

  // Retired generation refusal
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
      readQuiescence: () => ({
        projectId: CONTEXT.projectId,
        sessionId: CONTEXT.sessionId,
        reviewRoundId: CONTEXT.reviewRoundId,
        generationSequence: 1,
        bootId: BOOT_ID,
        pidNs: PID_NS,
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
        quiescenceKind: "non-finalizing-graceful",
      }),
    });
    retirement.retireGeneration({
      format: STOP_RECEIPT_FORMAT,
      projectId: CONTEXT.projectId,
      sessionId: CONTEXT.sessionId,
      reviewRoundId: CONTEXT.reviewRoundId,
      generationSequence: 1,
      bootId: BOOT_ID,
      pidNs: PID_NS,
      sinceTicks: 100,
      outer: { pid: 1001, startTime: "12345" },
      init: { pid: 1002, startTime: "12346" },
      retirementKind: "aborted",
    });
    const retiredBytes = fs.readFileSync(f.file);
    const reply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
    );
    assert.deepEqual(reply, UNAVAILABLE);
    assert.deepEqual(fs.readFileSync(f.file), retiredBytes);
  }
});

linux("4b. pre-rename fault, post-rename parent-fsyncSync fault reconciliation, held lock, and stream interruptions", async t => {
  // Pre-rename fault (.tmp fsyncSync throws, and renameSync throws)
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    const dirStat = fs.statSync(f.dir);
    const fileStat = fs.statSync(f.file);
    const parentStat = fs.statSync(f.base);
    const beforeBytes = fs.readFileSync(f.file);

    let tmpTripped = false;
    const tmpFaultReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
      {
        storageOperations: {
          fsyncSync(fd) {
            const st = fs.fstatSync(fd);
            const known = [dirStat, fileStat, parentStat].some(s => s.dev === st.dev && s.ino === st.ino);
            if (!known && st.isFile() && !tmpTripped) {
              tmpTripped = true;
              throw Error("injected pre-rename tmp fsync fault");
            }
            fs.fsyncSync(fd);
          },
        },
      },
    );
    assert.equal(tmpTripped, true);
    assert.deepEqual(tmpFaultReply, UNAVAILABLE);
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    assert.equal(fs.existsSync(f.lock), false);

    const faultReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
      {
        storageOperations: {
          renameSync() { throw Error("injected pre-rename fault"); },
        },
      },
    );
    assert.deepEqual(faultReply, UNAVAILABLE);
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    assert.equal(fs.existsSync(f.lock), false);

    const healthyReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
    );
    assert.equal(healthyReply.kind, "recorded");
  }

  // Post-rename parent-fsyncSync fault -> returns unavailable, healthy retry reconciles with 0 renames
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    const parentStat = fs.statSync(f.base);

    let renamed = false;
    let tripped = false;
    const faultReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
      {
        storageOperations: {
          renameSync(from, to) {
            fs.renameSync(from, to);
            renamed = true;
          },
          fsyncSync(fd) {
            const st = fs.fstatSync(fd);
            if (renamed && !tripped && st.dev === parentStat.dev && st.ino === parentStat.ino) {
              tripped = true;
              throw Error("injected post-rename parent fsync fault");
            }
            fs.fsyncSync(fd);
          },
        },
      },
    );
    assert.equal(tripped, true);
    assert.deepEqual(faultReply, UNAVAILABLE);
    assert.equal(fs.existsSync(f.lock), false);

    let retryRenames = 0;
    const retryReply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
      {
        storageOperations: {
          renameSync() { retryRenames++; },
        },
      },
    );
    assert.equal(retryReply.kind, "recorded");
    assert.equal(retryRenames, 0);
  }

  // Held .stop-lock (EEXIST)
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    fs.mkdirSync(f.lock, { mode: 0o700 });
    const beforeBytes = fs.readFileSync(f.file);

    const reply = await receiveStopReceiptChild(
      streamFromText(JSON.stringify(makeRequest())),
      makeEnrollment(f.dir),
    );
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(fs.existsSync(f.lock), true);
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
  }

  // Mid-stream interruption, truncated JSON EOF, and timeout expiry
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    const beforeBytes = fs.readFileSync(f.file);

    // Mid-stream destroy(Error)
    const broken = new PassThrough();
    broken.write(Buffer.from('{"format":1,"operation":"recordStopReceipt"', "utf8"));
    setTimeout(() => broken.destroy(Error("pipe broken")), 10);
    assert.deepEqual(await receiveStopReceiptChild(broken, makeEnrollment(f.dir)), UNAVAILABLE);
    assert.equal(broken.destroyed, true);

    // Truncated JSON EOF
    const truncated = new PassThrough();
    truncated.end(Buffer.from('{"format":1,"operation":"recordStopReceipt"', "utf8"));
    assert.deepEqual(await receiveStopReceiptChild(truncated, makeEnrollment(f.dir)), UNAVAILABLE);
    assert.equal(truncated.destroyed, true);

    // Stalled stream with timeoutMs: 40
    const stalled = new PassThrough();
    stalled.write(Buffer.from('{"format":1', "utf8"));
    assert.deepEqual(await receiveStopReceiptChild(stalled, makeEnrollment(f.dir), { timeoutMs: 40 }), UNAVAILABLE);
    assert.equal(stalled.destroyed, true);

    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
  }
});

plainTest("5. parseStopReceiptChildReply validates replies strictly", () => {
  const recorded = {
    kind: "recorded",
    generationSequence: 1,
    finalCaptureVersion: digest("a"),
    stopEvidenceVersion: digest("b"),
  };
  const parsedRecorded = parseStopReceiptChildReply(recorded);
  assert.deepEqual(parsedRecorded, recorded);
  assert.equal(Object.isFrozen(parsedRecorded), true);

  const nullProtoRecorded = Object.assign(Object.create(null), recorded);
  assert.deepEqual(parseStopReceiptChildReply(nullProtoRecorded), recorded);

  const parsedUnavailable = parseStopReceiptChildReply(UNAVAILABLE);
  assert.deepEqual(parsedUnavailable, UNAVAILABLE);
  assert.equal(Object.isFrozen(parsedUnavailable), true);

  let getterCalled = false;
  const getterKind = { ...recorded };
  Object.defineProperty(getterKind, "kind", {
    enumerable: true,
    get() { getterCalled = true; return "recorded"; },
  });
  const getterCode = { kind: "rejected" };
  Object.defineProperty(getterCode, "code", {
    enumerable: true,
    get() { getterCalled = true; return "unavailable"; },
  });
  class CustomReply {}
  const custom = Object.assign(new CustomReply(), UNAVAILABLE);
  const nonEnumCodeReply = { kind: "rejected" };
  Object.defineProperty(nonEnumCodeReply, "code", { value: "unavailable", enumerable: false });
  const nonEnumKindReply = { code: "unavailable" };
  Object.defineProperty(nonEnumKindReply, "kind", { value: "rejected", enumerable: false });

  const invalidReplies = [
    null,
    undefined,
    true,
    "recorded",
    [],
    new Proxy(recorded, {}),
    new Proxy(UNAVAILABLE, {}),
    getterKind,
    getterCode,
    custom,
    nonEnumCodeReply,
    nonEnumKindReply,
    { ...recorded, [Symbol("x")]: 1 },
    { ...recorded, extra: 1 },
    { kind: "recorded", generationSequence: 1, finalCaptureVersion: digest("a") },
    { ...recorded, generationSequence: 0 },
    { ...recorded, generationSequence: -0 },
    { ...recorded, generationSequence: 1_000_001 },
    { ...recorded, generationSequence: 1.5 },
    { ...recorded, finalCaptureVersion: "a".repeat(63) },
    { ...recorded, finalCaptureVersion: "A".repeat(64) },
    { ...recorded, stopEvidenceVersion: "b".repeat(63) },
    { ...recorded, stopEvidenceVersion: "B".repeat(64) },
    { ...recorded, stopEvidenceVersion: "not-a-digest" },
    { ...recorded, stopEvidenceVersion: 123 },
    { ...recorded, stopEvidenceVersion: "b".repeat(513) },
    { kind: "rejected", code: "other" },
    { kind: "rejected", code: "unavailable", extra: 1 },
    { kind: "other", code: "unavailable" },
  ];
  for (const invalid of invalidReplies) {
    assert.equal(parseStopReceiptChildReply(invalid), null);
  }
  assert.equal(getterCalled, false);
});

plainTest("6. non-Linux host refuses cleanly before inspecting enrollment/options and destroys input", async () => {
  const originalDesc = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    let enrollmentTouched = false;
    const enrollment = new Proxy({}, {
      get() { enrollmentTouched = true; return null; },
      ownKeys() { enrollmentTouched = true; return []; },
    });
    const input = streamFromText(JSON.stringify(makeRequest()));
    const reply = await receiveStopReceiptChild(input, enrollment);
    assert.deepEqual(reply, UNAVAILABLE);
    assert.equal(input.destroyed, true);
    assert.equal(enrollmentTouched, false);
  } finally {
    if (originalDesc) {
      Object.defineProperty(process, "platform", originalDesc);
    }
  }
});

linux("7. refuses non-absolute stopEvidenceDirectory before opening store and still accepts absolute path in same cwd", async t => {
  const f = fixture(t);
  const stopEvidenceDirectory = f.dir;
  const store = createStrictStopReceiptStore(stopEvidenceDirectory, CONTEXT);
  store.registerGeneration(1);

  const prevCwd = process.cwd();
  t.after(() => process.chdir(prevCwd));
  process.chdir(path.dirname(stopEvidenceDirectory));
  try {
    let storeCalls = 0;
    const spyOptions = {
      storageOperations: {
        get fsyncSync() {
          storeCalls++;
          return (...args) => {
            storeCalls++;
            return fs.fsyncSync(...args);
          };
        },
        get renameSync() {
          storeCalls++;
          return (...args) => {
            storeCalls++;
            return fs.renameSync(...args);
          };
        },
      },
    };

    const validJson = JSON.stringify(makeRequest());
    const relDir = path.basename(stopEvidenceDirectory);
    const badDirs = [
      relDir,
      `./${relDir}`,
      `../${path.basename(path.dirname(stopEvidenceDirectory))}/${relDir}`,
      ".",
      "..",
      "stop-evidence",
      "",
      "/tmp/has\0nul",
      "C:\\stop",
      "\\\\server\\share",
    ];

    for (const dir of badDirs) {
      const input = streamFromText(validJson, 32);
      const reply = await receiveStopReceiptChild(input, makeEnrollment(dir), spyOptions);
      assert.deepEqual(reply, UNAVAILABLE);
      assert.equal(Object.isFrozen(reply), true);
      assert.equal(storeCalls, 0);
      assert.equal(input.destroyed, true);
      assert.equal(
        openStrictStopReceiptStore(stopEvidenceDirectory, CONTEXT).readFinalizationReceipt({
          generationSequence: 1,
          finalCaptureVersion: digest("a"),
        }),
        null,
      );
    }

    const canonical = parseStrictStopReceipt(makeReceiptInput());
    const okInput = streamFromText(validJson, 32);
    const okReply = await receiveStopReceiptChild(okInput, makeEnrollment(stopEvidenceDirectory));
    assert.equal(okInput.destroyed, true);
    assert.deepEqual(okReply, {
      kind: "recorded",
      generationSequence: 1,
      finalCaptureVersion: digest("a"),
      stopEvidenceVersion: canonical.stopEvidenceVersion,
    });
  } finally {
    process.chdir(prevCwd);
  }
});

linux("8. long-uptime provedAtBootNs child acceptance, lost-reply retry, reopen, and raw JSON refusals", async t => {
  // Refusal cases on a fresh enrolled store leave store empty with zero store calls.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    const beforeBytes = fs.readFileSync(f.file);

    let storeCalls = 0;
    const spyOptions = {
      storageOperations: {
        get fsyncSync() {
          storeCalls++;
          return (...args) => {
            storeCalls++;
            return fs.fsyncSync(...args);
          };
        },
        get renameSync() {
          storeCalls++;
          return (...args) => {
            storeCalls++;
            return fs.renameSync(...args);
          };
        },
      },
    };

    const baseJson = JSON.stringify(makeRequest({ provedAtBootNs: 987654321 }));
    const rawUnrounded = baseJson.replace('"provedAtBootNs":987654321', '"provedAtBootNs":9007199254740993');
    assert.notEqual(rawUnrounded, baseJson);

    const refusedStreams = [
      JSON.stringify(makeRequest({ provedAtBootNs: 9007199254740992 })),
      rawUnrounded,
      JSON.stringify(makeRequest({ provedAtBootNs: "9007199254740991" })),
      JSON.stringify(makeRequest({ provedAtBootNs: "1000000000000000" })),
      JSON.stringify(makeRequest({ provedAtBootNs: "9223372036854775808" })),
      JSON.stringify(makeRequest({ provedAtBootNs: "09007199254740992" })),
      JSON.stringify(makeRequest({ provedAtBootNs: "+9007199254740992" })),
    ];

    for (const rawJson of refusedStreams) {
      const input = streamFromText(rawJson, 32);
      const reply = await receiveStopReceiptChild(input, makeEnrollment(f.dir), spyOptions);
      assert.deepEqual(reply, UNAVAILABLE);
      assert.equal(Object.isFrozen(reply), true);
      assert.equal(storeCalls, 0);
      assert.equal(input.destroyed, true);
      assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
      assert.equal(
        openStrictStopReceiptStore(f.dir, CONTEXT).readFinalizationReceipt({
          generationSequence: 1,
          finalCaptureVersion: digest("a"),
        }),
        null,
      );
    }
  }

  // Accepted boundary values across generations: durable record, lost-reply retry, and fresh reopen.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    const accepted = [
      9007199254740991,
      "9007199254740992",
      "9007199254740993",
      "9223372036854775807",
    ];

    for (let i = 0; i < accepted.length; i++) {
      const seq = i + 1;
      const cap = seq.toString(16).padStart(64, "0");
      const bootNs = accepted[i];
      store.registerGeneration(seq);

      const req = makeRequest({
        generationSequence: seq,
        finalCaptureVersion: cap,
        provedAtBootNs: bootNs,
      });
      const canonical = parseStrictStopReceipt(req.receipt);
      const enrollment = makeEnrollment(f.dir, {
        expectedGenerationSequence: seq,
        expectedFinalCaptureVersion: cap,
      });

      const firstInput = streamFromText(JSON.stringify(req), 29);
      const firstReply = await receiveStopReceiptChild(firstInput, enrollment);
      assert.equal(firstInput.destroyed, true);
      assert.deepEqual(firstReply, {
        kind: "recorded",
        generationSequence: seq,
        finalCaptureVersion: cap,
        stopEvidenceVersion: canonical.stopEvidenceVersion,
      });

      const committedBytes = fs.readFileSync(f.file);
      let retryRenames = 0;
      const retryInput = streamFromText(JSON.stringify(req), 29);
      const retryReply = await receiveStopReceiptChild(retryInput, enrollment, {
        storageOperations: {
          renameSync() { retryRenames++; },
        },
      });
      assert.equal(retryInput.destroyed, true);
      assert.equal(retryRenames, 0);
      assert.deepEqual(retryReply, firstReply);
      assert.deepEqual(fs.readFileSync(f.file), committedBytes);

      const reopened = openStrictStopReceiptStore(f.dir, CONTEXT);
      const final = reopened.readFinalizationReceipt({
        generationSequence: seq,
        finalCaptureVersion: cap,
      });
      assert.deepEqual(final.receipt, canonical);
      assert.strictEqual(final.receipt.provedAtBootNs, bootNs);
      assert.deepEqual(reopened.readLatestFinalizationEvidence(cap), {
        finalCaptureVersion: cap,
        stopEvidenceVersion: canonical.stopEvidenceVersion,
      });
    }
  }
});
