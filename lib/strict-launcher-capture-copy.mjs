// #75 agent host: copy one approved stored capture into a fresh private stage.
// Outside host only, not attached. strictState stays unverified.
//
// Reads only the enrolled capture store, never the working project. The stage
// must not exist yet. Any refusal leaves whatever was written for the
// directory manager to discard: a refused stage is never reused, and the
// next attempt needs a new one. Same-user path races are out of scope here,
// as for the capture store. The host keeps other writers out of the scratch
// tree and measures the result again with WorkspaceStage.bind_capture.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureStrictManifest } from './strict-capture.mjs';
import { openCaptureStore } from './strict-capture-store.mjs';

const C = fs.constants;
const VERSION = /^[0-9a-f]{64}$/;

function refuse(code) { throw Object.assign(Error(code), { code }); }

function canonical(value) {
  return typeof value === 'string' && value.startsWith('/') && value.length > 1 && !value.endsWith('/')
    && !/[\0-\x1f\x7f]/.test(value) && path.resolve(value) === value && Buffer.from(value).toString() === value;
}

function privateDirectory(dir) {
  const info = stat(dir);
  if (!info.isDirectory() || info.uid !== BigInt(process.geteuid()) || (info.mode & 0o077n)
      || fs.realpathSync.native(dir) !== dir) refuse('stage-parent');
  return info;
}

const stat = (target, fd) => fd === undefined ? fs.lstatSync(target, { bigint: true }) : fs.fstatSync(fd, { bigint: true });
// Every directory and file we create stays open until the copy ends, so its
// inode number can't be reused by a replacement.
function same(a, b) { return a.dev === b.dev && a.ino === b.ino; }

// Walk the stage without following links. Each name must be one we wrote.
function census(root, expected) {
  const seen = new Set();
  (function walk(dir, prefix) {
    for (const name of fs.readdirSync(dir)) {
      const rel = prefix + name, info = stat(path.join(dir, name));
      if (!expected.has(rel) || seen.has(rel)) refuse('stage-changed');
      seen.add(rel);
      const kind = expected.get(rel);
      if (kind.directory ? !info.isDirectory() || (info.mode & 0o7777n) !== 0o700n
        : !info.isFile() || info.nlink !== 1n || (info.mode & 0o7777n) !== BigInt(kind.unixMode)) refuse('stage-changed');
      if (!same(info, kind.identity)) refuse('stage-changed');
      if (kind.directory) walk(path.join(dir, name), rel + '/');
    }
  })(root, '');
  if (seen.size !== expected.size) refuse('stage-changed');
}

/**
 * Copy the stored pair into `stage`. Returns the manifest as [path, mode] pairs.
 * `options` is a test seam only (clock and a hook after each file); the CLI
 * below never passes it.
 */
export function materializeApproved(captures, stage, reviewVersion, captureVersion, seconds, options = {}) {
  const held = [];
  try { return copy(held, captures, stage, reviewVersion, captureVersion, seconds, options); }
  finally { for (const fd of held) fs.closeSync(fd); }
}

function hold(held, target, flags, mode) {
  const fd = fs.openSync(target, flags | C.O_NOFOLLOW | C.O_NOCTTY, mode);
  held.push(fd);
  return fd;
}

function copy(held, captures, stage, reviewVersion, captureVersion, seconds, options) {
  const now = options.now ?? (() => Number(process.hrtime.bigint() / 1_000_000n) / 1000);
  if (!canonical(captures) || !canonical(stage) || typeof reviewVersion !== 'string' || !VERSION.test(reviewVersion)
      || typeof captureVersion !== 'string' || !VERSION.test(captureVersion)
      || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) refuse('invalid-request');
  const deadline = now() + seconds;
  const inTime = () => { if (now() >= deadline) refuse('deadline'); };
  const approved = openCaptureStore(captures).get(captureVersion);
  if (approved.captureVersion !== captureVersion) refuse('capture-pair');
  if (approved.shapeVersion !== reviewVersion) refuse('review-pair');
  inTime();
  const parent = path.dirname(stage);
  const parentInfo = privateDirectory(parent);
  // Fails if anything already holds the name, so a stage is never reused.
  fs.mkdirSync(stage, { mode: 0o700 });
  const expected = new Map();
  const rootInfo = stat(stage, hold(held, stage, C.O_RDONLY | C.O_DIRECTORY));
  if (!rootInfo.isDirectory() || (rootInfo.mode & 0o7777n) !== 0o700n || fs.readdirSync(stage).length) refuse('stage-changed');
  for (const file of approved.files) {
    inTime();
    // validateStoredCapture already requires safe relative paths. Check again
    // here, because this is where they become file names.
    const parts = file.path.split('/');
    if (file.path.startsWith('/') || parts.some(p => p === '' || p === '.' || p === '..')) refuse('capture-path');
    if (!Number.isInteger(file.unixMode) || file.unixMode & ~0o777) refuse('capture-mode');
    let dir = stage;
    for (let i = 0; i < parts.length - 1; i++) {
      const rel = parts.slice(0, i + 1).join('/'), next = path.join(dir, parts[i]);
      if (!expected.has(rel)) {
        fs.mkdirSync(next, { mode: 0o700 });
        const info = stat(next, hold(held, next, C.O_RDONLY | C.O_DIRECTORY));
        if (!info.isDirectory()) refuse('stage-changed');
        expected.set(rel, { directory: true, identity: info });
      } else if (!expected.get(rel).directory) refuse('capture-path');
      if (!same(stat(next), expected.get(rel).identity) || fs.realpathSync.native(next) !== next) refuse('stage-changed');
      dir = next;
    }
    const target = path.join(dir, parts.at(-1));
    if (expected.has(file.path)) refuse('capture-path');
    const fd = hold(held, target, C.O_WRONLY | C.O_CREAT | C.O_EXCL, 0o600);
    const bytes = Buffer.from(file.text, 'utf8');
    if (bytes.length !== file.byteLength) refuse('capture-pair');
    fs.writeFileSync(fd, bytes);
    fs.fchmodSync(fd, file.unixMode);
    const identity = stat(target, fd);
    if (!same(stat(target), identity)) refuse('stage-changed');
    expected.set(file.path, { directory: false, unixMode: file.unixMode, identity });
    options.afterFile?.(file.path);
  }
  inTime();
  census(stage, expected);
  const manifest = approved.files.map(f => ({ path: f.path, mode: f.mode }));
  const fd = hold(held, stage, C.O_RDONLY | C.O_DIRECTORY);
  if (!same(stat(stage, fd), rootInfo)) refuse('stage-changed');
  if (captureStrictManifest(fd, manifest).captureVersion !== captureVersion) refuse('stage-changed');
  census(stage, expected);
  if (!same(stat(parent), parentInfo) || !same(stat(stage), rootInfo)) refuse('stage-changed');
  inTime();
  return manifest.map(entry => [entry.path, entry.mode]);
}

// Fixed argv from the trusted host: captures stage reviewVersion captureVersion seconds.
// One JSON line on success, nothing on refusal, exit 23.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let reply;
  try {
    const args = process.argv.slice(2);
    if (process.platform !== 'linux' || args.length !== 5 || !/^[0-9]+(\.[0-9]+)?$/.test(args[4])) refuse('invalid-request');
    reply = JSON.stringify({ manifest: materializeApproved(args[0], args[1], args[2], args[3], Number(args[4])) }) + '\n';
  } catch {
    process.exit(23);
  }
  fs.writeSync(1, reply);
}
