"""Deterministic checks for the launcher admission boundary."""
from pathlib import Path
import os
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch

LIB = Path(__file__).resolve().parents[2] / 'lib'
LaunchAdmission = runpy.run_path(str(LIB / 'strict-launch-admission.py'))['LaunchAdmission']
binding = runpy.run_path(str(Path(__file__).with_name('strict-launcher-binding-probe.py')))
read_json = binding['read_json']
ReportTimeout = binding['ReportTimeout']
state = {'phase': 'fill', 'revision': 1, 'reviewVersion': 'a' * 64,
         'captureVersion': 'b' * 64, 'admissions': 'live'}
enrollment = object()
generation = SimpleNamespace(enrollment=enrollment)
report = SimpleNamespace(origin=generation, sequence=0, state=state.copy())
events = []


def materialize(review, capture):
    assert (review, capture) == ('a' * 64, 'b' * 64)
    events.append('materialize')
    return True


def start(owner):
    assert owner is generation
    events.append('start')
    return 'started'


def check_report_deadline():
    reader = SimpleNamespace(fileno=lambda: 10)
    ready = SimpleNamespace(select=lambda *_: ([reader], [], []))
    for ticks, chunks, expected, reads in (
        ((0, .1, .2, .3, .4, .5), (b'{"phase":"fill"}', b''), {'phase': 'fill'}, 2),
        ((0, .1, 1), (b'{"phase":"fill"}', b''), None, 0),
        ((0, .1, .2, .3, .4, 1), (b'{"phase":"fill"}', b''), None, 2),
    ):
        timer = SimpleNamespace(monotonic=Mock(side_effect=ticks))
        read = Mock(side_effect=chunks)
        with patch.dict(read_json.__globals__, time=timer, select=ready, os=SimpleNamespace(read=read)):
            try:
                result = read_json(reader, timeout=1)
            except ReportTimeout as error:
                assert type(error) is ReportTimeout
                assert str(error) == 'missing report EOF'
                result = None
        assert result == expected
        assert read.call_count == reads


def check_authority_precedes_console():
    selected = binding['Enrollment'](Path('/unused'), 'selected', state)
    for payload, exit_status, error in (
        (b'{"kind":"authority-ready"}', None, None),
        (b'{"kind":"authority-ready"}', 0, 'authority-readiness-invalid'),
        (b'{"kind":"wrong"}', None, 'authority-readiness-invalid'),
        (b'', None, 'authority-readiness-invalid'),
        (None, None, 'authority-readiness-timeout'),
    ):
        order = []
        child = SimpleNamespace(poll=lambda: exit_status)
        launcher = binding['Launcher']('node', selected.directory)
        readiness_pipe = None

        def spawn(command, fds):
            nonlocal readiness_pipe
            if command[2] == 'managed-authority':
                assert len(fds) == 2 and int(command[-1]) == fds[-1]
                readiness_pipe = os.readlink(f'/proc/self/fd/{fds[-1]}')
                if payload is not None:
                    os.write(fds[-1], payload)
                order.append('authority')
            else:
                assert command[2] == 'restart-console'
                assert all(os.readlink(f'/proc/self/fd/{fd}') != readiness_pipe for fd in fds)
                order.append('console')
            return child

        def observe(reader):
            assert order == ['authority']
            assert os.readlink(f'/proc/self/fd/{reader.fileno()}') == readiness_pipe
            order.append('observed')
            if payload is None:
                raise ReportTimeout('missing report EOF')
            return read_json(reader)

        launcher.spawn = spawn
        with patch.dict(binding['Launcher'].stage.__globals__, read_json=observe):
            start = lambda: launcher.stage(selected, approved=True, require_authority_ready=True)
            if error is None:
                start().close_reports()
                assert order == ['authority', 'observed', 'console']
            else:
                expect_runtime_error(start, error)
                assert order == ['authority', 'observed'] and launcher.current is None


def expect_runtime_error(action, message):
    try:
        action()
    except RuntimeError as error:
        assert str(error) == message
        return
    raise AssertionError(f'expected RuntimeError({message!r})')


def check_callback_failures():
    report1 = SimpleNamespace(origin=generation, sequence=1, state=state.copy())

    for bad_result in (False, None, 1):
        events.clear()
        gate = LaunchAdmission(generation, state, lambda _: True)

        def bad_materialize(review, capture, value=bad_result):
            assert (review, capture) == ('a' * 64, 'b' * 64)
            events.append(('materialize', value))
            return value

        assert gate.admit(enrollment, report, 0, bad_materialize, start) is None
        assert events == [('materialize', bad_result)]
        assert gate.admit(enrollment, report, 0, materialize, start) is None
        assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
        assert events == [('materialize', bad_result), 'materialize', 'start']

    events.clear()
    gate = LaunchAdmission(generation, state, lambda _: True)

    def failing_materialize(review, capture):
        assert (review, capture) == ('a' * 64, 'b' * 64)
        events.append('materialize-raise')
        raise RuntimeError('materialize-failed')

    expect_runtime_error(lambda: gate.admit(enrollment, report, 0, failing_materialize, start),
                         'materialize-failed')
    assert events == ['materialize-raise']
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize-raise', 'materialize', 'start']

    events.clear()
    gate = LaunchAdmission(generation, state, lambda _: True)

    def failing_start(owner):
        assert owner is generation
        events.append('start-raise')
        raise RuntimeError('start-failed')

    expect_runtime_error(lambda: gate.admit(enrollment, report, 0, materialize, failing_start),
                         'start-failed')
    assert events == ['materialize', 'start-raise']
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize', 'start-raise', 'materialize', 'start']

    for peer_outcome in (False, 1):
        events.clear()
        outcomes = iter((peer_outcome, True, True))
        gate = LaunchAdmission(generation, state, lambda _: next(outcomes))
        assert gate.admit(enrollment, report, 0, materialize, start) is None
        assert events == []
        assert gate.admit(enrollment, report, 0, materialize, start) is None
        assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
        assert events == ['materialize', 'start']

    events.clear()
    raise_first = {'fail': True}

    def flaky_peers(_):
        if raise_first['fail']:
            raise_first['fail'] = False
            raise RuntimeError('peers-failed')
        return True

    gate = LaunchAdmission(generation, state, flaky_peers)
    expect_runtime_error(lambda: gate.admit(enrollment, report, 0, materialize, start),
                         'peers-failed')
    assert events == []
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize', 'start']


def check_presequence_and_invalid_expected():
    events.clear()
    allow_peers = {'ok': False}

    def guarded_peers(_):
        if not allow_peers['ok']:
            raise AssertionError('peers_live should not run')
        return True

    gate = LaunchAdmission(generation, state, guarded_peers)
    false_report = SimpleNamespace(origin=generation, sequence=False, state=state.copy())
    bool_report = SimpleNamespace(origin=generation, sequence=True, state=state.copy())
    report1 = SimpleNamespace(origin=generation, sequence=1, state=state.copy())

    assert gate.admit(enrollment, false_report, False, materialize, start) is None
    assert gate.admit(enrollment, report, False, materialize, start) is None
    assert gate.admit(enrollment, false_report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) is None
    assert events == []
    allow_peers['ok'] = True
    assert gate.admit(enrollment, report, 0, materialize, start) == 'started'
    assert events == ['materialize', 'start']
    events.clear()

    allow_peers['ok'] = False
    assert gate.admit(enrollment, bool_report, True, materialize, start) is None
    assert gate.admit(enrollment, report1, True, materialize, start) is None
    assert gate.admit(enrollment, bool_report, 1, materialize, start) is None
    assert events == []
    allow_peers['ok'] = True
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize', 'start']

    events.clear()
    allow_peers['ok'] = False
    gate = LaunchAdmission(generation, {**state, 'admissions': 'revoked'}, guarded_peers)
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == []


def check():
    check_report_deadline()
    expected = state.copy()
    gate = LaunchAdmission(generation, expected, lambda _: True)
    expected['captureVersion'] = 'c' * 64
    wrong_origin = SimpleNamespace(origin=object(), sequence=0, state=state)
    assert gate.admit(enrollment, wrong_origin, 0, materialize, start) is None
    assert gate.admit(object(), report, 0, materialize, start) is None
    assert gate.admit(enrollment, None, 0, materialize, start) is None
    assert gate.admit(enrollment, report, 0, materialize, start) == 'started'
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == ['materialize', 'start']
    events.clear()

    for bad_state in ({**state, 'revision': True}, {**state, 'revision': 2**53},
                      {**state, 'admissions': 'revoked'}, {**state, 'extra': False}):
        gate = LaunchAdmission(generation, state, lambda _: True)
        bad = SimpleNamespace(origin=generation, sequence=0, state=bad_state)
        assert gate.admit(enrollment, bad, 0, materialize, start) is None
        assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert not events

    live = iter((True, False))
    gate = LaunchAdmission(generation, state, lambda _: next(live))
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == ['materialize']
    events.clear()

    gate = LaunchAdmission(generation, state, lambda _: True)

    def canceled(review, capture):
        next_report = SimpleNamespace(origin=generation, sequence=1, state=state)
        assert gate.admit(enrollment, next_report, 1, materialize, start) is None
        assert not gate.close_for_finalization(generation)
        gate.invalidate()
        return materialize(review, capture)

    assert gate.admit(enrollment, report, 0, canceled, start) is None
    assert events == ['materialize']
    events.clear()

    def peer_check(_):
        if events:
            gate.invalidate()
        return True

    gate = LaunchAdmission(generation, state, peer_check)
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == ['materialize']
    check_authority_precedes_console()
    check_callback_failures()
    check_presequence_and_invalid_expected()
    gate = LaunchAdmission(generation, state, lambda _: True)
    assert not gate.close_for_finalization(object())
    assert gate.close_for_finalization(generation)
    assert not gate.close_for_finalization(generation)
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == []
    print('strict launch admission checks passed')


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    check()
