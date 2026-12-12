import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { createStrictOutputManifest, verifyStrictOutputTree } from "../lib/strict-output-manifest.mjs";
import { createStrictOutputStore, openStrictOutputStore } from "../lib/strict-output-store.mjs";
import { createStrictPublicationCoordinator, planStrictPublicationRecovery } from "../lib/strict-publication.mjs";

const project = "example-project";
const old = { projectId: project, publicationId: "pub-1", sequence: 1, outputVersion: "a".repeat(64) };
const next = { projectId: project, publicationId: "pub-2", sequence: 2, outputVersion: "b".repeat(64) };
const pending = { previous: old, next };
const plan = (current, completed, intent) => planStrictPublicationRecovery(project, { current, completed, pending: intent });

test("managed output identity verifies exact paths, modes and bytes under the fixed coverage policy", {
  skip: process.platform !== "linux",
}, t => {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-output-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "src");
  const file = path.join(src, "script.sh");
  const original = "#!/bin/sh\r\nexit 0\r\n";
  fs.mkdirSync(src, { mode: 0o700 });
  fs.writeFileSync(file, original);
  fs.chmodSync(file, 0o755);
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  t.after(() => fs.closeSync(fd));
  const capture = () => captureStrictManifest(fd, [{ path: "src/script.sh", mode: "whole" }]);
  const version = () => createStrictOutputManifest(capture(), STRICT_ENUMERATION_POLICY_IDENTITY);
  const expected = version();
  assert.equal(expected.manifest.files[0].byteLength, Buffer.byteLength(original));
  assert.deepEqual(verifyStrictOutputTree(fd, expected.outputVersion), expected);
  assert.throws(() => createStrictOutputManifest(capture(), "f".repeat(64)), /policy/);

  fs.writeFileSync(file, "#!/bin/sh\r\nexit 1\r\n");
  assert.equal(version().manifest.files[0].byteLength, expected.manifest.files[0].byteLength);
  assert.notEqual(version().outputVersion, expected.outputVersion);
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /does not match/);
  fs.writeFileSync(file, original);
  fs.chmodSync(file, 0o644);
  assert.notEqual(version().outputVersion, expected.outputVersion);
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /does not match/);
  fs.chmodSync(file, 0o664);
  assert.throws(version, /unsupported managed output file/);
  fs.chmodSync(file, 0o755);

  for (const directory of [root, src]) {
    for (const mode of [0o777, 0o755, 0o2700]) {
      fs.chmodSync(directory, mode);
      assert.equal(fs.statSync(directory).mode & 0o7777, mode);
      assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /ENUM_OUTPUT_DIRECTORY/);
    }
    fs.chmodSync(directory, 0o700);
  }
  fs.mkdirSync(path.join(root, "node_modules"), { mode: 0o700 });
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /excluded entries/);
  fs.rmdirSync(path.join(root, "node_modules"));
  fs.mkdirSync(path.join(root, ".GIT"), { mode: 0o700 });
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /ENUM_OUTPUT_GIT/);
  fs.rmdirSync(path.join(root, ".GIT"));
  const gitFile = path.join(src, ".Git");
  fs.writeFileSync(gitFile, "fixture metadata\n");
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /ENUM_OUTPUT_GIT/);
  assert.throws(() => createStrictOutputManifest(captureStrictManifest(fd, [{ path: "src/.Git", mode: "whole" }]),
    STRICT_ENUMERATION_POLICY_IDENTITY), /unsupported managed output file/);
  fs.unlinkSync(gitFile);
  fs.mkdirSync(path.join(root, "empty"), { mode: 0o700 });
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /does not match/);
  fs.rmdirSync(path.join(root, "empty"));
  fs.writeFileSync(path.join(root, "zz-extra.txt"), "unlisted file\n");
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /does not match/);
  fs.unlinkSync(path.join(root, "zz-extra.txt"));
  fs.renameSync(file, path.join(src, "other.sh"));
  assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /does not match/);
});

function outputStoreFixture(t, text = "#!/bin/sh\r\nexit 0\r\n") {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-output-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  fs.mkdirSync(source);
  fs.mkdirSync(path.join(source, "src"));
  const script = path.join(source, "src", "test.sh");
  fs.writeFileSync(script, text);
  fs.chmodSync(script, 0o755);
  const sourceFd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  let capture;
  try { capture = captureStrictManifest(sourceFd, [{ path: "src/test.sh", mode: "whole" }]); }
  finally { fs.closeSync(sourceFd); }
  const policy = STRICT_ENUMERATION_POLICY_IDENTITY;
  const expected = createStrictOutputManifest(capture, policy);
  const versions = path.join(root, "versions");
  const destination = path.join(versions, expected.outputVersion);
  const writer = createStrictOutputStore(versions);
  return { root, capture, policy, expected, versions, destination, writer, text };
}

test("managed output install durably stages once and verifies an existing version on retry", {
  skip: process.platform !== "linux",
}, t => {
  const { capture, policy, expected, versions, destination, writer, text } = outputStoreFixture(t);
  const interrupted = openStrictOutputStore(versions, {
    fsyncSync(fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (target.endsWith("/src/test.sh")) throw Error("file sync interrupted");
      fs.fsyncSync(fd);
    },
  });
  assert.throws(() => interrupted.put(capture, policy), /file sync interrupted/);
  assert.equal(fs.existsSync(destination), false);
  const abandoned = fs.readdirSync(versions);
  assert.equal(abandoned.length, 1);

  let installed = false;
  const trace = [];
  const lost = openStrictOutputStore(versions, {
    fsyncSync(fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (target.endsWith("/src/test.sh")) trace.push("file");
      if (target.endsWith(".tmp/src")) trace.push("nested");
      if (target.endsWith(".tmp")) trace.push("stage");
      if (installed && target === versions) throw Error("parent sync interrupted");
      fs.fsyncSync(fd);
    },
    renameSync(from, to) {
      assert.equal(to, destination);
      assert.deepEqual(trace, ["file", "nested", "stage"]);
      assert.throws(() => writer.get(expected.outputVersion), { code: "EEXIST" });
      fs.renameSync(from, to);
      installed = true;
    },
  });
  assert.throws(() => lost.put(capture, policy), /parent sync interrupted/);
  assert.equal(installed, true);
  const retained = openStrictOutputStore(versions, {
    renameSync() { assert.fail("an installed version must not be replaced"); },
  });
  assert.deepEqual(retained.get(expected.outputVersion), expected);
  assert.deepEqual(retained.put(capture, policy), expected);
  assert.deepEqual(fs.readdirSync(versions).sort(), [...abandoned, expected.outputVersion].sort());
  const installedFile = path.join(destination, "src", "test.sh");
  assert.equal(fs.readFileSync(installedFile, "utf8"), text);
  assert.equal(fs.statSync(installedFile).mode & 0o777, 0o755);
  fs.writeFileSync(installedFile, "damaged bytes\n");
  assert.throws(() => retained.put(capture, policy), /does not match/);
  assert.equal(fs.readFileSync(installedFile, "utf8"), "damaged bytes\n");
});

test("a final capture that fails stage verification leaves no installed version", {
  skip: process.platform !== "linux",
}, t => {
  const { capture, policy, destination, writer } = outputStoreFixture(t, "// SKEL[1] incomplete\n");
  assert.throws(() => writer.put(capture, policy), { code: "ENUM_MARKERS" });
  assert.equal(fs.existsSync(destination), false);
});

test("a symlink at the version path is refused even when its target is a verified tree", {
  skip: process.platform !== "linux",
}, t => {
  const { root, capture, policy, expected, destination, writer } = outputStoreFixture(t);
  const other = path.join(root, "other-versions");
  const otherStore = createStrictOutputStore(other);
  assert.deepEqual(otherStore.put(capture, policy), expected);
  const target = path.join(other, expected.outputVersion);
  fs.symlinkSync(target, destination, "dir");

  const refusedDirectory = error => ["ELOOP", "ENOTDIR"].includes(error.code);
  assert.throws(() => writer.get(expected.outputVersion), refusedDirectory);
  assert.throws(() => writer.put(capture, policy), refusedDirectory);
  assert.equal(fs.readlinkSync(destination), target);
  assert.deepEqual(otherStore.get(expected.outputVersion), expected);
});

plainTest("without an intent, only a pointer agreeing with durable completion settles", () => {
  assert.deepEqual(plan(null, null, null), { kind: "settled", current: null });
  assert.deepEqual(plan({ ...old }, old, null), { kind: "settled", current: old });
  assert.equal(plan(next, old, null).kind, "refused");
  assert.equal(plan(old, null, null).kind, "refused");
  assert.equal(plan(null, old, null).kind, "refused");
  assert.equal(plan(old, old, undefined).kind, "refused");
  const zero = { ...old, sequence: 0 };
  assert.equal(plan(zero, zero, null).kind, "refused");
});

plainTest("a pending intent plans exact replacement or completion without settling", () => {
  const replacement = plan({ ...old }, old, pending);
  assert.deepEqual(replacement, { kind: "replace-current", next });
  assert.deepEqual(plan({ ...next }, old, pending), { kind: "complete-current", next });
  assert.ok(Object.isFrozen(replacement.next));
  assert.notEqual(replacement.next, next);
});

plainTest("a first publication can recover before or after the first pointer write", () => {
  const first = { previous: null, next: old };
  assert.deepEqual(plan(null, null, first), { kind: "replace-current", next: old });
  assert.deepEqual(plan(old, null, first), { kind: "complete-current", next: old });
  assert.equal(plan(null, null, { ...first, next }).kind, "refused");
});

plainTest("absent, forged or divergent pointer state refuses a pending transition", () => {
  for (const current of [
    null, undefined, { ...old, sequence: 3 }, { ...old, outputVersion: next.outputVersion },
    { ...next, publicationId: "other" }, { ...next, projectId: "wrong-project" },
  ]) {
    assert.equal(plan(current, old, pending).kind, "refused");
  }
  assert.equal(plan(old, next, pending).kind, "refused");
});

plainTest("malformed or inconsistent journal projections fail closed", () => {
  for (const intent of [
    { next },
    { ...pending, extra: true },
    { ...pending, previous: { ...old, extra: true } },
    { ...pending, next: { ...next, outputVersion: "bad-digest" } },
    { ...pending, next: { ...next, publicationId: old.publicationId } },
    { ...pending, next: { ...next, sequence: 4 } },
  ]) {
    assert.equal(plan(old, old, intent).kind, "refused");
  }
  let read = false;
  const unreadable = { get next() { read = true; return next; }, previous: old };
  const accessor = { ...old, get outputVersion() { read = true; return old.outputVersion; } };
  assert.equal(plan(old, old, unreadable).kind, "refused");
  assert.equal(plan(accessor, old, null).kind, "refused");
  assert.equal(read, false);
});

function publicationFixture({ empty = false, noReplace = false, completedAs, refuseAt } = {}) {
  let coordinator;
  let locked = false;
  let state = empty ? { current: null, completed: null, pending: null }
    : { current: old, completed: old, pending: { previous: old, next } };
  let failAt;
  let verified = true;
  const observedDuringWrite = [];
  const syncAttempts = [];
  const writes = [];
  const fail = step => { if (failAt === step) throw new Error(step); };
  const transaction = {
    readState() { fail("read"); return state; },
    verifyEmpty() { return verified; },
    verifyVersion() { return verified; },
    verifyPending(pointer) { return pointer.publicationId === next.publicationId && verified; },
    replaceCurrent(pointer) {
      fail("replace");
      if (refuseAt === "replace") return false;
      writes.push("replace");
      if (!noReplace) state = { ...state, current: pointer };
      observedDuringWrite.push(coordinator.resolve().kind);
      return true;
    },
    syncCurrent(pointer) {
      syncAttempts.push(pointer.publicationId);
      assert.deepEqual(state.current, pointer);
      assert.ok(state.pending);
      fail("sync");
      if (refuseAt === "sync") return false;
      writes.push("sync");
      return true;
    },
    completePending(pointer) {
      fail("before-complete");
      if (refuseAt === "complete") return false;
      writes.push("complete");
      const finished = completedAs ?? pointer;
      state = { current: finished, completed: finished, pending: null };
      observedDuringWrite.push(coordinator.resolve().kind);
      fail("after-complete");
      return true;
    },
  };
  const storage = {
    withTransaction(action) {
      if (locked) throw new Error("storage busy");
      locked = true;
      try { return action(transaction); } finally { locked = false; }
    },
  };
  const reopen = () => { coordinator = createStrictPublicationCoordinator(project, storage); return coordinator; };
  return {
    reopen, observedDuringWrite, syncAttempts, writes,
    failAt(step) { failAt = step; },
    setVerified(value) { verified = value; },
  };
}

plainTest("the offline coordinator withholds selection until pointer sync and durable completion", () => {
  const fixture = publicationFixture();
  const api = fixture.reopen();
  assert.deepEqual(api.resolve(), { kind: "unavailable" });
  assert.deepEqual(api.recover(), { kind: "selection", current: next });
  assert.deepEqual(fixture.writes, ["replace", "sync", "complete"]);
  // The second observation is settled but still inside the transaction. It
  // would expose the new selection if the fixture's shared lock were removed.
  assert.deepEqual(fixture.observedDuringWrite, ["unavailable", "unavailable"]);
  assert.deepEqual(api.resolve(), { kind: "selection", current: next });
});

plainTest("recovery after interrupted sync or completion does not replace the pointer again", () => {
  for (const step of ["sync", "before-complete"]) {
    const fixture = publicationFixture();
    fixture.failAt(step);
    assert.deepEqual(fixture.reopen().recover(), { kind: "unavailable" });
    assert.deepEqual(fixture.reopen().resolve(), { kind: "unavailable" });
    fixture.failAt(undefined);
    assert.deepEqual(fixture.reopen().recover(), { kind: "selection", current: next });
    assert.equal(fixture.writes.filter(write => write === "replace").length, 1);
    assert.equal(fixture.writes.at(-1), "complete");
  }
});

plainTest("a lost completion acknowledgement reconciles without repeating a write", () => {
  const fixture = publicationFixture();
  fixture.failAt("after-complete");
  assert.deepEqual(fixture.reopen().recover(), { kind: "unavailable" });
  assert.deepEqual(fixture.writes, ["replace", "sync", "complete"]);
  assert.deepEqual(fixture.reopen().recover(), { kind: "selection", current: next });
  assert.deepEqual(fixture.writes, ["replace", "sync", "complete"]);
});

plainTest("unreadable storage or unverifiable objects refuse without writes", () => {
  const fixture = publicationFixture();
  fixture.failAt("read");
  const api = fixture.reopen();
  assert.deepEqual(api.resolve(), { kind: "unavailable" });
  assert.deepEqual(api.recover(), { kind: "unavailable" });
  fixture.failAt(undefined);
  fixture.setVerified("truthy but unverified");
  assert.deepEqual(api.recover(), { kind: "unavailable" });
  assert.deepEqual(fixture.writes, []);
  fixture.setVerified(true);
  assert.equal(api.recover().kind, "selection");
  fixture.setVerified("truthy but unverified");
  assert.equal(api.resolve().kind, "unavailable");
});

plainTest("each write step must acknowledge success before recovery can continue", () => {
  for (const [refuseAt, writes] of [
    ["replace", []], ["sync", ["replace"]], ["complete", ["replace", "sync"]],
  ]) {
    const fixture = publicationFixture({ refuseAt });
    assert.equal(fixture.reopen().recover().kind, "unavailable");
    assert.equal(fixture.reopen().resolve().kind, "unavailable");
    assert.deepEqual(fixture.writes, writes);
  }
});

plainTest("recovery checks the exact installed and completed successor", () => {
  const noReplace = publicationFixture({ noReplace: true });
  assert.equal(noReplace.reopen().recover().kind, "unavailable");
  assert.deepEqual(noReplace.writes, ["replace"]);
  assert.deepEqual(noReplace.syncAttempts, []);
  const wrongCompletion = publicationFixture({ completedAs: { ...next, publicationId: "unexpected" } });
  assert.equal(wrongCompletion.reopen().recover().kind, "unavailable");
  assert.deepEqual(wrongCompletion.writes, ["replace", "sync", "complete"]);
});

plainTest("an empty state requires the transaction to confirm no publication", () => {
  const fixture = publicationFixture({ empty: true });
  fixture.setVerified(false);
  assert.equal(fixture.reopen().resolve().kind, "unavailable");
  fixture.setVerified(true);
  assert.deepEqual(fixture.reopen().resolve(), { kind: "selection", current: null });
});

plainTest("a transaction cannot supply its own result or execute a deferred callback", async () => {
  const forged = { kind: "selection", current: next };
  const wrongResult = createStrictPublicationCoordinator(project, { withTransaction: () => forged });
  assert.deepEqual(wrongResult.resolve(), { kind: "unavailable" });
  const ignoredReturn = createStrictPublicationCoordinator(project, {
    withTransaction(action) {
      action({ readState: () => ({ current: old, completed: old, pending: null }), verifyVersion: () => true });
      return forged;
    },
  });
  assert.deepEqual(ignoredReturn.resolve(), { kind: "selection", current: old });

  let read = false;
  const deferred = createStrictPublicationCoordinator(project, {
    async withTransaction(action) {
      await Promise.resolve();
      action({ readState() { read = true; } });
      throw Error("deferred adapter failure");
    },
  });
  assert.deepEqual(deferred.resolve(), { kind: "unavailable" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(read, false);
});
