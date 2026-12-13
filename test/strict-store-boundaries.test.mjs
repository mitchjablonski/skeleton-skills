import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeTest } from './ext4-store-root.mjs';
import { checkExit, runMatrix } from './live/strict-store-crash.mjs';

storeTest('F7 traces each real writer and checks completed stores without interrupting a process',
  { skip: process.platform !== 'linux' }, () => {
    assert.deepEqual(runMatrix(['--trace']), {
      strictState: 'unverified', mode: 'trace',
      checked: {
        capture: ['write', 'file', 'link', 'unlink', 'installed-file', 'directory', 'parent'],
        authority: ['write', 'file', 'rename', 'directory', 'unlock-directory', 'parent'],
        version: ['write', 'file', 'stage', 'rename', 'directory', 'parent'],
        current: ['write', 'file', 'rename', 'installed-file', 'directory', 'parent'],
      },
    });
  });

test('F7 requires an exact mode and rejects missing or mismatched disposable distributions', () => {
  const wrong = (process.env.WSL_DISTRO_NAME ?? '') + '-unmatched';
  for (const args of [[], ['--trace', wrong], ['--approved-disposable-distro'],
    ['--approved-disposable-distro', ''], ['--approved-disposable-distro', wrong]]) {
    assert.throws(() => runMatrix(args), /independently approved/);
  }
});

test('F7 distinguishes a marked SIGKILL from a normal return, timeout or wrong checkpoint', () => {
  const expected = ['write', 'file'];
  const killed = { stdout: '{}\nwrite\nfile\n', status: null, signal: 'SIGKILL', stderr: '' };
  const done = { ...killed, status: 0, signal: null };
  assert.deepEqual(checkExit(killed, expected, true), {});
  assert.deepEqual(checkExit(done, expected, false), {});
  assert.throws(() => checkExit(killed, expected, false));
  for (const child of [done, { ...killed, status: 0 }, { ...killed, signal: 'SIGTERM' },
    { ...killed, error: Error('timeout') }, { ...killed, stdout: '{}\nwrite\n' },
    { ...killed, stdout: '{}\nfile\nwrite\n' }, { ...killed, stdout: '{}\nwrite\nfile\nrename\n' }]) {
    assert.throws(() => checkExit(child, expected, true));
  }
});
