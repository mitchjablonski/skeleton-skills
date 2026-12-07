"""Deterministic checks for the supervisor stop and restart boundary."""
from pathlib import Path
import json
import runpy
from subprocess import TimeoutExpired
import sys
from types import SimpleNamespace
from unittest.mock import patch

handoff = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'lib' /
                             'strict-supervisor-handoff.py'))
StopHandoff = handoff['StopHandoff']
StopUnproven = handoff['StopUnproven']
handoff_globals = StopHandoff.stop.__globals__
clock = SimpleNamespace(now=0, boot_available=True, boot_delay=0)


def boot_time_ns(clock_id):
    assert clock_id == 7
    if not clock.boot_available:
        raise OSError('boot clock unavailable')
    clock.now += clock.boot_delay
    return (clock.now + 25) * 1_000_000_000


handoff_time = SimpleNamespace(
    monotonic=lambda: clock.now, monotonic_ns=lambda: clock.now * 1_000_000_000,
    CLOCK_BOOTTIME=7, clock_gettime_ns=boot_time_ns)
handoff_globals['time'] = handoff_time


class Wrapper:
    def __init__(self, events, times_out, wait_seconds, returncode=0):
        self.events = events
        self.times_out = times_out
        self.wait_seconds = wait_seconds
        self.returncode = returncode

    def wait(self, *, timeout):
        self.events.append(('wait', timeout))
        if self.times_out:
            raise TimeoutExpired('fake-wrapper', timeout)
        clock.now += self.wait_seconds
        return self.returncode


def expect_unproven(action, reason=None):
    try:
        action()
    except StopUnproven as error:
        if reason is not None:
            assert error.args == (reason,)
        return
    raise AssertionError('unproven stop was accepted')


def setup(*, proved=True, times_out=False, wait_seconds=1, returncode=0):
    clock.now = 100
    clock.boot_available = True
    clock.boot_delay = 0
    namespace = SimpleNamespace(label='owned')
    proof = SimpleNamespace(result=proved)
    events = []

    def terminate(candidate):
        assert candidate is namespace
        events.append('terminate')
        clock.now += 3

    def prove(candidate, deadline):
        assert candidate is namespace
        events.append(('prove', deadline))
        clock.now += 5
        return proof.result

    gate = StopHandoff(terminate, prove, 30)
    gate.own(namespace, Wrapper(events, times_out, wait_seconds, returncode))
    return gate, namespace, events, proof


def check_finalization_stop():
    def request_stop(candidate, started, deadline):
        assert candidate is namespace
        events.append(('planned', started, deadline))
        clock.now += 3
        return stop_path

    # The wrapper status alone cannot distinguish the observed paths.
    for stop_path, returncode in (('graceful', 0), ('forced', 0), ('forced', -15), ('forced', 137)):
        gate, namespace, events, _ = setup(returncode=returncode)
        expect_unproven(lambda: gate.stop_for_finalization(object(), request_stop), 'stop-not-available')
        assert events == []
        observation = gate.stop_for_finalization(namespace, request_stop)
        assert events == [('planned', 100, 130), ('prove', 130), ('wait', 22)]
        assert observation.namespace is namespace
        assert observation.wrapper_returncode == returncode
        assert observation.proved_at == 109_000_000_000
        assert observation.proved_at_boot_ns == 134_000_000_000
        assert observation.stop_kind == f'finalization-{stop_path}'
        assert gate._owned[id(namespace)].receipt is None
        assert not gate.consume_restart(namespace, observation, observation.proved_at + 1)
        expect_unproven(lambda: gate.stop_for_finalization(namespace, request_stop), 'stop-not-available')
        expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')

    for stop_path in (None, True, 'unknown', 'Graceful', 'FORCED'):
        gate, namespace, events, _ = setup()
        expect_unproven(lambda: gate.stop_for_finalization(namespace, request_stop), 'stop-disposition-unproven')
        assert events == [('planned', 100, 130), ('prove', 130), ('wait', 22)]
        owned = gate._owned[id(namespace)]
        assert owned.receipt is None and owned.finalization_observation is None
        expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')

    for stop_path in ('graceful', 'forced', 'unknown'):
        gate, namespace, events, _ = setup()
        receipt = gate.stop_planned(namespace, request_stop)
        assert gate.consume_restart(namespace, receipt, receipt.proved_at + 1)

    stop_path = 'graceful'
    cases = [({'proved': False}, 'namespace-proof-missing'),
             ({'proved': 1}, 'namespace-proof-missing'),
             ({'times_out': True}, 'wrapper-wait-unproven'),
             ({'wait_seconds': 23}, 'stop-proof-late'),
             ({'returncode': True}, 'wrapper-exit-unproven')]
    for options, reason in cases:
        gate, namespace, events, _ = setup(**options)
        expect_unproven(lambda: gate.stop_for_finalization(namespace, request_stop), reason)
        if reason == 'namespace-proof-missing':
            assert events == [('planned', 100, 130), ('prove', 130)]
        expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')

    def check_clock_refusal(reason, configure):
        nonlocal namespace, events
        gate, namespace, events, _ = setup()
        try:
            configure()
            expect_unproven(lambda: gate.stop_for_finalization(namespace, request_stop), reason)
        finally:
            handoff_globals['time'] = handoff_time
            handoff_time.clock_gettime_ns = boot_time_ns
        assert events == [('planned', 100, 130), ('prove', 130), ('wait', 22)]
        owned = gate._owned[id(namespace)]
        assert owned.receipt is None and owned.finalization_observation is None

    check_clock_refusal('stop-boot-time-unavailable', lambda: setattr(clock, 'boot_available', False))
    no_boot_clock = SimpleNamespace(monotonic=handoff_time.monotonic, monotonic_ns=handoff_time.monotonic_ns,
                                    clock_gettime_ns=boot_time_ns)
    check_clock_refusal('stop-boot-time-unavailable', lambda: handoff_globals.update(time=no_boot_clock))
    for invalid in (0, -1, True, 1.5):
        check_clock_refusal('stop-boot-time-unavailable',
                            lambda: setattr(handoff_time, 'clock_gettime_ns', lambda _: invalid))
    check_clock_refusal('stop-proof-late', lambda: setattr(clock, 'boot_delay', 22))


def check_finalization_capture_binding():
    gate, namespace, events, _ = setup()
    other = SimpleNamespace(label='other')
    gate.own(other, Wrapper([], False, 1))
    observation = gate.stop_for_finalization(namespace, lambda *_: 'graceful')
    capture_version = 'a' * 64

    def retain_capture(candidate):
        assert candidate is namespace
        events.append('retain')
        expect_unproven(lambda: gate.bind_finalization_capture(namespace, observation, lambda _: capture_version),
                        'finalization-observation-unavailable')
        return capture_version

    expect_unproven(lambda: gate.bind_finalization_capture(object(), observation, retain_capture),
                    'finalization-observation-unavailable')
    expect_unproven(lambda: gate.bind_finalization_capture(other, observation, retain_capture),
                    'finalization-observation-unavailable')
    expect_unproven(lambda: gate.bind_finalization_capture(other, None, retain_capture),
                    'finalization-observation-unavailable')
    expect_unproven(lambda: gate.bind_finalization_capture(namespace, None, retain_capture),
                    'finalization-observation-unavailable')
    copied = type(observation)(namespace, observation.proved_at, observation.wrapper_returncode,
                               observation.proved_at_boot_ns, observation.stop_kind)
    expect_unproven(lambda: gate.bind_finalization_capture(namespace, copied, retain_capture),
                    'finalization-observation-unavailable')
    assert events == [('prove', 130), ('wait', 25)]
    prepared = gate.bind_finalization_capture(namespace, observation, retain_capture)
    assert prepared.stop is observation
    assert prepared.capture_version == capture_version
    assert events == [('prove', 130), ('wait', 25), 'retain']
    assert gate._owned[id(namespace)].receipt is None
    assert not gate.consume_restart(namespace, prepared, observation.proved_at + 1)
    expect_unproven(lambda: gate.bind_finalization_capture(namespace, observation, retain_capture),
                    'finalization-observation-unavailable')
    expect_unproven(lambda: gate.bind_finalization_capture(namespace, None, retain_capture),
                    'finalization-observation-unavailable')
    assert events.count('retain') == 1

    for invalid in (None, True, '', 'A' * 64, 'a' * 63, 'a' * 65, 'x' + 'a' * 64, 'a' * 64 + '\n'):
        gate, namespace, _, _ = setup()
        observation = gate.stop_for_finalization(namespace, lambda *_: 'graceful')
        expect_unproven(lambda: gate.bind_finalization_capture(namespace, observation, lambda _: invalid),
                        'finalization-capture-unavailable')
        expect_unproven(lambda: gate.bind_finalization_capture(namespace, observation, retain_capture),
                        'finalization-observation-unavailable')

    gate, namespace, _, _ = setup()
    observation = gate.stop_for_finalization(namespace, lambda *_: 'graceful')

    def interrupted(_):
        raise OSError('private capture interrupted')

    try:
        gate.bind_finalization_capture(namespace, observation, interrupted)
    except OSError as error:
        assert error.args == ('private capture interrupted',)
    else:
        raise AssertionError('interrupted final capture returned an observation')
    expect_unproven(lambda: gate.bind_finalization_capture(namespace, observation, retain_capture),
                    'finalization-observation-unavailable')


def check_record_finalization():
    enrollment = handoff['FinalizationEnrollment']('/trusted/node', '/private/stop',
                                                   'project', 'session', 'round', 3)
    member_type = handoff['FinalizationMember']
    members = (member_type('init', 41, 102), member_type('worker', 42, 103))
    valid_reply = dict(kind='recorded', generationSequence=3, finalCaptureVersion='a' * 64,
                       stopEvidenceVersion='b' * 64)

    def run(*, closed=True, valid_proof=True, reply=valid_reply, refusal=None):
        clock.now = 100
        clock.boot_available = True
        clock.boot_delay = 0
        events = []
        namespace = object()
        wrapper = Wrapper(events, False, 1)
        wrapper.pid = 40
        def terminate(candidate):
            assert candidate is namespace
            events.append('fault-stop')

        def prove_fault(candidate, deadline):
            assert candidate is namespace and deadline == 130
            events.append('prove-fault-stop')
            return True

        gate = StopHandoff(terminate, prove_fault, 30)
        gate.own(namespace, wrapper, finalization=enrollment)

        def close(candidate):
            assert candidate is namespace
            events.append('close')
            return closed

        def request(candidate, started, deadline):
            assert candidate is namespace and (started, deadline) == (100, 130)
            events.append('request')
            return 'graceful'

        def prove(candidate, deadline):
            assert candidate is namespace and deadline == 130
            events.append('prove')
            return handoff['FinalizationProof'](candidate if valid_proof else object(),
                                                '12345678-1234-4234-8234-123456789abc',
                                                'pid:[123]', 100, 40, 101, members)

        def retain(candidate):
            assert candidate is namespace
            events.append('retain')
            return 'a' * 64

        def writer(writer_enrollment, binding, request_bytes):
            assert writer_enrollment is enrollment
            assert binding['expectedGenerationSequence'] == 3 and binding['expectedFinalCaptureVersion'] == 'a' * 64
            record = json.loads(request_bytes)['receipt']
            assert record['generationSequence'] == 3 and record['finalCaptureVersion'] == 'a' * 64
            assert record['provedMembersExited'] == ['init', 'worker']
            events.append('writer')
            return json.dumps(reply, separators=(',', ':'))

        def record():
            return gate.record_finalization(namespace, close_admissions=close, request_stop=request,
                                            prove_stopped=prove, retain_capture=retain)

        with patch.dict(handoff_globals, _writer_reply=writer):
            if refusal:
                expect_unproven(record, refusal)
            else:
                assert record() == valid_reply
            expect_unproven(record, 'finalization-enrollment-unavailable')
        assert gate._owned[id(namespace)].receipt is None
        return events

    completed = ['close', 'request', 'prove', ('wait', 30), 'retain', 'writer']
    assert run() == completed
    assert run(closed=False, refusal='finalization-admissions-unavailable') == [
        'close', 'fault-stop', 'prove-fault-stop', ('wait', 30)
    ]
    assert run(valid_proof=False, refusal='namespace-proof-missing') == ['close', 'request', 'prove']
    assert run(reply={**valid_reply, 'generationSequence': 4}, refusal='stop-writer-unavailable') == completed


def check_duplicate_registration():
    clock.now = 100
    namespace = SimpleNamespace(label='owned')
    events = []

    def terminate(candidate):
        assert candidate is namespace
        events.append('terminate')
        clock.now += 3

    def prove(candidate, deadline):
        assert candidate is namespace
        events.append(('prove', deadline))
        clock.now += 5
        return True

    gate = StopHandoff(terminate, prove, 30)
    wrapper = Wrapper(events, False, 1)
    gate.own(namespace, wrapper)

    expect_unproven(lambda: gate.own(namespace, wrapper), 'namespace-already-owned')
    expect_unproven(lambda: gate.own(namespace, Wrapper(events, True, 99)),
                    'namespace-already-owned')
    assert events == []

    second = SimpleNamespace(label='second')
    expect_unproven(lambda: gate.own(second, wrapper), 'namespace-already-owned')
    assert events == []
    expect_unproven(lambda: gate.stop(second), 'stop-not-available')
    assert events == []

    receipt = gate.stop(namespace)
    assert events == ['terminate', ('prove', 130), ('wait', 22)]
    assert gate.consume_restart(namespace, receipt, receipt.proved_at + 1)


def check_invalid_bounds_and_deadlines():
    calls = []
    for bad_bound in (0, -1, True, float('nan'), float('inf'), '30'):
        expect_unproven(
            lambda bound=bad_bound: StopHandoff(
                lambda *_: calls.append('terminate'),
                lambda *_: calls.append('prove'),
                bound,
            ),
            'stop-bound-invalid',
        )
    assert calls == []

    for bad_deadline in (True, float('nan'), float('inf'), '100'):
        gate, namespace, events, _ = setup()
        expect_unproven(lambda deadline=bad_deadline: gate.confirm(namespace, deadline),
                        'stop-deadline-unavailable')
        assert events == []
        expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')
        expect_unproven(lambda: gate.confirm(namespace, 120), 'stop-not-available')
        assert events == []

        gate, namespace, events, _ = setup()
        expect_unproven(lambda deadline=bad_deadline: gate.stop_fault(namespace, deadline),
                        'stop-deadline-unavailable')
        assert events == ['terminate']
        assert not gate.consume_restart(namespace, None, 120_000_000_000)
        expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')
        assert events == ['terminate']

    gate, namespace, events, _ = setup()
    assert gate.stop_fault(namespace, 1000) is None
    assert events == ['terminate', ('prove', 130), ('wait', 22)]
    assert not gate.consume_restart(namespace, None, 120_000_000_000)


def check_failure_latching_and_consume_types():
    clock.now = 100
    namespace = SimpleNamespace(label='owned')
    events = []

    def failing_terminate(candidate):
        assert candidate is namespace
        events.append('terminate')
        raise RuntimeError('terminate-failed')

    gate = StopHandoff(failing_terminate, lambda *_: True, 30)
    gate.own(namespace, Wrapper(events, False, 1))
    try:
        gate.stop(namespace)
    except RuntimeError as error:
        assert str(error) == 'terminate-failed'
    else:
        raise AssertionError('expected RuntimeError from terminate')
    assert events == ['terminate']
    expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')
    assert events == ['terminate']

    gate, namespace, events, _ = setup()

    def failing_planned(candidate, started, deadline):
        assert candidate is namespace
        events.append(('planned', started, deadline))
        raise RuntimeError('request-stop-failed')

    try:
        gate.stop_planned(namespace, failing_planned)
    except RuntimeError as error:
        assert str(error) == 'request-stop-failed'
    else:
        raise AssertionError('expected RuntimeError from request_stop')
    assert events == [('planned', 100, 130)]
    expect_unproven(lambda: gate.stop(namespace), 'stop-not-available')
    assert events == [('planned', 100, 130)]

    gate, namespace, events, _ = setup()
    receipt = gate.stop(namespace)
    assert not gate.consume_restart(namespace, receipt, True)
    assert not gate.consume_restart(namespace, receipt, float(receipt.proved_at + 1))
    assert gate.consume_restart(namespace, receipt, receipt.proved_at + 1)
    assert not gate.consume_restart(namespace, receipt, receipt.proved_at + 1)

    clock.now = 0
    namespace = SimpleNamespace(label='zero-clock')
    events = []

    def zero_terminate(candidate):
        assert candidate is namespace
        events.append('terminate')

    def zero_prove(candidate, deadline):
        assert candidate is namespace
        events.append(('prove', deadline))
        return True

    gate = StopHandoff(zero_terminate, zero_prove, 30)
    gate.own(namespace, Wrapper(events, False, 0))
    receipt = gate.stop(namespace)
    assert events == ['terminate', ('prove', 30), ('wait', 30)]
    assert receipt.proved_at == 0
    assert not gate.consume_restart(namespace, receipt, True)
    assert not gate.consume_restart(namespace, receipt, 1.0)
    assert gate.consume_restart(namespace, receipt, 1)
    assert not gate.consume_restart(namespace, receipt, 1)


def check():
    gate, namespace, events, _ = setup()
    wrong_namespace = SimpleNamespace(label='owned')
    assert wrong_namespace == namespace and wrong_namespace is not namespace
    expect_unproven(lambda: gate.stop(wrong_namespace))
    assert events == []

    receipt = gate.stop(namespace)
    stopped = ['terminate', ('prove', 130), ('wait', 22)]
    assert events == stopped
    assert receipt.proved_at == 109_000_000_000
    after_proof = receipt.proved_at + 1
    assert not gate.consume_restart(namespace, receipt, receipt.proved_at - 1)
    assert not gate.consume_restart(namespace, receipt, receipt.proved_at)
    assert not gate.consume_restart(wrong_namespace, receipt, after_proof)
    foreign_gate, foreign_namespace, _, _ = setup()
    foreign_receipt = foreign_gate.stop(foreign_namespace)
    assert not gate.consume_restart(namespace, foreign_receipt, after_proof)
    forged = SimpleNamespace(proved_at=receipt.proved_at)
    assert not gate.consume_restart(namespace, forged, after_proof)
    assert gate.consume_restart(namespace, receipt, after_proof)
    assert not gate.consume_restart(namespace, receipt, after_proof)
    expect_unproven(lambda: gate.stop(namespace))
    assert events == stopped

    gate, namespace, events, _ = setup()
    deadline = 110
    expect_unproven(lambda: gate.confirm(wrong_namespace, deadline))
    assert events == []
    receipt = gate.confirm(namespace, deadline)
    assert events == [('prove', deadline), ('wait', 5)]
    assert gate.consume_restart(namespace, receipt, receipt.proved_at + 1)

    gate, namespace, events, _ = setup()
    receipt = gate.confirm(namespace, 1000)
    assert events == [('prove', 130), ('wait', 25)]
    assert gate.consume_restart(namespace, receipt, receipt.proved_at + 1)

    gate, namespace, events, _ = setup(wait_seconds=30)
    expect_unproven(lambda: gate.confirm(namespace, 1000))
    assert events == [('prove', 130), ('wait', 25)]
    expect_unproven(lambda: gate.confirm(namespace, 1100))

    gate, namespace, events, _ = setup()
    expect_unproven(lambda: gate.confirm(namespace, 104))
    assert events == [('prove', 104)]

    gate, namespace, events, _ = setup()
    expect_unproven(lambda: gate.confirm(namespace, 99))
    expect_unproven(lambda: gate.stop(namespace))
    assert events == []

    for proved in (False, 1):
        gate, namespace, events, proof = setup(proved=proved)
        expect_unproven(lambda: gate.stop(namespace))
        assert events == stopped[:2]
        proof.result = True
        expect_unproven(lambda: gate.stop(namespace))
        expect_unproven(lambda: gate.confirm(namespace, 140))
        assert events == stopped[:2]

    gate, namespace, events, _ = setup(times_out=True)
    expect_unproven(lambda: gate.stop(namespace))
    assert events == stopped
    expect_unproven(lambda: gate.stop(namespace))
    assert events == stopped

    def planned(candidate, started, deadline):
        assert candidate is namespace
        events.append(('planned', started, deadline))
        clock.now += delay

    gate, namespace, events, _ = setup()
    delay = 12
    receipt = gate.stop_planned(namespace, planned)
    assert events == [('planned', 100, 130), ('prove', 130), ('wait', 13)]
    assert gate.consume_restart(namespace, receipt, receipt.proved_at + 1)
    assert not gate.consume_restart(namespace, receipt, receipt.proved_at + 1)

    gate, namespace, events, _ = setup()
    delay = 30
    expect_unproven(lambda: gate.stop_planned(namespace, planned))
    expect_unproven(lambda: gate.stop(namespace))
    expect_unproven(lambda: gate.confirm(namespace, 200))
    assert events == [('planned', 100, 130)]

    gate, namespace, events, _ = setup()
    expect_unproven(lambda: gate.stop_fault(wrong_namespace, 115))
    assert events == []
    assert gate.stop_fault(namespace, 115) is None
    assert events == ['terminate', ('prove', 115), ('wait', 7)]
    assert gate._owned[id(namespace)].receipt is None
    assert not gate.consume_restart(namespace, None, 120_000_000_000)
    expect_unproven(lambda: gate.confirm(namespace, 125))

    gate, namespace, events, _ = setup()
    expect_unproven(lambda: gate.stop_fault(namespace, 99))
    assert events == ['terminate']  # An expired proof budget still issues the physical stop.
    expect_unproven(lambda: gate.stop(namespace))

    check_duplicate_registration()
    check_invalid_bounds_and_deadlines()
    check_failure_latching_and_consume_types()
    check_finalization_stop()
    check_finalization_capture_binding()
    check_record_finalization()

    print('strict supervisor handoff checks passed')


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    check()
