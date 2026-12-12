import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MAX_STOP_RECEIPT_BYTES, stopReceiptFile } from "../lib/strict-authority-file.mjs";
import {
  MAX_RETIRED_GENERATIONS,
  MAX_SINGLE_RECEIPT_BYTES,
  MAX_SINGLE_RETIREMENT_BYTES,
  MAX_STOP_MEMBERS,
  MAX_STOP_RECEIPTS,
  STOP_QUIESCENCE_KINDS,
  STOP_RECEIPT_FORMAT,
  STOP_RETIREMENT_DOMAIN,
  STOP_RETIREMENT_KINDS,
  StrictStopReceiptError,
  createStrictStopReceiptStore,
  openStrictStopReceiptRetirement,
  openStrictStopReceiptStore,
  parseStrictGenerationRetirement,
  parseStrictStopReceipt,
} from "../lib/strict-stop-receipt-store.mjs";

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const digest = ch => ch.repeat(64);
const CONTEXT = {
  projectId: "proj-1",
  sessionId: "sess-1",
  reviewRoundId: "round-1",
};
const BOOT_ID = "12345678-1234-4234-8234-123456789abc";
const PID_NS = "pid:[4026531836]";
const KNOWN_RETIREMENT_DIGEST = "022179e34f97a424299217e18e7abed9f91ec8da2741f5191ed4f9d85b6d42e7";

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

function makeRetirementRequest(overrides = {}) {
  return {
    format: STOP_RECEIPT_FORMAT,
    projectId: CONTEXT.projectId,
    sessionId: CONTEXT.sessionId,
    reviewRoundId: CONTEXT.reviewRoundId,
    generationSequence: 2,
    bootId: BOOT_ID,
    pidNs: PID_NS,
    sinceTicks: 200,
    outer: { pid: 2001, startTime: "22345" },
    init: { pid: 2002, startTime: "22346" },
    retirementKind: "checkpoint-restart",
    ...overrides,
  };
}

function makeQuiescenceObservation(overrides = {}) {
  return {
    projectId: CONTEXT.projectId,
    sessionId: CONTEXT.sessionId,
    reviewRoundId: CONTEXT.reviewRoundId,
    generationSequence: 2,
    bootId: BOOT_ID,
    pidNs: PID_NS,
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
    ...overrides,
  };
}

function makeRetirementInput(overrides = {}) {
  return {
    ...makeRetirementRequest(),
    ...makeQuiescenceObservation(),
    ...overrides,
  };
}

function fixture(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "stop-receipt-retirement-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "stop-evidence");
  return { base, dir, file: path.join(dir, "stop-evidence.json"), lock: path.join(dir, ".stop-lock") };
}

test("non-Linux host refuses openStrictStopReceiptRetirement before inspecting directory or options", { skip: process.platform === "linux" }, () => {
  let touched = false;
  const dir = { toString() { touched = true; throw Error("should not inspect directory"); } };
  assert.throws(() => openStrictStopReceiptRetirement(dir, {}, {}), /Linux/);
  assert.equal(touched, false);
});

plainTest("1. parseStrictGenerationRetirement validates schema, known-answer vector, sorting, limits, and rejections", { skip: process.platform !== "linux" }, () => {
  assert.equal(STOP_RETIREMENT_DOMAIN, "skel/strict-generation-retirement/v1\0");
  assert.equal(MAX_RETIRED_GENERATIONS, 1024);
  assert.equal(MAX_SINGLE_RETIREMENT_BYTES, MAX_SINGLE_RECEIPT_BYTES);
  assert.deepEqual(STOP_RETIREMENT_KINDS, ["checkpoint-restart", "aborted", "recovery-retired"]);
  assert.deepEqual(STOP_QUIESCENCE_KINDS, ["non-finalizing-graceful", "non-finalizing-forced"]);
  assert.equal(Object.isFrozen(STOP_RETIREMENT_KINDS), true);
  assert.equal(Object.isFrozen(STOP_QUIESCENCE_KINDS), true);

  const input = makeRetirementInput();
  const parsed = parseStrictGenerationRetirement(input);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.outer), true);
  assert.equal(Object.isFrozen(parsed.init), true);
  assert.equal(Object.isFrozen(parsed.members), true);
  assert.equal(Object.isFrozen(parsed.members[0]), true);
  assert.equal(Object.isFrozen(parsed.wrapperExit), true);
  assert.equal(Object.isFrozen(parsed.provedMembersExited), true);
  assert.equal(parsed.retirementVersion, KNOWN_RETIREMENT_DIGEST);

  // Domain separation and field mutation alter digest.
  const { retirementVersion: _drop, ...canonicalBody } = parsed;
  const unprefixed = createHash("sha256").update(JSON.stringify(canonicalBody), "utf8").digest("hex");
  assert.notEqual(unprefixed, KNOWN_RETIREMENT_DIGEST);
  const altered = parseStrictGenerationRetirement(makeRetirementInput({ retirementKind: "aborted" }));
  assert.notEqual(altered.retirementVersion, KNOWN_RETIREMENT_DIGEST);

  // Canonical member/exited sorting yields identical digest.
  const unsorted = parseStrictGenerationRetirement(makeRetirementInput({
    members: [
      { role: "worker", pid: 2003, startTime: "22347" },
      { role: "init", pid: 2002, startTime: "22346" },
    ],
    provedMembersExited: ["worker", "init"],
  }));
  assert.deepEqual(unsorted, parsed);
  assert.equal(unsorted.retirementVersion, KNOWN_RETIREMENT_DIGEST);
  assert.deepEqual(unsorted.members.map(m => m.role), ["init", "worker"]);
  assert.deepEqual(unsorted.provedMembersExited, ["init", "worker"]);

  // All valid retirementKind & quiescenceKind combinations + signal exit work.
  for (const retirementKind of STOP_RETIREMENT_KINDS) {
    for (const quiescenceKind of STOP_QUIESCENCE_KINDS) {
      const variant = parseStrictGenerationRetirement(makeRetirementInput({
        retirementKind,
        quiescenceKind,
        wrapperExit: { reaped: true, code: null, signal: 9 },
      }));
      assert.equal(variant.retirementKind, retirementKind);
      assert.equal(variant.quiescenceKind, quiescenceKind);
      assert.equal(variant.wrapperExit.signal, 9);
    }
  }

  // Round-trip requireDigest: true & tampered digest rejection.
  const reversedEntries = Object.fromEntries(Object.entries(parsed).reverse());
  assert.deepEqual(parseStrictGenerationRetirement(reversedEntries, { requireDigest: true }), parsed);
  assert.throws(
    () => parseStrictGenerationRetirement(makeRetirementInput(), { requireDigest: true }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_DIGEST",
  );
  const badDigest = `${parsed.retirementVersion[0] === "a" ? "b" : "a"}${parsed.retirementVersion.slice(1)}`;
  assert.throws(
    () => parseStrictGenerationRetirement({ ...parsed, retirementVersion: badDigest }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_DIGEST",
  );

  // Reject Proxy, getter (uninvoked), non-plain proto, supervisorVerified, finalCaptureVersion, bare kinds, finalization-*.
  let getterCalled = false;
  const withGetter = makeRetirementInput();
  Object.defineProperty(withGetter, "bootId", { enumerable: true, get() { getterCalled = true; return BOOT_ID; } });
  assert.throws(() => parseStrictGenerationRetirement(withGetter), { code: "STOP_RECEIPT_INPUT" });
  assert.equal(getterCalled, false);
  assert.throws(() => parseStrictGenerationRetirement(new Proxy(makeRetirementInput(), {})), { code: "STOP_RECEIPT_INPUT" });
  class CustomRetirement {}
  assert.throws(
    () => parseStrictGenerationRetirement(Object.assign(new CustomRetirement(), makeRetirementInput())),
    { code: "STOP_RECEIPT_INPUT" },
  );
  assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ format: 2 })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ supervisorVerified: true })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ finalCaptureVersion: digest("a") })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ stopKind: "finalization-graceful" })), { code: "STOP_RECEIPT_INPUT" });
  assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ stopEvidenceVersion: digest("b") })), { code: "STOP_RECEIPT_INPUT" });
  for (const bareKind of ["crash", "reboot", "timeout", "revoked", "finalization-graceful"]) {
    assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ retirementKind: bareKind })), { code: "STOP_RECEIPT_INPUT" });
  }
  for (const badQKind of ["finalization-graceful", "finalization-forced", "crash", "reboot", "timeout", "revoked"]) {
    assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({ quiescenceKind: badQKind })), { code: "STOP_RECEIPT_INPUT" });
  }

  // Verify max-64-member tombstone fits within MAX_SINGLE_RETIREMENT_BYTES and 65 members is rejected.
  const maxMembers = [
    { role: "init", pid: 2002, startTime: "22346" },
    { role: "worker", pid: 2003, startTime: "22347" },
    ...Array.from({ length: MAX_STOP_MEMBERS - 2 }, (_, idx) => ({
      role: `${"r".repeat(240)}-${idx}`,
      pid: 3000 + idx,
      startTime: String(30000 + idx),
    })),
  ];
  const maxTombstone = parseStrictGenerationRetirement(makeRetirementInput({
    members: maxMembers,
    provedMembersExited: maxMembers.map(m => m.role),
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(maxTombstone), "utf8") <= MAX_SINGLE_RETIREMENT_BYTES);
  assert.throws(() => parseStrictGenerationRetirement(makeRetirementInput({
    members: [...maxMembers, { role: "extra-65", pid: 4000, startTime: "40000" }],
    provedMembersExited: [...maxMembers.map(m => m.role), "extra-65"],
  })), { code: "STOP_RECEIPT_INPUT" });
});

linux("2. host-only capability separation, options validation, and context refusal", t => {
  const f = fixture(t);
  createStrictStopReceiptStore(f.dir, CONTEXT);

  // Invalid options & context rejected with STOP_RECEIPT_INPUT / STOP_RECEIPT_CONTEXT.
  for (const badOpts of [
    undefined,
    null,
    {},
    { readQuiescence: "not-a-function" },
    { readQuiescence: () => makeQuiescenceObservation(), extra: 1 },
    new Proxy({ readQuiescence: () => makeQuiescenceObservation() }, {}),
  ]) {
    assert.throws(
      () => openStrictStopReceiptRetirement(f.dir, CONTEXT, badOpts),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
  }
  assert.throws(
    () => openStrictStopReceiptRetirement(f.dir, CONTEXT, { readQuiescence: () => {}, supervisorVerified: true }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT" && /unexpected object keys/.test(err.message),
  );
  assert.throws(
    () => openStrictStopReceiptRetirement(f.dir, { ...CONTEXT, reviewRoundId: "other" }, { readQuiescence: () => makeQuiescenceObservation() }),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONTEXT",
  );

  // Capability separation: retirement handle exposes ONLY retireGeneration.
  let called = 0;
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence() {
      called++;
      return makeQuiescenceObservation();
    },
  });
  assert.deepEqual(Object.keys(retirement), ["retireGeneration"]);
  assert.equal(Object.isFrozen(retirement), true);

  // Request with wrong context or invalid/forbidden fields rejected BEFORE acquiring lock or calling readQuiescence.
  const beforeBytes = fs.readFileSync(f.file);
  assert.throws(
    () => retirement.retireGeneration(makeRetirementRequest({ reviewRoundId: "other" })),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONTEXT",
  );
  for (const badReq of [
    null,
    true,
    new Proxy(makeRetirementRequest(), {}),
    makeRetirementRequest({ format: 2 }),
    makeRetirementRequest({ supervisorVerified: true }),
    makeRetirementRequest({ finalCaptureVersion: digest("a") }),
    makeRetirementRequest({ stopEvidenceVersion: digest("a") }),
    makeRetirementRequest({ stopKind: "finalization-graceful" }),
    makeRetirementRequest({ restartAllowed: true }),
    makeRetirementRequest({ retirementKind: "crash" }),
    makeRetirementRequest({ retirementKind: "reboot" }),
    makeRetirementRequest({ retirementKind: "timeout" }),
    makeRetirementRequest({ retirementKind: "revoked" }),
    makeRetirementRequest({ retirementKind: "finalization-graceful" }),
  ]) {
    assert.throws(
      () => retirement.retireGeneration(badReq),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
  }
  assert.equal(called, 0);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);

  // Foreign store swap after open refuses with STOP_RECEIPT_CONTEXT without calling readQuiescence.
  const foreignDir = path.join(f.base, "foreign");
  const foreignCtx = { ...CONTEXT, sessionId: "sess-foreign" };
  createStrictStopReceiptStore(foreignDir, foreignCtx);
  const foreignBytes = fs.readFileSync(path.join(foreignDir, "stop-evidence.json"));
  fs.writeFileSync(f.file, foreignBytes, { mode: 0o600 });
  assert.throws(
    () => retirement.retireGeneration(makeRetirementRequest()),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONTEXT",
  );
  assert.equal(called, 0);
  assert.deepEqual(fs.readFileSync(f.file), foreignBytes);
});

linux("3. active-gen retirement suppresses prior authority, allows gen N+1, survives fork(), requires gen N+1 receipt", async t => {
  const f = fixture(t);
  const captureA = digest("a");
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  assert.deepEqual(store.registerGeneration(1), { generationSequence: 1, active: true });
  const r1 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: captureA }));
  assert.equal(store.readLatestFinalizationEvidence(captureA).stopEvidenceVersion, r1.stopEvidenceVersion);

  assert.deepEqual(store.registerGeneration(2), { generationSequence: 2, active: true });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: captureA }), null);
  assert.equal(store.readLatestFinalizationEvidence(captureA), null);

  let seenKey = null;
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence(key) {
      seenKey = key;
      assert.equal(Object.isFrozen(key), true);
      assert.equal(Object.isFrozen(key.outer), true);
      assert.equal(Object.isFrozen(key.init), true);
      return makeQuiescenceObservation({
        members: [
          { role: "worker", pid: 2003, startTime: "22347" },
          { role: "init", pid: 2002, startTime: "22346" },
        ],
        provedMembersExited: ["worker", "init"],
      });
    },
  });

  const req2 = makeRetirementRequest({ generationSequence: 2 });
  const retired2 = retirement.retireGeneration(req2);
  assert.equal(Object.isFrozen(retired2), true);
  assert.equal(retired2.generationSequence, 2);
  assert.equal(retired2.retired, true);
  assert.equal(retired2.retirementKind, "checkpoint-restart");
  assert.match(retired2.retirementVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual(seenKey, {
    projectId: CONTEXT.projectId,
    sessionId: CONTEXT.sessionId,
    reviewRoundId: CONTEXT.reviewRoundId,
    generationSequence: 2,
    bootId: BOOT_ID,
    pidNs: PID_NS,
    sinceTicks: 200,
    outer: { pid: 2001, startTime: "22345" },
    init: { pid: 2002, startTime: "22346" },
  });

  // Gen 1 and gen 2 both return null even when sharing captureA, and gen 2 cannot be re-registered.
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: captureA }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: captureA }), null);
  assert.equal(store.readLatestFinalizationEvidence(captureA), null);
  assert.throws(() => store.registerGeneration(2), { code: "STOP_RECEIPT_GENERATION" });

  // Register gen 3 cleanly.
  assert.deepEqual(store.registerGeneration(3), { generationSequence: 3, active: true });
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: captureA }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: captureA }), null);
  assert.equal(store.readLatestFinalizationEvidence(captureA), null);

  // fork() fresh process reopen verifies retirement persists and blocks evidence until gen 3 records receipt.
  const helper = path.join(f.base, "reopen-retirement-child.mjs");
  fs.writeFileSync(helper, `
    import { openStrictStopReceiptStore } from ${JSON.stringify(new URL("../lib/strict-stop-receipt-store.mjs", import.meta.url).href)};
    process.on("message", msg => {
      const store = openStrictStopReceiptStore(msg.dir, msg.context);
      process.send({
        r1: store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: msg.capture }),
        r2: store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: msg.capture }),
        r3: store.readFinalizationReceipt({ generationSequence: 3, finalCaptureVersion: msg.capture }),
        latest: store.readLatestFinalizationEvidence(msg.capture),
      });
      setImmediate(() => process.disconnect());
    });
  `);
  const child = fork(helper, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.connected) child.kill(); });
  const childRes = await new Promise((resolve, reject) => {
    let msg;
    child.on("message", v => { msg = v; });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve(msg) : reject(Error(`child exited ${code}`)));
    child.send({ dir: f.dir, context: CONTEXT, capture: captureA });
  });
  assert.deepEqual(childRes, { r1: null, r2: null, r3: null, latest: null });

  // Gen 3 must record its own stop receipt before finalization evidence returns again.
  const r3 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 3, finalCaptureVersion: captureA }));
  assert.equal(store.readFinalizationReceipt({ generationSequence: 1, finalCaptureVersion: captureA }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 2, finalCaptureVersion: captureA }), null);
  assert.equal(store.readFinalizationReceipt({ generationSequence: 3, finalCaptureVersion: captureA }).stopEvidenceVersion, r3.stopEvidenceVersion);
  assert.deepEqual(store.readLatestFinalizationEvidence(captureA), {
    finalCaptureVersion: captureA,
    stopEvidenceVersion: r3.stopEvidenceVersion,
  });
});

linux("4. exact retry is read-only and leaves N+1 untouched; post-rename parent-fsync crash recovery retries cleanly", t => {
  // 4a. Exact retry after gen N+1 is registered.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
    store.registerGeneration(2);

    const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
      readQuiescence: () => makeQuiescenceObservation(),
    });
    const req2 = makeRetirementRequest({ generationSequence: 2 });
    const retired2 = retirement.retireGeneration(req2);

    store.registerGeneration(3);
    const beforeBytes = fs.readFileSync(f.file);

    const retryHandle = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
      readQuiescence() { assert.fail("exact retry must not call readQuiescence"); },
      storageOperations: {
        renameSync() { assert.fail("exact retry must not rewrite stop-evidence.json"); },
      },
    });
    assert.deepEqual(retryHandle.retireGeneration(req2), retired2);
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    assert.equal(JSON.parse(beforeBytes.toString("utf8")).activeGeneration, 3);
    const r3 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 3, finalCaptureVersion: digest("c") }));
    assert.equal(store.readLatestFinalizationEvidence(digest("c")).stopEvidenceVersion, r3.stopEvidenceVersion);
  }

  // 4b. Post-rename parent-dir fsyncSync crash recovery retry.
  {
    const f = fixture(t);
    const store = createStrictStopReceiptStore(f.dir, CONTEXT);
    store.registerGeneration(1);
    store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
    store.registerGeneration(2);

    const parentStat = fs.statSync(f.base);
    let renamed = false;
    let tripped = false;
    const broken = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
      readQuiescence: () => makeQuiescenceObservation(),
      storageOperations: {
        renameSync(from, to) { fs.renameSync(from, to); renamed = true; },
        fsyncSync(fd) {
          const st = fs.fstatSync(fd);
          if (renamed && !tripped && st.dev === parentStat.dev && st.ino === parentStat.ino) {
            tripped = true;
            throw Error("post-rename retire parent sync");
          }
          fs.fsyncSync(fd);
        },
      },
    });
    const req2 = makeRetirementRequest({ generationSequence: 2 });
    assert.throws(() => broken.retireGeneration(req2), /post-rename retire parent sync/);
    assert.equal(tripped, true);

    const reopened = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
      readQuiescence() { assert.fail("post-rename retry must not call readQuiescence"); },
      storageOperations: {
        renameSync() { assert.fail("post-rename retry must sync, not rewrite"); },
      },
    });
    const retried = reopened.retireGeneration(req2);
    assert.equal(retried.retired, true);
    assert.equal(retried.generationSequence, 2);
  }
});

linux("5. conflicts and stale/unregistered retirement fail without calling readQuiescence or mutating disk", t => {
  const f = fixture(t);
  let quiescenceCalls = 0;
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence() {
      quiescenceCalls++;
      return makeQuiescenceObservation();
    },
  });

  // Empty inactive store -> STOP_RECEIPT_GENERATION.
  const emptyBytes = fs.readFileSync(f.file);
  assert.throws(
    () => retirement.retireGeneration(makeRetirementRequest({ generationSequence: 1 })),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_GENERATION",
  );
  assert.equal(quiescenceCalls, 0);
  assert.deepEqual(fs.readFileSync(f.file), emptyBytes);

  // Finalize gen 1, retire gen 2.
  store.registerGeneration(1);
  store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
  store.registerGeneration(2);
  retirement.retireGeneration(makeRetirementRequest({ generationSequence: 2 }));
  assert.equal(quiescenceCalls, 1);

  const bytesAfterGen2 = fs.readFileSync(f.file);

  // Mismatched retry on retired gen 2 -> STOP_RECEIPT_CONFLICT.
  for (const conflicting of [
    makeRetirementRequest({ generationSequence: 2, retirementKind: "aborted" }),
    makeRetirementRequest({ generationSequence: 2, bootId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    makeRetirementRequest({ generationSequence: 2, pidNs: "pid:[9999]" }),
    makeRetirementRequest({ generationSequence: 2, sinceTicks: 999 }),
    makeRetirementRequest({ generationSequence: 2, outer: { pid: 9001, startTime: "22345" } }),
    makeRetirementRequest({ generationSequence: 2, outer: { pid: 2001, startTime: "99999" } }),
    makeRetirementRequest({ generationSequence: 2, init: { pid: 9002, startTime: "22346" } }),
    makeRetirementRequest({ generationSequence: 2, init: { pid: 2002, startTime: "99999" } }),
  ]) {
    assert.throws(
      () => retirement.retireGeneration(conflicting),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONFLICT",
    );
  }

  // Retiring finalized gen 1 -> STOP_RECEIPT_CONFLICT.
  assert.throws(
    () => retirement.retireGeneration(makeRetirementRequest({ generationSequence: 1, sinceTicks: 100, outer: { pid: 1001, startTime: "12345" }, init: { pid: 1002, startTime: "12346" } })),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONFLICT",
  );

  // recordStopReceipt on retired gen 2 -> STOP_RECEIPT_CONFLICT.
  assert.throws(
    () => store.recordStopReceipt(makeReceiptInput({ generationSequence: 2 })),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONFLICT",
  );

  // Retiring unregistered gen 3 on inactive store -> STOP_RECEIPT_GENERATION.
  assert.throws(
    () => retirement.retireGeneration(makeRetirementRequest({ generationSequence: 3 })),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_GENERATION",
  );

  assert.equal(quiescenceCalls, 1);
  assert.deepEqual(fs.readFileSync(f.file), bytesAfterGen2);
});

linux("6. missing proof, unverified recovery, async/bad observations, and locked lifecycle calls fail closed", t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
  store.registerGeneration(2);
  const beforeBytes = fs.readFileSync(f.file);

  let nextResult;
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence: () => nextResult(),
  });
  const req2 = makeRetirementRequest({ generationSequence: 2 });

  const badObsList = [
    null,
    undefined,
    Promise.resolve(makeQuiescenceObservation()),
    { ...makeQuiescenceObservation(), then() {} },
    new Proxy(makeQuiescenceObservation(), {}),
    Object.assign(new (class Obs {})(), makeQuiescenceObservation()),
    (() => {
      const o = makeQuiescenceObservation();
      Object.defineProperty(o, "bootId", { enumerable: true, get() { return BOOT_ID; } });
      return o;
    })(),
    makeQuiescenceObservation({ supervisorVerified: true }),
    makeQuiescenceObservation({ projectId: "proj-other" }),
    makeQuiescenceObservation({ sessionId: "sess-other" }),
    makeQuiescenceObservation({ reviewRoundId: "round-other" }),
    makeQuiescenceObservation({ generationSequence: 1 }),
    makeQuiescenceObservation({ bootId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    makeQuiescenceObservation({ pidNs: "pid:[9999]" }),
    makeQuiescenceObservation({ sinceTicks: 999 }),
    makeQuiescenceObservation({ outer: { pid: 9001, startTime: "22345" } }),
    makeQuiescenceObservation({ outer: { pid: 2001, startTime: "99999" } }),
    makeQuiescenceObservation({ init: { pid: 9002, startTime: "22346" } }),
    makeQuiescenceObservation({
      init: { pid: 2002, startTime: "99999" },
      members: [
        { role: "init", pid: 2002, startTime: "99999" },
        { role: "worker", pid: 2003, startTime: "22347" },
      ],
    }),
    makeQuiescenceObservation({ provedMembersExited: ["init"] }),
    makeQuiescenceObservation({ wrapperExit: { reaped: false, code: 0, signal: null } }),
    makeQuiescenceObservation({ namespaceScanEmpty: false }),
    makeQuiescenceObservation({ quiescenceKind: "finalization-graceful" }),
    makeQuiescenceObservation({ sinceTicks: -1 }),
    makeQuiescenceObservation({ provedAtBootNs: -1 }),
    makeQuiescenceObservation({ wrapperExit: { reaped: true, code: 256, signal: null } }),
    makeQuiescenceObservation({
      members: [
        { role: "init", pid: 2002, startTime: "22346" },
        { role: "helper", pid: 2003, startTime: "22347" },
      ],
      provedMembersExited: ["init", "helper"],
    }),
  ];

  for (const badObs of badObsList) {
    nextResult = () => badObs;
    assert.throws(
      () => retirement.retireGeneration(req2),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_QUIESCENCE",
    );
    assert.equal(fs.existsSync(f.lock), false);
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
  }

  // Thrown error inside readQuiescence fails with STOP_RECEIPT_QUIESCENCE without invoking message getters under lock.
  nextResult = () => { throw Error("proc scan failed"); };
  assert.throws(
    () => retirement.retireGeneration(req2),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_QUIESCENCE",
  );
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);

  let getterRan = false;
  nextResult = () => {
    throw {
      get message() {
        getterRan = true;
        return "boom";
      },
    };
  };
  assert.throws(
    () => retirement.retireGeneration(req2),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_QUIESCENCE",
  );
  assert.equal(getterRan, false);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);

  // Calling store.registerGeneration, store.recordStopReceipt, or re-entrant retireGeneration inside readQuiescence fails cleanly.
  let innerErrors = [];
  nextResult = () => {
    try {
      store.registerGeneration(3);
    } catch (e) {
      innerErrors.push(["register", e.code]);
    }
    try {
      store.recordStopReceipt(makeReceiptInput({ generationSequence: 2 }));
    } catch (e) {
      innerErrors.push(["record", e.code]);
    }
    try {
      retirement.retireGeneration(req2);
    } catch (e) {
      innerErrors.push(["reentrant", e.code]);
    }
    return null;
  };
  assert.throws(
    () => retirement.retireGeneration(req2),
    err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_QUIESCENCE",
  );
  assert.deepEqual(innerErrors, [
    ["register", "EEXIST"],
    ["record", "EEXIST"],
    ["reentrant", "STOP_RECEIPT_QUIESCENCE"],
  ]);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(fs.readFileSync(f.file), beforeBytes);

  // Subsequent valid call still succeeds cleanly.
  nextResult = () => makeQuiescenceObservation();
  const ok = retirement.retireGeneration(req2);
  assert.equal(ok.retired, true);
  assert.equal(fs.existsSync(f.lock), false);
});

linux("7. v1 reopen compatibility without retiredGenerations advances cleanly", t => {
  const f = fixture(t);
  createStrictStopReceiptStore(f.dir, CONTEXT);
  const r1 = parseStrictStopReceipt(makeReceiptInput({ generationSequence: 1, finalCaptureVersion: digest("a") }));
  // Seed v1 record omitting retiredGenerations.
  fs.writeFileSync(f.file, JSON.stringify({
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: 1,
    activeGeneration: null,
    receipts: [r1],
  }) + "\n", { mode: 0o600 });

  const store = openStrictStopReceiptStore(f.dir, CONTEXT);
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence: () => makeQuiescenceObservation({ quiescenceKind: "non-finalizing-forced" }),
  });

  assert.equal(store.readLatestFinalizationEvidence(digest("a")).stopEvidenceVersion, r1.stopEvidenceVersion);
  assert.deepEqual(store.registerGeneration(2), { generationSequence: 2, active: true });
  const ret2 = retirement.retireGeneration(makeRetirementRequest({ generationSequence: 2, retirementKind: "recovery-retired" }));
  assert.equal(ret2.retirementKind, "recovery-retired");
  assert.deepEqual(store.registerGeneration(3), { generationSequence: 3, active: true });
  const r3 = store.recordStopReceipt(makeReceiptInput({ generationSequence: 3, finalCaptureVersion: digest("c") }));
  assert.equal(store.readLatestFinalizationEvidence(digest("c")).stopEvidenceVersion, r3.stopEvidenceVersion);
  const stored = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.equal(stored.format, 1);
  assert.equal(Object.hasOwn(stored, "enrollmentNonce"), false);
});

linux("new stop stores have distinct enrollment nonces preserved by receipt and retirement writes", t => {
  const f = fixture(t);
  const other = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  createStrictStopReceiptStore(other.dir, CONTEXT);
  const read = () => JSON.parse(fs.readFileSync(f.file, "utf8"));
  const { enrollmentNonce } = read();
  assert.equal(read().format, 2);
  assert.match(enrollmentNonce, /^[a-f0-9]{64}$/);
  const otherNonce = JSON.parse(fs.readFileSync(other.file, "utf8")).enrollmentNonce;
  assert.match(otherNonce, /^[a-f0-9]{64}$/);
  assert.notEqual(otherNonce, enrollmentNonce);
  assert.throws(() => createStrictStopReceiptStore(f.dir, CONTEXT), { code: "EEXIST" });

  store.registerGeneration(1);
  assert.equal(read().enrollmentNonce, enrollmentNonce);
  const receipt = store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
  assert.equal(receipt.format, 1);
  assert.equal(read().enrollmentNonce, enrollmentNonce);

  const reopened = openStrictStopReceiptStore(f.dir, CONTEXT);
  assert.equal(reopened.readLatestFinalizationEvidence(receipt.finalCaptureVersion).stopEvidenceVersion,
    receipt.stopEvidenceVersion);
  reopened.registerGeneration(2);
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence: () => makeQuiescenceObservation({ generationSequence: 2 }),
  });
  retirement.retireGeneration(makeRetirementRequest({ generationSequence: 2 }));
  const stored = read();
  assert.equal(stored.format, 2);
  assert.equal(stored.enrollmentNonce, enrollmentNonce);
  assert.equal(stored.retiredGenerations[0].format, 1);
});

linux("stop store rejects inconsistent nonce and format fields", t => {
  const f = fixture(t);
  createStrictStopReceiptStore(f.dir, CONTEXT);
  const valid = JSON.parse(fs.readFileSync(f.file, "utf8"));
  const { enrollmentNonce, ...withoutNonce } = valid;
  for (const invalid of [withoutNonce, { ...valid, format: 1 }, { ...valid, format: 3 },
    { ...withoutNonce, format: 3 },
    { ...valid, enrollmentNonce: null }, { ...valid, enrollmentNonce: "a".repeat(63) },
    { ...valid, enrollmentNonce: "A".repeat(64) }, { ...valid, enrollmentNonce: `${enrollmentNonce}\n` }]) {
    const bytes = JSON.stringify(invalid) + "\n";
    fs.writeFileSync(f.file, bytes);
    assert.throws(() => openStrictStopReceiptStore(f.dir, CONTEXT), { code: "STOP_RECEIPT_INPUT" });
    assert.equal(fs.readFileSync(f.file, "utf8"), bytes);
  }
});

linux("8. tampered store parseStoreRecord rejections for retiredGenerations", t => {
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  store.registerGeneration(1);
  store.recordStopReceipt(makeReceiptInput({ generationSequence: 1 }));
  store.registerGeneration(2);
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence: () => makeQuiescenceObservation(),
  });
  retirement.retireGeneration(makeRetirementRequest({ generationSequence: 2 }));
  const validBytes = fs.readFileSync(f.file);
  const baseObj = JSON.parse(validBytes.toString("utf8"));

  // Missing or tampered retirementVersion -> STOP_RECEIPT_DIGEST.
  const missingDigest = structuredClone(baseObj);
  delete missingDigest.retiredGenerations[0].retirementVersion;
  const badDigest = structuredClone(baseObj);
  badDigest.retiredGenerations[0].retirementVersion = digest("f");

  // Wrong context on tombstone (resealed for wrong round) -> STOP_RECEIPT_CONTEXT.
  const wrongContext = structuredClone(baseObj);
  wrongContext.retiredGenerations[0] = parseStrictGenerationRetirement(makeRetirementInput({
    ...CONTEXT,
    reviewRoundId: "round-other",
    generationSequence: 2,
  }));

  // Overlapping receipt + tombstone on gen 1 -> STOP_RECEIPT_GENERATION.
  const overlap = structuredClone(baseObj);
  overlap.retiredGenerations.unshift(parseStrictGenerationRetirement(makeRetirementInput({ generationSequence: 1 })));

  // Active generation matching tombstone -> STOP_RECEIPT_GENERATION.
  const activeTombstone = structuredClone(baseObj);
  activeTombstone.activeGeneration = 2;

  // Unsorted / duplicate tombstones -> STOP_RECEIPT_GENERATION.
  const t3 = parseStrictGenerationRetirement(makeRetirementInput({ generationSequence: 3 }));
  const unsorted = structuredClone(baseObj);
  unsorted.highestGeneration = 3;
  unsorted.retiredGenerations = [t3, baseObj.retiredGenerations[0]];
  const duplicate = structuredClone(baseObj);
  duplicate.highestGeneration = 3;
  duplicate.retiredGenerations = [baseObj.retiredGenerations[0], baseObj.retiredGenerations[0]];

  // Non-contiguous gap -> STOP_RECEIPT_GENERATION.
  const gap = structuredClone(baseObj);
  gap.highestGeneration = 3;
  gap.retiredGenerations = [t3];

  // Tombstone beyond highestGeneration -> STOP_RECEIPT_GENERATION.
  const beyondHighest = structuredClone(baseObj);
  beyondHighest.highestGeneration = 1;

  // Malformed retiredGenerations -> STOP_RECEIPT_INPUT.
  const nullRetired = structuredClone(baseObj);
  nullRetired.retiredGenerations = null;
  const extraField = structuredClone(baseObj);
  extraField.retiredGenerations[0].supervisorVerified = true;

  // Count-matched tamper fixtures (M17, M18, M19, T25, T26) -> STOP_RECEIPT_GENERATION.
  const receipt1 = baseObj.receipts[0];
  const receipt2 = parseStrictStopReceipt(makeReceiptInput({ generationSequence: 2, finalCaptureVersion: digest("b") }));
  const receipt3 = parseStrictStopReceipt(makeReceiptInput({ generationSequence: 3, finalCaptureVersion: digest("c") }));
  const tombstone1 = parseStrictGenerationRetirement(makeRetirementInput({ generationSequence: 1 }));
  const tombstone2 = baseObj.retiredGenerations[0];
  const tombstone3 = t3;
  const m17 = {
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: 2,
    activeGeneration: null,
    receipts: [receipt1, receipt3],
    retiredGenerations: [],
  };
  const m18 = {
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: 2,
    activeGeneration: 2,
    receipts: [receipt2],
    retiredGenerations: [],
  };
  const m19 = {
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: 3,
    activeGeneration: 2,
    receipts: [receipt1, receipt3],
    retiredGenerations: [],
  };
  const t25 = {
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: 2,
    activeGeneration: null,
    receipts: [],
    retiredGenerations: [tombstone1, tombstone3],
  };
  const t26 = {
    format: STOP_RECEIPT_FORMAT,
    context: CONTEXT,
    highestGeneration: 2,
    activeGeneration: 2,
    receipts: [],
    retiredGenerations: [tombstone2],
  };

  for (const [tampered, expectedCode] of [
    [missingDigest, "STOP_RECEIPT_DIGEST"],
    [badDigest, "STOP_RECEIPT_DIGEST"],
    [wrongContext, "STOP_RECEIPT_CONTEXT"],
    [overlap, "STOP_RECEIPT_GENERATION"],
    [activeTombstone, "STOP_RECEIPT_GENERATION"],
    [unsorted, "STOP_RECEIPT_GENERATION"],
    [duplicate, "STOP_RECEIPT_GENERATION"],
    [gap, "STOP_RECEIPT_GENERATION"],
    [beyondHighest, "STOP_RECEIPT_GENERATION"],
    [m17, "STOP_RECEIPT_GENERATION"],
    [m18, "STOP_RECEIPT_GENERATION"],
    [m19, "STOP_RECEIPT_GENERATION"],
    [t25, "STOP_RECEIPT_GENERATION"],
    [t26, "STOP_RECEIPT_GENERATION"],
    [nullRetired, "STOP_RECEIPT_INPUT"],
    [extraField, "STOP_RECEIPT_INPUT"],
  ]) {
    fs.writeFileSync(f.file, JSON.stringify(tampered) + "\n", { mode: 0o600 });
    assert.throws(
      () => openStrictStopReceiptStore(f.dir, CONTEXT),
      err => err instanceof StrictStopReceiptError && err.code === expectedCode,
    );
    assert.throws(
      () => openStrictStopReceiptRetirement(f.dir, CONTEXT, { readQuiescence: () => makeQuiescenceObservation() }),
      err => err instanceof StrictStopReceiptError && err.code === expectedCode,
    );
  }

  fs.writeFileSync(f.file, validBytes, { mode: 0o600 });
  const recovered = openStrictStopReceiptStore(f.dir, CONTEXT);
  assert.equal(recovered.readLatestFinalizationEvidence(digest("a")), null);
});

linux("9. bounded history: MAX_RETIRED_GENERATIONS cap and mixed receipt+tombstone byte-budget reservation", t => {
  // 9a. MAX_RETIRED_GENERATIONS (1024) cap refuses registerGeneration(1025) without wedging.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const retiredGenerations = [];
    for (let i = 1; i <= MAX_RETIRED_GENERATIONS; i++) {
      retiredGenerations.push(parseStrictGenerationRetirement(makeRetirementInput({ generationSequence: i })));
    }
    fs.writeFileSync(f.file, JSON.stringify({
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: MAX_RETIRED_GENERATIONS,
      activeGeneration: null,
      receipts: [],
      retiredGenerations,
    }) + "\n", { mode: 0o600 });

    const beforeBytes = fs.readFileSync(f.file);
    const store = openStrictStopReceiptStore(f.dir, CONTEXT);
    assert.throws(
      () => store.registerGeneration(MAX_RETIRED_GENERATIONS + 1),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
    );
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    assert.equal(store.readLatestFinalizationEvidence(digest("a")), null);
  }

  // 9b. Mixed receipt + tombstone byte-budget reservation at registerGeneration.
  {
    const f = fixture(t);
    createStrictStopReceiptStore(f.dir, CONTEXT);
    const largeMembers = [
      { role: "init", pid: 2002, startTime: "22346" },
      { role: "worker", pid: 2003, startTime: "22347" },
      ...Array.from({ length: MAX_STOP_MEMBERS - 2 }, (_, idx) => ({
        role: `${"r".repeat(240)}-${idx}`,
        pid: 3000 + idx,
        startTime: String(30000 + idx),
      })),
    ];
    const largeRoles = largeMembers.map(m => m.role);
    const receipts = [];
    const retiredGenerations = [];
    const worstCaseEntry = 1 + Math.max(MAX_SINGLE_RECEIPT_BYTES, MAX_SINGLE_RETIREMENT_BYTES);

    let seq = 0;
    while (seq < MAX_STOP_RECEIPTS + MAX_RETIRED_GENERATIONS) {
      seq++;
      if (seq % 2 === 1) {
        receipts.push(parseStrictStopReceipt(makeReceiptInput({
          generationSequence: seq,
          finalCaptureVersion: seq.toString(16).padStart(64, "0"),
          init: { pid: 2002, startTime: "22346" },
          members: largeMembers,
          provedMembersExited: largeRoles,
        })));
      } else {
        retiredGenerations.push(parseStrictGenerationRetirement(makeRetirementInput({
          generationSequence: seq,
          members: largeMembers,
          provedMembersExited: largeRoles,
        })));
      }
      const nextTemplate = {
        format: STOP_RECEIPT_FORMAT,
        context: CONTEXT,
        highestGeneration: seq + 1,
        activeGeneration: null,
        receipts,
        retiredGenerations,
      };
      if (Buffer.byteLength(JSON.stringify(nextTemplate) + "\n", "utf8") + worstCaseEntry > MAX_STOP_RECEIPT_BYTES) {
        break;
      }
    }
    assert.ok(receipts.length > 0 && retiredGenerations.length > 0);

    fs.writeFileSync(f.file, JSON.stringify({
      format: STOP_RECEIPT_FORMAT,
      context: CONTEXT,
      highestGeneration: seq,
      activeGeneration: null,
      receipts,
      retiredGenerations,
    }) + "\n", { mode: 0o600 });
    const beforeBytes = fs.readFileSync(f.file);
    const store = openStrictStopReceiptStore(f.dir, CONTEXT);
    assert.throws(
      () => store.registerGeneration(seq + 1),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_LIMIT",
    );
    assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    const lastCapture = seq.toString(16).padStart(64, "0");
    if (seq % 2 === 1) {
      assert.equal(store.readLatestFinalizationEvidence(lastCapture).stopEvidenceVersion, receipts.at(-1).stopEvidenceVersion);
    } else {
      assert.equal(store.readLatestFinalizationEvidence(lastCapture), null);
    }
  }
});

linux("10. long-uptime provedAtBootNs boundaries, quiescence refusals, durable retirements, and disk tamper refusals", t => {
  const accepted = [
    9007199254740991,
    "9007199254740992",
    "9007199254740993",
    "9223372036854775807",
  ];
  const refused = [
    9007199254740992,
    9007199254740992n,
    "1000000000000000",
    "9007199254740991",
    "9223372036854775808",
    "09007199254740992",
  ];

  // parseStrictGenerationRetirement accepted boundaries and refused values.
  const digests = new Set();
  for (const bootNs of accepted) {
    const parsed = parseStrictGenerationRetirement(makeRetirementInput({ provedAtBootNs: bootNs }));
    assert.strictEqual(parsed.provedAtBootNs, bootNs);
    assert.deepEqual(parseStrictGenerationRetirement(parsed, { requireDigest: true }), parsed);
    digests.add(parsed.retirementVersion);
  }
  assert.equal(digests.size, accepted.length);

  for (const badBootNs of refused) {
    assert.throws(
      () => parseStrictGenerationRetirement(makeRetirementInput({ provedAtBootNs: badBootNs })),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
  }

  // Full openStrictStopReceiptRetirement lifecycle across generations for all accepted values.
  const f = fixture(t);
  const store = createStrictStopReceiptStore(f.dir, CONTEXT);
  let nextBootNs;
  const retirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
    readQuiescence(key) {
      return makeQuiescenceObservation({
        generationSequence: key.generationSequence,
        provedAtBootNs: nextBootNs,
      });
    },
  });

  const expectedTombstoneDigests = [];
  for (let i = 0; i < accepted.length; i++) {
    const seq = i + 1;
    const bootNs = accepted[i];
    store.registerGeneration(seq);
    const req = makeRetirementRequest({ generationSequence: seq });

    // Refused values in readQuiescence fail with STOP_RECEIPT_QUIESCENCE without retiring or mutating disk.
    const beforeBytes = fs.readFileSync(f.file);
    for (const badBootNs of refused) {
      nextBootNs = badBootNs;
      assert.throws(
        () => retirement.retireGeneration(req),
        err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_QUIESCENCE",
      );
      assert.deepEqual(fs.readFileSync(f.file), beforeBytes);
    }

    // Valid retirement succeeds and matches parseStrictGenerationRetirement digest.
    nextBootNs = bootNs;
    const retired = retirement.retireGeneration(req);
    const expectedParsed = parseStrictGenerationRetirement(makeRetirementInput({
      generationSequence: seq,
      provedAtBootNs: bootNs,
    }));
    assert.equal(retired.retired, true);
    assert.equal(retired.generationSequence, seq);
    assert.equal(retired.retirementVersion, expectedParsed.retirementVersion);
    expectedTombstoneDigests.push(retired.retirementVersion);

    // Durable reopen + exact retry + conflict refusal.
    const reopenedStore = openStrictStopReceiptStore(f.dir, CONTEXT);
    assert.equal(reopenedStore.readLatestFinalizationEvidence(digest("a")), null);
    const reopenedRetirement = openStrictStopReceiptRetirement(f.dir, CONTEXT, {
      readQuiescence() { assert.fail("exact retry must not call readQuiescence"); },
      storageOperations: {
        renameSync() { assert.fail("exact retry must not rewrite stop-evidence.json"); },
      },
    });
    assert.deepEqual(reopenedRetirement.retireGeneration(req), retired);
    assert.throws(
      () => reopenedRetirement.retireGeneration(makeRetirementRequest({ generationSequence: seq, retirementKind: "aborted" })),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONFLICT",
    );
    assert.throws(
      () => reopenedStore.recordStopReceipt(makeReceiptInput({ generationSequence: seq, provedAtBootNs: bootNs })),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_CONFLICT",
    );
  }

  const stored = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.deepEqual(
    stored.retiredGenerations.map(t => t.provedAtBootNs),
    accepted,
  );
  assert.deepEqual(
    stored.retiredGenerations.map(t => t.retirementVersion),
    expectedTombstoneDigests,
  );

  // Tampered on-disk retiredGenerations tombstone (with recomputed retirementVersion) fails closed on reopen.
  for (const badDiskBootNs of [
    "9007199254740991",
    "9223372036854775808",
    "09007199254740992",
    9007199254740992,
  ]) {
    const tampered = structuredClone(stored);
    const { retirementVersion: _drop, ...body } = tampered.retiredGenerations[1];
    body.provedAtBootNs = badDiskBootNs;
    const resealedDigest = createHash("sha256")
      .update(STOP_RETIREMENT_DOMAIN + JSON.stringify(body), "utf8")
      .digest("hex");
    tampered.retiredGenerations[1] = { ...body, retirementVersion: resealedDigest };
    fs.writeFileSync(f.file, JSON.stringify(tampered) + "\n", { mode: 0o600 });

    assert.throws(
      () => openStrictStopReceiptStore(f.dir, CONTEXT),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
    assert.throws(
      () => openStrictStopReceiptRetirement(f.dir, CONTEXT, { readQuiescence: () => makeQuiescenceObservation() }),
      err => err instanceof StrictStopReceiptError && err.code === "STOP_RECEIPT_INPUT",
    );
  }
});
