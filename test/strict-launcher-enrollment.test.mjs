import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLauncherEnrollment } from '../lib/strict-launcher-enrollment.mjs';

const test = (name, fn) => storeTest(name, { skip: process.platform !== 'linux' && 'Linux only' }, fn);
const clone = value => JSON.parse(JSON.stringify(value));
const bad = fn => assert.throws(fn, { code: 'evidence-invalid' });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), 'launcher-enrollment-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mkdir = name => { const dir = path.join(root, name); fs.mkdirSync(dir, { mode: 0o700 }); return dir; };
  const directory = mkdir('enrollment'), project = mkdir('project'), storeParent = mkdir('store');
  const stat = fs.lstatSync(project);
  const projectIdentity = { path: project, dev: stat.dev, ino: stat.ino };
  const selection = { projectId: 'project', sessionId: 'session', reviewRoundId: 'round',
    phase: 'skeleton', revision: 0, reviewVersion: 'a'.repeat(64), captureVersion: 'b'.repeat(64), authorityInstanceId: 'c'.repeat(64) };
  const store = openLauncherEnrollment(directory, 'project');
  const begin = (predecessor = null, sessionId = selection.sessionId, parent = storeParent) =>
    store.beginEnrollment({ sessionId, projectIdentity, storeParent: parent, predecessor });
  const take = (selected = selection, parent = storeParent) => store.take({ selection: selected, projectIdentity, storeParent: parent });
  const finish = () => { const attempt = begin(); assert.equal(store.finishEnrollment(store.pinEnrollment(clone(attempt), clone(selection)), clone(selection)), true); };
  return { root, mkdir, directory, project, storeParent, projectIdentity, selection, store, begin, take, finish };
}

test('enrollment leases round trip, approve, close and reject stale releases', t => {
  const f = fixture(t);
  assert.deepEqual(f.store.read(), { status: 'absent', record: null, locked: false });
  f.finish();
  const lease = clone(f.take());
  assert.equal(typeof lease.launchId, 'string');
  assert.deepEqual(lease.selection, f.selection);
  assert.deepEqual(lease.projectIdentity, f.projectIdentity);
  assert.equal(lease.storeParent, f.storeParent);
  assert.equal(lease.savedStop, null);
  const other = openLauncherEnrollment(f.directory, 'project');
  assert.equal(other.check(lease), true);
  bad(() => f.take()); // A persisted open lease is not a transient mkdir collision.
  assert.equal(other.check({ ...lease, launchId: 'wrong' }), false);
  bad(() => other.close({ ...lease, launchId: 'wrong' }, f.selection));
  const approved = { ...f.selection, phase: 'fill', revision: 1 };
  assert.equal(other.close(lease, approved), true);
  assert.equal(f.store.check(lease), false);
  bad(() => f.store.close(lease, approved));
  bad(() => f.take());
  const next = f.take(approved);
  assert.notEqual(next.launchId, lease.launchId);
  assert.equal(f.store.close(clone(next), approved), true);
});

test('ending preserves exact stop pins and requires an explicit predecessor for a successor', t => {
  const f = fixture(t); f.finish();
  const lease = f.take();
  const pins = { projectId: 'project', sessionId: 'session', reviewRoundId: 'round',
    generationSequence: 1, instanceId: 'd'.repeat(64), requestSha256: 'e'.repeat(64) };
  bad(() => f.store.end(lease, { ...pins, sessionId: 'other' }));
  assert.equal(f.store.check(lease), true);
  assert.equal(f.store.end(clone(lease), pins), true);
  const ended = clone(f.store.read().record);
  bad(() => f.begin());
  const parent = f.mkdir('successor-store');
  const selection = { ...f.selection, sessionId: 'successor' };
  const attempt = f.begin(ended, selection.sessionId, parent);
  assert.equal(f.store.finishEnrollment(f.store.pinEnrollment(clone(attempt), selection), selection), true);
  const next = f.take(selection, parent);
  assert.deepEqual(next.savedStop, { storeParent: f.storeParent, pins });
  assert.equal(f.store.close(next, selection), true);
});

test('checks observe live project replacement and selection mismatches', t => {
  const f = fixture(t); f.finish();
  bad(() => f.take({ ...f.selection, authorityInstanceId: 'f'.repeat(64) }));
  const lease = f.take();
  fs.renameSync(f.project, path.join(f.root, 'old-project'));
  fs.mkdirSync(f.project, { mode: 0o700 });
  assert.equal(f.store.check(lease), false);
  bad(() => f.store.close(lease, f.selection));
});

test('unreadable records cannot supply inferred predecessor evidence', t => {
  const f = fixture(t); f.finish();
  const records = fs.readdirSync(f.directory).filter(name => name.endsWith('.json'));
  assert.equal(records.length, 1);
  fs.writeFileSync(path.join(f.directory, records[0]), '{broken');
  assert.deepEqual(f.store.read(), { status: 'unreadable', record: null, locked: false });
  bad(() => f.begin());
  bad(() => f.take());
});

test('only an explicit first enrollment and its own attempt can establish the first binding', t => {
  const f = fixture(t);
  bad(() => f.store.beginEnrollment({ sessionId: 'session', projectIdentity: f.projectIdentity,
    storeParent: f.storeParent }));
  const attempt = f.begin();
  bad(() => f.begin());
  bad(() => f.take());
  bad(() => f.store.finishEnrollment({ ...attempt, attemptId: 'f'.repeat(64) }, f.selection));
  bad(() => f.store.finishEnrollment(attempt, { ...f.selection, sessionId: 'other' }));
  assert.deepEqual(f.store.read(), { status: 'enrolling', record: attempt, locked: false });
  bad(() => f.store.finishEnrollment(attempt, f.selection));
  for (const change of [{ phase: 'fill' }, { revision: 1 }, { revision: -1 }, { revision: -0 },
    { sessionId: 'other' }, { extra: true }])
    bad(() => f.store.pinEnrollment(attempt, { ...f.selection, ...change }));
  bad(() => f.store.pinEnrollment({ ...attempt, attemptId: 'f'.repeat(64) }, f.selection));
  const pinned = f.store.pinEnrollment(attempt, f.selection);
  bad(() => f.store.pinEnrollment(attempt, f.selection));
  bad(() => f.store.pinEnrollment(pinned, f.selection));
  assert.deepEqual(openLauncherEnrollment(f.directory, 'project').read().record, pinned);
  bad(() => f.store.finishEnrollment(pinned, { ...f.selection, reviewRoundId: 'other' }));
  bad(() => f.store.finishEnrollment(pinned, { ...f.selection, authorityInstanceId: 'f'.repeat(64) }));
  f.store.finishEnrollment(pinned, f.selection);
  assert.equal(Object.hasOwn(f.store.read().record, 'pinnedSelection'), false);
  bad(() => f.take(f.selection, f.mkdir('copy')));
  const lease = f.take();
  bad(() => f.store.close(lease, { ...f.selection, phase: 'fill' }));
  bad(() => f.store.close(lease, { ...f.selection, revision: 1, authorityInstanceId: '1'.repeat(64) }));
  assert.equal(f.store.check(lease), true);
});

test('read reports a lock even before the first record and never clears it', t => {
  const f = fixture(t);
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    mkdir(dir, options);
    return mkdir(dir, options); // Another enrollment won and has not written yet.
  }, { times: 1 });
  assert.throws(() => f.begin(), { code: 'busy' });
  assert.deepEqual(f.store.read(), { status: 'absent', record: null, locked: true });
  assert.throws(() => f.begin(), { code: 'busy' });
});

test('a lock that vanishes after mkdir is busy for take and retried only for retirement', t => {
  const f = fixture(t); f.finish();
  const mkdir = fs.mkdirSync;
  let collide = true;
  t.mock.method(fs, 'mkdirSync', (dir, options) => {
    mkdir(dir, options);
    if (collide) {
      collide = false;
      try { mkdir(dir, options); } finally { fs.rmdirSync(dir); }
    }
  });
  assert.throws(() => f.take(), { code: 'busy' });
  const lease = f.take();
  collide = true;
  assert.equal(f.store.close(lease, f.selection), true);
  const next = f.take();
  collide = true;
  assert.equal(f.store.end(next, { projectId: 'project', sessionId: 'session', reviewRoundId: 'round',
    generationSequence: 1, instanceId: 'd'.repeat(64), requestSha256: 'e'.repeat(64) }), true);
  assert.equal(f.store.read().locked, false);
});

test('failure acquiring a lock is never retried as contention', t => {
  const f = fixture(t); f.finish();
  const lease = f.take();
  const mkdir = t.mock.method(fs, 'mkdirSync', () => { throw Object.assign(Error(), { code: 'EIO' }); });
  assert.throws(() => f.store.close(lease, f.selection), { code: 'store-outcome-unknown' });
  assert.equal(mkdir.mock.callCount(), 1);
  assert.equal(f.store.check(lease), true);
});

test('read and check never contend with the writer, only a mkdir collision reports busy', t => {
  const f = fixture(t); f.finish();
  const lease = f.take();
  const record = fs.readdirSync(f.directory)[0];
  const lock = path.join(f.directory, '.' + record.slice(0, -5) + '-lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  const before = fs.readdirSync(f.directory);
  assert.equal(f.store.check(clone(lease)), true);
  assert.equal(f.store.read().status, 'open');
  assert.equal(f.store.read().locked, true);
  assert.throws(() => f.store.close(lease, f.selection), { code: 'busy' });
  assert.deepEqual(fs.readdirSync(f.directory), before);
  assert.deepEqual(fs.readdirSync(lock), []);
  assert.equal(f.store.check(lease), true);
});

for (const fault of ['rename', 'directory sync', 'release']) {
  test('unknown enrollment outcome during ' + fault + ' cannot be reported as busy', t => {
    const f = fixture(t); f.finish();
    let renamed = false;
    const collision = () => { throw Object.assign(Error('injected'), { code: 'EEXIST' }); };
    const writer = openLauncherEnrollment(f.directory, 'project', {
      renameSync(from, to) {
        if (fault === 'rename') collision();
        fs.renameSync(from, to);
        renamed = true;
      },
      fsyncSync(fd) {
        if (renamed && fs.fstatSync(fd).isDirectory()) {
          const held = fs.readdirSync(f.directory).some(name => name.endsWith('-lock'));
          if (held === (fault === 'directory sync')) collision();
        }
        fs.fsyncSync(fd);
      },
    });
    assert.throws(() => writer.take({ selection: f.selection, projectIdentity: f.projectIdentity,
      storeParent: f.storeParent }), { code: 'store-outcome-unknown' });
    assert.equal(f.store.read().status, fault === 'rename' ? 'closed' : 'open');
    assert.equal(f.store.read().locked, fault !== 'release');
    assert.equal(fs.readdirSync(f.directory).some(name => name.endsWith('-lock')), fault !== 'release');
  });
}
