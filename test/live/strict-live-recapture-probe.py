#!/usr/bin/python3
"""Opt-in live recapture (#99): pinned CLI edit, proven namespace stop, then the recapture coordinator.

Python owns the namespace and the stop proof. A Node host worker owns the stores.
It inherits the stage descriptor before the namespace starts and gets the proof as
JSON. Approvals are mocks, the CLI talks only to a local mock API, and Strict stays
unverified.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import select
import shutil
import subprocess
import sys
import time
from types import SimpleNamespace

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
chained = runpy.run_path(str(HERE / 'strict-chained-run-probe.py'))
check, lifecycle = chained['check'], chained['lifecycle']
FILES = {'plan.js': '// fixture exterior\n// SKEL[1] selected\ninitial\n// /SKEL[1]\n', 'context.txt': 'controlled fixture context\n'}
# How many bad proofs each case refuses before the same request succeeds with the real one.
CASES = {'missing': 1, 'other-generation': 2, 'uncertain': 1, 'approved-before': 0, 'lost-reply': 0}
stopped = []  # (context, proof, wrapper status) of the generations earlier cases stopped


class Host:
    """The Node host worker. Once it has the stage descriptor, Python keeps no copy."""

    def __init__(self, node, directory, session, stage_fd=None):
        fds = () if stage_fd is None else (stage_fd,)
        self.process = subprocess.Popen([node, HERE / 'strict-live-recapture-worker.mjs', directory, session, *map(str, fds)],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={}, pass_fds=fds, bufsize=0)

    def ask(self, operation, **request):
        self.process.stdin.write(json.dumps({'operation': operation, **request}).encode() + b'\n')
        check(select.select([self.process.stdout], [], [], 20)[0], 'host worker timeout')
        line = self.process.stdout.readline()
        check(line.endswith(b'\n'), 'host worker failed')
        return json.loads(line)

    def close(self):
        self.process.stdin.close()
        try:
            check(self.process.wait(10) == 0, 'host worker exit')
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()
            self.process.stdout.close()


class RecaptureLauncher(chained['ChainedLauncher']):
    proof = None

    def prove_stopped(self, namespace, deadline):
        self.proof = lifecycle['prove_stopped'](namespace, deadline, extra=[('wrapper', namespace['outerFd'])])
        return True


def identity(context, facts, members):
    """The same fields from the identity pinned at launch, or from a stop proof."""
    init = next(member for member in members if member.role == 'init')
    return {**context, 'generationSequence': 1, 'bootId': facts.boot_id, 'pidNs': facts.pid_namespace, 'sinceTicks': facts.since_ticks,
            'outer': {'pid': facts.outer_pid, 'startTime': str(facts.outer_start_ticks)},
            'init': {'pid': init.pid, 'startTime': str(init.start_ticks)}}


def observation(context, facts, members, status, alive=(), remaining=0):
    """What the host observed, including what it could not prove."""
    boot_ns = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
    return {**identity(context, facts, members),
            'members': [{'role': m.role, 'pid': m.pid, 'startTime': str(m.start_ticks)} for m in members],
            'wrapperExit': {'reaped': status is not None, 'code': None if status is None or status < 0 else status,
                            'signal': -status if status is not None and status < 0 else None},
            'provedMembersExited': [m.role for m in members if m.role not in alive], 'namespaceScanEmpty': remaining == 0,
            'provedAtBootNs': boot_ns if boot_ns < 1 << 53 else str(boot_ns), 'quiescenceKind': 'non-finalizing-forced'}


def exercise(client, node, scratch, case, check_pins):
    directory = scratch / case
    stage = directory / 'stage'
    stage.mkdir(mode=0o700, parents=True)
    for name, text in FILES.items():
        (stage / name).write_text(text)
        (stage / name).chmod(0o600)
    stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        host = Host(node, directory, case, stage_fd)
    finally:
        os.close(stage_fd)
    launcher = RecaptureLauncher(client, node, directory, 'valid', check_pins)

    def stores():
        return {str(file): sha256(file.read_bytes()).hexdigest() for name in ('authority', 'captures', 'stop')
                for file in sorted((directory / name).rglob('*')) if file.is_file()}

    try:
        prepared = host.ask('prepare', approvedBefore=case == 'approved-before')
        context, reviewed, revision = (prepared[key] for key in ('context', 'pair', 'revision'))
        check(revision == (2 if case == 'approved-before' else 0), 'earlier approval')

        def intent(action, pair, expected, request_id):
            return {**context, 'protocolVersion': 2, 'requestId': request_id, 'action': action, 'expectedRevision': expected,
                    **{key: pair[key] for key in ('reviewVersion', 'captureVersion')}}

        check_pins()
        namespace = launcher.launch_namespace(case, stage, SimpleNamespace(capture_ready=lambda: True))
        launcher.supervisor.own(namespace, namespace['process'])
        done = launcher.run_client(SimpleNamespace(namespace=namespace))
        pinned = namespace['pinned']
        members = [member for member, _ in pinned.member_handles]
        wanted = intent('recapture', reviewed, revision, 'recapture')
        request = {'intent': wanted, 'retirement': {'format': 1, **identity(context, pinned, members), 'retirementKind': 'checkpoint-restart'}}
        before, refusals, holders = stores(), [], host.ask('holders')
        # Init's working directory is the stage, and the writer has plan.js open.
        check(sorted(holders) == sorted(member.pid for member in members), f'expected init and the writer to hold the stage, got {holders}')

        def refuse(observed):
            refusals.append(host.ask('recapture', **request, observation=observed))
            check(refusals[-1] == {'kind': 'refused', 'code': 'teardown-unproven'}, f'expected a refusal, got {refusals[-1]}')
            check(stores() == before, 'a refusal changed the stores')

        if case == 'uncertain':
            unproven = None
            try:
                launcher.prove_stopped(namespace, time.monotonic() + 0.2)
            except lifecycle['Unproven'] as exc:
                unproven = exc.args[0]
            check(unproven and unproven['alive'] == ['init', 'worker', 'wrapper'] and unproven['remaining'] > 0, 'expected a live namespace')
            refuse(observation(context, pinned, members, namespace['process'].poll(), **unproven))
        launcher.supervisor.stop(namespace)
        status = namespace['process'].returncode
        if case == 'missing':
            refuse(None)
        if case == 'other-generation':
            other, proof, other_status = stopped[-1]
            refuse(observation(other, proof, proof.exited_members, other_status))
            # Relabelled as this generation, so only the kernel's identities differ.
            refuse(observation(context, proof, proof.exited_members, other_status))
        check(len(refusals) == CASES[case], 'refusals')

        result = host.ask('recapture', **request, loseReply=case == 'lost-reply',
                          observation=observation(context, launcher.proof, launcher.proof.exited_members, status))
        stopped.append((context, launcher.proof, status))
        if case == 'lost-reply':
            check(result == {'kind': 'rejected', 'code': 'unavailable'}, 'expected a lost reply')
            shutil.rmtree(stage)
            before = stores()
            host.close()
            host = Host(node, directory, case)  # A new process with no stage.
            result = host.ask('retry', intent=wanted)
            check(stores() == before, 'the retry changed the stores')
        check(result['kind'] == 'recaptured' and result['changed'] and result['revision'] == revision + 1
              and result['captureVersion'] != reviewed['captureVersion'], f'not recaptured: {result}')
        edited = {**FILES, 'plan.js': FILES['plan.js'].replace('initial', 'filled!')}
        for pair, files in ((reviewed, FILES), (result, edited)):
            check(host.ask('files', captureVersion=pair['captureVersion']) == {name: [text, 0o600] for name, text in files.items()},
                  'captured files')
        stop = json.loads((directory / 'stop/stop-evidence.json').read_bytes())
        retired, = stop['retiredGenerations']
        check(stop['activeGeneration'] is None and retired['pidNs'] == pinned.pid_namespace
              and [m['role'] for m in retired['members']] == ['init', 'worker'], 'stored stop proof')

        # Nothing can be finalized until the new pair has its own approval, even if the old pair had one.
        mixed = {**reviewed, 'reviewVersion': result['reviewVersion']}
        now = result['revision']
        decisions = (('finalize', result, now), ('finalize', reviewed, now), ('approve', reviewed, now), ('approve', mixed, now),
                     ('approve', result, now), ('finalize', result, now + 1))
        answers = [host.ask('submit', intent=intent(*decision, f'decision-{index}')) for index, decision in enumerate(decisions)]
        outcomes = [answer.get('code', answer['kind']) for answer in answers]
        check(outcomes == ['stale-review'] * 4 + ['committed'] * 2, f'decisions: {outcomes}')
        return {'case': case, 'client': done.client, 'isolation': launcher.isolation, 'refusals': refusals,
                'wrapperExit': retired['wrapperExit'], 'reviewed': reviewed, 'recaptured': result, 'decisions': outcomes}
    finally:
        try:
            launcher.cleanup()
        finally:
            host.close()


if __name__ == '__main__':
    chained['main'](__doc__, 'strict-live-recapture-', exercise, CASES)
