// #78/C14 (sts-wlpe): the read-only state-directory inspector the operator
// checklist's Recovery section points at. Offline only; strict stays unverified.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore } from '../lib/strict-capture-store.mjs';
import { createHumanAuthorityStore } from '../lib/strict-human-authority-store.mjs';
import { HUMAN_AUTHORITY_POLICY } from '../lib/strict-human-authority.mjs';
import { deriveHumanCode } from '../lib/strict-human-command.mjs';
import { inspectStateDirectory } from './live/strict-state-inspect.mjs';
import { isExt4 } from './ext4-store-root.mjs';

const SCRIPT = fileURLToPath(new URL('./live/strict-state-inspect.mjs', import.meta.url));
const linux = { skip: process.platform !== 'linux' };
// The inspector reads only /tmp/skel-wslg-state-*, so its enrolled fixtures
// must create their stores under /tmp. Strict stores admit ext4 only (F1), so
// on a host whose /tmp is not ext4 (tmpfs, say) those tests skip and say why.
const linuxStores = { skip: process.platform !== 'linux' || (isExt4('/tmp') ? false
  : '/tmp is not ext4, and the inspector reads only /tmp/skel-wslg-state-*; strict stores admit ext4 only (F1)') };
const KEY = Buffer.alloc(32, 7);

// A state directory shaped as the launcher's mkdtemp makes it, /tmp/skel-wslg-state-<8 of [a-z0-9_]>,
// because the shape check needs the real prefix. The suffix starts with the
// marker "t_" as a hint only. Only a successful mkdir establishes ownership.
function stateDirectory(t) {
  const suffix = 't_' + [...randomBytes(6)].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
  return createFixture(t, `/tmp/skel-wslg-state-${suffix}`);
}

function createFixture(t, dir) {
  fs.mkdirSync(dir, { mode: 0o700 });
  // Even the loose-mode cases retain owner rwx. Never chmod through a link.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a name collision never schedules cleanup of an existing state directory', linux, (t) => {
  const existing = stateDirectory(t);
  const callbacks = [];
  assert.throws(() => createFixture({ after: fn => callbacks.push(fn) }, existing), { code: 'EEXIST' });
  assert.equal(callbacks.length, 0);
});

// The contained run's layout: a candidate workspace, history/captures and history/authority.
function enrolled(t) {
  const state = stateDirectory(t);
  const work = path.join(state, 'candidate'); fs.mkdirSync(work, { mode: 0o700 });
  fs.writeFileSync(path.join(work, 'file'), '// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n');
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); t.after(() => fs.closeSync(fd));
  const capture = () => captureStrictManifest(fd, [{ path: 'file', mode: 'fenced' }]), observed = capture();
  // Real records at the required /tmp path (tests using this skip unless /tmp
  // is ext4). This disposable layout is never admitted as durable history.
  // strict-directories.test.mjs separately verifies the production refusal.
  const history = path.join(state, 'history');
  const layout = { captures: path.join(history, 'captures'), authority: path.join(history, 'authority') };
  fs.mkdirSync(history, { mode: 0o700 }); // Each store creates its own subdirectory.
  const captures = createCaptureStore(layout.captures); captures.put(observed);
  const initial = { protocolVersion: 2, projectId: 'p', sessionId: 's', reviewRoundId: 'round', phase: 'skeleton', revision: 0,
    reviewVersion: observed.shapeVersion, captureVersion: observed.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const authority = createHumanAuthorityStore(layout.authority, { state: initial, policy: { policyVersion: HUMAN_AUTHORITY_POLICY,
    roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } }, { captureStore: captures, observeUnderLock: capture,
    clock: () => '2026-12-12T12:00:00.000Z', keyBytes: () => KEY, epochId: () => 'epoch', roundId: () => 'next' });
  const record = JSON.parse(fs.readFileSync(path.join(layout.authority, 'human-authority.json'), 'utf8'));
  const code = deriveHumanCode(record.authority.state, 'approve', Buffer.from(record.epochs.at(-1).keyHex, 'hex'));
  return { state, dir: layout.authority, authority, code, keyHex: record.epochs.at(-1).keyHex, observed };
}

// Every entry's path, type, mode, size, mtime and content hash: "read-only" means this never changes.
function snapshot(root) {
  const out = [];
  const walk = (p) => {
    const s = fs.lstatSync(p, { bigint: true });
    out.push([path.relative(root, p), s.mode, s.size, s.mtimeNs, s.ino,
      s.isFile() ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : null]);
    if (s.isDirectory()) for (const name of fs.readdirSync(p).sort()) walk(path.join(p, name));
  };
  walk(root);
  return JSON.stringify(out, (_, v) => typeof v === 'bigint' ? v.toString() : v);
}

const holderFor = (pid, startTime) => JSON.stringify({ pid,
  bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), startTime }) + '\n';
const startTimeOf = (pid) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
function holdLock(dir, holder) {
  const lock = path.join(dir, '.authority-lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, 'holder.json'), holder, { mode: 0o600 });
}
const stage = (dir, n = 0) => fs.writeFileSync(path.join(dir, `.authority-00000000-0000-4000-8000-00000000000${n}.tmp`), '{"staged":true}\n', { mode: 0o600 });

function inspectUnchanged(state) {
  const before = snapshot(state);
  const report = inspectStateDirectory(state);
  assert.equal(snapshot(state), before, 'the inspector changed nothing');
  return report;
}

test('a clean enrolled store: no lock, no staged record, revision 0', linuxStores, (t) => {
  const { state } = enrolled(t);
  assert.deepEqual(inspectUnchanged(state), { strictState: 'unverified', tool: 'strict-state-inspect', store: 'present',
    lock: 'absent', holderPid: null, holderLive: null, stagedRecords: 0,
    record: { status: 'readable', phase: 'skeleton', revision: 0, admissions: 'live' } });
});

test('after a commit it reports the committed revision and phase, and never a code, key or capture', linuxStores, (t) => {
  const { state, authority, code, keyHex, observed } = enrolled(t);
  assert.equal(authority.verifyAndCommit({ action: 'approve', code, requestId: 'r-1' }).kind, 'committed');
  const report = inspectUnchanged(state);
  assert.deepEqual(report.record, { status: 'readable', phase: 'fill', revision: 1, admissions: 'live' });
  const text = JSON.stringify(report);
  for (const secret of [code, code.replace('-', ''), keyHex, keyHex.slice(0, 16), observed.captureVersion.slice(0, 12),
    observed.shapeVersion.slice(0, 12), 'r-1', 'SKEL', 'human-authority.json', '.authority-']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('a lock held by a live process, with a staged record beside it', linuxStores, (t) => {
  const { state, dir } = enrolled(t);
  holdLock(dir, holderFor(process.pid, startTimeOf(process.pid)));
  stage(dir);
  const report = inspectUnchanged(state);
  assert.equal(report.lock, 'held');
  assert.equal(report.holderPid, process.pid);
  assert.equal(report.holderLive, true);
  assert.equal(report.stagedRecords, 1);
  assert.deepEqual(report.record, { status: 'readable', phase: 'skeleton', revision: 0, admissions: 'live' });
  stage(dir, 1);
  assert.equal(inspectUnchanged(state).stagedRecords, 2, 'each staged record counts');
});

test('an abandoned lock (holder gone) and an unreadable holder are reported, not removed', linuxStores, (t) => {
  const { state, dir } = enrolled(t);
  holdLock(dir, holderFor(process.pid, '0'));
  let report = inspectUnchanged(state);
  assert.equal(report.lock, 'abandoned');
  assert.equal(report.holderLive, false);
  assert.equal(report.holderPid, process.pid);
  fs.writeFileSync(path.join(dir, '.authority-lock', 'holder.json'), 'not json');
  report = inspectUnchanged(state);
  assert.equal(report.lock, 'unknown');
  assert.equal(report.holderPid, null);
  assert.equal(report.holderLive, null);
  assert.ok(fs.existsSync(path.join(dir, '.authority-lock', 'holder.json')));
});

test('a corrupt or missing record is reported by status only', linuxStores, (t) => {
  const { state, dir } = enrolled(t);
  const file = path.join(dir, 'human-authority.json');
  fs.writeFileSync(file, '{"secret":"' + 'Z'.repeat(43) + '"}\n');
  let report = inspectUnchanged(state);
  assert.deepEqual(report.record, { status: 'unreadable' });
  assert.ok(!JSON.stringify(report).includes('Z'.repeat(10)));
  fs.unlinkSync(file);
  report = inspectUnchanged(state);
  assert.deepEqual(report.record, { status: 'absent' });
});

test('a state directory without an enrolled store says so', linux, (t) => {
  const state = stateDirectory(t);
  assert.deepEqual(inspectUnchanged(state), { strictState: 'unverified', tool: 'strict-state-inspect', store: 'absent' });
});

test('it refuses other path shapes, symlinks at any level and non-private directories', linuxStores, (t) => {
  const { state } = enrolled(t);
  const suffix = state.slice(-8);
  for (const bad of [undefined, '', 'skel-wslg-state-abcdefgh', `${state}/`, `/tmp/./skel-wslg-state-${suffix}`,
    `/tmp/../tmp/skel-wslg-state-${suffix}`, '/tmp/skel-wslg-state-short', '/tmp/skel-wslg-state-ABCDEFGH', `${state}x`,
    '/dev/shm/skel-wslg-abcdefgh', `/var/tmp/skel-wslg-state-${suffix}`, `${state}/history`]) {
    assert.equal(inspectStateDirectory(bad).refused, 'path-shape', String(bad));
  }
  // The state directory itself is a symlink with the right name.
  const link = stateDirectory(t); fs.rmdirSync(link); fs.symlinkSync(state, link);
  assert.equal(inspectStateDirectory(link).refused, 'state-directory-symlink');
  // history or authority is a symlink.
  const other = enrolled(t);
  const moved = path.join(other.state, 'history-real');
  fs.renameSync(path.join(other.state, 'history'), moved);
  fs.symlinkSync(moved, path.join(other.state, 'history'));
  assert.equal(inspectStateDirectory(other.state).refused, 'history-symlink');
  const third = enrolled(t);
  const realAuthority = path.join(third.state, 'history', 'authority-real');
  fs.renameSync(third.dir, realAuthority);
  fs.symlinkSync(realAuthority, third.dir);
  assert.equal(inspectStateDirectory(third.state).refused, 'authority-symlink');
  // history or authority at 0750 each refuse.
  const loose = enrolled(t);
  fs.chmodSync(path.join(loose.state, 'history'), 0o750);
  assert.equal(inspectStateDirectory(loose.state).refused, 'history-not-private');
  fs.chmodSync(path.join(loose.state, 'history'), 0o700);
  fs.chmodSync(loose.dir, 0o750);
  assert.equal(inspectStateDirectory(loose.state).refused, 'authority-not-private');
  // Group-writable or group-readable state directory.
  const open = stateDirectory(t); fs.chmodSync(open, 0o750);
  assert.equal(inspectStateDirectory(open).refused, 'state-directory-not-private');
  // A regular file with the right name, and a missing directory.
  const file = stateDirectory(t); fs.rmdirSync(file); fs.writeFileSync(file, '');
  assert.equal(inspectStateDirectory(file).refused, 'state-directory-not-directory');
  assert.equal(inspectStateDirectory('/tmp/skel-wslg-state-zzzzzzz_').refused, 'state-directory-missing');
});

test('a FIFO swapped in for the record after the lstat can\'t hang the read', linuxStores, (t) => {
  const { state, dir } = enrolled(t);
  const record = path.join(dir, 'human-authority.json');
  fs.unlinkSync(record);
  assert.equal(spawnSync('/usr/bin/mkfifo', ['-m', '600', record]).status, 0);
  // In a child, with a timeout: the lstat reports a regular file (the swap
  // happened after it), so only O_NONBLOCK keeps the open from blocking.
  const script = `
import fs from 'node:fs';
const real = fs.lstatSync;
fs.lstatSync = (p, ...rest) => {
  const s = real(p, ...rest);
  return p === process.argv[1] ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { isFile: () => true, isFIFO: () => false, size: 10 }) : s;
};
const { inspectStateDirectory } = await import(process.argv[2]);
process.stdout.write(JSON.stringify(inspectStateDirectory(process.argv[3]).record));
`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, record,
    new URL('./live/strict-state-inspect.mjs', import.meta.url).href, state], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.signal, null, 'the read did not hang');
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { status: 'unreadable' });
});

test('a FIFO swapped in for the record is refused even when its writer sends the canonical record bytes', linuxStores, (t) => {
  const { state, dir } = enrolled(t);
  const record = path.join(dir, 'human-authority.json');
  const canonical = fs.readFileSync(record);
  fs.unlinkSync(record);
  assert.equal(spawnSync('/usr/bin/mkfifo', ['-m', '600', record]).status, 0);
  // In a child, with a timeout. The lstat reports a regular file of the
  // record's size (the swap happened after it). A read-write descriptor keeps
  // the FIFO open; as soon as the reader opens it, the record bytes are written
  // and that descriptor closes, so the reader sees the full record, then EOF.
  // Only the fstat check after the open can refuse it.
  const script = `
import fs from 'node:fs';
const [record, inspector, state, size] = process.argv.slice(1);
const realLstat = fs.lstatSync, realOpen = fs.openSync;
fs.lstatSync = (p, ...rest) => {
  const s = realLstat(p, ...rest);
  return p === record ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { isFile: () => true, isFIFO: () => false, size: Number(size) }) : s;
};
const writer = realOpen(record, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
const bytes = fs.readFileSync(0);
let written = null;
fs.openSync = (p, ...rest) => {
  const fd = realOpen(p, ...rest);
  if (p === record) { written = fs.writeSync(writer, bytes); fs.closeSync(writer); }
  return fd;
};
const { inspectStateDirectory } = await import(inspector);
const result = inspectStateDirectory(state).record;
process.stdout.write(JSON.stringify({ result, written }));
`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, record,
    new URL('./live/strict-state-inspect.mjs', import.meta.url).href, state, String(canonical.length)],
  { input: canonical, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.signal, null, 'the read did not hang');
  assert.equal(child.status, 0, child.stderr);
  const { result, written } = JSON.parse(child.stdout);
  // Check outside the inspector: it translates I/O failures to "unreadable".
  assert.equal(written, canonical.length, 'the reader opened the FIFO and the writer supplied the entire record');
  assert.deepEqual(result, { status: 'unreadable' }, 'a FIFO is never read as the record');
});

test('the command prints one JSON line and exits 0, or 2 when it refuses', linuxStores, (t) => {
  const { state } = enrolled(t);
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 10_000 });
  const ok = run(state);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.split('\n').length, 2);
  assert.equal(JSON.parse(ok.stdout).lock, 'absent');
  for (const args of [[], [state, state], ['/etc']]) {
    const bad = run(...args);
    assert.equal(bad.status, 2);
    assert.equal(JSON.parse(bad.stdout).strictState, 'unverified');
    assert.match(JSON.parse(bad.stdout).refused, /^(usage|path-shape)$/);
  }
});

// Runs on every Linux host, including one whose /tmp is tmpfs (sts-ibcl): the
// inspector reads a store only through the F1 check, so a tmpfs state
// directory reports its lock and record as unknown and unreadable, never
// absent or clean. statfs is mocked to tmpfs, so an ext4 /tmp checks the same
// refusal, with the unmocked layout as its positive control.
test('a state directory on tmpfs is refused by the F1 check, not reported as clean', linux, (t) => {
  const state = stateDirectory(t);
  fs.mkdirSync(path.join(state, 'history', 'authority'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(state, 'history'), 0o700);
  const authority = path.join(state, 'history', 'authority');
  if (isExt4('/tmp')) {
    assert.deepEqual([inspectStateDirectory(state).lock, inspectStateDirectory(state).record], ['absent', { status: 'absent' }]);
  }
  const statfs = fs.statfsSync;
  const target = (p) => String(p).startsWith('/proc/self/fd/') ? fs.readlinkSync(p) : String(p);
  t.mock.method(fs, 'statfsSync', (p, ...rest) => target(p).startsWith(state) ? { ...statfs(p, ...rest), type: 0x01021994 } : statfs(p, ...rest));
  const report = inspectStateDirectory(state);
  assert.equal(report.store, 'present');
  assert.equal(report.lock, 'unknown');
  assert.equal(report.stagedRecords, null);
  assert.deepEqual(report.record, { status: 'unreadable' });
  assert.equal(fs.existsSync(path.join(authority, '.authority-lock')), false);
});

test('the inspector source has no write, remove, rename or lock call', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /\b(writeFileSync|appendFileSync|unlinkSync|rmSync|rmdirSync|renameSync|mkdirSync|chmodSync|openSync|acquireLock|replace\(|sync\(\)|truncate)/);
  assert.match(source, /humanAuthorityFile\(authority\)\.read\(\)/);
});
