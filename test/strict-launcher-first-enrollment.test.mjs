import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { storeRoot, storeTest } from "./ext4-store-root.mjs";
import { mockOperatorMetadata } from "./fixtures/strict-operator-metadata.mjs";
import { enrollFirstSkeleton } from "../lib/strict-launcher-first-enrollment.mjs";
import { openLauncherEnrollment } from "../lib/strict-launcher-enrollment.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { reopenSelectedHistory } from "../lib/strict-protected-history.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { enumerateStrictManifest } from "../lib/strict-enumeration.mjs";

const test = (name, run) => storeTest(name, {
  skip: process.platform !== "linux" || !process.geteuid?.() || !process.getegid?.(),
}, run);
const confirm = message => /Type (approve [a-f0-9]{12}) to confirm/.exec(message)[1];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "strict-first-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function mkdir(name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  }
  const project = mkdir("project"), storeParent = mkdir("store"), scratch = mkdir("scratch");
  fs.writeFileSync(path.join(project, "plan.js"), "// SKEL[1] step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const projectFd = fs.openSync(project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  t.after(() => fs.closeSync(projectFd));
  const operator = mockOperatorMetadata(t.mock, storeParent);
  t.after(operator.check);
  const plan = { project, storeParent, scratch, agentHome: "fresh-tmpfs", writableBinds: [scratch] };
  const input = { plan, projectFd, enrollmentIndex: mkdir("index"), projectId: "p", sessionId: "s",
    reviewRoundId: "r", policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2,
      sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } };
  const index = openLauncherEnrollment(input.enrollmentIndex, input.projectId);
  return { input, index, plan, history: path.join(storeParent, "history-v1") };
}

test("first enrollment reserves before history, pins before install and closes only after verified reopen", t => {
  const { input, index, plan, history } = fixture(t);
  const stages = [];
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir === history || dir === path.join(history, "authority-v1")) {
      const { status, record } = index.read();
      stages.push([path.basename(dir), status, record?.pinnedSelection?.authorityInstanceId]);
    }
    return mkdir(dir, ...args);
  });
  assert.equal(enrollFirstSkeleton(input, message => {
    fs.writeFileSync(path.join(plan.project, "plan.js"), "// SKEL[1] updated\nreturn 1;\n// /SKEL[1]\n");
    return confirm(message);
  }), "enrolled");
  const { status, locked, record } = index.read();
  assert.equal(status, "closed");
  assert.equal(locked, false);
  const { selection, projectIdentity, storeParent } = record;
  assert.deepEqual(stages, [["history-v1", "enrolling", undefined],
    ["authority-v1", "enrolling", selection.authorityInstanceId]]);
  assert.equal(selection.phase, "skeleton");
  assert.equal(selection.revision, 0);
  const captured = captureStrictManifest(input.projectFd, enumerateStrictManifest(input.projectFd).manifest);
  assert.equal(selection.captureVersion, captured.captureVersion);
  assert.equal(reopenSelectedHistory(plan, selection).status, "history-checked");
  assert.equal(enrollFirstSkeleton(input, confirm), "enrollment-unavailable");
  const lease = index.take({ selection, projectIdentity, storeParent });
  assert.equal(index.check(lease), true);
  assert.equal(index.close(lease, selection), true);
});

for (const [write, stage] of [[1, "begin"], [2, "pin"], [3, "finish"]]) {
  test(`lost ${stage} rename acknowledgement requires reconciliation even when the new record is visible`, t => {
    const { input, index, history } = fixture(t);
    const rename = fs.renameSync;
    let replacements = 0;
    t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (path.dirname(to) === input.enrollmentIndex && ++replacements === write) throw Error("unknown");
    });
    assert.equal(enrollFirstSkeleton(input, confirm), "history-reconciliation-required");
    const seen = index.read();
    assert.equal(seen.locked, true);
    assert.equal(seen.status, stage === "finish" ? "closed" : "enrolling");
    assert.equal(Object.hasOwn(seen.record, "pinnedSelection"), stage === "pin");
    assert.equal(fs.existsSync(history), stage !== "begin");
    assert.equal(enrollFirstSkeleton(input, confirm), "enrollment-unavailable");
    assert.equal(replacements, write);
  });
}

test("a failed finish release still requires reconciliation after the lock disappears", t => {
  const { input, index } = fixture(t);
  const remove = fs.rmdirSync;
  let releases = 0;
  const release = t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    remove(dir, ...args);
    if (typeof dir === "string" && path.dirname(dir) === input.enrollmentIndex && ++releases === 3) throw Error("release");
  });
  assert.equal(enrollFirstSkeleton(input, confirm), "history-reconciliation-required");
  release.mock.restore();
  assert.equal(index.read().status, "closed");
  assert.equal(index.read().locked, false);
  assert.equal(enrollFirstSkeleton(input, confirm), "enrollment-unavailable");
});

test("decline, invalid policy, unrelated project handle and exposed index leave no attempt or history", t => {
  const { input, plan, index, history } = fixture(t);
  assert.equal(enrollFirstSkeleton(input, () => "no"), "approval-declined");
  assert.equal(enrollFirstSkeleton({ ...input, policy: {} }, confirm), "history-refused");
  assert.equal(enrollFirstSkeleton({ ...input, plan: { ...plan, project: plan.scratch } }, confirm), "history-refused");
  assert.equal(enrollFirstSkeleton({ ...input, plan: { ...plan, writableBinds: [input.enrollmentIndex] } }, confirm), "history-refused");
  assert.equal(enrollFirstSkeleton(input, message => {
    fs.renameSync(plan.project, plan.project + "-old");
    fs.mkdirSync(plan.project, { mode: 0o700 });
    return confirm(message);
  }), "history-refused");
  assert.deepEqual(index.read(), { status: "absent", record: null, locked: false });
  assert.equal(fs.existsSync(history), false);
});

for (const stage of ["before pin", "after pin", "during reopen"]) {
  test(`interrupted first enrollment ${stage} cannot start over or grant a lease`, t => {
    const { input, index, history } = fixture(t);
    const mkdir = fs.mkdirSync;
    let locks = 0;
    t.mock.method(fs, "mkdirSync", (dir, ...args) => {
      const authority = path.join(history, "authority-v1");
      if (dir === path.join(authority, ".authority-lock")) locks++;
      if ((stage === "before pin" && dir === history) ||
          (stage === "after pin" && dir === authority) ||
          (stage === "during reopen" && locks === 2)) throw Error("private host error");
      return mkdir(dir, ...args);
    });
    assert.equal(enrollFirstSkeleton(input, confirm), "history-reconciliation-required");
    const snapshot = index.read();
    assert.equal(snapshot.status, "enrolling");
    assert.equal(Object.hasOwn(snapshot.record, "pinnedSelection"), stage !== "before pin");
    assert.equal(enrollFirstSkeleton(input, confirm), "enrollment-unavailable");
    assert.deepEqual(index.read(), snapshot);
  });
}
