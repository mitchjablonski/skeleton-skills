// #78 / C14 (sts-h8ot): what the real-seat operator sees when the human
// authority store is locked, staged or refuses. Offline only; strict stays
// unverified. See docs/strict-operator-session-checklist.md, "Recovery".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore } from '../lib/strict-capture-store.mjs';
import { createHumanAuthorityStore } from '../lib/strict-human-authority-store.mjs';
import { inspectAuthorityStore } from '../lib/strict-authority-store.mjs';
import { HUMAN_AUTHORITY_POLICY } from '../lib/strict-human-authority.mjs';
import { deriveHumanCode } from '../lib/strict-human-command.mjs';
import { createControlConsole, CONSOLE_COPY } from '../lib/strict-control-console.mjs';
import { APPROVAL_OUTCOME_UNKNOWN, APPROVAL_REFUSED, approvalRefusal } from './live/strict-real-seat-contained.mjs';

function store(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-recovery-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, 'work'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'file'), '// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n');
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); t.after(() => fs.closeSync(fd));
  const capture = () => captureStrictManifest(fd, [{ path: 'file', mode: 'fenced' }]), observed = capture();
  const captures = createCaptureStore(path.join(base, 'captures')); captures.put(observed);
  const dir = path.join(base, 'authority'), file = path.join(dir, 'human-authority.json');
  const state = { protocolVersion: 2, projectId: 'p', sessionId: 's', reviewRoundId: 'round', phase: 'skeleton', revision: 0,
    reviewVersion: observed.shapeVersion, captureVersion: observed.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const authority = createHumanAuthorityStore(dir, { state, policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2,
    sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } }, { captureStore: captures, observeUnderLock: capture,
    clock: () => '2026-12-12T12:00:00.000Z', keyBytes: () => Buffer.alloc(32, 7), epochId: () => 'epoch', roundId: () => 'next' });
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const code = deriveHumanCode(record.authority.state, 'approve', Buffer.from(record.epochs.at(-1).keyHex, 'hex'));
  return { dir, file, authority, code };
}

// The real seat's wrapper, reduced to what decides the refusal code.
function seat(authority) {
  let reached = false;
  const console = createControlConsole({ newRequestId: () => 'seat-1', authority: {
    verifyAndCommit(request) { reached = true; return authority.verifyAndCommit(request); },
    recapture: () => ({ kind: 'rejected', code: 'unavailable' }), endSession: () => ({ kind: 'rejected', code: 'unavailable' }),
  } });
  return { console, refusal: () => approvalRefusal(reached, console) };
}

test('a held authority lock gives the distinct outcome-unknown code and leaves the lock, holder and record untouched',
  { skip: process.platform !== 'linux' }, async (t) => {
    const { dir, file, authority, code } = store(t);
    const lock = path.join(dir, '.authority-lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const holder = JSON.stringify({ pid: process.pid, bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      startTime: fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19] }) + '\n';
    fs.writeFileSync(path.join(lock, 'holder.json'), holder, { mode: 0o600 });
    const before = fs.readFileSync(file);
    assert.equal(inspectAuthorityStore(dir).lock, 'held');

    const s = seat(authority);
    assert.deepEqual(await s.console.handle(`approve ${code}`), [CONSOLE_COPY.unknownOutcome]);
    assert.equal(s.refusal(), APPROVAL_OUTCOME_UNKNOWN);
    assert.equal(APPROVAL_OUTCOME_UNKNOWN, 'protected-operator-approval-outcome-unknown');
    assert.deepEqual(fs.readFileSync(file), before, 'nothing recorded');
    assert.equal(fs.readFileSync(path.join(lock, 'holder.json'), 'utf8'), holder, 'the store never removes a held lock');
    assert.equal(inspectAuthorityStore(dir).lock, 'held');
  });

test('a staged temp record alone blocks nothing: the approval commits and the stranger temp is left alone',
  { skip: process.platform !== 'linux' }, async (t) => {
    const { dir, file, authority, code } = store(t);
    const staged = path.join(dir, '.authority-00000000-0000-4000-8000-000000000000.tmp');
    fs.writeFileSync(staged, '{"staged":true}\n', { mode: 0o600 });
    assert.deepEqual(inspectAuthorityStore(dir).orphanTemps, [path.basename(staged)]);
    const s = seat(authority);
    assert.match((await s.console.handle(`approve ${code}`))[0], /^Recorded: approve /);
    assert.equal(s.console.kept(), null);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).authority.state.phase, 'fill');
    assert.equal(fs.readFileSync(staged, 'utf8'), '{"staged":true}\n', 'the store never reads or removes another writer\'s temp');
    assert.equal(inspectAuthorityStore(dir).lock, 'absent');
  });

test('a mismatched code, or a refusal before the authority is reached, stays a plain refusal', async () => {
  const mismatch = seat({ verifyAndCommit: ({ requestId }) => ({ kind: 'mismatch', requestId, revision: 0,
    reviewVersion: 'a'.repeat(64), captureVersion: 'b'.repeat(64), attemptsLeft: 1 }) });
  await mismatch.console.handle('approve 0000-0000');
  assert.equal(mismatch.refusal(), APPROVAL_REFUSED);

  // The wrapper refuses (window lost, aborted) without calling the authority: nothing was sent.
  const notReached = createControlConsole({ newRequestId: () => 'seat-1', authority: {
    verifyAndCommit: () => ({ kind: 'rejected', code: 'unavailable' }) } });
  await notReached.handle('approve 0000-0000');
  assert.notEqual(notReached.kept(), null);
  assert.equal(approvalRefusal(false, notReached), APPROVAL_REFUSED);
  assert.equal(approvalRefusal(true, { kept: () => { throw Error('x'); } }), APPROVAL_REFUSED);
  assert.equal(approvalRefusal(true, null), APPROVAL_REFUSED);
});

test('the contained run reports approvalRefusal, and reaching the authority is marked before the call', () => {
  const source = fs.readFileSync(new URL('./live/strict-real-seat-contained.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(!accepted\) throw new Fail\(approvalRefusal\(reachedAuthority, console\)\);/);
  assert.match(source, /return REFUSED;\n\s*reachedAuthority = true;\n\s*const result = authority\.verifyAndCommit\(request\);/);
  assert.equal(source.match(/reachedAuthority = true/g).length, 1);
});
