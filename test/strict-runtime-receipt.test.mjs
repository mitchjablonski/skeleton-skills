import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseStrictStopReceipt} from '../lib/strict-stop-receipt-store.mjs';
test('runtime receipt schema and fingerprint self-test', {skip:process.platform!=='linux'},()=>{
 const run=spawnSync('/usr/bin/python3',['-I',fileURLToPath(new URL('./live/strict-runtime-receipt.py',import.meta.url)),'--self-test'],{encoding:'utf8',timeout:10000,maxBuffer:16384,env:{}});
 assert.equal(run.status,0,run.error?.message??run.stderr);
 assert.match(run.stdout,/strict-runtime-receipt self-test passed/);
});

test('runtime selection refuses changed or unavailable observations', {skip:process.platform!=='linux'},()=>{
 const run=spawnSync('/usr/bin/python3',['-I',fileURLToPath(new URL('./live/strict-runtime-selection.py',import.meta.url)),'--self-test'],{encoding:'utf8',timeout:10000,maxBuffer:16384,env:{}});
 assert.equal(run.status,0,run.error?.message??run.stderr);
 assert.match(run.stdout,/strict-runtime-selection self-test passed/);
});

test('host launch admission binds and consumes ready state before spawning', {skip:process.platform!=='linux'},()=>{
 const run=spawnSync('/usr/bin/python3',['-I',fileURLToPath(new URL('./live/strict-launch-admission-check.py',import.meta.url))],{encoding:'utf8',timeout:10000,maxBuffer:16384,env:{}});
 assert.equal(run.status,0,run.error?.message??run.stderr);
 assert.match(run.stdout,/strict launch admission checks passed/);
});

test('supervisor handoff requires an exact, fresh, one-use stop receipt', {skip:process.platform!=='linux'},()=>{
 const run=spawnSync('/usr/bin/python3',['-I',fileURLToPath(new URL('./live/strict-supervisor-handoff-check.py',import.meta.url))],{encoding:'utf8',timeout:10000,maxBuffer:16384,env:{}});
 assert.equal(run.status,0,run.error?.message??run.stderr);
 assert.match(run.stdout,/strict supervisor handoff checks passed/);
});

test('protected finalization keeps the exact fill owned until its stop is proved', {
  skip: process.platform !== 'linux',
}, () => {
  const check = fileURLToPath(new URL('./live/strict-namespace-finalization-check.py', import.meta.url));
  const run = spawnSync('/usr/bin/python3', ['-I', check], { encoding: 'utf8', timeout: 10000, env: {} });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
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
  const run = spawnSync('/usr/bin/python3', ['-I', '-c', script, probe], {encoding: 'utf8', timeout: 10000});
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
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
import runpy
import subprocess
import sys
import time

fixture = runpy.run_path(sys.argv[1])
expect = fixture['expect_terminal']
expect.__globals__['TIMEOUT'] = 1

for statement, expected, status in (
    ('import time; time.sleep(0.1); raise SystemExit(3)', 'terminal-watchdog-expired', 3),
    ('import time; time.sleep(8)', 'terminal-response-timeout', None),
):
    owner = fixture['FixtureTerminal']()
    try:
        owner.started_at = time.monotonic()
        owner.process = subprocess.Popen([sys.executable, '-I', '-c', statement])
        try:
            expect(owner.master, b'expected status', terminal=owner, phase='post-restart-status')
        except fixture['TerminalReadFailure'] as refusal:
            assert str(refusal) == expected and refusal.status == status, str(refusal)
            assert refusal.phase == 'post-restart-status' and refusal.age_ms >= 0
        else:
            raise AssertionError('read unexpectedly succeeded')
        finally:
            if owner.process.poll() is None:
                owner.process.terminate()
            owner.process.wait(timeout=2)
    finally:
        owner.close()
`;
  const run = spawnSync('/usr/bin/python3', ['-I', '-c', script, probe], { encoding: 'utf8', timeout: 5000, env: {} });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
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
  const run = spawnSync('/usr/bin/python3', ['-I', '-c', script, probe], { encoding: 'utf8', timeout: 5000, env: {} });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
});
