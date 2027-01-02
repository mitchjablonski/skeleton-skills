import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseBootstrapRefusal, renderBootstrapRefusal as render } from '../lib/strict-bootstrap-status.mjs';
import { NO_CLAIM, parseCheckpointReport } from '../lib/strict-checkpoint-status.mjs';

const refusal = (fields = {}) => ({ version: 1, strictState: 'unverified',
  phase: 'readiness', code: 'evidence-invalid', cleanup: 'unproven', ...fields });

test('bootstrap failures identify the original step and final cleanup separately', () => {
  const phases = ['preflight', 'directories', 'history', 'authority', 'console', 'readiness',
    'listener', 'browser', 'agent', 'stop', 'restart'];
  const codes = ['prerequisite-unavailable', 'evidence-invalid', 'step-failed', 'deadline-exceeded'];
  const headlines = new Set();
  for (const phase of phases) for (const code of codes) {
    const report = refusal({ phase, code, cleanup: phase === 'preflight' ? 'not-started' : 'unproven' });
    assert.equal(parseCheckpointReport(report), null);
    const [headline, next, note] = render(Object.freeze(report)).split('\n');
    assert.match(headline, /^The launcher could not finish /);
    headlines.add(headline);
    assert.equal(note, NO_CLAIM);
    if (phase !== 'preflight') {
      assert.match(next, /may still be running/);
      assert.doesNotMatch(next, /verified shutdown|retry|restart/);
    }
  }
  assert.equal(headlines.size, phases.length * codes.length);
  assert.match(render(refusal({ phase: 'directories', cleanup: 'not-started' })), /had not acquired/);
  assert.match(render(refusal({ cleanup: 'stopped' })), /verified shutdown and removed/);
  assert.match(render(refusal({ cleanup: 'retained' })), /verified shutdown and kept/);
  for (const phase of ['history', 'authority', 'readiness', 'listener', 'browser', 'agent', 'stop', 'restart']) {
    const text = render(refusal({ phase, code: 'store-outcome-unknown', cleanup: 'retained' }));
    assert.match(text, /write may have completed/);
    assert.match(text, /kept its temporary files/);
    const uncertain = render(refusal({ phase, code: 'store-outcome-unknown' }));
    assert.match(uncertain, /write may have completed[\s\S]*may still be running[\s\S]*verify shutdown[\s\S]*Only after shutdown is verified, use the host recovery procedure/);
    assert.match(uncertain, /Do not edit records or remove locks by hand/);
    assert.doesNotMatch(uncertain, /retry|restart|verified shutdown and|removed its temporary files/i);
  }
  const raw = refusal();
  const copy = parseBootstrapRefusal(raw);
  assert.ok(Object.isFrozen(copy));
  raw.cleanup = 'stopped';
  assert.deepEqual({ ...copy }, refusal());
});

test('failed stop directs the operator to host shutdown instead of repeating the failed step', () => {
  for (const code of ['step-failed', 'deadline-exceeded', 'store-outcome-unknown']) {
    const text = render(refusal({ phase: 'stop', code }));
    assert.match(text, /host controls outside the session .*verify shutdown/);
    assert.doesNotMatch(text, /launcher's stop|verified shutdown and/);
  }
  assert.match(render(refusal()), /launcher's stop/);
});

test('private supervisor fallback needs no Node renderer or child-provided details',
  { skip: process.platform !== 'linux' }, () => {
    const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', String.raw`
import json, runpy
plan = runpy.run_path("lib/strict-bootstrap-plan.py")
fallback = plan["render_host_fallback"]
class Trap(str):
    def __str__(self):
        raise AssertionError("unexpected conversion")
    def __eq__(self, other):
        raise AssertionError("unexpected comparison")
for bad in (Trap("stop"), None, {"cleanup": "stopped"}, "stop\n\x1b[2J", "/private", ""):
    assert fallback(bad) == fallback(None)
print(json.dumps([fallback(phase) for phase in (*plan["PHASES"], None)]))
`], { encoding: 'utf8', env: {}, timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const messages = JSON.parse(result.stdout);
    const phases = ['preflight', 'directories', 'history', 'authority', 'console', 'readiness',
      'listener', 'browser', 'agent', 'stop', 'restart', 'unknown'];
    assert.equal(messages.length, phases.length);
    for (const [i, message] of messages.entries()) {
      const where = phases[i] === 'unknown' ? '' : ` during ${phases[i]}`;
      assert.ok(message.startsWith(`Launcher status unavailable${where}. Strict status remains unverified.`));
      assert.match(message, /may still be running[\s\S]*untrusted[\s\S]*host controls outside the session .*verify shutdown/);
      assert.doesNotMatch(message, /launcher's stop|verified shutdown and|[{}\x1b]|\/private/);
      const uncertain = ['history', 'authority', 'readiness', 'listener', 'browser', 'agent', 'stop', 'restart', 'unknown'].includes(phases[i]);
      assert.equal(message.includes('A write may have completed.'), uncertain);
      if (uncertain) assert.match(message, /Only after shutdown is verified, reconcile[\s\S]*Do not edit records or remove locks/);
    }
  });

test('unreadable or contradictory bootstrap reports never reassure or echo input', () => {
  const unknown = render(null);
  assert.match(unknown, /status could not be read/);
  assert.match(unknown, /may still be running/);
  assert.ok(unknown.endsWith(NO_CLAIM));
  const bad = [undefined, [], Object.create(refusal()), refusal({ version: '1' }),
    refusal({ strictState: 'verified' }), refusal({ path: '/private' }), refusal({ phase: 'constructor' }),
    refusal({ code: '__proto__' }), refusal({ cleanup: 'toString' }),
    refusal({ phase: 'preflight', cleanup: 'stopped' }), refusal({ cleanup: 'not-started' }),
    refusal({ code: 'store-outcome-unknown', cleanup: 'stopped' }), refusal({ phase: 'stop', cleanup: 'retained' }),
    refusal({ phase: 'stop', cleanup: 'stopped', code: 'store-outcome-unknown' }),
    Object.defineProperty(refusal(), 'phase', { enumerable: false }),
    Object.defineProperty(refusal(), 'hidden', { value: 1 }), refusal({ [Symbol()]: 1 })];
  let touched = false;
  const trap = () => { touched = true; throw Error('unexpected access'); };
  bad.push(new Proxy(refusal(), { getPrototypeOf: trap }), refusal({ phase: { toString: trap } }));
  for (const key of Object.keys(refusal())) {
    const missing = refusal();
    delete missing[key];
    bad.push(missing, refusal({ [key]: 'secret\n\x1b[2J' }),
      Object.defineProperty(refusal(), key, { get: trap }));
  }
  for (const report of bad) {
    assert.equal(parseBootstrapRefusal(report), null);
    assert.equal(render(report), unknown);
  }
  assert.equal(touched, false);
});

test('offline plan stops at the first refusal and emits only readable host reports',
  { skip: process.platform !== 'linux' }, () => {
    const result = spawnSync('/usr/bin/python3', ['-I', '-c', String.raw`
import json, runpy
plan = runpy.run_path("lib/strict-bootstrap-plan.py")
run = plan["rehearse_bootstrap"]
phases = plan["PHASES"]
reports = []
trace = []

def success(phase):
    trace.append(phase)
    return {"phase": phase, "ok": True}

def fault(phase, reply, cleanup):
    trace.clear()
    def refuse():
        trace.append(phase)
        return reply()
    def probe(failed):
        trace.append("cleanup:" + failed)
        return cleanup()
    steps = {p: lambda p=p: success(p) for p in phases}
    steps[phase] = refuse
    reports.append(run(steps, probe))
    assert trace == [*phases[:phases.index(phase)+1], "cleanup:" + phase]

def fail():
    raise RuntimeError("private detail")

def expire():
    raise TimeoutError("private detail")

assert run({p: lambda p=p: success(p) for p in phases}, trace.append) is None
assert trace == "preflight directories history authority console readiness listener browser agent stop restart".split()
for phase in phases:
    fault(phase, lambda: {"phase": phase, "ok": False, "code": "step-failed"}, fail)
fault("history", expire, lambda: "retained")
fault("listener", fail, lambda: "not-started")
fault("stop", lambda: None, lambda: "stopped")
fault("restart", lambda: {"phase": "restart", "ok": False, "code": "store-outcome-unknown"}, lambda: "retained")
for reply in ({"phase": "agent", "ok": True}, {"phase": "console", "ok": 1},
              {"phase": "console", "ok": True, "extra": 1},
              {"phase": "console", "ok": False, "code": "store-outcome-unknown"}):
    fault("console", lambda: reply, lambda: "stopped")
reports.append(run({}, lambda phase: "not-started"))
print(json.dumps(reports))
`], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const reports = JSON.parse(result.stdout);
    for (const report of reports) assert.ok(parseBootstrapRefusal(report));
    const expected = (phase, code, cleanup) => refusal({ phase, code, cleanup });
    assert.deepEqual(reports.slice(0, 11), ['preflight', 'directories', 'history', 'authority', 'console',
      'readiness', 'listener', 'browser', 'agent', 'stop', 'restart'].map(p => expected(p, 'step-failed', 'unproven')));
    assert.deepEqual(reports.slice(11), [
      expected('history', 'deadline-exceeded', 'retained'),
      expected('listener', 'step-failed', 'unproven'),
      expected('stop', 'evidence-invalid', 'unproven'),
      expected('restart', 'store-outcome-unknown', 'retained'),
      ...Array(4).fill(expected('console', 'evidence-invalid', 'stopped')),
      expected('preflight', 'evidence-invalid', 'not-started'),
    ]);
  });

const PHASES = ['preflight', 'directories', 'capture-authority', 'control', 'readiness', 'listener', 'agent'];
const DEADLINE = 3000;
const NO_REPLY_DEADLINE = 150;
const STUBBORN_EXIT_DEADLINE = 250;
const WORKER = `
  const [role, startupLog, behavior] = process.argv.slice(1);
  require('node:fs').appendFileSync(startupLog, JSON.stringify({role, pid: process.pid}) + '\\n');
  setTimeout(() => process.exit(2), 10000);
  if (behavior === 'disconnect-before-agent') {
    process.stdin.on('end', () => process.exit(0));
    process.stdin.resume();
  }
  process.on('disconnect', () => {
    if (behavior !== 'stubborn' && behavior !== 'disconnect-before-agent') process.exit(0);
  });
  process.on('message', (message) => {
    if (role !== 'console' || message.type !== 'state') return;
    if (behavior === 'exit-on-state') process.exit(0);
    if (behavior !== 'no-reply') process.send('state answered ' + message.nonce);
  });
  process.send('ready');
`;

function withinDeadline(promise, label, deadline = DEADLINE) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), deadline);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function expectMessage(child, message, {request, onMatch, deadline, label = message} = {}) {
  let receive;
  let sendError;
  const reply = new Promise((resolve, reject) => {
    receive = (value) => {
      if (value === message) {
        onMatch?.();
        resolve();
      }
    };
    sendError = (error) => {
      if (error) reject(error);
    };
    child.on('message', receive);
  });
  const exited = child.exited.then(() => {
    throw new Error(`${child.role} exited while waiting for ${label}`);
  });
  const result = withinDeadline(Promise.race([reply, exited]), `${child.role} ${label}`, deadline);
  if (request !== undefined) child.send(request, sendError);
  return result.finally(() => child.off('message', receive));
}

function makeFixture(t, {existingScratch = false, consoleBehavior = 'normal', staleObservation = false, stubbornRole} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-n10-bootstrap-'));
  const durable = path.join(base, 'durable');
  const history = path.join(durable, 'history');
  const scratch = path.join(base, 'scratch');
  // The harness reads this after launch, even when the launcher removed scratch.
  const startupLog = path.join(base, 'worker-starts');
  fs.writeFileSync(startupLog, '');
  fs.mkdirSync(durable);
  fs.writeFileSync(history, 'prior enrollment\n');
  if (existingScratch) {
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(scratch, 'foreign'), 'prior launch\n');
  }

  const children = [];
  const harnessChildren = [];
  const trace = [];

  async function forceTeardown() {
    for (const child of harnessChildren) {
      if (!child.exitObserved) child.kill();
    }
    await Promise.all(harnessChildren.map((child) => withinDeadline(child.exited, `${child.role} harness exit`)));
  }

  t.after(async () => {
    await forceTeardown();
    fs.rmSync(base, {recursive: true, force: true});
  });

  let ownsScratch = false;
  let receipt;
  let control;
  const readinessNonce = randomUUID();
  let observedNonce;

  function spawnWorker(role) {
    const behavior = role === stubbornRole ? 'stubborn' : role === 'console' ? consoleBehavior : 'normal';
    const stdin = behavior === 'disconnect-before-agent' ? 'pipe' : 'ignore';
    const child = spawn(process.execPath, ['--eval', WORKER, role, startupLog, behavior], {
      env: {}, stdio: [stdin, 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    harnessChildren.push(child);
    child.role = role;
    child.exitObserved = false;
    child.on('error', () => {}); // A failed spawn closes without a proven exit.
    child.exited = new Promise((resolve) => child.once('exit', () => {
      child.exitObserved = true;
      resolve();
    }));
    child.started = expectMessage(child, 'ready');
    child.started.catch(() => {});
    return child;
  }

  async function start(role) {
    trace.push(`start:${role}`);
    const child = spawnWorker(role);
    children.push(child);
    await child.started;
    trace.push(`ready:${role}`);
    return child;
  }

  const effects = {
    preflight() {
      receipt = 'fixture receipt';
    },
    directories() {
      assert.equal(receipt, 'fixture receipt');
      assert.equal(fs.readFileSync(history, 'utf8'), 'prior enrollment\n');
      fs.mkdirSync(scratch);
      ownsScratch = true;
    },
    async 'capture-authority'() {
      fs.writeFileSync(path.join(scratch, 'initial-capture'), 'fixture capture\n');
      await start('authority');
    },
    async control() {
      control = await start('console');
    },
    async readiness() {
      await expectMessage(control, `state answered ${readinessNonce}`, {
        request: {type: 'state', nonce: readinessNonce},
        onMatch() {
          observedNonce = readinessNonce;
          trace.push('answered:state');
        },
        deadline: consoleBehavior === 'no-reply' ? NO_REPLY_DEADLINE : DEADLINE,
        label: 'state reply',
      });
    },
    async listener() {
      await start('listener');
      fs.mkdirSync(path.join(scratch, 'browser-profile'));
      trace.push('created:browser-profile');
      if (staleObservation) {
        observedNonce = 'stale fixture nonce';
        trace.push('replaced:observed-nonce');
      }
      if (consoleBehavior === 'exit-before-agent') {
        control.disconnect();
        await withinDeadline(control.exited, 'console exit before agent startup');
        trace.push('exited:console');
      }
      if (consoleBehavior === 'disconnect-before-agent') {
        const disconnected = once(control, 'disconnect');
        control.disconnect();
        await withinDeadline(disconnected, 'console IPC disconnect before agent startup');
        assert.equal(control.exitObserved, false, 'console must still be alive at the agent gate');
        trace.push('disconnected:console');
      }
    },
    async agent() {
      assert.equal(observedNonce, readinessNonce, 'agent requires an observed state reply');
      assert.ok(children.every((child) => child.connected && !child.exitObserved),
        'startup helpers must remain connected');
      await start('agent');
    },
  };

  async function launch({inject} = {}) {
    function boundary(when, phase) {
      const point = `${when}:${phase}`;
      trace.push(point);
      if (point === inject) throw new Error(`Injected ${point}`);
    }

    let failure;
    try {
      for (const phase of PHASES) {
        boundary('before', phase);
        await effects[phase]();
        boundary('after', phase);
      }
    } catch (error) {
      failure = error;
    } finally {
      // End only this fixture's owned IPC channels. Normal workers exit on disconnect.
      for (const child of [...children].reverse()) {
        if (child.connected) child.disconnect();
      }
      control?.stdin?.end();
    }

    const exited = await Promise.allSettled(children.map((child) => withinDeadline(
      child.exited, `${child.role} exit`, child.role === stubbornRole ? STUBBORN_EXIT_DEADLINE : DEADLINE)));
    const cleanupProven = children.every((child, index) =>
      exited[index].status === 'fulfilled' && !child.connected);
    if (ownsScratch && cleanupProven) fs.rmSync(scratch, {recursive: true});
    return {failure, cleanupProven, status: cleanupProven ? (failure ? 'refused' : 'completed') : 'cleanup unproven'};
  }

  function assertDurablePreserved() {
    assert.deepEqual(fs.readdirSync(durable), ['history']);
    assert.equal(fs.readFileSync(history, 'utf8'), 'prior enrollment\n');
  }

  async function readWorkerStarts() {
    await Promise.all(harnessChildren.map((child) => child.started));
    return fs.readFileSync(startupLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  return {scratch, children, trace, launch, assertDurablePreserved, readWorkerStarts, forceTeardown};
}

const EXPECTED_TRACE = [
  'before:preflight', 'after:preflight',
  'before:directories', 'after:directories',
  'before:capture-authority', 'start:authority', 'ready:authority', 'after:capture-authority',
  'before:control', 'start:console', 'ready:console', 'after:control',
  'before:readiness', 'answered:state', 'after:readiness',
  'before:listener', 'start:listener', 'ready:listener', 'created:browser-profile', 'after:listener',
  'before:agent', 'start:agent', 'ready:agent', 'after:agent',
];

async function assertWorkerStarts(fixture, expectedTrace) {
  const expected = expectedTrace.filter((event) => event.startsWith('start:')).map((event) => event.slice(6));
  const starts = await fixture.readWorkerStarts();
  assert.deepEqual(starts.map(({role}) => role), expected);
  assert.deepEqual(starts, fixture.children.map(({role, pid}) => ({role, pid})));
}

async function assertProcessExits(fixture, expectedTrace) {
  await assertWorkerStarts(fixture, expectedTrace);
  assert.ok(fixture.children.every((child) => child.exitObserved));
}

test('N10 successful bootstrap starts the agent only after all readiness checks', async (t) => {
  const fixture = makeFixture(t);
  assert.deepEqual(await fixture.launch(), {failure: undefined, cleanupProven: true, status: 'completed'});
  assert.deepEqual(fixture.trace, EXPECTED_TRACE);
  await assertProcessExits(fixture, EXPECTED_TRACE);
  assert.equal(fs.existsSync(fixture.scratch), false);
  fixture.assertDurablePreserved();
});

for (const phase of PHASES) {
  for (const when of ['before', 'after']) {
    const inject = `${when}:${phase}`;
    test(`N10 bootstrap refuses a fault ${when} ${phase}`, async (t) => {
      const fixture = makeFixture(t);
      const result = await fixture.launch({inject});
      assert.equal(result.failure.message, `Injected ${inject}`);
      assert.equal(result.status, 'refused');
      assert.equal(result.cleanupProven, true);
      const expectedTrace = EXPECTED_TRACE.slice(0, EXPECTED_TRACE.indexOf(inject) + 1);
      assert.deepEqual(fixture.trace, expectedTrace);
      await assertProcessExits(fixture, expectedTrace);
      assert.equal(fs.existsSync(fixture.scratch), false);
      fixture.assertDurablePreserved();
    });
  }
}

test('N10 an existing scratch directory causes refusal without modifying it', async (t) => {
  const fixture = makeFixture(t, {existingScratch: true});
  const result = await fixture.launch();
  assert.equal(result.failure.code, 'EEXIST');
  assert.equal(result.status, 'refused');
  assert.deepEqual(fixture.trace, EXPECTED_TRACE.slice(0, 3));
  await assertProcessExits(fixture, []);
  assert.deepEqual(fs.readdirSync(fixture.scratch), ['foreign']);
  assert.equal(fs.readFileSync(path.join(fixture.scratch, 'foreign'), 'utf8'), 'prior launch\n');
  fixture.assertDurablePreserved();
});

for (const [consoleBehavior, description, failure] of [
  ['no-reply', 'never replies', 'Timed out waiting for console state reply'],
  ['exit-on-state', 'exits while handling the state request', 'console exited while waiting for state reply'],
]) {
  test(`N10 a console that ${description} refuses before listener or agent startup`, async (t) => {
    const fixture = makeFixture(t, {consoleBehavior});
    const result = await fixture.launch();
    assert.equal(result.failure.message, failure);
    assert.equal(result.status, 'refused');
    assert.equal(result.cleanupProven, true);
    const expectedTrace = EXPECTED_TRACE.slice(0, EXPECTED_TRACE.indexOf('answered:state'));
    assert.deepEqual(fixture.trace, expectedTrace);
    await assertProcessExits(fixture, expectedTrace);
    assert.equal(fs.existsSync(fixture.scratch), false);
    fixture.assertDurablePreserved();
  });
}

for (const [description, options, event, failure] of [
  ['a stale observed nonce', {staleObservation: true}, 'replaced:observed-nonce',
    'agent requires an observed state reply'],
  ['console exit after readiness', {consoleBehavior: 'exit-before-agent'}, 'exited:console',
    'startup helpers must remain connected'],
  ['console IPC loss while the helper is alive', {consoleBehavior: 'disconnect-before-agent'}, 'disconnected:console',
    'startup helpers must remain connected'],
]) {
  test(`N10 the agent-start gate refuses ${description}`, async (t) => {
    const fixture = makeFixture(t, options);
    const result = await fixture.launch();
    assert.equal(result.status, 'refused');
    assert.ok(result.failure instanceof assert.AssertionError);
    assert.equal(result.failure.message.split('\n')[0], failure);
    assert.equal(result.cleanupProven, true);
    const expectedTrace = [
      ...EXPECTED_TRACE.slice(0, EXPECTED_TRACE.indexOf('after:listener')),
      event, 'after:listener', 'before:agent',
    ];
    assert.deepEqual(fixture.trace, expectedTrace);
    await assertProcessExits(fixture, expectedTrace);
    assert.equal(fs.existsSync(fixture.scratch), false);
    fixture.assertDurablePreserved();
  });
}

for (const [stubbornRole, phase, scratchFiles] of [
  ['authority', 'capture-authority', ['initial-capture']],
  ['agent', 'agent', ['browser-profile', 'initial-capture']],
]) {
  test(`N10 an unexited ${stubbornRole} leaves cleanup unproven and retains scratch`, async (t) => {
    const fixture = makeFixture(t, {stubbornRole});
    const inject = `after:${phase}`;
    const result = await fixture.launch({inject});
    assert.equal(result.failure.message, `Injected ${inject}`);
    assert.equal(result.cleanupProven, false);
    assert.equal(result.status, 'cleanup unproven');
    const expectedTrace = EXPECTED_TRACE.slice(0, EXPECTED_TRACE.indexOf(inject) + 1);
    assert.deepEqual(fixture.trace, expectedTrace);
    await assertWorkerStarts(fixture, expectedTrace);
    const stubborn = fixture.children.find((child) => child.role === stubbornRole);
    assert.equal(stubborn.connected, false);
    assert.equal(stubborn.exitObserved, false);
    assert.deepEqual(fs.readdirSync(fixture.scratch).sort(), scratchFiles);
    fixture.assertDurablePreserved();
    await fixture.forceTeardown();
    assert.equal(stubborn.exitObserved, true);
  });
}

test('#75: 385-tuple refusal-code x cleanup-probe grid pins _cleanup normalization and parser bijection',
  { skip: process.platform !== 'linux' }, () => {
    const result = spawnSync('/usr/bin/python3', ['-I', '-c', String.raw`
import json, runpy
plan = runpy.run_path("lib/strict-bootstrap-plan.py")
run, phases = plan["rehearse_bootstrap"], plan["PHASES"]
codes = (*plan["_CODES"], "store-outcome-unknown")
probes = ("not-started", "stopped", "retained", "unproven", None, "bogus", "raise")
rows = []
for req_phase in phases:
    for req_code in codes:
        for probe_state in probes:
            def step(p=req_phase, c=req_code):
                return {"phase": p, "ok": False, "code": c}
            def cleanup(_p, ps=probe_state):
                if ps == "raise":
                    raise RuntimeError("secret-probe-detail")
                return ps
            steps = {p: (lambda p=p: {"phase": p, "ok": True}) for p in phases}
            steps[req_phase] = step
            rows.append([req_phase, req_code, probe_state, run(steps, cleanup)])
print(json.dumps(rows))
`], { encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const rows = JSON.parse(result.stdout);
    assert.equal(rows.length, 385);
    const storePhases = ['history', 'authority', 'agent', 'stop', 'restart'];
    const emittedTuples = new Set();
    for (const [reqPhase, reqCode, probeState, report] of rows) {
      const parsed = parseBootstrapRefusal(report);
      assert.ok(parsed, `unparsed ${reqPhase}/${reqCode}/${String(probeState)}`);
      const expectedCode = reqCode === 'store-outcome-unknown' && !storePhases.includes(reqPhase)
        ? 'evidence-invalid' : reqCode;
      assert.equal(parsed.phase, reqPhase);
      assert.equal(parsed.code, expectedCode);
      let expectedCleanup = 'unproven';
      if (probeState === 'not-started' && (reqPhase === 'preflight' || reqPhase === 'directories')) {
        expectedCleanup = 'not-started';
      } else if (reqPhase === 'stop') {
        expectedCleanup = expectedCode === 'store-outcome-unknown' && probeState === 'retained'
          ? 'retained' : 'unproven';
      } else if (reqPhase === 'agent' && expectedCode === 'store-outcome-unknown' && probeState === 'stopped') {
        expectedCleanup = 'unproven'; // It can write, and by then the console may have too.
      } else if (reqPhase !== 'preflight' && (probeState === 'stopped' || probeState === 'retained')) {
        expectedCleanup = probeState;
      }
      assert.equal(parsed.cleanup, expectedCleanup, `${reqPhase}/${reqCode}/${String(probeState)}`);
      const text = render(report);
      assert.ok(text.endsWith(NO_CLAIM));
      assert.doesNotMatch(text, /secret-probe-detail|restart|retry|resume/i);
      emittedTuples.add(`${parsed.phase}/${parsed.code}/${parsed.cleanup}`);
    }
    const phases = ['preflight', 'directories', 'history', 'authority', 'console',
      'readiness', 'listener', 'browser', 'agent', 'stop', 'restart'];
    const codes = ['prerequisite-unavailable', 'evidence-invalid', 'step-failed', 'deadline-exceeded', 'store-outcome-unknown'];
    const cleanups = ['not-started', 'stopped', 'retained', 'unproven'];
    const jsAccepted = new Set();
    for (const phase of phases) {
      for (const code of codes) {
        for (const cleanup of cleanups) {
          if (parseBootstrapRefusal(refusal({ phase, code, cleanup }))) {
            jsAccepted.add(`${phase}/${code}/${cleanup}`);
          }
        }
      }
    }
    // Adapter replies remain limited to direct mutation phases; supervisor reports
    // additionally admit unknown interactive outcomes with retained/unproven cleanup.
    for (const phase of ['readiness', 'listener', 'browser', 'agent']) {
      for (const cleanup of ['retained', 'unproven']) emittedTuples.add(phase + '/store-outcome-unknown/' + cleanup);
      assert.equal(parseBootstrapRefusal(refusal({phase, code: 'store-outcome-unknown', cleanup: 'stopped'})), null);
    }
    assert.deepEqual([...emittedTuples].sort(), [...jsAccepted].sort());
  });

test('#75: synthetic phase-return and real RelayTextFilter failure harness pins bootstrap refusal handling',
  { skip: process.platform !== 'linux' }, () => {
    const result = spawnSync('/usr/bin/python3', ['-I', '-c', String.raw`
import json, pathlib, runpy, sys, tempfile
plan = runpy.run_path("lib/strict-bootstrap-plan.py")
run, fallback, phases = plan["rehearse_bootstrap"], plan["render_host_fallback"], plan["PHASES"]
Filter = runpy.run_path("test/live/strict-agent-relay-filter.py")["RelayTextFilter"]
node_bin = sys.argv[1]
cases = []

def run_fault(label, fail_phase, fail_fn, probe_fn, obs=None):
    trace = []
    def mk_ok(p):
        def _step():
            trace.append(p)
            return {"phase": p, "ok": True}
        return _step
    def mk_cleanup(p):
        trace.append("cleanup:" + p)
        return probe_fn(p)
    steps = {p: mk_ok(p) for p in phases}
    def _bad():
        trace.append(fail_phase)
        return fail_fn()
    steps[fail_phase] = _bad
    report = run(steps, mk_cleanup)
    assert trace == [*phases[:phases.index(fail_phase) + 1], "cleanup:" + fail_phase], (label, trace)
    cases.append({"label": label, "report": report, "fallback": fallback(fail_phase), "agentFallback": fallback("agent"), "obs": obs})

run_fault("stale-gen-stopped", "readiness", lambda: {"phase": "readiness", "ok": False, "code": "evidence-invalid"}, lambda _p: "stopped")
run_fault("stale-gen-unproven", "readiness", lambda: {"phase": "readiness", "ok": False, "code": "evidence-invalid"}, lambda _p: "unproven")
run_fault("moved-mount-drift", "history", lambda: {"phase": "history", "ok": False, "code": "evidence-invalid"}, lambda _p: "stopped")
run_fault("moved-mount-midcommit", "history", lambda: {"phase": "history", "ok": False, "code": "store-outcome-unknown"}, lambda _p: "retained")
run_fault("sentinel-launch", "agent", lambda: {"phase": "agent", "ok": False, "code": "evidence-invalid"}, lambda _p: "stopped")
run_fault("sentinel-restart-drift", "restart", lambda: {"phase": "restart", "ok": False, "code": "evidence-invalid"}, lambda _p: "retained")
run_fault("sentinel-restart-store", "restart", lambda: {"phase": "restart", "ok": False, "code": "store-outcome-unknown"}, lambda _p: "retained")

with tempfile.TemporaryDirectory(prefix="skel-75-harness-") as td:
    corrupt_js = pathlib.Path(td) / "corrupt.mjs"
    stalled_js = pathlib.Path(td) / "stalled.mjs"
    corrupt_js.write_text("process.stdout.write(Buffer.from([0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 1])); setInterval(() => {}, 1000);\n")
    stalled_js.write_text("setInterval(() => {}, 1000);\n")
    for name, worker, raise_closed in [("filter-corrupt", corrupt_js, False), ("filter-stalled", stalled_js, True)]:
        obs = {}
        def _filter_fault(w=worker, rc=raise_closed, o=obs):
            child = Filter(node_bin, str(w))
            o["constructed"] = True
            try:
                try:
                    child.push(b"probe")
                    o["firstPushOutcome"] = "returned"
                except Exception as exc:
                    o["firstPushOutcome"] = f"{type(exc).__name__}:{exc}"
                o["withheld"] = child.withheld()
                o["failedFlag"] = child._failed
                child.close()
                o["pollBeforeFinally"] = child._child.poll()
                if rc:
                    try:
                        child.push(b"probe2")
                        o["pushOutcome"] = "returned"
                    except Exception as exc:
                        o["pushOutcome"] = f"{type(exc).__name__}:{exc}"
                        raise
                return {"phase": "agent", "ok": False, "code": "evidence-invalid"}
            finally:
                child.close()
        run_fault(name, "agent", _filter_fault, lambda _p: "retained", obs=obs)

for name, fail_fn, probe_val in [
    ("stop-step-unproven", lambda: {"phase": "stop", "ok": False, "code": "step-failed"}, "unproven"),
    ("stop-timeout-false-stopped", lambda: (_ for _ in ()).throw(TimeoutError("secret-stop")), "stopped"),
    ("stop-store-probe-raises", lambda: {"phase": "stop", "ok": False, "code": "store-outcome-unknown"}, "raise"),
]:
    def _probe(_p, v=probe_val):
        if v == "raise":
            raise RuntimeError("secret-stop")
        return v
    run_fault(name, "stop", fail_fn, _probe)

print(json.dumps(cases))
`, process.execPath], { encoding: 'utf8', timeout: 25_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const cases = JSON.parse(result.stdout);
    assert.equal(cases.length, 12);
    const byLabel = Object.fromEntries(cases.map((c) => [c.label, c]));
    const expectedTriples = {
      'stale-gen-stopped': { phase: 'readiness', code: 'evidence-invalid', cleanup: 'stopped' },
      'stale-gen-unproven': { phase: 'readiness', code: 'evidence-invalid', cleanup: 'unproven' },
      'moved-mount-drift': { phase: 'history', code: 'evidence-invalid', cleanup: 'stopped' },
      'moved-mount-midcommit': { phase: 'history', code: 'store-outcome-unknown', cleanup: 'retained' },
      'sentinel-launch': { phase: 'agent', code: 'evidence-invalid', cleanup: 'stopped' },
      'sentinel-restart-drift': { phase: 'restart', code: 'evidence-invalid', cleanup: 'retained' },
      'sentinel-restart-store': { phase: 'restart', code: 'store-outcome-unknown', cleanup: 'retained' },
      'filter-corrupt': { phase: 'agent', code: 'evidence-invalid', cleanup: 'retained' },
      'filter-stalled': { phase: 'agent', code: 'step-failed', cleanup: 'retained' },
      'stop-step-unproven': { phase: 'stop', code: 'step-failed', cleanup: 'unproven' },
      'stop-timeout-false-stopped': { phase: 'stop', code: 'deadline-exceeded', cleanup: 'unproven' },
      'stop-store-probe-raises': { phase: 'stop', code: 'store-outcome-unknown', cleanup: 'unproven' },
    };
    assert.deepEqual(Object.keys(byLabel).sort(), Object.keys(expectedTriples).sort());
    for (const c of cases) {
      assert.ok(parseBootstrapRefusal(c.report), c.label);
      assert.deepEqual(c.report, { version: 1, strictState: 'unverified', ...expectedTriples[c.label] }, c.label);
      const rendered = render(c.report);
      assert.ok(rendered.endsWith(NO_CLAIM), c.label);
      assert.doesNotMatch(rendered, /secret-stop|relay-filter-|restart|retry|resume|skel-75-harness/i, c.label);
    }
    assert.match(render(byLabel['moved-mount-midcommit'].report), /write may have completed[\s\S]*Only after shutdown is verified/);
    for (const filterName of ['filter-corrupt', 'filter-stalled']) {
      const obs = byLabel[filterName].obs;
      assert.equal(obs.constructed, true, filterName);
      assert.equal(obs.firstPushOutcome, 'RuntimeError:relay-filter-failed', filterName);
      assert.equal(obs.withheld, null, filterName);
      assert.notEqual(obs.pollBeforeFinally, null, filterName);
      assert.equal(obs.failedFlag, true, filterName);
    }
    assert.equal(byLabel['filter-stalled'].obs.pushOutcome, 'RuntimeError:relay-filter-closed');
    for (const stopName of ['stop-step-unproven', 'stop-timeout-false-stopped', 'stop-store-probe-raises']) {
      const c = byLabel[stopName];
      const text = render(c.report);
      assert.match(text, /host controls outside the session .*verify shutdown/);
      assert.doesNotMatch(text, /launcher's stop/);
      assert.ok(c.fallback.includes('A write may have completed.'));
      assert.ok(c.agentFallback.includes('A write may have completed.'));
    }
  });
