import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { publicationJournalFile } from "../lib/strict-authority-file.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { createHumanAuthorityStore, openHumanFinalOutputAuthority } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { enrollStrictProtectedPublicationStore, openStrictProtectedPublicationStore } from "../lib/strict-protected-publication.mjs";
import { createStrictPublicationJournal } from "../lib/strict-publication-journal.mjs";
import { createStrictPublicationStore, enrollStrictPublicationHostStore, openStrictPublicationHostStore,
  openStrictPublicationStore } from "../lib/strict-publication-store.mjs";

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

const hostOptions = {
  projectId,
  verifyVersion: value => value.outputVersion === next.outputVersion,
  verifyIntent: value => value.finalCaptureVersion === intent.finalCaptureVersion,
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-managed-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "publication");
  const options = { ...hostOptions, projectKey: Buffer.alloc(32, 7) };
  const open = (operations, overrides) => openStrictPublicationStore(directory, { ...options, ...overrides }, operations);
  return { root, directory, open, create: operations => createStrictPublicationStore(directory, options, operations) };
}

test("protected publication binds durable approval and final output through restart", linux, t => {
  const { root, directory } = fixture(t);
  const context = { projectId, sessionId: intent.sessionId };
  const authorityDirectory = path.join(root, "authority");
  const captureDirectory = path.join(root, "captures");
  const stage = path.join(root, "stage");
  const file = path.join(stage, "file.js");
  const output = path.join(root, "verified-output.js");
  fs.mkdirSync(stage);
  const capture = () => {
    const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { return captureStrictManifest(fd, [{ path: "file.js", mode: "fenced" }]); }
    finally { fs.closeSync(fd); }
  };
  const body = work => `// SKEL[1] body\n${work}\n// /SKEL[1]\n`;
  fs.writeFileSync(file, body("return 1;"));
  const captures = createCaptureStore(captureDirectory);
  const approved = captures.put(capture());
  const state = { ...context, protocolVersion: 2, reviewRoundId: intent.reviewRoundId, phase: "skeleton", revision: 0,
    reviewVersion: approved.shapeVersion, captureVersion: approved.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const key = Buffer.alloc(32, 7);
  const writer = createHumanAuthorityStore(authorityDirectory, { state, policy: {
    policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10,
  } }, { captureStore: captures, observeUnderLock: capture, keyBytes: () => key });
  const code = deriveHumanCode(state, "approve", key);
  assert.equal(writer.verifyAndCommit({ requestId: "approve", action: "approve", code }).kind, "committed");
  fs.writeFileSync(file, body("return 2;"));
  const final = captures.put(capture());
  fs.copyFileSync(file, output);
  const outputVersion = () => createHash("sha256").update(fs.readFileSync(output)).digest("hex");
  const request = { ...intent, approvedVersion: approved.shapeVersion, approvedCaptureVersion: approved.captureVersion,
    finalCaptureVersion: final.captureVersion, next: { ...next, outputVersion: outputVersion() } };
  const binding = { ...context, reviewRoundId: request.reviewRoundId, approvedVersion: request.approvedVersion,
    approvedCaptureVersion: request.approvedCaptureVersion, finalCaptureVersion: request.finalCaptureVersion,
    outputVersion: request.next.outputVersion, coveragePolicyVersion: request.coveragePolicyVersion,
    completionEvidenceVersion: request.completionEvidenceVersion };
  let evidence = { ...binding, completionEvidenceVersion: digest("9") };
  const finalization = openHumanFinalOutputAuthority(authorityDirectory, context, {
    captureDirectory,
    readFinalOutputEvidence(id) {
      assert.equal(id, request.requestId);
      assert.equal(fs.existsSync(path.join(authorityDirectory, ".authority-lock")), true);
      return evidence;
    },
  });
  const options = { projectId, lookupEnrollment: value => value.sessionId === context.sessionId
    ? { authorityDirectory, captureDirectory } : null, verifyVersion: value => value.outputVersion === outputVersion() };
  const publication = enrollStrictProtectedPublicationStore(directory, options);
  const journal = path.join(directory, "publication-journal");
  const empty = fs.readFileSync(journal);
  assert.equal(finalization.record(request), false, "live decision admission must remain ineligible");
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const authorityFile = path.join(authorityDirectory, "human-authority.json");
  const beforeFinalization = fs.readFileSync(authorityFile);
  assert.equal(finalization.record({ ...request, reviewRoundId: "other-round" }), false);
  assert.equal(finalization.record({ ...request, finalCaptureVersion: approved.captureVersion }), false);
  assert.equal(finalization.record(request), false, "completion must match protected evidence");
  assert.deepEqual(fs.readFileSync(authorityFile), beforeFinalization);
  assert.deepEqual(publication.begin(request), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);

  evidence = binding;
  assert.equal(finalization.record(request), true);
  evidence = null;
  assert.equal(finalization.record(request), true, "exact retries use the durable authority receipt");
  const altered = { ...request, next: { ...request.next, publicationId: "other-publication" } };
  assert.equal(finalization.record(altered), false);
  assert.deepEqual(publication.begin(altered), unavailable);
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  const recorded = fs.readFileSync(journal);
  assert.equal(writer.endSession({ requestId: "end-again" }).kind, "admissions-revoked");
  const retained = fs.readFileSync(authorityFile);
  assert.equal(JSON.parse(retained).finalOutput.next.publicationId, request.next.publicationId);
  assert.equal(writer.state().admissions, "revoked", "the normal authority handle can replay the extended record");
  fs.unlinkSync(authorityFile);
  const reopened = openStrictProtectedPublicationStore(directory, options);
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), recorded);
  assert.equal(fs.existsSync(path.join(directory, "current.json")), false);

  fs.writeFileSync(authorityFile, retained, { mode: 0o600 });
  fs.writeFileSync(output, "wrong bytes");
  assert.deepEqual(reopened.recover(), unavailable);
  fs.copyFileSync(file, output);
  assert.deepEqual(reopened.recover(), { kind: "selection", current: request.next });
  assert.deepEqual(reopened.begin(request), { kind: "completed", next: request.next });
});

test("host enrollment provisions a durable private key and reopens the same journal", linux, t => {
  const { directory } = fixture(t);
  assert.throws(() => enrollStrictPublicationHostStore(directory, { ...hostOptions, projectKey: null }), /supplied key/);
  assert.equal(fs.existsSync(directory), false);
  const store = enrollStrictPublicationHostStore(directory, hostOptions);
  const key = path.join(directory, "publication-key");
  const metadata = fs.statSync(key);
  assert.equal(metadata.size, 32);
  assert.equal(metadata.mode & 0o777, 0o600);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(store.begin(intent), pending);
  assert.throws(() => enrollStrictPublicationHostStore(directory, hostOptions), { code: "EEXIST" });
  assert.throws(() => openStrictPublicationHostStore(directory, { ...hostOptions, projectId: "other" }));
  const reopened = openStrictPublicationHostStore(directory, hostOptions);
  assert.deepEqual(reopened.resolve(), unavailable);
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
  assert.equal(fs.statSync(key).ino, metadata.ino);
});

test("host enrollment syncs the exclusive key and its directory before installing the journal", linux, t => {
  const { directory, root } = fixture(t);
  const keyPath = path.join(directory, "publication-key");
  const journalPath = path.join(directory, "publication-journal");
  const events = [];
  const file = publicationJournalFile(directory, {
    fsyncSync(fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      fs.fsyncSync(fd);
      if (target === keyPath) events.push("key file");
      if (events.length && target === directory) events.push("project directory");
      if (events.length && target === root) events.push("parent directory");
    },
    renameSync(from, to) {
      assert.equal(to, journalPath);
      assert.deepEqual(events, ["key file", "project directory", "parent directory"]);
      fs.renameSync(from, to);
    },
  });
  file.initialize(key => createStrictPublicationJournal(projectId, key).createEmpty(), true);
  assert.deepEqual(openStrictPublicationHostStore(directory, hostOptions).resolve(), { kind: "selection", current: null });
});

test("host key custody refuses missing keys, incomplete enrollment and unsafe permissions", linux, t => {
  const { directory, root } = fixture(t);
  const store = enrollStrictPublicationHostStore(directory, hostOptions);
  const key = path.join(directory, "publication-key");
  fs.chmodSync(key, 0o640);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /invalid publication key file/);
  assert.deepEqual(store.begin(intent), unavailable);
  fs.chmodSync(key, 0o600);
  fs.chmodSync(directory, 0o750);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /unsafe publication key directory/);
  fs.chmodSync(directory, 0o700);
  assert.deepEqual(store.resolve(), { kind: "selection", current: null });
  const wrongKey = fs.readFileSync(key);
  wrongKey[0] ^= 1;
  fs.writeFileSync(key, wrongKey);
  wrongKey.fill(0);
  assert.deepEqual(store.resolve(), unavailable);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /authentication/);
  fs.unlinkSync(key);
  assert.deepEqual(store.resolve(), unavailable);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /publication key is missing/);
  assert.equal(fs.existsSync(key), false);
  const incomplete = path.join(root, "incomplete");
  enrollStrictPublicationHostStore(incomplete, hostOptions);
  const journal = path.join(incomplete, "publication-journal");
  fs.unlinkSync(journal);
  assert.throws(() => openStrictPublicationHostStore(incomplete, hostOptions), /publication journal is missing/);
  assert.equal(fs.existsSync(journal), false);
});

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
