"""Run the real lost-reply checker against a disposable F5 store."""
import json
from pathlib import Path
import runpy
import sys
from unittest.mock import patch

root = Path(__file__).resolve().parents[2]
handoff = runpy.run_path(str(root / 'lib/strict-supervisor-handoff.py'))
generation = runpy.run_path(str(root / 'lib/strict-protected-generation.py'))
Admission = runpy.run_path(str(root / 'lib/strict-launch-admission.py'))['LaunchAdmission']
plan, pins, directory = json.load(sys.stdin)
node = sys.argv[1]
previous = handoff['FinalizationEnrollment'](node, directory, pins['projectId'], pins['sessionId'],
                                              pins['reviewRoundId'], pins['generationSequence'])
lost = handoff['LostStopReply'](previous, pins['instanceId'], pins['requestSha256'])
target = object()
bind = handoff['bind_stop_reconciliation']
check = bind(target, plan, lost, lambda candidate, prior: candidate is target and prior is lost, node_path=node)
checks = []


def fixture_host(path, worker, args, request):
    assert worker == handoff['_CHECKER'] and args == []
    checks.append(worker)
    return handoff['_host_reply'](path, root / 'test/fixtures/strict-stop-check-child.mjs',
                                  [plan['storeParent']], request)


with patch.dict(bind.__globals__, _host_reply=fixture_host):
    owner = generation['stage_generation'](target, lambda _: object(), lambda _: object(), reconcile_history=check)
    owner.close_reports()
    state = dict(phase='fill', revision=1, admissions='live', reviewVersion='c' * 64, captureVersion='d' * 64)
    gate = Admission(owner, state, lambda _: True)
    for sequence in (0, 1):
        report = generation['Report'](owner, state, sequence=sequence)
        assert gate.admit(target, report, sequence, lambda *_: True, lambda _: 'started') == 'started'
    assert len(checks) == 3
