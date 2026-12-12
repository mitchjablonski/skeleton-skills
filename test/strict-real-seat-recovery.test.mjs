// #78 sts-y2ix: the real-seat approval prompt can reach the console's retry and
// end after an unknown outcome. The code is never re-entered and recapture is
// refused, because this run reviews one fixed capture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { CONSOLE_COPY, createControlConsole } from '../lib/strict-control-console.mjs';
import { RECOVERY_COPY, RECOVERY_LIMIT, readOperatorApproval } from './live/strict-operator-terminal-input.mjs';
import { APPROVAL_OUTCOME_UNKNOWN, APPROVAL_REFUSED, approvalRefusal, configureContainedRun } from './live/strict-real-seat-contained.mjs';
import { isAgentSocket, STATE_DIRECTORY } from './live/strict-real-seat-paths.mjs';
import { inspectStateDirectory } from './live/strict-state-inspect.mjs';
import { preflightRealSeat } from './live/strict-real-seat-preflight.mjs';
import { configurePhaseLog, createPhaseSink } from './live/strict-phase-log.mjs';

const CODE = 'M3P8-4TWZ';
const SHAPE = 'a'.repeat(64), CAPTURE = 'b'.repeat(64);
const AT = '2026-12-12T01:02:03.456Z';
const UNAVAILABLE = Object.freeze({ kind: 'rejected', code: 'unavailable' });

test('passive inventory CLI accepts only a single fixed root or the default', { skip: process.platform !== 'linux' }, () => {
  const cli = fileURLToPath(new URL('./live/strict-desktop-inventory.mjs', import.meta.url));
  const flag = '--state-root';
  const check = (...args) => {
    const child = spawnSync(process.execPath, [cli, '--real-seat-preflight', ...args],
      { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 2, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.equal(report.strictState, 'unverified');
    assert.equal(report.ok, false);
    return report;
  };
  assert.equal(check().stateRoot, '/tmp');
  for (const root of ['/tmp', '/var/tmp']) assert.equal(check(flag, root).stateRoot, root);
  for (const args of [[flag], [flag, '/tmp/'], [flag, '/tmp', flag, '/var/tmp'], ['--other', '/tmp']]) {
    assert.deepEqual(check(...args), { ok: false, strictState: 'unverified', code: 'state-root-unsupported' });
  }
});

test('explicit state root stays fixed across launcher, restart, agent pane and inspection', { skip: process.platform !== 'linux' }, () => {
  const entry = name => fileURLToPath(new URL('./live/strict-real-seat-' + name + '.py', import.meta.url));
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', `
import json, os, runpy, sys, tempfile
from pathlib import Path
from unittest.mock import patch
launcher = runpy.run_path(sys.argv[1])
op = launcher['operation']
restart = runpy.run_path(sys.argv[2])
valid = restart['valid_state_path']
contained = ['--real-seat-contained', '/receipt', 'a'*64]
interactive = ['--real-seat-interactive', '/receipt', 'a'*64, '/client', 'b'*64]
alt = ['--state-root', '/var/tmp']
assert op(['--real-seat-launcher'])[3] is None
assert op(['--real-seat-launcher'] + alt) is None
for args in (contained, interactive):
    assert op(args)[3] == '/tmp'
    assert op(args + alt)[2:] == (args[1:], '/var/tmp')
    assert op(args + alt + alt) is None
    for bad in ('/tmp/', '/var//tmp', '/tmp/../tmp', '/mnt/c', '', 'tmp'):
        assert op(args + ['--state-root', bad]) is None
with patch.object(tempfile, 'mkdtemp', side_effect=OSError) as make:
    try: launcher['create_workspace'](op(contained + alt)[3])
    except OSError: pass
    else: raise AssertionError()
    make.assert_called_once_with(prefix='skel-wslg-state-', dir='/var/tmp')
with patch.object(os.path, 'realpath', return_value='/redirected'), patch.object(tempfile, 'mkdtemp') as make:
    with patch.object(sys.stdin, 'isatty', return_value=True), patch.object(sys.stdout, 'isatty', return_value=True):
        for call, arg in [(launcher['run'], contained + alt), (launcher['create_workspace'], '/var/tmp')]:
            try: call(arg)
            except OSError as exc: assert str(exc) == 'invalid state root'
            else: raise AssertionError()
    make.assert_not_called()
target = '/var/tmp/skel-wslg-state-t_123456'
with patch.object(Path, 'resolve', return_value=Path('/redirected')) as resolve, patch.object(Path, 'lstat') as stat:
    assert restart['main']([target, '/node', '/runtime'] + ['a'*64]*3) == 1
    resolve.assert_called_once()
    stat.assert_not_called()
paths = []
for root in ('/tmp', '/var/tmp'):
    state = launcher['create_workspace'](op(interactive + ['--state-root', root])[3])
    try:
        assert os.path.dirname(state) == root and valid(state)
        paths.append(state)
    finally: os.rmdir(state)
assert not any(valid(p) for p in json.loads(sys.argv[3]))
print(json.dumps(paths))
`, entry('launcher'), entry('restart'), JSON.stringify(invalidPaths())], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  function invalidPaths() {
    return ['/var//tmp', '/tmp/../tmp', '/dev/shm', '/mnt/c', 'tmp'].map(root => root + '/skel-wslg-state-abcdefgh')
      .concat('/var/tmp/skel-wslg-state-abcdefgh/', '/var/tmp/skel-wslg-state-ABCDEFGH');
  }
  for (const path of JSON.parse(child.stdout)) {
    assert.ok(STATE_DIRECTORY.test(path));
    assert.ok(isAgentSocket(path + '/agent.sock'));
    assert.equal(inspectStateDirectory(path).refused, 'state-directory-missing');
  }
  for (const path of invalidPaths()) {
    assert.ok(!STATE_DIRECTORY.test(path));
    assert.ok(!isAgentSocket(path + '/agent.sock'));
    assert.throws(() => configureContainedRun(path, '/receipt', SHAPE));
  }
});

test('an explicit /var/tmp workspace prepares inspectable history only on admitted storage', { skip: process.platform !== 'linux' }, (t) => {
  const stateRoot = '/var/tmp';
  const dir = stateRoot + '/skel-wslg-state-t_' + randomBytes(3).toString('hex');
  fs.mkdirSync(dir, { mode: 0o700 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = configureContainedRun(dir, '/receipt', SHAPE);
  const probe = preflightRealSeat({ stateRoot, bind: () => ({ code: 'offline' }) });
  if (probe.stateStorage !== 'state-filesystem-allowed') {
    const code = probe.stateStorage === 'state-filesystem-unknown' ? 'filesystem-unknown' : 'filesystem-not-allowed';
    assert.throws(() => run.prepare({}), { code });
    return;
  }
  const prepared = run.prepare({});
  assert.ok(prepared.review.read().codes.approve);
  assert.equal(inspectStateDirectory(dir).store, 'present');
});

/**
 * A real console over a scripted authority. `replies` answers successive
 * verifyAndCommit calls; endSession revokes. `committed` mirrors the launcher's
 * own check: true only after a committed reply for this pair.
 */
function seat({ replies = [UNAVAILABLE], recover = true, end = 'revoke', loseOnEnd = false, abortOnEnd = false } = {}) {
  const controller = new AbortController();
  const calls = { decide: [], recapture: 0, end: 0, endIds: [], handled: [] };
  let launcherCommitted = false;
  const authority = {
    state: () => ({ phase: 'skeleton', revision: 0, reviewVersion: SHAPE, captureVersion: CAPTURE, admissions: 'live' }),
    verifyAndCommit(request) {
      calls.decide.push({ ...request });
      const next = replies.shift() ?? UNAVAILABLE;
      if (next === 'commit' || next === 'wrong-pair') {
        launcherCommitted = next === 'commit';
        return { kind: 'committed', requestId: request.requestId, action: 'approve', revision: 1,
          reviewVersion: SHAPE, captureVersion: launcherCommitted ? CAPTURE : 'c'.repeat(64), at: AT };
      }
      if (next === 'stale') return { kind: 'rejected', requestId: request.requestId, code: 'stale-review' };
      return next;
    },
    recapture() { calls.recapture += 1; return UNAVAILABLE; },
    endSession(request) {
      calls.end += 1;
      calls.endIds.push(request.requestId);
      if (abortOnEnd) controller.abort();
      return end === 'revoke' ? { kind: 'admissions-revoked', requestId: request.requestId, at: AT } : UNAVAILABLE;
    },
  };
  let n = 0;
  const base = createControlConsole({ authority, newRequestId: () => `req-${++n}` });
  const console = { banner: base.banner, kept: base.kept, ended: base.ended, cancelConfirmation: base.cancelConfirmation,
    handle(text) { calls.handled.push(text); return base.handle(text); } };
  const input = new EventEmitter(), output = new EventEmitter();
  Object.assign(input, { isTTY: true, isRaw: false, paused: true,
    isPaused() { return this.paused; }, pause() { this.paused = true; },
    resume() { this.paused = false; }, setRawMode(value) { this.isRaw = value; } });
  let text = '';
  Object.assign(output, { isTTY: true, write(value) { text += value; } });
  let unknown = 'not-called';
  const promise = readOperatorApproval({ input, output, interactive: () => !loseOnEnd || calls.end === 0, console,
    signal: controller.signal,
    committed: () => launcherCommitted, timeout: 5000, recover,
    onOutcomeUnknown: (value) => { unknown = value; } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  async function type(line) {
    input.emit('data', Buffer.from(`${line}\r`));
    for (let i = 0; i < 5; i++) await settle();
  }
  return { promise, type, calls, base, text: () => text, unknown: () => unknown };
}

test('retry resends the same kept request and a commit then succeeds', async () => {
  const s = seat({ replies: [UNAVAILABLE, 'commit'] });
  await s.type(`approve ${CODE}`);
  assert.ok(s.text().includes(RECOVERY_COPY.enter));
  await s.type('retry');
  await s.type('yes');
  assert.equal(await s.promise, true);
  assert.equal(s.calls.decide.length, 2);
  assert.deepEqual(s.calls.decide[1], s.calls.decide[0], 'the same request id and code are resent');
  assert.deepEqual(s.calls.handled, [`approve ${CODE}`, 'retry', 'yes'], 'the code was typed once');
  assert.match(s.text(), /Recorded: approve · shape aaaaaaaaaaaa… · capture bbbbbbbbbbbb… · revision 1/);
  assert.equal(s.unknown(), 'not-called');
});

test('a second unavailable answer warns about storage and keeps the same approval for recovery', async () => {
  const s = seat({ replies: [UNAVAILABLE, UNAVAILABLE, 'commit'] });
  await s.type(`approve ${CODE}`);
  assert.ok(s.text().includes(CONSOLE_COPY.unknownOutcome));
  assert.ok(!s.text().includes(CONSOLE_COPY.stillUnavailable));
  await s.type('retry');
  assert.equal(s.calls.decide.length, 1, 'a retry needs confirmation');
  await s.type('yes');
  assert.ok(s.text().includes(CONSOLE_COPY.stillUnavailable));
  assert.ok(!s.text().includes('Recorded:'));
  assert.deepEqual(s.calls.decide[1], s.calls.decide[0]);
  await s.type('retry');
  await s.type('yes');
  assert.equal(await s.promise, true);
  assert.equal(s.calls.decide.length, 3);
  assert.deepEqual(s.calls.decide[2], s.calls.decide[0]);
  assert.deepEqual(s.calls.handled, [`approve ${CODE}`, 'retry', 'yes', 'retry', 'yes']);
  assert.ok(!s.text().includes(CODE));
  assert.equal(s.text().split('Recorded:').length - 1, 1);
});

test('an over-limit confirmation cannot send a pending retry or claim an outcome', async () => {
  const s = seat();
  await s.type(`approve ${CODE}`);
  await s.type('retry');
  await s.type('yes');
  for (let i = 2; i < RECOVERY_LIMIT - 1; i++) await s.type('status');
  await s.type('retry');
  assert.equal(s.calls.handled.at(-1), 'retry');
  await s.type('yes');
  assert.equal(await s.promise, false);
  assert.equal(s.calls.handled.length, 1 + RECOVERY_LIMIT);
  assert.equal(s.calls.decide.length, 2);
  assert.ok(s.text().includes(RECOVERY_COPY.limit));
  assert.ok(!s.text().includes(CODE) && !s.text().includes('Recorded:'));
  assert.equal(s.unknown(), true);
  assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_OUTCOME_UNKNOWN);
});

test('end closes new decisions and finishes; the outcome stays unknown', async () => {
  const s = seat();
  await s.type(`approve ${CODE}`);
  await s.type('end');
  await s.type('yes');
  assert.equal(await s.promise, false);
  assert.equal(s.calls.end, 1);
  assert.equal(s.base.ended(), true);
  assert.equal(s.unknown(), true);
  assert.match(s.text(), /New decisions are now closed for this session/);
  assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_OUTCOME_UNKNOWN);
});

test('an unavailable end blocks approval retries and resends only the same close request', async () => {
  const s = seat({ end: 'unavailable' });
  await s.type(`approve ${CODE}`);
  for (const word of [' End ', 'YES', 'retry', 'end', 'yes']) await s.type(word);
  assert.equal(s.calls.decide.length, 1);
  assert.deepEqual(s.calls.endIds, ['req-2', 'req-2']);
  assert.equal(s.base.ended(), false);
  assert.equal(s.base.kept(), null);
  for (let i = 5; i <= RECOVERY_LIMIT; i++) await s.type('status');
  assert.equal(await s.promise, false);
  assert.equal(s.unknown(), true);
});

test('a cancelled end cannot turn a settled retry refusal into an unknown outcome', async () => {
  const s = seat({ replies: [UNAVAILABLE, 'stale'] });
  await s.type(`approve ${CODE}`);
  for (const word of ['end', 'status', 'yes', 'retry', 'yes']) await s.type(word);
  assert.equal(await s.promise, false);
  assert.equal(s.calls.end, 0);
  assert.equal(s.unknown(), false);
});

for (const interruption of ['loseOnEnd', 'abortOnEnd']) {
  test(`an interrupted end preserves the unknown approval outcome (${interruption})`, async () => {
    const s = seat({ [interruption]: true });
    await s.type(`approve ${CODE}`);
    await s.type('end');
    await s.type('yes');
    assert.equal(await s.promise, false);
    assert.equal(s.calls.end, 1);
    assert.equal(s.base.kept(), null);
    assert.equal(s.unknown(), true);
    assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_OUTCOME_UNKNOWN);
  });
}

test('recapture is refused before the console, and a code is never accepted again', async () => {
  const s = seat({ replies: [UNAVAILABLE, 'commit'] });
  await s.type(`approve ${CODE}`);
  await s.type('recapture');
  assert.ok(s.text().includes(RECOVERY_COPY.recapture));
  assert.equal(s.calls.recapture, 0);
  await s.type(`approve ${CODE}`);
  await s.type(CODE);
  await s.type('help');
  assert.ok(s.text().includes(RECOVERY_COPY.help));
  assert.equal(s.text().split(RECOVERY_COPY.refused).length, 3, 'both code lines refused');
  assert.deepEqual(s.calls.handled, [`approve ${CODE}`], 'nothing but the first line reached the console');
  assert.equal(s.text().split(CODE).length, 1, 'the code is never echoed');
  assert.equal(s.calls.decide.length, 1);
  await s.type('retry');
  await s.type('yes');
  assert.equal(await s.promise, true);
});

test('a locally handled line cancels the outstanding question without sending a decision', async () => {
  for (const [command, line] of [['end', 'recapture'], ['retry', CODE], ['end', 'help']]) {
    const s = seat({ replies: [UNAVAILABLE, 'commit'] });
    await s.type(`approve ${CODE}`);
    for (const word of [command, line, 'yes']) await s.type(word);
    assert.equal(s.calls.end, 0);
    assert.equal(s.calls.decide.length, 1);
    assert.equal(s.base.kept().requestId, 'req-1');
    await s.type('retry');
    await s.type('yes');
    assert.equal(await s.promise, true);
    assert.deepEqual(s.calls.decide[1], s.calls.decide[0]);
  }
});

test('a retry recorded for a different capture never confirms the selected capture', async () => {
  const s = seat({ replies: [UNAVAILABLE, 'wrong-pair'] });
  await s.type(`approve ${CODE}`);
  await s.type('retry');
  await s.type('yes');
  assert.equal(await s.promise, false);
  assert.equal(s.unknown(), true);
  assert.doesNotMatch(s.text(), /Recorded:/);
  assert.ok(s.text().includes(RECOVERY_COPY.unconfirmed), 'the unknown-outcome copy is shown instead');
  assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_OUTCOME_UNKNOWN);
});

test('a resend settled as not recorded finishes as a refusal, not an unknown outcome', async () => {
  const s = seat({ replies: [UNAVAILABLE, 'stale'] });
  await s.type(`approve ${CODE}`);
  await s.type('retry');
  await s.type('yes');
  // It finishes at once, not by the prompt's timeout.
  assert.equal(await Promise.race([s.promise, new Promise((resolve) => setTimeout(() => resolve('pending'), 300))]), false);
  assert.equal(s.unknown(), false);
  assert.equal(s.base.kept(), null);
  assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_REFUSED);
});

test('no recovery unless the console kept the request, and none unless enabled', async () => {
  const off = seat({ recover: false });
  await off.type(`approve ${CODE}`);
  assert.equal(await off.promise, false);
  assert.ok(!off.text().includes(RECOVERY_COPY.enter));
  assert.equal(off.unknown(), 'not-called');
  const settled = seat({ replies: ['stale'] });
  await settled.type(`approve ${CODE}`);
  assert.equal(await settled.promise, false);
  assert.ok(!settled.text().includes(RECOVERY_COPY.enter));
});

test('recovery is capped; the outcome stays unknown', async () => {
  const s = seat();
  await s.type(`approve ${CODE}`);
  for (let i = 0; i < RECOVERY_LIMIT; i++) await s.type('status');
  await s.type('status');
  assert.equal(await s.promise, false);
  assert.ok(s.text().includes(RECOVERY_COPY.limit));
  assert.equal(s.unknown(), true);
  assert.equal(s.calls.handled.length, 1 + RECOVERY_LIMIT);
});

test('each recovery prompt is a prompt pair in the phase log', async (t) => {
  const lines = [];
  configurePhaseLog(createPhaseSink({ write: (l) => lines.push(l), clock: () => 1n, wall: () => AT }));
  t.after(() => configurePhaseLog(null));
  const s = seat({ replies: [UNAVAILABLE, 'commit'] });
  await s.type(`approve ${CODE}`);
  await s.type('retry');
  await s.type('yes');
  assert.equal(await s.promise, true);
  const marks = lines.map((l) => { const v = JSON.parse(l); return `${v.phase}:${v.mark}${v.reason ? `:${v.reason}` : ''}`; });
  assert.deepEqual(marks, ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed',
    'prompt:start', 'prompt:end', 'prompt:start', 'prompt:end', 'confirm:start', 'confirm:end']);
});

test('the contained run turns recovery on and wires end to the store', () => {
  const source = fs.readFileSync(new URL('./live/strict-real-seat-contained.mjs', import.meta.url), 'utf8');
  assert.match(source, /const noteUnknown = \(unknown\) => \{ stillUnknown = unknown === true; \};/);
  assert.match(source, /readOperatorApproval\(\{[^}]*recover: true, onOutcomeUnknown: noteUnknown,[^}]*\}\)/s);
  assert.match(source, /approvalRefusal\(reachedAuthority, console, authorityCommitted \|\| stillUnknown\)/);
  assert.match(source, /endSession\(request\) \{\s*if \(control\.signal\.aborted \|\| !control\.windowCurrent\(\)\) return REFUSED;\s*return authority\.endSession\(request\);/);
  assert.match(source, /recapture: \(\) => REFUSED,/);
});

const pending = (promise, ms = 300) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('pending'), ms))]);

test('a revoked end finishes the prompt at once, not by its timeout', async () => {
  const s = seat();
  await s.type(`approve ${CODE}`);
  await s.type('end');
  await s.type('yes');
  assert.equal(await pending(s.promise), false);
  assert.equal(s.unknown(), true);
});

test('a stray yes after end and status gives nothing up', async () => {
  const s = seat({ replies: [UNAVAILABLE, 'stale'] });
  await s.type(`approve ${CODE}`);
  await s.type('end');
  await s.type('status'); // clears the console's end question
  await s.type('yes');
  assert.equal(s.calls.end, 0, 'nothing was ended');
  assert.notEqual(s.base.kept(), null, 'the request is still kept');
  // The resend settles as not recorded: a refusal, at once, not an unknown outcome.
  await s.type('retry');
  await s.type('yes');
  assert.equal(await pending(s.promise), false);
  assert.equal(s.unknown(), false);
  assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_REFUSED);
});

test('end under a held lock: the prompt stays open, retry is blocked, end resends the same request, and the cap leaves the outcome unknown', async () => {
  const s = seat({ end: 'unavailable' });
  await s.type(`approve ${CODE}`);
  await s.type('end');
  await s.type('yes');
  assert.equal(await pending(s.promise, 50), 'pending', 'the prompt stays open');
  assert.match(s.text(), /Whether new decisions were closed is unknown/);
  assert.equal(s.base.ended(), false);
  await s.type('retry');
  assert.match(s.text(), /Closing new decisions is in progress/);
  assert.equal(s.calls.decide.length, 1, 'retry sent nothing');
  await s.type('end');
  await s.type('yes');
  assert.equal(s.calls.end, 2);
  assert.equal(s.calls.endIds[1], s.calls.endIds[0], 'the same end request is resent');
  for (let i = 0; i < RECOVERY_LIMIT; i++) await s.type('status');
  assert.equal(await pending(s.promise), false);
  assert.ok(s.text().includes(RECOVERY_COPY.limit));
  assert.equal(s.unknown(), true);
  assert.equal(approvalRefusal(true, s.base, s.unknown()), APPROVAL_OUTCOME_UNKNOWN);
  assert.equal(s.calls.decide.length, 1);
});
