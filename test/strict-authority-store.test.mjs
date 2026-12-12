import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { createAuthorityStore, openAuthorityStore, inspectAuthorityStore } from "../lib/strict-authority-store.mjs";
import { authorityFile, humanAuthorityFile, managedOutputDirectory, openPublicationPointerFile,
  publicationJournalFile, stopReceiptFile } from "../lib/strict-authority-file.mjs";
import { authorityInstanceId } from "../lib/strict-anchor-head.mjs";
import { requireStoreFilesystem } from "../lib/strict-storage-filesystem.mjs";
// The store check runs statfs on /proc/self/fd/<fd>; mocks compare the directory it names.
const statfsTarget = candidate => String(candidate).startsWith('/proc/self/fd/') ? fs.readlinkSync(candidate) : candidate;

const storeTest = (name, options, fn) => typeof options === "function"
  ? test(name, { skip: process.platform !== "linux" }, options)
  : test(name, { ...options, skip: process.platform !== "linux" }, fn);

const initial = () => ({ projectId: "p", sessionId: "s", reviewRoundId: "round1", phase: "skeleton",
  reviewVersion: "v1", approvedVersion: null, revision: 0 });
const request = (changes = {}) => ({ protocolVersion: 1, requestId: "req1", action: "approve",
  projectId: "p", sessionId: "s", reviewRoundId: "round1", reviewVersion: "v1", expectedRevision: 0, ...changes });
const facts = (changes = {}) => ({ contentVersion: "v1", nextReviewRoundId: null, completionVerified: false, ...changes });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-authority-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, "private-authority");
  return { root, dir, record: () => JSON.parse(fs.readFileSync(path.join(dir, "authority.json"), "utf8")) };
}

function assertDisallowedGuidance(error, label, operation) {
  const expected = operation === "create"
    ? new RegExp(`^strict stores refuse ${label} \\(only ext4 is allowed\\)\\. No store directory was created\\. For a new strict setup, choose a directory on ext4 .*separate from any future Windows-side anti-rollback anchor\\)\\.$`)
    : new RegExp(`^strict stores refuse ${label} \\(only ext4 is allowed\\)\\. Could not verify the store\\. A write may already have completed\\. Do not manually move or copy the store\\. Verify its state through outside-host recovery before retrying\\.$`);
  assert.match(error.message, expected);
  assert.doesNotMatch(error.message, /decision page|weaker settings/i);
  return true;
}

storeTest("managed output can create a directory before the filesystem recheck fails", t => {
  const { dir } = fixture(t);
  const statfs = fs.statfsSync;
  t.mock.method(fs, "statfsSync", candidate => {
    if (statfsTarget(candidate) === dir) throw Error("filesystem unavailable");
    return statfs(candidate);
  });
  assert.throws(() => managedOutputDirectory(dir).initialize(), error => assertUnavailableGuidance(error, "open"));
  assert.deepEqual(fs.readdirSync(dir), []);
});

function assertUnavailableGuidance(error, operation) {
  const expected = operation === "create"
    ? /^strict store filesystem is unavailable\. No store directory was created\. Verify the target path is on a readable ext4 filesystem before creating a new strict store\.$/
    : /^strict store filesystem is unavailable\. Could not verify the store\. A write may already have completed\. Do not manually move or copy the store\. Verify its state through outside-host recovery before retrying\.$/;
  assert.match(error.message, expected);
  assert.doesNotMatch(error.message, /decision page|weaker settings/i);
  return true;
}

storeTest("durable store adapters refuse 9p before creating or opening private data", t => {
  const { root, dir } = fixture(t);
  const parse = value => value;
  const authority = authorityFile(dir, parse);
  const human = humanAuthorityFile(dir);
  const output = managedOutputDirectory(dir);
  const journal = publicationJournalFile(dir);
  const stop = stopReceiptFile(dir, parse);
  const statfs = fs.statfsSync;
  let mounted = root;
  t.mock.method(fs, "statfsSync", candidate => statfsTarget(candidate) === mounted ? { type: 0x01021997 } : statfs(candidate));
  for (const create of [authority.createDirectory, human.createDirectory, output.initialize,
    () => journal.initialize(() => assert.fail("must refuse before constructing a journal")), stop.createDirectory]) {
    assert.throws(create, err => assertDisallowedGuidance(err, "9p\\/DrvFS", "create"));
    assert.equal(fs.existsSync(dir), false);
  }
  fs.mkdirSync(dir, { mode: 0o700 });
  mounted = dir;
  for (const open of [authority.read, human.read, output.check, journal.read, stop.read,
    () => openPublicationPointerFile(dir, "p")]) {
    assert.throws(open, err => assertDisallowedGuidance(err, "9p\\/DrvFS", "open"));
  }
  for (const file of [authority, human]) {
    assert.throws(() => file.replace({}), err => assertDisallowedGuidance(err, "9p\\/DrvFS", "open"));
    assert.throws(() => file.sync(), err => assertDisallowedGuidance(err, "9p\\/DrvFS", "open"));
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

storeTest("durable store adapters refuse NFS, SMB/CIFS, and FUSE by filesystem type on create and open", t => {
  const cases = [
    [0x6969, "NFS"],
    [0x517b, "SMB"],
    [0xff534d42, "CIFS\\/SMB"],
    [0xfe534d42, "SMB2"],
    [0x65735546, "FUSE"],
  ];
  const statfs = fs.statfsSync;
  for (const [magic, fsLabel] of cases) {
    const { root, dir } = fixture(t);
    const parse = value => value;
    const authority = authorityFile(dir, parse);
    const human = humanAuthorityFile(dir);
    const output = managedOutputDirectory(dir);
    const journal = publicationJournalFile(dir);
    const stop = stopReceiptFile(dir, parse);
    const existing = path.join(root, "existing-authority");
    createAuthorityStore(existing, initial());
    const record = path.join(existing, "authority.json");
    const original = fs.readFileSync(record);
    const emptyDir = path.join(root, "empty-adapters");
    fs.mkdirSync(emptyDir, { mode: 0o700 });

    let mounted = root;
    const mock = t.mock.method(fs, "statfsSync", candidate => statfsTarget(candidate) === mounted ? { type: magic } : statfs(candidate));
    try {
      for (const create of [authority.createDirectory, human.createDirectory, output.initialize,
        () => journal.initialize(() => assert.fail("must refuse before constructing a journal")), stop.createDirectory]) {
        assert.throws(create, err => assertDisallowedGuidance(err, fsLabel, "create"));
        assert.equal(fs.existsSync(dir), false);
      }
      mounted = existing;
      assert.throws(() => openAuthorityStore(existing), err => assertDisallowedGuidance(err, fsLabel, "open"));
      const existingAuth = authorityFile(existing, parse);
      assert.throws(existingAuth.read, err => assertDisallowedGuidance(err, fsLabel, "open"));
      assert.throws(() => existingAuth.replace({}), err => assertDisallowedGuidance(err, fsLabel, "open"));
      assert.throws(() => existingAuth.sync(), err => assertDisallowedGuidance(err, fsLabel, "open"));
      assert.deepEqual(fs.readFileSync(record), original);

      mounted = emptyDir;
      for (const open of [humanAuthorityFile(emptyDir).read, managedOutputDirectory(emptyDir).check,
        publicationJournalFile(emptyDir).read, stopReceiptFile(emptyDir, parse).read,
        () => openPublicationPointerFile(emptyDir, "p")]) {
        assert.throws(open, err => assertDisallowedGuidance(err, fsLabel, "open"));
      }
      assert.deepEqual(fs.readdirSync(emptyDir), []);
    } finally {
      mock.mock.restore();
    }
  }
});

storeTest("authority storage refuses unavailable filesystem evidence on create and open", t => {
  const { root, dir } = fixture(t);
  createAuthorityStore(dir, initial());
  const record = path.join(dir, "authority.json");
  const original = fs.readFileSync(record);
  const missing = path.join(root, "next-authority");
  const statfs = fs.statfsSync;
  for (const observe of [() => { throw Error("statfs failed"); }, () => ({ type: 0x01021997n })]) {
    const mock = t.mock.method(fs, "statfsSync", candidate =>
      statfsTarget(candidate) === root || statfsTarget(candidate) === dir ? observe() : statfs(candidate));
    try {
      assert.throws(() => createAuthorityStore(missing, initial()), err => assertUnavailableGuidance(err, "create"));
      assert.equal(fs.existsSync(missing), false);
      assert.throws(() => openAuthorityStore(dir), err => assertUnavailableGuidance(err, "open"));
      assert.deepEqual(fs.readFileSync(record), original);
    } finally {
      mock.mock.restore();
    }
  }
  for (const bad of [undefined, null, {}, { operation: "creat" }]) {
    assert.throws(() => requireStoreFilesystem(dir, bad), /create or open operation/);
  }
});

storeTest("committed and terminal rejected outcomes survive reopened stores and lost replies", t => {
  const { dir, record } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const reject = store.submit(request(), facts({ contentVersion: "v2" }));
  assert.equal(reject.code, "stale-review"); assert.equal(record().state.revision, 0);
  assert.deepEqual(openAuthorityStore(dir).submit(request(), facts()), reject);
  const committed = store.submit(request({ requestId: "req2" }), facts());
  assert.equal(committed.kind, "committed"); assert.equal(committed.revision, 1);
  assert.deepEqual(openAuthorityStore(dir).submit(request({ requestId: "req2" }), null), committed);
  assert.equal(record().journal.length, 2);
  assert.equal(openAuthorityStore(dir).submit(request({ requestId: "req2", expectedRevision: 1 }), facts()).code, "request-reused");
  assert.equal(record().journal.length, 2);
});

storeTest("create and open are distinct and never repair missing or corrupt authority", t => {
  const { root, dir } = fixture(t);
  assert.throws(() => openAuthorityStore(dir));
  fs.mkdirSync(dir);
  assert.throws(() => openAuthorityStore(dir));
  assert.throws(() => createAuthorityStore(dir, initial()));
  fs.writeFileSync(path.join(dir, "authority.json"), "{");
  assert.throws(() => openAuthorityStore(dir));
  assert.throws(() => createAuthorityStore(dir, initial()));
  const other = path.join(root, "other");
  const store = createAuthorityStore(other, initial());
  fs.unlinkSync(path.join(other, "authority.json"));
  assert.equal(store.submit(request(), facts()).code, "unavailable");
  assert.equal(fs.existsSync(path.join(other, "authority.json")), false);
  fs.writeFileSync(path.join(other, "authority.json"), "{}");
  assert.equal(store.submit(request(), facts()).code, "unavailable");
  assert.equal(fs.readFileSync(path.join(other, "authority.json"), "utf8"), "{}");
  const fileDirectory = path.join(root, "not-a-directory"); fs.writeFileSync(fileDirectory, "data");
  assert.throws(() => openAuthorityStore(fileDirectory));
});

storeTest("existing locks refuse without cleanup or automatic expiry", t => {
  const { dir, record } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const lock = path.join(dir, ".authority-lock"); fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(0), new Date(0));
  assert.equal(store.submit(request(), facts()).code, "unavailable");
  assert.ok(fs.statSync(lock).isDirectory()); assert.equal(record().state.revision, 0);
});

storeTest("open and submit reject nonregular records and symlink directory/record", t => {
  const { root, dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json"), saved = path.join(root, "saved.json");
  fs.renameSync(file, saved); fs.mkdirSync(file);
  assert.throws(() => openAuthorityStore(dir)); assert.equal(store.submit(request(), facts()).code, "unavailable");
  fs.rmdirSync(file);
  try { fs.symlinkSync(saved, file, "file"); }
  catch (err) { if (err.code === "EPERM") { t.diagnostic("file symlink creation unavailable on this host"); return; } throw err; }
  assert.throws(() => openAuthorityStore(dir)); assert.equal(store.submit(request(), facts()).code, "unavailable");
  const alias = path.join(root, "alias"); fs.symlinkSync(dir, alias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => openAuthorityStore(alias));
});

storeTest("before-rename failure preserves old authority, reserves no ID, and never returns success", t => {
  const { dir, record } = fixture(t); createAuthorityStore(dir, initial());
  const store = openAuthorityStore(dir, { renameSync() { throw Error("injected before rename"); } });
  assert.equal(store.submit(request(), facts()).code, "unavailable");
  assert.equal(record().state.revision, 0); assert.equal(record().journal.length, 0);
  assert.deepEqual(fs.readdirSync(dir), ["authority.json"]);
  assert.equal(openAuthorityStore(dir).submit(request(), facts()).kind, "committed");
});

storeTest("after-rename failure is ambiguous unavailable and same-ID recovery returns the committed result", t => {
  const { dir, record } = fixture(t); createAuthorityStore(dir, initial());
  const store = openAuthorityStore(dir, { renameSync(from, to) { fs.renameSync(from, to); throw Error("lost reply after rename"); } });
  assert.equal(store.submit(request(), facts()).code, "unavailable");
  assert.equal(record().state.revision, 1); assert.equal(record().journal.length, 1);
  const retry = openAuthorityStore(dir).submit(request(), null);
  assert.equal(retry.kind, "committed"); assert.equal(retry.revision, 1); assert.equal(record().journal.length, 1);
});

storeTest("file fsync failure prevents rename; duplicate retry must also complete fsync", t => {
  const { dir, record } = fixture(t); createAuthorityStore(dir, initial());
  let renamed = false;
  const store = openAuthorityStore(dir, { fsyncSync(fd) {
    const name = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (name.endsWith(".tmp") || name.endsWith("/authority.json")) throw Error("injected fsync");
    fs.fsyncSync(fd);
  },
    renameSync(from, to) { renamed = true; fs.renameSync(from, to); } });
  assert.equal(store.submit(request(), facts()).code, "unavailable"); assert.equal(renamed, false);
  assert.equal(record().state.revision, 0);
  assert.equal(openAuthorityStore(dir).submit(request(), facts()).kind, "committed");
  assert.equal(store.submit(request(), null).code, "unavailable");
  assert.equal(record().journal.length, 1);
});

storeTest("Linux parent fsync failure after rename never reports committed", t => {
  const { dir, record } = fixture(t); createAuthorityStore(dir, initial());
  let renamed = false;
  const store = openAuthorityStore(dir, { fsyncSync(fd) {
    if (renamed && fs.fstatSync(fd).isDirectory()) throw Error("injected directory fsync");
    fs.fsyncSync(fd);
  }, renameSync(from, to) { fs.renameSync(from, to); renamed = true; } });
  assert.equal(store.submit(request(), facts()).code, "unavailable"); assert.equal(record().state.revision, 1);
  assert.equal(store.submit(request(), null).code, "unavailable");
  assert.equal(openAuthorityStore(dir).submit(request(), null).kind, "committed");
});

storeTest("failed enrollment parent fsync must recover before reopened submits or retries acknowledge", t => {
  const { root, dir, record } = fixture(t);
  const parent = fs.statSync(root);
  let failParent = true, parentSyncs = 0;
  const io = { fsyncSync(fd) {
    const stat = fs.fstatSync(fd);
    if (stat.dev === parent.dev && stat.ino === parent.ino) {
      parentSyncs++;
      if (failParent) throw Error("injected enrollment parent fsync");
    }
    fs.fsyncSync(fd);
  } };
  assert.throws(() => createAuthorityStore(dir, initial(), io), /enrollment parent fsync/);
  assert.equal(record().state.revision, 0); assert.equal(parentSyncs, 1);
  const reopened = openAuthorityStore(dir, io);
  assert.equal(reopened.submit(request(), facts()).code, "unavailable");
  assert.equal(record().state.revision, 1); assert.equal(parentSyncs, 2);
  // The record is visible and the intent is already journaled; neither fact
  // can substitute for persisting the store's own directory entry.
  assert.equal(openAuthorityStore(dir, io).submit(request(), null).code, "unavailable");
  assert.equal(parentSyncs, 3); assert.equal(record().journal.length, 1);
  failParent = false;
  const retry = openAuthorityStore(dir, io).submit(request(), null);
  assert.equal(retry.kind, "committed"); assert.equal(retry.revision, 1);
  assert.equal(parentSyncs, 4); assert.equal(record().journal.length, 1);
});

storeTest("cooperating processes reread under lock and commit exactly one competing revision", { timeout: 10_000 }, async t => {
  const { root, dir, record } = fixture(t); createAuthorityStore(dir, initial());
  const modulePath = new URL("../lib/strict-authority-store.mjs", import.meta.url).href;
  const worker = path.join(root, "worker.mjs");
  fs.writeFileSync(worker, `import { openAuthorityStore } from ${JSON.stringify(modulePath)};
const store = openAuthorityStore(process.argv[2]);
process.send('ready');
process.on('message', ({request,facts}) => { process.send(store.submit(request,facts)); process.disconnect(); });\n`);
  const children = [0, 1].map(() => fork(worker, [dir], { stdio: ["ignore", "pipe", "pipe", "ipc"] }));
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const ready = child => new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); child.once("exit", code => { if (code) reject(Error(`worker exit ${code}`)); }); });
  await Promise.all(children.map(ready));
  const replies = children.map(child => new Promise((resolve, reject) => {
    child.once("message", resolve); child.once("error", reject);
    child.once("exit", code => reject(Error(`worker exited before response: ${code}`)));
  }));
  children.forEach((child, n) => child.send({ request: request({ requestId: `race${n}` }), facts: facts() }));
  const results = await Promise.all(replies);
  assert.equal(results.filter(r => r.kind === "committed").length, 1);
  assert.ok(results.filter(r => r.kind === "rejected").every(r => ["unavailable", "revision-conflict"].includes(r.code)));
  assert.equal(record().state.revision, 1);
  assert.equal(record().journal.filter(e => e.result.kind === "committed").length, 1);
});

storeTest("trusted path permissions and replaced ancestors refuse", t => {
  const { root, dir } = fixture(t); const store = createAuthorityStore(dir, initial());
  for (const target of [dir, path.join(dir, "authority.json"), root]) {
    const mode = fs.statSync(target).mode & 0o777;
    fs.chmodSync(target, mode | 0o020);
    assert.throws(() => openAuthorityStore(dir));
    assert.equal(store.submit(request(), facts()).code, "unavailable");
    fs.chmodSync(target, mode);
  }
  const moved = root + "-moved";
  fs.renameSync(root, moved); fs.symlinkSync(moved, root);
  try { assert.throws(() => openAuthorityStore(dir)); }
  finally { fs.unlinkSync(root); fs.renameSync(moved, root); }
});

storeTest("inspection distinguishes held, PID reuse, old boot and unknown without mutation", t => {
  const { dir } = fixture(t); const store = createAuthorityStore(dir, initial());
  assert.equal(inspectAuthorityStore(dir).lock, "absent");
  const lock = path.join(dir, ".authority-lock"); fs.mkdirSync(lock, { mode: 0o700 });
  assert.equal(inspectAuthorityStore(dir).lock, "unknown");
  const file = path.join(lock, "holder.json");
  const startTime = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19];
  const live = { pid: process.pid, bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), startTime };
  const write = v => fs.writeFileSync(file, JSON.stringify(v), { mode: 0o600 });
  write(live); assert.equal(inspectAuthorityStore(dir).lock, "held");
  write({ ...live, startTime: "0" }); assert.equal(inspectAuthorityStore(dir).lock, "abandoned");
  write({ ...live, bootId: "00000000-0000-0000-0000-000000000000" }); assert.equal(inspectAuthorityStore(dir).lock, "abandoned");
  write({}); assert.equal(inspectAuthorityStore(dir).lock, "unknown");
  const before = fs.readFileSync(file, "utf8");
  assert.equal(store.submit(request(), facts()).code, "unavailable");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  fs.unlinkSync(file); fs.rmdirSync(lock); fs.symlinkSync(path.join(dir, "missing"), lock);
  assert.equal(inspectAuthorityStore(dir).lock, "unknown", "dangling lock isn't absent");
});

storeTest("process crash after temporary fsync preserves inspectable lock and owned temp", { timeout: 10000 }, async t => {
  const { root, dir, record } = fixture(t); createAuthorityStore(dir, initial());
  const worker = path.join(root, "crash.mjs");
  fs.writeFileSync(worker, `import fs from 'node:fs';
import {openAuthorityStore} from ${JSON.stringify(new URL("../lib/strict-authority-store.mjs", import.meta.url).href)};

const store=openAuthorityStore(process.argv[2], {fsyncSync(fd) { fs.fsyncSync(fd); const name=fs.readlinkSync('/proc/self/fd/'+fd); if(name.endsWith('.tmp')) process.exit(71); }});
store.submit(${JSON.stringify(request())}, ${JSON.stringify(facts())});`);
  const child = fork(worker, [dir], { stdio: "ignore" });
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => { assert.equal(code, 71); resolve(); }); });
  const inspection = inspectAuthorityStore(dir);
  assert.equal(inspection.lock, "abandoned"); assert.equal(inspection.orphanTemps.length, 1);
  const temp = path.join(dir, inspection.orphanTemps[0]); fs.chmodSync(temp, 0o666);
  assert.deepEqual(inspectAuthorityStore(dir).orphanTemps, []);
  assert.equal(openAuthorityStore(dir).submit(request(), facts()).code, "unavailable");
  assert.equal(record().state.revision, 0); assert.ok(fs.existsSync(path.join(dir, ".authority-lock", "holder.json")));
});

test("unsupported platforms refuse before touching supplied paths or initial state", { skip: process.platform === "linux" }, () => {
  let touched = false;
  const hostile = new Proxy({}, { get() { touched = true; throw Error("path accessed"); },
    getOwnPropertyDescriptor() { touched = true; throw Error("state accessed"); } });
  assert.throws(() => createAuthorityStore(hostile, hostile), /requires Linux/);
  assert.throws(() => openAuthorityStore(hostile), /requires Linux/);
  assert.equal(touched, false);
});

storeTest('v2 exact-capture commits and terminal refusals survive stored reopen without downgrade',t=>{
  const {dir,record}=fixture(t);const shape='a'.repeat(64),raw='b'.repeat(64),other='c'.repeat(64);
  const state={...initial(),protocolVersion:2,reviewVersion:shape,captureVersion:raw,approvedCaptureVersion:null};
  const req={...request(),protocolVersion:2,reviewVersion:shape,captureVersion:raw};
  const host={...facts(),contentVersion:shape,captureVersion:raw};
  createAuthorityStore(dir,state);
  const refused=openAuthorityStore(dir).submit(req,{...host,captureVersion:other});assert.equal(refused.code,'stale-review');
  assert.deepEqual(openAuthorityStore(dir).submit(req,null),refused);
  const accepted={...req,requestId:'accepted'};const result=openAuthorityStore(dir).submit(accepted,host);
  assert.equal(result.kind,'committed');assert.equal(result.protocolVersion,2);assert.equal(result.captureVersion,raw);
  assert.deepEqual(openAuthorityStore(dir).submit(accepted,null),result);
  assert.equal(openAuthorityStore(dir).submit({...accepted,captureVersion:other},null).code,'request-reused');
  assert.equal(record().protocolVersion,2);assert.equal(record().state.approvedCaptureVersion,raw);
  const corrupt=record();delete corrupt.journal[1].result.captureVersion;
  fs.writeFileSync(path.join(dir,'authority.json'),JSON.stringify(corrupt));assert.throws(()=>openAuthorityStore(dir));
});

storeTest('unchanged recapture persists and reopens before and after changed capture',t=>{
 const {dir,record}=fixture(t),shape='a'.repeat(64),raw='b'.repeat(64),next='c'.repeat(64);
 createAuthorityStore(dir,{...initial(),protocolVersion:2,reviewVersion:shape,captureVersion:raw,approvedCaptureVersion:null});
 const req={...request(),protocolVersion:2,action:'recapture',reviewVersion:shape,captureVersion:raw};const host={...facts(),contentVersion:shape,captureVersion:raw};
 const reply=openAuthorityStore(dir).submit(req,host);assert.equal(reply.changed,false);assert.equal(reply.revision,0);assert.equal(record().journal.length,1);
 assert.deepEqual(openAuthorityStore(dir).submit(req,null),reply);
 assert.equal(openAuthorityStore(dir).submit({...req,requestId:'changed'},{...host,captureVersion:next}).changed,true);
 assert.deepEqual(openAuthorityStore(dir).submit(req,null),reply);assert.equal(record().state.revision,1);assert.equal(record().journal.length,2);
});

storeTest("createAuthorityStore persists unique 64-hex enrollmentNonce across v1/v2 transactions and reopens", t => {
  const { root, dir, record } = fixture(t);
  const otherDir = path.join(root, "second-authority");
  const shape = "a".repeat(64), raw = "b".repeat(64), next = "c".repeat(64);
  const v2State = { ...initial(), protocolVersion: 2, reviewVersion: shape, captureVersion: raw, approvedCaptureVersion: null };
  const s1 = createAuthorityStore(dir, v2State);
  const s2 = createAuthorityStore(otherDir, v2State);
  const r1 = record();
  const r2 = JSON.parse(fs.readFileSync(path.join(otherDir, "authority.json"), "utf8"));
  assert.match(r1.enrollmentNonce, /^[a-f0-9]{64}$/);
  assert.match(r2.enrollmentNonce, /^[a-f0-9]{64}$/);
  assert.notEqual(r1.enrollmentNonce, r2.enrollmentNonce);
  assert.notEqual(authorityInstanceId(r1, r1.enrollmentNonce), authorityInstanceId(r2, r2.enrollmentNonce));

  const nonce = r1.enrollmentNonce;
  const req2 = (changes = {}) => ({ ...request(), protocolVersion: 2, reviewVersion: shape, captureVersion: raw, ...changes });
  const host2 = (changes = {}) => ({ ...facts(), contentVersion: shape, captureVersion: raw, ...changes });
  assert.equal(s1.submit(req2({ requestId: "stale" }), host2({ captureVersion: next })).code, "stale-review");
  assert.equal(openAuthorityStore(dir).submit(req2({ requestId: "stale" }), null).code, "stale-review");
  assert.equal(s1.submit(req2({ requestId: "recap", action: "recapture" }), host2({ captureVersion: next })).changed, true);
  assert.equal(s1.submit(req2({ requestId: "app", expectedRevision: 1, captureVersion: next }), host2({ captureVersion: next })).kind, "committed");
  assert.equal(openAuthorityStore(dir).submit(req2({ requestId: "app", expectedRevision: 1, captureVersion: next }), null).kind, "committed");
  assert.equal(s1.submit(req2({ requestId: "app", expectedRevision: 2, captureVersion: next }), null).code, "request-reused");
  assert.equal(s1.submit(req2({ requestId: "rs", action: "reshape", captureVersion: next, expectedRevision: 2 }), host2({ contentVersion: next, captureVersion: "d".repeat(64), nextReviewRoundId: "r2" })).kind, "committed");
  assert.equal(s1.submit(req2({ requestId: "app2", reviewRoundId: "r2", reviewVersion: next, captureVersion: "d".repeat(64), expectedRevision: 3 }), host2({ contentVersion: next, captureVersion: "d".repeat(64) })).kind, "committed");
  assert.equal(s1.submit(req2({ requestId: "fin", action: "finalize", reviewRoundId: "r2", reviewVersion: next, captureVersion: "d".repeat(64), expectedRevision: 4 }), host2({ contentVersion: next, captureVersion: "e".repeat(64), completionVerified: true })).kind, "committed");
  assert.equal(record().enrollmentNonce, nonce);

  const v1Dir = path.join(root, "v1-authority");
  const v1Store = createAuthorityStore(v1Dir, initial());
  const v1Nonce = JSON.parse(fs.readFileSync(path.join(v1Dir, "authority.json"), "utf8")).enrollmentNonce;
  assert.match(v1Nonce, /^[a-f0-9]{64}$/);
  assert.equal(v1Store.submit(request(), facts()).kind, "committed");
  assert.equal(JSON.parse(fs.readFileSync(path.join(v1Dir, "authority.json"), "utf8")).enrollmentNonce, v1Nonce);
});

storeTest("old 4-field nonce-free authority.json opens, transacts, and remains nonce-free", t => {
  const { dir, record } = fixture(t);
  createAuthorityStore(dir, initial());
  const legacy = record();
  delete legacy.enrollmentNonce;
  fs.writeFileSync(path.join(dir, "authority.json"), JSON.stringify(legacy, null, 2) + "\n", { mode: 0o600 });
  const store = openAuthorityStore(dir);
  assert.equal(store.submit(request(), facts()).kind, "committed");
  const updated = record();
  assert.equal(updated.state.revision, 1);
  assert.equal(Object.hasOwn(updated, "enrollmentNonce"), false);
});

storeTest("malformed enrollmentNonce, extra keys, and duplicate JSON enrollmentNonce keys refuse without mutating disk", t => {
  const { dir, record } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const valid = record();
  const cases = [
    JSON.stringify({ ...valid, enrollmentNonce: null }) + "\n",
    JSON.stringify({ ...valid, enrollmentNonce: "a".repeat(63) }) + "\n",
    JSON.stringify({ ...valid, enrollmentNonce: "A".repeat(64) }) + "\n",
    JSON.stringify({ ...valid, enrollmentNonce: `${valid.enrollmentNonce}\n` }) + "\n",
    JSON.stringify({ ...valid, extra: 1 }) + "\n",
    JSON.stringify(valid).slice(0, -1) + `,"enrollmentNonce":"${"b".repeat(64)}"}\n`,
  ];
  for (const raw of cases) {
    fs.writeFileSync(file, raw, { mode: 0o600 });
    assert.throws(() => openAuthorityStore(dir));
    assert.equal(store.submit(request(), facts()).code, "unavailable");
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
});

storeTest("invalid initialState throws before creating the authority directory", t => {
  const { dir } = fixture(t);
  assert.throws(() => createAuthorityStore(dir, { ...initial(), revision: 1 }), /invalid initial authority state/);
  assert.equal(fs.existsSync(dir), false);
});

storeTest("createAuthorityStore writes the validated initial snapshot", t => {
  const { dir, record } = fixture(t);
  const state = initial();
  let reads = 0;
  const observed = new Proxy(state, {
    getOwnPropertyDescriptor(target, name) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, name);
      return name === "revision" && ++reads > 1 ? { ...descriptor, value: 1 } : descriptor;
    },
  });
  createAuthorityStore(dir, observed);
  assert.equal(reads, 1);
  assert.deepEqual(record().initialState, state);
  assert.equal(openAuthorityStore(dir).submit(request(), facts()).kind, "committed");
});

storeTest("readInstanceIdentity returns frozen identity across mutations, never writes, and fails closed", t => {
  const { root, dir, record } = fixture(t);
  const otherDir = path.join(root, "second-authority");
  const file = path.join(dir, "authority.json");
  const lock = path.join(dir, ".authority-lock");

  const s1 = createAuthorityStore(dir, initial());
  const s2 = createAuthorityStore(otherDir, initial());
  const disk = record();
  const id1 = s1.readInstanceIdentity();
  assert.equal(Object.isFrozen(id1), true);
  assert.deepEqual(id1, {
    enrollmentNonce: disk.enrollmentNonce,
    instanceId: authorityInstanceId(disk, disk.enrollmentNonce),
  });

  const id2 = s2.readInstanceIdentity();
  assert.notEqual(id1.enrollmentNonce, id2.enrollmentNonce);
  assert.notEqual(id1.instanceId, id2.instanceId);

  const beforeBytes = fs.readFileSync(file);
  const beforeIno = fs.lstatSync(file).ino;
  assert.deepEqual(s1.readInstanceIdentity(), id1);
  assert.deepEqual(fs.readFileSync(file), beforeBytes);
  assert.equal(fs.lstatSync(file).ino, beforeIno);
  assert.deepEqual(fs.readdirSync(dir), ["authority.json"]);

  assert.equal(s1.submit(request(), facts()).kind, "committed");
  assert.deepEqual(s1.readInstanceIdentity(), id1);
  assert.deepEqual(openAuthorityStore(dir).readInstanceIdentity(), id1);

  fs.mkdirSync(lock, { mode: 0o700 });
  assert.throws(() => s1.readInstanceIdentity(), /authority lock held/);
  fs.rmdirSync(lock);

  fs.writeFileSync(file, "{", { mode: 0o600 });
  assert.throws(() => s1.readInstanceIdentity());
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

storeTest("readInstanceIdentity returns null fields on legacy nonce-free authority.json without writing", t => {
  const { dir, record } = fixture(t);
  createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const legacy = record();
  delete legacy.enrollmentNonce;

  for (const encoded of [
    JSON.stringify(legacy, null, 2) + "\n",
    JSON.stringify(legacy) + "\n",
  ]) {
    fs.writeFileSync(file, encoded, { mode: 0o600 });
    const store = openAuthorityStore(dir);
    const id = store.readInstanceIdentity();
    assert.equal(Object.isFrozen(id), true);
    assert.deepEqual(id, { enrollmentNonce: null, instanceId: null });
    assert.equal(fs.readFileSync(file, "utf8"), encoded);
  }

  const store = openAuthorityStore(dir);
  assert.equal(store.submit(request(), facts()).kind, "committed");
  const afterCommit = fs.readFileSync(file, "utf8");
  assert.deepEqual(store.readInstanceIdentity(), { enrollmentNonce: null, instanceId: null });
  assert.equal(fs.readFileSync(file, "utf8"), afterCommit);
});

storeTest("noncanonical nonce-bearing authority.json whitespace throws on openAuthorityStore and readInstanceIdentity", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const canonical = fs.readFileSync(file, "utf8");
  assert.equal(canonical.endsWith("\n"), true);

  for (const noncanonical of [
    " " + canonical,
    canonical + "\n",
    canonical.slice(0, -1) + " \n",
  ]) {
    fs.writeFileSync(file, noncanonical, { mode: 0o600 });
    assert.throws(() => openAuthorityStore(dir), /noncanonical authority record/);
    assert.throws(() => store.readInstanceIdentity(), /noncanonical authority record/);
    assert.equal(fs.readFileSync(file, "utf8"), noncanonical);
  }
});

storeTest("readInstanceIdentity uses no lock, no fsync, no mkdir, and is crash-safe mid-read", t => {
  const { dir } = fixture(t);
  createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const lock = path.join(dir, ".authority-lock");

  let fsyncCalls = 0;
  const store = openAuthorityStore(dir, {
    fsyncSync(fd) {
      fsyncCalls++;
      return fs.fsyncSync(fd);
    },
  });

  const origFsyncSync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", fd => {
    fsyncCalls++;
    return origFsyncSync(fd);
  });
  const origMkdirSync = fs.mkdirSync;
  let mkdirCalls = 0;
  t.mock.method(fs, "mkdirSync", (...args) => {
    mkdirCalls++;
    return origMkdirSync(...args);
  });

  const id = store.readInstanceIdentity();
  assert.match(id.enrollmentNonce, /^[a-f0-9]{64}$/);
  assert.match(id.instanceId, /^[a-f0-9]{64}$/);
  assert.equal(fsyncCalls, 0);
  assert.equal(mkdirCalls, 0);
  assert.equal(fs.existsSync(lock), false);

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });
  const origReadSync = fs.readSync;
  let faulted = false;
  t.mock.method(fs, "readSync", (fd, ...rest) => {
    if (fd === targetFd && !faulted) {
      faulted = true;
      throw Error("injected mid-read failure");
    }
    return origReadSync(fd, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /injected mid-read failure/);
  assert.equal(faulted, true);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  assert.equal(fs.existsSync(lock), false);
  assert.equal(store.submit(request(), facts()).kind, "committed");
});

storeTest("readInstanceIdentity refuses held lock before opening authority.json", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const lock = path.join(dir, ".authority-lock");
  fs.mkdirSync(lock, { mode: 0o700 });

  const origOpenSync = fs.openSync;
  let authorityOpens = 0;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    if (path.resolve(String(target)) === file) authorityOpens++;
    return origOpenSync(target, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /authority lock held/);
  assert.equal(authorityOpens, 0);
  assert.equal(fs.existsSync(lock), true);
});

storeTest("readInstanceIdentity refuses when .authority-lock appears mid-read", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const lock = path.join(dir, ".authority-lock");

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });

  const origReadSync = fs.readSync;
  let lockedMidRead = false;
  t.mock.method(fs, "readSync", (fd, ...rest) => {
    if (fd === targetFd && !lockedMidRead) {
      lockedMidRead = true;
      fs.mkdirSync(lock, { mode: 0o700 });
    }
    return origReadSync(fd, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /authority lock held/);
  assert.equal(lockedMidRead, true);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  assert.equal(fs.existsSync(lock), true);
});

storeTest("readInstanceIdentity refuses mid-read atomic rename swap of authority.json", t => {
  const { root, dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const otherDir = path.join(root, "other-authority");
  const otherStore = createAuthorityStore(otherDir, initial());
  const expectedOtherId = otherStore.readInstanceIdentity();

  const file = path.join(dir, "authority.json");
  const beforeIno = fs.lstatSync(file).ino;
  const tempSwap = path.join(dir, ".swap-candidate.tmp");
  fs.writeFileSync(tempSwap, fs.readFileSync(path.join(otherDir, "authority.json")), { mode: 0o600 });

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });

  const origReadSync = fs.readSync;
  let swapped = false;
  t.mock.method(fs, "readSync", (fd, ...rest) => {
    if (fd === targetFd && !swapped) {
      swapped = true;
      fs.renameSync(tempSwap, file);
    }
    return origReadSync(fd, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /authority record changed while reading/);
  assert.equal(swapped, true);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  assert.notEqual(fs.lstatSync(file).ino, beforeIno);
  assert.deepEqual(store.readInstanceIdentity(), expectedOtherId);
});

storeTest("readInstanceIdentity refuses post-fstatSync same-size atomic rename swap of authority.json", t => {
  const { root, dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const otherDir = path.join(root, "other-authority");
  const otherStore = createAuthorityStore(otherDir, initial());
  const expectedOtherId = otherStore.readInstanceIdentity();

  const file = path.join(dir, "authority.json");
  const beforeStat = fs.lstatSync(file);
  const tempSwap = path.join(dir, ".swap-candidate.tmp");
  fs.writeFileSync(tempSwap, fs.readFileSync(path.join(otherDir, "authority.json")), { mode: 0o600 });
  const swapStat = fs.lstatSync(tempSwap);
  assert.equal(swapStat.dev, beforeStat.dev);
  assert.equal(swapStat.size, beforeStat.size);

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (targetFd === undefined && path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });

  const origFstatSync = fs.fstatSync;
  let fstatCalls = 0;
  let swapped = false;
  t.mock.method(fs, "fstatSync", (fd, ...rest) => {
    const stat = origFstatSync(fd, ...rest);
    if (fd === targetFd && ++fstatCalls === 2 && !swapped) {
      swapped = true;
      fs.renameSync(tempSwap, file);
    }
    return stat;
  });

  assert.throws(() => store.readInstanceIdentity(), /authority record changed while reading/);
  assert.equal(swapped, true);
  assert.equal(fstatCalls, 2);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  assert.notEqual(fs.lstatSync(file).ino, beforeStat.ino);
  assert.deepEqual(store.readInstanceIdentity(), expectedOtherId);
});

storeTest("readInstanceIdentity refuses mid-read same-inode mutation of authority.json", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const beforeIno = fs.lstatSync(file).ino;

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (targetFd === undefined && path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });

  const origReadSync = fs.readSync;
  let mutated = false;
  t.mock.method(fs, "readSync", (fd, ...rest) => {
    if (fd === targetFd && !mutated) {
      mutated = true;
      const count = origReadSync(fd, ...rest);
      fs.appendFileSync(file, " ");
      return count;
    }
    return origReadSync(fd, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /authority record changed while reading/);
  assert.equal(mutated, true);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  assert.equal(fs.lstatSync(file).ino, beforeIno);
});

storeTest("readInstanceIdentity refuses mid-read same-size metadata mutation of authority.json", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const beforeIno = fs.lstatSync(file).ino;
  const beforeSize = fs.lstatSync(file).size;

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });

  const origReadSync = fs.readSync;
  let mutated = false;
  t.mock.method(fs, "readSync", (fd, ...rest) => {
    if (fd === targetFd && !mutated) {
      mutated = true;
      fs.chmodSync(file, 0o400);
    }
    return origReadSync(fd, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /authority record changed while reading/);
  assert.equal(mutated, true);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  assert.equal(fs.lstatSync(file).ino, beforeIno);
  assert.equal(fs.lstatSync(file).size, beforeSize);
  fs.chmodSync(file, 0o600);
});

storeTest("readInstanceIdentity refuses mid-read same-size in-place nonce rewrite of authority.json", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");

  const raw = fs.readFileSync(file, "utf8");
  const parsed = JSON.parse(raw);
  const needle = `"enrollmentNonce":"${parsed.enrollmentNonce}"`;
  const pos = raw.indexOf(needle);
  assert.ok(pos >= 0);
  const digitCharPos = pos + '"enrollmentNonce":"'.length;
  const offset = Buffer.byteLength(raw.slice(0, digitCharPos), "utf8");
  const origDigit = parsed.enrollmentNonce[0];
  const flippedDigit = origDigit === "0" ? "1" : "0";
  const expectedRewrittenNonce = flippedDigit + parsed.enrollmentNonce.slice(1);
  const rewrittenRaw = raw.slice(0, digitCharPos) + flippedDigit + raw.slice(digitCharPos + 1);
  assert.equal(Buffer.byteLength(rewrittenRaw, "utf8"), Buffer.byteLength(raw, "utf8"));
  const rewrittenParsed = JSON.parse(rewrittenRaw);
  assert.equal(rewrittenParsed.enrollmentNonce, expectedRewrittenNonce);
  assert.equal(JSON.stringify(rewrittenParsed) + "\n", rewrittenRaw);

  const past = new Date(Date.now() - 2000);
  fs.utimesSync(file, past, past);
  const beforeStat = fs.lstatSync(file);

  const origOpenSync = fs.openSync;
  let targetFd;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const fd = origOpenSync(target, ...rest);
    if (targetFd === undefined && path.resolve(String(target)) === file) targetFd = fd;
    return fd;
  });

  const origReadSync = fs.readSync;
  let mutated = false;
  t.mock.method(fs, "readSync", (fd, ...rest) => {
    if (fd === targetFd && !mutated) {
      mutated = true;
      const wfd = origOpenSync(file, "r+");
      try {
        const written = fs.writeSync(wfd, Buffer.from(flippedDigit, "utf8"), 0, 1, offset);
        assert.equal(written, 1);
      } finally {
        fs.closeSync(wfd);
      }
    }
    return origReadSync(fd, ...rest);
  });

  assert.throws(() => store.readInstanceIdentity(), /authority record changed while reading/);
  assert.equal(mutated, true);
  assert.throws(() => fs.fstatSync(targetFd), { code: "EBADF" });
  const afterStat = fs.lstatSync(file);
  assert.equal(afterStat.ino, beforeStat.ino);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mode, beforeStat.mode);
  assert.equal(afterStat.nlink, 1);
  assert.notEqual(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(store.readInstanceIdentity().enrollmentNonce, expectedRewrittenNonce);
});

storeTest("readInstanceIdentity refuses hardlinks, symlinks, unsafe modes, corrupt records, and invalid UTF-8", t => {
  const { root, dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const validBytes = fs.readFileSync(file);

  // Hardlink nlink === 2 refused.
  const hardlink = path.join(root, "hardlink.json");
  fs.linkSync(file, hardlink);
  assert.throws(() => store.readInstanceIdentity(), /invalid authority file/);
  fs.unlinkSync(hardlink);

  // Unsafe file mode 0o620 refused.
  fs.chmodSync(file, 0o620);
  assert.throws(() => store.readInstanceIdentity(), /invalid authority file/);
  fs.chmodSync(file, 0o600);

  // Corrupt authority record refused.
  fs.writeFileSync(file, "{}\n", { mode: 0o600 });
  assert.throws(() => store.readInstanceIdentity(), /corrupt authority record/);
  assert.equal(fs.readFileSync(file, "utf8"), "{}\n");
  fs.writeFileSync(file, validBytes, { mode: 0o600 });

  // Invalid UTF-8 refused.
  fs.writeFileSync(file, Buffer.from([0xff, 0x0a]), { mode: 0o600 });
  assert.throws(() => store.readInstanceIdentity());
  fs.writeFileSync(file, validBytes, { mode: 0o600 });

  // Symlink authority.json refused.
  const target = path.join(root, "real-authority.json");
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  assert.throws(() => store.readInstanceIdentity(), /invalid authority file/);
});

storeTest("authorityFile readUnlocked and read refuse invalid UTF-8 bytes even when lenient decoding would parse", t => {
  const { dir } = fixture(t);
  fs.mkdirSync(dir, { mode: 0o700 });
  const badBytes = Buffer.concat([
    Buffer.from(`{"enrollmentNonce":"${"a".repeat(64)}","note":"`),
    Buffer.from([0x80]),
    Buffer.from('"}\n'),
  ]);
  // Verify non-tautological behavior: lenient UTF-8 decoding succeeds and passes canonical JSON check.
  const lenient = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(badBytes);
  const text = lenient.endsWith("\n") ? lenient.slice(0, -1) : lenient;
  const parsed = JSON.parse(lenient);
  assert.equal(JSON.stringify(parsed), text);

  fs.writeFileSync(path.join(dir, "authority.json"), badBytes, { mode: 0o600 });
  const file = authorityFile(dir, record => record);
  assert.throws(() => file.readUnlocked(), TypeError);
  assert.throws(() => file.read(), TypeError);
});

storeTest("readInstanceIdentity refuses UTF-8 BOM prefix on authority.json", t => {
  const { dir } = fixture(t);
  const store = createAuthorityStore(dir, initial());
  const file = path.join(dir, "authority.json");
  const validBytes = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), validBytes]), { mode: 0o600 });
  assert.throws(() => store.readInstanceIdentity());
  assert.throws(() => authorityFile(dir, record => record).read());
});

// sts-27xi: every durable record adapter fsyncs the new file, renames it, then
// fsyncs the directory holding the new name, and a failed directory fsync
// surfaces as an error instead of an acknowledgement.
storeTest("record adapters order file fsync, rename, then directory fsync, and a failed directory fsync refuses", t => {
  const { root } = fixture(t);
  const parse = value => value;
  const record = { protocolVersion: 1, revision: 0 };
  const cases = [
    ["authority", dir => authorityFile(dir, parse, io), "authority.json", false],
    ["human", dir => humanAuthorityFile(dir, io), "human-authority.json", false],
    ["stop", dir => stopReceiptFile(dir, parse, io), "stop-evidence.json", true],
  ];
  let trace = [], failDirectoryAfterRename = false, renamed = false;
  const io = {
    fsyncSync(fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (fs.fstatSync(fd).isDirectory()) {
        trace.push(`dir:${path.relative(root, target) || "."}`);
        if (failDirectoryAfterRename && renamed) throw Error("injected directory fsync");
      } else {
        trace.push(target.endsWith(".tmp") ? "file:temp" : `file:${path.basename(target)}`);
      }
      fs.fsyncSync(fd);
    },
    renameSync(from, to) {
      trace.push(`rename:${path.basename(to)}`);
      fs.renameSync(from, to);
      renamed = true;
    },
  };
  for (const [name, open, recordName, syncsParent] of cases) {
    const dir = path.join(root, name);
    const file = open(dir);
    file.createDirectory();
    trace = []; renamed = false;
    file.replace(record);
    const location = syncsParent ? [`dir:${name}`, "dir:."] : [`dir:${name}`];
    assert.deepEqual(trace, ["file:temp", `rename:${recordName}`, ...location], `${name} replace`);
    if (file.sync) {
      trace = [];
      file.sync();
      assert.deepEqual(trace, [`file:${recordName}`, `dir:${name}`], `${name} sync`);
    }
    trace = []; renamed = false; failDirectoryAfterRename = true;
    assert.throws(() => file.replace({ ...record, revision: 1 }), /injected directory fsync/, `${name} replace refuses`);
    assert.deepEqual(trace.slice(0, 3), ["file:temp", `rename:${recordName}`, `dir:${name}`]);
    if (file.sync) {
      renamed = true;
      assert.throws(() => file.sync(), /injected directory fsync/, `${name} sync refuses`);
    }
    failDirectoryAfterRename = false;
  }
});
