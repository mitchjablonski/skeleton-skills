// #79 X8 (sts-56mm): opt-in, host-only phase markers on the real-seat path.
import { test } from 'node:test';
// Tests that open a real sink need an ext4 directory (phase logs are ext4-only, sts-66pc).
import { storeTest, storeRoot } from './ext4-store-root.mjs';
import { isExt4Observation } from '../lib/strict-storage-filesystem.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  abortReason, configurePhaseLog, createPhaseSink, markedPrompt, openPhaseLogFromEnvironment, PHASE_LOG_ENV,
  phaseAbort, phaseAbortOpen, phaseEnd, phaseLogActive, phaseLogHost, phaseLogPath, phaseMark, phaseStart,
} from './live/strict-phase-log.mjs';
import { confirmAtTerminal } from './live/strict-real-seat-rehearsal.mjs';
import { readOperatorApproval } from './live/strict-operator-terminal-input.mjs';
import { runNamespace } from './live/strict-real-seat-contained.mjs';
import { countAborts, reportTrial } from './live/strict-phase-report.mjs';

function trialFixture(interactive = false) {
  let now = 2n ** 55n;
  const lines = [];
  const sink = createPhaseSink({ write: line => lines.push(line), clock: () => now });
  function pair(phase, ns) {
    sink.mark(phase, 'start');
    now += ns;
    sink.mark(phase, 'end');
  }
  const prompt = () => pair('prompt', 1000000000n);
  for (let i = 0; i < 7; i++) prompt();
  pair('launch', 4000000n);
  prompt();
  prompt();
  pair('ack', 1000001n);
  pair('confirm', 250000n);
  if (interactive) prompt();
  pair('stop', 6000000n);
  sink.mark('restart', 'start');
  now += 2000000n;
  prompt();
  now += 3000000n;
  sink.mark('restart', 'end');
  prompt();
  if (interactive) prompt();
  pair('cleanup', 9000000n);
  const result = { strictState: 'unverified', ok: true,
    scope: interactive ? 'interactive-cli-local-fixture' : 'synthetic-contained-restart',
    code: interactive ? 'real-seat-interactive-restart-passed' : 'real-seat-contained-restart-passed' };
  return { lines, result };
}

test('report uses monotonic deltas and excludes only the prompt inside restart', () => {
  for (const interactive of [false, true]) {
    const { lines, result } = trialFixture(interactive);
    assert.deepEqual(reportTrial(lines.join(''), result), {
      strictState: 'unverified', status: 'diagnostic', scope: result.scope,
      hostMs: { launch: 4, ack: 1.000001, confirm: 0.25, stop: 6, restart: 5, cleanup: 9 },
      promptMs: interactive ? 13000 : 11000, restartPromptMs: 1000,
    });
  }
});

test('refusals, timeouts, leftovers and inconsistent logs never produce healthy timings', () => {
  const { lines, result } = trialFixture();
  const log = lines.join('');
  for (const [code, status] of [
    ['real-seat-timeout', 'timeout'], ['real-seat-interrupted', 'interrupted'],
    ['wslg-owned-window-lost', 'window-lost'], ['protected-control-terminal-lost', 'terminal-lost'],
    ['protected-operator-approval-refused', 'refused'], ['unknown-private-value', 'unsuccessful'],
    ['protected-operator-approval-outcome-unknown', 'outcome-unknown'],
  ]) {
    assert.deepEqual(reportTrial(log, { ...result, ok: false, code }),
      { strictState: 'unverified', status, aborts: {}, unpaired: {} });
    assert.deepEqual(reportTrial('', { ...result, ok: false, code }), { strictState: 'unverified', status });
  }
  for (const extra of [{ leftover: ['private'] }, { code: 'other' }, { scope: 'unknown' }]) {
    assert.deepEqual(reportTrial(log, { ...result, ...extra }),
      { strictState: 'unverified', status: 'invalid-result' });
  }
  const missingWait = lines.slice();
  missingWait.splice(lines.findIndex(line => line.includes('"restart"')) + 1, 2);
  for (const bad of [log + log, log.slice(0, -1), missingWait.join(''), lines.slice(1).join(''),
    log.replace(/"t":\d+/, '"t":999999999999999999'), log.replace('"wall"', '"private"')]) {
    assert.deepEqual(reportTrial(bad, result), { strictState: 'unverified', status: 'invalid-markers' });
  }
});

test('CLI reports a timeout before any log exists and never prints input paths', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./live/strict-phase-report.mjs', import.meta.url));
  const { result } = trialFixture();
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify({ ...result, ok: false, code: 'real-seat-timeout' }));
  const child = spawnSync(process.execPath, [cli, path.join(dir, 'absent'), file], { encoding: 'utf8' });
  assert.equal(child.status, 2);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), { strictState: 'unverified', status: 'timeout' });
});

const RECORDED_LINE = 'Recorded: approve · shape 0123456789ab… · capture fedcba987654… · revision 1 · 2026-12-12T01:02:03.456Z.';
const LINE = /^\{"phase":"(launch|ack|confirm|stop|restart|cleanup|prompt)","mark":"(start|end|abort)",(?:"reason":"(timeout|refused|cancelled|lost|failed)",)?"t":\d+,"wall":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}$/;

/** A sink recording [phase, mark] pairs, installed for one test. */
function recording(t) {
  const lines = [];
  let ns = 1000n;
  configurePhaseLog(createPhaseSink({ write: (line) => lines.push(line), clock: () => (ns += 5n), wall: () => '2026-12-12T00:00:00.000Z' }));
  t.after(() => configurePhaseLog(null));
  return { lines, marks: () => lines.map((l) => { const v = JSON.parse(l); return `${v.phase}:${v.mark}${v.reason ? `:${v.reason}` : ''}`; }) };
}

function approval(options = {}) {
  const input = new EventEmitter(), output = new EventEmitter();
  Object.assign(input, { isTTY: true, isRaw: false, paused: true,
    isPaused() { return this.paused; }, pause() { this.paused = true; },
    resume() { this.paused = false; }, setRawMode(value) { this.isRaw = value; } });
  let text = '';
  Object.assign(output, { isTTY: true, write(value) { text += value; } });
  const promise = readOperatorApproval({ input, output, interactive: () => true,
    console: { banner: 'CONTROL', async handle() { return [RECORDED_LINE]; } },
    committed: () => true, timeout: 1000, ...options });
  return { promise, input, output, feed: (value) => input.emit('data', Buffer.from(value)), text: () => text };
}

test('a sink writes one fixed-field JSON line per marker and ignores anything else', () => {
  const lines = [];
  const sink = createPhaseSink({ write: (l) => lines.push(l), clock: () => 123456789012345678n, wall: () => '2026-12-12T01:02:03.004Z' });
  sink.mark('ack', 'start');
  sink.mark('approve M3P8-4TWZ', 'start');
  sink.mark('ack', 'middle');
  sink.mark('prompt', 'end');
  assert.deepEqual(lines, [
    '{"phase":"ack","mark":"start","t":123456789012345678,"wall":"2026-12-12T01:02:03.004Z"}\n',
    '{"phase":"prompt","mark":"end","t":123456789012345678,"wall":"2026-12-12T01:02:03.004Z"}\n',
  ]);
});

test('off by default: no marker is written and the approval output is unchanged', async (t) => {
  configurePhaseLog(null);
  assert.equal(phaseLogActive(), false);
  const writes = t.mock.method(fs, 'writeSync');
  const on = approval();
  on.feed('approve M3P8-4TWZ\r');
  assert.equal(await on.promise, true);
  phaseMark('cleanup', 'start');
  await markedPrompt(async () => true);
  assert.equal(writes.mock.callCount(), 0);
  const marked = recording(t);
  const again = approval();
  again.feed('approve M3P8-4TWZ\r');
  assert.equal(await again.promise, true);
  assert.equal(again.text(), on.text(), 'markers never reach the terminal');
  assert.ok(marked.lines.length > 0);
});

test('the approval prompt marks prompt open and close, then the acknowledgment', async (t) => {
  const marked = recording(t);
  const f = approval();
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, true);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:end', 'confirm:start', 'confirm:end']);
  for (const line of marked.lines) assert.match(line.trimEnd(), LINE);
  assert.ok(!marked.lines.join('').includes('M3P8'), 'no code in the log');
});

test('a refused approval closes the prompt and starts no acknowledgment', async (t) => {
  const marked = recording(t);
  const f = approval();
  f.feed('status\r');
  assert.equal(await f.promise, false);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:abort:refused']);
});

test('markedPrompt closes the prompt even when the confirmation throws', async (t) => {
  const marked = recording(t);
  await assert.rejects(markedPrompt(async () => { throw new Error('refused'); }));
  assert.equal(await markedPrompt(async () => true), true);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:abort:failed', 'prompt:start', 'prompt:end']);
});

test('restart starts at the first-worker stop and ends when the new worker runs', { timeout: 3000 }, async (t) => {
  const marked = recording(t);
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stdio = [child.stdin, child.stdout, null];
  const output = [];
  let acked;
  const marksAtAck = [];
  child.stdin.on('data', () => { marksAtAck.push(marked.marks().join(' ')); acked?.(); });
  const run = runNamespace({
    scratch: '/fixture', review: { binding: {} }, output: { write(text) { output.push(text); } }, client: null,
    control: { signal: new AbortController().signal, windowCurrent: () => true,
      confirmRestart: async () => {}, confirmRetained: async () => {} },
  }, () => child);
  for (const step of ['1', 'R', '2']) {
    const ack = new Promise((resolve) => { acked = resolve; });
    child.stdout.write(step);
    await ack;
  }
  child.stdout.end();
  child.emit('exit', 0);
  child.emit('close', 0);
  await run;
  assert.deepEqual(marked.marks(), ['stop:start', 'stop:end', 'restart:start', 'restart:end']);
  // stop opens before the answer to "1" that releases the driver's graceful stop.
  assert.deepEqual(marksAtAck, ['stop:start', 'stop:start stop:end restart:start', 'stop:start stop:end restart:start restart:end']);
  const text = output.join('');
  assert.ok(text.indexOf('The first worker stopped') < text.indexOf('A new contained worker'));
});

function replaceProperty(t, target, key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete target[key];
  });
}

test('unsupported platforms refuse configured logs before inspecting or opening paths; off still works', t => {
  replaceProperty(t, process, 'platform', 'win32');
  const inspect = t.mock.method(fs, 'realpathSync', () => { throw new Error('unexpected path inspection'); });
  const open = t.mock.method(fs, 'openSync', () => { throw new Error('unexpected file open'); });
  assert.equal(openPhaseLogFromEnvironment({}), null);
  const environment = { [PHASE_LOG_ENV]: path.join(os.tmpdir(), 'phase-unsupported'), OTHER: 'kept' };
  assert.throws(() => openPhaseLogFromEnvironment(environment), /phase log platform unsupported/);
  assert.deepEqual(environment, { OTHER: 'kept' });
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(open.mock.callCount(), 0);
});

test('a missing owner API fails closed before inspecting or opening a configured path', t => {
  replaceProperty(t, process, 'platform', 'linux');
  replaceProperty(t, process, 'getuid', undefined);
  const inspect = t.mock.method(fs, 'realpathSync', () => { throw new Error('unexpected path inspection'); });
  const open = t.mock.method(fs, 'openSync', () => { throw new Error('unexpected file open'); });
  assert.equal(openPhaseLogFromEnvironment({}), null);
  const environment = { [PHASE_LOG_ENV]: path.join(os.tmpdir(), 'phase-no-owner') };
  assert.throws(() => openPhaseLogFromEnvironment(environment), /phase log platform unsupported/);
  assert.deepEqual(environment, {});
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(open.mock.callCount(), 0);
});

storeTest('Linux sink closes the opened descriptor when fstat or a trust check throws', { skip: process.platform !== 'linux' }, t => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-fstat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const originalOpen = fs.openSync, originalStat = fs.fstatSync;
  let opened;
  t.mock.method(fs, 'openSync', (...args) => { opened = originalOpen(...args); return opened; });
  const failedStat = t.mock.method(fs, 'fstatSync', () => { throw new Error('injected fstat failure'); });
  const close = t.mock.method(fs, 'closeSync');
  assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: path.join(dir, 'fstat.jsonl') }), /injected fstat failure/);
  assert.equal(close.mock.calls[0].arguments[0], opened);
  assert.throws(() => originalStat(opened), { code: 'EBADF' });
  failedStat.mock.mockImplementation(() => ({ isFile() { throw new Error('injected trust check failure'); } }));
  assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: path.join(dir, 'check.jsonl') }), /injected trust check failure/);
  assert.equal(close.mock.calls[1].arguments[0], opened);
  assert.throws(() => originalStat(opened), { code: 'EBADF' });
});
storeTest('the environment sink opens an owner-only file, unsets the variable and appends', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-'));
  t.after(() => { configurePhaseLog(null); fs.rmSync(dir, { recursive: true, force: true }); });
  const environment = {};
  assert.equal(openPhaseLogFromEnvironment(environment), null);
  const file = path.join(dir, 'phases.jsonl');
  const set = { [PHASE_LOG_ENV]: file, OTHER: 'kept' };
  const sink = openPhaseLogFromEnvironment(set);
  assert.deepEqual(set, { OTHER: 'kept' }, 'children never inherit the variable');
  configurePhaseLog(sink);
  phaseMark('launch', 'start');
  phaseMark('launch', 'end');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, LINE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const bad of ['relative.jsonl', `${dir}/../x.jsonl`, '/dev/shm/skel-wslg-abcdefgh/p.jsonl', '/tmp/skel-wslg-state-abcdefgh/p.jsonl']) {
    assert.equal(phaseLogPath(bad), null, bad);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: bad }));
  }
  if (process.platform === 'linux') {
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(file, link);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: link }));
    const shared = path.join(dir, 'shared.jsonl');
    fs.writeFileSync(shared, '', { mode: 0o660 });
    fs.chmodSync(shared, 0o660);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: shared }));
  }
});

test('the launcher wires launch, cleanup and prompt markers, and observes the listener only when on', () => {
  const source = fs.readFileSync(new URL('./live/strict-real-seat-launcher.mjs', import.meta.url), 'utf8');
  assert.match(source, /method === "GET" && url === "\/api\/view" && status === 200\) \{\s*viewServed = true;\s*phaseEnd\("launch"\);/);
  assert.match(source, /\.\.\.\(phaseLogActive\(\) \? \{ observe \} : \{\}\)/);
  assert.match(source, /requireCode\(seat\.code, "real-seat-preflight-passed"\);\s*phaseStart\("launch"\);/);
  assert.match(source, /phaseAbortOpen\(!failed \? "failed" : signal\.aborted \? "cancelled" : abortReason\(failure\?\.label\)\);\s*phaseMark\("cleanup", "start"\);\s*try \{\s*await listener\.close\(\);/);
  assert.match(source, /confirm: \(prompt, signal = cancelled\.signal\) =>\s*markedPrompt\(\(note\) => confirmAtTerminal\(input, output, prompt, 120_000, signal, note\)\)/);
  assert.match(source, /confirmAgent: \(prompt, signal, timeoutMs = 120_000, expected = "yes"\) =>\s*markedPrompt\(\(note\) => confirmAtTerminal\(input, output, prompt, timeoutMs, signal, note, expected\)\)/);
  assert.match(source, /code = "real-seat-evidence-unavailable";\s*\}\s*\/\/[^\n]*\n\s*phaseAbortOpen\(abortReason\(code\)\);/);
  assert.match(source, /configurePhaseLog\(openPhaseLogFromEnvironment\(\)\)/);
});

storeTest('the Python wrapper marks cleanup end only when on, and refuses an unusable path', { skip: process.platform !== 'linux' }, (t) => {
  const entry = fileURLToPath(new URL('./live/strict-real-seat-launcher.py', import.meta.url));
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-py-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'phases.jsonl');
  const script = `
import json, os, runpy, sys
module = runpy.run_path(sys.argv[1])
out = []
env = {}
out.append(module["open_phase_log"](env))
module["phase_mark"]("cleanup", "end")
out.append(os.path.exists(sys.argv[2]) or module["PHASE_LOG"] != {"path": None, "fd": None})
env = {"SKEL_STRICT_PHASE_LOG": sys.argv[2], "OTHER": "kept"}
out.append(module["open_phase_log"](env))
out.append(sorted(env))
module["phase_mark"]("cleanup", "end", clock=lambda: 42)
module["phase_mark"]("code M3P8", "end")
out.append(open(sys.argv[2]).read())
for bad in ["relative", "/dev/shm/skel-wslg-abcdefgh/p", sys.argv[2] + "/../x"]:
    out.append(module["open_phase_log"]({"SKEL_STRICT_PHASE_LOG": bad}))
print(json.dumps(out))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, entry, file], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const [offOk, createdWhenOff, onOk, keys, contents, ...bad] = JSON.parse(child.stdout);
  assert.equal(offOk, true);
  assert.equal(createdWhenOff, false, 'no file and no marker while off');
  assert.equal(onOk, true);
  assert.deepEqual(keys, ['OTHER']);
  assert.match(contents, /^\{"phase":"cleanup","mark":"end","t":42,"wall":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}\n$/);
  assert.deepEqual(bad, [false, false, false]);
  const source = fs.readFileSync(entry, 'utf8');
  assert.match(source, /phase_mark\("cleanup", "end"\)\n    print\(json\.dumps\(\{/);
  assert.match(source, /if PHASE_LOG\["path"\] is not None:\n(?:\s*#.*\n)?\s*environment\[PHASE_LOG_ENV\] = PHASE_LOG\["path"\]/);
  assert.match(source, /code = run\(sys\.argv\[1:\]\) if open_phase_log\(os\.environ\) else "real-seat-phase-log-invalid"/);
});

// Review of #445: refusals run in a child with a timeout, so a blocking open fails the test instead of hanging it.
const PY_ENTRY = fileURLToPath(new URL('./live/strict-real-seat-launcher.py', import.meta.url));
const NODE_SINK = new URL('./live/strict-phase-log.mjs', import.meta.url).href;

/** Unusable phase-log paths, each one existing on disk so only the check under test can refuse it. */
function refusalCases(t) {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-refuse-'));
  // A real run-directory name, so the refusal can't rest on the directory being absent.
  const runDir = fs.mkdtempSync('/tmp/skel-wslg-state-');
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(runDir, { recursive: true, force: true }); });
  const altRun = fs.mkdtempSync('/var/tmp/skel-wslg-state-');
  t.after(() => fs.rmSync(altRun, { recursive: true, force: true }));
  const altLink = path.join(dir, 'alt-link');
  fs.symlinkSync(altRun, altLink);
  const owned = path.join(dir, 'owned.jsonl');
  fs.writeFileSync(owned, '', { mode: 0o600 });
  const fifo = path.join(dir, 'fifo.jsonl');
  const made = spawnSync('/usr/bin/mkfifo', ['-m', '600', fifo]);
  assert.equal(made.status, 0, 'mkfifo');
  const link = path.join(dir, 'link.jsonl');
  fs.symlinkSync(owned, link);
  const shared = path.join(dir, 'shared.jsonl');
  fs.writeFileSync(shared, '');
  fs.chmodSync(shared, 0o660);
  const viaParent = path.join(dir, 'run-link');
  fs.symlinkSync(runDir, viaParent);
  return {
    owned,
    refused: {
      fifo,
      symlink: link,
      shared,
      runDirectory: path.join(runDir, 'phases.jsonl'),
      symlinkedParent: path.join(viaParent, 'phases.jsonl'),
      alternateDirectory: path.join(altRun, 'phases.jsonl'),
      alternateSymlink: path.join(altLink, 'phases.jsonl'),
    },
  };
}

storeTest('the Node sink refuses a FIFO without blocking, a symlink, a shared file and run directories', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const { owned, refused } = refusalCases(t);
  const script = `
const { openPhaseLogFromEnvironment } = await import(process.argv[1]);
const out = {};
for (const [name, file] of JSON.parse(process.argv[2])) {
  try { out[name] = openPhaseLogFromEnvironment({ SKEL_STRICT_PHASE_LOG: file }) ? 'opened' : 'off'; }
  catch { out[name] = 'refused'; }
}
console.log(JSON.stringify(out));
`;
  const cases = [['owned', owned], ...Object.entries(refused)];
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, NODE_SINK, JSON.stringify(cases)],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const expected = Object.fromEntries(cases.map(([name]) => [name, name === 'owned' ? 'opened' : 'refused']));
  assert.deepEqual(JSON.parse(child.stdout), expected);
  assert.equal(fs.readdirSync(path.dirname(refused.runDirectory)).length, 0, 'nothing created in the run directory');
});

storeTest('the Python wrapper refuses a FIFO without blocking, a symlink, a shared file and run directories', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const { owned, refused } = refusalCases(t);
  const script = `
import json, runpy, sys
module = runpy.run_path(sys.argv[1])
out = {}
for name, file in json.loads(sys.argv[2]):
    module["PHASE_LOG"].update(path=None, fd=None)
    out[name] = "opened" if module["open_phase_log"]({"SKEL_STRICT_PHASE_LOG": file}) else "refused"
    if module["PHASE_LOG"]["fd"] is not None and name != "owned":
        out[name] = "fd-left-open"
print(json.dumps(out))
`;
  const cases = [['owned', owned], ...Object.entries(refused)];
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, JSON.stringify(cases)],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const expected = Object.fromEntries(cases.map(([name]) => [name, name === 'owned' ? 'opened' : 'refused']));
  assert.deepEqual(JSON.parse(child.stdout), expected);
  assert.equal(fs.readdirSync(path.dirname(refused.runDirectory)).length, 0, 'nothing created in the run directory');
});

storeTest('the Python wrapper reports real-seat-phase-log-invalid for a FIFO instead of hanging', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const { refused } = refusalCases(t);
  const script = `
import json, runpy, sys
module = runpy.run_path(sys.argv[1])
env = {"SKEL_STRICT_PHASE_LOG": sys.argv[2]}
print(json.dumps("ran" if module["open_phase_log"](env) else "real-seat-phase-log-invalid"))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, refused.fifo], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(JSON.parse(child.stdout), 'real-seat-phase-log-invalid');
});

storeTest('Node and Python markers interleave on one monotonic clock', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-clock-'));
  t.after(() => { configurePhaseLog(null); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'phases.jsonl');
  configurePhaseLog(openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: file }));
  const python = () => {
    const child = spawnSync('/usr/bin/python3', ['-I', '-c', `
import runpy, sys
module = runpy.run_path(sys.argv[1])
assert module["open_phase_log"]({"SKEL_STRICT_PHASE_LOG": sys.argv[2]})
module["phase_mark"]("cleanup", "end")
`, PY_ENTRY, file], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
  };
  phaseMark('launch', 'start');
  python();
  phaseMark('cleanup', 'start');
  python();
  phaseMark('launch', 'end');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l.replace(/"t":(\d+)/, '"t":"$1"')));
  assert.deepEqual(lines.map((l) => `${l.phase}:${l.mark}`),
    ['launch:start', 'cleanup:end', 'cleanup:start', 'cleanup:end', 'launch:end']);
  const ts = lines.map((l) => BigInt(l.t));
  for (let i = 1; i < ts.length; i += 1) assert.ok(ts[i] > ts[i - 1], `marker ${i} follows marker ${i - 1} on the shared clock`);
});


// sts-56mm follow-up: visible confirmation, the stop sub-phase and explicit aborts.
test('confirm runs from the commit to the echoed Recorded line, and is separate from ack', async (t) => {
  const marked = recording(t);
  const order = [];
  const f = approval({ console: { banner: 'CONTROL', async handle() { order.push(marked.marks().join(' ')); return [RECORDED_LINE]; } } });
  const write = f.output.write.bind(f.output);
  f.output.write = (value) => { if (value.startsWith('Recorded:')) order.push(marked.marks().join(' ')); write(value); };
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, true);
  assert.deepEqual(order, ['prompt:start prompt:end ack:start',
    'prompt:start prompt:end ack:start ack:end confirm:start']);
  assert.deepEqual(marked.marks().slice(-1), ['confirm:end']);
});

test('without an echo, confirm stays open until the launcher writes "Approval recorded"', async (t) => {
  const marked = recording(t);
  const f = approval({ console: { banner: 'CONTROL', async handle() { return ['Recorded: something else']; } } });
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, true);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:end', 'confirm:start']);
  phaseEnd('confirm');
  phaseEnd('confirm');
  assert.deepEqual(marked.marks().slice(-1), ['confirm:end'], 'the first end wins');
  assert.equal(marked.marks().filter((m) => m === 'confirm:end').length, 1);
  const source = fs.readFileSync(new URL('./live/strict-real-seat-contained.mjs', import.meta.url), 'utf8');
  assert.match(source, /output\.write\("Approval recorded for the selected capture\.\\n"\);\s*phaseEnd\("confirm"\);/);
  assert.match(source, /if \(step === "1"\) phaseStart\("stop"\);\s*child\.stdin\.write\("y"\);/);
});

test('extra input while a commit is pending leaves the outcome unknown', async (t) => {
  const marked = recording(t);
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  let complete;
  const pending = new Promise((resolve) => { complete = resolve; });
  const f = approval({ console: { banner: 'CONTROL', handle() { started(); return pending; } } });
  f.feed('approve M3P8-4TWZ\r');
  await entered;
  f.feed('x');
  complete([RECORDED_LINE]);
  assert.equal(await f.promise, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!f.text().includes(RECORDED_LINE));
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']);
});

test('a terminal lost during the commit is not an operator refusal', async (t) => {
  const marked = recording(t);
  let present = true, checked = false;
  const f = approval({
    interactive: () => present,
    console: { banner: 'CONTROL', async handle() { present = false; return [RECORDED_LINE]; } },
    committed: () => { checked = true; return true; },
  });
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, false);
  assert.equal(checked, false);
  assert.ok(!f.text().includes(RECORDED_LINE));
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:lost']);
});

test('the approval prompt and ack end with an abort class instead of an unpaired start', async (t) => {
  const cases = [
    ['timeout', (f) => {}, { timeout: 20 }, ['prompt:start', 'prompt:abort:timeout']],
    ['input lost', (f) => f.input.emit('end'), {}, ['prompt:start', 'prompt:abort:lost']],
    ['Ctrl-C', (f) => f.feed('\x03'), {}, ['prompt:start', 'prompt:abort:cancelled']],
    ['signal', (f, c) => c.abort(), {}, ['prompt:start', 'prompt:abort:cancelled']],
    ['refused line', (f) => f.feed('approve nope\r'), {}, ['prompt:start', 'prompt:abort:refused']],
    // The authority answered with a Recorded line but the launcher's check failed: the record changed.
    ['committed by the authority, launcher check failed', (f) => f.feed('approve M3P8-4TWZ\r'), { committed: () => false },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']],
    // The console kept the request: outcome unknown.
    ['not committed, request kept', (f) => f.feed('approve M3P8-4TWZ\r'), { committed: () => false,
      console: { banner: 'CONTROL', kept: () => ({ requestId: 'r' }), async handle() { return ['unknown outcome']; } } },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']],
    // The console settled it without a commit (a mismatch): a refusal.
    ['not committed, settled', (f) => f.feed('approve M3P8-4TWZ\r'), { committed: () => false,
      console: { banner: 'CONTROL', kept: () => null, async handle() { return ['Nothing was recorded.']; } } },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:refused']],
    ['commit throws', (f) => f.feed('approve M3P8-4TWZ\r'),
      { console: { banner: 'CONTROL', async handle() { throw new Error('store failed'); } } },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']],
  ];
  for (const [name, act, options, expected] of cases) {
    const marked = recording(t);
    const controller = new AbortController();
    const f = approval({ signal: controller.signal, ...options });
    act(f, controller);
    assert.equal(await f.promise, false, name);
    assert.deepEqual(marked.marks(), expected, name);
    for (const line of marked.lines) assert.match(line.trimEnd(), LINE, name);
    configurePhaseLog(null);
  }
});

test('yes-prompts end, or abort with the class confirmAtTerminal reports', async (t) => {
  const prompt = async (act, options = {}) => {
    const marked = recording(t);
    const input = new PassThrough(), output = new PassThrough();
    const controller = new AbortController();
    const result = markedPrompt((note) => {
      const pending = confirmAtTerminal(input, output, 'Continue?', options.timeout ?? 1000, controller.signal, note);
      act(input, controller);
      return pending;
    });
    await result;
    const marks = marked.marks();
    configurePhaseLog(null);
    return marks;
  };
  assert.deepEqual(await prompt((input) => input.write('yes\n')), ['prompt:start', 'prompt:end']);
  assert.deepEqual(await prompt((input) => input.write('no\n')), ['prompt:start', 'prompt:abort:refused']);
  assert.deepEqual(await prompt(() => {}, { timeout: 20 }), ['prompt:start', 'prompt:abort:timeout']);
  assert.deepEqual(await prompt((input) => input.emit('end')), ['prompt:start', 'prompt:abort:lost']);
  assert.deepEqual(await prompt((_, controller) => controller.abort()), ['prompt:start', 'prompt:abort:cancelled']);
});

test('a failed run aborts every open span with its class; abort reasons carry no text', (t) => {
  const marked = recording(t);
  phaseStart('launch');
  phaseStart('stop');
  phaseAbortOpen(abortReason('wslg-owned-window-lost'));
  phaseAbortOpen('lost');
  assert.deepEqual(marked.marks(), ['launch:start', 'stop:start', 'launch:abort:lost', 'stop:abort:lost']);
  for (const [code, reason] of [['real-seat-interrupted', 'cancelled'], ['real-seat-timeout', 'timeout'],
    ['protected-control-terminal-lost', 'lost'], ['protected-operator-approval-refused', 'refused'],
    ['protected-operator-approval-outcome-unknown', 'failed'],
    ['discriminating-phrase-mismatch', 'refused'], ['contained-runtime-selection-invalid', 'failed'], [undefined, 'failed']])
    assert.equal(abortReason(code), reason, code);
  phaseStart('ack');
  phaseAbort('ack', 'approve M3P8-4TWZ');
  assert.match(marked.lines.at(-1), /"reason":"failed"/);
  const lines = [];
  const sink = createPhaseSink({ write: (l) => lines.push(l), clock: () => 1n, wall: () => '2026-12-12T00:00:00.000Z' });
  sink.mark('ack', 'abort', 'M3P8-4TWZ');
  sink.mark('ack', 'abort');
  sink.mark('ack', 'end', 'timeout');
  assert.deepEqual(lines, []);
  sink.mark('ack', 'abort', 'timeout');
  assert.deepEqual(lines, ['{"phase":"ack","mark":"abort","reason":"timeout","t":1,"wall":"2026-12-12T00:00:00.000Z"}\n']);
});

test('spans started while the sink is off never write later', (t) => {
  configurePhaseLog(null);
  phaseStart('restart');
  const marked = recording(t);
  phaseEnd('restart');
  phaseAbortOpen('failed');
  assert.deepEqual(marked.lines, []);
});

test('the reader reports confirm and stop, and counts aborts per phase for unsuccessful runs', () => {
  const { lines, result } = trialFixture();
  const at = (phase, mark, reason) => `{"phase":"${phase}","mark":"${mark}",${reason ? `"reason":"${reason}",` : ''}"t":5,"wall":"2026-12-12T00:00:00.000Z"}\n`;
  // The wrapper can finish cleanup after a refusal before the launcher starts.
  assert.deepEqual(countAborts(at('cleanup', 'end')), { aborts: {}, unpaired: {} });
  assert.deepEqual(countAborts(at('cleanup', 'start')), { aborts: {}, unpaired: { cleanup: 1 } });
  const failed = at('prompt', 'start') + at('prompt', 'abort', 'timeout') + at('launch', 'start') + at('launch', 'abort', 'lost')
    + at('ack', 'start') + at('cleanup', 'start') + at('cleanup', 'end');
  assert.deepEqual(countAborts(failed), { aborts: { prompt: { timeout: 1 }, launch: { lost: 1 } }, unpaired: { ack: 1 } });
  assert.deepEqual(reportTrial(failed, { ...result, ok: false, code: 'real-seat-timeout' }),
    { strictState: 'unverified', status: 'timeout', aborts: { prompt: { timeout: 1 }, launch: { lost: 1 } }, unpaired: { ack: 1 } });
  assert.equal(countAborts(failed + '{"phase":"ack","mark":"abort","reason":"secret","t":5,"wall":"x"}\n'), null);
  assert.deepEqual(reportTrial(failed + 'junk\n', { ...result, ok: false, code: 'real-seat-timeout' }),
    { strictState: 'unverified', status: 'timeout' });
  // A successful run must carry confirm and stop; an abort inside it is invalid.
  const log = lines.join('');
  for (const phase of ['confirm', 'stop']) {
    const without = lines.filter((line) => !line.includes(`"${phase}"`)).join('');
    assert.deepEqual(reportTrial(without, result), { strictState: 'unverified', status: 'invalid-markers' }, phase);
  }
  assert.deepEqual(reportTrial(log.replace('"mark":"end"', '"mark":"abort","reason":"timeout"'), result),
    { strictState: 'unverified', status: 'invalid-markers' });
});

// #451 review follow-up.
test('a terminal that ends during the commit aborts ack as lost, never refused', async (t) => {
  const marked = recording(t);
  let release;
  const f = approval({ console: { banner: 'CONTROL', handle: () => new Promise((resolve) => { release = () => resolve([RECORDED_LINE]); }) } });
  f.feed('approve M3P8-4TWZ\r');
  await new Promise((resolve) => setImmediate(resolve));
  f.input.emit('end');
  release();
  assert.equal(await f.promise, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:lost']);
});

test('phaseStart writes no duplicate start for an open span', (t) => {
  const marked = recording(t);
  phaseStart('stop');
  phaseStart('stop');
  phaseEnd('stop');
  assert.deepEqual(marked.marks(), ['stop:start', 'stop:end']);
});

test('configurePhaseLog clears open spans', (t) => {
  const marked = recording(t);
  phaseStart('launch');
  configurePhaseLog(createPhaseSink({ write: (line) => marked.lines.push(line), clock: () => 9n, wall: () => '2026-12-12T00:00:00.000Z' }));
  phaseEnd('launch');
  phaseAbortOpen('failed');
  assert.deepEqual(marked.marks(), ['launch:start']);
});

test('attestation refusals abort as refused', () => {
  for (const code of ['windows-capture-not-excluded', 'operator-initiation-not-attested', 'terminal-broadcast-unconfirmed'])
    assert.equal(abortReason(code), 'refused', code);
});

// sts-66pc: the host gate, the filesystem rule and the open order.
test('the host gate needs Linux, getuid, positive O_NOFOLLOW/O_NONBLOCK/O_NOCTTY/O_EXCL and a usable uid', () => {
  const constants = { O_NOFOLLOW: 0o400000, O_NONBLOCK: 0o4000, O_NOCTTY: 0o400, O_EXCL: 0o200 };
  const host = (changes = {}) => phaseLogHost({ platform: 'linux', getuid: () => 1000, constants, ...changes });
  assert.equal(host(), 1000);
  assert.equal(host({ getuid: () => 0 }), 0);
  for (const flag of Object.keys(constants)) {
    for (const bad of [undefined, 0, -1, 1.5, '256']) {
      assert.throws(() => host({ constants: { ...constants, [flag]: bad } }), /phase log platform unsupported/, `${flag}=${bad}`);
    }
  }
  assert.throws(() => host({ constants: undefined }), /phase log platform unsupported/);
  assert.throws(() => host({ platform: 'darwin' }), /phase log platform unsupported/);
  assert.throws(() => host({ getuid: undefined }), /phase log platform unsupported/);
  for (const uid of [-1, 1.5, NaN, 2 ** 53, '1000', undefined, null]) {
    assert.throws(() => host({ getuid: () => uid }), /phase log owner unavailable/, String(uid));
  }
});

test('procfs, sysfs and device paths are refused before any open', { skip: process.platform !== 'linux' }, (t) => {
  const opened = t.mock.method(fs, 'openSync');
  for (const bad of ['/proc/self/clear_refs', '/proc/self/mem', '/proc', '/sys/fs/cgroup/cgroup.procs', '/dev/null', '/dev/tty',
    '/dev/shm/phases.jsonl', '/dev']) {
    assert.equal(phaseLogPath(bad), null, bad);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: bad }), /phase log path invalid/, bad);
  }
  assert.equal(opened.mock.callCount(), 0);
  // Prefixes only match whole path components: these top-level names start
  // with "dev", "proc" or "sys" but are not those trees. No open, no store root.
  for (const ok of ['/device-notes.jsonl', '/proc-notes.jsonl', '/sys-notes.jsonl', '/devices.jsonl']) {
    assert.equal(phaseLogPath(ok), ok, ok);
  }
});

storeTest('only an ext4 regular file is admitted: tmpfs or any other filesystem is refused after the open', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-fs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statfs = fs.statfsSync, read = fs.readFileSync;
  let magic = null, mounted = null;
  t.mock.method(fs, 'statfsSync', (p, ...rest) => magic !== null && String(p).startsWith('/proc/self/fd/')
    ? { ...statfs(p, ...rest), type: magic } : statfs(p, ...rest));
  t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    const text = read(p, ...rest);
    return mounted !== null && p === '/proc/self/mountinfo' ? text.replace(/ - ext4 /g, ` - ${mounted} `) : text;
  });
  for (const [name, m, n] of [['tmpfs', 0x01021994, null], ['procfs', 0x9fa0, null], ['xfs', 0x58465342, null],
    ['ext3-by-name', null, 'ext3'], ['unknown', 0x12345678, null]]) {
    magic = m; mounted = n;
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: path.join(dir, `${name}.jsonl`) }),
      /phase log filesystem refused/, name);
  }
  magic = null; mounted = null;
  const sink = openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: path.join(dir, 'ext4.jsonl') });
  assert.equal(typeof sink.mark, 'function');
});

storeTest('an existing entry is lstat-ed first: a FIFO is never opened, and an existing log is appended to', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-lstat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fifo = path.join(dir, 'fifo.jsonl');
  assert.equal(spawnSync('mkfifo', ['-m', '600', fifo]).status, 0);
  const open = fs.openSync;
  const opened = [];
  t.mock.method(fs, 'openSync', (p, ...rest) => { opened.push(String(p)); return open(p, ...rest); });
  assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: fifo }), /phase log file untrusted/);
  assert.equal(opened.includes(fifo), false, 'the FIFO is refused by lstat, not opened');
  const existing = path.join(dir, 'existing.jsonl');
  fs.writeFileSync(existing, 'kept\n', { mode: 0o600 });
  const sink = openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: existing });
  sink.mark('launch', 'start');
  const lines = fs.readFileSync(existing, 'utf8').trimEnd().split('\n');
  assert.equal(lines[0], 'kept');
  assert.match(lines[1], LINE);
});

storeTest('an entry swapped between lstat and open, or a descriptor naming another path, is refused', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-swap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'phases.jsonl');
  fs.writeFileSync(file, '', { mode: 0o600 });
  const lstat = fs.lstatSync, readlink = fs.readlinkSync;
  let ino = null, dev = null;
  const lstatMock = t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    const entry = lstat(p, ...rest);
    if ((ino === null && dev === null) || p !== file) return entry;
    return Object.assign(Object.create(Object.getPrototypeOf(entry)), entry, ino === null ? {} : { ino }, dev === null ? {} : { dev });
  });
  dev = lstat(file).dev + 1;
  assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: file }), /phase log file untrusted/, 'dev changed');
  dev = null;
  ino = lstat(file).ino + 1;
  assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: file }), /phase log file untrusted/, 'ino changed');
  ino = null;
  lstatMock.mock.restore();
  let named = null;
  t.mock.method(fs, 'readlinkSync', (p, ...rest) => named !== null && String(p).startsWith('/proc/self/fd/') ? named : readlink(p, ...rest));
  for (const other of ['/tmp/skel-wslg-state-abcdefgh/phases.jsonl', '/dev/shm/skel-wslg-abcdefgh/phases.jsonl',
    path.join(dir, 'other.jsonl'), `${file} (deleted)`]) {
    named = other;
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: file }), /phase log file untrusted/, other);
  }
  named = null;
  assert.equal(typeof openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: file }).mark, 'function');
});

storeTest('open flags: O_NOCTTY, O_NOFOLLOW and O_NONBLOCK always; O_CREAT|O_EXCL only for a new file; an unreadable entry is refused', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-flags-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { O_NOCTTY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  const open = fs.openSync;
  const flags = new Map();
  t.mock.method(fs, 'openSync', (p, f, ...rest) => { flags.set(String(p), f); return open(p, f, ...rest); });
  const fresh = path.join(dir, 'fresh.jsonl');
  openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: fresh });
  const always = O_NOCTTY | O_NOFOLLOW | O_NONBLOCK | O_APPEND;
  assert.equal(flags.get(fresh) & (always | O_CREAT | O_EXCL), always | O_CREAT | O_EXCL);
  openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: fresh });
  assert.equal(flags.get(fresh) & (always | O_CREAT | O_EXCL), always, 'an existing log is never created over');
  const lstat = fs.lstatSync;
  const hidden = path.join(dir, 'hidden.jsonl');
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    if (p === hidden) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return lstat(p, ...rest);
  });
  assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: hidden }), /phase log file untrusted/);
  assert.equal(flags.has(hidden), false);
});

// No store root: phase_log_path only resolves the parent and matches the
// path, so this runs on any Linux host, tmpfs-only ones included.
test('the Python phase_log_path matches system trees by whole path component', { skip: process.platform !== 'linux', timeout: 20000 }, () => {
  const accepted = ['/device-notes.jsonl', '/proc-notes.jsonl', '/sys-notes.jsonl', '/devices.jsonl'];
  const refused = ['/dev', '/dev/null', '/proc', '/proc/self/mem', '/sys', '/sys/fs/cgroup/cgroup.procs'];
  const script = `
import json, runpy, sys
phase_log_path = runpy.run_path(sys.argv[1])["phase_log_path"]
print(json.dumps([phase_log_path(p) for p in json.loads(sys.argv[2])]))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, JSON.stringify([...accepted, ...refused])],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [...accepted, ...refused.map(() => null)]);
});

storeTest('the Python wrapper applies the same open rules: system paths, lstat first, O_NOCTTY/O_EXCL, dev/ino, readlink and ext4', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-pyrules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fifo = path.join(dir, 'fifo.jsonl');
  assert.equal(spawnSync('mkfifo', ['-m', '600', fifo]).status, 0);
  const existing = path.join(dir, 'existing.jsonl');
  fs.writeFileSync(existing, 'kept\n', { mode: 0o600 });
  const script = String.raw`
import json, os, runpy, sys
module = runpy.run_path(sys.argv[1])
open_log = module["open_phase_log"]
g = open_log.__globals__
directory = sys.argv[2]
out = {}
real_open, opened = os.open, []
def recording_open(path, flags, *rest):
    opened.append([path, flags])
    return real_open(path, flags, *rest)
os.open = recording_open
def attempt(path):
    g["PHASE_LOG"].update(path=None, fd=None)
    ok = open_log({"SKEL_STRICT_PHASE_LOG": path})
    if g["PHASE_LOG"]["fd"] is not None:
        os.close(g["PHASE_LOG"]["fd"])
    return ok
out["system"] = {p: attempt(p) for p in ["/dev/tty", "/dev/null", "/proc/self/mem", "/proc/self/clear_refs",
    "/sys/fs/cgroup/cgroup.procs", "/dev/shm/phases.jsonl", "/proc"]}
out["system_opened"] = len(opened)
out["fifo"] = attempt(directory + "/fifo.jsonl")
out["fifo_opened"] = any(p.endswith("fifo.jsonl") for p, _ in opened)
del opened[:]
out["fresh"] = attempt(directory + "/fresh.jsonl")
out["fresh_flags"] = opened[-1][1]
out["again"] = attempt(directory + "/fresh.jsonl")
out["again_flags"] = opened[-1][1]
out["existing"] = attempt(directory + "/existing.jsonl")
real_lstat = os.lstat
def swapped(field):
    def lstat(path, *rest):
        entry = real_lstat(path, *rest)
        if not str(path).endswith("existing.jsonl"):
            return entry
        values = list(entry)
        values[{"ino": 1, "dev": 2}[field]] += 1
        return os.stat_result(values)
    return lstat
for field in ("ino", "dev"):
    os.lstat = swapped(field)
    out["swap_" + field] = attempt(directory + "/existing.jsonl")
os.lstat = real_lstat
def hidden(path, *rest):
    if str(path).endswith("hidden.jsonl"):
        raise PermissionError(13, "EACCES")
    return real_lstat(path, *rest)
os.lstat = hidden
out["lstat_error"] = attempt(directory + "/hidden.jsonl")
os.lstat = real_lstat
real_readlink = os.readlink
for name, value in [("run", "/tmp/skel-wslg-state-abcdefgh/p.jsonl"), ("shm", "/dev/shm/skel-wslg-abcdefgh/p.jsonl"),
                    ("other", directory + "/other.jsonl"), ("deleted", directory + "/existing.jsonl (deleted)")]:
    os.readlink = lambda path, *rest, v=value: v if str(path).startswith("/proc/self/fd/") else real_readlink(path, *rest)
    out["readlink_" + name] = attempt(directory + "/existing.jsonl")
os.readlink = real_readlink
real_fs = g["descriptor_filesystem"]
for name, value in [("tmpfs", (0x01021994, "tmpfs")), ("procfs", (0x9FA0, "proc")), ("ext3", (0xEF53, "ext3")),
                    ("magic_unknown", (None, "ext4")), ("name_unknown", (0xEF53, None)), ("xfs_named_ext4", (0x58465342, "ext4"))]:
    g["descriptor_filesystem"] = lambda fd, v=value: v
    out["fs_" + name] = attempt(directory + "/existing.jsonl")
g["descriptor_filesystem"] = real_fs
fd = real_open(directory + "/existing.jsonl", os.O_RDONLY)
out["observed"] = list(real_fs(fd))
os.close(fd)
shm = "/dev/shm/skel-phase-observe-%d" % os.getpid()
fd = real_open(shm, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
out["observed_shm"] = list(real_fs(fd))
os.close(fd)
os.unlink(shm)
real_getuid = os.getuid
for uid in (-1, 2 ** 53, "1000"):
    os.getuid = lambda u=uid: u
    out["uid_%s" % uid] = g["phase_log_host"]()
os.getuid = real_getuid
for flag in ("O_NOCTTY", "O_EXCL", "O_NOFOLLOW", "O_NONBLOCK"):
    saved = getattr(os, flag)
    delattr(os, flag)
    out["gate_" + flag] = g["phase_log_host"]()
    setattr(os, flag, saved)
out["gate_ok"] = g["phase_log_host"]() == real_getuid()
parse = g["parse_mount_type"]
rows = "701 7 8:1 / /a rw - ext4 /dev/f rw\n70 7 8:1 / /b rw - ext3 /dev/f rw\n7 1 0:57 / /c rw - 9p src rw"
row7 = "7 1 0:57 / /c rw - 9p src rw"
out["parse"] = [parse("mnt_id:\t7\n", rows), parse("mnt_id:\t70\n", rows), parse("mnt_id: 701", rows),
    parse("mnt_id:\t7\n", "\n".join(rows.split("\n")[:2])), parse("mnt_id:\t7\n", row7 + "\n" + row7.replace("9p", "ext4")),
    parse("mnt_id:\t7\nmnt_id:\t7\n", rows), parse("mnt_id:\t701\nmnt_id:\t7\n", rows), parse("mnt_id:\t7x\n", rows),
    parse("mnt_id: 7", row7.split(" - ")[0]), parse("mnt_id: 7", row7.replace("9p", "/private")), parse("", rows)]
print(json.dumps(out))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, dir], { encoding: 'utf8', timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const out = JSON.parse(child.stdout);
  for (const [file, ok] of Object.entries(out.system)) assert.equal(ok, false, file);
  assert.equal(out.system_opened, 0, 'system paths are refused before any open');
  assert.equal(out.fifo, false);
  assert.equal(out.fifo_opened, false, 'a FIFO is refused by lstat, never opened');
  const { O_NOCTTY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  const always = O_NOCTTY | O_NOFOLLOW | O_NONBLOCK | O_APPEND;
  assert.equal(out.fresh, true);
  assert.equal(out.fresh_flags & (always | O_CREAT | O_EXCL), always | O_CREAT | O_EXCL);
  assert.equal(out.again, true);
  assert.equal(out.again_flags & (always | O_CREAT | O_EXCL), always, 'an existing log is never created over');
  assert.equal(out.existing, true);
  for (const key of ['swap_ino', 'swap_dev', 'lstat_error', 'readlink_run', 'readlink_shm', 'readlink_other', 'readlink_deleted',
    'fs_tmpfs', 'fs_procfs', 'fs_ext3', 'fs_magic_unknown', 'fs_name_unknown', 'fs_xfs_named_ext4']) {
    assert.equal(out[key], false, key);
  }
  assert.deepEqual(out.observed, [0xef53, 'ext4']);
  assert.deepEqual(out.observed_shm, [0x01021994, 'tmpfs']);
  for (const key of ['uid_-1', `uid_${2 ** 53}`, 'uid_1000', 'gate_O_NOCTTY', 'gate_O_EXCL', 'gate_O_NOFOLLOW', 'gate_O_NONBLOCK']) {
    assert.equal(out[key], null, key);
  }
  assert.equal(out.gate_ok, true);
  // The same vectors as the Node parser (lib/strict-storage-filesystem.mjs).
  assert.deepEqual(out.parse, ['9p', 'ext3', 'ext4', null, null, null, null, null, null, null, null]);
});

test('isExt4Observation needs the ext4 magic and the mountinfo name ext4', () => {
  assert.equal(isExt4Observation({ type: 0xef53, mountType: 'ext4' }), true);
  for (const observed of [{ type: 0xef53, mountType: null }, { type: 0xef53, mountType: undefined }, { type: 0xef53, mountType: 'ext3' },
    { type: 0x01021994, mountType: 'ext4' }, { type: 0xef53n, mountType: 'ext4' }, { type: '61267', mountType: 'ext4' }, null, undefined, {}]) {
    assert.equal(isExt4Observation(observed), false, JSON.stringify(observed, (_, v) => typeof v === 'bigint' ? `${v}n` : v));
  }
  assert.equal(isExt4Observation({ type: 0xef53 | 0xffff0000, mountType: 'ext4' }), false);
});

storeTest('the Python wrapper refuses when ctypes, fstatfs or the host gate fail, and reads mountinfo past non-UTF-8 paths', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(storeRoot(), 'skel-phase-pyfail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'existing.jsonl'), '', { mode: 0o600 });
  const script = String.raw`
import ctypes, io, json, os, runpy, sys
module = runpy.run_path(sys.argv[1])
open_log = module["open_phase_log"]
g = open_log.__globals__
target = sys.argv[2] + "/existing.jsonl"
out = {}
def attempt():
    g["PHASE_LOG"].update(path=None, fd=None)
    ok = open_log({"SKEL_STRICT_PHASE_LOG": target})
    if g["PHASE_LOG"]["fd"] is not None:
        os.close(g["PHASE_LOG"]["fd"])
    return ok
out["baseline"] = attempt()
real_cdll = ctypes.CDLL
def raising(*args, **kwargs):
    raise OSError("no libc")
ctypes.CDLL = raising
out["cdll_raises"] = attempt()
fd = os.open(target, os.O_RDONLY)
out["cdll_raises_observed"] = list(g["descriptor_filesystem"](fd))
class FailingLibc:
    def fstatfs(self, *args):
        return -1
ctypes.CDLL = lambda *args, **kwargs: FailingLibc()
out["fstatfs_fails"] = attempt()
out["fstatfs_fails_observed"] = list(g["descriptor_filesystem"](fd))
ctypes.CDLL = real_cdll
real_host, opened = g["phase_log_host"], []
real_open = os.open
os.open = lambda *args: opened.append(args[0]) or real_open(*args)
g["phase_log_host"] = lambda: None
out["host_refused"] = attempt()
out["host_refused_opened"] = len(opened)
g["phase_log_host"] = real_host
os.open = real_open
import builtins
real_builtin_open = builtins.open
def non_utf8_mountinfo(file, *args, **kwargs):
    if file != "/proc/self/mountinfo":
        return real_builtin_open(file, *args, **kwargs)
    with real_builtin_open(file, "rb") as raw:
        data = raw.read()
    data = b"99999 1 0:1 /\xff /mnt/\xfe\xff rw - ext4 /dev/x rw\n" + data
    return io.TextIOWrapper(io.BytesIO(data), encoding=kwargs.get("encoding"), errors=kwargs.get("errors", "strict"))
g["open"] = non_utf8_mountinfo
out["non_utf8_observed"] = list(g["descriptor_filesystem"](fd))
out["non_utf8"] = attempt()
del g["open"]
os.close(fd)
parse = g["parse_mount_type"]
out["short"] = [parse("mnt_id: 7", "7 1 0:57 / /c rw - 9p"), parse("mnt_id: 7", "7 1 0:57 / /c rw - 9p src"),
    parse("mnt_id: 7", "7 1 0:57 / /c rw - 9p src rw")]
print(json.dumps(out))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, dir], { encoding: 'utf8', timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const out = JSON.parse(child.stdout);
  assert.equal(out.baseline, true);
  assert.equal(out.cdll_raises, false, 'no libc means no magic, which refuses');
  assert.deepEqual(out.cdll_raises_observed, [null, 'ext4']);
  assert.equal(out.fstatfs_fails, false, 'a failed fstatfs refuses');
  assert.deepEqual(out.fstatfs_fails_observed, [null, 'ext4']);
  assert.equal(out.host_refused, false);
  assert.equal(out.host_refused_opened, 0, 'a refused host opens nothing');
  assert.deepEqual(out.non_utf8_observed, [0xef53, 'ext4']);
  assert.equal(out.non_utf8, true);
  // A row needs the type, the source and the super options after " - ".
  assert.deepEqual(out.short, [null, null, '9p']);
});
