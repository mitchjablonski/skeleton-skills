// #78 / C14 (sts-h8ot): what the real-seat operator sees when the human
// authority store is locked, staged or refuses. Offline only; strict stays
// unverified. See docs/strict-operator-session-checklist.md, "Recovery".
import { storeTest as test, storeRoot } from './ext4-store-root.mjs';
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore } from '../lib/strict-capture-store.mjs';
import { createHumanAuthorityStore } from '../lib/strict-human-authority-store.mjs';
import { inspectAuthorityStore } from '../lib/strict-authority-store.mjs';
import { HUMAN_AUTHORITY_POLICY } from '../lib/strict-human-authority.mjs';
import { deriveHumanCode } from '../lib/strict-human-command.mjs';
import { createControlConsole, CONSOLE_COPY } from '../lib/strict-control-console.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APPROVAL_OUTCOME_UNKNOWN, APPROVAL_REFUSED, approvalRefusal } from './live/strict-real-seat-contained.mjs';

function store(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), 'operator-recovery-'));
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
  let reached = false, authorityCommitted = false;
  const console = createControlConsole({ newRequestId: () => 'seat-1', authority: {
    verifyAndCommit(request) { reached = true; const result = authority.verifyAndCommit(request); authorityCommitted = result?.kind === 'committed'; return result; },
    recapture: () => ({ kind: 'rejected', code: 'unavailable' }), endSession: () => ({ kind: 'rejected', code: 'unavailable' }),
  } });
  return { console, refusal: () => approvalRefusal(reached, console, authorityCommitted) };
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
    // The H3 console's retry can't get past the held lock, and its copy says so (sts-qe9v).
    await s.console.handle('retry');
    assert.deepEqual(await s.console.handle('yes'), [CONSOLE_COPY.stillUnavailable]);
    assert.equal(s.console.kept().requestId, 'seat-1');
    // A separate console closing admissions must keep its end request even
    // after a second miss. It must never tell the operator to re-enter a code.
    let ids = 0;
    const closing = createControlConsole({ authority, newRequestId: () => 'closing-' + (++ids) });
    for (let attempt = 0; attempt < 2; attempt++) {
      await closing.handle('end');
      assert.deepEqual(await closing.handle('yes'), [CONSOLE_COPY.endUnknown]);
      assert.equal(closing.ended(), false);
    }
    assert.equal(ids, 1);
    assert.deepEqual(fs.readFileSync(file), before, 'still nothing recorded');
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

test('the launcher removes its run directories only after proven cleanup', { skip: process.platform !== 'linux' }, (t) => {
  const base = fs.mkdtempSync(path.join(storeRoot(), 'run-dirs-'));
  t.after(() => { fs.chmodSync(base, 0o700); fs.rmSync(base, { recursive: true, force: true }); });
  const entry = fileURLToPath(new URL('./live/strict-real-seat-launcher.py', import.meta.url));
  // Each case gets a workspace holding a held lock and a staged record, and a scratch directory.
  const cases = [['proven', true, '', true], ['proven, no workspace', true, '', null], ['cleanup unproven', false, '', true],
    ['child reported unproven', true, 'real-seat-cleanup-unproven\n', true], ['removal fails', true, '', true, true]];
  const dirs = cases.map(([name, , , workspace, readOnly], i) => {
    const root = path.join(base, String(i)); fs.mkdirSync(root);
    const scratch = path.join(root, 'scratch'); fs.mkdirSync(scratch); fs.writeFileSync(path.join(scratch, 'profile'), 'x');
    let ws = null;
    if (workspace) {
      ws = path.join(root, 'state'); const authority = path.join(ws, 'history', 'authority');
      fs.mkdirSync(path.join(authority, '.authority-lock'), { recursive: true });
      fs.writeFileSync(path.join(authority, '.authority-lock', 'holder.json'), '{}');
      fs.writeFileSync(path.join(authority, '.authority-00000000-0000-4000-8000-000000000000.tmp'), '{}');
    }
    if (readOnly) fs.chmodSync(root, 0o500); // rmtree of the children fails with EACCES
    return { name, ws, scratch };
  });
  const script = `
import json, runpy, sys
module = runpy.run_path(sys.argv[1])
cases = json.loads(sys.argv[2])
print(json.dumps([module["remove_run_dirs"](c[0], c[1].encode("ascii"), c[2], c[3]) for c in cases]))
`;
  const input = cases.map(([, cleanup, packet], i) => [cleanup, packet, dirs[i].ws, dirs[i].scratch]);
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, entry, JSON.stringify(input)], { encoding: 'utf8', timeout: 5000 });
  for (const [i, [, , , , readOnly]] of cases.entries()) if (readOnly) fs.chmodSync(path.join(base, String(i)), 0o700);
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const UNPROVEN = 'real-seat-cleanup-unproven';
  assert.deepEqual(JSON.parse(child.stdout), [null, null, UNPROVEN, UNPROVEN, UNPROVEN]);
  const exists = (p) => p !== null && fs.existsSync(p);
  assert.deepEqual(dirs.map((d) => [exists(d.ws), exists(d.scratch)]),
    [[false, false], [false, false], [true, true], [true, true], [true, true]], 'kept when unproven; removed, lock and staged record included, when proven');
});

plainTest('a mismatched code, or a refusal before the authority is reached, stays a plain refusal', async () => {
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

plainTest('an authority commit followed by a failed launcher check is outcome-unknown, not refused', async () => {
  const s = seat({ verifyAndCommit: ({ requestId }) => ({ kind: 'committed', requestId, action: 'approve', revision: 2,
    reviewVersion: 'a'.repeat(64), captureVersion: 'b'.repeat(64), at: '2026-12-12T12:00:00.000Z' }) });
  const lines = await s.console.handle('approve 0000-0000');
  assert.match(lines[0], /^Recorded: approve /);
  assert.equal(s.console.kept(), null, 'the console settled the request');
  // The launcher's own check wants revision 1, so the prompt returns false; the run must not say "refused".
  assert.equal(s.refusal(), APPROVAL_OUTCOME_UNKNOWN);
  assert.equal(approvalRefusal(true, s.console, false), APPROVAL_REFUSED, 'without the commit flag it would read as a refusal');
  assert.equal(approvalRefusal(false, s.console, true), APPROVAL_REFUSED, 'a commit flag without reaching the authority is impossible and stays refused');
});

plainTest('the contained run reports approvalRefusal, and reaching the authority is marked before the call', () => {
  const source = fs.readFileSync(new URL('./live/strict-real-seat-contained.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(!accepted\) throw new Fail\(approvalRefusal\(reachedAuthority, console, authorityCommitted \|\| stillUnknown\)\);/);
  assert.match(source, /return REFUSED;\n\s*reachedAuthority = true;\n\s*const result = authority\.verifyAndCommit\(request\);\n(?:\s*\/\/[^\n]*\n)?\s*authorityCommitted = result\?\.kind === "committed";/);
  assert.equal(source.match(/authorityCommitted = result/g).length, 1);
  assert.equal(source.match(/reachedAuthority = true/g).length, 1);
});
