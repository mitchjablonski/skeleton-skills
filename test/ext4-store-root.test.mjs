// The ext4 store-root choice (test/ext4-store-root.mjs, sts-ibcl), with the
// host's filesystem probe injected: which root store tests use, when they
// skip, and that CI fails instead of skipping.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chooseStoreRoot, isExt4 } from './ext4-store-root.mjs';

const host = (ext4Dirs, env = {}, tmpdir = '/tmp') => chooseStoreRoot({
  platform: 'linux', env, tmpdir, ext4: (dir) => ext4Dirs.includes(dir),
});

test('the override is used when it is ext4, ahead of os.tmpdir() and /var/tmp', () => {
  assert.deepEqual(host(['/srv/ext4', '/tmp', '/var/tmp'], { SKEL_TEST_STORE_ROOT: '/srv/ext4' }),
    { root: '/srv/ext4', skip: false, fail: false });
});

test('a non-ext4 override never falls back to another root', () => {
  const chosen = host(['/tmp', '/var/tmp'], { SKEL_TEST_STORE_ROOT: '/dev/shm' });
  assert.equal(chosen.root, null);
  assert.equal(chosen.fail, false);
  assert.match(chosen.skip, /^SKEL_TEST_STORE_ROOT \(\/dev\/shm\) is not an ext4 directory/);
});

test('os.tmpdir() is used when it is ext4', () => {
  assert.deepEqual(host(['/tmp', '/var/tmp']), { root: '/tmp', skip: false, fail: false });
  assert.deepEqual(host(['/home/u/tmp'], {}, '/home/u/tmp'), { root: '/home/u/tmp', skip: false, fail: false });
});

test('/var/tmp is the fallback when os.tmpdir() is not ext4', () => {
  assert.deepEqual(host(['/var/tmp']), { root: '/var/tmp', skip: false, fail: false });
});

test('with no ext4 root, store tests skip with a reason naming the override', () => {
  for (const env of [{}, { CI: '' }, { CI: 'false' }, { CI: '0' }, { GITHUB_ACTIONS: 'false' }]) {
    const chosen = host([], env);
    assert.equal(chosen.root, null);
    assert.equal(chosen.fail, false);
    assert.match(chosen.skip, /^no ext4 scratch root .*set SKEL_TEST_STORE_ROOT/, JSON.stringify(env));
  }
});

test('under CI, no ext4 root is a failure, not a skip', () => {
  for (const env of [{ CI: '1' }, { CI: 'true' }, { GITHUB_ACTIONS: 'true' },
    { CI: 'true', SKEL_TEST_STORE_ROOT: '/dev/shm' }]) {
    const chosen = host([], env);
    assert.equal(chosen.root, null);
    assert.equal(chosen.skip, false);
    assert.match(chosen.fail, /CI requires an ext4 store root$/, JSON.stringify(env));
  }
});

test('non-Linux hosts keep os.tmpdir(); their store tests skip on platform', () => {
  assert.deepEqual(chooseStoreRoot({ platform: 'darwin', env: { CI: 'true' }, tmpdir: '/private/tmp', ext4: () => false }),
    { root: '/private/tmp', skip: false, fail: false });
});

// storeTest itself, in a child test run: with a tmpfs override it skips the
// body with the reason, and under CI it fails with the reason instead.
const tmpfs = (() => { try { return fs.statfsSync('/dev/shm').type === 0x01021994 ? '/dev/shm' : null; } catch { return null; } })();
test('storeTest skips without an ext4 root, fails under CI, and runs the body on ext4', {
  skip: process.platform !== 'linux' ? true : tmpfs ? false : '/dev/shm is not tmpfs on this host',
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-root-child-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'child.test.mjs');
  const helper = pathToFileURL(fileURLToPath(new URL('./ext4-store-root.mjs', import.meta.url))).href;
  fs.writeFileSync(file, `import { storeTest } from ${JSON.stringify(helper)};\nstoreTest('needs a store', () => { console.log('BODY-RAN'); });\n`);
  const run = (env) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CI', 'GITHUB_ACTIONS', 'SKEL_TEST_STORE_ROOT', 'NODE_TEST_CONTEXT'].includes(k)));
    return spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { env: { ...clean, ...env }, encoding: 'utf8' });
  };
  const skipped = run({ SKEL_TEST_STORE_ROOT: tmpfs });
  assert.equal(skipped.status, 0);
  assert.match(skipped.stdout, /# SKIP SKEL_TEST_STORE_ROOT \(\/dev\/shm\) is not an ext4 directory/);
  assert.doesNotMatch(skipped.stdout, /BODY-RAN/);
  const failed = run({ SKEL_TEST_STORE_ROOT: tmpfs, CI: 'true' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /CI requires an ext4 store root/);
  assert.doesNotMatch(failed.stdout, /BODY-RAN/);
  if (isExt4(os.tmpdir())) {
    const ran = run({ SKEL_TEST_STORE_ROOT: os.tmpdir(), CI: 'true' });
    assert.equal(ran.status, 0);
    assert.match(ran.stdout, /BODY-RAN/);
  }
});
