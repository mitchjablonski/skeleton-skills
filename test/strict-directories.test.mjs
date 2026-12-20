// Directory manager (bootstrap step 2): durable history reopen/first-enrollment
// and fresh scratch, with refusals. Linux only.
import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mockOperatorMetadata } from "./fixtures/strict-operator-metadata.mjs";
import path from "node:path";
import { Duplex } from "node:stream";
import { serveSelectedAuthority } from "../lib/strict-authority-child.mjs";
import { createHumanCommandClient } from "../lib/strict-human-channel.mjs";
import { prepareDurableHistory, prepareProtectedHistoryV1, createScratch, FILESYSTEM_TYPES } from "../lib/strict-directories.mjs";
import { lockMountApproval } from "../lib/strict-mount-approval.mjs";
import {
  reopenSelectedHistory,
  checkProtectedFillHistory, checkProtectedStopReceipt, checkRetainedStopReceipt,
  receiveStopHistoryCheck, retainProtectedStopRequest, withProtectedHistory,
} from "../lib/strict-protected-history.mjs";
import { createStrictStopReceiptStore } from "../lib/strict-stop-receipt-store.mjs";
import { createHash } from "node:crypto";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { lockMountPolicyFile } from "../lib/strict-authority-file.mjs";
import { parseMountPolicyBytes } from "../lib/strict-operator-mount.mjs";
import { preflightRealSeat } from "./live/strict-real-seat-preflight.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore, openCaptureStore } from "../lib/strict-capture-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { createHumanAuthorityStore, openHumanAuthorityStore, openPinnedHumanAuthorityStore, preparePinnedHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const refusal = (code) => (e) => e?.name === "DirectoryRefusal" && e.code === code;

plainTest("passive seat preflight checks the launcher's state filesystem even after seat refusal", { skip: process.platform !== "linux" }, () => {
  const passed = "real-seat-preflight-passed";
  for (const [type, mountType, expected] of [
    [FILESYSTEM_TYPES.ext, "ext4", "state-filesystem-allowed"],
    [FILESYSTEM_TYPES.ext, "ext3", "state-filesystem-not-allowed"],
    [FILESYSTEM_TYPES.tmpfs, "tmpfs", "state-filesystem-not-allowed"],
    [0x01021997, "9p", "state-filesystem-not-allowed"],
    [100, "private-device", "state-filesystem-not-allowed"],
    [FILESYSTEM_TYPES.ext, null, "state-filesystem-unknown"],
    [null, null, "state-filesystem-unknown"],
  ]) {
    for (const seat of [passed, "seat-anchor-mismatch"]) {
      const observed = [];
      const report = preflightRealSeat({
        bind: () => ({ code: seat }),
        observe(dir) {
          observed.push(dir);
          if (type === null) throw Error("unreadable private path");
          return { type, mountType };
        },
      });
      assert.deepEqual(observed, ["/tmp"]);
      const code = seat === passed && expected !== "state-filesystem-allowed" ? expected : seat;
      const stateFilesystem = mountType === "private-device" ? "other" : mountType ?? "unknown";
      assert.deepEqual(report, { code, stateStorage: expected, stateRoot: "/tmp", stateFilesystem });
    }
  }
});

plainTest("state preflight probes only the selected fixed root and never falls back", () => {
  const seen = [];
  const options = {
    bind: () => ({ code: "real-seat-preflight-passed" }),
    observe(dir) { seen.push(dir); return { type: FILESYSTEM_TYPES.tmpfs, mountType: "tmpfs" }; },
  };
  const result = preflightRealSeat({ ...options, stateRoot: "/var/tmp" });
  assert.equal(result.code, "state-filesystem-not-allowed");
  assert.equal(result.stateRoot, "/var/tmp");
  for (const stateRoot of ["/var/tmp/", "/var/../tmp", "/home/private", "", null]) {
    assert.deepEqual(preflightRealSeat({ ...options, stateRoot }), { code: "state-root-unsupported" });
  }
  assert.deepEqual(seen, ["/var/tmp"]);
});

function base(t) {
  const dir = fs.mkdtempSync(path.join(storeRoot(), "strict-dirs-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const candidate = source => parseMountPolicyBytes(Buffer.from(JSON.stringify({ mountPoint: "/", type: "ext4", source }) + "\n"));
function protectedLayout(t) {
  const paths = prepareProtectedHistoryV1(path.join(base(t), "history"), { firstEnrollment: true });
  for (const sub of [paths.authority, paths.captures]) fs.mkdirSync(sub, { mode: 0o700 });
  return paths;
}

linux("V1 has a separate exact layout even after losing the policy store", t => {
  const paths = protectedLayout(t);
  assert.throws(() => prepareDurableHistory(paths.root), refusal("durable-history-unexpected-entry"));
  assert.throws(() => prepareProtectedHistoryV1(paths.root), refusal("durable-history-incomplete"));
  assert.throws(() => prepareProtectedHistoryV1(paths.root, { firstEnrollment: true }), refusal("durable-history-exists"));
  const legacy = path.join(base(t), "legacy");
  layout(legacy);
  assert.throws(() => prepareProtectedHistoryV1(legacy), refusal("durable-history-unexpected-entry"));
  const pending = lockMountApproval(paths, { create: true });
  pending.release();
  assert.throws(() => lockMountApproval(paths), /unexpected mount policy state/);
  assert.throws(() => lockMountApproval(paths, { create: true }), { code: "EEXIST" });
  assert.deepEqual(prepareProtectedHistoryV1(paths.root), paths);
  fs.chmodSync(paths.policy, 0o500);
  assert.throws(() => prepareProtectedHistoryV1(paths.root), refusal("not-private"));
  assert.throws(() => lockMountApproval(paths), /unsafe mount policy/);
  fs.chmodSync(paths.policy, 0o700);
});

linux("V1 approval is exclusive, canonical, private, and bound to the history", t => {
  const paths = protectedLayout(t);
  const first = lockMountApproval(paths, { create: true });
  assert.equal(first.previous, null);
  assert.throws(() => lockMountApproval(paths), { code: "EEXIST" });
  const receipt = first.publish(candidate("disk"));
  assert.equal(receipt.revision, 1);
  assert.throws(() => first.publish(candidate("disk")), /already attempted/);
  first.release();
  const saved = path.join(paths.policy, "approval.json"), bytes = fs.readFileSync(saved);
  assert.equal(fs.statSync(saved).mode & 0o7777, 0o600);
  const opened = lockMountApproval(paths);
  assert.deepEqual(opened.previous, receipt);
  opened.release();
  assert.throws(() => opened.publish(candidate("new")), /lock released/);
  fs.chmodSync(saved, 0o640);
  assert.throws(() => lockMountApproval(paths), /invalid mount approval/);
  fs.chmodSync(saved, 0o600);
  const extra = path.join(paths.policy, "unexpected");
  fs.linkSync(saved, extra);
  assert.throws(() => lockMountApproval(paths), /unexpected mount policy entry/);
  fs.unlinkSync(extra);
  const alias = path.join(base(t), "outside");
  fs.linkSync(saved, alias);
  assert.throws(() => lockMountApproval(paths), /invalid mount approval/);
  fs.unlinkSync(alias);
  for (const bad of ["", "{", bytes + "\n", ...[
    { root: "/other" }, { inode: "0" }, { revision: 0 }, { version: 2 },
    { sha256: "0".repeat(64) }, { extra: true },
  ].map(change => JSON.stringify({ ...receipt, ...change }) + "\n")]) {
    fs.writeFileSync(saved, bad);
    assert.throws(() => lockMountApproval(paths));
    assert.deepEqual(fs.readdirSync(paths.policy), ["approval.json"]);
  }
});

linux("V1 checks the root and fixed policy location before creating a store", t => {
  const paths = protectedLayout(t);
  const create = layout => lockMountApproval(layout, { create: true });
  const elsewhere = path.join(base(t), "other");
  assert.throws(() => create({ ...paths, policy: elsewhere }), /invalid approval layout/);
  assert.equal(fs.existsSync(elsewhere), false);

  fs.chmodSync(paths.root, 0o755);
  assert.throws(() => create(paths), /unsafe approval root/);
  fs.chmodSync(paths.root, 0o700);

  // Only the root's bigint stat changes. Keep all later store checks real.
  const stat = fs.lstatSync;
  const foreign = t.mock.method(fs, "lstatSync", (name, options) => {
    const result = stat(name, options);
    if (name === paths.root && options?.bigint) result.uid += 1n;
    return result;
  });
  assert.throws(() => create(paths), /unsafe approval root/);
  foreign.mock.restore();
  assert.equal(fs.existsSync(paths.policy), false);
});

linux("V1 never publishes a recomputed digest in place of the confirmed one", t => {
  const paths = protectedLayout(t);
  const lock = lockMountApproval(paths, { create: true });
  try {
    const mismatch = { ...candidate("new"), sha256: candidate("confirmed").sha256 };
    assert.throws(() => lock.publish(mismatch), /invalid mount approval/);
    assert.equal(fs.existsSync(path.join(paths.policy, "approval.json")), false);
  } finally { lock.release(); }
});

linux("V1 file backend refuses oversized bytes before installing any record", t => {
  const paths = protectedLayout(t);
  const file = lockMountPolicyFile(paths.policy, { create: true });
  try {
    assert.throws(() => file.replace(Buffer.alloc(32 * 1024 + 1)), /invalid mount approval/);
    assert.equal(fs.existsSync(path.join(paths.policy, "approval.json")), false);
  } finally { file.release(); }
});

linux("V1 readback must equal the published receipt, even when the replacement is valid", t => {
  const paths = protectedLayout(t);
  const lock = lockMountApproval(paths, { create: true }, {
    renameSync(from, to) {
      fs.renameSync(from, to);
      const receipt = JSON.parse(fs.readFileSync(to));
      fs.writeFileSync(to, JSON.stringify({ ...receipt, revision: 2 }) + "\n");
    },
  });
  try { assert.throws(() => lock.publish(candidate("disk")), /approval changed/); }
  finally { lock.release(); }
});

linux("V1 interrupted publication preserves the old receipt or reconciles a complete rename", t => {
  const paths = protectedLayout(t);
  const first = lockMountApproval(paths, { create: true });
  const old = first.publish(candidate("old"));
  first.release();
  for (const afterRename of [false, true]) {
    let installed = false;
    const attempt = lockMountApproval(paths, {}, {
      renameSync(a, b) {
        if (!afterRename) throw Error("interrupted");
        fs.renameSync(a, b);
        installed = true;
      },
      fsyncSync(fd) {
        if (installed) { installed = false; throw Error("interrupted"); }
        fs.fsyncSync(fd);
      },
    });
    assert.deepEqual(attempt.previous, old);
    assert.throws(() => attempt.publish(candidate("new")), /interrupted/);
    attempt.release();
    assert.deepEqual(fs.readdirSync(paths.policy), ["approval.json"]);
    const reopened = lockMountApproval(paths);
    assert.equal(reopened.previous.revision, afterRename ? 2 : 1);
    assert.equal(reopened.previous.sha256, candidate(afterRename ? "new" : "old").sha256);
    reopened.release();
  }
});

plainTest("V1 refuses unsupported hosts before inspecting a layout", { skip: process.platform === "linux" }, () => {
  assert.throws(() => lockMountApproval(null), /requires Linux/);
});

linux("V1 initial publication and reopen must finish the parent barrier", t => {
  const paths = protectedLayout(t);
  const file = path.join(paths.policy, "approval.json");
  let failed = 0, fileSynced = false;
  const fault = {
    fsyncSync(fd) {
      const target = fs.readlinkSync("/proc/self/fd/" + fd);
      if (target === file) fileSynced = true;
      if (target === paths.root && fs.existsSync(file) && (!failed || fileSynced)) {
        failed++;
        fileSynced = false;
        throw Error("parent barrier");
      }
      fs.fsyncSync(fd);
    },
  };
  const first = lockMountApproval(paths, { create: true }, fault);
  assert.throws(() => first.publish(candidate("disk")), /parent barrier/);
  first.release();
  assert.throws(() => lockMountApproval(paths, {}, fault), /parent barrier/);
  assert.equal(failed, 2);
  const reopened = lockMountApproval(paths);
  assert.equal(reopened.previous.revision, 1);
  assert.equal(reopened.previous.sha256, candidate("disk").sha256);
  reopened.release();
  const other = protectedLayout(t);
  fs.mkdirSync(other.policy, { mode: 0o700 });
  fs.copyFileSync(file, path.join(other.policy, "approval.json"));
  assert.throws(() => lockMountApproval(other), /invalid mount approval/);
});

// Private real files and descriptors. Only operator metadata and the
// mount table are synthetic. No policy file on the machine is accessed.
function operatorFixture(t, privateFile) {
  if (!process.geteuid() || !process.getegid()) { t.skip("non-root operator required"); return; }
  const storeParent = base(t), scratch = base(t);
  const plan = { storeParent, project: base(t), scratch, agentHome: "fresh-tmpfs", writableBinds: [scratch] };
  const root = path.join(storeParent, "history-v1");
  const file = path.join(root, "mount-policy-v1", "approval.json");
  const { state, check } = mockOperatorMetadata(t.mock, storeParent, privateFile);
  t.after(check);
  function use(layout) {
    if (!state.uses++) for (const dir of [layout.authority, layout.captures]) fs.mkdirSync(dir, { mode: 0o700 });
    return true;
  }
  const run = (operation, prompt, handler = use) => withProtectedHistory(plan, { operation, prompt, use: handler });
  return { state, run, root, file, plan };
}
const approve = text => /Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1];

function checkLockedReads(t, check, record, blob, receipt) {
  const held = path.join(path.dirname(record), ".authority-lock");
  const calls = [], open = fs.openSync, sync = fs.fsyncSync;
  const trace = (action, name) => {
    if (name === record || name === blob || (receipt && name === receipt)) {
      calls.push([action, name, fs.existsSync(held)]);
    }
  };
  const opened = t.mock.method(fs, "openSync", (name, ...args) => {
    trace("open", name);
    return open(name, ...args);
  });
  const synced = t.mock.method(fs, "fsyncSync", descriptor => {
    trace("sync", fs.readlinkSync("/proc/self/fd/" + descriptor));
    return sync(descriptor);
  });
  try { assert.equal(check(), "history-checked"); }
  finally { opened.mock.restore(); synced.mock.restore(); }
  assert.deepEqual(calls, [
    ["open", record, true], ["open", blob, true], ["sync", blob, true],
    // Opening the stop store validates it before the pinned receipt query.
    ...(receipt ? [["open", receipt, true], ["sync", receipt, true],
      ["open", receipt, true], ["sync", receipt, true]] : []),
    ["open", record, true], ["sync", record, true],
  ], "authority lock spans the reads and successful reopen's fsyncs");
}

linux("F5 binds the authority endpoint to a freshly checked skeleton or approved fill", async t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { plan, run } = f;
  const source = path.join(plan.project, "plan.js");
  fs.writeFileSync(source, "// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const observe = () => {
    const fd = fs.openSync(plan.project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); }
    finally { fs.closeSync(fd); }
  };
  const capture = observe(), key = Buffer.alloc(32, 7);
  const pin = { projectId: "project", sessionId: "session", reviewRoundId: "round",
    phase: "skeleton", revision: 0, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion };
  const state = { ...pin, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null };
  pin.authorityInstanceId = "0".repeat(64);
  const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
    commandCap: 20, authorityCap: 10 };
  const open = (selected = pin) => reopenSelectedHistory(plan, selected);
  assert.deepEqual(open(), { status: "history-refused" });
  assert.equal(fs.existsSync(f.root), false);
  let authority, blob, captureStore;
  assert.equal(run("enroll", approve, layout => {
    captureStore = createCaptureStore(layout.captures);
    captureStore.put(capture);
    authority = layout.authority;
    blob = path.join(layout.captures, pin.captureVersion + ".json");
    const prepared = preparePinnedHumanAuthorityStore(authority, { state, policy }, { captureStore,
      observeUnderLock: observe, keyBytes: () => key });
    pin.authorityInstanceId = prepared.authorityInstanceId;
    prepared.install();
    return true;
  }), "history-checked");
  assert.equal(open().status, "history-checked");
  assert.equal(checkProtectedFillHistory(plan, pin), "history-refused");
  for (const change of [{ phase: "fill" }, { revision: 1 }, { reviewRoundId: "other" },
    { sessionId: "other" }, { projectId: "other" }, { captureVersion: "0".repeat(64) },
    { reviewVersion: "0".repeat(64) }]) {
    assert.deepEqual(open({ ...pin, ...change }), { status: "history-reconciliation-required" });
  }
  const { authorityInstanceId, ...unpinned } = pin;
  for (const selected of [unpinned, { ...pin, authorityInstanceId: "bad" }, new Proxy(pin, {}),
    { ...pin, get authorityInstanceId() { throw Error("getter"); } },
    { ...pin, phase: "finalized" }, { ...pin, authorityDirectory: authority },
    { ...pin, get phase() { throw Error("getter"); } }, Object.create(pin)]) {
    assert.deepEqual(open(selected), { status: "history-refused" });
  }
  let observations = 0;
  const observer = () => { observations++; return observe(); };
  function refuses(selected, effect = observer) {
    const endpoint = new Duplex({ read() {} });
    assert.throws(() => serveSelectedAuthority(endpoint, plan, selected, effect),
      { message: "authority child unavailable" });
    assert.equal(endpoint.destroyed, true);
    assert.equal(endpoint.listenerCount("data"), 0);
  }
  refuses(pin, null);
  refuses(pin, async () => capture);
  const lock = path.join(authority, ".authority-lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  try { refuses(pin); } finally { fs.rmdirSync(lock); }
  f.state.source = f.state.observed = "/dev/changed";
  refuses(pin);
  f.state.source = f.state.observed = "/dev/test";
  const bytes = fs.readFileSync(blob);
  fs.writeFileSync(blob, "{}");
  try { refuses(pin); } finally { fs.writeFileSync(blob, bytes); }
  const connect = (selected, writer, replied = () => {}, observeProject = observer) => {
    const left = new Duplex({ read() {}, write(b, _, done) { right.push(b); done(); } });
    const right = new Duplex({ read() {}, write(b, _, done) { replied(); left.push(b); done(); } });
    const server = serveSelectedAuthority(right, plan, selected, observeProject, writer);
    assert.ok(Object.isFrozen(server) && Object.isFrozen(server.binding));
    assert.deepEqual(Object.keys(server).sort(), ["binding", "close", "uncertain"]);
    return { binding: server.binding, client: createHumanCommandClient(left), uncertain: server.uncertain, close() {
      server.close();
      assert.equal(right.destroyed, true);
      left.destroy();
    } };
  };
  const before = connect(pin);
  assert.deepEqual(before.binding, state);
  assert.equal((await before.client.state()).phase, "skeleton");
  // A fresh enrollment can have identical public state and capture. Replace
  // just the record so directory identity checks cannot mask the mismatch.
  const other = path.join(plan.storeParent, "other-authority");
  const next = preparePinnedHumanAuthorityStore(other, { state, policy }, { captureStore, observeUnderLock: observe });
  next.install();
  const record = path.join(authority, "human-authority.json");
  const first = fs.readFileSync(record);
  const second = fs.readFileSync(path.join(other, "human-authority.json"));
  const replacement = { ...pin, authorityInstanceId: next.authorityInstanceId };
  assert.notEqual(replacement.authorityInstanceId, authorityInstanceId);
  fs.writeFileSync(record, second);
  try {
    assert.deepEqual(open(), { status: "history-reconciliation-required" });
    refuses(pin);
    assert.equal(open(replacement).status, "history-checked");
    const context = { projectId: pin.projectId, sessionId: pin.sessionId };
    const effects = { captureStore, observeUnderLock: observer };
    for (const stale of [undefined, authorityInstanceId]) {
      assert.throws(() => openPinnedHumanAuthorityStore(authority, context, effects, stale),
        /authority instance/);
    }
    const unavailable = { kind: "rejected", code: "unavailable" };
    assert.deepEqual(await before.client.state(), unavailable);
    assert.deepEqual(await before.client.recapture({ requestId: "wrong-instance" }), unavailable);
    assert.deepEqual(fs.readFileSync(record), second);
  } finally { fs.writeFileSync(record, first); }
  assert.equal(observations, 0);
  before.close();
  const approval = { action: "approve", requestId: "approve", code: deriveHumanCode(state, "approve", key) };
  const unavailable = { kind: "rejected", code: "unavailable" };
  const events = [];
  const writer = {
    publish(binding) {
      events.push({ binding, frozen: Object.isFrozen(binding), locked: fs.existsSync(lock) });
      return true;
    },
    close() { events.push("closed"); },
  };
  assert.throws(() => connect({ ...pin, revision: 7 }, writer), /authority child unavailable/);
  assert.deepEqual(events.splice(0), ["closed"]);

  // A failed workspace read before publication leaves the selection usable.
  const unreadable = connect(pin, writer, undefined, () => { throw Error("private filename"); });
  assert.deepEqual(await unreadable.client.verifyAndCommit(approval),
    { kind: "refused", reason: "capture-failed", requestId: approval.requestId });
  assert.deepEqual(await unreadable.client.recapture({ requestId: "retry-capture" }),
    { kind: "refused", reason: "capture-failed", requestId: "retry-capture" });
  assert.equal(unreadable.uncertain(), false);
  assert.deepEqual(events, []);
  assert.deepEqual(fs.readFileSync(record), first);
  unreadable.close();
  assert.deepEqual(events.splice(0), ["closed"]);

  // A store failure closes updates permanently, even after repair.
  for (const call of [client => client.state(), client => client.verifyAndCommit(approval)]) {
    const interrupted = connect(pin, writer);
    fs.mkdirSync(lock, { mode: 0o700 });
    try { assert.deepEqual(await call(interrupted.client), unavailable); }
    finally { fs.rmdirSync(lock); }
    assert.equal(interrupted.uncertain(), true);
    assert.deepEqual(events, ["closed"]);
    assert.equal((await interrupted.client.state()).phase, "skeleton");
    assert.deepEqual(await interrupted.client.verifyAndCommit(approval), unavailable);
    interrupted.close();
    assert.deepEqual(events.splice(0), ["closed"]);
  }

  // An unchanged recapture still commits. Delivery failure never changes that
  // answer or permits another decision through the same attachment.
  const failedClose = () => { writer.close(); throw Error("close failed"); };
  for (const [i, fail] of [() => false, () => { throw Error("pipe"); }, () => Promise.resolve(true)].entries()) {
    const broken = connect(pin, { close: failedClose, publish(binding) { writer.publish(binding); return fail(); } },
      () => events.push("reply"));
    const saved = await broken.client.recapture({ requestId: "repeat-" + i });
    assert.equal(saved.kind, "recaptured");
    assert.equal(saved.changed, false);
    assert.deepEqual(events.splice(0), [{ binding: state, frozen: true, locked: false }, "closed", "reply"]);
    assert.deepEqual(await broken.client.verifyAndCommit(approval), unavailable);
    assert.deepEqual(await broken.client.recapture({ requestId: "blocked" }), unavailable);
    broken.close();
    assert.deepEqual(events.splice(0), ["reply", "reply"]);
  }
  assert.equal(observations, 3);
  const live = connect(pin, writer, () => events.push("reply"));
  // Exercise the command channel directly, independent of terminal policy.
  async function refusedOperations(label) {
    const bytes = fs.readFileSync(record);
    const requestId = "end-" + label;
    const rejection = { kind: "rejected", code: "invalid-transition" };
    assert.deepEqual(await live.client.endSession({ requestId }), { ...rejection, requestId });
    assert.deepEqual(await live.client.verifyAndCommit({ action: "reshape", requestId: "reshape-" + label,
      code: "0000-0000" }), { ...rejection, requestId: "reshape-" + label });
    assert.deepEqual(fs.readFileSync(record), bytes);
    assert.deepEqual(events.splice(0), ["reply", "reply"]);
    assert.equal(live.uncertain(), false);
  }
  await refusedOperations("before");
  const result = await live.client.verifyAndCommit(approval);
  assert.equal(result.kind, "committed");
  const approved = { ...state, phase: "fill", revision: 1, approvedVersion: pin.reviewVersion,
    approvedCaptureVersion: pin.captureVersion };
  assert.deepEqual(events.splice(0), [{ binding: approved, frozen: true, locked: false }, "reply"]);
  await refusedOperations("after");
  assert.deepEqual(await live.client.verifyAndCommit(approval), result);
  assert.deepEqual(events.splice(0), ["reply"], "replay is not a new commit");
  assert.deepEqual(live.binding, state, "startup snapshot never becomes a live grant");
  live.close();
  assert.deepEqual(events.splice(0), ["closed"]);
  refuses(pin);
  fs.unlinkSync(source);
  const fill = { ...pin, phase: "fill", revision: 1 };
  const after = connect(fill, { ...writer, close: failedClose }, () => events.push("reply"));
  assert.deepEqual(after.binding, {
    ...state, phase: "fill", revision: 1, approvedVersion: pin.reviewVersion,
    approvedCaptureVersion: pin.captureVersion,
  });
  assert.equal((await after.client.state()).phase, "fill");
  assert.equal((await after.client.endSession({ requestId: "end" })).kind, "admissions-revoked");
  after.close();
  refuses(fill);
  assert.deepEqual(events, ["reply", "closed", "reply"]);
  assert.equal(observations, 4);
});

linux("F5 fill reopen checks the pinned live authority and stored bytes without enrollment", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { plan, file, root, run } = f;
  const source = path.join(plan.project, "plan.js");
  fs.writeFileSync(source, "// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const fd = fs.openSync(plan.project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let capture;
  try { capture = captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); }
  finally { fs.closeSync(fd); }
  const key = Buffer.alloc(32, 7);
  const initial = {
    projectId: "project", sessionId: "session", reviewRoundId: "round", revision: 0,
    reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
  };
  const state = { ...initial, protocolVersion: 2, phase: "skeleton", approvedVersion: null, approvedCaptureVersion: null };
  const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
    commandCap: 20, authorityCap: 10 };
  const selected = { ...initial, revision: 1 };
  const check = (pin = selected) => checkProtectedFillHistory(plan, pin);
  assert.equal(check(), "history-refused");
  assert.equal(fs.existsSync(root), false);
  let store, blob, record;
  assert.equal(run("enroll", approve, layout => {
    const captureStore = createCaptureStore(layout.captures);
    captureStore.put(capture);
    blob = path.join(layout.captures, capture.captureVersion + ".json");
    record = path.join(layout.authority, "human-authority.json");
    store = createHumanAuthorityStore(layout.authority, { state, policy }, {
      captureStore, observeUnderLock: () => capture, keyBytes: () => key,
    });
    return true;
  }), "history-checked");
  const refused = "history-reconciliation-required";
  assert.equal(check(initial), refused, "no approval");
  assert.equal(store.verifyAndCommit({ action: "approve", code: deriveHumanCode(state, "approve", key),
    requestId: "approval" }).kind, "committed");
  const snapshot = () => [file, record, blob].map(name => fs.readFileSync(name));
  const before = snapshot();
  fs.unlinkSync(source);
  assert.equal(check(), "history-checked", "the live workspace is not the approved source");
  for (const name of Object.keys(selected)) {
    assert.equal(check({ ...selected, [name]: name === "revision" ? 2 : "c".repeat(64) }), refused, name);
  }
  for (const invalid of [null, Object.create(selected), { ...selected, operation: "enroll" },
    { ...selected, revision: "1" }, { ...selected, get sessionId() { throw Error("getter"); } },
    new Proxy(selected, { ownKeys() { throw Error("proxy"); } })]) {
    assert.equal(check(invalid), "history-refused");
  }
  f.state.source = f.state.observed = "/dev/other";
  assert.equal(check(), "approval-change-required");
  f.state.source = f.state.observed = "/dev/test";
  const held = path.join(path.dirname(record), ".authority-lock");
  checkLockedReads(t, check, record, blob);
  fs.mkdirSync(held, { mode: 0o700 });
  assert.equal(check(), refused);
  fs.rmdirSync(held);
  assert.deepEqual(snapshot(), before);
  const mixed = path.join(path.dirname(record), "authority.json");
  fs.writeFileSync(mixed, "{}", { flag: "wx", mode: 0o600 });
  assert.equal(check(), refused, "mixed authority namespace");
  fs.unlinkSync(mixed);
  fs.unlinkSync(blob);
  assert.equal(check(), refused, "no capture");
  assert.equal(fs.existsSync(blob), false, "reopen must not recreate the missing blob");
  fs.writeFileSync(blob, before[2], { flag: "wx", mode: 0o600 });
  for (const [index, name] of [[1, record], [2, blob]]) {
    fs.writeFileSync(name, "{}");
    assert.equal(check(), refused);
    fs.writeFileSync(name, before[index]);
    assert.equal(check(), "history-checked");
  }
  // Keep the entire authority replay consistent while its approved shape no
  // longer matches the independently decoded, otherwise valid capture blob.
  const wrongShape = capture.shapeVersion === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
  const oldCode = deriveHumanCode(state, "approve", key);
  const wrongCode = deriveHumanCode({ ...state, reviewVersion: wrongShape }, "approve", key);
  const wrongRecord = before[1].toString().replaceAll(capture.shapeVersion, wrongShape)
    .replaceAll(oldCode, wrongCode)
    .replaceAll(Buffer.from(oldCode).toString("hex"), Buffer.from(wrongCode).toString("hex"));
  fs.writeFileSync(record, wrongRecord);
  try {
    assert.deepEqual(store.state(), { phase: "fill", revision: 1, reviewVersion: wrongShape,
      captureVersion: capture.captureVersion, admissions: "live" }, "wrong-shape authority is replay-valid");
    assert.equal(check({ ...selected, reviewVersion: wrongShape }), refused, "approved shape must match stored capture");
  } finally { fs.writeFileSync(record, before[1]); }
  assert.equal(store.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(check(), refused);
});

function exerciseCustody(t, plan, context, instanceId, sent, wire) {
  const dir = path.join(plan.storeParent, "stop-requests-v1");
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const request = wire(sent);
  const pins = { ...context, generationSequence: 1, instanceId, requestSha256: hash(request) };
  const refused = "history-reconciliation-required";
  const check = (input = pins) => checkRetainedStopReceipt(plan, input);
  const retain = (input = pins, bytes = request) => retainProtectedStopRequest(plan, input, bytes);
  assert.equal(check(), refused);
  assert.equal(retain(), refused);
  assert.equal(fs.existsSync(dir), false, "no implicit enrollment");
  fs.mkdirSync(dir, { mode: 0o700 });
  const exposed = { ...plan, writableBinds: [...plan.writableBinds, dir] };
  assert.equal(retainProtectedStopRequest(exposed, pins, request), "history-refused");
  fs.chmodSync(dir, 0o750);
  assert.equal(retain(), refused);
  fs.chmodSync(dir, 0o700);
  for (const override of [{ projectId: "other" }, { sessionId: "other" }, { reviewRoundId: "other" },
    { generationSequence: 2 }, { instanceId: "" }, { requestSha256: "b".repeat(64) }, { extra: true }]) {
    assert.equal(retain({ ...pins, ...override }), "history-refused");
  }
  assert.equal(retain({ ...pins, get instanceId() { throw Error("getter"); } }), "history-refused");
  assert.equal(retain(pins, Buffer.from("{}")), "history-refused");
  assert.equal(retain({ ...pins, instanceId: "0".repeat(64) }), refused, "wrong pin before create");
  const future = wire({ ...sent, generationSequence: 2 });
  assert.equal(retain({ ...pins, generationSequence: 2, requestSha256: hash(future) }, future),
    refused, "unregistered generation");
  const readFile = fs.readFileSync;
  const mount = t.mock.method(fs, "readFileSync", (name, ...args) => {
    const fd = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(name)?.[1];
    if (fd && fs.readlinkSync("/proc/self/fd/" + fd) === dir) return "mnt_id: 99999999\n";
    return readFile(name, ...args);
  });
  try { assert.equal(retain(), refused); }
  finally { mount.mock.restore(); }
  assert.deepEqual(fs.readdirSync(dir), []);
  const slot = hash('{"generationSequence":1,"projectId":"proj","reviewRoundId":"round","sessionId":"session"}');
  const file = path.join(dir, slot + ".request");
  const pending = path.join(dir, slot + ".pending");
  const round = hash('{"projectId":"proj","reviewRoundId":"round","sessionId":"session"}');
  const lock = path.join(plan.storeParent, "stop-v1", round, ".stop-lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  try { assert.equal(retain(), refused, "stop writer already holds this generation"); }
  finally { fs.rmdirSync(lock); }
  assert.deepEqual(fs.readdirSync(dir), []);
  const expected = Buffer.concat([Buffer.from(instanceId + "\n"), request]);
  const sync = fs.fsyncSync;
  const barriers = [];
  const trace = t.mock.method(fs, "fsyncSync", fd => {
    const target = fs.readlinkSync("/proc/self/fd/" + fd);
    if (target === pending || target === dir) assert.ok(fs.existsSync(lock), "hold stop lock through publication");
    if (target === pending) barriers.push("file");
    if (target === dir) barriers.push(fs.existsSync(pending) ? "linked" : "published");
    sync(fd);
  });
  const link = fs.linkSync;
  const publish = t.mock.method(fs, "linkSync", (from, to) => {
    if (from === pending && to === file) barriers.push("publish");
    link(from, to);
  });
  try { assert.equal(retain(), "history-checked"); }
  finally { trace.mock.restore(); publish.mock.restore(); }
  assert.deepEqual(barriers, ["file", "publish", "linked", "published"]);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.statSync(file).mode & 0o7777, 0o600);
  assert.equal(retain(), refused, "even an exact duplicate cannot resend");
  assert.equal(retain({ ...pins, instanceId: "0".repeat(64) }), refused);
  const conflict = wire({ ...sent, provedAtBootNs: sent.provedAtBootNs + 1 });
  assert.equal(retain({ ...pins, requestSha256: hash(conflict) }, conflict), refused);
  assert.deepEqual(fs.readFileSync(file), expected);
  assert.equal(check(), refused, "custody alone does not settle a write");

  function failSync(target, action) {
    let fired = false;
    const fault = t.mock.method(fs, "fsyncSync", fd => {
      const location = fs.readlinkSync("/proc/self/fd/" + fd);
      if (target === "directory" ? location === dir : path.dirname(location) === dir) {
        fired = true;
        throw Error("storage failure");
      }
      sync(fd);
    });
    try { assert.equal(action(), refused); }
    finally { fault.mock.restore(); }
    assert.ok(fired);
  }
  // Give every interruption a distinct, actually enrolled slot.
  function otherRound(reviewRoundId) {
    const ctx = { projectId: "proj", reviewRoundId, sessionId: "session" };
    const location = path.join(plan.storeParent, "stop-v1", hash(JSON.stringify(ctx)));
    const store = createStrictStopReceiptStore(location, ctx);
    store.registerGeneration(1);
    const body = { ...sent, reviewRoundId };
    const bytes = wire(body);
    const input = { ...pins, reviewRoundId, instanceId: store.readInstanceIdentity().instanceId,
      requestSha256: hash(bytes) };
    return { input, bytes, body };
  }
  for (const target of ["file", "directory"]) {
    const { input, bytes } = otherRound(target);
    const before = fs.readdirSync(dir).filter(name => name.endsWith(".pending")).length;
    failSync(target, () => retain(input, bytes));
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith(".pending")).length, before + 1);
    assert.equal(retain(input, bytes), refused, "unknown outcome consumes the slot");
  }
  const { input: fourthPins, bytes: fourth, body } = otherRound("partial");
  const write = fs.writeFileSync;
  let partial;
  const interrupted = t.mock.method(fs, "writeFileSync", (fd, data, ...args) => {
    if (typeof fd === "number") {
      const target = fs.readlinkSync("/proc/self/fd/" + fd);
      if (path.dirname(target) === dir) {
        partial = target;
        write(fd, data.subarray(0, 70));
        throw Error("interrupted");
      }
    }
    return write(fd, data, ...args);
  });
  try { assert.equal(retain(fourthPins, fourth), refused); }
  finally { interrupted.mock.restore(); }
  assert.equal(check(fourthPins), refused);
  assert.equal(retain(fourthPins, fourth), refused);
  const changed = wire({ ...body, provedAtBootNs: 987654322 });
  assert.equal(retain({ ...fourthPins, requestSha256: hash(changed) }, changed), refused);
  assert.deepEqual(fs.readFileSync(partial), Buffer.concat([Buffer.from(fourthPins.instanceId + "\n"), fourth.subarray(0, 5)]));
  assert.match(partial, /\.pending$/);
  assert.equal(fs.existsSync(partial.replace(/\.pending$/, ".request")), false);
  return () => {
    assert.equal(check(), "history-checked");
    assert.equal(checkRetainedStopReceipt(exposed, pins), "history-refused");
    failSync("file", check);
    failSync("directory", check);
    assert.equal(check({ ...pins, instanceId: "0".repeat(64) }), refused);
    assert.equal(check({ ...pins, requestSha256: "a".repeat(64) }), refused);
    fs.writeFileSync(file, Buffer.concat([Buffer.from("0".repeat(64) + "\n"), request]));
    assert.equal(check(), refused, "stored instance must match the independent pin");
    // Same decoded receipt and digest, different original bytes.
    const { bootId, ...rest } = sent;
    const reordered = wire({ bootId, ...rest });
    assert.notDeepEqual(reordered, request);
    fs.writeFileSync(file, Buffer.concat([Buffer.from(instanceId + "\n"), reordered]));
    assert.equal(check(), refused);
    fs.writeFileSync(file, expected);
    fs.chmodSync(file, 0o640);
    assert.equal(check(), refused);
    fs.chmodSync(file, 0o600);
    fs.linkSync(file, file + ".link");
    assert.equal(check(), refused);
    fs.unlinkSync(file + ".link");
    assert.equal(check(), "history-checked");
    fs.unlinkSync(file);
    assert.equal(check(), refused);
    assert.equal(retain(), refused, "never backfill custody after recording the receipt");
    assert.equal(fs.existsSync(pending), false);
    assert.equal(fs.existsSync(file), false);
  };
}

for (const phase of ["skeleton", "fill", "custody"]) linux(phase === "custody"
  ? "F5 retains exact requests before sending and checks them against the receipt after restart"
  : `F5 stop reconciliation checks revoked ${phase} history against the enrolled receipt`, async t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { plan, run } = f;
  const context = { projectId: "proj", sessionId: "session", reviewRoundId: "round" };
  const parent = path.join(plan.storeParent, "stop-v1");
  const digest = createHash("sha256").update('{"projectId":"proj","reviewRoundId":"round","sessionId":"session"}').digest("hex");
  const dir = path.join(parent, digest);
  const source = path.join(plan.project, "plan.js");
  const capture = text => {
    fs.writeFileSync(source, text);
    const fd = fs.openSync(plan.project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); }
    finally { fs.closeSync(fd); }
  };
  const initial = capture("// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const final = capture("// SKEL[1] body\ncompleted\n// /SKEL[1]\n");
  const state = { ...context, protocolVersion: 2, phase: "skeleton", revision: 0, approvedVersion: null,
    approvedCaptureVersion: null, reviewVersion: initial.shapeVersion, captureVersion: initial.captureVersion };
  const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
    commandCap: 20, authorityCap: 10 };
  const key = Buffer.alloc(32, 7);
  let authority, captures;
  assert.equal(run("enroll", approve, layout => {
    captures = createCaptureStore(layout.captures);
    captures.put(initial);
    authority = createHumanAuthorityStore(layout.authority, { state, policy }, {
      captureStore: captures, observeUnderLock: () => initial, keyBytes: () => key,
    });
    return true;
  }), "history-checked");
  if (phase !== "skeleton") assert.equal(authority.verifyAndCommit({ action: "approve", code: deriveHumanCode(state, "approve", key),
    requestId: "approve" }).kind, "committed");
  const sent = {
    ...context, format: 1, generationSequence: 1, finalCaptureVersion: final.captureVersion,
    bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[123]", sinceTicks: 100,
    outer: { pid: 40, startTime: "101" }, init: { pid: 41, startTime: "102" },
    members: [{ role: "init", pid: 41, startTime: "102" }, { role: "worker", pid: 42, startTime: "103" }],
    wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"],
    namespaceScanEmpty: true, provedAtBootNs: 987654321, stopKind: "finalization-graceful",
  };
  const refused = "history-reconciliation-required";
  const wire = receipt => Buffer.from(JSON.stringify({ format: 1, operation: "recordStopReceipt", receipt }));
  const check = (pin, body = sent) => checkProtectedStopReceipt(plan, pin, wire(body));
  fs.mkdirSync(parent, { mode: 0o700 });
  const store = createStrictStopReceiptStore(dir, context);
  const { instanceId } = store.readInstanceIdentity();
  captures.put(final);
  store.registerGeneration(1);
  if (phase === "custody") {
    assert.equal(authority.endSession({ requestId: "end" }).kind, "admissions-revoked");
    const checkCustody = exerciseCustody(t, plan, context, instanceId, sent, wire);
    const pins = { ...context, generationSequence: 1, instanceId,
      requestSha256: createHash("sha256").update(wire(sent)).digest("hex") };
    const frame = Buffer.from(JSON.stringify({ plan, pins }));
    const chunks = [frame.subarray(0, 7), frame.subarray(7)];
    assert.equal(await receiveStopHistoryCheck(chunks), refused, "missing receipt");
    store.recordStopReceipt(sent);
    assert.equal(await receiveStopHistoryCheck(chunks), "history-checked");
    const padded = padding => Buffer.from(JSON.stringify({ plan: { ...plan, padding }, pins }));
    const full = padded("x".repeat(41 * 1024 - padded("").length));
    assert.equal(full.length, 41 * 1024);
    assert.equal(await receiveStopHistoryCheck([full]), "history-checked");
    assert.equal(await receiveStopHistoryCheck([full, Buffer.from("x")]), "history-refused");
    const probe = fileURLToPath(new URL("./live/strict-stop-check-roundtrip.py", import.meta.url));
    const result = spawnSync("/usr/bin/python3", ["-I", probe, process.execPath], {
      env: {}, encoding: "utf8", input: JSON.stringify([plan, pins, dir]), timeout: 30_000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    for (const invalid of [[frame, frame], [frame, Buffer.from(" ")], [frame.toString()],
      [Buffer.concat([Buffer.from('{"pins":{},'), frame.subarray(1)])], [frame, Buffer.alloc(41 * 1024)]]) {
      assert.equal(await receiveStopHistoryCheck(invalid), "history-refused");
    }
    checkCustody();
    assert.equal(await receiveStopHistoryCheck(chunks), refused, "missing request");
    return;
  }
  store.recordStopReceipt(sent);
  assert.equal(check(instanceId), refused, "live admissions");
  assert.equal(authority.endSession({ requestId: "end" }).kind, "admissions-revoked");
  if (phase === "skeleton") {
    assert.equal(check(instanceId), refused, "revocation alone cannot settle a fill receipt");
    return;
  }
  const record = path.join(f.root, "authority-v1", "human-authority.json");
  const blob = path.join(captures.directory, final.captureVersion + ".json");
  const evidence = path.join(dir, "stop-evidence.json");
  checkLockedReads(t, () => check(instanceId), record, blob, evidence);
  const request = wire(sent);
  for (const invalid of [sent, request.toString(), Buffer.from(JSON.stringify(sent)),
    Buffer.from(request.toString().replace("recordStopReceipt", "retireGeneration")),
    Buffer.from(request.toString().replace('"format":1', '"format":2,"format":1')),
    Buffer.concat([request, request]), request.subarray(0, -1)]) {
    assert.equal(checkProtectedStopReceipt(plan, instanceId, invalid), "history-refused");
  }
  assert.equal(check("a".repeat(64)), refused);
  assert.equal(check(undefined), "history-refused");
  assert.equal(check(instanceId, { ...sent, provedAtBootNs: 987654322 }), refused, "different proof");
  assert.equal(check(instanceId, { ...sent, sessionId: "../" }), "history-refused");
  for (const field of Object.keys(context)) {
    const other = { ...context, [field]: "other" };
    const otherName = createHash("sha256").update(JSON.stringify(other, Object.keys(other).sort())).digest("hex");
    const otherStore = createStrictStopReceiptStore(path.join(parent, otherName), other);
    otherStore.registerGeneration(1);
    otherStore.recordStopReceipt({ ...sent, ...other });
    assert.equal(check(otherStore.readInstanceIdentity().instanceId, { ...sent, ...other }), refused, field);
  }
  const saved = fs.readFileSync(evidence);
  const legacy = JSON.parse(saved);
  delete legacy.enrollmentNonce;
  legacy.format = 1;
  fs.writeFileSync(evidence, JSON.stringify(legacy) + "\n");
  try {
    assert.equal(store.readInstanceIdentity().instanceId, null);
    assert.equal(check(instanceId), refused, "a legacy store cannot establish enrollment");
  } finally { fs.writeFileSync(evidence, saved); }
  for (const location of [dir, parent]) {
    fs.chmodSync(location, 0o750);
    assert.equal(check(instanceId), refused);
    fs.chmodSync(location, 0o700);
  }
  fs.writeFileSync(blob, "{}");
  assert.equal(check(instanceId), refused, "corrupt final capture");
  fs.unlinkSync(blob);
  assert.equal(check(instanceId), refused, "missing final capture");
  assert.equal(fs.existsSync(blob), false);
  captures.put(final);
  const held = path.join(dir, ".stop-lock");
  fs.mkdirSync(held, { mode: 0o700 });
  assert.equal(check(instanceId), refused);
  fs.rmdirSync(held);
  assert.equal(check(instanceId), "history-checked");
  // Leave history on the approved mount and change only the sibling's
  // descriptor mount ID during F5 verification.
  const readFile = fs.readFileSync;
  const mount = t.mock.method(fs, "readFileSync", (name, ...args) => {
    const fd = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(name)?.[1];
    if (fd && fs.readlinkSync("/proc/self/fd/" + fd) === parent) return "mnt_id: 99999999\n";
    return readFile(name, ...args);
  });
  try { assert.equal(check(instanceId), refused); }
  finally { mount.mock.restore(); }
  // Move the original round back unchanged beneath a replacement parent.
  const moved = parent + "-moved";
  const sync = fs.fsyncSync;
  const swap = t.mock.method(fs, "fsyncSync", fd => {
    const result = sync(fd);
    if (fs.readlinkSync("/proc/self/fd/" + fd) === record) {
      fs.renameSync(parent, moved);
      fs.mkdirSync(parent, { mode: 0o700 });
      fs.renameSync(path.join(moved, digest), dir);
    }
    return result;
  });
  try { assert.equal(check(instanceId), refused); }
  finally { swap.mock.restore(); }
  assert.ok(fs.existsSync(moved));
  assert.equal(check(instanceId), "history-checked");
  // A replacement with byte-identical files still changes the pinned directory.
  let replaced = false;
  const hook = t.mock.method(fs, "fsyncSync", fd => {
    const result = sync(fd);
    if (!replaced && fs.readlinkSync("/proc/self/fd/" + fd) === path.join(f.root, "authority-v1", "human-authority.json")) {
      replaced = true;
      fs.renameSync(dir, path.join(parent, "original"));
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.copyFileSync(path.join(parent, "original", "stop-evidence.json"), path.join(dir, "stop-evidence.json"));
    }
    return result;
  });
  try { assert.equal(check(instanceId), refused); }
  finally { hook.mock.restore(); }
  assert.ok(replaced);
  assert.equal(check(instanceId), "history-checked");
  fs.renameSync(dir, path.join(parent, "old"));
  assert.equal(check(instanceId), refused);
  assert.equal(fs.existsSync(dir), false, "no replacement enrollment");
  const replacement = createStrictStopReceiptStore(dir, context);
  const newId = replacement.readInstanceIdentity().instanceId;
  assert.equal(check(newId), refused, "empty store");
  replacement.registerGeneration(1);
  replacement.recordStopReceipt(sent);
  assert.equal(check(instanceId), refused, "same receipt under a different enrollment");
  assert.equal(check(newId), "history-checked");
  replacement.registerGeneration(2);
  assert.equal(check(newId), refused, "newer generation");
});

linux("F5 enroll checks the displayed candidate before creation and on every reopen", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { state, run, root, file, plan } = f;
  for (const prompt of [undefined, () => true, () => "approve", () => Promise.resolve(true)]) {
    assert.equal(run("enroll", prompt), "approval-declined");
  }
  assert.equal(run("enroll", text => {
    state.source = state.observed = "/dev/new";
    return approve(text);
  }), "history-refused");
  assert.equal(fs.existsSync(root), false);
  plan.agentHome = plan.scratch;
  assert.equal(run("enroll", approve), "history-refused");
  assert.equal(fs.existsSync(root), false);
  plan.agentHome = "fresh-tmpfs";
  assert.equal(run("enroll", approve), "history-checked");
  plan.agentHome = plan.scratch;
  assert.equal(run("reopen"), "history-refused");
  assert.equal(state.uses, 1);
  plan.agentHome = "fresh-tmpfs";
  assert.equal(run("enroll", approve), "history-refused");
  assert.equal(run("reopen"), "history-checked");
  state.source = state.observed = "/dev/changed";
  assert.equal(run("reopen", approve), "approval-change-required");
  assert.equal(run("rotate", () => "no"), "approval-declined");
  const authority = path.join(root, "authority-v1");
  assert.equal(run("rotate", text => {
    fs.chmodSync(authority, 0o755);
    return approve(text);
  }), "history-refused");
  assert.equal(state.uses, 2, "changed private layout must refuse before store use");
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 1);
  fs.chmodSync(authority, 0o700);
  let message;
  assert.equal(run("rotate", text => { message = text; return approve(text); }), "history-checked");
  assert.ok(message.includes("/dev/new") && message.includes("/dev/changed"));
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 2);
  assert.equal(run("reopen"), "history-checked");
  assert.equal(state.uses, 4);
  fs.unlinkSync(file);
  assert.equal(run("reopen"), "history-refused");
  assert.equal(run("rotate", approve), "history-refused");
  assert.equal(run("enroll", approve), "history-refused");
  assert.equal(state.uses, 4);
});

linux("F5 rotation pins both stores and displays both complete digests", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { state, run, root, file } = f;
  const initial = candidate(state.source);
  let first;
  assert.equal(run("enroll", text => { first = text; return approve(text); }), "history-checked");
  assert.ok(first.includes("SHA-256 " + initial.sha256 + "\n"));
  assert.equal(run("rotate", approve), "history-refused");
  state.source = state.observed = "/dev/different";
  for (const leaf of ["authority-v1", "captures-v1"]) {
    const dir = path.join(root, leaf), saved = path.join(path.dirname(root), leaf);
    let message;
    assert.equal(run("rotate", text => {
      message = text;
      // Keep the replacement private and the root layout exact. Only
      // identity distinguishes the replacement from the original store.
      fs.renameSync(dir, saved);
      fs.mkdirSync(dir, { mode: 0o700 });
      return approve(text);
    }), "history-refused");
    assert.ok(message.includes("SHA-256 " + initial.sha256 + "\n"));
    assert.ok(message.includes("SHA-256 " + candidate(state.source).sha256 + "\n"));
    assert.equal(JSON.parse(fs.readFileSync(file)).revision, 1);
    assert.equal(state.uses, 1);
    fs.rmdirSync(dir);
    fs.renameSync(saved, dir);
    state.source = state.observed = "/dev/test";
    assert.equal(run("reopen", undefined, () => {
      fs.renameSync(dir, saved);
      fs.mkdirSync(dir, { mode: 0o700 });
      return true;
    }), "history-reconciliation-required");
    fs.rmdirSync(dir);
    fs.renameSync(saved, dir);
    state.source = state.observed = "/dev/different";
  }
});

linux("F5 rejects stale but well-formed approvals during consent and after use", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { state, run, file } = f;
  assert.equal(run("enroll", approve), "history-checked");
  const original = fs.readFileSync(file);
  const change = fields => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), ...fields }) + "\n");
  state.source = state.observed = "/dev/new";
  for (const fields of [{ revision: 2 }, candidate("/dev/other")]) {
    assert.equal(run("rotate", text => {
      change(fields);
      return approve(text);
    }), "history-refused");
    assert.equal(state.uses, 1);
    fs.writeFileSync(file, original);
  }
  state.source = state.observed = "/dev/test";
  for (const fields of [{ revision: 2 }, candidate("/dev/other")]) {
    assert.equal(run("reopen", undefined, () => {
      change(fields);
      return true;
    }), "history-reconciliation-required");
    fs.writeFileSync(file, original);
  }
  assert.equal(run("reopen", undefined, () => "ok"), "history-reconciliation-required");
});

linux("F5 rechecks the mount between receipt publication and store use", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { state, run, file } = f;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === file) state.observed = "/dev/replaced";
  });
  assert.equal(run("enroll", approve), "history-reconciliation-required");
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 1);
  assert.equal(state.uses, 0);
});

linux("F5 refuses before prompting on a mismatch and reports failed lock release", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { state, run } = f;
  state.observed = "/dev/unexpected";
  let prompts = 0;
  assert.equal(run("enroll", text => { prompts++; return approve(text); }), "history-refused");
  assert.equal(prompts, 0);
  state.observed = state.source;
  assert.equal(run("enroll", approve), "history-checked");
  state.source = state.observed = "/dev/new";
  const mkdir = fs.mkdirSync;
  const change = t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    const result = mkdir(dir, ...args);
    if (dir === path.join(f.root, "mount-policy-v1", ".approval-lock")) state.observed = "/dev/replaced";
    return result;
  });
  try {
    assert.equal(run("rotate", text => { prompts++; return approve(text); }), "history-refused");
    assert.equal(prompts, 0, "check again after acquiring the lock and before prompting");
  } finally { change.mock.restore(); }
  state.source = state.observed = "/dev/test";
  const remove = fs.rmdirSync;
  const failure = t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === path.join(f.root, "mount-policy-v1", ".approval-lock")) throw Error("private failure");
    return remove(dir, ...args);
  });
  try { assert.equal(run("reopen"), "history-reconciliation-required"); }
  finally { failure.mock.restore(); }
});

linux("F5 trusted prompt escapes controls and changed evidence stops the operation", t => {
  const f = operatorFixture(t);
  if (!f) return;
  const { state, run, file } = f;
  state.source = state.observed = "/dev/disk\x1b[2J\u202e";
  let shown;
  assert.equal(run("enroll", text => { shown = text; return approve(text); }), "history-checked");
  assert.match(shown, /disk\\u001b\[2J\\u202e/);
  assert.doesNotMatch(shown, /[^\n -~]/);
  state.source = state.observed = "/dev/b";
  assert.equal(run("rotate", text => {
    state.source = state.observed = "/dev/c";
    return approve(text);
  }), "history-refused");
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 1);
  assert.equal(run("rotate", approve, () => {
    state.observed = "/dev/unexpected";
    return true;
  }), "history-reconciliation-required");
  assert.equal(run("reopen"), "history-refused");
  state.observed = state.source;
  assert.equal(run("reopen"), "history-checked");
  assert.equal(run("reopen", undefined, () => {
    fs.writeFileSync(file, "{}");
    return true;
  }), "history-reconciliation-required");
  assert.equal(run("reopen"), "history-refused");
  assert.equal(state.uses, 2);
});

linux("F5 offline provisioning rehearsal preserves approval across failed replacement and rollback", t => {
  const directory = base(t), policy = path.join(directory, "store-mount.json");
  const f = operatorFixture(t, policy);
  if (!f) return;
  const { state, root, file, run } = f;
  const old = "/dev/test", next = "/dev/replacement";
  const revision = () => JSON.parse(fs.readFileSync(file)).revision;
  const install = (source, { mode = 0o440, interrupt = false } = {}) => {
    const staged = path.join(directory, "new-policy");
    const bytes = JSON.stringify({ mountPoint: "/", type: "ext4", source }) + "\n";
    const fd = fs.openSync(staged, "wx", mode);
    try {
      fs.fchmodSync(fd, mode); // Test the requested mode even under a private umask.
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    }
    finally { fs.closeSync(fd); }
    if (interrupt) return;
    fs.renameSync(staged, policy);
    const parent = fs.openSync(directory, fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  };
  assert.equal(run("enroll", approve), "history-refused");
  install(old, { mode: 0o644 });
  assert.equal(run("enroll", approve), "history-refused");
  assert.equal(fs.existsSync(root), false);
  install(old);
  assert.equal(run("enroll", approve), "history-checked");
  assert.equal(revision(), 1);
  install(next, { interrupt: true });
  assert.equal(run("reopen"), "history-checked");
  fs.unlinkSync(path.join(directory, "new-policy"));
  install(next);
  assert.equal(run("rotate", approve), "history-refused", "operator file and mount disagree");
  state.observed = next;
  assert.equal(run("reopen"), "approval-change-required");
  assert.equal(run("rotate", () => "cancel"), "approval-declined");
  assert.equal(revision(), 1);
  install(old);
  state.observed = old;
  assert.equal(run("reopen"), "history-checked", "old approval was never replaced");
  install(next);
  state.observed = next;
  assert.equal(run("rotate", approve), "history-checked");
  assert.equal(revision(), 2);
  install(old);
  state.observed = old;
  assert.equal(run("reopen"), "approval-change-required", "old bytes are not a rollback grant");
  assert.equal(run("rotate", approve), "history-checked");
  assert.equal(revision(), 3);
  assert.equal(run("reopen"), "history-checked");
  assert.equal(state.uses, 6);
});

function layout(root) {
  const made = prepareDurableHistory(root, { firstEnrollment: true });
  for (const dir of [made.authority, made.captures]) fs.mkdirSync(dir, { mode: 0o700 });
  return made;
}

linux("first enrollment reserves absent leaves for the real stores, then reopens", (t) => {
  const dir = base(t);
  const root = path.join(dir, "history");
  const made = prepareDurableHistory(root, { firstEnrollment: true });
  assert.equal(made.root, root);
  assert.equal(fs.lstatSync(root).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.throws(() => prepareDurableHistory(root), refusal("durable-history-incomplete"));
  const candidate = path.join(dir, "candidate");
  fs.mkdirSync(candidate, { mode: 0o700 });
  fs.writeFileSync(path.join(candidate, "plan.js"), "// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const fd = fs.openSync(candidate, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let capture;
  try { capture = captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); }
  finally { fs.closeSync(fd); }
  const captureStore = createCaptureStore(made.captures);
  captureStore.put(capture);
  assert.throws(() => prepareDurableHistory(root), refusal("durable-history-incomplete"));
  assert.equal(fs.existsSync(made.authority), false);
  const context = { projectId: "directories", sessionId: "fixture" };
  const state = {
    ...context, protocolVersion: 2, reviewRoundId: "initial", phase: "skeleton", revision: 0,
    reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
    approvedVersion: null, approvedCaptureVersion: null,
  };
  const policy = {
    policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
    commandCap: 20, authorityCap: 10,
  };
  const observeUnderLock = () => { throw Error("unexpected observation"); };
  createHumanAuthorityStore(made.authority, { state, policy }, { captureStore, observeUnderLock });
  const before = fs.readdirSync(root).sort();
  const reopened = prepareDurableHistory(root);
  assert.deepEqual(reopened, made);
  const authority = openHumanAuthorityStore(reopened.authority, context, {
    captureStore: openCaptureStore(reopened.captures), observeUnderLock,
  });
  assert.equal(authority.state().captureVersion, capture.captureVersion);
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

linux("first enrollment refuses an existing root, including a dangling symlink", (t) => {
  const dir = base(t);
  const root = path.join(dir, "history");
  fs.mkdirSync(root, { mode: 0o700 });
  assert.throws(() => prepareDurableHistory(root, { firstEnrollment: true }), refusal("durable-history-exists"));
  const link = path.join(dir, "link");
  fs.symlinkSync(path.join(dir, "nowhere"), link);
  assert.throws(() => prepareDurableHistory(link, { firstEnrollment: true }), refusal("durable-history-exists"));
});

linux("reopen refuses missing, incomplete, symlinked, foreign-mode or non-private history and never creates it", (t) => {
  const dir = base(t);
  const missing = path.join(dir, "missing");
  assert.throws(() => prepareDurableHistory(missing), refusal("missing-directory"));
  assert.equal(fs.existsSync(missing), false, "reopen never creates");

  const incomplete = path.join(dir, "incomplete");
  fs.mkdirSync(incomplete, { mode: 0o700 });
  fs.mkdirSync(path.join(incomplete, "authority"), { mode: 0o700 });
  assert.throws(() => prepareDurableHistory(incomplete), refusal("durable-history-incomplete"));
  assert.equal(fs.existsSync(path.join(incomplete, "captures")), false);

  const real = path.join(dir, "real");
  layout(real);
  const linked = path.join(dir, "linked");
  fs.symlinkSync(real, linked);
  assert.throws(() => prepareDurableHistory(linked), refusal("not-a-directory"));

  fs.chmodSync(real, 0o750);
  assert.throws(() => prepareDurableHistory(real), refusal("not-private"));
  fs.chmodSync(real, 0o700);
  fs.chmodSync(path.join(real, "captures"), 0o770);
  assert.throws(() => prepareDurableHistory(real), refusal("not-private"));
});

linux("an unsafe ancestor refuses", (t) => {
  const dir = base(t);
  const open = path.join(dir, "open");
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777); // world-writable, not sticky
  assert.throws(() => prepareDurableHistory(path.join(open, "history"), { firstEnrollment: true }), refusal("unsafe-ancestor"));
  assert.throws(() => createScratch(path.join(open, "scratch")), refusal("unsafe-ancestor"));
  const viaLink = path.join(dir, "via");
  fs.symlinkSync(dir, viaLink);
  assert.throws(() => prepareDurableHistory(path.join(viaLink, "history"), { firstEnrollment: true }), refusal("unsafe-ancestor"));
});

plainTest("F3 refuses /mnt scratch before touching the filesystem", { skip: process.platform !== "linux" }, (t) => {
  const lookup = t.mock.method(fs, "lstatSync", () => assert.fail("unexpected scratch lookup"));
  for (const name of ["/mnt", "/mnt/c/stage", "/mnt/other/stage"]) {
    assert.throws(() => createScratch(name, { statfs: () => ({ type: FILESYSTEM_TYPES.ext }) }),
      refusal("workspace-mount-refused"));
  }
  assert.equal(lookup.mock.callCount(), 0);
});

linux("filesystem allowlist: durable refuses tmpfs and 9p; scratch accepts tmpfs but refuses 9p", (t) => {
  const dir = base(t);
  const as = (type) => ({ statfs: () => ({ type }) });
  assert.throws(() => prepareDurableHistory(path.join(dir, "h1"), { firstEnrollment: true, ...as(FILESYSTEM_TYPES.tmpfs) }),
    refusal("filesystem-not-allowed"));
  assert.throws(() => prepareDurableHistory(path.join(dir, "h2"), { firstEnrollment: true, ...as(0x01021997) }),
    refusal("filesystem-not-allowed"));
  assert.equal(fs.existsSync(path.join(dir, "h1")), false);
  const tmp = createScratch(path.join(dir, "s1"), as(FILESYSTEM_TYPES.tmpfs));
  assert.deepEqual(tmp.remove({ writersStopped: true }), { removed: true });
  assert.throws(() => createScratch(path.join(dir, "s2"), as(0x01021997)), refusal("filesystem-not-allowed"));
  assert.throws(() => prepareDurableHistory(path.join(dir, "h3"), { statfs: () => { throw new Error("nope"); } }),
    refusal("filesystem-unknown"));
});

linux("scratch is created fresh, refuses an existing path or dangling symlink, and must not overlap durable history", (t) => {
  const dir = base(t);
  const durable = prepareDurableHistory(path.join(dir, "history"), { firstEnrollment: true });
  const s = createScratch(path.join(dir, "scratch"), { durable });
  assert.equal(fs.lstatSync(s.path).mode & 0o777, 0o700);
  assert.throws(() => createScratch(path.join(dir, "scratch")), refusal("scratch-exists"));
  const dangling = path.join(dir, "dangling");
  fs.symlinkSync(path.join(dir, "gone"), dangling);
  assert.throws(() => createScratch(dangling), refusal("scratch-exists"));
  assert.throws(() => createScratch(path.join(durable.root, "scratch"), { durable }), refusal("scratch-overlaps-durable"));
  assert.throws(() => createScratch(dir, { durable }), refusal("scratch-overlaps-durable"));
});

linux("scratch removal removes only that scratch and never durable history; a swapped path is retained", (t) => {
  const dir = base(t);
  const durable = layout(path.join(dir, "history"));
  fs.writeFileSync(path.join(durable.captures, "blob"), "keep");
  const s = createScratch(path.join(dir, "scratch"), { durable });
  fs.mkdirSync(path.join(s.path, "nested"));
  fs.writeFileSync(path.join(s.path, "nested", "f"), "x");
  assert.deepEqual(s.remove({ writersStopped: true }), { removed: true });
  assert.equal(fs.existsSync(s.path), false);
  assert.equal(fs.readFileSync(path.join(durable.captures, "blob"), "utf8"), "keep");
  assert.deepEqual(s.remove({ writersStopped: true }), { removed: true }, "idempotent once removed");

  // Swap the scratch for a symlink to durable history: removal must refuse and retain.
  const s2 = createScratch(path.join(dir, "scratch2"), { durable });
  fs.rmdirSync(s2.path);
  fs.symlinkSync(durable.root, s2.path);
  const swapped = s2.remove({ writersStopped: true });
  assert.equal(swapped.removed, false);
  assert.equal(swapped.reason, "scratch-replaced");
  assert.equal(fs.readFileSync(path.join(durable.captures, "blob"), "utf8"), "keep");

  s2.retain();

  // Replace with a different directory at the same path: also refused (the
  // held handle pins the original inode, so its number can't be reused).
  const s3 = createScratch(path.join(dir, "scratch3"));
  fs.rmdirSync(s3.path);
  fs.mkdirSync(s3.path, { mode: 0o700 });
  assert.equal(s3.remove({ writersStopped: true }).reason, "scratch-replaced");
  s3.retain();
});

linux("invalid paths and options refuse before touching the filesystem", (t) => {
  const dir = base(t);
  for (const bad of ["", "relative/path", "/a\0b", 42, null]) {
    assert.throws(() => prepareDurableHistory(bad), refusal("invalid-path"));
    assert.throws(() => createScratch(bad), refusal("invalid-path"));
  }
  assert.throws(() => prepareDurableHistory(dir + "/a/../b"), refusal("non-canonical-path"));
  assert.throws(() => prepareDurableHistory(dir + "//b"), refusal("non-canonical-path"));
  assert.throws(() => prepareDurableHistory(path.join(dir, "h"), { firstEnrollment: "yes" }), refusal("invalid-options"));
  assert.throws(() => createScratch(path.join(dir, "s"), { durable: {} }), refusal("invalid-options"));
  assert.equal(fs.existsSync(path.join(dir, "h")), false);
});

test("unsupported platform refuses", { skip: process.platform === "linux" }, () => {
  assert.throws(() => prepareDurableHistory("/x"), refusal("unsupported-platform"));
});

linux("removal requires stopped writers, refuses after retain, and never follows a link inside scratch", (t) => {
  const dir = base(t);
  const durable = layout(path.join(dir, "history"));
  fs.writeFileSync(path.join(durable.captures, "blob"), "keep");
  const s = createScratch(path.join(dir, "scratch"), { durable });
  assert.deepEqual(s.remove(), { removed: false, retained: s.path, reason: "writers-not-stopped" });
  fs.symlinkSync(durable.root, path.join(s.path, "link-to-history"));
  fs.mkdirSync(path.join(s.path, "sub"));
  fs.symlinkSync(durable.captures, path.join(s.path, "sub", "deep-link"));
  assert.deepEqual(s.remove({ writersStopped: true }), { removed: true });
  assert.equal(fs.readFileSync(path.join(durable.captures, "blob"), "utf8"), "keep", "links were unlinked, not followed");
  const kept = createScratch(path.join(dir, "kept"));
  assert.equal(kept.retain().reason, "retained");
  assert.deepEqual(kept.remove({ writersStopped: true }), { removed: false, retained: kept.path, reason: "released" });
  assert.equal(fs.existsSync(kept.path), true);
});

linux("reopen requires exactly the layout, no symlinked or extra entries, all on one filesystem", (t) => {
  const dir = base(t);
  const root = path.join(dir, "history");
  layout(root);
  fs.symlinkSync("/etc", path.join(root, "extra"));
  assert.throws(() => prepareDurableHistory(root), refusal("durable-history-unexpected-entry"));
  fs.unlinkSync(path.join(root, "extra"));
  fs.writeFileSync(path.join(root, "junk"), "x");
  assert.throws(() => prepareDurableHistory(root), refusal("durable-history-unexpected-entry"));
  fs.unlinkSync(path.join(root, "junk"));
  const other = path.join(dir, "other-captures");
  fs.mkdirSync(other, { mode: 0o700 });
  fs.rmdirSync(path.join(root, "captures"));
  fs.symlinkSync(other, path.join(root, "captures"));
  assert.throws(() => prepareDurableHistory(root), refusal("not-a-directory"));
  fs.unlinkSync(path.join(root, "captures"));
  fs.mkdirSync(path.join(root, "captures"), { mode: 0o700 });
  // A subdirectory on a different filesystem type (as a bind or network mount would be).
  const mixed = (p) => ({ type: p.endsWith("captures") ? 0x6969 : FILESYSTEM_TYPES.ext });
  assert.throws(() => prepareDurableHistory(root, { statfs: mixed }), refusal("filesystem-not-allowed"));
  assert.equal(prepareDurableHistory(root).root, root);
});

linux("validation failure after root creation retains it and refuses automatic enrollment", (t) => {
  const root = path.join(base(t), "history");
  const statfs = (p) => ({ type: p === root ? FILESYSTEM_TYPES.tmpfs : FILESYSTEM_TYPES.ext });
  assert.throws(() => prepareDurableHistory(root, { firstEnrollment: true, statfs }), refusal("filesystem-not-allowed"));
  assert.deepEqual(fs.readdirSync(root), []);
  assert.throws(() => prepareDurableHistory(root, { firstEnrollment: true }), refusal("durable-history-exists"));
  assert.throws(() => prepareDurableHistory(root), refusal("durable-history-incomplete"));
});

linux("scratch filesystem is checked on the created directory too, and a refusal leaves nothing behind", (t) => {
  const dir = base(t);
  const parentOkChildBad = (p) => ({ type: p.endsWith("scratch") ? 0x01021997 : FILESYSTEM_TYPES.ext });
  assert.throws(() => createScratch(path.join(dir, "scratch"), { statfs: parentOkChildBad }), refusal("filesystem-not-allowed"));
  assert.equal(fs.existsSync(path.join(dir, "scratch")), false, "the refused scratch was removed");
});

linux("scratch validation retains a replacement at the original pathname", (t) => {
  const dir = base(t);
  const scratch = path.join(dir, "scratch");
  const displaced = path.join(dir, "displaced");
  const statfs = (p) => {
    if (p !== scratch) return { type: FILESYSTEM_TYPES.ext };
    fs.renameSync(scratch, displaced);
    fs.mkdirSync(scratch, { mode: 0o700 });
    return { type: 0x01021997 };
  };
  assert.throws(() => createScratch(scratch, { statfs }), refusal("filesystem-not-allowed"));
  assert.equal(fs.lstatSync(scratch).isDirectory(), true);
  assert.equal(fs.lstatSync(displaced).isDirectory(), true);
});
