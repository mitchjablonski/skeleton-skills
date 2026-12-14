import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import { parseStrictStopReceipt } from '../lib/strict-stop-receipt-store.mjs';

// This ceiling catches stuck fixtures while leaving startup headroom under CPU contention.
const pythonCheckTimeoutMs = 60_000;

function runPythonCheck(label, args, options = {}) {
  const run = spawnSync('/usr/bin/python3', ['-I', ...args], {
    encoding: 'utf8',
    timeout: pythonCheckTimeoutMs,
    env: {},
    ...options,
  });
  const detail = run.error?.message ?? (run.signal ? `signal ${run.signal}` : run.stderr);
  assert.equal(run.status, 0, `${label}: ${detail}`);
  return run;
}

test('runtime receipt schema and fingerprint self-test', { skip: process.platform !== 'linux' }, () => {
  const run = runPythonCheck(
    'strict-runtime-receipt --self-test',
    [fileURLToPath(new URL('./live/strict-runtime-receipt.py', import.meta.url)), '--self-test'],
    { maxBuffer: 16384 },
  );
  assert.match(run.stdout, /strict-runtime-receipt self-test passed/);
});

test('runtime selection refuses changed or unavailable observations', { skip: process.platform !== 'linux' }, () => {
  const run = runPythonCheck(
    'strict-runtime-selection --self-test',
    [fileURLToPath(new URL('./live/strict-runtime-selection.py', import.meta.url)), '--self-test'],
    { maxBuffer: 16384 },
  );
  assert.match(run.stdout, /strict-runtime-selection self-test passed/);
});

test('runtime admission rejects ambiguous receipts and binds the worker role before observation', {
  skip: process.platform !== 'linux',
}, () => {
  const probe = fileURLToPath(new URL('./live/strict-namespace-admission-probe.py', import.meta.url));
  const script = String.raw`
import hashlib, json, runpy, sys, tempfile
from pathlib import Path

admission = runpy.run_path(sys.argv[1])
policy = admission['runtime_policy']
descriptor = dict.fromkeys(policy['FIELDS'], 'fixture')
descriptor.update(platform='Linux', uid='1000', gid='1000', client_role='node-channel-control',
                  namespace_types='ipc,mnt,net,pid,user,uts', userns_max='100', unprivileged_userns_clone='1')
for key in descriptor:
    if key.endswith('_sha256'):
        descriptor[key] = hashlib.sha256(key.encode()).hexdigest()
selected = policy['receipt_from_observations'](descriptor)
# Fixed v1 fingerprint from the original fixture collector.
assert selected['fingerprint_sha256'] == '7745ce1d8539a74c23edd4b6ff8e234e938846b182f00cc93dd597cdc688aab7'
cli = policy['receipt_from_observations']({**descriptor, 'client_role': 'pinned-cli'})
wire = json.dumps(selected).encode()
limit = policy['MAX_RECEIPT_BYTES']
with tempfile.TemporaryDirectory() as scratch:
    path = Path(scratch) / 'receipt'
    path.write_bytes(wire.ljust(limit))
    assert admission['read_runtime_selection'](path) == selected
    for invalid in (
        b'{"schema":"strict-runtime-receipt/v1",' + wire[1:],
        wire.replace(b'"uid":', b'"uid":"1000","uid":'),
        wire.replace(b'"uid":', br'"\u0075id":"0","uid":'),
        wire.replace(b'"fixture"', br'"\ud800"', 1),
        wire + b'\xff', wire.ljust(limit + 1),
        json.dumps({**selected, 'fingerprint_sha256': '0' * 64}).encode(),
        json.dumps(cli).encode(),
    ):
        path.write_bytes(invalid)
        try:
            admission['read_runtime_selection'](path)
        except admission['RuntimeRefused'] as exc:
            assert str(exc) == 'runtime-selection-invalid'
        else:
            raise AssertionError('invalid runtime selection accepted')

calls = []
def observe(pins):
    calls.append(pins)
    return selected

select = policy['select_runtime']
role = 'node-channel-control'
for invalid in (None, cli, {**selected, 'fingerprint_sha256': '0' * 64}):
    assert select(invalid, observe, required_role=role)['code'] == 'runtime-selection-invalid'
assert not calls
for _ in range(2):
    assert select(selected, observe, required_role=role)['kind'] == 'runtime-selected'
assert calls == [{key: descriptor[key] for key in policy['PIN_FIELDS']}] * 2
`;
  runPythonCheck('runtime selection wire and role checks', ['-c', script, probe]);
});

test('host launch admission binds and consumes ready state before spawning', { skip: process.platform !== 'linux' }, () => {
  const run = runPythonCheck(
    'strict-launch-admission-check',
    [fileURLToPath(new URL('./live/strict-launch-admission-check.py', import.meta.url))],
    { maxBuffer: 16384 },
  );
  assert.match(run.stdout, /strict launch admission checks passed/);
});

test('supervisor handoff requires an exact, fresh, one-use stop receipt', { skip: process.platform !== 'linux' }, () => {
  const run = runPythonCheck(
    'strict-supervisor-handoff-check',
    [fileURLToPath(new URL('./live/strict-supervisor-handoff-check.py', import.meta.url))],
    { maxBuffer: 16384 },
  );
  assert.match(run.stdout, /strict supervisor handoff checks passed/);
});

test('protected finalization keeps the exact fill owned until its stop is proved', {
  skip: process.platform !== 'linux',
}, () => {
  const check = fileURLToPath(new URL('./live/strict-namespace-finalization-check.py', import.meta.url));
  const run = runPythonCheck('strict-namespace-finalization-check', [check]);
  assert.match(run.stdout, /strict namespace finalization checks passed/);
});

test('the Python finalization producer maps a pinned stop and retained capture to the Node receipt schema', {
  skip: process.platform !== 'linux',
}, () => {
  const probe = fileURLToPath(new URL('./live/strict-graceful-stop-probe.py', import.meta.url));
  const script = String.raw`
import runpy
import sys
from types import SimpleNamespace

fixture = runpy.run_path(sys.argv[1])
producer = fixture["finalization_producer"]
lifecycle = fixture["load_lifecycle"]()
member = lifecycle.PinnedMember
pinned = lifecycle.PinnedNamespace("12345678-1234-4234-8234-123456789abc", "pid:[123]", 90, 80, 91, 3,
                                    ((member("init", 88, 92), 4), (member("worker", 89, 93), 5)))
proof = lifecycle.NamespaceStopProof(*pinned[:5], tuple(member for member, _ in pinned.member_handles))
fixture_handoff = fixture["runpy"].run_path(str(fixture["HERE"].parents[1] / "lib" / "strict-supervisor-handoff.py"))
producer.__globals__["runpy"] = SimpleNamespace(run_path=lambda _: fixture_handoff)
stop = fixture_handoff["StopHandoff"].stop_for_finalization
context = dict(projectId="project", sessionId="session", reviewRoundId="round")

def run(path, rc, boot, *, refusal=None, missing_proof=False, capture_version="a" * 64):
    events = []
    def request(ops, owned, start, deadline):
        assert owned is namespace and deadline == start + lifecycle.STOP_BOUND
        events.append("request")
        return dict(stopPath=path)
    def prove(owned, deadline, *, extra):
        assert owned is namespace and extra == (("wrapper", 3),)
        events.append("prove")
        return None if missing_proof else proof
    def wait(*, timeout):
        assert timeout == lifecycle.STOP_BOUND
        events.append("wait")
        return rc
    def retain(owned):
        assert owned is namespace
        events.append("retain")
        return capture_version
    namespace = dict(pinned=pinned, process=SimpleNamespace(pid=80, wait=wait))
    producer.__globals__["request_stop"] = request
    stop.__globals__["time"] = SimpleNamespace(monotonic=lambda: 10, monotonic_ns=lambda: 11_000_000_000,
                                               CLOCK_BOOTTIME=7, clock_gettime_ns=lambda kind: boot)
    lifecycle.prove_stopped = prove
    before_capture = ["request", "prove", "wait"]
    prepare = producer(lifecycle, namespace)
    try:
        result = prepare(context, 7, retain)
    except fixture_handoff["StopUnproven"] as error:
        assert error.args == (refusal,)
        assert events == (["request", "prove"] if missing_proof else
                          before_capture + (["retain"] if capture_version == "bad" else []))
    else:
        assert refusal is None and events == before_capture + ["retain"]
        print(result.decode("ascii"))
    recorded = events[:]
    try:
        prepare(context, 7, retain)
    except fixture_handoff["StopUnproven"] as error:
        assert error.args == ("stop-not-available",)
    else:
        raise AssertionError("stopped fixture generated a second request")
    assert events == recorded

run("graceful", 0, (1 << 53) - 1)
run("forced", 137, 1 << 53)
run("forced", -9, (1 << 63) - 1)
run("forced", 0, 1 << 63, refusal="stop-boot-time-unavailable")
run("graceful", -9, 20, refusal="finalization-wrapper-unavailable")
run("forced", -9, 20, refusal="namespace-proof-missing", missing_proof=True)
run("forced", -9, 20, refusal="finalization-capture-unavailable", capture_version="bad")
`;
  const run = runPythonCheck('strict-graceful-stop-probe', ['-c', script, probe]);
  const rows = run.stdout.trim().split('\n');
  const [normal, longUptime, signedLimit] = rows.map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.equal(JSON.stringify(normal), rows[0]);
  assert.equal(normal.format, 1);
  assert.equal(normal.operation, 'recordStopReceipt');
  const { receipt } = normal;
  assert.deepEqual(receipt.init, {pid: 88, startTime: '92'});
  assert.deepEqual(receipt.outer, {pid: 80, startTime: '91'});
  assert.deepEqual(receipt.provedMembersExited, ['init', 'worker']);
  assert.deepEqual(receipt.wrapperExit, {reaped: true, code: 0, signal: null});
  assert.equal(receipt.stopKind, 'finalization-graceful');
  assert.equal(receipt.provedAtBootNs, Number.MAX_SAFE_INTEGER);
  assert.equal(receipt.finalCaptureVersion, 'a'.repeat(64));
  assert.equal(parseStrictStopReceipt(receipt).generationSequence, 7);
  assert.deepEqual(longUptime.receipt.wrapperExit, {reaped: true, code: 137, signal: null});
  assert.equal(longUptime.receipt.provedAtBootNs, '9007199254740992');
  assert.equal(longUptime.receipt.stopKind, 'finalization-forced');
  assert.deepEqual(signedLimit.receipt.wrapperExit, {reaped: true, code: null, signal: 9});
  assert.equal(signedLimit.receipt.provedAtBootNs, '9223372036854775807');
});

test('owned terminal reports watchdog exit separately from a live response timeout', { skip: process.platform !== 'linux' }, () => {
  const probe = fileURLToPath(new URL('./live/strict-terminal-host-probe.py', import.meta.url));
  const script = `
from contextlib import contextmanager
import runpy
import select
import subprocess
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

fixture = runpy.run_path(sys.argv[1])
expect = fixture['expect_terminal']

@contextmanager
def open_probe_terminal(statement, *, started_at):
    owner = fixture['FixtureTerminal']()
    try:
        owner.started_at = started_at
        owner.process = subprocess.Popen([sys.executable, '-I', '-c', statement], stdin=subprocess.PIPE)
        try:
            yield owner
        finally:
            if not owner.process.stdin.closed:
                owner.process.stdin.close()
            if owner.process.poll() is None:
                owner.process.terminate()
            owner.process.wait(timeout=10)
    finally:
        owner.close()

with open_probe_terminal('import sys; sys.stdin.read(1); raise SystemExit(3)', started_at=time.monotonic()) as owner:
    calls = []
    closed = {'done': False}

    def release_and_select(rlist, wlist, xlist, timeout):
        assert owner.master in rlist and len(rlist) == 2
        calls.append(True)
        if not closed['done']:
            owner.process.stdin.close()
            closed['done'] = True
        return select.select(rlist, wlist, xlist, timeout)

    with patch.dict(expect.__globals__, TIMEOUT=30, select=SimpleNamespace(select=release_and_select)):
        try:
            expect(owner.master, b'expected status', terminal=owner, phase='post-restart-status')
        except fixture['TerminalReadFailure'] as refusal:
            assert calls == [True]
            assert str(refusal) == 'terminal-watchdog-expired' and refusal.status == 3, str(refusal)
            assert refusal.phase == 'post-restart-status' and refusal.age_ms >= 0
        else:
            raise AssertionError('read unexpectedly succeeded')

with open_probe_terminal('import sys; sys.stdin.read(1)', started_at=10.0) as owner:
    ticks = iter((10.0, 10.0, 11.5))
    select_calls = []

    def fake_select(rlist, wlist, xlist, timeout):
        assert owner.master in rlist and len(rlist) == 2 and timeout == 1.0
        select_calls.append(timeout)
        return ([], [], [])

    with patch.dict(
        expect.__globals__,
        TIMEOUT=1,
        time=SimpleNamespace(monotonic=lambda: next(ticks)),
        select=SimpleNamespace(select=fake_select),
    ):
        try:
            expect(owner.master, b'expected status', terminal=owner, phase='post-restart-status')
        except fixture['TerminalReadFailure'] as refusal:
            assert select_calls == [1.0]
            assert str(refusal) == 'terminal-response-timeout' and refusal.status is None, str(refusal)
            assert refusal.phase == 'post-restart-status' and refusal.age_ms == 1500
        else:
            raise AssertionError('read unexpectedly succeeded')
`;
  runPythonCheck('strict-terminal-host-probe', ['-c', script, probe]);
});

test('desktop isolation requires both the owned denial and an added kernel filter', { skip: process.platform !== 'linux' }, () => {
  const probe = fileURLToPath(new URL('./live/strict-lifecycle-fault-probe.py', import.meta.url));
  const script = `
import runpy
import sys

verified = runpy.run_path(sys.argv[1])['desktop_policy_verified']
assert verified('vsock-denied', 2, 1)
assert not verified('vsock-denied', 1, 1)
assert not verified('vsock-denied', 0, 1)
assert not verified(None, 2, 1)
assert not verified('socket-created', 2, 1)
`;
  runPythonCheck('strict-lifecycle-fault-probe', ['-c', script, probe]);
});
