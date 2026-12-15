// Decision F1 (docs/strict-filesystem-boundary.md, sts-nvi6): the strict store
// adapters and durable history admit ext4 only, by statfs magic and the
// mountinfo filesystem name. Everything else, including an unknown type, is
// refused. Also sts-cqmf: a sign-extended 32-bit f_type is normalised.
import { storeTest as test, storeRoot, isExt4 } from './ext4-store-root.mjs';
// Parser, mock and injected-seam tests need no real ext4 store and run on every host (sts-ibcl).
import { describe, test as plainTest } from 'node:test';
import { createHash } from 'node:crypto';
import { readOperatorMountPolicy, verifyOperatorStoreMount } from '../lib/strict-operator-mount.mjs';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { observeStoreFilesystem, parseMountType, requireStoreFilesystem } from '../lib/strict-storage-filesystem.mjs';
import { matchesStoreMount, verifyExpectedStoreMount } from '../lib/strict-store-mount.mjs';
import { prepareDurableHistory, createScratch, FILESYSTEM_TYPES } from '../lib/strict-directories.mjs';
import { createCaptureStore, openCaptureStore } from '../lib/strict-capture-store.mjs';
import { createAuthorityStore, openAuthorityStore } from '../lib/strict-authority-store.mjs';

const linux = { skip: process.platform !== 'linux' };
const EXT = 0xef53;

plainTest('F5 matches the descriptor mount, allowing only unrelated WSLg aliases', () => {
  const expected = { mountPoint: '/', type: 'ext4', source: '/dev/sdc' };
  const row = '75 60 8:32 / / rw,relatime shared:1 - ext4 /dev/sdc rw\n';
  const alias = '76 75 8:32 / /mnt/wslg/distro rw - ext4 /dev/sdc rw\n';
  const directory = '/home/store path';
  const observed = { directory, dev: 0x820, fdInfo: 'pos:\t0\nmnt_id:\t75\n', mountInfo: row + alias };
  const match = (mountInfo, changes = {}) => matchesStoreMount({ ...observed, mountInfo, ...changes }, expected);
  assert.ok(match(row + alias));
  assert.ok(match(alias + row));
  assert.ok(match(row + alias.replace('/mnt/wslg/distro', '/home/store\\040path-2')));
  for (const point of ['/', '/home', '/home/store\\040path', '/home/store\\040path/sub']) {
    const extra = alias.replace('/mnt/wslg/distro', point);
    assert.equal(match(row + extra), false, point);
    assert.equal(match(extra + row), false, point);
  }
  for (const bad of [
    '', alias, row + row, row + 'truncated', row + alias.replace('76 ', '75 '),
    row.replace(' / / ', ' /sub / '), row.replace('8:32', '8:31'), row.replace('ext4', 'ext3'),
    row.replace('sdc', 'sdd'), row.replace('75 ', '750 '), row.replace(' - ', ' '),
    row + alias.replace('/mnt', '/mnt\\041'), row + alias.replace('/mnt', '/mnt/..'),
  ]) assert.equal(match(bad), false, bad);
  for (const fdInfo of ['', 'mnt_id: 76', 'mnt_id: 75\nmnt_id: bad', 'mnt_id: 75\nmnt_id: 75']) {
    assert.equal(match(row, { fdInfo }), false);
  }
  for (const dev of [undefined, -1, 0x821, NaN]) assert.equal(match(row, { dev }), false);
  for (const policy of [null, {}, { type: 'ext4', source: '/dev/sdc' }, { ...expected, source: '' },
    { ...expected, type: 'ext3' }, { ...expected, mountPoint: '/home' }]) {
    assert.equal(matchesStoreMount(observed, policy), false);
  }
});

plainTest('F5 handles escaped fields, high device numbers and a dedicated store mount', () => {
  const expected = { mountPoint: '/owned store', type: 'ext4', source: '/dev/vg\\040' };
  const mountInfo = '1 1 0:2 / / rw - tmpfs tmpfs rw\n' +
    '2 1 259:257 / /owned\\040store rw - ext4 /dev/vg\\134040 rw\n';
  const dev = 0x100000 + 259 * 256 + 1;
  const observed = { mountInfo, dev, fdInfo: 'mnt_id: 2', directory: '/owned store' };
  assert.ok(matchesStoreMount(observed, expected));
  assert.ok(matchesStoreMount({ ...observed, directory: '/owned store/history' }, expected));
  assert.equal(matchesStoreMount({ ...observed, directory: '/owned store2' }, expected), false);
  assert.equal(matchesStoreMount({ ...observed, directory: '/owned store/../outside' }, expected), false);
  assert.equal(matchesStoreMount(observed, { ...expected, source: '/dev/vg ' }), false);
});

plainTest('F5 refuses missing evidence and invalid host inputs without opening a path', t => {
  const open = t.mock.method(fs, 'openSync', () => assert.fail('unexpected store lookup'));
  const expected = { mountPoint: '/owned', type: 'ext4', source: '/dev/test' };
  const identity = { dev: 1, ino: 2 };
  for (const observed of [null, undefined, {}, false]) {
    assert.equal(matchesStoreMount(observed, expected), false);
  }
  for (const config of [null, undefined, {}, { ...expected, source: '' },
    { ...expected, type: 'ext3' }, { ...expected, mountPoint: '/wrong' }]) {
    assert.equal(verifyExpectedStoreMount('/owned/store', identity, config), false);
  }
  for (const dir of [undefined, '', 'relative', '/owned/../store', '/owned2/store']) {
    assert.equal(verifyExpectedStoreMount(dir, identity, expected), false);
  }
  for (const seen of [null, {}, { dev: -1, ino: 2 }, { dev: 1 }, { dev: 1, ino: NaN }]) {
    assert.equal(verifyExpectedStoreMount('/owned/store', seen, expected), false);
  }
  assert.equal(open.mock.callCount(), 0);
});

plainTest('F5 checks one pinned directory and closes it even on refusal', linux, t => {
  const dir = fs.realpathSync(anyScratch(t));
  const identity = fs.lstatSync(dir);
  const expected = { mountPoint: '/', type: 'ext4', source: '/dev/test' };
  const original = fs.fstatSync;
  let pinned;
  t.mock.method(fs, 'fstatSync', fd => {
    pinned = fd;
    return { ...original(fd), dev: 0x820 };
  });
  t.mock.method(fs, 'statfsSync', () => ({ type: EXT }));
  const contents = t.mock.method(fs, 'readFileSync', file => {
    if (file === '/proc/self/mountinfo') return '9 1 8:32 / / rw - ext4 /dev/test rw\n';
    if (file === '/proc/self/fdinfo/' + pinned) return 'mnt_id: 9\n';
    throw Error('unexpected read');
  });
  const seen = { dev: 0x820, ino: identity.ino };
  assert.equal(verifyExpectedStoreMount(dir, seen, expected), true);
  assert.throws(() => original(pinned), { code: 'EBADF' });
  assert.equal(verifyExpectedStoreMount(dir, seen), false);
  assert.equal(verifyExpectedStoreMount(dir, { ...seen, ino: identity.ino + 1 }, expected), false);
  assert.equal(verifyExpectedStoreMount(dir, { ...seen, dev: 0x821 }, expected), false);
  assert.equal(verifyExpectedStoreMount(dir, undefined, expected), false);
  const link = t.mock.method(fs, 'readlinkSync', () => dir + '-moved');
  assert.equal(verifyExpectedStoreMount(dir, seen, expected), false);
  link.mock.restore();
  const magic = t.mock.method(fs, 'statfsSync', () => ({ type: 0x01021997 }));
  assert.equal(verifyExpectedStoreMount(dir, seen, expected), false);
  magic.mock.restore();
  assert.equal(verifyExpectedStoreMount(dir, seen, expected), true);
  contents.mock.mockImplementation(() => { throw Error('missing mount evidence'); });
  assert.equal(verifyExpectedStoreMount(dir, seen, expected), false);
  assert.throws(() => original(pinned), { code: 'EBADF' });
});
// #448's open-operation copy, kept exact: every refusal here is an open or recheck.
const RECOVERY = 'Could not verify the store. A write may already have completed. Do not manually move or copy the store. Verify its state through outside-host recovery before retrying.';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'store-fs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Any writable directory, on any filesystem: for tests whose filesystem
// evidence is mocked or injected, so they never need the ext4 root.
function anyScratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-fs-any-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The real mount id of `dir`, so a test can rename its filesystem type in mountinfo.
function mountIdOf(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { return /^mnt_id:\s*([0-9]+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))[1]; }
  finally { fs.closeSync(fd); }
}

// The check runs statfs on /proc/self/fd/<fd>; this names the directory that descriptor holds.
const target = (p) => String(p).startsWith('/proc/self/fd/') ? fs.readlinkSync(p) : p;

// statfs reports `magic` for `dir`; mountinfo names `mounted` for its mount (unless undefined).
function as(t, dir, magic, mounted) {
  const statfs = fs.statfsSync, read = fs.readFileSync, id = mountIdOf(dir);
  t.mock.method(fs, 'statfsSync', (p, ...rest) => target(p) === dir ? { ...statfs(p, ...rest), type: magic } : statfs(p, ...rest));
  if (mounted === undefined) return;
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    const text = read(p, ...rest);
    if (p !== '/proc/self/mountinfo') return text;
    if (mounted === 'unreadable') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return text.split('\n').filter((row) => mounted !== 'missing' || !row.startsWith(`${id} `))
      .map((row) => row.startsWith(`${id} `) ? row.replace(/ - \S+ /, ` - ${mounted} `) : row).join('\n');
  });
}

test('the test host keeps its stores on ext4', linux, (t) => {
  // Everything below runs in the ext4 scratch root (test/ext4-store-root.mjs); a host without one skips.
  const dir = scratch(t);
  assert.equal(fs.statfsSync(dir).type, EXT);
  const { dev, ino } = fs.lstatSync(dir);
  assert.deepEqual(observeStoreFilesystem(dir), { type: EXT, mountType: 'ext4', dev, ino });
});

test('F1: statfs and the mountinfo lookup observe one O_NOFOLLOW descriptor', linux, (t) => {
  const dir = scratch(t);
  const seen = [];
  const statfs = fs.statfsSync, read = fs.readFileSync;
  t.mock.method(fs, 'statfsSync', (p, ...rest) => { seen.push(['statfs', String(p)]); return statfs(p, ...rest); });
  t.mock.method(fs, 'readFileSync', (p, ...rest) => { seen.push(['read', String(p)]); return read(p, ...rest); });
  assert.doesNotThrow(() => requireStoreFilesystem(dir, { operation: 'open' }));
  const fd = /^\/proc\/self\/fd\/([0-9]+)$/.exec(seen.find(([kind]) => kind === 'statfs')[1])?.[1];
  assert.ok(fd, 'statfs runs on the descriptor, not the path');
  assert.deepEqual(seen, [['statfs', `/proc/self/fd/${fd}`], ['read', `/proc/self/fdinfo/${fd}`], ['read', '/proc/self/mountinfo']]);
  // A final symlink is never followed, even to an ext4 directory.
  const alias = path.join(dir, 'alias');
  fs.mkdirSync(path.join(dir, 'real'));
  fs.symlinkSync(path.join(dir, 'real'), alias);
  assert.throws(() => requireStoreFilesystem(alias, { operation: 'open' }), { message: `strict store filesystem is unavailable. ${RECOVERY}` });
});

plainTest('F1: the descriptor is closed on every path', linux, (t) => {
  const dir = anyScratch(t);
  const open = () => fs.readdirSync('/proc/self/fd').length;
  const statfs = fs.statfsSync, read = fs.readFileSync;
  let mode = 'ok';
  t.mock.method(fs, 'statfsSync', (p, ...rest) => {
    if (mode === 'statfs-throws') throw new Error('statfs failed');
    if (mode === 'refused') return { type: 0x01021997 };
    if (mode === 'bigint') return { type: 0x01021997n };
    return statfs(p, ...rest);
  });
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (mode === 'mountinfo-throws' && String(p).startsWith('/proc/self/')) throw new Error('EACCES');
    return read(p, ...rest);
  });
  const before = open();
  for (const next of ['ok', 'statfs-throws', 'refused', 'bigint', 'mountinfo-throws']) {
    mode = next;
    for (let i = 0; i < 20; i += 1) {
      try { requireStoreFilesystem(dir, { operation: 'open' }); } catch { /* refused or unavailable */ }
      try { prepareDurableHistory(path.join(dir, 'history'), { firstEnrollment: true }); } catch { /* refused */ }
      fs.rmSync(path.join(dir, 'history'), { recursive: true, force: true });
    }
    assert.equal(open(), before, `${next}: no descriptor left open`);
  }
  mode = 'ok';
  for (let i = 0; i < 20; i += 1) assert.throws(() => requireStoreFilesystem(path.join(dir, 'missing'), { operation: 'open' }));
  assert.equal(open(), before, 'open failure: no descriptor left open');
});

plainTest('F1: the mountinfo parser matches the mount id exactly and refuses duplicates', () => {
  const rows = [
    '701 7 8:1 / /a rw - ext4 /dev/fixture rw',
    '70 7 8:1 / /b rw - ext3 /dev/fixture rw',
    '7 1 0:57 / /c rw - 9p private-source rw',
  ];
  // Prefix matching (7 against 70 and 701, or the parent-id field) would find the wrong row.
  assert.equal(parseMountType('mnt_id:\t7\n', rows.join('\n')), '9p');
  assert.equal(parseMountType('mnt_id:\t7\n', rows.slice(0, 2).join('\n')), null);
  assert.equal(parseMountType('mnt_id:\t70\n', rows.join('\n')), 'ext3');
  // Duplicate rows or duplicate mnt_id lines refuse, rather than taking the first.
  assert.equal(parseMountType('mnt_id:\t7\n', [rows[2], rows[2].replace('9p', 'ext4')].join('\n')), null);
  assert.equal(parseMountType('mnt_id:\t7\n', [rows[2].replace('9p', 'ext4'), rows[2]].join('\n')), null);
  assert.equal(parseMountType('mnt_id:\t701\nmnt_id:\t7\n', rows.join('\n')), null);
  assert.equal(parseMountType('mnt_id:\t7\nmnt_id:\t7\n', rows.join('\n')), null);
  assert.equal(parseMountType('mnt_id:\t7x\n', rows.join('\n')), null);
});

plainTest('F1: the directory manager refuses a mountType seam that throws, returns nothing or is not a function', linux, (t) => {
  const dir = anyScratch(t);
  const statfs = () => ({ type: EXT });
  const durable = (name, mountType) => prepareDurableHistory(path.join(dir, name), { firstEnrollment: true, statfs, mountType });
  assert.throws(() => durable('throws', () => { throw new Error('mountinfo failed'); }), { code: 'filesystem-unknown' });
  assert.throws(() => durable('undefined', () => undefined), { code: 'filesystem-unknown' });
  for (const bad of ['ext4', 1, {}, null]) {
    assert.throws(() => durable('invalid', bad), { code: 'invalid-options' }, String(bad));
    assert.throws(() => prepareDurableHistory(path.join(dir, 'invalid'), { firstEnrollment: true, statfs: bad }), { code: 'invalid-options' });
  }
  for (const name of ['throws', 'undefined', 'invalid']) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
});

plainTest('F1: ext4 (magic and mountinfo) is the only type a store adapter admits', linux, (t) => {
  const dir = anyScratch(t);
  as(t, dir, EXT, 'ext4');
  assert.doesNotThrow(() => requireStoreFilesystem(dir, { operation: 'open' }));
});

plainTest('F1: ext2 and ext3 share the ext4 magic and are refused by their mountinfo name', linux, async (t) => {
  for (const name of ['ext2', 'ext3']) {
    await t.test(name, (st) => {
      const dir = anyScratch(st);
      as(st, dir, EXT, name);
      assert.throws(() => requireStoreFilesystem(dir, { operation: 'open' }), { message: `strict stores refuse ${name} (only ext4 is allowed). ${RECOVERY}` });
    });
  }
});

plainTest('F1: every previously denied type, other named types and an unknown magic are refused', linux, async (t) => {
  const cases = [
    [0x01021997, '9p/DrvFS'], [0x6969, 'NFS'], [0x517b, 'SMB'], [0xff534d42, 'CIFS/SMB'], [0xfe534d42, 'SMB2'],
    [0x65735546, 'FUSE'], [0x01021994, 'tmpfs'], [0x58465342, 'XFS'], [0x9123683e, 'Btrfs'], [0x794c7630, 'overlayfs'],
    [0x12345678, 'an unrecognized filesystem (0x12345678)'], [0, 'an unrecognized filesystem (0x0)'],
  ];
  for (const [magic, name] of cases) {
    await t.test(name, (st) => {
      const dir = anyScratch(st);
      as(st, dir, magic, 'ext4'); // even when mountinfo would say ext4, the magic decides first
      assert.throws(() => requireStoreFilesystem(dir, { operation: 'open' }), { message: `strict stores refuse ${name} (only ext4 is allowed). ${RECOVERY}` });
    });
  }
});

plainTest('sts-cqmf: a sign-extended 32-bit f_type is normalised before the lookup', linux, async (t) => {
  for (const [magic, name] of [[0xff534d42 | 0, 'CIFS/SMB'], [0xfe534d42 | 0, 'SMB2']]) {
    await t.test(name, (st) => {
      assert.ok(magic < 0);
      const dir = anyScratch(st);
      as(st, dir, magic);
      assert.throws(() => requireStoreFilesystem(dir, { operation: 'open' }), { message: `strict stores refuse ${name} (only ext4 is allowed). ${RECOVERY}` });
    });
  }
});

plainTest('F1: an unreadable or missing mountinfo entry makes the filesystem unavailable, not admitted', linux, async (t) => {
  for (const mounted of ['unreadable', 'missing', 'bad/type']) {
    await t.test(mounted, (st) => {
      const dir = anyScratch(st);
      as(st, dir, EXT, mounted);
      assert.throws(() => requireStoreFilesystem(dir, { operation: 'open' }), { message: `strict store filesystem is unavailable. ${RECOVERY}` });
    });
  }
});

plainTest('F1: durable history admits ext4 only; scratch still admits tmpfs, XFS and Btrfs', linux, (t) => {
  const dir = anyScratch(t);
  const statfs = (type) => () => ({ type });
  const mountType = (name) => () => name;
  const durable = (name, type, mounted) => prepareDurableHistory(path.join(dir, name), { firstEnrollment: true, statfs: statfs(type), mountType: mountType(mounted) });
  assert.equal(durable('ext4', EXT, 'ext4').filesystem, EXT);
  for (const [name, type, mounted] of [['xfs', FILESYSTEM_TYPES.xfs, 'xfs'], ['btrfs', FILESYSTEM_TYPES.btrfs, 'btrfs'],
    ['tmpfs', FILESYSTEM_TYPES.tmpfs, 'tmpfs'], ['ext3', EXT, 'ext3'], ['ext2', EXT, 'ext2'], ['unknown', 0x12345678, 'ext4'],
    // The magic alone refuses, even if mountinfo were to claim ext4.
    ['xfs-magic', FILESYSTEM_TYPES.xfs, 'ext4'], ['btrfs-magic', FILESYSTEM_TYPES.btrfs, 'ext4'], ['tmpfs-magic', FILESYSTEM_TYPES.tmpfs, 'ext4']]) {
    assert.throws(() => durable(name, type, mounted), { code: 'filesystem-not-allowed' }, name);
    assert.equal(fs.existsSync(path.join(dir, name)), false, `${name}: nothing created`);
  }
  assert.throws(() => durable('nomount', EXT, null), { code: 'filesystem-unknown' });
  for (const type of [FILESYSTEM_TYPES.xfs, FILESYSTEM_TYPES.btrfs, FILESYSTEM_TYPES.tmpfs, EXT]) {
    const s = createScratch(path.join(dir, `scratch-${type}`), { statfs: statfs(type) });
    s.remove({ writersStopped: true });
  }
});

plainTest('F1: scratch ignores the mountinfo name, so tmpfs or an unreadable entry still admits scratch', linux, (t) => {
  const dir = anyScratch(t);
  for (const [name, type, mountType] of [['null', FILESYSTEM_TYPES.tmpfs, () => null], ['tmpfs', FILESYSTEM_TYPES.tmpfs, () => 'tmpfs'],
    ['xfs', FILESYSTEM_TYPES.xfs, () => 'xfs'], ['ext-null', EXT, () => null]]) {
    const s = createScratch(path.join(dir, `scratch-${name}`), { statfs: () => ({ type }), mountType });
    s.remove({ writersStopped: true });
  }
});

test('the store check refuses when the observed directory is not the one the caller lstat-ed', linux, (t) => {
  const dir = scratch(t);
  const other = scratch(t);
  const stat = fs.lstatSync(dir);
  assert.doesNotThrow(() => requireStoreFilesystem(dir, { operation: 'open', identity: stat }));
  const changed = { message: `strict store directory changed while it was checked. ${RECOVERY}` };
  assert.throws(() => requireStoreFilesystem(dir, { operation: 'open', identity: fs.lstatSync(other) }), changed);
  assert.throws(() => requireStoreFilesystem(dir, { operation: 'open', identity: { dev: stat.dev, ino: stat.ino + 1 } }), changed);
  assert.throws(() => requireStoreFilesystem(dir, { operation: 'open', identity: { dev: stat.dev + 1, ino: stat.ino } }), changed);
  assert.throws(() => requireStoreFilesystem(dir, { operation: 'open', identity: null }), changed);
  // Through the adapters: a directory swapped after the ownership lstat is refused.
  const store = path.join(dir, 'captures');
  createCaptureStore(store);
  const authority = path.join(dir, 'authority');
  createAuthorityStore(authority, { projectId: 'p', sessionId: 's', reviewRoundId: 'round1', phase: 'skeleton',
    reviewVersion: 'v1', approvedVersion: null, revision: 0 });
  const lstat = fs.lstatSync;
  let swapped = null;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => p === swapped ? lstat(other, ...rest) : lstat(p, ...rest));
  swapped = store;
  assert.throws(() => openCaptureStore(store), changed);
  swapped = authority;
  assert.throws(() => openAuthorityStore(authority), changed);
});

plainTest('F1 refusals use the create copy before mkdir, which names ext4', linux, async (t) => {
  const created = 'No store directory was created.';
  for (const [mounted, message] of [
    ['ext2', `strict stores refuse ext2 (only ext4 is allowed). ${created} For a new strict setup, choose a directory on ext4 (for example inside your Linux/WSL filesystem, separate from any future Windows-side anti-rollback anchor).`],
    ['missing', `strict store filesystem is unavailable. ${created} Verify the target path is on a readable ext4 filesystem before creating a new strict store.`],
  ]) {
    await t.test(mounted, (st) => {
      const dir = anyScratch(st);
      as(st, dir, EXT, mounted);
      assert.throws(() => requireStoreFilesystem(dir, { operation: 'create' }), { message });
    });
  }
});

test('store tests take an ext4 scratch root and never a tmpfs one', linux, () => {
  assert.equal(isExt4(storeRoot()), true);
  if (fs.statfsSync('/dev/shm').type === 0x01021994) assert.equal(isExt4('/dev/shm'), false);
  assert.equal(isExt4('/nonexistent-store-root'), false);
});

plainTest('F5 requires complete mount rows and retains high major and minor bits', () => {
  const dev = Number((1n << 44n) | (1n << 20n) | (259n << 8n) | 1n);
  const mountInfo = '7 1 4355:257 / / rw - ext4 /dev/test rw\n';
  const observed = { directory: '/state/store', dev, fdInfo: 'mnt_id: 7\n', mountInfo };
  const expected = { mountPoint: '/', type: 'ext4', source: '/dev/test' };
  assert.equal(matchesStoreMount(observed, expected), true);
  assert.equal(matchesStoreMount({ ...observed, mountInfo: mountInfo.replace('4355', '259') }, expected), false);
  for (const tail of ['- ext4', '- ext4 /dev/test', '- ext4 /dev/test rw extra']) {
    const incomplete = '8 7 8:32 / /other rw ' + tail + '\n';
    assert.equal(matchesStoreMount({ ...observed, mountInfo: mountInfo + incomplete }, expected), false);
  }
});

describe('F5 operator policy', () => {
  const plan = { project: '/work', scratch: '/run/private', storeParent: '/state',
    agentHome: 'fresh-tmpfs', writableBinds: ['/run/private/stage', '/other'] };
  const expected = { mountPoint: '/', type: 'ext4', source: '/dev/test' };
  const canonical = JSON.stringify(expected) + '\n';
  const location = '/etc/skeleton-skills/1234/store-mount.json';
  const root = '7 1 8:32 / / rw - ext4 /dev/test rw\n';
  const alias = '8 7 8:32 / /mnt/wslg/distro rw - ext4 /dev/test rw\n';

  // Entirely synthetic. No files in /etc are read or provisioned.
  function fixture(t) {
    const paths = new Map(), opened = [];
    const state = { bytes: canonical, mounts: root + alias, mode: 0o640n, change: {}, opened, reads: 0, uid: 1234, gid: 5678 };
    t.mock.method(process, 'geteuid', () => state.uid);
    t.mock.method(process, 'getegid', () => state.gid);
    const stat = name => {
      const file = name === location;
      return { uid: 0n, gid: 5678n, dev: 0x820n, ino: 9n, nlink: 1n,
        mode: file ? state.mode : 0o755n, size: BigInt(Buffer.byteLength(state.bytes)),
        isDirectory: () => !file, isFile: () => file,
        ...(file ? state.change : {}), ...(name === '/etc' ? state.ancestor : {}) };
    };
    t.mock.method(fs, 'realpathSync', name => name === state.symlink ? '/other' : name);
    t.mock.method(fs, 'lstatSync', name => ({ ...stat(name), ...(name === location ? state.replaced : {}) }));
    t.mock.method(fs, 'openSync', (name, flags) => {
      const requested = name;
      const match = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(name);
      if (match) name = paths.get(Number(match[1])).replace(/\/$/, '') + '/' + match[2];
      opened.push({ name, flags, requested });
      if (name === state.missing) throw Error('missing');
      const fd = opened.length + 100;
      paths.set(fd, name);
      return fd;
    });
    t.mock.method(fs, 'closeSync', fd => {
      const name = paths.get(fd);
      paths.delete(fd);
      if (name === state.closeFailure) throw Error('close failed');
    });
    t.mock.method(fs, 'fstatSync', fd => {
      const name = paths.get(fd);
      if (['/state/store', '/state-other/store'].includes(name)) return { dev: 0x820, ino: 10 };
      // Isolate the descriptor check. The path still reports the original stat.
      if (state.reads && name === state.changedAfterRead) return { ...stat(name), ctimeNs: 11n };
      return stat(name);
    });
    t.mock.method(fs, 'statfsSync', () => ({ type: 0xef53 }));
    t.mock.method(fs, 'readlinkSync', link => {
      const name = paths.get(Number(link.split('/').pop()));
      return name === state.moved ? name + '.moved' : name;
    });
    t.mock.method(fs, 'readFileSync', name => name === '/proc/self/mountinfo' ? state.mounts : 'mnt_id: 7\n');
    t.mock.method(fs, 'readSync', (fd, buffer) => {
      if (paths.get(fd) !== location) throw Error('wrong descriptor');
      state.reads++;
      return Buffer.from(state.bytes).copy(buffer);
    });
    t.after(() => assert.equal(paths.size, 0, 'no descriptors retained'));
    return state;
  }

  plainTest('F5 distinguishes the namespace home from real host bind sources', linux, t => {
    const state = fixture(t);
    for (const agentHome of [undefined, null, '/home/agent', '/run/private/stage', 'tmpfs', '']) {
      assert.equal(readOperatorMountPolicy({ ...plan, agentHome }), null);
    }
    assert.equal(state.opened.length, 0);
    assert.equal(readOperatorMountPolicy({ ...plan, writableBinds: new Set(plan.writableBinds) }), null);
    state.symlink = '/home/agent';
    assert.ok(readOperatorMountPolicy(plan), 'a host lookup for the namespace target would fail');
    assert.ok(readOperatorMountPolicy({ ...plan, writableBinds: [] }));
    assert.equal(readOperatorMountPolicy({ ...plan, writableBinds: ['/home/agent'] }), null,
      'the same spelling explicitly listed as a host source must still be checked');
    assert.equal(readOperatorMountPolicy({ ...plan, writableBinds: [], scratch: '/state/work' }), null);
    assert.equal(readOperatorMountPolicy({ ...plan, writableBinds: [], project: '/state/project' }), null);
  });

  plainTest('F5 keeps history outside scratch and every writable bind, including aliases', linux, t => {
    const state = fixture(t);
    const read = (storeParent, bind = '/other') => readOperatorMountPolicy({
      ...plan, storeParent, writableBinds: [bind],
    });
    for (const parent of ['/other', '/other/store', '/run', '/run/private/history']) {
      assert.equal(read(parent), null, parent);
    }
    assert.equal(read('/state', '/state/bind'), null);
    assert.equal(read('/state', '/state'), null);
    assert.equal(readOperatorMountPolicy({ ...plan, scratch: '/state/work' }), null);
    // The project is deliberately absent from writableBinds.
    assert.equal(read('/work'), null);
    assert.equal(read('/work/history'), null);
    assert.equal(readOperatorMountPolicy({ ...plan, project: '/state/project' }), null);
    assert.equal(state.reads, 0, 'reject overlap before reading the candidate');
    assert.ok(read('/state', '/state-other'));
    const mount = (id, point) => id + ' 7 8:48 / ' + point + ' rw - ext4 /dev/second rw\n';
    // A shared mount alone does not expose disjoint sibling directories.
    state.mounts = root + mount(9, '/data') + alias;
    assert.ok(read('/data/state', '/data/work'));
    for (const a of ['/data', '/data/state/child']) {
      for (const b of ['/bind', '/bind/work/child']) {
        const left = mount(9, a), right = mount(10, b);
        for (const pair of [left + right, right + left]) {
          state.mounts = root + pair;
          assert.equal(read('/data/state', '/bind/work'), null, a + ' / ' + b);
          assert.ok(read('/data/state', '/unrelated'));
        }
      }
    }
    state.mounts = root + mount(9, '/data') + mount(10, '/bind').replace('8:48', '8:64');
    assert.ok(read('/data/state', '/bind/work'));
    // A shared ancestor mount must not hide a second mount of the device.
    const parent = mount(9, '/data'), child = mount(10, '/data/state/child');
    for (const rows of [parent + child, child + parent]) {
      state.mounts = root + rows;
      assert.equal(read('/data/state', '/data/work'), null);
    }
    state.mounts = root + parent + mount(10, '/work');
    assert.equal(read('/data/state'), null, 'project exposed through a separate mount of the same device');
  });

  plainTest('F5 reads only the fixed, root-owned operator snapshot and requires its recorded digest', linux, t => {
    const state = fixture(t);
    const policy = readOperatorMountPolicy(plan);
    const digest = createHash('sha256').update(canonical).digest('hex');
    assert.deepEqual(policy, { expected, sha256: digest });
    assert.ok(Object.isFrozen(policy) && Object.isFrozen(policy.expected));
    assert.deepEqual(state.opened.map(x => x.name), ['/', '/etc', '/etc/skeleton-skills', '/etc/skeleton-skills/1234', location]);
    assert.deepEqual(state.opened.map(x => x.requested), [
      '/', '/proc/self/fd/101/etc', '/proc/self/fd/102/skeleton-skills',
      '/proc/self/fd/103/1234', '/proc/self/fd/104/store-mount.json',
    ]);
    for (const { flags } of state.opened) {
      assert.ok(flags & fs.constants.O_NOFOLLOW);
      assert.equal(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT), 0);
    }
    const verify = hash => verifyOperatorStoreMount(plan, hash, '/state/store', { dev: 0x820, ino: 10 });
    assert.equal(verify(digest), true);
    assert.equal(verify(undefined), false);
    assert.equal(verify('0'.repeat(64)), false);
    assert.equal(verifyOperatorStoreMount(plan, digest, '/state/other', { dev: 0x820, ino: 10 }), false);
    assert.equal(verifyOperatorStoreMount(plan, digest, '/state-other/store', { dev: 0x820, ino: 10 }), false);
    state.bytes = canonical.replace('test', 'new');
    state.mounts = root.replace('test', 'new');
    assert.equal(verify(digest), false, 'changing both the host file and mount must not self-approve');
  });

  plainTest('F5 refuses privileged launcher identities before any policy open', linux, t => {
    const state = fixture(t);
    for (const key of ['uid', 'gid']) {
      const saved = state[key];
      state[key] = 0;
      assert.equal(readOperatorMountPolicy(plan), null, key);
      assert.equal(state.opened.length, 0, key);
      state[key] = saved;
    }
    assert.ok(readOperatorMountPolicy(plan));
  });

  plainTest('F5 accepts exactly 4096 bytes and refuses an oversized policy before reading it', linux, t => {
    const state = fixture(t);
    state.mode = 0o440n;
    state.bytes = canonical.replace('test', 'test' + 'a'.repeat(4096 - Buffer.byteLength(canonical)));
    assert.ok(readOperatorMountPolicy(plan));
    assert.equal(state.reads, 1);
    state.bytes = state.bytes.replace('/dev/', '/dev/x');
    assert.equal(readOperatorMountPolicy(plan), null);
    assert.equal(state.reads, 1);
  });

  plainTest('F5 refuses ambiguous bytes, aliases, writable ancestors and changed evidence', linux, t => {
    const state = fixture(t);
    for (const bytes of [canonical.replace('test', '\\ud800'), canonical.replace('"/"', '"/\\udfff"'), '',
      Buffer.from([255]), canonical + '\n',
      canonical.replace('{', '{"type":"ext4",'), canonical.replace('{', '{"extra":null,'),
      canonical.replace('"type":"ext4",', ''), canonical.replace('ext4', 'ext3')]) {
      state.bytes = bytes;
      assert.equal(readOperatorMountPolicy(plan), null);
    }
    state.bytes = canonical;
    for (const [key, values] of Object.entries({
      mode: [0o644n, 0o660n, 0o4640n], change: [{ size: 1n }, { nlink: 2n }, { uid: 1234n }, { gid: 1n }, { isFile: () => false }],
      ancestor: [{ uid: 1234n }, { mode: 0o775n }], replaced: [{ ino: 8n }, { ctimeNs: 10n }],
      changedAfterRead: [location, '/etc'], moved: [location, '/etc'],
      closeFailure: [location, '/etc'], missing: [location, '/etc/skeleton-skills'], symlink: [plan.writableBinds[0], plan.project],
      mounts: ['', root + root, root.replace('7 1', '9 1'), root.replace('8:32', '8:33'),
        root.replace(' / / ', ' /other / '), root + root.replace('7 1', '9 1'), root + alias.replace('/mnt/wslg/distro', '/other/nested'),
        root + alias.replace('/mnt/wslg/distro', '/etc'), root + alias.replace('/mnt/wslg/distro', '/run')],
    })) {
      const previous = state[key];
      for (const bad of values) {
        state[key] = bad;
        state.reads = 0;
        assert.equal(readOperatorMountPolicy(plan), null, key);
      }
      state[key] = previous;
    }
    for (const change of [{ project: '/etc' }, { scratch: '/etc/skeleton-skills' },
      { storeParent: '/' }, { project: '/work\uFFFD' }, { scratch: '/run/\ud800' },
      { writableBinds: undefined }, { writableBinds: '/other' }, { writableBinds: ['/other', '/etc'] }]) {
      assert.equal(readOperatorMountPolicy({ ...plan, ...change }), null);
    }
    assert.ok(readOperatorMountPolicy(plan));
  });
});
