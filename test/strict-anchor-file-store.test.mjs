// #99/X11: file-backed anchor store on disposable ext4 directories
// (lib/strict-anchor-file-store.mjs). Vectors 4, 5, 18 and 32 run on it from
// the coordinator and roll-forward files. Vector 20 is here, on real bytes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { anchorHeadOf, serializeAnchorHead } from "../lib/strict-anchor-head.mjs";
import { createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";
import { createAnchorDirectory, openAnchorFileStore } from "../lib/strict-anchor-file-store.mjs";
import { anchorDirectory, anchorStoreTest } from "./strict-anchor-file-fixture.mjs";

const ID = "a".repeat(64), OTHER = "b".repeat(64), T1 = "1".repeat(64), CTX = "../proj/s1", LOCK = ".anchor-lock";
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })) });
const head = n => anchorHeadOf("authority", authority(n));
const live = n => ({ status: "live", instanceId: ID, head: head(n) });
const PENDING = { instanceId: ID, token: T1, initialHead: serializeAnchorHead(head(0)) };
const open = (dir, over = {}, io) => openAnchorFileStore(dir, { contextKey: CTX, kind: "authority", ...over }, io);
const put = (dir, n, io) => { const s = open(dir, {}, io); s.withLock(() => s.writeEntry(CTX, live(n))); };
const putPending = (dir, io) => { const s = open(dir, {}, io); s.withLock(() => s.writePending(CTX, PENDING)); };
const count = dir => { const s = open(dir); return s.withLock(() => s.readEntry(ID))?.head.prefixes.journal.count ?? null; };
const fileOf = (dir, prefix) => path.join(dir, fs.readdirSync(dir).find(name => name.startsWith(prefix)));
const verify = (dir, n, io) => createAnchorCoordinator(open(dir, {}, io)).verifyRead({ kind: "authority", instanceId: ID, contextKey: CTX,
  snapshot: { state: "valid", record: authority(n) }, locked: true, prove() {} });
const enroll = (dir, io) => createAnchorCoordinator(open(dir, {}, io)).enroll({ kind: "authority", instanceId: ID, contextKey: CTX, token: T1,
  initialRecord: authority(0), storeAbsent: () => true, create: () => assert.fail("must not create"), prove() {} });
const code = value => error => { assert.equal(error.code, value, error.stack); return true; };

anchorStoreTest("names are hashed, files private, absence is null, and calls need the lock and the binding", t => {
  const dir = anchorDirectory(t), s = open(dir);
  for (const call of [() => s.readEntry(ID), () => s.readPending(CTX), () => s.readLiveEntries(CTX), () => s.writeEntry(CTX, live(0)),
    () => s.writePending(CTX, PENDING), () => s.clearPending(CTX, PENDING)]) assert.throws(call, code("ANCHOR_REFUSED"));
  s.withLock(() => {
    assert.equal(s.readEntry(ID), null);
    assert.equal(s.readPending(CTX), null);
    assert.deepEqual(s.readLiveEntries(CTX), []);
    s.writePending(CTX, PENDING);
    assert.deepEqual(s.readPending(CTX), PENDING);
    assert.throws(() => s.writePending(CTX, PENDING), code("ANCHOR_REFUSED")); // never replaced
    assert.throws(() => s.clearPending(CTX, { ...PENDING, token: OTHER }), code("ANCHOR_REFUSED"));
    s.writeEntry(CTX, live(2));
    for (const name of fs.readdirSync(dir).filter(item => item !== LOCK)) {
      assert.match(name, /^(entry-[0-9a-f]{64}-[0-9a-f]{64}|pending-[0-9a-f]{64})$/);
      assert.equal(fs.statSync(path.join(dir, name)).mode & 0o7777, 0o600);
    }
    s.clearPending(CTX, PENDING);
    assert.equal(s.readPending(CTX), null);
    assert.deepEqual(s.readLiveEntries(CTX), [live(2)]);
    for (const call of [() => s.readPending("x"), () => s.readLiveEntries("x"), () => s.writeEntry("x", live(3)), () => s.writePending("x", PENDING),
      () => s.clearPending("x", PENDING), () => s.readEntry("../x"), () => s.writeEntry(CTX, { ...live(0), head: anchorHeadOf("journal", { entries: [] }) }),
      () => s.writePending(CTX, { ...PENDING, initialHead: serializeAnchorHead(head(1)) }),
      () => s.writePending(CTX, { ...PENDING, initialHead: serializeAnchorHead(anchorHeadOf("journal", { entries: [] })) }), () => s.writePending(CTX, { ...PENDING, token: "bad" }),
    ]) assert.throws(call, code("ANCHOR_REFUSED"));
    s.writeEntry(CTX, { ...live(2), status: "retired" });
    assert.throws(() => s.writeEntry(CTX, live(3)), code("ANCHOR_REFUSED")); // permanent
    assert.deepEqual(s.readLiveEntries(CTX), []);
  });
  assert.equal(verify(dir, 2).code, "instance-retired");
  const thrown = open(dir), other = open(dir, { contextKey: "another" });
  assert.throws(() => thrown.withLock(() => { throw Error("caller"); }), /caller/);
  // Someone else's lock does not count, after a success, a throw or no use at all.
  other.withLock(() => { for (const handle of [s, thrown, open(dir)]) assert.throws(() => handle.readEntry(ID), code("ANCHOR_REFUSED")); });
  const long = "c".repeat(8000), big = open(dir, { contextKey: long });
  assert.throws(() => big.withLock(() => big.writePending(long, PENDING)), code("ANCHOR_REFUSED"));
  for (const over of [{ contextKey: "" }, { contextKey: "a\0b" }, { kind: "other" }]) assert.throws(() => open(dir, over), code("ANCHOR_REFUSED"));
});

anchorStoreTest("corrupt, oversized, mismatched or unsafe files refuse and are not rewritten (vector 20)", t => {
  const edit = change => file => fs.writeFileSync(file, change(fs.readFileSync(file)));
  const json = change => edit(bytes => JSON.stringify(change(JSON.parse(bytes))));
  const replaceWith = make => file => { fs.renameSync(file, path.join(path.dirname(path.dirname(file)), "moved")); make(file); };
  const damage = {
    empty: edit(() => ""), truncated: edit(b => b.subarray(0, -1)), newline: edit(b => `${b}\n`), BOM: edit(b => `﻿${b}`),
    oversized: edit(b => b + " ".repeat(9000)), "extra field": json(v => ({ ...v, zz: 1 })), format: json(v => ({ ...v, format: "x" })),
    context: json(v => ({ ...v, contextKey: "other" })), instance: json(v => ({ ...v, instanceId: "short" })),
    mode: file => fs.chmodSync(file, 0o640), "hard link": file => fs.linkSync(file, path.join(path.dirname(path.dirname(file)), "link")),
    symlink: replaceWith(file => fs.symlinkSync("../moved", file)), directory: replaceWith(file => fs.mkdirSync(file)),
    FIFO: replaceWith(file => execFileSync("mkfifo", ["-m", "600", file])),
  };
  const state = file => { const s = fs.lstatSync(file, { bigint: true });
    return [s.ino, s.mode, s.mtimeNs, s.isFile() ? fs.readFileSync(file, "latin1") : null]; };
  const io = { fsyncSync() {} }; // durability is not under test here, and the table is large
  for (const [name, hurt] of Object.entries(damage)) for (const prefix of ["entry-", "pending-"]) {
    const dir = anchorDirectory(t), s = open(dir, {}, io);
    if (prefix === "entry-") put(dir, 2, io); else putPending(dir, io);
    const file = fileOf(dir, prefix); hurt(file);
    const before = state(file), write = prefix === "entry-" ? () => s.writeEntry(CTX, live(3)) : () => s.clearPending(CTX, PENDING);
    for (const call of [() => verify(dir, prefix === "entry-" ? 3 : 0, io), () => enroll(dir, io), () => s.withLock(write)])
      assert.throws(call, code("ANCHOR_REFUSED"), `${prefix} ${name}`);
    assert.deepEqual(state(file), before, `${prefix} ${name}`);
    assert.equal(fs.existsSync(path.join(dir, LOCK)), false);
  }
  const dir = anchorDirectory(t); put(dir, 2);
  for (const over of [{ contextKey: "other" }, { kind: "journal" }]) { // the same instance under another binding is not absence
    const s = open(dir, over);
    assert.throws(() => s.withLock(() => s.readEntry(ID)), code("ANCHOR_REFUSED"));
  }
  fs.writeFileSync(path.join(dir, "entry-renamed"), "");
  assert.throws(() => count(dir), code("ANCHOR_REFUSED"));
});

anchorStoreTest("a corrupt sibling, a leftover temp and an unsynced name are never read as absent or durable", t => {
  const dir = anchorDirectory(t); put(dir, 2);
  const file = fileOf(dir, "entry-"), temp = path.join(dir, `.anchor-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.tmp`);
  fs.copyFileSync(file, temp);
  assert.equal(count(dir), 2);
  assert.equal(fs.existsSync(temp), true);
  const synced = [];
  const s = open(dir, {}, { fsyncSync: fd => { synced.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); fs.fsyncSync(fd); } });
  s.withLock(() => { assert.ok(synced.includes(dir), "synced on acquire"); synced.length = 0; });
  assert.ok(synced.includes(dir), "synced on release");
  fs.writeFileSync(file, "junk");
  assert.throws(() => s.withLock(() => s.readLiveEntries(CTX)), code("ANCHOR_REFUSED"));
});

anchorStoreTest("only a null instance ID skips the entry lookup, and the pending entry is still read", t => {
  const dir = anchorDirectory(t); putPending(dir);
  const read = instanceId => createAnchorCoordinator(open(dir)).verifyRead({ kind: "authority", instanceId, contextKey: CTX,
    snapshot: { state: "absent" }, locked: true, prove() {} });
  assert.equal(read(null).code, "store-missing");
  for (const id of ["", 0, false, undefined]) assert.throws(() => read(id), code("ANCHOR_REFUSED"));
  fs.writeFileSync(fileOf(dir, "pending-"), "junk");
  assert.throws(() => read(null), code("ANCHOR_REFUSED"));
});

anchorStoreTest("a file replaced or removed around a read refuses", t => {
  for (const after of [false, true, "keep"]) { // "keep": the old inode stays linked elsewhere, so only its path changed
    const dir = anchorDirectory(t); put(dir, 2);
    const file = fileOf(dir, "entry-"), real = fs.openSync;
    const swap = () => { fs.copyFileSync(file, `${dir}-copy`); fs.renameSync(`${dir}-copy`, file); };
    const mock = t.mock.method(fs, "openSync", (target, ...rest) => {
      if (target !== file) return real(target, ...rest);
      if (!after) swap();
      const fd = real(target, ...rest);
      if (after === "keep") fs.linkSync(file, `${dir}-keep`);
      if (after) swap();
      return fd;
    });
    assert.throws(() => count(dir), code("ANCHOR_REFUSED"), `after open: ${after}`);
    mock.mock.restore();
    assert.equal(count(dir), 2);
  }
  const dir = anchorDirectory(t); put(dir, 2); // listed, then gone: not absence
  const real = fs.readdirSync;
  t.mock.method(fs, "readdirSync", target => { const names = real(target); if (target === dir) fs.unlinkSync(path.join(dir, names.find(name => name.startsWith("entry-")))); return names; });
  assert.throws(() => count(dir), error => error.code === "ANCHOR_REFUSED" && /missing/.test(error.cause.message));
});

anchorStoreTest("the directory must be private, real and ext4, and is never adopted", t => {
  const dir = anchorDirectory(t); put(dir, 2);
  assert.throws(() => createAnchorDirectory(dir), { code: "EEXIST" });
  fs.chmodSync(dir, 0o750);
  assert.throws(() => count(dir), code("ANCHOR_LOCK_FAILED"));
  fs.chmodSync(dir, 0o700);
  fs.symlinkSync(dir, `${dir}-link`);
  assert.throws(() => count(`${dir}-link`), code("ANCHOR_LOCK_FAILED"));
  const s = open(dir); // loosened, or the lock removed, while held
  assert.throws(() => s.withLock(() => { fs.chmodSync(dir, 0o750); try { s.readEntry(ID); } finally { fs.chmodSync(dir, 0o700); } }), code("ANCHOR_REFUSED"));
  assert.throws(() => s.withLock(() => { fs.renameSync(path.join(dir, LOCK), `${dir}-l`); try { s.readEntry(ID); } finally { fs.renameSync(`${dir}-l`, path.join(dir, LOCK)); } }), code("ANCHOR_REFUSED"));
  assert.equal(count(dir), 2);
});
const tmpfs = (() => { try { return fs.statfsSync("/dev/shm").type === 0x01021994; } catch { return false; } })();
test("tmpfs is refused", { skip: !tmpfs && "/dev/shm is not tmpfs" }, () => {
  const dir = `/dev/shm/skel-anchor-${process.pid}`;
  assert.throws(() => createAnchorDirectory(dir), /only ext4/);
  assert.equal(fs.existsSync(dir), false);
});

anchorStoreTest("a fault at each write step is a clean failure or an unknown outcome, never success or absence", t => {
  const fail = () => { throw Object.assign(Error("EIO"), { code: "EIO" }); };
  const io = { fsyncSync: (...args) => fs.fsyncSync(...args), renameSync: (...args) => fs.renameSync(...args) }; // see the mocks below
  // Faults are armed inside the lock, so counts cover only the write itself.
  // [label, method, name prefix of its first argument, nth such call, effect, code, entry count afterwards]
  const rows = [
    ["temp open", "openSync", ".anchor-", 1, fail, "ANCHOR_WRITE_FAILED", 2],
    ["temp write", "writeFileSync", "", 1, fail, "ANCHOR_WRITE_FAILED", 2],
    ["temp fsync", "fsyncSync", "", 1, fail, "ANCHOR_WRITE_FAILED", 2],
    ["rename not done", "renameSync", "", 1, fail, "ANCHOR_OUTCOME_UNKNOWN", 2],
    ["rename done, error reported", "renameSync", "", 1, (real, args) => { real(...args); fail(); }, "ANCHOR_OUTCOME_UNKNOWN", 3],
    ["rename lost", "renameSync", "", 1, (real, args) => fs.unlinkSync(args[0]), "ANCHOR_OUTCOME_UNKNOWN", 2],
    ["directory fsync", "fsyncSync", "", 2, fail, "ANCHOR_OUTCOME_UNKNOWN", 3],
    ["readback open", "openSync", "entry-", 2, fail, "ANCHOR_OUTCOME_UNKNOWN", 3],
  ];
  const inject = (method, prefix, nth, effect) => {
    const real = fs[method]; let calls = 0;
    return t.mock.method(fs, method, (...args) =>
      path.basename(String(args[0])).startsWith(prefix) && ++calls === nth ? effect(real, args) : real(...args));
  };
  for (const [label, method, prefix, nth, effect, expected, left] of rows) {
    const dir = anchorDirectory(t); put(dir, 2);
    const s = open(dir, {}, io);
    assert.throws(() => s.withLock(() => {
      const mock = inject(method, prefix, nth, effect);
      try { s.writeEntry(CTX, live(3)); } finally { mock.mock.restore(); }
    }), code(expected), label);
    assert.equal(count(dir), left, label);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(".")), [], label); // no lock or temp left
  }
  for (const [label, method, effect, remains] of [["unlink", "unlinkSync", fail, true], ["directory fsync after unlink", "fsyncSync", fail, false],
    ["unlink lost", "unlinkSync", () => {}, true]]) {
    const dir = anchorDirectory(t); putPending(dir);
    const s = open(dir, {}, io);
    assert.throws(() => s.withLock(() => {
      const mock = inject(method, "", 1, effect);
      try { s.clearPending(CTX, PENDING); } finally { mock.mock.restore(); }
    }), code("ANCHOR_OUTCOME_UNKNOWN"), label);
    assert.equal(s.withLock(() => s.readPending(CTX)) !== null, remains, label);
  }
  for (const nth of [1, 2]) { // creation is not reported before both directory syncs
    let calls = 0;
    assert.throws(() => createAnchorDirectory(path.join(path.dirname(anchorDirectory(t)), "new"),
      { fsyncSync: fd => ++calls === nth ? fail() : fs.fsyncSync(fd) }), /EIO/);
  }
  const dir = anchorDirectory(t), s = open(dir); let mock; // the write landed but the release failed
  assert.throws(() => s.withLock(() => { s.writeEntry(CTX, live(2)); mock = inject("rmdirSync", "", 1, fail); }), code("ANCHOR_OUTCOME_UNKNOWN"));
  mock.mock.restore();
  assert.throws(() => count(dir), code("ANCHOR_LOCKED")); // left for the host
});

anchorStoreTest("lock contention fails fast, across processes and reentrantly, and a dead holder's lock stays", { timeout: 60000 }, async t => {
  const dir = anchorDirectory(t); put(dir, 2);
  const url = new URL("../lib/strict-anchor-file-store.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs"; import { openAnchorFileStore } from ${JSON.stringify(url)};
    openAnchorFileStore(process.argv[1], { contextKey: "another", kind: "journal" }).withLock(() => {
      fs.writeSync(1, "held"); fs.readSync(0, Buffer.alloc(1)); });`, dir], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  await once(child.stdout, "data");
  assert.throws(() => verify(dir, 3), code("ANCHOR_LOCKED"));
  const exited = once(child, "exit");
  child.kill("SIGKILL"); await exited;
  for (let i = 0; i < 2; i++) assert.throws(() => verify(dir, 3), code("ANCHOR_LOCKED"));
  fs.rmSync(path.join(dir, LOCK), { recursive: true }); // deliberate host cleanup
  assert.equal(count(dir), 2); // the refused calls wrote nothing
  assert.deepEqual(verify(dir, 3), { action: "accept" });
  const s = open(dir);
  s.withLock(() => {
    assert.throws(() => s.withLock(() => {}), code("ANCHOR_LOCKED"));
    assert.equal(s.readEntry(ID).head.prefixes.journal.count, 3);
  });
});
