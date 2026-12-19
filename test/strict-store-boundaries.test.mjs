import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { storeRoot, storeTest } from './ext4-store-root.mjs';
import { checkExit, runMatrix } from './live/strict-store-crash.mjs';
import { matrix, reopen } from './fixtures/strict-store-boundaries.mjs';
import { openStrictPublicationStore } from '../lib/strict-publication-store.mjs';

const BOUNDARIES_URL = new URL('./fixtures/strict-store-boundaries.mjs', import.meta.url).href;

storeTest('F7 traces each real writer and checks completed stores without interrupting a process',
  { skip: process.platform !== 'linux' }, () => {
    assert.deepEqual(runMatrix(['--trace']), {
      strictState: 'unverified', mode: 'trace',
      checked: {
        capture: ['write', 'file', 'link', 'unlink', 'installed-file', 'directory', 'parent'],
        authority: ['write', 'file', 'rename', 'directory', 'unlock-directory', 'parent'],
        version: ['write', 'file', 'stage', 'rename', 'directory', 'parent'],
        current: ['write', 'file', 'rename', 'installed-file', 'directory', 'parent'],
        journal: ['write', 'file', 'rename', 'directory', 'parent', 'unlock-directory', 'unlock-parent'],
      },
    });
  });

storeTest('publication journal SIGKILL at every barrier preserves lock/bytes and recovers cleanly after operator unlock',
  { skip: process.platform !== 'linux' }, () => {
    const journalKey = Buffer.alloc(32, 42);
    const journalOptions = { projectId: 'p', projectKey: journalKey, verifyVersion: () => true, verifyIntent: () => true };
    const points = matrix.journal;
    const childCode = `
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setup, write, matrix } from ${JSON.stringify(BOUNDARIES_URL)};
const target = process.argv[1];
const root = path.resolve('fixture'), dir = path.join(root, 'store');
const seed = setup(root, 'journal');
fs.writeSync(1, JSON.stringify(seed) + '\\n');
const points = matrix.journal;
let index = 0, temp;
function mark(point) {
  assert.equal(point, points[index++], 'journal unexpected barrier ' + point);
  fs.writeSync(1, point + '\\n');
  if (point === target) process.kill(process.pid, 'SIGKILL');
}
const location = fd => fs.readlinkSync('/proc/self/fd/' + fd);
const { writeFileSync } = fs;
fs.writeFileSync = (fd, ...rest) => {
  writeFileSync(fd, ...rest);
  if (typeof fd !== 'number' || temp) return;
  const first = path.relative(dir, location(fd)).split(path.sep)[0];
  if (!first.endsWith('.tmp')) return;
  temp = path.join(dir, first);
  mark('write');
};
write(dir, 'journal', seed, {
  fsyncSync(fd) {
    fs.fsyncSync(fd);
    if (!temp) return;
    const file = location(fd);
    if (file === root) mark(!fs.existsSync(path.join(dir, '.publication-lock')) ? 'unlock-parent' : 'parent');
    else if (file === dir) mark(!fs.existsSync(path.join(dir, '.publication-lock')) ? 'unlock-directory' : 'directory');
    else if (file === temp) mark('file');
    else throw Error('unexpected sync target: ' + file);
  },
  renameSync(from, to) {
    assert.equal(from, temp);
    fs.renameSync(from, to);
    mark('rename');
  },
});
assert.fail('writer survived SIGKILL at ' + target);
`;
    for (const target of points) {
      const cwd = fs.mkdtempSync(path.join(storeRoot(), 'skel-journal-sigkill-'));
      try {
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode, target], {
          cwd, encoding: 'utf8', timeout: 30000, env: { LANG: 'C' },
        });
        const expected = points.slice(0, points.indexOf(target) + 1);
        const seed = checkExit(child, expected, true);
        const dir = path.join(cwd, 'fixture', 'store');
        reopen(dir, 'journal', seed, target, true);
        if (!['unlock-directory', 'unlock-parent'].includes(target)) {
          const lockDir = path.join(dir, '.publication-lock');
          const holder = JSON.parse(fs.readFileSync(path.join(lockDir, 'holder.json'), 'utf8'));
          assert.equal(holder.pid, child.pid, `${target}: holder pid mismatch`);
          // Simulate outside-host manual unlock after confirmed child death.
          fs.rmSync(lockDir, { recursive: true });
          const store = openStrictPublicationStore(dir, journalOptions);
          if (['write', 'file'].includes(target)) {
            for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.tmp'))) {
              fs.unlinkSync(path.join(dir, name));
            }
            assert.deepEqual(store.resolve(), { kind: 'selection', current: null }, target);
            assert.deepEqual(store.begin(seed.intent), { kind: 'pending', next: seed.intent.next }, target);
          } else {
            assert.deepEqual(store.begin(seed.intent), { kind: 'pending', next: seed.intent.next }, target);
            assert.deepEqual(store.recover(), { kind: 'selection', current: seed.intent.next }, target);
            assert.deepEqual(store.begin(seed.intent), { kind: 'completed', next: seed.intent.next }, target);
          }
        }
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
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
