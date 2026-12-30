"""Deterministic checks for the owned launcher's finalization path."""
from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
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
        return exc
    raise AssertionError(f'expected {kind.__name__}({message!r})')


def make_active_launcher():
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
    launcher.peers_live = lambda candidate: candidate is generation
    launcher.listener_ready = lambda candidate: candidate is generation
    return launcher, generation, enrolled, wrapper, namespace, fill


def run_finalization(case):
    events = []
    launcher, generation, enrolled, wrapper, namespace, fill = make_active_launcher()
    launcher.peers_live = lambda candidate: candidate is generation and case != 'lost-peers'
    launcher.listener_ready = lambda candidate: candidate is generation and case != 'lost-listener'

    def wait(*, timeout):
        assert timeout > 0 and launcher.active is fill
        events.append('reap')
        wrapper.returncode = 0
        return 0

    wrapper.wait = wait

    def terminate(owned):
        assert (owned is namespace and launcher.finalization_closed is (case not in ('local-close-refuses',))
                and launcher.active is fill)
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
        return case != 'local-close-refuses'

    admission = SimpleNamespace(close_for_finalization=close, invalidate=Mock())
    launcher.admission = admission

    def worker(candidate, role, value, *, owned_fds=()):
        assert candidate is generation and launcher.finalization_closed
        events.append(role)
        if case == 'timeout:' + role:
            raise probe['FinalizationReportTimeout'](role, {'reportEof': False})
        if role == 'revoke-finalization':
            assert json.loads(value) == {'reviewRoundId': 'round', 'captureVersion': 'a' * 64}
            if case == 'revoke-raises':
                raise OSError('revocation unavailable')
            if case == 'revoke-interrupted':
                raise KeyboardInterrupt('revocation interrupted')
            if case in ('revoke-refuses', 'fault-proof-missing'):
                return {'kind': 'revocation-refused'}
            return {'kind': 'admissions-revoked'}
        if role == 'retain-finalization-capture':
            assert (value, owned_fds) == (23, (23,)) and wrapper.returncode == 0
            return {'captureVersion': CAPTURE}
        assert role == 'verify-finalization-receipt' and json.loads(value) == REPLY
        assert launcher.active is None
        if case == 'verify-refused':
            return {'refused': 'FILL_MODE'}
        if case == 'verify-unknown-refusal':
            return {'refused': 'fixture path /private'}
        if case == 'verify-mismatch':
            return {'finalCaptureVersion': CAPTURE, 'stopEvidenceVersion': 'e' * 64}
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

    retained = []

    def custody(enrollment, request):
        assert enrollment is enrolled and launcher.supervisor.stop_outcome_unknown()
        events.append('custody')
        retained.append(request)
        return True

    def writer(enrollment, binding, request, *, before_send):
        assert retained == [request]
        assert enrollment is enrolled and launcher.supervisor.stop_proved(namespace)
        assert binding['expectedFinalCaptureVersion'] == CAPTURE
        assert json.loads(request)['receipt']['finalCaptureVersion'] == CAPTURE
        events.append('writer')
        before_send()
        return json.dumps(REPLY, separators=(',', ':'))

    expected_active = fill
    if case == 'wrong-enrollment':
        launcher.finalization_enrollment = (object(), enrolled)
    if case == 'missing-stage':
        fill.stage_fd = None
    if case == 'borrowed-fill':
        expected_active = probe['NamespaceFill'](generation, wrapper, namespace, 23)
        launcher.active = expected_active
    if case == 'stale-current':
        launcher.current = object()
    if case == 'pre-close-refusal':
        launcher.supervisor._owned[id(namespace)].attempted = True

    with patch.dict(Launcher.finalize_active.__globals__, request_stop=planned), \
         patch.dict(probe['graceful'], retain_fixture_request=custody), \
         patch.dict(probe['lifecycle'], prove_stopped=prove), \
         patch.dict(StopHandoff.record_finalization.__globals__, _writer_reply=writer):
        action = lambda: launcher.finalize_active(fill)
        if case == 'success':
            assert action() == REPLY
        elif case == 'revoke-raises':
            expect_error(OSError, 'revocation unavailable', action)
        elif case == 'revoke-interrupted':
            expect_error(KeyboardInterrupt, 'revocation interrupted', action)
        elif case.startswith('timeout:'):
            exc = expect_error(probe['FinalizationReportTimeout'], 'finalization-report-timeout', action)
            assert exc.role == case.partition(':')[2] and not isinstance(exc, StopUnproven), 'a timeout became a refusal'
        else:
            errors = {'revoke-refuses': 'finalization-admissions-unavailable',
                      'local-close-refuses': 'finalization-admissions-unavailable',
                      'verify-mismatch': 'finalization-record-unavailable',
                      'verify-refused': 'FILL_MODE', 'verify-unknown-refusal': 'finalization-record-unavailable',
                      'fault-proof-missing': 'namespace-proof-missing', 'different-pin': 'namespace-proof-missing',
                      'pre-close-refusal': 'finalization-enrollment-unavailable'}
            expect_error(StopUnproven, errors.get(case, 'finalization-fill-unavailable'), action)

    if case in ('wrong-enrollment', 'missing-stage', 'lost-peers', 'lost-listener',
                'borrowed-fill', 'stale-current', 'pre-close-refusal'):
        assert not events and launcher.active is expected_active and not launcher.finalization_closed
        assert not launcher.peer_fault and not launcher.supervisor.stop_proved(namespace)
        admission.invalidate.assert_not_called()
        return

    assert launcher.finalization_closed is (case != 'local-close-refuses')
    assert_no_restart()
    prefix = ['close'] if case == 'local-close-refuses' else ['close', 'revoke-finalization']
    if case in ('success', 'verify-mismatch', 'verify-refused', 'verify-unknown-refusal', 'timeout:verify-finalization-receipt'):
        assert not launcher.peer_fault
        assert events == prefix + ['planned', 'proof', 'reap', 'retain-finalization-capture',
                                   'custody', 'writer', 'verify-finalization-receipt']
        admission.invalidate.assert_not_called()
    else:
        assert launcher.peer_fault
        admission.invalidate.assert_called_once()
        if case == 'different-pin':
            assert events == prefix + ['planned', 'fault-stop']
        elif case == 'timeout:retain-finalization-capture':  # The stop is already proved. Nothing is recorded.
            assert events == prefix + ['planned', 'proof', 'reap', 'retain-finalization-capture'] and not retained
        else:
            expected = prefix + ['fault-stop', 'fault-proof']
            if case != 'fault-proof-missing':
                expected.append('reap')
            assert events == expected

    proved = case not in ('fault-proof-missing', 'different-pin')
    assert launcher.supervisor.stop_proved(namespace) is proved
    assert launcher.active is (None if proved else fill)


def check_wrong_close_namespace():
    launcher, _, enrolled, wrapper, namespace, fill = make_active_launcher()
    events = []
    wrong = object()

    def wait(*, timeout):
        assert timeout > 0 and launcher.active is fill
        events.append('reap')
        wrapper.returncode = 0
        return 0

    wrapper.wait = wait

    def terminate(candidate):
        assert candidate is namespace and not launcher.finalization_closed and launcher.active is fill
        events.append('fault-stop')

    def prove_fault(candidate, deadline):
        assert candidate is namespace and deadline > 0 and not launcher.finalization_closed and launcher.active is fill
        events.append('fault-proof')
        return True

    launcher.supervisor = StopHandoff(terminate, prove_fault, 30)
    launcher.supervisor.own(namespace, wrapper, finalization=enrolled)
    real_record = launcher.supervisor.record_finalization
    saw_wrong = []

    def call_with_wrong_close(ns, *, close_admissions, **kwargs):
        assert ns is namespace

        def wrapped_close(owned):
            assert owned is namespace
            result = close_admissions(wrong)
            saw_wrong.append(result)
            return result

        return real_record(ns, close_admissions=wrapped_close, **kwargs)

    launcher.supervisor.record_finalization = call_with_wrong_close
    admission = SimpleNamespace(close_for_finalization=Mock(), invalidate=Mock())
    launcher.admission = admission
    expect_error(StopUnproven, 'finalization-admissions-unavailable', lambda: launcher.finalize_active(fill))
    assert saw_wrong == [False]
    admission.close_for_finalization.assert_not_called()
    assert not launcher.finalization_closed
    assert events == ['fault-stop', 'fault-proof', 'reap']
    assert launcher.peer_fault is True
    admission.invalidate.assert_called_once()
    assert launcher.supervisor.stop_proved(namespace) is True
    assert launcher.active is None
    request = Mock()
    expect_error(StopUnproven, 'stop-not-available', lambda: launcher.supervisor.stop_planned(namespace, request))
    request.assert_not_called()


def check_worker_cleanup():
    launcher = Launcher.__new__(Launcher)
    launcher.node = 'node'
    generation = SimpleNamespace(enrollment=SimpleNamespace(directory='/private', identity='id'))
    for read_error, exit_status, wait_error, message in (
        (ValueError('malformed'), 0, None, 'worker did not return a report'),
        (RuntimeError('missing EOF'), 0, None, 'worker did not return a report'),
        (None, 0, subprocess.TimeoutExpired('worker', 1), 'finalization host worker exit unproven'),
        (None, 1, None, 'finalization host worker failed'),
    ):
        child = Mock()
        child.poll.return_value = None if exit_status == 0 else exit_status
        child.wait.side_effect = [exit_status] if wait_error is None else [wait_error, -9]
        launcher.spawn = Mock(return_value=child)
        read_json = Mock(return_value={'kind': 'admissions-revoked'}, side_effect=read_error)
        with patch.dict(probe['capture'], read_json=read_json):
            expect_error(RuntimeError, message, lambda: launcher.finalization_worker(generation, 'worker', 1))
        if exit_status == 0:
            child.kill.assert_called_once()
        else:
            child.kill.assert_not_called()
        assert child.wait.call_count == (1 if wait_error is None else 2)

    child = Mock()
    child.poll.return_value = 0
    child.wait.return_value = 0
    launcher.spawn = Mock(return_value=child)
    read_json = Mock(return_value={'kind': 'admissions-revoked'})
    with patch.dict(probe['capture'], read_json=read_json):
        assert launcher.finalization_worker(generation, 'worker', 1) == {'kind': 'admissions-revoked'}
    child.kill.assert_not_called()
    assert child.wait.call_count == 1

    def run_worker_error(expected_kind, message, *, read_error=None, kill_error=None, wait_effects=()):
        child = Mock()
        child.poll.return_value = None
        child.kill.side_effect = kill_error
        child.wait.side_effect = wait_effects
        launcher.spawn = Mock(return_value=child)
        read_json = Mock(return_value={'kind': 'admissions-revoked'}, side_effect=read_error)
        with patch.dict(probe['capture'], read_json=read_json):
            exc = expect_error(expected_kind, message,
                               lambda: launcher.finalization_worker(generation, 'worker', 1))
        child.kill.assert_called_once()
        assert child.wait.call_count == len(wait_effects)
        return child, exc

    for read_error, kill_error, wait_effects, message, cleanup_type, cleanup_message in (
        (ValueError('malformed'), None, [subprocess.TimeoutExpired('worker', 1)],
         'worker did not return a report', subprocess.TimeoutExpired, None),
        (None, None, [subprocess.TimeoutExpired('worker', 1), subprocess.TimeoutExpired('worker', 1)],
         'finalization host worker exit unproven', subprocess.TimeoutExpired, None),
        (ValueError('malformed'), None, [OSError('wait failed')],
         'worker did not return a report', OSError, 'wait failed'),
        (None, None, [subprocess.TimeoutExpired('worker', 1), OSError('wait failed')],
         'finalization host worker exit unproven', OSError, 'wait failed'),
        (ValueError('malformed'), OSError('kill failed'), [],
         'worker did not return a report', OSError, 'kill failed'),
    ):
        child, exc = run_worker_error(RuntimeError, message, read_error=read_error,
                                      kill_error=kill_error, wait_effects=wait_effects)
        if not wait_effects:
            child.wait.assert_not_called()
        assert isinstance(exc.cleanup_error, cleanup_type)
        if cleanup_message is not None:
            assert str(exc.cleanup_error) == cleanup_message
        if hasattr(exc, 'add_note'):
            assert (f'finalization host worker cleanup unproven: {cleanup_type.__name__}'
                    in getattr(exc, '__notes__', ()))

    for cleanup_error in (subprocess.TimeoutExpired('worker', 1), OSError('wait failed')):
        _, exc = run_worker_error(KeyboardInterrupt, 'interrupted',
                                  read_error=KeyboardInterrupt('interrupted'), wait_effects=[cleanup_error])
        assert exc.cleanup_error is cleanup_error
        if hasattr(exc, 'add_note'):
            assert (f'finalization host worker cleanup unproven: {type(cleanup_error).__name__}'
                    in getattr(exc, '__notes__', ()))

    _, exc = run_worker_error(KeyboardInterrupt, 'wait interrupted',
                              wait_effects=[KeyboardInterrupt('wait interrupted'), -9])
    assert not hasattr(exc, 'cleanup_error')

    for cleanup_error in (subprocess.TimeoutExpired('worker', 1), OSError('wait failed')):
        _, exc = run_worker_error(RuntimeError, 'finalization host worker cleanup unproven',
                                  wait_effects=[0, cleanup_error])
        assert exc.__cause__ is cleanup_error


def check_chained_run_timeout():
    chained = runpy.run_path(str(Path(__file__).resolve().with_name('strict-chained-run-probe.py')))
    run_cases, late = chained['run_cases'], chained['admission']['FinalizationReportTimeout']
    progress = {'workerAgeMs': 6500, 'reportEof': False}

    def observed(data):
        reader, writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            if data:
                os.write(writer, data)
            return chained['initial_progress'](reader)
        finally:
            os.close(reader)
            os.close(writer)

    sequence = b'R' + b'[]' * 7
    for n in range(len(sequence) + 1):
        prefix = sequence[:n]
        assert observed(prefix) == {'authorityInputObserved': n > 0,
                                    'authoritySyncsStarted': prefix.count(b'['),
                                    'authoritySyncsFinished': prefix.count(b']')}
    for data in (b'[]', b'R[[', b'R]secret', sequence + b'['):
        assert observed(data) == {}

    def failed(error):
        def run(case):
            if case == 'finalize-exterior':  # A case that expects a refusal.
                raise error
            return case
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            raised = expect_error(type(error) if hasattr(error, 'cleanup_error') else SystemExit,
                                  str(error) if hasattr(error, 'cleanup_error') else '1', lambda: run_cases('/kept', run))
        assert err.getvalue() == 'Fixture failed. Retained scratch at /kept\n'
        return raised, out.getvalue()

    _, out = failed(late('verify-finalization-receipt', progress))
    assert json.loads(out) == {'ok': False, 'strictState': 'unverified', 'code': 'finalization-report-timeout',
                               'case': 'finalize-exterior', 'phase': 'verify-finalization-receipt', **progress}
    terminal_error = chained['terminal_host']['TerminalReadFailure']
    for code, phase, status, read in (
        ('console-state-client-timeout', 'initial-console-report', None, observed(b'R[][][][')),
        ('terminal-console-exited', 'initial-banner', 1,
         {'terminalReadMs': 45, 'terminalBudgetMs': 5000, 'terminalBytesRead': 7}),
    ):
        error = terminal_error(code, phase, 1044, status, read)
        _, out = failed(error)
        assert json.loads(out) == {'ok': False, 'strictState': 'unverified', 'case': 'finalize-exterior',
                                   'code': code, 'phase': phase, 'consoleAgeMs': 1044,
                                   'consoleExitStatus': status, **read}
        error.cleanup_error = OSError('wait failed')
        raised, out = failed(error)
        assert raised is error and not out
    unproven = late('verify-finalization-receipt', progress)
    unproven.cleanup_error = OSError('wait failed')
    raised, out = failed(unproven)
    assert raised is unproven and out == '', 'unproven cleanup stays an error'


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    for case in ('success', 'verify-mismatch', 'verify-refused', 'verify-unknown-refusal', 'local-close-refuses', 'revoke-refuses', 'revoke-raises',
                 'revoke-interrupted',
                 'timeout:revoke-finalization', 'timeout:retain-finalization-capture', 'timeout:verify-finalization-receipt',
                 'fault-proof-missing', 'wrong-enrollment', 'missing-stage', 'lost-peers', 'lost-listener',
                 'different-pin', 'borrowed-fill', 'stale-current', 'pre-close-refusal'):
        run_finalization(case)
    check_wrong_close_namespace()
    check_worker_cleanup()
    check_chained_run_timeout()
    print('strict namespace finalization checks passed')
