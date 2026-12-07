"""Deterministic checks for the owned launcher's finalization path."""
import json
from pathlib import Path
import runpy
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch

probe = runpy.run_path(str(Path(__file__).with_name('strict-namespace-admission-probe.py')))
Launcher = probe['NamespaceLauncher']
handoff = probe['handoff']
StopHandoff, StopUnproven = handoff['StopHandoff'], handoff['StopUnproven']
CAPTURE = 'c' * 64
EVIDENCE = 'd' * 64
REPLY = dict(kind='recorded', generationSequence=1, finalCaptureVersion=CAPTURE, stopEvidenceVersion=EVIDENCE)


def expect_error(kind, message, action):
    try:
        action()
    except kind as exc:
        assert str(exc) == message, exc
        return
    raise AssertionError(f'expected {kind.__name__}({message!r})')


def run_finalization(case):
    events = []
    launcher = Launcher.__new__(Launcher)
    generation = SimpleNamespace(enrollment=SimpleNamespace(expected={'captureVersion': 'a' * 64}))
    enrolled = handoff['FinalizationEnrollment']('/node', '/evidence', 'project', 'session', 'round', 1)
    pinned = SimpleNamespace(outer_fd=17)
    wrapper = SimpleNamespace(pid=40, returncode=None)
    namespace = {'pinned': pinned}
    fill = probe['NamespaceFill'](generation, wrapper, namespace, 23)
    launcher.finalization_enabled = True
    launcher.finalization_closed = False
    launcher.finalization_enrollment = (generation, enrolled)
    launcher.current = generation
    launcher.active = fill
    launcher.peer_watch = None
    launcher.peer_fault = False
    launcher.peers_live = lambda candidate: candidate is generation and case != 'lost-peers'
    launcher.listener_ready = lambda candidate: candidate is generation and case != 'lost-listener'

    def wait(*, timeout):
        assert timeout > 0 and launcher.active is fill
        events.append('reap')
        wrapper.returncode = 0
        return 0

    wrapper.wait = wait

    def terminate(owned):
        assert owned is namespace and launcher.finalization_closed and launcher.active is fill
        events.append('fault-stop')

    def prove_fault(owned, deadline):
        assert owned is namespace and deadline > 0 and launcher.active is fill
        events.append('fault-proof')
        return case != 'fault-proof-missing'

    launcher.supervisor = StopHandoff(terminate, prove_fault, 30)
    launcher.supervisor.own(namespace, wrapper, finalization=enrolled)

    def assert_no_restart():
        request = Mock()
        expect_error(StopUnproven, 'stop-not-available',
                     lambda: launcher.supervisor.stop_planned(namespace, request))
        request.assert_not_called()

    def close(candidate):
        assert candidate is generation and not launcher.finalization_closed
        assert_no_restart()
        events.append('close')
        return True

    admission = SimpleNamespace(close_for_finalization=close, invalidate=Mock())
    launcher.admission = admission

    def worker(candidate, role, value, *, owned_fds=()):
        assert candidate is generation and launcher.finalization_closed
        events.append(role)
        if role == 'revoke-finalization':
            assert json.loads(value) == {'reviewRoundId': 'round', 'captureVersion': 'a' * 64}
            if case == 'revoke-raises':
                raise OSError('revocation unavailable')
            if case in ('revoke-refuses', 'fault-proof-missing'):
                return {'kind': 'revocation-refused'}
            return {'kind': 'admissions-revoked'}
        if role == 'retain-finalization-capture':
            assert (value, owned_fds) == (23, (23,)) and wrapper.returncode == 0
            return {'captureVersion': CAPTURE}
        assert role == 'verify-finalization-receipt' and json.loads(value) == REPLY
        assert launcher.active is None
        return {key: REPLY[key] for key in ('finalCaptureVersion', 'stopEvidenceVersion')}

    launcher.finalization_worker = worker

    def planned(_lifecycle, owned, started, deadline):
        assert owned is namespace and deadline > started
        events.append('planned')
        if case == 'different-pin':
            owned['pinned'] = object()
        return {'stopPath': 'graceful'}

    def prove(owned, deadline, *, extra):
        assert owned is namespace and extra == (('wrapper', 17),) and deadline > 0
        events.append('proof')
        return probe['lifecycle']['NamespaceStopProof'](
            'boot-id', 'pid:[123]', 100, 40, 101, (('init', 41, 102), ('worker', 42, 103)))

    def writer(enrollment, binding, request):
        assert enrollment is enrolled and launcher.supervisor.stop_proved(namespace)
        assert binding['expectedFinalCaptureVersion'] == CAPTURE
        assert json.loads(request)['receipt']['finalCaptureVersion'] == CAPTURE
        events.append('writer')
        return json.dumps(REPLY, separators=(',', ':'))

    if case == 'wrong-enrollment':
        launcher.finalization_enrollment = (object(), enrolled)
    if case == 'missing-stage':
        fill.stage_fd = None

    with patch.dict(Launcher.finalize_active.__globals__, request_stop=planned), \
         patch.dict(probe['lifecycle'], prove_stopped=prove), \
         patch.dict(StopHandoff.record_finalization.__globals__, _writer_reply=writer):
        action = lambda: launcher.finalize_active(fill)
        if case == 'success':
            assert action() == REPLY
        elif case == 'revoke-raises':
            expect_error(OSError, 'revocation unavailable', action)
        else:
            errors = {'revoke-refuses': 'finalization-admissions-unavailable',
                      'fault-proof-missing': 'namespace-proof-missing', 'different-pin': 'namespace-proof-missing'}
            expect_error(StopUnproven, errors.get(case, 'finalization-fill-unavailable'), action)

    if case in ('wrong-enrollment', 'missing-stage', 'lost-peers', 'lost-listener'):
        assert not events and launcher.active is fill and not launcher.finalization_closed
        admission.invalidate.assert_not_called()
        return

    assert launcher.finalization_closed
    assert_no_restart()
    prefix = ['close', 'revoke-finalization']
    if case == 'success':
        assert events == prefix + ['planned', 'proof', 'reap', 'retain-finalization-capture',
                                   'writer', 'verify-finalization-receipt']
        admission.invalidate.assert_not_called()
    else:
        assert launcher.peer_fault
        admission.invalidate.assert_called_once()
        if case == 'different-pin':
            assert events == prefix + ['planned', 'fault-stop']
        else:
            expected = prefix + ['fault-stop', 'fault-proof']
            if case != 'fault-proof-missing':
                expected.append('reap')
            assert events == expected

    proved = case not in ('fault-proof-missing', 'different-pin')
    assert launcher.supervisor.stop_proved(namespace) is proved
    assert launcher.active is (None if proved else fill)


def check_worker_cleanup():
    launcher = Launcher.__new__(Launcher)
    launcher.node = 'node'
    generation = SimpleNamespace(enrollment=SimpleNamespace(directory='/private', identity='id'))
    for read_error, wait_error, message in (
        (ValueError('malformed'), None, 'worker did not return a report'),
        (RuntimeError('missing EOF'), None, 'worker did not return a report'),
        (None, subprocess.TimeoutExpired('worker', 1), 'finalization host worker exit unproven'),
    ):
        child = Mock()
        child.poll.return_value = None
        child.wait.side_effect = [0] if wait_error is None else [wait_error, -9]
        launcher.spawn = Mock(return_value=child)
        read_json = Mock(return_value={}, side_effect=read_error)
        with patch.dict(probe['capture'], read_json=read_json):
            expect_error(RuntimeError, message, lambda: launcher.finalization_worker(generation, 'worker', 1))
        child.kill.assert_called_once()
        assert child.wait.call_count == (1 if wait_error is None else 2)


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    for case in ('success', 'revoke-refuses', 'revoke-raises', 'fault-proof-missing',
                 'wrong-enrollment', 'missing-stage', 'lost-peers', 'lost-listener', 'different-pin'):
        run_finalization(case)
    check_worker_cleanup()
    print('strict namespace finalization checks passed')
