// F7 disposable stores. Keep the writer and observer on the real adapters.
// No fixture state, lock or temporary alias is repaired during observation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { captureStrictManifest } from '../../lib/strict-capture.mjs';
import { createCaptureStore, openCaptureStore } from '../../lib/strict-capture-store.mjs';
import { createAuthorityStore, openAuthorityStore, inspectAuthorityStore } from '../../lib/strict-authority-store.mjs';
import { planAuthorityTransaction } from '../../lib/strict-authority.mjs';
import { createStrictOutputStore, openStrictOutputStore } from '../../lib/strict-output-store.mjs';
import { createStrictOutputManifest, verifyStrictOutputTree } from '../../lib/strict-output-manifest.mjs';
import { STRICT_ENUMERATION_POLICY_IDENTITY as policy } from '../../lib/strict-enumeration.mjs';
import { openPublicationPointerFile } from '../../lib/strict-authority-file.mjs';
import { createStrictPublicationJournal } from '../../lib/strict-publication-journal.mjs';
import { createStrictPublicationStore, openStrictPublicationStore } from '../../lib/strict-publication-store.mjs';

export const matrix = {
  capture: ['write', 'file', 'link', 'unlink', 'installed-file', 'directory', 'parent'],
  authority: ['write', 'file', 'rename', 'directory', 'unlock-directory', 'parent'],
  version: ['write', 'file', 'stage', 'rename', 'directory', 'parent'],
  current: ['write', 'file', 'rename', 'installed-file', 'directory', 'parent'],
  journal: ['write', 'file', 'rename', 'directory', 'parent', 'unlock-directory', 'unlock-parent'],
};

const initial = { projectId: 'p', sessionId: 's', reviewRoundId: 'round1', phase: 'skeleton',
  reviewVersion: 'v1', approvedVersion: null, revision: 0 };
const request = { protocolVersion: 1, requestId: 'req1', action: 'approve', projectId: 'p',
  sessionId: 's', reviewRoundId: 'round1', reviewVersion: 'v1', expectedRevision: 0 };
const facts = { contentVersion: 'v1', nextReviewRoundId: null, completionVerified: false };
const pointer = sequence => ({ projectId: 'p', publicationId: 'pub-' + sequence,
  sequence, outputVersion: String(sequence).repeat(64) });
const journalKey = Buffer.alloc(32, 42);
const journalOptions = { projectId: 'p', projectKey: journalKey, verifyVersion: () => true, verifyIntent: () => true };
const journalIntent = {
  requestId: 'req-1', sessionId: 's', reviewRoundId: 'round1',
  approvedVersion: '1'.repeat(64), approvedCaptureVersion: '2'.repeat(64),
  finalCaptureVersion: '3'.repeat(64), coveragePolicyVersion: '4'.repeat(64),
  completionEvidenceVersion: '5'.repeat(64), previous: null, next: pointer(1),
};
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function withDirectory(dir, fn) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return fn(fd); } finally { fs.closeSync(fd); }
}

export function setup(root, kind) {
  fs.mkdirSync(root, { mode: 0o700 });
  const dir = path.join(root, 'store');
  if (kind === 'authority') {
    createAuthorityStore(dir, initial);
    const old = json(path.join(dir, 'authority.json'));
    const next = planAuthorityTransaction(old, request, facts);
    assert.equal(next.result.kind, 'committed');
    return { old, next };
  }
  if (kind === 'current') {
    fs.mkdirSync(dir, { mode: 0o700 });
    const store = openPublicationPointerFile(dir, 'p');
    store.replace(pointer(1));
    store.sync(pointer(1));
    return {};
  }
  if (kind === 'journal') {
    createStrictPublicationStore(dir, journalOptions);
    const oldBytes = fs.readFileSync(path.join(dir, 'publication-journal'));
    const next = createStrictPublicationJournal('p', journalKey).begin(oldBytes, journalIntent);
    assert.equal(next.kind, 'created');
    return { oldHex: oldBytes.toString('hex'), nextHex: next.bytes.toString('hex'), intent: journalIntent };
  }
  const source = path.join(root, 'source');
  fs.mkdirSync(source, { mode: 0o700 });
  fs.writeFileSync(path.join(source, 'sample.txt'), 'controlled output\n', { mode: 0o600 });
  const capture = withDirectory(source, fd => captureStrictManifest(fd, [{ path: 'sample.txt', mode: 'whole' }]));
  if (kind === 'capture') createCaptureStore(dir);
  else createStrictOutputStore(dir);
  return { capture, output: createStrictOutputManifest(capture, policy) };
}

export function write(dir, kind, seed, io) {
  switch (kind) {
    case 'capture': return openCaptureStore(dir, io).put(seed.capture);
    case 'version': return openStrictOutputStore(dir, io).put(seed.capture, policy);
    case 'authority':
      assert.deepEqual(openAuthorityStore(dir, io).submit(request, facts), seed.next.result);
      return;
    case 'current': {
      const store = openPublicationPointerFile(dir, 'p', io);
      store.replace(pointer(2));
      store.sync(pointer(2));
      return;
    }
    case 'journal':
      assert.deepEqual(openStrictPublicationStore(dir, journalOptions, io).begin(seed.intent),
        { kind: 'pending', next: seed.intent.next });
      return;
    default: throw Error('unknown store');
  }
}

// A cooperative trace checks the same states with the writer paused. A killed
// writer must leave the same visible names, with an abandoned authority lock.
export function reopen(dir, kind, seed, point, killed = false) {
  // Successful adapter retries can sync data. Only run them after writer exit.
  const finished = killed || point === 'done';
  const before = ['write', 'file', 'stage'].includes(point);
  const temps = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
  assert.equal(temps.length, Number(before || point === 'link'), kind + '/' + point);
  const temp = temps.length ? path.join(dir, temps[0]) : null;
  if (kind === 'current') {
    if (temp) assert.deepEqual(json(temp), pointer(2));
    assert.deepEqual(openPublicationPointerFile(dir, 'p').read(), pointer(before ? 1 : 2));
  } else if (kind === 'journal') {
    const locked = !['unlock-directory', 'unlock-parent', 'done'].includes(point);
    if (temp) assert.equal(fs.readFileSync(temp).toString('hex'), seed.nextHex);
    assert.equal(fs.readFileSync(path.join(dir, 'publication-journal')).toString('hex'), before ? seed.oldHex : seed.nextHex);
    assert.equal(fs.existsSync(path.join(dir, '.publication-lock')), locked);
    const store = openStrictPublicationStore(dir, journalOptions);
    if (locked) {
      assert.deepEqual(store.begin(seed.intent), { kind: 'unavailable' });
      assert.deepEqual(store.resolve(), { kind: 'unavailable' });
      assert.deepEqual(store.recover(), { kind: 'unavailable' });
    } else if (finished) {
      assert.deepEqual(store.begin(seed.intent), { kind: 'pending', next: seed.intent.next });
      assert.deepEqual(store.recover(), { kind: 'selection', current: seed.intent.next });
      assert.deepEqual(store.begin(seed.intent), { kind: 'completed', next: seed.intent.next });
    }
  } else if (kind === 'authority') {
    const locked = !['unlock-directory', 'parent', 'done'].includes(point);
    if (temp) assert.deepEqual(json(temp), seed.next.record);
    assert.deepEqual(json(path.join(dir, 'authority.json')), before ? seed.old : seed.next.record);
    const store = openAuthorityStore(dir);
    assert.equal(inspectAuthorityStore(dir).lock, locked ? (killed ? 'abandoned' : 'held') : 'absent');
    if (locked) {
      assert.throws(() => store.readInstanceIdentity(), /authority lock held/);
      assert.deepEqual(store.submit(request, facts), { kind: 'rejected', code: 'unavailable' });
    } else if (finished) {
      assert.deepEqual(store.submit(request, null), seed.next.result);
    }
  } else if (kind === 'version') {
    const id = seed.output.outputVersion, target = path.join(dir, id);
    const store = openStrictOutputStore(dir);
    assert.equal(fs.existsSync(target), !before);
    const tree = temp ?? target;
    if (point === 'write') assert.equal(fs.readFileSync(path.join(tree, 'sample.txt'), 'utf8'), 'controlled output\n');
    else assert.deepEqual(withDirectory(tree, fd => verifyStrictOutputTree(fd, id)), seed.output);
    if (before || point === 'rename') {
      assert.throws(() => store.get(id), { code: 'EEXIST' });
      assert.throws(() => store.put(seed.capture, policy), { code: 'EEXIST' });
    } else if (finished) assert.deepEqual(store.get(id), seed.output);
  } else {
    const id = seed.capture.captureVersion, file = path.join(dir, id + '.json');
    const store = openCaptureStore(dir);
    if (temp) assert.deepEqual(json(temp), seed.capture);
    if (before) assert.throws(() => store.get(id), { code: 'ENOENT' });
    else if (point === 'link') {
      assert.equal(fs.statSync(file).nlink, 2);
      assert.equal(fs.statSync(file).ino, fs.statSync(temp).ino);
      assert.throws(() => store.get(id), /unsafe capture blob/);
    } else {
      assert.equal(fs.statSync(file).nlink, 1);
      assert.deepEqual(json(file), seed.capture);
      if (finished) assert.deepEqual(store.get(id), seed.capture);
    }
  }
}
