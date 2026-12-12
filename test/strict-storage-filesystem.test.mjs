// Decision F1 (docs/strict-filesystem-boundary.md, sts-nvi6): the strict store
// adapters and durable history admit ext4 only, by statfs magic and the
// mountinfo filesystem name. Everything else, including an unknown type, is
// refused. Also sts-cqmf: a sign-extended 32-bit f_type is normalised.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mountFilesystemType, requireStoreFilesystem } from '../lib/strict-storage-filesystem.mjs';
import { prepareDurableHistory, createScratch, FILESYSTEM_TYPES } from '../lib/strict-directories.mjs';

const linux = { skip: process.platform !== 'linux' };
const EXT = 0xef53;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-fs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The real mount id of `dir`, so a test can rename its filesystem type in mountinfo.
function mountIdOf(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { return /^mnt_id:\s*([0-9]+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))[1]; }
  finally { fs.closeSync(fd); }
}

// statfs reports `magic` for `dir`; mountinfo names `mounted` for its mount (unless undefined).
function as(t, dir, magic, mounted) {
  const statfs = fs.statfsSync, read = fs.readFileSync, id = mountIdOf(dir);
  t.mock.method(fs, 'statfsSync', (p, ...rest) => p === dir ? { ...statfs(p, ...rest), type: magic } : statfs(p, ...rest));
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
  // Everything below assumes os.tmpdir() is ext4, as on the CI runner and WSL's root filesystem.
  const dir = scratch(t);
  assert.equal(fs.statfsSync(dir).type, EXT);
  assert.equal(mountFilesystemType(dir), 'ext4');
});

test('F1: ext4 (magic and mountinfo) is the only type a store adapter admits', linux, (t) => {
  const dir = scratch(t);
  as(t, dir, EXT, 'ext4');
  assert.doesNotThrow(() => requireStoreFilesystem(dir));
});

test('F1: ext2 and ext3 share the ext4 magic and are refused by their mountinfo name', linux, async (t) => {
  for (const name of ['ext2', 'ext3']) {
    await t.test(name, (st) => {
      const dir = scratch(st);
      as(st, dir, EXT, name);
      assert.throws(() => requireStoreFilesystem(dir), { message: `strict stores refuse ${name} (only ext4 is allowed)` });
    });
  }
});

test('F1: every previously denied type, other named types and an unknown magic are refused', linux, async (t) => {
  const cases = [
    [0x01021997, '9p/DrvFS'], [0x6969, 'NFS'], [0x517b, 'SMB'], [0xff534d42, 'CIFS/SMB'], [0xfe534d42, 'SMB2'],
    [0x65735546, 'FUSE'], [0x01021994, 'tmpfs'], [0x58465342, 'XFS'], [0x9123683e, 'Btrfs'], [0x794c7630, 'overlayfs'],
    [0x12345678, 'an unrecognized filesystem (0x12345678)'], [0, 'an unrecognized filesystem (0x0)'],
  ];
  for (const [magic, name] of cases) {
    await t.test(name, (st) => {
      const dir = scratch(st);
      as(st, dir, magic, 'ext4'); // even when mountinfo would say ext4, the magic decides first
      assert.throws(() => requireStoreFilesystem(dir), { message: `strict stores refuse ${name} (only ext4 is allowed)` });
    });
  }
});

test('sts-cqmf: a sign-extended 32-bit f_type is normalised before the lookup', linux, async (t) => {
  for (const [magic, name] of [[0xff534d42 | 0, 'CIFS/SMB'], [0xfe534d42 | 0, 'SMB2']]) {
    await t.test(name, (st) => {
      assert.ok(magic < 0);
      const dir = scratch(st);
      as(st, dir, magic);
      assert.throws(() => requireStoreFilesystem(dir), { message: `strict stores refuse ${name} (only ext4 is allowed)` });
    });
  }
});

test('F1: an unreadable or missing mountinfo entry makes the filesystem unavailable, not admitted', linux, async (t) => {
  for (const mounted of ['unreadable', 'missing', 'bad/type']) {
    await t.test(mounted, (st) => {
      const dir = scratch(st);
      as(st, dir, EXT, mounted);
      assert.throws(() => requireStoreFilesystem(dir), { message: 'strict store filesystem is unavailable' });
    });
  }
});

test('F1: durable history admits ext4 only; scratch still admits tmpfs, XFS and Btrfs', linux, (t) => {
  const dir = scratch(t);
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
