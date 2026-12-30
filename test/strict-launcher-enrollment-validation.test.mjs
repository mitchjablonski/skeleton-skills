import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLauncherEnrollment } from '../lib/strict-launcher-enrollment.mjs';
import { canonicalAnchorJson } from '../lib/strict-anchor-head.mjs';

const test = (name, fn) => storeTest(name, { skip: process.platform !== 'linux' && 'Linux only' }, fn);
const clone = value => JSON.parse(JSON.stringify(value));
const bad = fn => assert.throws(fn, { code: 'evidence-invalid' });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), 'enrollment-validation-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mkdir = name => { const dir = path.join(root, name); fs.mkdirSync(dir, { mode: 0o700 }); return dir; };
  const directory = mkdir('index'), project = mkdir('project'), storeParent = mkdir('store');
  const identity = dir => { const { dev, ino } = fs.lstatSync(dir); return { path: dir, dev, ino }; };
  const projectIdentity = identity(project);
  const selection = { projectId: 'project', sessionId: 'session', reviewRoundId: 'round', phase: 'skeleton',
    revision: 0, reviewVersion: 'a'.repeat(64), captureVersion: 'b'.repeat(64), authorityInstanceId: 'c'.repeat(64) };
  const pins = { projectId: 'project', sessionId: 'session', reviewRoundId: 'round', generationSequence: 1,
    instanceId: 'd'.repeat(64), requestSha256: 'e'.repeat(64) };
  const store = openLauncherEnrollment(directory, 'project');
  const begin = (predecessor = null, overrides = {}) => store.beginEnrollment({ sessionId: 'session',
    projectIdentity, storeParent, predecessor, ...overrides });
  store.finishEnrollment(store.pinEnrollment(begin(), selection), selection);
  const take = overrides => store.take({ selection, projectIdentity, storeParent, ...overrides });
  const file = path.join(directory, fs.readdirSync(directory).find(name => name.endsWith('.json')));
  return { directory, store, selection, pins, begin, take, mkdir, identity, projectIdentity, file };
}

test('a launch ID does not authorize a changed lease binding', t => {
  const f = fixture(t), lease = f.take();
  for (const change of [{ selection: { ...lease.selection, reviewRoundId: 'other' } },
    { projectIdentity: { ...lease.projectIdentity, ino: lease.projectIdentity.ino + 1 } },
    { storeParent: f.mkdir('other-store') }, { savedStop: { storeParent: '/other', pins: f.pins } }]) {
    const forged = { ...clone(lease), ...change };
    assert.equal(f.store.check(forged), false);
    bad(() => f.store.close(forged, f.selection));
    bad(() => f.store.end(forged, f.pins));
    assert.equal(f.store.check(lease), true);
  }
});

test('successors require the exact ended predecessor and original project identity', t => {
  const f = fixture(t), lease = f.take();
  const fresh = { sessionId: 'successor', storeParent: f.mkdir('successor-store') };
  bad(() => f.begin(clone(f.store.read().record), fresh));
  assert.equal(f.store.end(lease, f.pins), true);
  const ended = clone(f.store.read().record);
  bad(() => f.begin({ ...ended, attemptId: 'f'.repeat(64) }, fresh));
  bad(() => f.begin(ended, { ...fresh, projectIdentity: f.identity(f.mkdir('other-project')) }));
  assert.equal(f.store.read().status, 'ended');
  const attempt = f.begin(ended, fresh);
  assert.deepEqual(attempt.savedStop, { storeParent: lease.storeParent, pins: f.pins });
});

test('take compares project identity even when selection and store match', t => {
  const f = fixture(t);
  bad(() => f.take({ projectIdentity: f.identity(f.mkdir('other-project')) }));
  assert.equal(f.store.read().status, 'closed');
  assert.equal(f.store.check(f.take()), true);
});

for (const target of ['directory', 'file']) {
  test('enrollment rejects nonprivate ' + target + ' modes', t => {
    const f = fixture(t), lease = f.take(), location = f[target];
    fs.chmodSync(location, target === 'directory' ? 0o750 : 0o640);
    assert.equal(f.store.read().status, 'unreadable');
    assert.equal(f.store.check(lease), false);
    fs.chmodSync(location, target === 'directory' ? 0o700 : 0o600);
    assert.equal(f.store.check(lease), true);
  });
}

for (const corruption of ['canonical', 'schema']) {
  test('loading enrollment requires ' + corruption + ' validity', t => {
    const f = fixture(t), lease = f.take();
    const record = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    const text = corruption === 'canonical' ? JSON.stringify(record, null, 2) + '\n'
      : canonicalAnchorJson({ ...record, schema: 'strict-launcher-enrollment/v0' }) + '\n';
    fs.writeFileSync(f.file, text);
    assert.equal(f.store.read().status, 'unreadable');
    assert.equal(f.store.check(lease), false);
    bad(() => f.store.close(lease, f.selection));
  });
}
