// #99: recapture only after a proven stop, through the real coordinator and
// stores. The writers are real detached processes that each test starts and
// stops. They run in no namespace, so the namespace fields in the quiescence
// observation are stand-ins; the member exits are read from /proc.
import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createAuthorityStore, openAuthorityStore } from '../lib/strict-authority-store.mjs';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore } from '../lib/strict-capture-store.mjs';
import { createRecaptureCoordinator } from '../lib/strict-recapture-coordinator.mjs';
import { createStrictStopReceiptStore } from '../lib/strict-stop-receipt-store.mjs';
import { bindStage, processStartTime, recaptureAfterStop, stageHolders } from './fixtures/strict-recapture-after-stop.mjs';

const test = (name, fn) => storeTest(name, { skip: process.platform !== 'linux' }, fn);
const CONTEXT = { projectId: 'p', sessionId: 's', reviewRoundId: 'round' };
const PLAN = '// SKEL[1] work\ninitial\n// /SKEL[1]\n';
const WRITER = `const fs=require('fs');const fd=fs.openSync(process.argv[1],'a');
fs.writeSync(fd,'// written by the worker\\n');process.stdout.write('ready');setInterval(()=>fs.writeSync(fd,'// more\\n'),5);`;
const refused = code => ({ kind: 'refused', code });

async function startWriter(t, file) {
  const child = spawn(process.execPath, ['-e', WRITER, file], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  const stop = async () => { child.kill('SIGKILL'); await exited; };
  t.after(stop);
  await once(child.stdout, 'data');
  return { id: { pid: child.pid, startTime: processStartTime(child.pid) }, stop };
}

/** A reviewed skeleton plus one running generation: two writers stand in for init and worker. */
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), 'skel-recapture-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage'), stopDirectory = path.join(root, 'stop'), plan = path.join(stage, 'plan.js');
  fs.mkdirSync(stage, { mode: 0o700 });
  fs.writeFileSync(plan, PLAN);
  const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const old = captureStrictManifest(fd, [{ path: 'plan.js', mode: 'fenced' }]);
  fs.closeSync(fd);
  const captureStore = createCaptureStore(path.join(root, 'captures'));
  captureStore.put(old);
  createAuthorityStore(path.join(root, 'authority'), { ...CONTEXT, protocolVersion: 2, phase: 'skeleton', revision: 0,
    reviewVersion: old.shapeVersion, captureVersion: old.captureVersion, approvedVersion: null, approvedCaptureVersion: null });
  const authorityStore = openAuthorityStore(path.join(root, 'authority'));
  const stopStore = createStrictStopReceiptStore(stopDirectory, CONTEXT);
  const stageHandle = bindStage(stage, { ...CONTEXT, generationSequence: 1 });
  t.after(() => stageHandle.close());
  stopStore.registerGeneration(1);
  const init = await startWriter(t, plan), worker = await startWriter(t, plan);
  const identity = { ...CONTEXT, generationSequence: 1, bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    pidNs: 'pid:[1]', sinceTicks: 1, outer: init.id, init: init.id };
  const retirement = { format: 1, ...identity, retirementKind: 'checkpoint-restart' };
  const f = { root, retirement, stage, plan, stopDirectory, stopStore, authorityStore, captureStore, old, init, worker, reads: 0,
    blobs: () => fs.readdirSync(path.join(root, 'captures')).sort(),
    authority: () => fs.readFileSync(path.join(root, 'authority', 'authority.json'), 'utf8'),
    intent: (action, capture, change = {}) => ({ ...CONTEXT, protocolVersion: 2, requestId: action, action,
      reviewVersion: capture.shapeVersion ?? capture.reviewVersion, captureVersion: capture.captureVersion, expectedRevision: 0, ...change }),
    approve: (capture, change) => {
      const intent = f.intent('approve', capture, change);
      return authorityStore.submit(intent, { contentVersion: intent.reviewVersion, captureVersion: intent.captureVersion,
        nextReviewRoundId: null, completionVerified: false });
    },
    stop: async () => { await init.stop(); await worker.stop(); },
    recapture: (change = {}) => recaptureAfterStop({ stopDirectory, stageHandle, authorityStore, captureStore, intent: f.intent('recapture', old),
      retirement,
      readQuiescence: key => {
        f.reads++;
        const members = [{ role: 'init', ...init.id }, { role: 'worker', ...worker.id }];
        if (members.some(m => processStartTime(m.pid) === m.startTime)) throw Error('member alive');
        return { ...key, members, wrapperExit: { reaped: true, code: null, signal: 9 }, provedMembersExited: ['init', 'worker'],
          namespaceScanEmpty: true, provedAtBootNs: 1, quiescenceKind: 'non-finalizing-forced' };
      }, ...change }) };
  return f;
}

/** The refusal published nothing and left the authority as it was. */
function refusesUnchanged(f, code, change) {
  const before = [f.blobs(), f.authority()];
  assert.deepEqual(f.recapture(change), refused(code));
  assert.deepEqual([f.blobs(), f.authority()], before);
}

test('a stopped stage is recaptured through the coordinator and needs its own approval', async t => {
  const f = await fixture(t);
  await f.stop();
  const result = f.recapture();
  assert.equal(result.kind, 'recaptured');
  assert.equal(result.changed, true);
  assert.equal(result.revision, 1);
  assert.equal(f.captureStore.get(result.captureVersion).files[0].text, fs.readFileSync(f.plan, 'utf8'));
  // Recapture approved nothing, and the earlier snapshot can no longer be approved.
  const { state } = JSON.parse(f.authority());
  assert.deepEqual([state.phase, state.approvedVersion, state.approvedCaptureVersion], ['skeleton', null, null]);
  assert.equal(f.approve(f.old).kind, 'rejected');
  assert.equal(f.approve(f.old, { requestId: 'old-pair', expectedRevision: 1 }).code, 'stale-review');
  assert.equal(f.approve(result, { requestId: 'new-pair', expectedRevision: 1 }).kind, 'committed');
});

test('a running or partly stopped generation refuses, then recaptures once both writers are gone', async t => {
  const f = await fixture(t);
  refusesUnchanged(f, 'teardown-unproven');
  await f.init.stop();
  refusesUnchanged(f, 'teardown-unproven');
  await f.worker.stop();
  assert.equal(f.recapture().kind, 'recaptured');
});

test('a missing, incomplete or asynchronous stop proof refuses', async t => {
  const f = await fixture(t);
  await f.stop();
  for (const readQuiescence of [undefined, () => null, () => true, async () => ({}), key => ({ ...key, namespaceScanEmpty: true })]) {
    refusesUnchanged(f, 'teardown-unproven', { readQuiescence });
  }
  refusesUnchanged(f, 'teardown-unproven', { stopDirectory: path.join(f.root, 'absent') });
});

test('a writer the stop proof missed refuses, before and after the retirement is stored', async t => {
  const f = await fixture(t);
  const extra = await startWriter(t, f.plan);
  await f.stop();
  assert.deepEqual(stageHolders(fs.realpathSync(f.stage)), [extra.id.pid]);
  refusesUnchanged(f, 'writer-alive');
  refusesUnchanged(f, 'writer-alive');
  assert.equal(f.reads, 1); // The second refusal came from the stage check, not a new proof.
  await extra.stop();
  assert.equal(f.recapture().kind, 'recaptured');
});

test('a stop proof goes stale when a newer generation registers', async t => {
  const f = await fixture(t);
  await f.stop();
  assert.equal(f.recapture().kind, 'recaptured');
  f.stopStore.registerGeneration(2);
  const intent = f.intent('recapture', f.old, { requestId: 'later' });
  refusesUnchanged(f, 'generation', { intent });
  // Retiring generation 2 doesn't bring generation 1's proof back.
  const retirement = { ...f.retirement, generationSequence: 2 };
  refusesUnchanged(f, 'stage', { intent, retirement }); // Generation 1's stage can't stand in for generation 2's.
  const stageHandle = bindStage(f.stage, retirement);
  t.after(() => stageHandle.close());
  assert.notEqual(f.recapture({ intent, retirement, stageHandle }).kind, 'refused');
  refusesUnchanged(f, 'generation', { intent });
});

test('no generation can register between the capture and the authority answer', async t => {
  const f = await fixture(t);
  await f.stop();
  let attempts = 0;
  const locked = () => { attempts++; assert.throws(() => f.stopStore.registerGeneration(2)); };
  const captureStore = { get: id => f.captureStore.get(id), put: capture => { locked(); return f.captureStore.put(capture); } };
  const authorityStore = { submit: (intent, facts) => { locked(); return f.authorityStore.submit(intent, facts); } };
  assert.equal(f.recapture({ captureStore, authorityStore }).kind, 'recaptured');
  assert.equal(attempts, 2);
  assert.equal(f.stopStore.registerGeneration(2).active, true); // Released afterwards.
});

test('a request naming a superseded capture, another round or an approved skeleton refuses', async t => {
  const f = await fixture(t);
  await f.stop();
  refusesUnchanged(f, 'context', { intent: f.intent('recapture', f.old, { reviewRoundId: 'other' }) });
  const first = f.recapture();
  const second = change => f.recapture({ intent: f.intent('recapture', f.old, { requestId: 'second', ...change }) });
  assert.equal(second().code, 'revision-conflict');
  assert.equal(second({ requestId: 'third', expectedRevision: 1 }).code, 'stale-review');
  assert.deepEqual(f.recapture(), first); // The exact request still gets its original answer.
  assert.equal(f.approve(first, { expectedRevision: 1 }).kind, 'committed');
  const late = f.recapture({ intent: f.intent('recapture', first, { requestId: 'late', expectedRevision: 2 }) });
  assert.deepEqual([late.kind, late.code], ['rejected', 'invalid-transition']);
});

test('an approval of the old capture cannot finalize the new one', async t => {
  const f = await fixture(t);
  assert.equal(f.approve(f.old).kind, 'committed');
  await f.stop();
  // The approval still stands, so the stage is captured but the authority refuses the recapture.
  const known = f.blobs();
  const answer = f.recapture({ intent: f.intent('recapture', f.old, { expectedRevision: 1 }) });
  assert.deepEqual([answer.kind, answer.code], ['rejected', 'invalid-transition']);
  const [blob] = f.blobs().filter(name => !known.includes(name));
  const fresh = f.captureStore.get(blob.match(/[a-f0-9]{64}/)[0]);
  const submit = (action, pair, change, nextReviewRoundId = null) => f.authorityStore.submit(f.intent(action, pair, change),
    { contentVersion: fresh.shapeVersion, captureVersion: fresh.captureVersion, nextReviewRoundId, completionVerified: action === 'finalize' });
  assert.equal(submit('finalize', fresh, { requestId: 'standing', expectedRevision: 1 }).code, 'stale-review');
  assert.equal(submit('reshape', f.old, { expectedRevision: 1 }, 'next').kind, 'committed');
  const next = expectedRevision => ({ reviewRoundId: 'next', requestId: `next-${expectedRevision}`, expectedRevision });
  assert.equal(submit('finalize', fresh, { ...next(2), requestId: 'unapproved' }).code, 'stale-review');
  assert.equal(submit('approve', fresh, next(2)).kind, 'committed');
  assert.equal(submit('finalize', fresh, next(3)).kind, 'committed');
});

test('the capture follows the bound stage, not whatever is at its path', async t => {
  const f = await fixture(t);
  await f.stop();
  const text = fs.readFileSync(f.plan, 'utf8');
  fs.renameSync(f.stage, f.stage + '-moved');
  fs.mkdirSync(f.stage, { mode: 0o700 });
  fs.writeFileSync(f.plan, PLAN.replace('initial', 'substituted'));
  const result = f.recapture();
  assert.equal(f.captureStore.get(result.captureVersion).files[0].text, text);
  refusesUnchanged(f, 'stage', { stageHandle: undefined });
  const closed = bindStage(f.stage, f.retirement);
  closed.close();
  refusesUnchanged(f, 'stage', { stageHandle: closed }); // Its descriptor number may already be reused.
});

test('a symlinked stage cannot be bound', async t => {
  const f = await fixture(t);
  await f.stop();
  fs.symlinkSync(f.stage, f.stage + '-link');
  assert.throws(() => bindStage(f.stage + '-link', f.retirement), { code: 'ENOTDIR' });
});

test('a live writer is found after the stage is renamed', async t => {
  const f = await fixture(t);
  const extra = await startWriter(t, f.plan);
  await f.stop();
  fs.renameSync(f.stage, f.stage + '-moved');
  fs.mkdirSync(f.stage, { mode: 0o700 });
  refusesUnchanged(f, 'writer-alive');
  await extra.stop();
  assert.equal(f.recapture().kind, 'recaptured');
});

test('a live writer is found by file, even through a path outside the stage', async t => {
  const f = await fixture(t);
  const link = path.join(f.root, 'outside.js');
  fs.linkSync(f.plan, link);
  const extra = await startWriter(t, link);
  await f.stop();
  refusesUnchanged(f, 'writer-alive');
  await extra.stop();
  fs.unlinkSync(link);
  assert.equal(f.recapture().kind, 'recaptured');
});

test('an inherited stage descriptor is bound like a path, and only if it is a directory', async t => {
  const f = await fixture(t);
  await f.stop();
  const file = fs.openSync(f.plan, 'r');
  t.after(() => fs.closeSync(file));
  assert.throws(() => bindStage(file, f.retirement), /not a directory/);
  const stageHandle = bindStage(fs.openSync(f.stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY), f.retirement);
  t.after(() => stageHandle.close());
  assert.equal(f.recapture({ stageHandle }).kind, 'recaptured');
});

test('a lost acknowledgment is answered by retry after the stage is gone', async t => {
  const f = await fixture(t);
  await f.stop();
  const lossy = { submit: (...args) => { f.authorityStore.submit(...args); throw Error('lost reply'); } };
  assert.deepEqual(f.recapture({ authorityStore: lossy }), { kind: 'rejected', code: 'unavailable' });
  fs.rmSync(f.stage, { recursive: true });
  const before = [f.blobs(), f.authority()];
  const captureStore = { get: id => f.captureStore.get(id), put: () => assert.fail('retry published a capture') };
  const result = createRecaptureCoordinator({ authorityStore: f.authorityStore, captureStore }).retry(f.intent('recapture', f.old));
  assert.deepEqual([result.kind, result.changed, result.revision], ['recaptured', true, 1]);
  assert.match(f.captureStore.get(result.captureVersion).files[0].text, /written by the worker/);
  assert.deepEqual([f.blobs(), f.authority()], before);
  refusesUnchanged(f, 'capture'); // The stage itself can no longer be read.
});

test('a stage that cannot be captured refuses', async t => {
  const f = await fixture(t);
  await f.stop();
  fs.symlinkSync('plan.js', path.join(f.stage, 'link.js'));
  refusesUnchanged(f, 'capture');
});
