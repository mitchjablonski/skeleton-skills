"""Deterministic checks for the launcher admission boundary."""
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch

LIB = Path(__file__).resolve().parents[2] / 'lib'
LaunchAdmission = runpy.run_path(str(LIB / 'strict-launch-admission.py'))['LaunchAdmission']
read_json = runpy.run_path(str(LIB / 'strict-protected-generation.py'))['read_json']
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
            except RuntimeError as error:
                assert str(error) == 'missing report EOF'
                result = None
        assert result == expected
        assert read.call_count == reads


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
    print('strict launch admission checks passed')


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    check()
