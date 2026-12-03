import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStrictPublicationStore, openStrictPublicationStore } from "../lib/strict-publication-store.mjs";

const linux = { skip: process.platform !== "linux" };
const projectId = "publication-example";
const digest = digit => digit.repeat(64);
const next = { projectId, publicationId: "pub-1", sequence: 1, outputVersion: digest("a") };
const intent = {
  requestId: "request-1", sessionId: "session", reviewRoundId: "round", approvedVersion: digest("1"),
  approvedCaptureVersion: digest("2"), finalCaptureVersion: digest("3"),
  coveragePolicyVersion: digest("4"), completionEvidenceVersion: digest("5"),
  previous: null, next,
};
const unavailable = { kind: "unavailable" };
const pending = { kind: "pending", next };
const selected = { kind: "selection", current: next };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-managed-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "publication");
  const options = {
    projectId, projectKey: Buffer.alloc(32, 7),
    verifyVersion: value => value.outputVersion === next.outputVersion,
    verifyIntent: value => value.finalCaptureVersion === intent.finalCaptureVersion,
  };
  const open = (operations, overrides) => openStrictPublicationStore(directory, { ...options, ...overrides }, operations);
  return { root, directory, open, create: operations => createStrictPublicationStore(directory, options, operations) };
}

test("durable journal and pointer share one lock until completion and survive reopen", linux, t => {
  const f = fixture(t);
  const operations = [], during = [];
  const store = f.create({
    renameSync(from, to) {
      operations.push(path.basename(to));
      fs.renameSync(from, to);
      during.push(f.open().resolve());
    },
  });
  assert.deepEqual(store.resolve(), { kind: "selection", current: null });
  assert.deepEqual(store.begin(intent), pending);
  assert.deepEqual(f.open().resolve(), unavailable);
  assert.equal(fs.existsSync(path.join(f.directory, "current.json")), false);
  assert.deepEqual(store.recover(), selected);
  assert.deepEqual(operations, ["publication-journal", "publication-journal", "current.json", "publication-journal"]);
  assert.deepEqual(during, Array(4).fill(unavailable));
  const reopened = f.open();
  assert.deepEqual(reopened.resolve(), selected);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
  assert.deepEqual(reopened.begin({ ...intent, finalCaptureVersion: digest("9") }), unavailable);
  assert.deepEqual(operations, ["publication-journal", "publication-journal", "current.json", "publication-journal"]);
});

test("an intent rename failure creates no pending intent or current pointer", linux, t => {
  const f = fixture(t);
  f.create();
  const broken = f.open({ renameSync() { throw Error("injected intent rename failure"); } });
  assert.deepEqual(broken.begin(intent), unavailable);
  assert.deepEqual(f.open().recover(), { kind: "selection", current: null });
  assert.deepEqual(fs.readdirSync(f.directory), ["publication-journal"]);
  assert.deepEqual(f.open().begin(intent), pending);
});

test("after interruption following pointer replacement, reopen finishes the exact pending intent once", linux, t => {
  const f = fixture(t);
  assert.deepEqual(f.create().begin(intent), pending);
  let failAfterPointer = false, interrupted = false;
  const broken = f.open({
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (path.basename(to) === "current.json") failAfterPointer = true;
    },
    fsyncSync(fd) {
      if (failAfterPointer && fs.fstatSync(fd).isDirectory()) {
        failAfterPointer = false;
        interrupted = true;
        throw Error("injected interruption after pointer rename");
      }
      fs.fsyncSync(fd);
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.equal(interrupted, true);
  const renames = [];
  const reopened = f.open({ renameSync(from, to) { renames.push(path.basename(to)); fs.renameSync(from, to); } });
  assert.deepEqual(reopened.resolve(), unavailable);
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(renames, ["publication-journal"]);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
});

test("a pointer file sync failure prevents durable completion", linux, t => {
  const f = fixture(t);
  assert.deepEqual(f.create().begin(intent), pending);
  const journal = path.join(f.directory, "publication-journal");
  const current = path.join(f.directory, "current.json");
  const before = fs.readFileSync(journal);
  let failed = false;
  const broken = f.open({
    fsyncSync(fd) {
      if (fs.readlinkSync(`/proc/self/fd/${fd}`) === current) {
        failed = true;
        throw Error("injected current file fsync failure");
      }
      fs.fsyncSync(fd);
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.equal(failed, true);
  assert.deepEqual(fs.readFileSync(journal), before);
  assert.deepEqual(f.open().resolve(), unavailable);
  const reopened = f.open({
    renameSync(from, to) {
      assert.notEqual(to, current, "the installed pointer needs sync, not a second replacement");
      fs.renameSync(from, to);
    },
  });
  assert.deepEqual(reopened.recover(), selected);
});

test("a lost acknowledgement after completion sync is resolved from the durable journal", linux, t => {
  const f = fixture(t);
  assert.deepEqual(f.create().begin(intent), pending);
  const parent = fs.statSync(f.root);
  let completionRenamed = false, lost = false;
  const broken = f.open({
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (path.basename(to) === "publication-journal") completionRenamed = true;
    },
    fsyncSync(fd) {
      fs.fsyncSync(fd);
      const opened = fs.fstatSync(fd);
      if (completionRenamed && opened.dev === parent.dev && opened.ino === parent.ino) {
        completionRenamed = false;
        lost = true;
        throw Error("injected lost completion acknowledgement");
      }
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.equal(lost, true);
  const reopened = f.open({ renameSync() { assert.fail("retry must not write"); } });
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
});

test("unverified facts, corrupt or missing journal and abandoned lock refuse without repair", linux, t => {
  const f = fixture(t);
  const store = f.create();
  const journal = path.join(f.directory, "publication-journal");
  const empty = fs.readFileSync(journal);
  const unverified = f.open(undefined, { verifyIntent: () => false });
  assert.deepEqual(unverified.begin(intent), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);
  assert.deepEqual(store.begin(intent), pending);
  assert.deepEqual(unverified.begin(intent), unavailable, "a pending retry rechecks host authority");
  assert.deepEqual(unverified.recover(), unavailable);
  assert.deepEqual(f.open(undefined, { verifyVersion: () => false }).recover(), unavailable);
  const lock = path.join(f.directory, ".publication-lock");
  fs.mkdirSync(lock);
  assert.deepEqual(store.recover(), unavailable);
  assert.ok(fs.existsSync(lock), "the store does not remove an abandoned lock");
  fs.rmdirSync(lock);
  fs.writeFileSync(journal, "unreadable snapshot");
  assert.deepEqual(store.resolve(), unavailable);
  assert.deepEqual(store.begin(intent), unavailable);
  assert.equal(fs.readFileSync(journal, "utf8"), "unreadable snapshot");
  fs.rmSync(journal);
  assert.deepEqual(store.resolve(), unavailable);
  assert.deepEqual(store.recover(), unavailable);
  assert.equal(fs.existsSync(journal), false);
});

test("begin and recovery require exact boolean verification from both host checks", linux, t => {
  const f = fixture(t);
  const store = f.create();
  const journal = path.join(f.directory, "publication-journal");
  const nonBoolean = [
    f.open(undefined, { verifyVersion: () => 1 }),
    f.open(undefined, { verifyIntent: () => "true" }),
  ];
  const empty = fs.readFileSync(journal);
  for (const invalid of nonBoolean) assert.deepEqual(invalid.begin(intent), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);
  assert.deepEqual(store.begin(intent), pending);
  const withPending = fs.readFileSync(journal);
  for (const invalid of nonBoolean) {
    assert.deepEqual(invalid.begin(intent), unavailable);
    assert.deepEqual(invalid.recover(), unavailable);
  }
  assert.deepEqual(fs.readFileSync(journal), withPending);
  assert.equal(fs.existsSync(path.join(f.directory, "current.json")), false);
  assert.deepEqual(store.recover(), selected);
});
