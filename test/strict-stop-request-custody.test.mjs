// Crash, failure, and custody-boundary tests for the #565 saved stop-request
// store (lib/strict-protected-history.mjs, lib/strict-authority-file.mjs,
// lib/strict-stop-receipt-store.mjs). Linux ext4 only.
import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { canonicalAnchorJson } from "../lib/strict-anchor-head.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import {
  checkRetainedStopReceipt, retainProtectedStopRequest, withProtectedHistory,
} from "../lib/strict-protected-history.mjs";
import {
  createStrictStopReceiptStore, openStrictStopReceiptRetirement,
} from "../lib/strict-stop-receipt-store.mjs";

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const refused = "history-reconciliation-required";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const wire = (receipt) => Buffer.from(JSON.stringify({ format: 1, operation: "recordStopReceipt", receipt }));
const approve = (text) => /Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1];

function custodyFixture(t) {
  if (!process.geteuid() || !process.getegid()) { t.skip("non-root operator required"); return null; }
  const holder = fs.mkdtempSync(path.join(storeRoot(), "strict-custody-"));
  fs.chmodSync(holder, 0o700);
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const storeParent = path.join(holder, "store");
  const project = path.join(holder, "project");
  const scratch = path.join(holder, "scratch");
  for (const d of [storeParent, project, scratch]) fs.mkdirSync(d, { mode: 0o700 });
  const plan = { storeParent, project, scratch, agentHome: "fresh-tmpfs", writableBinds: [scratch] };
  const location = "/etc/skeleton-skills/" + process.geteuid() + "/store-mount.json";
  const state = { source: "/dev/test", observed: "/dev/test", extraMount: null, overrideFdMount: null };
  const bytes = () => Buffer.from(JSON.stringify({ mountPoint: "/", type: "ext4", source: state.source }) + "\n");
  const dev = fs.statSync(storeParent).dev;
  const probeFd = fs.openSync(storeParent, fs.constants.O_DIRECTORY);
  let id;
  try { id = /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/fdinfo/" + probeFd, "utf8"))[1]; }
  finally { fs.closeSync(probeFd); }
  const device = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").find((l) => l.startsWith(id + " ")).split(" ")[2];
  const real = { ...fs };
  const pins = new Map();
  const info = (name) => ({
    uid: 0n, gid: BigInt(process.getegid()), dev: BigInt(dev), ino: 11n, nlink: 1n,
    mode: name === location ? 0o440n : 0o755n, size: BigInt(bytes().length),
    isDirectory: () => name !== location, isFile: () => name === location,
  });
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (String(name).startsWith("/etc/")) throw Error("unexpected host open");
    const m = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(name);
    if (name !== "/" && !(m && pins.has(+m[1]))) return real.openSync(name, ...args);
    const pin = 100000 + pins.size;
    pins.set(pin, m ? path.join(pins.get(+m[1]), m[2]) : "/");
    return pin;
  });
  t.mock.method(fs, "closeSync", (fd) => { if (!pins.delete(fd)) real.closeSync(fd); });
  t.mock.method(fs, "readSync", (fd, ...args) => (pins.get(fd) === location ? bytes().copy(args[0]) : real.readSync(fd, ...args)));
  t.mock.method(fs, "fstatSync", (fd, ...args) => (pins.has(fd) ? info(pins.get(fd)) : real.fstatSync(fd, ...args)));
  t.mock.method(fs, "lstatSync", (name, ...args) => (args[0]?.bigint && [...pins.values()].includes(name) ? info(name) : real.lstatSync(name, ...args)));
  t.mock.method(fs, "readlinkSync", (name, ...args) => pins.get(Number(name.split("/").pop())) ?? real.readlinkSync(name, ...args));
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === "/proc/self/mountinfo") {
      return id + " 1 " + device + " / / rw - ext4 " + state.observed + " rw\n" + (state.extraMount ? state.extraMount + "\n" : "");
    }
    if (String(name).startsWith("/proc/self/fdinfo/")) {
      const fdNum = Number(name.split("/").pop());
      if (pins.has(fdNum)) return "mnt_id: " + id + "\n";
      if (state.overrideFdMount) {
        const override = state.overrideFdMount(real.readlinkSync("/proc/self/fd/" + fdNum));
        if (override !== null && override !== undefined) return "mnt_id: " + override + "\n";
      }
    }
    return real.readFileSync(name, ...args);
  });
  t.after(() => assert.equal(pins.size, 0));

  const source = path.join(project, "plan.js");
  const capture = (text) => {
    fs.writeFileSync(source, text);
    const fd = fs.openSync(project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); }
    finally { fs.closeSync(fd); }
  };
  const initial = capture("// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const final = capture("// SKEL[1] body\ncompleted\n// /SKEL[1]\n");
  const baseCtx = { projectId: "proj", sessionId: "session", reviewRoundId: "round" };
  const authState = { ...baseCtx, protocolVersion: 2, phase: "skeleton", revision: 0, approvedVersion: null,
    approvedCaptureVersion: null, reviewVersion: initial.shapeVersion, captureVersion: initial.captureVersion };
  const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
    commandCap: 20, authorityCap: 10 };
  const key = Buffer.alloc(32, 7);
  let authority, captures;
  assert.equal(withProtectedHistory(plan, {
    operation: "enroll", prompt: approve,
    use: (layout) => {
      captures = createCaptureStore(layout.captures);
      captures.put(initial);
      authority = createHumanAuthorityStore(layout.authority, { state: authState, policy }, {
        captureStore: captures, observeUnderLock: () => initial, keyBytes: () => key,
      });
      return true;
    },
  }), "history-checked");
  assert.equal(authority.verifyAndCommit({ action: "approve", code: deriveHumanCode(authState, "approve", key), requestId: "approve" }).kind, "committed");
  captures.put(final);
  assert.equal(authority.endSession({ requestId: "end" }).kind, "admissions-revoked");

  const stopParent = path.join(storeParent, "stop-v1");
  const reqDir = path.join(storeParent, "stop-requests-v1");
  const authorityRecord = path.join(storeParent, "history-v1", "authority-v1", "human-authority.json");
  const approvalLock = path.join(storeParent, "history-v1", "mount-policy-v1", ".mount-approval-lock");
  fs.mkdirSync(stopParent, { mode: 0o700 });
  fs.mkdirSync(reqDir, { mode: 0o700 });

  function buildGeneration(ctx, instanceId, generationSequence = 1) {
    const sent = {
      ...ctx, format: 1, generationSequence, finalCaptureVersion: final.captureVersion,
      bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[123]", sinceTicks: 100 + generationSequence,
      outer: { pid: 40, startTime: "101" }, init: { pid: 41, startTime: "102" },
      members: [{ role: "init", pid: 41, startTime: "102" }, { role: "worker", pid: 42, startTime: "103" }],
      wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"],
      namespaceScanEmpty: true, provedAtBootNs: 987654320 + generationSequence, stopKind: "finalization-graceful",
    };
    const request = wire(sent);
    const pins = { ...ctx, generationSequence, instanceId, requestSha256: sha256(request) };
    const slot = sha256(canonicalAnchorJson({ ...ctx, generationSequence }));
    return { sent, request, pins, slot, reqFile: path.join(reqDir, slot + ".request"), pendingFile: path.join(reqDir, slot + ".pending") };
  }

  function provisionRound(reviewRoundId, { register = true } = {}) {
    const ctx = { projectId: "proj", sessionId: "session", reviewRoundId };
    const stopDir = path.join(stopParent, sha256(canonicalAnchorJson(ctx)));
    const store = createStrictStopReceiptStore(stopDir, ctx);
    const { instanceId } = store.readInstanceIdentity();
    if (register) store.registerGeneration(1);
    const gen = buildGeneration(ctx, instanceId, 1);
    const retire = (g = gen) => openStrictStopReceiptRetirement(stopDir, ctx, {
      readQuiescence: (qKey) => ({ ...qKey, members: g.sent.members, wrapperExit: g.sent.wrapperExit,
        provedMembersExited: g.sent.provedMembersExited, namespaceScanEmpty: true,
        provedAtBootNs: g.sent.provedAtBootNs, quiescenceKind: "non-finalizing-graceful" }),
    }).retireGeneration({
      format: 1, projectId: ctx.projectId, sessionId: ctx.sessionId, reviewRoundId: ctx.reviewRoundId,
      generationSequence: g.sent.generationSequence, bootId: g.sent.bootId, pidNs: g.sent.pidNs,
      sinceTicks: g.sent.sinceTicks, outer: g.sent.outer, init: g.sent.init, retirementKind: "aborted",
    });
    return { ctx, stopDir, store, instanceId, stopLock: path.join(stopDir, ".stop-lock"), buildGeneration, retire, ...gen };
  }

  const assertLocksReleased = (stopLock) => {
    assert.equal(fs.existsSync(approvalLock), false, "mount approval lock leaked");
    assert.equal(fs.existsSync(stopLock), false, "stop lock leaked");
  };
  const retain = (p, b) => retainProtectedStopRequest(plan, p, b);
  const check = (p) => checkRetainedStopReceipt(plan, p);
  const swapDir = (target, moved, moveChildren) => {
    fs.renameSync(target, moved);
    fs.mkdirSync(target, { mode: 0o700 });
    moveChildren(moved, target);
  };
  return { holder, storeParent, stopParent, reqDir, authorityRecord, approvalLock, plan, state, real,
    provisionRound, assertLocksReleased, retain, check, swapDir };
}

linux("retainProtectedStopRequest refuses and consumes the slot at every write, sync, link, unlink, and read-back fault", (t) => {
  const f = custodyFixture(t);
  if (!f) return;
  const { reqDir, real, provisionRound, assertLocksReleased, retain, check } = f;
  const cases = [
    ["open", (r, restore) => {
      restore.push(t.mock.method(fs, "writeFileSync", (fd, data, ...args) => {
        if (typeof fd === "number" && real.readlinkSync("/proc/self/fd/" + fd) === r.pendingFile) throw Error("after-open");
        return real.writeFileSync(fd, data, ...args);
      }));
    }, { pending: true, req: false, size: 0 }],
    ["partial-write", (r, restore) => {
      restore.push(t.mock.method(fs, "writeFileSync", (fd, data, ...args) => {
        if (typeof fd === "number" && real.readlinkSync("/proc/self/fd/" + fd) === r.pendingFile) {
          real.writeFileSync(fd, data.subarray(0, 70));
          throw Error("partial-write");
        }
        return real.writeFileSync(fd, data, ...args);
      }));
    }, { pending: true, req: false, size: 70 }],
    ["file-sync", (r, restore) => {
      restore.push(t.mock.method(fs, "fsyncSync", (fd) => {
        if (real.readlinkSync("/proc/self/fd/" + fd) === r.pendingFile) throw Error("file-sync");
        return real.fsyncSync(fd);
      }));
    }, { pending: true, req: false }],
    ["link", (r, restore) => {
      restore.push(t.mock.method(fs, "linkSync", (from, to) => {
        if (from === r.pendingFile && to === r.reqFile) throw Error("link");
        return real.linkSync(from, to);
      }));
    }, { pending: true, req: false }],
    ["first-dir-sync", (r, restore) => {
      restore.push(t.mock.method(fs, "fsyncSync", (fd) => {
        if (real.readlinkSync("/proc/self/fd/" + fd) === reqDir && real.existsSync(r.pendingFile) && real.existsSync(r.reqFile)) {
          throw Error("first-dir-sync");
        }
        return real.fsyncSync(fd);
      }));
    }, { pending: true, req: true, nlink: 2 }],
    ["unlink", (r, restore) => {
      restore.push(t.mock.method(fs, "unlinkSync", (target) => {
        if (target === r.pendingFile) throw Error("unlink");
        return real.unlinkSync(target);
      }));
    }, { pending: true, req: true, nlink: 2 }],
    ["second-dir-sync", (r, restore) => {
      let count = 0;
      restore.push(t.mock.method(fs, "fsyncSync", (fd) => {
        if (real.readlinkSync("/proc/self/fd/" + fd) === reqDir) {
          count += 1;
          if (count === 2) {
            assert.equal(real.existsSync(r.pendingFile), false);
            assert.equal(real.existsSync(r.reqFile), true);
            throw Error("second-dir-sync");
          }
        }
        return real.fsyncSync(fd);
      }));
    }, { pending: false, req: true, nlink: 1 }],
    ["read-back-tamper", (r, restore) => {
      let count = 0;
      restore.push(t.mock.method(fs, "fsyncSync", (fd) => {
        const res = real.fsyncSync(fd);
        if (real.readlinkSync("/proc/self/fd/" + fd) === reqDir) {
          count += 1;
          if (count === 2) {
            const mutated = Buffer.from(real.readFileSync(r.reqFile));
            mutated[mutated.length - 2] = mutated[mutated.length - 2] === 0x31 ? 0x32 : 0x31;
            real.writeFileSync(r.reqFile, mutated);
          }
        }
        return res;
      }));
    }, { pending: false, req: true, nlink: 1 }],
  ];
  for (const [label, install, expected] of cases) {
    const r = provisionRound("fault-" + label);
    const restore = [];
    install(r, restore);
    try { assert.equal(retain(r.pins, r.request), refused, label); }
    finally { for (const m of restore.reverse()) m.mock.restore(); }
    assertLocksReleased(r.stopLock);
    assert.equal(fs.existsSync(r.pendingFile), expected.pending, label + " pending");
    assert.equal(fs.existsSync(r.reqFile), expected.req, label + " request");
    if (expected.size !== undefined) assert.equal(fs.statSync(r.pendingFile).size, expected.size, label + " size");
    if (expected.nlink !== undefined) assert.equal(fs.statSync(r.reqFile).nlink, expected.nlink, label + " nlink");
    assert.equal(retain(r.pins, r.request), refused, label + " retry identical");
    const alt = wire({ ...r.sent, provedAtBootNs: r.sent.provedAtBootNs + 10 });
    assert.equal(retain({ ...r.pins, requestSha256: sha256(alt) }, alt), refused, label + " retry modified");
    if (expected.pending) {
      r.store.recordStopReceipt(r.sent);
      assert.equal(check(r.pins), refused, label + " pending blocks check");
    }
  }
});

linux("existing records, record-without-receipt, and receipt-without-record all refuse without backfill", (t) => {
  const f = custodyFixture(t);
  if (!f) return;
  const { reqDir, provisionRound, assertLocksReleased, retain, check } = f;
  // Pre-existing .request (valid file, symlink, directory) and .pending (0-byte, dangling symlink).
  const preReq = provisionRound("pre-req-file");
  const expectedBytes = Buffer.concat([Buffer.from(preReq.instanceId + "\n"), preReq.request]);
  fs.writeFileSync(preReq.reqFile, expectedBytes, { mode: 0o600 });
  assert.equal(retain(preReq.pins, preReq.request), refused);
  assert.deepEqual(fs.readFileSync(preReq.reqFile), expectedBytes);
  assert.equal(fs.existsSync(preReq.pendingFile), false);
  assertLocksReleased(preReq.stopLock);

  const preSym = provisionRound("pre-req-symlink");
  fs.symlinkSync(path.join(reqDir, "missing-target"), preSym.reqFile);
  assert.equal(retain(preSym.pins, preSym.request), refused);
  assert.equal(fs.lstatSync(preSym.reqFile).isSymbolicLink(), true);
  assert.equal(fs.existsSync(preSym.pendingFile), false);

  const preDir = provisionRound("pre-req-dir");
  fs.mkdirSync(preDir.reqFile, { mode: 0o700 });
  assert.equal(retain(preDir.pins, preDir.request), refused);
  assert.equal(fs.lstatSync(preDir.reqFile).isDirectory(), true);
  assert.equal(fs.existsSync(preDir.pendingFile), false);

  for (const [label, setup] of [
    ["empty", (p) => fs.writeFileSync(p, "", { mode: 0o600 })],
    ["dangling", (p) => fs.symlinkSync(path.join(reqDir, "dangling"), p)],
  ]) {
    const r = provisionRound("pre-pending-" + label);
    setup(r.pendingFile);
    assert.equal(retain(r.pins, r.request), refused, label);
    assert.equal(fs.existsSync(r.reqFile), false, label);
    assertLocksReleased(r.stopLock);
  }

  // Record with no receipt: active and retired without receipt both refuse check.
  const noReceipt = provisionRound("record-no-receipt");
  assert.equal(retain(noReceipt.pins, noReceipt.request), "history-checked");
  assert.equal(check(noReceipt.pins), refused, "active without receipt");
  noReceipt.retire();
  assert.equal(check(noReceipt.pins), refused, "retired without receipt");

  // Receipt with no record (never-retained and deleted-after-receipt): no backfill.
  const neverRetained = provisionRound("receipt-never-retained");
  neverRetained.store.recordStopReceipt(neverRetained.sent);
  assert.equal(check(neverRetained.pins), refused);
  assert.equal(retain(neverRetained.pins, neverRetained.request), refused);
  assert.equal(fs.existsSync(neverRetained.reqFile), false);
  assert.equal(fs.existsSync(neverRetained.pendingFile), false);
  assert.equal(check(neverRetained.pins), refused);

  const deletedAfter = provisionRound("round");
  assert.equal(retain(deletedAfter.pins, deletedAfter.request), "history-checked");
  deletedAfter.store.recordStopReceipt(deletedAfter.sent);
  assert.equal(check(deletedAfter.pins), "history-checked");
  fs.unlinkSync(deletedAfter.reqFile);
  assert.equal(check(deletedAfter.pins), refused);
  assert.equal(retain(deletedAfter.pins, deletedAfter.request), refused);
  assert.equal(fs.existsSync(deletedAfter.reqFile), false);
  assert.equal(fs.existsSync(deletedAfter.pendingFile), false);

  // Leftover .pending beside a valid .request and receipt must still refuse check.
  deletedAfter.store.registerGeneration(2);
  const strayPending = deletedAfter.buildGeneration(deletedAfter.ctx, deletedAfter.instanceId, 2);
  assert.equal(retain(strayPending.pins, strayPending.request), "history-checked");
  deletedAfter.store.recordStopReceipt(strayPending.sent);
  assert.equal(check(strayPending.pins), "history-checked");
  fs.writeFileSync(strayPending.pendingFile, "", { mode: 0o600 });
  assert.equal(check(strayPending.pins), refused);
});

linux("active-generation and enrollment requirements block retain without consuming a slot", (t) => {
  const f = custodyFixture(t);
  if (!f) return;
  const { approvalLock, reqDir, provisionRound, assertLocksReleased, retain, check } = f;
  const unreg = provisionRound("unregistered", { register: false });
  assert.equal(retain(unreg.pins, unreg.request), refused);
  assert.deepEqual(fs.readdirSync(reqDir), []);
  assertLocksReleased(unreg.stopLock);

  const wrongPin = provisionRound("wrong-instance");
  assert.equal(retain({ ...wrongPin.pins, instanceId: "0".repeat(64) }, wrongPin.request), refused);
  assert.deepEqual(fs.readdirSync(reqDir), []);

  const retired = provisionRound("round");
  retired.retire();
  assert.equal(retain(retired.pins, retired.request), refused, "retired gen1 with no active gen");
  assert.deepEqual(fs.readdirSync(reqDir), []);
  retired.store.registerGeneration(2);
  assert.equal(retain(retired.pins, retired.request), refused, "retired gen1 with gen2 active");
  assert.equal(fs.existsSync(retired.reqFile), false);
  const gen2 = retired.buildGeneration(retired.ctx, retired.instanceId, 2);
  assert.equal(retain(gen2.pins, gen2.request), "history-checked");
  retired.store.recordStopReceipt(gen2.sent);
  assert.equal(check(gen2.pins), "history-checked");

  const completed = provisionRound("completed-gen1-gen2");
  completed.store.recordStopReceipt(completed.sent);
  completed.store.registerGeneration(2);
  assert.equal(retain(completed.pins, completed.request), refused);
  assert.equal(fs.existsSync(completed.reqFile), false);
  assert.equal(check(completed.pins), refused, "gen1 receipt refused while gen2 active");

  // Legacy format-1 store without enrollmentNonce.
  const legacy = provisionRound("legacy-store");
  const evidence = path.join(legacy.stopDir, "stop-evidence.json");
  const doc = JSON.parse(fs.readFileSync(evidence, "utf8"));
  delete doc.enrollmentNonce;
  doc.format = 1;
  fs.writeFileSync(evidence, JSON.stringify(doc) + "\n");
  assert.equal(retain(legacy.pins, legacy.request), refused);
  assert.equal(fs.existsSync(legacy.reqFile), false);

  // Held .stop-lock and .mount-approval-lock refuse both retain and check intact.
  retired.store.registerGeneration(3);
  const locked = retired.buildGeneration(retired.ctx, retired.instanceId, 3);
  for (const [lockPath, expectedOutcome] of [[retired.stopLock, refused], [approvalLock, "history-refused"]]) {
    fs.mkdirSync(lockPath, { mode: 0o700 });
    assert.equal(retain(locked.pins, locked.request), expectedOutcome);
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.existsSync(locked.reqFile), false);
    fs.rmdirSync(lockPath);
  }
  assert.equal(retain(locked.pins, locked.request), "history-checked");
  retired.store.recordStopReceipt(locked.sent);
  for (const [lockPath, expectedOutcome] of [[retired.stopLock, refused], [approvalLock, "history-refused"]]) {
    fs.mkdirSync(lockPath, { mode: 0o700 });
    assert.equal(check(locked.pins), expectedOutcome);
    assert.equal(fs.existsSync(lockPath), true);
    fs.rmdirSync(lockPath);
  }
  assert.equal(check(locked.pins), "history-checked");
});

linux("same-filesystem parent swaps, isolated unapproved ext4 mount, and symlinked stop-requests-v1 refuse both retain and check", (t) => {
  const f = custodyFixture(t);
  if (!f) return;
  const { holder, storeParent, stopParent, reqDir, authorityRecord, state, real,
    provisionRound, assertLocksReleased, retain, check, swapDir } = f;

  const swapWithMock = (targetPath, doSwap, run) => {
    let swapped = false;
    const hook = t.mock.method(fs, "fsyncSync", (fd) => {
      const res = real.fsyncSync(fd);
      if (!swapped && real.readlinkSync("/proc/self/fd/" + fd) === targetPath) {
        swapped = true;
        doSwap();
      }
      return res;
    });
    try { assert.equal(run(), refused); }
    finally { hook.mock.restore(); }
    assert.equal(swapped, true);
  };

  // Swap plan.storeParent on the same filesystem during retain and check.
  const spRetain = provisionRound("swap-parent-retain");
  const movedSP1 = path.join(holder, "store-moved-1");
  swapWithMock(spRetain.pendingFile, () => swapDir(storeParent, movedSP1, (from, to) => {
    for (const name of ["history-v1", "stop-v1", "stop-requests-v1"]) fs.renameSync(path.join(from, name), path.join(to, name));
  }), () => retain(spRetain.pins, spRetain.request));
  assertLocksReleased(spRetain.stopLock);
  assert.equal(retain(spRetain.pins, spRetain.request), refused);

  // Reuse one enrolled "round" store matching authorityRecord for positive check() assertions.
  const live = provisionRound("round");
  assert.equal(retain(live.pins, live.request), "history-checked");
  live.store.recordStopReceipt(live.sent);
  assert.equal(check(live.pins), "history-checked");

  const movedSP2 = path.join(holder, "store-moved-2");
  swapWithMock(live.reqFile, () => swapDir(storeParent, movedSP2, (from, to) => {
    for (const name of ["history-v1", "stop-v1", "stop-requests-v1"]) fs.renameSync(path.join(from, name), path.join(to, name));
  }), () => check(live.pins));
  assertLocksReleased(live.stopLock);
  assert.equal(check(live.pins), "history-checked");

  // Swap stop-requests-v1 during retain and after file.read() during check.
  const srRetain = provisionRound("swap-reqdir-retain");
  const movedSR1 = path.join(holder, "req-moved-1");
  swapWithMock(srRetain.pendingFile, () => swapDir(reqDir, movedSR1, (from, to) => {
    for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name));
  }), () => retain(srRetain.pins, srRetain.request));
  assertLocksReleased(srRetain.stopLock);

  const movedSR2 = path.join(holder, "req-moved-2");
  swapWithMock(authorityRecord, () => swapDir(reqDir, movedSR2, (from, to) => {
    for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name));
  }), () => check(live.pins));
  assertLocksReleased(live.stopLock);
  assert.equal(check(live.pins), "history-checked");

  // Swap stop-v1 during retain and check (isolating withStopDirectory post-pin).
  const svRetain = provisionRound("swap-stopv1-retain");
  const movedSV1 = path.join(holder, "stopv1-moved-1");
  swapWithMock(svRetain.pendingFile, () => swapDir(stopParent, movedSV1, (from, to) => {
    for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name));
  }), () => retain(svRetain.pins, svRetain.request));
  assertLocksReleased(svRetain.stopLock);

  const movedSV2 = path.join(holder, "stopv1-moved-2");
  swapWithMock(authorityRecord, () => swapDir(stopParent, movedSV2, (from, to) => {
    for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name));
  }), () => check(live.pins));
  assertLocksReleased(live.stopLock);
  assert.equal(check(live.pins), "history-checked");

  // Isolated unapproved ext4 mount on stop-requests-v1 passes requireStoreFilesystem
  // and must be refused solely by verifyOperatorStoreMount.
  const mnt = provisionRound("isolated-mount");
  state.extraMount = "99999999 1 259:99 / /other-ext4 rw - ext4 /dev/other rw";
  state.overrideFdMount = (target) => (target === reqDir ? "99999999" : null);
  try {
    assert.equal(retain(mnt.pins, mnt.request), refused, "isolated mount blocks retain");
    assert.equal(fs.existsSync(mnt.reqFile), false);
    assert.equal(fs.existsSync(mnt.pendingFile), false);
    assert.equal(check(live.pins), refused, "isolated mount blocks check");
  } finally {
    state.extraMount = null;
    state.overrideFdMount = null;
  }
  assert.equal(check(live.pins), "history-checked");

  // Symlinked stop-requests-v1 refuses both retain and check without touching target.
  const symTarget = path.join(holder, "sym-target");
  fs.mkdirSync(symTarget, { mode: 0o700 });
  const savedReqDir = path.join(holder, "req-saved");
  fs.renameSync(reqDir, savedReqDir);
  fs.symlinkSync(symTarget, reqDir);
  try {
    assert.equal(retain(mnt.pins, mnt.request), refused, "symlink blocks retain");
    assert.deepEqual(fs.readdirSync(symTarget), []);
    assert.equal(check(live.pins), refused, "symlink blocks check");
  } finally {
    fs.unlinkSync(reqDir);
    fs.renameSync(savedReqDir, reqDir);
  }
  assert.equal(check(live.pins), "history-checked");
});
