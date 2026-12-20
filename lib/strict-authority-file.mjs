// Trusted outside-host storage only: no authentication, listener, activation,
// hostile same-user path protection, or network-filesystem durability claim.
// The host owns this directory and its ancestors outside the agent boundary.
// This adapter serializes cooperating processes; it cannot make host content
// observations atomic with workspace writes. Never recover a leftover lock
// automatically: the host must reconcile unknown outcomes before removing it.
// Normal completion removes only this invocation's lock and temporary file.
// Ownership/path checks detect misconfiguration, not hostile path-swap races.
import fs from "node:fs";
import { parseHumanAuthorityRecord } from "./strict-human-authority.mjs";
import { parseStrictPublicationPointer } from "./strict-publication.mjs";
import { MAX_PUBLICATION_JOURNAL_BYTES } from "./strict-publication-journal.mjs";
import { requireStoreFilesystem } from "./strict-storage-filesystem.mjs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";

const RECORD = "authority.json", LOCK = ".authority-lock", HOLDER = "holder.json";
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const requireLinux = () => { if (process.platform !== "linux") throw Error("authority storage requires Linux directory fsync"); };
const privateOwned = stat => stat.uid === process.geteuid() && !(stat.mode & 0o022);
function requireAncestors(dir) {
  for (let current = path.resolve(dir);; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
      ![0, process.geteuid()].includes(stat.uid) || ((stat.mode & 0o022) && !(stat.mode & 0o1000)))
      throw Error("unsafe authority ancestor");
    if (path.dirname(current) === current) break;
  }
}
const requireDirectory = dir => {
  requireAncestors(path.dirname(dir));
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwned(stat)) throw Error("unsafe authority directory");
  requireStoreFilesystem(dir, { operation: "open", identity: stat });
};

function createPrivateDirectory(dir) {
  const parent = path.dirname(dir);
  requireAncestors(parent);
  requireStoreFilesystem(parent, { operation: "create" });
  fs.mkdirSync(dir, { mode: 0o700 });
}

function processIdentity(pid) {
  const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const tail = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
  return { startTime: tail[19], state: tail[0] };
}
const bootId = () => fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
function holderIdentity() {
  return { pid: process.pid, bootId: bootId(), startTime: processIdentity(process.pid).startTime };
}

/** Nonmutating recovery hints only. Even an abandoned lock is NEVER removed.
 * Stop all writers and reconcile the record before manual host cleanup.
 */
function inspectLockStore(directory, lockName, tempPattern, { exactPrivate = false } = {}) {
  requireLinux();
  const dir = path.resolve(directory);
  requireDirectory(dir);
  if (exactPrivate && (fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe stop evidence directory");
  let status = "absent", holder = null;
  try {
    const lock = path.join(dir, lockName);
    requireDirectory(lock);
    status = "unknown";
    const file = path.join(lock, HOLDER), stat = fs.lstatSync(file);
    if (!stat.isFile() || !privateOwned(stat) || stat.size > 4096) throw Error("unsafe holder");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || Object.keys(parsed).sort().join() !== "bootId,pid,startTime" ||
      !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 ||
      typeof parsed.bootId !== "string" || !/^[0-9a-f-]{36}$/.test(parsed.bootId) ||
      typeof parsed.startTime !== "string" || !/^\d+$/.test(parsed.startTime)) throw Error("invalid holder");
    holder = Object.freeze({ ...parsed });
    if (parsed.bootId !== bootId()) status = "abandoned";
    else {
      try {
        const actual = processIdentity(parsed.pid);
        status = actual.startTime !== parsed.startTime || ["Z", "X"].includes(actual.state) ? "abandoned" : "held";
      } catch (error) { status = error.code === "ENOENT" || error.code === "ESRCH" ? "abandoned" : "unknown"; }
    }
  } catch (error) {
    // A missing holder isn't an absent lock. A malformed/symlink lock is unknown.
    try { fs.lstatSync(path.join(dir, lockName)); status = "unknown"; }
    catch (missing) { status = missing.code === "ENOENT" ? "absent" : "unknown"; }
  }
  const orphanTemps = fs.readdirSync(dir).filter(name => {
    if (!tempPattern.test(name)) return false;
    const stat = fs.lstatSync(path.join(dir, name));
    return stat.isFile() && !stat.isSymbolicLink() && privateOwned(stat) && stat.nlink === 1;
  });
  return Object.freeze({ lock: status, holder, orphanTemps: Object.freeze(orphanTemps),
    recoveryHint: "Temporary names are candidates only. Stop all writers and reconcile unknown outcomes before manual outside-host cleanup; never expire locks automatically." });
}
export function inspectAuthorityStore(directory) {
  return inspectLockStore(directory, LOCK, /^\.authority-[0-9a-f-]{36}\.tmp$/);
}
export function inspectStopReceiptStore(directory) {
  return inspectLockStore(directory, STOP_LOCK, /^\.stop-evidence-[0-9a-f-]{36}\.tmp$/, { exactPrivate: true });
}

// Narrow operation seam for deterministic storage-fault tests, never a mode
// switch. Production callers use the real defaults. No injected result bypass.
function operations(overrides) {
  return { fsyncSync: overrides?.fsyncSync ?? fs.fsyncSync,
    renameSync: overrides?.renameSync ?? fs.renameSync };
}
function syncDirectory(dir, io) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  try { io.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function assertUnlocked(dir, lockName = LOCK) {
  requireDirectory(dir);
  try { fs.lstatSync(path.join(dir, lockName)); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  throw Error("authority lock held");
}
function decodeStoredRecord(bytes, parseRecord, recordName) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = JSON.parse(raw);
  if (recordName === RECORD && parsed && Object.hasOwn(parsed, "enrollmentNonce")) {
    // Require the writer's encoding for nonce-bearing records. Legacy records
    // still go through the existing replay validation with their original JSON tolerance.
    const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    if (JSON.stringify(parsed) !== text) throw Error("noncanonical authority record");
  }
  const record = parseRecord(parsed);
  if (!record) throw Error("corrupt authority record");
  return record;
}
function readRecord(dir, parseRecord, recordName = RECORD) {
  requireDirectory(dir);
  const file = path.join(dir, recordName), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || !privateOwned(stat) || stat.size > MAX_RECORD_BYTES) throw Error("invalid authority file");
  // O_NONBLOCK: a FIFO swapped in after the lstat opens without blocking, and
  // the fstat below then refuses it (#78, sts-wlpe).
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || !privateOwned(opened) || opened.size > MAX_RECORD_BYTES) throw Error("invalid authority file");
    const bytes = fs.readFileSync(fd);
    return decodeStoredRecord(bytes, parseRecord, recordName);
  } finally { fs.closeSync(fd); }
}
function readRecordUnlocked(dir, parseRecord, recordName = RECORD, beforeClose = null) {
  requireDirectory(dir);
  const file = path.join(dir, recordName), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || !privateOwned(stat) || stat.nlink !== 1
    || stat.size <= 0 || stat.size > MAX_RECORD_BYTES) {
    throw Error("invalid authority file");
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || !privateOwned(before) || before.nlink !== 1
      || before.size <= 0 || before.size > MAX_RECORD_BYTES
      || before.dev !== stat.dev || before.ino !== stat.ino) {
      throw Error("invalid authority file");
    }
    const bytes = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size !== before.size) throw Error("authority record changed while reading");
    // mtimeMs/ctimeMs equality relies on host filesystem timestamp resolution
    // (nanoseconds on ext4/tmpfs, coarser on some filesystems). Store writers
    // always write a temp file and rename under .authority-lock rather than
    // rewriting in place, so this limit applies only to hostile in-place edits.
    const after = fs.fstatSync(fd);
    if (!after.isFile() || !privateOwned(after) || after.nlink !== 1 || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.mode !== before.mode) {
      throw Error("authority record changed while reading");
    }
    const record = decodeStoredRecord(bytes.subarray(0, size), parseRecord, recordName);
    beforeClose?.(fd, before);
    return record;
  } finally { fs.closeSync(fd); }
}
function syncRecord(dir, io, recordName = RECORD) {
  const fd = fs.openSync(path.join(dir, recordName), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { if (!fs.fstatSync(fd).isFile()) throw Error("invalid authority file"); io.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  syncDirectory(dir, io);
}
function replaceRecordFile(dir, bytes, io, recordName, tempPrefix) {
  const temp = path.join(dir, `${tempPrefix}${randomUUID()}.tmp`);
  let owned = false;
  try {
    const fd = fs.openSync(temp, "wx", 0o600); owned = true;
    try { fs.writeFileSync(fd, bytes); io.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    io.renameSync(temp, path.join(dir, recordName));
    owned = false;
  } finally {
    // Remove only the temporary file created by this invocation, never locks
    // or a record belonging to another process.
    if (owned) fs.unlinkSync(temp);
  }
}
function writeRecord(dir, record, io, recordName) {
  replaceRecordFile(dir, JSON.stringify(record) + "\n", io, recordName, ".authority-");
  syncDirectory(dir, io);
}

const CURRENT = "current.json", MAX_POINTER_BYTES = 1024, PUBLICATION_JOURNAL = "publication-journal";
const PUBLICATION_KEY = "publication-key", PUBLICATION_KEY_BYTES = 32;
function readBoundedPublicationFile(dir, name, limit, label, decode, acceptStat = () => true) {
  requireDirectory(dir);
  const file = path.join(dir, name);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    requireDirectory(dir);
    return null;
  }
  const valid = entry => entry.isFile() && privateOwned(entry) && entry.nlink === 1
    && entry.size > 0 && entry.size <= limit && acceptStat(entry);
  if (!valid(stat)) throw Error(`invalid ${label} file`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!valid(before) || before.dev !== stat.dev || before.ino !== stat.ino) throw Error(`invalid ${label} file`);
    const bytes = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(fd);
    if (!valid(after) || size !== before.size
      || ["size", "mtimeMs", "ctimeMs", "mode"].some(key => before[key] !== after[key])) {
      throw Error(`${label} changed while reading`);
    }
    return decode(bytes.subarray(0, size), fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readCurrent(dir, projectId, onRead) {
  return readBoundedPublicationFile(dir, CURRENT, MAX_POINTER_BYTES, "publication pointer", (bytes, fd) => {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const current = parseStrictPublicationPointer(JSON.parse(raw), projectId);
    if (!current) throw Error("invalid publication pointer record");
    onRead?.(current, fd);
    return current;
  });
}

// A host-owned publication transaction serializes this handle with its journal.
// Replacement installs a synced file. The coordinator must then call sync
// before it records completion or releases readers.
export function openPublicationPointerFile(directory, projectId, storageOperations) {
  if (process.platform !== "linux") throw Error("publication pointer storage requires Linux directory fsync");
  const dir = path.resolve(directory), io = operations(storageOperations);
  requireDirectory(dir);
  function expectedPointer(value) {
    const pointer = parseStrictPublicationPointer(value, projectId);
    if (!pointer) throw Error("invalid publication pointer record");
    return pointer;
  }
  return Object.freeze({
    read: () => readCurrent(dir, projectId),
    replace(value) {
      const pointer = expectedPointer(value);
      readCurrent(dir, projectId);
      replaceRecordFile(dir, JSON.stringify(pointer) + "\n", io, CURRENT, ".publication-pointer-");
      return true;
    },
    sync(value) {
      const expected = expectedPointer(value);
      const current = readCurrent(dir, projectId, (actual, fd) => {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error("publication pointer does not match");
        io.fsyncSync(fd);
      });
      if (!current) throw Error("publication pointer is missing");
      syncDirectory(dir, io);
      syncDirectory(path.dirname(dir), io);
      return true;
    },
  });
}
// Fixed journal bytes written under the same lock as the publication pointer.
export function publicationJournalFile(directory, storageOperations) {
  if (process.platform !== "linux") throw Error("publication journal storage requires Linux directory fsync");
  const dir = path.resolve(directory), io = operations(storageOperations);
  function syncLocation() {
    syncDirectory(dir, io);
    syncDirectory(path.dirname(dir), io);
  }
  function replace(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_PUBLICATION_JOURNAL_BYTES) {
      throw Error("invalid publication journal bytes");
    }
    requireDirectory(dir);
    replaceRecordFile(dir, bytes, io, PUBLICATION_JOURNAL, ".publication-journal-");
    syncLocation();
  }
  function requirePrivateKeyDirectory() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe publication key directory");
  }
  return Object.freeze({
    initialize(createEmpty, provisionKey) {
      createPrivateDirectory(dir);
      const release = acquireLock(dir, io, ".publication-lock");
      try {
        if (!provisionKey) {
          replace(createEmpty());
          return;
        }
        requirePrivateKeyDirectory();
        const key = randomBytes(PUBLICATION_KEY_BYTES);
        try {
          const empty = createEmpty(key);
          const fd = fs.openSync(path.join(dir, PUBLICATION_KEY), "wx", 0o600);
          try { fs.writeFileSync(fd, key); io.fsyncSync(fd); }
          finally { fs.closeSync(fd); }
          syncLocation();
          replace(empty);
        } finally { key.fill(0); }
      } finally { release(); }
    },
    acquireLock: () => acquireLock(dir, io, ".publication-lock"),
    withKey(useKey) {
      requirePrivateKeyDirectory();
      const result = readBoundedPublicationFile(dir, PUBLICATION_KEY, PUBLICATION_KEY_BYTES, "publication key", key => {
        try { return useKey(key); } finally { key.fill(0); }
      }, stat => stat.size === PUBLICATION_KEY_BYTES && (stat.mode & 0o7777) === 0o600);
      if (result === null) throw Error("publication key is missing");
      return result;
    },
    read() {
      const bytes = readBoundedPublicationFile(dir, PUBLICATION_JOURNAL, MAX_PUBLICATION_JOURNAL_BYTES, "publication journal", (data, fd) => {
        io.fsyncSync(fd);
        return data;
      });
      if (bytes === null) throw Error("publication journal is missing");
      syncLocation();
      return bytes;
    },
    replace,
  });
}

function acquireLock(dir, io, lockName = LOCK, reportBusy = false) {
  requireDirectory(dir);
  const lock = path.join(dir, lockName);
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    // Only a collision at this exact mkdir proves we have written nothing.
    if (reportBusy && error.code === "EEXIST") {
      // The holder may already have released it since mkdir failed.
      const entry = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (!entry || entry.isDirectory()) return null;
    }
    throw error;
  }
  const holder = path.join(lock, HOLDER);
  let holderOwned = false;
  try {
    const fd = fs.openSync(holder, "wx", 0o600); holderOwned = true;
    try { fs.writeFileSync(fd, JSON.stringify(holderIdentity()) + "\n"); io.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    syncDirectory(lock, io);
    syncDirectory(dir, io);
    return release;
  } catch (error) {
    release();
    throw error;
  }
  function release() {
    if (holderOwned) fs.unlinkSync(holder);
    fs.rmdirSync(lock);
    syncDirectory(dir, io);
    // Creation may have renamed a valid record but failed to persist this
    // directory's entry in its parent. Reopen/retry must complete that barrier
    // too before acknowledging any result, including a journal duplicate.
    syncDirectory(path.dirname(dir), io);
  }
}

// The outside host provisions one private index shared by all its histories.
// Reads observe a complete installed file without contending for the writer lock.
export function launcherEnrollmentFile(dir, projectId, storageOperations) {
  requireLinux();
  const slot = "enrollment-" + createHash("sha256").update(projectId).digest("hex");
  const lock = "." + slot + "-lock";
  const name = slot + ".json", limit = 64 * 1024, io = operations(storageOperations);
  function verify() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe enrollment directory");
  }
  return Object.freeze({
    acquire() {
      verify();
      return acquireLock(dir, io, lock, true);
    },
    locked() {
      verify();
      return !!fs.lstatSync(path.join(dir, lock), { throwIfNoEntry: false });
    },
    read() {
      verify();
      return readBoundedPublicationFile(dir, name, limit, "launcher enrollment",
        bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        stat => (stat.mode & 0o7777) === 0o600);
    },
    replace(text) {
      verify();
      if (Buffer.byteLength(text) > limit) throw Error("oversize enrollment");
      replaceRecordFile(dir, text, io, name, "." + slot + "-");
      syncDirectory(dir, io);
    },
  });
}
// Internal fixed authority-file backend. The validator belongs to the adapter;
// no request-selected paths, writer callbacks, or durability modes are accepted.
export function authorityFile(directory, parseRecord, storageOperations) {
  return fixedFile(directory, parseRecord, storageOperations, RECORD);
}
export function humanAuthorityFile(directory, storageOperations) {
  return fixedFile(directory, parseHumanAuthorityRecord, storageOperations, "human-authority.json", true);
}
function fixedFile(directory, parseRecord, storageOperations, recordName, human = false) {
  requireLinux();
  const dir = path.resolve(directory), io = operations(storageOperations);
  const read = () => {
    if (human && fs.readdirSync(dir).includes(RECORD)) throw Error("mixed authority namespace");
    return readRecord(dir, parseRecord, recordName);
  };
  const readUnlocked = () => {
    if (human && fs.readdirSync(dir).includes(RECORD)) throw Error("mixed authority namespace");
    assertUnlocked(dir);
    return readRecordUnlocked(dir, parseRecord, recordName, (fd, before) => {
      assertUnlocked(dir);
      const current = fs.lstatSync(path.join(dir, recordName));
      if (!current.isFile() || current.isSymbolicLink()
        || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size) {
        throw Error("authority record changed while reading");
      }
    });
  };
  return Object.freeze({
    directory: dir,
    createDirectory() {
      createPrivateDirectory(dir);
    },
    acquireLock: () => acquireLock(dir, io),
    read,
    readUnlocked,
    replace(record) {
      requireDirectory(dir);
      writeRecord(dir, record, io, recordName);
    },
    sync() {
      requireDirectory(dir);
      syncRecord(dir, io, recordName);
    },
  });
}

// The same cooperating, fail-fast lock and parent barrier as other host stores.
export function managedOutputDirectory(directory, storageOperations) {
  requireLinux();
  const dir = path.resolve(directory), io = operations(storageOperations);
  function check() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe managed output store");
  }
  return Object.freeze({
    directory: dir,
    initialize() {
      createPrivateDirectory(dir);
      check();
      syncDirectory(dir, io);
      syncDirectory(path.dirname(dir), io);
    },
    check,
    acquireLock() {
      check();
      return acquireLock(dir, io, ".version-lock");
    },
    sync: target => syncDirectory(target, io),
    fsync: io.fsyncSync,
    install: io.renameSync,
  });
}

// One immutable file per enrolled generation. The caller holds the F5
// approval lock and checks this directory against the approved mount.
// An interrupted create consumes the slot, even if only a prefix landed.
export function stopRequestFile(dir, slot) {
  requireLinux();
  if (typeof slot !== "string" || !/^[a-f0-9]{64}$/.test(slot)) throw Error("invalid stop request slot");
  const name = slot + ".request";
  const pending = path.join(dir, slot + ".pending");
  const published = path.join(dir, name);
  const limit = 65 + 41 * 1024; // instance ID, LF and bounded supervisor message
  function check() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe stop request directory");
    try { fs.lstatSync(pending); throw Error("unfinished stop request"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  function readBytes(sync) {
    check();
    return readBoundedPublicationFile(dir, name, limit, "stop request", (bytes, fd) => {
      if (sync) {
        fs.fsyncSync(fd);
        syncDirectory(dir, fs);
      }
      return bytes;
    }, stat => (stat.mode & 0o7777) === 0o600);
  }
  return Object.freeze({
    read: () => readBytes(true),
    create(bytes) {
      check();
      if (!Buffer.isBuffer(bytes) || bytes.length <= 65 || bytes.length > limit) throw Error("invalid stop request");
      try { fs.lstatSync(published); throw Error("stop request already exists"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const fd = fs.openSync(pending, "wx", 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      // link is atomic and refuses an existing target. An interruption
      // before unlink leaves a pending name that blocks this generation.
      fs.linkSync(pending, published);
      syncDirectory(dir, fs);
      fs.unlinkSync(pending);
      syncDirectory(dir, fs);
      if (!bytes.equals(readBytes(false))) throw Error("stop request changed");
    },
  });
}

export const MAX_STOP_RECEIPT_BYTES = 4 * 1024 * 1024;
const STOP_RECEIPT = "stop-evidence.json", STOP_LOCK = ".stop-lock", STOP_TEMP_PREFIX = ".stop-evidence-";
const MIXED_STOP_NAMES = [
  "authority.json", "human-authority.json", "publication-journal", "publication-key", "current.json",
  ".authority-lock", ".publication-lock", ".version-lock",
];

export function stopReceiptFile(directory, parseRecord, storageOperations) {
  requireLinux();
  const dir = path.resolve(directory), io = operations(storageOperations);
  function check() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe stop evidence directory");
    const entries = fs.readdirSync(dir);
    if (MIXED_STOP_NAMES.some(name => entries.includes(name))) throw Error("mixed stop evidence namespace");
  }
  function syncLocation() {
    syncDirectory(dir, io);
    syncDirectory(path.dirname(dir), io);
  }
  function assertUnlocked() {
    check();
    try { fs.lstatSync(path.join(dir, STOP_LOCK)); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    throw Error("stop evidence lock held");
  }
  function readRecord(beforeClose) {
    check();
    const record = readBoundedPublicationFile(dir, STOP_RECEIPT, MAX_STOP_RECEIPT_BYTES, "stop evidence", (bytes, fd) => {
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const parsed = parseRecord(JSON.parse(raw));
      if (!parsed) throw Error("corrupt stop evidence record");
      io.fsyncSync(fd);
      syncLocation();
      beforeClose?.(fd);
      return parsed;
    }, entry => (entry.mode & 0o7777) === 0o600);
    if (record === null) throw Error("stop evidence is missing");
    return record;
  }
  return Object.freeze({
    directory: dir,
    createDirectory() {
      createPrivateDirectory(dir);
      check();
      syncLocation();
    },
    acquireLock() {
      check();
      return acquireLock(dir, io, STOP_LOCK);
    },
    assertUnlocked,
    read: () => readRecord(),
    readUnlocked() {
      assertUnlocked();
      return readRecord(fd => {
        assertUnlocked();
        // Compare while the read descriptor still pins its inode.
        const pinned = fs.fstatSync(fd);
        const after = fs.lstatSync(path.join(dir, STOP_RECEIPT));
        if (!after.isFile() || after.isSymbolicLink() || after.dev !== pinned.dev || after.ino !== pinned.ino) {
          throw Error("stop evidence changed while reading");
        }
      });
    },
    replace(record) {
      check();
      const bytes = Buffer.from(JSON.stringify(record) + "\n", "utf8");
      if (bytes.length === 0 || bytes.length > MAX_STOP_RECEIPT_BYTES) throw Error("stop evidence byte limit");
      replaceRecordFile(dir, bytes, io, STOP_RECEIPT, STOP_TEMP_PREFIX);
      syncLocation();
    },
  });
}

// Private outside-host adapter. The caller owns the approval protocol and
// holds this lock across the read, policy recheck, publication and readback.
// Abandoned locks and leftover files require deliberate reconciliation.
export function lockMountPolicyFile(directory, { create = false } = {}, storageOperations) {
  requireLinux();
  const dir = path.resolve(directory), io = operations(storageOperations);
  const name = "approval.json", lock = ".approval-lock", limit = 32 * 1024;
  if (create) createPrivateDirectory(dir);
  function check() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe mount policy directory");
  }
  check();
  const release = acquireLock(dir, io, lock);
  let held = true;
  function entries() {
    if (!held) throw Error("mount policy lock released");
    check();
    const files = fs.readdirSync(dir);
    if (!files.includes(lock) || files.some(file => file !== lock && file !== name))
      throw Error("unexpected mount policy entry");
    return files.includes(name);
  }
  function syncLocation() {
    syncDirectory(dir, io);
    syncDirectory(path.dirname(dir), io);
  }
  try {
    if (entries() === create) throw Error("unexpected mount policy state");
    syncLocation();
    return Object.freeze({
      read() {
        if (!entries()) throw Error("missing mount approval");
        const bytes = readBoundedPublicationFile(dir, name, limit, "mount approval", (data, fd) => {
          io.fsyncSync(fd);
          syncLocation();
          return data;
        }, stat => (stat.mode & 0o7777) === 0o600);
        if (!bytes) throw Error("missing mount approval");
        return bytes;
      },
      replace(bytes) {
        entries();
        if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limit) throw Error("invalid mount approval");
        replaceRecordFile(dir, bytes, io, name, ".approval-");
        syncLocation();
      },
      release() {
        if (!held) throw Error("mount policy lock released");
        held = false;
        release();
      },
    });
  } catch (error) {
    release();
    throw error;
  }
}

// Private outside-host anchor directory (X11), ext4 only like every adapter
// here. The Windows-side Tier A location (D2) needs its own file adapter with
// this shape, never an exemption in this one. The caller derives the names.
// Call names() first under the lock: it carries the directory checks for the
// read, replacement or removal that follows it.
// onAttempt runs just before the step after which a failure has an unknown outcome.
export function anchorEntryDirectory(directory, limit, storageOperations) {
  requireLinux();
  const dir = path.resolve(directory), io = operations(storageOperations);
  const lock = ".anchor-lock";
  function check() {
    requireDirectory(dir);
    if ((fs.lstatSync(dir).mode & 0o7777) !== 0o700) throw Error("unsafe anchor directory");
  }
  function read(name) {
    const bytes = readBoundedPublicationFile(dir, name, limit, "anchor entry", (data, fd) => {
      // Compare while the read descriptor still pins its inode.
      const pinned = fs.fstatSync(fd), current = fs.lstatSync(path.join(dir, name));
      if (current.dev !== pinned.dev || current.ino !== pinned.ino) throw Error("anchor entry replaced while reading");
      return data;
    }, stat => (stat.mode & 0o7777) === 0o600);
    if (bytes === null) throw Error("anchor entry is missing");
    return bytes;
  }
  return Object.freeze({
    initialize() {
      createPrivateDirectory(dir);
      check();
      syncDirectory(dir, io);
      syncDirectory(path.dirname(dir), io);
    },
    // Fail-fast. Its directory sync covers a name left by a killed writer. After
    // a real I/O error a later successful sync proves nothing: the host must
    // stop and check storage health before the directory is used again.
    acquireLock() { check(); return acquireLock(dir, io, lock); },
    names() {
      check();
      const names = fs.readdirSync(dir);
      if (!names.includes(lock)) throw Error("anchor lock is missing");
      return names.filter(name => name !== lock && !/^\.anchor-[0-9a-f-]{36}\.tmp$/.test(name));
    },
    read,
    replace(name, bytes, onAttempt) {
      const renameSync = (from, to) => { onAttempt(); io.renameSync(from, to); };
      replaceRecordFile(dir, bytes, { ...io, renameSync }, name, ".anchor-");
      syncDirectory(dir, io);
      if (!read(name).equals(bytes)) throw Error("anchor entry readback mismatch");
    },
    remove(name, onAttempt) {
      onAttempt();
      fs.unlinkSync(path.join(dir, name));
      syncDirectory(dir, io);
      if (fs.readdirSync(dir).includes(name)) throw Error("anchor entry still present");
    },
  });
}

export { requireLinux };
