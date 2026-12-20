"""Deterministic checks for the supervisor stop and restart boundary."""
from pathlib import Path
from contextlib import ExitStack
from hashlib import sha256
import json
import os
import runpy
import socket as real_socket
import subprocess
from subprocess import TimeoutExpired
import sys
import tempfile
import time as real_time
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
        return error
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
    assert not gate.stop_outcome_unknown()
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
        assert gate.stop_outcome_unknown() and not gate.receipt_outcome_unknown()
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
        assert gate.stop_refusal(error)['code'] == 'store-outcome-unknown'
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

    def run(*, closed=True, request_fails=False, stop_path='graceful', valid_proof=True,
            fault_proof_available=False, reply=valid_reply, refusal=None, context_refusal=None):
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
            if request_fails:
                raise StopUnproven('planned-stop-request-failed')
            return stop_path

        def prove(candidate, deadline):
            assert candidate is namespace and deadline == 130
            events.append('prove')
            exact = valid_proof or (fault_proof_available and 'fault-stop' in events)
            return handoff['FinalizationProof'](candidate if exact else object(),
                                                '12345678-1234-4234-8234-123456789abc',
                                                'pid:[123]', 100, 40, 101, members)

        def retain(candidate):
            assert candidate is namespace
            events.append('retain')
            return 'a' * 64

        retained = []

        def custody(candidate, data):
            assert candidate is enrollment and type(data) is bytes
            assert gate.stop_outcome_unknown() and not gate.receipt_outcome_unknown()
            retained.append(data)
            events.append('custody')
            return True

        def writer(writer_enrollment, binding, request_bytes, *, before_send):
            assert retained == [request_bytes] and retained[0] is request_bytes
            assert gate.stop_outcome_unknown() and not gate.receipt_outcome_unknown()
            assert writer_enrollment is enrollment
            assert binding['expectedGenerationSequence'] == 3 and binding['expectedFinalCaptureVersion'] == 'a' * 64
            record = json.loads(request_bytes)['receipt']
            assert record['generationSequence'] == 3 and record['finalCaptureVersion'] == 'a' * 64
            assert record['provedMembersExited'] == ['init', 'worker']
            events.append('writer')
            before_send()
            assert gate.receipt_outcome_unknown()
            return json.dumps(reply, separators=(',', ':'))

        def record():
            return gate.record_finalization(namespace, close_admissions=close, request_stop=request,
                                            prove_stopped=prove, retain_capture=retain, retain_request=custody)

        with patch.dict(handoff_globals, _writer_reply=writer):
            if refusal:
                exc = expect_unproven(record, refusal)
                if context_refusal is not None:
                    assert type(exc.__context__) is StopUnproven and str(exc.__context__) == context_refusal
            else:
                assert context_refusal is None
                assert record() == valid_reply
            expect_unproven(record, 'finalization-enrollment-unavailable')
        assert gate._owned[id(namespace)].receipt is None
        assert gate.stop_proved(namespace) == (('wait', 30) in events)
        assert gate.receipt_outcome_unknown() is ('writer' in events and refusal is not None)
        assert gate.stop_outcome_unknown() is (not closed or gate.receipt_outcome_unknown())
        expect_unproven(lambda: gate.stop_planned(namespace, request), 'stop-not-available')
        return events

    completed = ['close', 'request', 'prove', ('wait', 30), 'retain', 'custody', 'writer']
    assert run() == completed
    assert run(closed=False, refusal='finalization-admissions-unavailable') == [
        'close', 'fault-stop', 'prove-fault-stop', ('wait', 30)
    ]
    assert run(request_fails=True, refusal='planned-stop-request-failed') == [
        'close', 'request', 'fault-stop', 'prove', ('wait', 30)
    ]
    failed_proof = ['close', 'request', 'prove', 'fault-stop', 'prove']
    assert run(valid_proof=False, refusal='namespace-proof-missing') == failed_proof
    assert run(valid_proof=False, fault_proof_available=True, refusal='namespace-proof-missing') == (
        failed_proof + [('wait', 30)]
    )
    assert run(stop_path='unknown', refusal='stop-disposition-unproven') == [
        'close', 'request', 'prove', ('wait', 30)
    ]
    assert run(request_fails=True, valid_proof=False, refusal='namespace-proof-missing',
               context_refusal='planned-stop-request-failed') == [
        'close', 'request', 'fault-stop', 'prove'
    ]
    assert run(reply={**valid_reply, 'generationSequence': 4}, refusal='stop-writer-unavailable') == completed


def check_record_finalization_edge_guards():
    enrollment = handoff['FinalizationEnrollment']('/trusted/node', '/private/stop',
                                                   'project', 'session', 'round', 3)
    member_type = handoff['FinalizationMember']
    proof_type = handoff['FinalizationProof']
    default_members = (member_type('init', 41, 102), member_type('worker', 42, 103))
    valid_reply = dict(kind='recorded', generationSequence=3, finalCaptureVersion='a' * 64,
                       stopEvidenceVersion='b' * 64)

    class ProofSubclass(proof_type):
        pass

    def run(*, stop_path='graceful', returncode=0, outer_pid=40, proof_factory=None,
            members=default_members, refusal=None):
        clock.now = 100
        clock.boot_available = True
        clock.boot_delay = 0
        events = []
        namespace = object()
        wrapper = Wrapper(events, False, 1, returncode=returncode)
        wrapper.pid = 40
        gate = StopHandoff(lambda _: None, lambda *_: False, 30)
        gate.own(namespace, wrapper, finalization=enrollment)

        def close(candidate):
            assert candidate is namespace
            events.append('close')
            return True

        def request(candidate, started, deadline):
            assert candidate is namespace and (started, deadline) == (100, 130)
            events.append('request')
            return stop_path

        def prove(candidate, deadline):
            assert candidate is namespace and deadline == 130
            events.append('prove')
            if proof_factory is not None:
                return proof_factory(candidate, members)
            return proof_type(candidate, '12345678-1234-4234-8234-123456789abc',
                              'pid:[123]', 100, outer_pid, 101, members)

        def retain(candidate):
            assert candidate is namespace
            events.append('retain')
            return 'a' * 64

        def writer(writer_enrollment, binding, request_bytes, *, before_send):
            assert writer_enrollment is enrollment
            assert binding['expectedGenerationSequence'] == 3 and binding['expectedFinalCaptureVersion'] == 'a' * 64
            record = json.loads(request_bytes)['receipt']
            expected_exit = dict(reaped=True,
                                 code=returncode if returncode >= 0 else None,
                                 signal=-returncode if returncode < 0 else None)
            assert record['wrapperExit'] == expected_exit
            events.append('writer')
            before_send()
            return json.dumps(valid_reply, separators=(',', ':'))

        def custody(candidate, data):
            assert candidate is enrollment and type(data) is bytes
            events.append('custody')
            return True

        def record():
            return gate.record_finalization(namespace, close_admissions=close, request_stop=request,
                                            prove_stopped=prove, retain_capture=retain, retain_request=custody)

        with patch.dict(handoff_globals, _writer_reply=writer):
            if refusal:
                expect_unproven(record, refusal)
            else:
                assert record() == valid_reply
            expect_unproven(record, 'finalization-enrollment-unavailable')
        assert gate._owned[id(namespace)].receipt is None
        return events

    # F5: mismatched outer_pid refuses before wrapper wait, retain_capture, or _writer_reply.
    rejected_proof = ['close', 'request', 'prove', 'prove']
    assert run(outer_pid=41, refusal='namespace-proof-missing') == rejected_proof

    # F6: strict type(proof) is FinalizationProof rejects subclass and duck-typed SimpleNamespace.
    assert run(
        proof_factory=lambda candidate, members: ProofSubclass(
            candidate, '12345678-1234-4234-8234-123456789abc', 'pid:[123]', 100, 40, 101, members),
        refusal='namespace-proof-missing',
    ) == rejected_proof
    assert run(
        proof_factory=lambda candidate, members: SimpleNamespace(
            namespace=candidate,
            boot_id='12345678-1234-4234-8234-123456789abc',
            pid_namespace='pid:[123]',
            since_ticks=100,
            outer_pid=40,
            outer_start_ticks=101,
            exited_members=members,
        ),
        refusal='namespace-proof-missing',
    ) == rejected_proof

    # F18: wrapper status boundaries for forced and graceful stops.
    completed = ['close', 'request', 'prove', ('wait', 30), 'retain', 'custody', 'writer']
    before_retain = ['close', 'request', 'prove', ('wait', 30)]
    for stop_path, returncode in (('forced', -64), ('forced', 255), ('graceful', 0)):
        assert run(stop_path=stop_path, returncode=returncode) == completed
    for stop_path, returncode in (('forced', -65), ('forced', 256), ('graceful', 1), ('graceful', -15)):
        assert run(stop_path=stop_path, returncode=returncode,
                   refusal='finalization-wrapper-unavailable') == before_retain

    # F19: oversized serialized request (> 41 * 1024) refuses before calling _writer_reply.
    oversized_members = (member_type('init', 41, 102),) + tuple(
        member_type('worker', 1000 + i, 2000 + i) for i in range(1000)
    )
    assert run(members=oversized_members, refusal='stop-writer-unavailable') == [
        'close', 'request', 'prove', ('wait', 30), 'retain'
    ]

    # F28: exited_members must include both init and worker before retain_capture.
    assert run(members=(member_type('worker', 42, 103),),
               refusal='namespace-proof-missing') == before_retain
    assert run(members=(member_type('init', 41, 102),),
               refusal='namespace-proof-missing') == before_retain


def check_unacknowledged_write():
    # The worker saves exactly the request and exits successfully. Its reply
    # can still be missing. This is independent of the namespace stop proof.
    with tempfile.TemporaryDirectory() as root:
        worker = Path(root) / 'writer.py'
        worker.write_text("""import json, pathlib, sys
binding = json.loads(sys.argv[1])
target = pathlib.Path(binding['stopEvidenceDirectory'])
with target.open('xb') as record:
    record.write(sys.stdin.buffer.read())
if target.name in ('confirmed', 'bad-exit', 'bad-reply'):
    reply = dict(kind='recorded', generationSequence=binding['expectedGenerationSequence'],
                 finalCaptureVersion=binding['expectedFinalCaptureVersion'], stopEvidenceVersion='b' * 64)
    print(json.dumps(reply, separators=(',', ':')), end=' ' if target.name == 'bad-reply' else '')
    if target.name == 'bad-exit':
        raise SystemExit(1)
""", encoding='ascii')

        for case in ('missing', 'confirmed', 'no-exec', 'interrupted', 'bad-exit', 'bad-reply',
                     'custody-interrupt', 'custody-timeout', 'custody-refused', 'custody-truthy', 'custody-one',
                     'close-interrupt', 'close-and-proof-fail', 'retain-timeout', 'retain-interrupt'):
            clock.now = 100
            gate = StopHandoff(lambda _: None, lambda *_: True, 30)
            other = object()
            gate.own(other, Wrapper([], False, 0))
            proof = gate.stop(other)
            assert not gate.receipt_outcome_unknown()
            assert gate.stop_refusal(TimeoutError('private')) == dict(
                version=1, strictState='unverified', phase='stop', code='deadline-exceeded', cleanup='unproven')

            def record(mode, sequence):
                namespace = object()
                wrapper = Wrapper([], False, 0)
                wrapper.pid = 40
                node = str(Path(root) / 'absent') if mode == 'no-exec' else sys.executable
                enrollment = handoff['FinalizationEnrollment'](
                    node, str(Path(root) / mode), 'project', 'session', 'round', sequence)
                gate.own(namespace, wrapper, finalization=enrollment)

                def prove(candidate, deadline):
                    member = handoff['FinalizationMember']
                    return handoff['FinalizationProof'](
                        candidate, '12345678-1234-4234-8234-123456789abc', 'pid:[123]', 100, 40, 101,
                        (member('init', 41, 102), member('worker', 42, 103)))

                def close(_):
                    assert gate.stop_outcome_unknown()
                    if mode == 'close-and-proof-fail':
                        gate._prove = lambda *_: False
                        raise KeyboardInterrupt()
                    if mode == 'close-interrupt':
                        raise KeyboardInterrupt()
                    return True

                def retain(_):
                    assert gate.stop_outcome_unknown()
                    if mode == 'retain-timeout':
                        raise TimeoutError('private')
                    if mode == 'retain-interrupt':
                        raise KeyboardInterrupt()
                    return 'a' * 64

                def custody(candidate, data):
                    assert candidate is enrollment and gate.stop_outcome_unknown()
                    assert not (Path(root) / mode).exists()
                    if mode == 'custody-timeout':
                        raise TimeoutError('private')
                    if mode == 'custody-interrupt':
                        raise KeyboardInterrupt()
                    if mode == 'custody-truthy':
                        return 'history-refused'
                    if mode == 'custody-one':
                        return 1
                    return mode != 'custody-refused'

                def action():
                    return gate.record_finalization(
                        namespace, close_admissions=close, request_stop=lambda *_: 'graceful',
                        prove_stopped=prove, retain_capture=retain, retain_request=custody)

                with patch.dict(handoff_globals, _WRITER=worker):
                    failure = None
                    if mode == 'confirmed':
                        assert action()['generationSequence'] == sequence
                    elif mode == 'close-and-proof-fail':
                        failure = expect_unproven(action, 'namespace-proof-missing')
                        assert isinstance(failure.__context__, KeyboardInterrupt)
                    elif mode in ('custody-truthy', 'custody-refused', 'custody-one'):
                        failure = expect_unproven(action, 'stop-request-custody-unavailable')
                    elif mode in ('close-interrupt', 'retain-timeout', 'retain-interrupt',
                                  'custody-interrupt', 'custody-timeout'):
                        try:
                            action()
                        except (KeyboardInterrupt, TimeoutError) as exc:
                            assert type(exc) is (TimeoutError if mode.endswith('-timeout') else KeyboardInterrupt)
                            failure = exc
                        else:
                            raise AssertionError('mutation failure swallowed')
                    elif mode == 'interrupted':
                        def interrupted(sock, data):
                            assert gate.receipt_outcome_unknown()
                            raise KeyboardInterrupt()
                        with patch.object(real_socket.socket, 'sendall', interrupted):
                            try:
                                action()
                            except KeyboardInterrupt as exc:
                                failure = exc
                            else:
                                raise AssertionError('writer interrupt swallowed')
                    else:
                        failure = expect_unproven(action, 'stop-writer-unavailable')
                    assert gate.stop_proved(namespace) is (mode != 'close-and-proof-fail')
                    if failure is not None:
                        report = gate.stop_refusal(failure)
                        assert report == dict(version=1, strictState='unverified', phase='stop',
                                              code='store-outcome-unknown', cleanup='unproven')
                        if mode == 'missing':
                            print('lost-reply', json.dumps(report))
                    expect_unproven(action, 'finalization-enrollment-unavailable')

            record(case, 1)
            unknown = case in ('missing', 'interrupted', 'bad-exit', 'bad-reply')
            assert gate.receipt_outcome_unknown() is unknown
            pending = case != 'confirmed'
            if case.startswith('custody-'):
                assert not (Path(root) / case).exists()
            assert gate.stop_outcome_unknown() is pending
            if case == 'missing':
                saved = json.loads((Path(root) / case).read_bytes())
                assert saved['receipt']['generationSequence'] == 1
                assert saved['receipt']['finalCaptureVersion'] == 'a' * 64
            if pending:
                record('confirmed', 2)
                assert gate.receipt_outcome_unknown() is unknown
                assert gate.stop_outcome_unknown()
            assert gate.consume_restart(other, proof, proof.proved_at + 1) is (not pending)
            assert gate._owned[id(other)].receipt is None
            assert not gate.consume_restart(other, proof, proof.proved_at + 2)
            (Path(root) / 'confirmed').unlink(missing_ok=True)


def check_writer_transport_and_reply():
    capture_version = 'a' * 64
    stop_version = 'b' * 64
    valid_reply = dict(
        kind='recorded',
        generationSequence=1,
        finalCaptureVersion=capture_version,
        stopEvidenceVersion=stop_version,
    )
    request_bytes = json.dumps(
        dict(
            format=1,
            operation='recordStopReceipt',
            receipt=dict(
                format=1,
                projectId='project',
                sessionId='session',
                reviewRoundId='round',
                generationSequence=1,
                finalCaptureVersion=capture_version,
            ),
        ),
        separators=(',', ':'),
    ).encode('ascii')

    previous_sentinel = os.environ.get('SKEL_TEST_SENTINEL')
    previous_sentinel_2 = os.environ.get('SKEL_TEST_SENTINEL_2')
    os.environ['SKEL_TEST_SENTINEL'] = 'leaked'
    os.environ['SKEL_TEST_SENTINEL_2'] = 'leaked-too'
    sentinel_r, sentinel_w = os.pipe()
    try:
        os.set_inheritable(sentinel_r, True)
        os.set_inheritable(sentinel_w, True)
        sentinel_inos = [os.fstat(sentinel_r).st_ino, os.fstat(sentinel_w).st_ino]

        with tempfile.TemporaryDirectory() as tmp_dir, patch.dict(
            handoff_globals, time=real_time, _WRITER_SECONDS=5.0
        ):
            work_dir = Path(tmp_dir)
            fake_node = work_dir / 'fake-node.py'

            def make_enrollment(mode):
                return handoff['FinalizationEnrollment'](
                    str(fake_node),
                    f'{tmp_dir}/mode/{mode}',
                    'project',
                    'session',
                    'round',
                    1,
                )

            valid_enrollment = make_enrollment('valid')
            valid_binding = dict(
                stopEvidenceDirectory=valid_enrollment.stop_directory,
                expectedContext=valid_enrollment.context(),
                expectedGenerationSequence=valid_enrollment.generation_sequence,
                expectedFinalCaptureVersion=capture_version,
            )
            (work_dir / 'expected.json').write_text(
                json.dumps(
                    dict(
                        writer=str(handoff['_WRITER']),
                        cwd=str(handoff['_WRITER'].parent),
                        binding=valid_binding,
                        request=request_bytes.decode('ascii'),
                        capture_version=capture_version,
                        stop_version=stop_version,
                        max_reply=512,
                        sentinel_inos=sentinel_inos,
                    )
                ),
                encoding='ascii',
            )

            fake_node_source = f'#!{sys.executable} -S\n' + r'''import json
import os
from pathlib import Path
import sys
import time

binding = json.loads(sys.argv[2])
stop_dir = Path(binding['stopEvidenceDirectory'])
mode = stop_dir.name
work_dir = stop_dir.parents[1]
expected = json.loads((work_dir / 'expected.json').read_text(encoding='ascii'))
capture_version = expected['capture_version']
stop_version = expected['stop_version']
valid_reply = dict(
    kind='recorded',
    generationSequence=1,
    finalCaptureVersion=capture_version,
    stopEvidenceVersion=stop_version,
)


def compact(value):
    return json.dumps(value, separators=(',', ':')).encode('ascii')


valid_bytes = compact(valid_reply)

if mode == 'valid':
    assert sys.argv[1] == expected['writer']
    assert os.getcwd() == expected['cwd']
    assert binding == expected['binding']
    assert sys.stdin.buffer.read() == expected['request'].encode('ascii')
    assert 'SKEL_TEST_SENTINEL' not in os.environ
    assert 'SKEL_TEST_SENTINEL_2' not in os.environ
    sentinel_inos = set(expected['sentinel_inos'])
    open_inos = set()
    for fd_name in os.listdir('/proc/self/fd'):
        try:
            open_inos.add(os.stat(f'/proc/self/fd/{fd_name}').st_ino)
        except FileNotFoundError:
            pass
    assert sentinel_inos.isdisjoint(open_inos)
    sys.stdout.buffer.write(valid_bytes)
    sys.stdout.buffer.flush()
    raise SystemExit(0)

def write_pid(name):
    tmp = work_dir / '.tmp.pid'
    tmp.write_text(str(os.getpid()), encoding='ascii')
    tmp.replace(work_dir / name)


def write_marker(name):
    tmp = work_dir / '.tmp.marker'
    tmp.write_text(mode, encoding='ascii')
    tmp.replace(work_dir / name)


if mode == 'hang':
    write_pid('hang.pid')
    sys.stdout.buffer.write(b'{')
    sys.stdout.buffer.flush()
    time.sleep(10)
elif mode == 'close-stdout-then-sleep':
    write_pid('close.pid')
    sys.stdin.buffer.read()
    sys.stdout.buffer.write(valid_bytes)
    sys.stdout.buffer.flush()
    os.close(1)
    os.close(0)
    time.sleep(10)
elif mode == 'non-zero-exit':
    sys.stdin.buffer.read()
    sys.stdout.buffer.write(valid_bytes)
    sys.stdout.buffer.flush()
    write_marker('non-zero-exit.replied')
    raise SystemExit(1)

elif mode == 'reply-over-512-bytes':
    sys.stdin.buffer.read()
    sys.stdout.buffer.write(b'x' * expected['max_reply'])
    sys.stdout.buffer.flush()
    write_marker('reply-over-512-bytes.replied')
    sys.stdout.buffer.write(b'x')
    sys.stdout.buffer.flush()
    raise SystemExit(0)

replies = {
    'reply-512-bytes': b'x' * expected['max_reply'],
    'partial-reply': b'{"kind":"recorded"',
    'non-canonical-whitespace': json.dumps(valid_reply).encode('ascii'),
    'non-canonical-duplicate-key': (
        f'{{"kind":"other","kind":"recorded","generationSequence":1,'
        f'"finalCaptureVersion":"{capture_version}","stopEvidenceVersion":"{stop_version}"}}'
    ).encode('ascii'),
    'wrong-kind': compact({**valid_reply, 'kind': 'other'}),
    'wrong-generation-sequence': compact({**valid_reply, 'generationSequence': 2}),
    'bool-generation-sequence': compact({**valid_reply, 'generationSequence': True}),
    'wrong-capture-version': compact({**valid_reply, 'finalCaptureVersion': 'c' * 64}),
    'bad-digest-upper': compact({**valid_reply, 'stopEvidenceVersion': 'B' * 64}),
    'bad-digest-short': compact({**valid_reply, 'stopEvidenceVersion': 'b' * 63}),
    'bad-digest-int': compact({**valid_reply, 'stopEvidenceVersion': 123}),
    'extra-key': compact({**valid_reply, 'extra': 1}),
    'missing-key': compact({k: v for k, v in valid_reply.items() if k != 'stopEvidenceVersion'}),
}

if mode in replies:
    sys.stdin.buffer.read()
    sys.stdout.buffer.write(replies[mode])
    sys.stdout.buffer.flush()
    write_marker(f'{mode}.replied')
    raise SystemExit(0)

raise SystemExit(f'unknown mode: {mode}')
'''
            fake_node.write_text(fake_node_source, encoding='ascii')
            os.chmod(fake_node, 0o700)

            write_receipt = handoff['_write_finalization_receipt']
            assert write_receipt(valid_enrollment, capture_version, request_bytes) == valid_reply

            def run_timeout_mode(mode, pid_name):
                pid_file = work_dir / pid_name
                pid_file.unlink(missing_ok=True)
                frozen_start = real_time.monotonic()
                armed_at = None
                socket_timeouts = []
                wait_timeouts_before_kill = []
                kill_called = False

                class _TrackedSocket:
                    def __init__(self, sock):
                        self._sock = sock

                    def __enter__(self):
                        self._sock.__enter__()
                        return self

                    def __exit__(self, *args):
                        return self._sock.__exit__(*args)

                    def settimeout(self, value):
                        socket_timeouts.append(value)
                        return self._sock.settimeout(value)

                    def sendall(self, *args, **kwargs):
                        return self._sock.sendall(*args, **kwargs)

                    def shutdown(self, *args, **kwargs):
                        return self._sock.shutdown(*args, **kwargs)

                    def recv(self, *args, **kwargs):
                        return self._sock.recv(*args, **kwargs)

                    def close(self):
                        return self._sock.close()

                    def __getattr__(self, name):
                        return getattr(self._sock, name)

                def tracked_socketpair(*args, **kwargs):
                    parent, child = real_socket.socketpair(*args, **kwargs)
                    return _TrackedSocket(parent), child

                class _TrackedProcess:
                    def __init__(self, proc):
                        self._proc = proc

                    def wait(self, *args, **kwargs):
                        if not kill_called:
                            if 'timeout' in kwargs:
                                wait_timeouts_before_kill.append(kwargs['timeout'])
                            elif args:
                                wait_timeouts_before_kill.append(args[0])
                        return self._proc.wait(*args, **kwargs)

                    def kill(self):
                        nonlocal kill_called
                        kill_called = True
                        return self._proc.kill()

                    def __getattr__(self, name):
                        return getattr(self._proc, name)

                def ready_popen(*args, **kwargs):
                    nonlocal armed_at
                    proc = subprocess.Popen(*args, **kwargs)
                    wait_deadline = real_time.monotonic() + 3.0
                    while not pid_file.is_file():
                        if proc.poll() is not None:
                            raise AssertionError(
                                f'writer exited early ({proc.returncode}) before writing {pid_name}'
                            )
                        if real_time.monotonic() >= wait_deadline:
                            try:
                                proc.kill()
                                proc.wait(timeout=1)
                            except OSError:
                                pass
                            raise AssertionError(f'timed out waiting for {pid_name}')
                        real_time.sleep(0.005)
                    armed_at = real_time.monotonic()
                    return _TrackedProcess(proc)

                ready_time = SimpleNamespace(
                    monotonic=lambda: (
                        frozen_start
                        if armed_at is None
                        else frozen_start + (real_time.monotonic() - armed_at)
                    )
                )
                tracked_socket = SimpleNamespace(
                    **{**real_socket.__dict__, 'socketpair': tracked_socketpair}
                )
                gated_subprocess = SimpleNamespace(
                    **{**subprocess.__dict__, 'Popen': ready_popen}
                )
                with patch.dict(
                    handoff_globals,
                    socket=tracked_socket,
                    subprocess=gated_subprocess,
                    time=ready_time,
                    _WRITER_SECONDS=0.25,
                ):
                    expect_unproven(
                        lambda: write_receipt(
                            make_enrollment(mode), capture_version, request_bytes
                        ),
                        'stop-writer-unavailable',
                    )
                assert armed_at is not None
                assert len(socket_timeouts) >= 2 and all(
                    isinstance(t, (int, float)) and not isinstance(t, bool) and 0 < t <= 0.25
                    for t in socket_timeouts
                )
                if mode == 'close-stdout-then-sleep':
                    assert len(wait_timeouts_before_kill) >= 1 and all(
                        isinstance(t, (int, float)) and not isinstance(t, bool) and 0 < t <= 0.25
                        for t in wait_timeouts_before_kill
                    )
                assert kill_called is True
                assert pid_file.is_file()
                pid = int(pid_file.read_text(encoding='ascii'))
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    pass
                else:
                    raise AssertionError(f'writer process {pid} survived timeout in mode {mode}')

            for mode, pid_name in (('hang', 'hang.pid'), ('close-stdout-then-sleep', 'close.pid')):
                run_timeout_mode(mode, pid_name)

            def check_replied(mode, action):
                marker = work_dir / f'{mode}.replied'
                marker.unlink(missing_ok=True)
                result = action()
                assert marker.is_file() and marker.read_text(encoding='ascii') == mode
                return result

            exact_enrollment = make_enrollment('reply-512-bytes')
            exact_binding = {**valid_binding, 'stopEvidenceDirectory': exact_enrollment.stop_directory}
            assert (
                check_replied(
                    'reply-512-bytes',
                    lambda: handoff['_writer_reply'](
                        exact_enrollment, exact_binding, request_bytes
                    ),
                )
                == 'x' * 512
            )

            over_enrollment = make_enrollment('reply-over-512-bytes')
            over_binding = {**valid_binding, 'stopEvidenceDirectory': over_enrollment.stop_directory}
            check_replied(
                'reply-over-512-bytes',
                lambda: expect_unproven(
                    lambda: handoff['_writer_reply'](over_enrollment, over_binding, request_bytes),
                    'stop-writer-unavailable',
                ),
            )

            for mode in (
                'non-zero-exit',
                'reply-over-512-bytes',
                'partial-reply',
                'non-canonical-whitespace',
                'non-canonical-duplicate-key',
                'wrong-kind',
                'wrong-generation-sequence',
                'bool-generation-sequence',
                'wrong-capture-version',
                'bad-digest-upper',
                'bad-digest-short',
                'bad-digest-int',
                'extra-key',
                'missing-key',
            ):
                check_replied(
                    mode,
                    lambda m=mode: expect_unproven(
                        lambda: write_receipt(make_enrollment(m), capture_version, request_bytes),
                        'stop-writer-unavailable',
                    ),
                )
    finally:
        os.close(sentinel_r)
        os.close(sentinel_w)
        if previous_sentinel is None:
            os.environ.pop('SKEL_TEST_SENTINEL', None)
        else:
            os.environ['SKEL_TEST_SENTINEL'] = previous_sentinel
        if previous_sentinel_2 is None:
            os.environ.pop('SKEL_TEST_SENTINEL_2', None)
        else:
            os.environ['SKEL_TEST_SENTINEL_2'] = previous_sentinel_2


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


def check_unreaped_peers():
    admission_type = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'lib' /
                                       'strict-launch-admission.py'))['LaunchAdmission']
    state = dict(phase='fill', revision=1, reviewVersion='a' * 64, captureVersion='b' * 64, admissions='live')
    for point in ('bind', 'stop', 'retire', 'stage'):
        gate, namespace, events, _ = setup()
        with ExitStack() as stack:
            def peer():
                # Exits on EOF. Leave all reaping to the owning stack.
                return stack.enter_context(subprocess.Popen(['/bin/cat'], stdin=subprocess.PIPE,
                                                            stdout=subprocess.DEVNULL, env={}))

            old = SimpleNamespace(enrollment=object(), authority=peer(), console=peer(),
                                  reconcile_history=lambda _: True, close_reports=lambda: None)
            listener = SimpleNamespace(generation=old, process=peer())
            fresh = SimpleNamespace(enrollment=object(), authority=peer(), console=peer())
            target = fresh.console if point == 'stage' else listener.process

            def exited():
                target.stdin.close()
                assert os.waitid(os.P_PID, target.pid, os.WEXITED | os.WNOWAIT).si_pid == target.pid

            def bind():
                gate.bind_reopen(namespace, old, admission_type(old, state, lambda _: True), listener)

            def retire(_):
                for process in (old.authority, old.console, listener.process):
                    if process is not target:
                        process.stdin.close()
                        process.wait(timeout=2)
                clock.now += 1  # Retirement is strictly after the stop proof.
                return True

            if point == 'bind':
                exited()
                expect_unproven(bind, 'restart-peer-unavailable')
            else:
                bind()
                if point != 'retire':
                    exited()
                def stop(*_):
                    if point == 'retire':
                        exited()
                    return 'graceful'
                reason = {'stop': 'restart-peer-unavailable', 'retire': 'restart-retirement-unproven',
                          'stage': 'restart-generation-unavailable'}[point]
                expect_unproven(lambda: gate.reopen(namespace, old, request_stop=stop, retire=retire,
                                                     stage=lambda **_: fresh), reason)
            assert target.returncode is None, point
            assert os.waitid(os.P_PID, target.pid, os.WEXITED | os.WNOWAIT).si_pid == target.pid
            assert target.wait(timeout=2) == 0


def check_reopen():
    admission_type = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'lib' /
                                       'strict-launch-admission.py'))['LaunchAdmission']
    def peer():
        return SimpleNamespace(returncode=None)

    state = dict(phase='fill', revision=1, reviewVersion='a' * 64, captureVersion='b' * 64, admissions='live')

    # Start from an unbound namespace every time. A previously bound
    # namespace would mask any missing guard in the initial bind.
    for fault in ('finalization', 'reused-peer', 'dead-peer', 'aliased', 'wrong-listener',
                  'admitting', 'changed-enrollment', 'wrapper-alias'):
        gate, namespace, events, _ = setup()
        old = SimpleNamespace(enrollment=object(), authority=peer(), console=peer(), reconcile_history=lambda _: True)
        listener = SimpleNamespace(generation=old, process=peer())
        admission = admission_type(old, state, lambda _: True)
        reason = 'restart-binding-unavailable'
        if fault == 'finalization':
            namespace = object()
            enrolled = handoff['FinalizationEnrollment']('/node', '/private', 'project', 'session', 'round', 1)
            gate.own(namespace, peer(), finalization=enrolled)
        elif fault == 'reused-peer':
            first = SimpleNamespace(enrollment=object(), authority=peer(), console=peer(), reconcile_history=lambda _: True)
            gate.bind_reopen(namespace, first, admission_type(first, state, lambda _: True),
                             SimpleNamespace(generation=first, process=listener.process))
            namespace = object()
            gate.own(namespace, peer())
            reason = 'restart-binding-reused'
        elif fault == 'dead-peer':
            old.console.returncode = 0
            reason = 'restart-peer-unavailable'
        elif fault == 'aliased':
            listener.process = old.authority
            reason = 'restart-peer-unavailable'
        elif fault == 'wrapper-alias':
            # All three peers are distinct and live. Only the wrapper aliases.
            namespace = object()
            gate.own(namespace, listener.process)
            reason = 'restart-peer-unavailable'
        elif fault == 'wrong-listener':
            listener.generation = object()
        elif fault == 'changed-enrollment':
            old.enrollment = object()

        def refuse_bind(*_):
            events.append('bind')
            expect_unproven(lambda: gate.bind_reopen(namespace, old, admission, listener), reason)
            return False

        if fault == 'admitting':
            report = SimpleNamespace(origin=old, state=state, sequence=0)
            assert admission.admit(old.enrollment, report, 0, refuse_bind, events.append) is None
        else:
            refuse_bind()
        assert events == ['bind'] and gate._owned[id(namespace)].restart is None

    for fault in ('graceful', 'forced', 'wrong-gate', 'peer-lost', 'stop-failed', 'bad-path', 'missing-path',
                  'proof', 'retire-failed', 'live-console', 'live-authority', 'live-listener',
                  'close-reports-failed', 'retire-timeout', 'retire-interrupted', 'retire-false',
                  'clock', 'reopen-failed', 'prior-unsettled', 'old-generation', 'old-console', 'old-enrollment', 'dead-authority',
                  'fault-stop', 'reentrant', 'reentrant-proof-failure', 'aliased-successor'):
        gate, namespace, events, proof = setup()
        old = SimpleNamespace(enrollment=object(), authority=peer(), console=peer(), reconcile_history=lambda _: True,
                              close_reports=lambda: events.append('close'))
        listener = SimpleNamespace(generation=old, process=peer())
        admission = admission_type(old, state, lambda _: True)
        other = SimpleNamespace(enrollment=old.enrollment, reconcile_history=lambda _: True)
        wrong_gate = admission_type(other, state, lambda _: True)
        expect_unproven(lambda: gate.bind_reopen(namespace, old, wrong_gate, listener))
        gate.bind_reopen(namespace, old, admission, listener)
        if fault == 'fault-stop':
            gate.stop_fault(namespace, 130)
            assert gate.stop_proved(namespace) and not admission.bound_to(old)
            assert gate._owned[id(namespace)].receipt is None
            continue
        expect_unproven(lambda: gate.bind_reopen(namespace, old, admission, listener))
        expect_unproven(lambda: gate.stop(namespace))
        if fault == 'wrong-gate':
            admission.invalidate()
        if fault == 'peer-lost':
            old.authority.returncode = 9
        if fault == 'proof':
            proof.result = False

        def stop(candidate, started, deadline):
            assert candidate is namespace and started < deadline
            assert not admission.close_for_stop(old), 'old admission still open'
            events.append('planned')
            if fault == 'stop-failed':
                raise StopUnproven('stop-failed')
            if fault == 'missing-path':
                return None
            if fault == 'bad-path':
                return 'unknown'
            return 'forced' if fault == 'forced' else 'graceful'

        def retire(candidate):
            assert candidate is old and events[-1] == 'close' and gate.stop_proved(namespace)
            assert gate.stop_outcome_unknown()
            events.append('retire')
            if fault == 'retire-timeout':
                raise TimeoutError()
            if fault == 'retire-interrupted':
                raise KeyboardInterrupt()
            if fault == 'retire-false':
                return False
            for name, process in [('console', old.console), ('authority', old.authority), ('listener', listener.process)]:
                if fault != 'live-' + name:
                    process.returncode = 0
            clock.now += int(fault != 'clock')
            return 1 if fault == 'retire-failed' else True

        def stage(*, operation, decision_mode):
            assert (operation, decision_mode) == ('reopen', 'H3')
            assert not gate.stop_outcome_unknown()
            assert events[-1] == 'retire' and gate._owned[id(namespace)].receipt is None
            events.append('stage')
            expect_unproven(restart)
            if fault == 'reopen-failed':
                raise StopUnproven('history-refused')
            if fault == 'prior-unsettled':
                protected = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'lib' /
                                               'strict-protected-generation.py'))

                def forbidden(_):
                    raise AssertionError('unsettled prior write reached new peer')

                return protected['stage_generation'](object(), forbidden, forbidden, reconcile_history=lambda _: False)
            if fault == 'old-generation':
                return old
            fresh = SimpleNamespace(authority=peer(), console=old.console if fault == 'old-console' else peer(),
                                    enrollment=old.enrollment if fault == 'old-enrollment' else object())
            if fault == 'dead-authority':
                fresh.authority.returncode = 1
            if fault == 'aliased-successor':
                fresh.console = fresh.authority
            return fresh

        def restart(owner=old, selected=namespace):
            return gate.reopen(selected, owner, request_stop=stop, retire=retire, stage=stage)

        expect_unproven(lambda: restart(object()))
        expect_unproven(lambda: restart(selected=object()))
        assert not events
        if fault in ('reentrant', 'reentrant-proof-failure'):
            proof.result = fault == 'reentrant'

            def during_materialization(*_):
                expect_unproven(restart, 'restart-admission-unproven' if proof.result else 'namespace-proof-missing')
                assert gate.stop_proved(namespace) is proof.result
                return True

            for sequence in (0, 1):
                report = SimpleNamespace(origin=old, state=state, sequence=sequence)
                assert admission.admit(old.enrollment, report, sequence, during_materialization,
                                       lambda _: events.append('start')) is None
            assert not admission.bound_to(old)
            assert events == ['terminate', ('prove', 130)] + ([('wait', 22)] if proof.result else [])
        elif fault in ('graceful', 'forced'):
            assert restart() is not old
            assert events == ['planned', ('prove', 130), ('wait', 25), 'close', 'retire', 'stage']
        elif fault == 'prior-unsettled':
            try:
                restart()
            except RuntimeError as exc:
                assert str(exc) == 'store-outcome-unknown'
            else:
                raise AssertionError('unsettled predecessor accepted after retirement')
            assert events == ['planned', ('prove', 130), ('wait', 25), 'close', 'retire', 'stage']
        elif fault.startswith(('retire-', 'live-')) or fault == 'close-reports-failed':
            prior = object()
            gate.own(prior, Wrapper([], False, 0))
            with patch.object(gate, '_prove', lambda candidate, _: candidate is prior):
                receipt = gate.confirm(prior, clock.now + 30)
            if fault == 'close-reports-failed':
                def fail_close():
                    raise OSError()
                old.close_reports = fail_close
            expected = {'retire-timeout': TimeoutError, 'retire-interrupted': KeyboardInterrupt,
                        'close-reports-failed': OSError}.get(fault, StopUnproven)
            try:
                restart()
            except expected as error:
                assert gate.stop_refusal(error) == dict(version=1, strictState='unverified', phase='stop',
                                                        code='store-outcome-unknown', cleanup='unproven')
            else:
                raise AssertionError('unproven retirement accepted')
            assert gate.stop_proved(namespace) and 'stage' not in events
            assert gate.stop_outcome_unknown() and not gate.receipt_outcome_unknown()
            assert not gate.consume_restart(prior, receipt, receipt.proved_at + 1)
            assert gate._owned[id(prior)].receipt is None
        else:
            expect_unproven(restart)
            assert ('stage' in events) == (fault in ('reopen-failed', 'old-generation', 'old-console',
                                                     'old-enrollment', 'dead-authority', 'aliased-successor'))
            if fault in ('wrong-gate', 'peer-lost', 'stop-failed', 'proof'):
                assert 'terminate' in events and 'retire' not in events
        assert gate._owned[id(namespace)].receipt is None
        previous = events.copy()
        expect_unproven(restart)
        assert events == previous


def check():
    check_unreaped_peers()
    with patch.dict(handoff_globals, _peer_live=lambda peer: peer.returncode is None):
        check_reopen()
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
    check_record_finalization_edge_guards()
    check_unacknowledged_write()
    check_writer_transport_and_reply()

    print('strict supervisor handoff checks passed')


def check_lost_reply(node):
    bind = handoff['bind_stop_reconciliation']
    target = object()
    context = dict(projectId='project', sessionId='session', reviewRoundId='round')
    slot = sha256(b'{"projectId":"project","reviewRoundId":"round","sessionId":"session"}').hexdigest()
    previous = handoff['FinalizationEnrollment'](node, '/private/stop-v1/' + slot,
                                                 'project', 'session', 'round', 2)
    lost = handoff['LostStopReply'](previous, 'a' * 64, 'b' * 64)
    plan = dict(storeParent='/private', project='/project', scratch='/scratch',
                agentHome='fresh-tmpfs', writableBinds=['/scratch'])
    expected = dict(plan=plan, pins=dict(**context, generationSequence=2,
                                        instanceId='a' * 64, requestSha256='b' * 64))
    events = []
    valid = True

    def current(candidate, pins):
        assert candidate is target and pins is lost
        events.append('current')
        return valid

    def make(**changes):
        return bind(**dict(dict(enrollment=target, plan=plan, lost=lost, current=current,
                                node_path=node), **changes))

    for invalid in (dict(lost=None), dict(node_path='/different'), dict(plan=dict(plan, storeParent='/other')),
                    dict(plan=dict(plan, scratch='a' * 42000)),
                    dict(lost=handoff['LostStopReply'](previous, None, 'b' * 64)),
                    dict(lost=handoff['LostStopReply'](previous, 'A' * 64, 'b' * 64)),
                    dict(lost=handoff['LostStopReply'](previous, 'a' * 64, 'b' * 63))):
        expect_unproven(lambda: make(**invalid), 'store-outcome-unknown')

    def check(path, worker, args, request):
        assert path == node and worker == handoff['_CHECKER'] and args == []
        assert json.loads(request) == expected
        events.append('check')
        if isinstance(reply, BaseException):
            raise reply
        return reply

    with patch.dict(handoff_globals, _host_reply=check):
        reply = 'history-checked'
        gate = make()
        assert gate(target) and gate(target)
        assert events == ['current', 'check', 'current'] * 2
        events.clear()
        assert not gate(object()) and not gate(target) and not events
        for valid in (False, None, 1, 'settled'):
            assert not make()(target)
        assert events == ['current'] * 4
        valid = True
        gate = make()
        plan['writableBinds'].append('/private')
        assert not gate(target)
        plan['writableBinds'].pop()
        assert not gate(target)
        observations = iter([True, False])
        gate = make(current=lambda *_: next(observations))
        assert not gate(target) and not gate(target)
        for when in (1, 2):
            events.clear()

            def nested(candidate, prior):
                current(candidate, prior)
                if events.count('current') == when:
                    assert gate(candidate) is False
                return True

            gate = make(current=nested)
            assert gate(target) is False and gate(target) is False
            assert events == (['current'] if when == 1 else ['current', 'check', 'current'])

        events.clear()

        def change_plan(candidate, prior):
            current(candidate, prior)
            if events.count('current') == 2:
                plan['writableBinds'].append('/private')
            return True

        gate = make(current=change_plan)
        assert not gate(target)
        plan['writableBinds'].pop()
        assert not gate(target)
        for reply in ('history-refused', 'history-reconciliation-required', 'history-checked\n',
                      '', TimeoutError(), KeyboardInterrupt()):
            gate = make()
            try:
                assert not gate(target) and not isinstance(reply, BaseException)
            except (KeyboardInterrupt, TimeoutError) as exc:
                assert exc is reply
            reply = 'history-checked'
            assert not gate(target), 'a later read cannot repair an uncertain outcome'

    # Real bounded host child with no usable mount plan. Never invoke the writer.
    if node != '/fixture/node':
        with patch.dict(handoff_globals, time=real_time):
            assert not make()(target)

    # Simulate the parent being descheduled between reaping a successful
    # child and consuming its complete reply. No real-time sleep required.
    with tempfile.TemporaryDirectory() as tmp:
        checker = Path(tmp) / 'check.py'
        checker.write_text("import sys; sys.stdin.buffer.read(); print('history-checked', end='')", encoding='ascii')
        wait = subprocess.Popen.wait

        def late_exit(child, *args, **kwargs):
            status = wait(child, *args, **kwargs)
            assert status == 0
            clock.now += handoff['_WRITER_SECONDS']
            return status

        with patch.object(subprocess.Popen, 'wait', late_exit):
            expect_unproven(lambda: handoff['_host_reply'](sys.executable, checker, [], b'check'),
                            'stop-writer-unavailable')


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    check_lost_reply(sys.argv[1] if len(sys.argv) == 2 else '/fixture/node')
    check()
