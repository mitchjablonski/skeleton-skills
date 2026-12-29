"""Offline #75. Plain owned child processes, no namespace, browser, client or real store."""
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace


def load(name):
    return runpy.run_path('lib/strict-' + name + '.py')


launcher, generation, gate = (load(name) for name in ('launcher', 'protected-generation', 'launch-admission'))
make_phases = load('launcher-agent')['make_phases']
readiness = load('launcher-readiness')['make_adapter']
manifest = (('source', 'whole'),)
payload = b'approved\n'
sleep = ['/bin/sleep', '60']
console = """
import json, os, sys
initial, refresh, reply, launch, answer = map(int, sys.argv[1:6])
state = json.loads(sys.argv[6])
def send(fd, obj):
    os.write(fd, json.dumps(obj).encode())
    os.close(fd)
send(initial, state)
for request, response in [(refresh, reply), (launch, answer)]:
    with os.fdopen(request, 'rb') as f:
        challenge = f.read()
    if len(challenge) != 32:
        sys.exit(1)
    if request == launch and sys.argv[7] == 'drift':
        state['revision'] += 1
    send(response, {'challenge': challenge.hex(), 'state': state})
os.execl('/bin/sleep', 'sleep', '60')
"""


def source(stage):
    stage.mkdir(mode=0o700)
    file = stage / 'source'
    file.write_bytes(payload)
    file.chmod(0o600)


def digest(root):
    source(root)
    fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY)
    try:
        return gate['_staged_capture'](fd, {'source': 'whole'}, lambda _: True)[0]
    finally:
        os.close(fd)


def ok(c):
    return {'phase': c.phase, 'ok': True}


def exercise(case, root):
    events, children, runs, workspaces, listeners = [], [], [], [], []
    odd_exit, reached = [], []  # What exited() says once, straight after prove(); the odd cases that got there.
    proofs, stop_ended = [], []  # Per prove(): its deadline and what exited() then said. When each stop returned.
    group = case in ('active-loss', 'outside-reap', 'group-ending')
    group_stop, group_exited = load('pinned-exec')['_make_group_controls']()
    selection = dict(projectId='project', sessionId='session', reviewRoundId='round', revision=1,
                     phase='fill', reviewVersion='a' * 64, captureVersion=digest(root / 'approved'),
                     authorityInstanceId='b' * 64)

    def own(c, args=sleep, fds=(), stdin=subprocess.DEVNULL):
        child = c.own_child(lambda: subprocess.Popen(args, env={}, pass_fds=fds, stdin=stdin),
                            subprocess.Popen.kill, lambda p: p.poll() is not None)
        children.append(child)
        return child

    def directories(c):
        if runs:
            assert c.reopen_proof() is not None and all(p.returncode is not None for p in children)
        scratch = root / str(len(runs))
        scratch.mkdir(mode=0o700)
        stage = c.own(lambda: gate['WorkspaceStage'](scratch, scratch / 'stage'), lambda s: s.close() is None)
        workspaces.append(stage)
        assert stage.prepare()
        c.publish(dict(stagePath=str(stage.path), workspaceStage=stage,
                       history={'captures': 'store'}, storePlan={'scratch': str(scratch)}))
        return ok(c)

    def history(c):
        selected = dict(selection)
        if case == 'skeleton':
            selected['phase'] = 'skeleton'
        if case == 'changed-pin' and runs:
            selected['authorityInstanceId'] = 'c' * 64
        enrollment = dict(authorityInstanceId=selected['authorityInstanceId'], captureDirectory='store',
                          expectedContext=dict(projectId='project', sessionId='session'))
        if case == 'reused-enrollment' and runs:
            enrollment = runs[0].enrollment
        project = '2' if case == 'changed-project' and runs else '1'
        c.publish(dict(selection=selected, enrollment=enrollment, captures='store', projectIdentity={'ino': project}))
        return ok(c)

    def authority(c):
        h = c.published('history')
        state = {k: v for k, v in h['selection'].items() if k != 'authorityInstanceId'}
        binding = dict(state, protocolVersion=2, approvedVersion=state['reviewVersion'],
                       approvedCaptureVersion=state['captureVersion'])
        if case == 'wrong-approval':
            binding['approvedCaptureVersion'] = 'c' * 64
        worker = own(c, ['/bin/cat'], stdin=subprocess.PIPE)

        def retire(seconds):
            assert 0 < seconds <= 30 and events[-1] == 'prove'
            events.append('drain')
            if case != 'still-running':
                if case == 'abnormal-exit':
                    worker.kill()
                worker.stdin.close()
                worker.wait(timeout=seconds)
            if case == 'lost-proof':
                raise OSError('worker reply lost')
            if case == 'changed-binding':
                binding['revision'] += 1
                h['selection']['revision'] += 1
            if case == 'boolean-revision':
                binding['revision'] = True
            proof = dict(schema='strict-launcher-authority-retirement/v1', settled=True,
                         binding=binding, code=None)
            if case == 'unsettled-worker':
                proof.update(settled=False, binding=None, code='history-unsettled')
            if case == 'unclean-close':
                proof['code'] = 'updates-close-failed'
            if case == 'not-true':
                proof['settled'] = 1
            if case == 'extra-field':
                proof['other'] = True
            return proof

        c.publish(dict(binding=binding, process=worker, retire=retire if case != 'no-retire' else None))
        return ok(c)

    def control(c):
        selected = c.published('history')['selection']
        state = {k: selected[k] for k in ('phase', 'revision', 'reviewVersion', 'captureVersion')}
        def spawn(fds):
            return own(c, [sys.executable, '-I', '-S', '-c', console, *map(str, fds[1:]),
                           json.dumps(dict(state, admissions='live')), case], fds)

        owner = c.published('history')['enrollment']
        def settled(e):
            events.append('check')
            return e is owner and not (case == 'unsettled' and events.count('check') == 2)

        g = generation['stage_generation'](owner, lambda _: c.published('authority')['process'], spawn,
                                           reconcile_history=settled, refresh=True, launch_check=True)
        c.own(lambda: g, lambda item: item.close_reports() is None)
        c.publish(g)
        return ok(c)

    def peer(c):
        process = own(c)
        if c.phase == 'listener':
            listeners.append(process)
        c.publish(SimpleNamespace(process=process, generation=c.published('console')))
        return ok(c)

    class Host:
        def materialize(self, c, store, review, capture, path):
            assert (store, review, capture) == ('store', selection['reviewVersion'], selection['captureVersion'])
            events.append('copy')
            source(path)
            if case == 'wrong-copy':
                (path / 'source').write_bytes(b'other')
            if case == 'peer-loss':
                listener = c.published('listener').process
                listener.kill()
                listener.wait(timeout=2)
            return manifest

        def current(self, c, g):
            if case == 'truthy-current':
                return 1
            if case == 'late-change':
                (c.published('directories')['workspaceStage'].path / 'source').write_bytes(b'other')
            return case != 'window-lost' and c.published('console') is g

        def start(self, g, workspace):
            assert workspace.capture_ready() and g.launch.reader.closed
            events.append('start')
            # 'group-ending': the leader exits at once, and cat stays in its group until its input closes.
            args = ['/bin/sh', '-c', 'exec 3<&0; /bin/cat <&3 & exit 0'] if case == 'group-ending' else (
                sleep if group or case == 'no-returncode' else ['/bin/true'])
            child = subprocess.Popen(args, env={}, start_new_session=group,
                                     stdin=subprocess.PIPE if case == 'group-ending' else None)
            children.append(child)
            runs.append(g)
            return SimpleNamespace(wrapper=child)

        def terminate(self, ns):
            if group:
                return group_stop(ns.wrapper)
            ns.wrapper.kill()

        def exited(self, ns):
            if odd_exit:
                return odd_exit.pop()
            if case in ('active-loss', 'outside-reap', 'no-returncode') and listeners[-1].poll() is None:
                listeners[-1].kill()
                listeners[-1].wait(timeout=2)
            answer = group_exited(ns.wrapper) if group else ns.wrapper.poll() is not None
            if events[-1] == 'prove':
                until, said = proofs[-1]
                if (case == 'none-then-true' and len(said) < 3) or (case == 'none-until-late' and time.monotonic() < until):
                    answer = None
                said.append(answer)
                if case == 'group-ending' and answer is None and not ns.wrapper.stdin.closed:
                    ns.wrapper.stdin.close()  # Seen while cat was alive. Now let it end.
            return answer

        def request_stop(self, ns, started, deadline):
            events.append('request')
            assert 0 < deadline - started <= 20.001  # Leave 10 of 30 s for writer retirement.
            if group and case != 'group-ending':
                assert ns.wrapper.returncode is None
                os.kill(ns.wrapper.pid, signal.SIGKILL)
                if case == 'outside-reap':
                    ns.wrapper.wait(timeout=2)
            return 'forced' if case != 'bad-stop' else None

        def prove(self, ns, deadline):
            events.append('prove')
            proofs.append((deadline, []))
            if group or case in ('none-then-true', 'none-until-late'):
                return True  # Separate namespace evidence, no wrapper wait.
            if case == 'no-returncode':  # Says it exited, but nobody has reaped the wrapper.
                os.kill(ns.wrapper.pid, signal.SIGKILL)
                os.waitid(os.P_PID, ns.wrapper.pid, os.WEXITED | os.WNOWAIT)
                assert ns.wrapper.returncode is None
                odd_exit.append(True)
                reached.append(case)
                return True
            if case in ('truthy-prove', 'truthy-exit'):
                ns.wrapper.wait(timeout=2)
                reached.append(case)
            proved = self.exited(ns) and case != 'unproven'
            if case == 'truthy-exit':
                odd_exit.append(1)
            return 1 if case == 'truthy-prove' and proved else proved

        def retire(self, c, g):
            assert c.published('agent').closed and runs[-1] is g
            assert events[-1] == 'drain'
            events.append('retire')
            assert g.authority.returncode == 0
            if case == 'lost-ack':
                raise OSError('retirement response lost')
            if case == 'truthy-lease':
                return 1
            return case != 'unknown'

    def select(c):
        return dict(**{k: c.published('history')[k] for k in ('selection', 'enrollment')},
                    authority=c.published('authority')['process'], state=c.published('authority')['binding'],
                    generation=c.published('console'))

    steps = dict(preflight=ok, directories=directories, history=history, authority=authority, console=control,
                 readiness=readiness(select, noninteractive=True), listener=peer, browser=peer, **make_phases(Host()))
    agent = steps['agent']

    def challenge_agent(c):
        if case == 'wrong-token' and runs:
            c.reopen_proof = object
        if case in ('wrong-origin', 'wrong-sequence'):
            ready = c.published('readiness')
            altered = SimpleNamespace(origin=object() if case == 'wrong-origin' else ready.origin,
                                      sequence=0 if case == 'wrong-sequence' else ready.sequence,
                                      requested_at=ready.requested_at, state=ready.state)
            published = c.published
            c.published = lambda key: altered if key == 'readiness' else published(key)
        return agent(c)

    steps['agent'] = challenge_agent
    if case == 'late-proof':
        stop = steps['stop']

        def expire_on_reply(c):
            remaining = c.remaining
            c.remaining = lambda: 0 if 'drain' in events else remaining()
            return stop(c)

        steps['stop'] = expire_on_reply

    stopping = steps['stop']

    def timed_stop(c):
        try:
            return stopping(c)
        finally:
            stop_ended.append(time.monotonic())

    steps['stop'] = timed_stop
    restart = steps['restart']
    def check_restart(c):
        result = restart(c)
        if result['ok']:
            assert restart(c) == {'phase': 'restart', 'ok': False, 'code': 'evidence-invalid'}
            stopped = c.published('agent')
            assert not stopped.handoff.consume_restart(stopped.namespace, c.published('stop'), 2**63)
        return result
    steps['restart'] = check_restart
    late = case in ('outside-reap', 'none-until-late')  # These use up the stop budget, so make it small.
    result = launcher['rehearse_launcher'](steps, {'stop': 3} if late else {}, restarts=1,
                                          exit_seconds=0.25 if case == 'outside-reap' else 10)
    assert all(p.returncode is not None for p in children), case
    for child in children:
        if child.stdin is not None:
            child.stdin.close()
    cycle = ['check', 'check', 'copy', 'start', 'request', 'prove', 'drain', 'retire']
    if late:
        # None might still become True, so the whole budget goes by before the refusal.
        # For 'outside-reap' it never can: the shared exited() lost its proof to the other reaper.
        (until, said), = proofs
        # A third of the budget, 1 s, is left then. Near its end the launcher's own deadline would have stopped it.
        assert 0 <= stop_ended[0] - until < 0.9 and said.count(None) > 1, (case, stop_ended[0] - until, said)
    if case in ('good', 'none-then-true', 'group-ending'):
        assert result is None and events == cycle * 2 and runs[0] is not runs[1], (result, events)
        for _, said in proofs if case != 'good' else ():
            assert said[0] is None and said[-1] is True and said.count(True) == 1, (case, said)
    elif case == 'active-loss':
        assert result['phase'] == 'restart' and result['code'] == 'evidence-invalid' and events == cycle, (result, events)
    elif case == 'outside-reap':
        assert result['phase'] == 'stop' and result['code'] == 'store-outcome-unknown', (result, events)
        assert result['cleanup'] == 'unproven' and events == cycle[:6], (result, events)
        assert workspaces[0].capture_ready()
        workspaces[0].close()
    elif case in ('changed-pin', 'changed-project', 'reused-enrollment', 'wrong-token'):
        assert result['phase'] == 'agent' and events == cycle + ['check'], (result, events)
    elif case in (*bad_exits, 'none-until-late', 'bad-stop', 'unknown', 'lost-ack', 'truthy-lease', *bad_proofs):
        assert result['phase'] == 'stop' and result['cleanup'] == 'retained', (result, events)
        assert events == cycle[:{'bad-stop': 5, 'none-until-late': 6, **dict.fromkeys(bad_exits, 6)}.get(case, 7 if case in bad_proofs else 8)], events
        assert result['code'] == 'store-outcome-unknown'
        assert bool(reached) == (case in bad_exits[1:]) and not odd_exit, (case, reached, odd_exit)
        assert workspaces[0].capture_ready(), 'the launcher must keep the stage on stop failure'
        workspaces[0].close()
    else:
        assert result['phase'] == 'agent' and result['cleanup'] == 'stopped' and not runs, (case, result, events)
        before_copy = ('wrong-approval', 'no-retire', 'drift', 'skeleton', 'wrong-origin', 'wrong-sequence')
        assert events == cycle[:1 if case in before_copy else 2 if case == 'unsettled' else 3], events


bad_exits = ('unproven', 'truthy-prove', 'truthy-exit', 'no-returncode')
bad_proofs = ('still-running', 'abnormal-exit', 'lost-proof', 'late-proof', 'changed-binding', 'boolean-revision',
              'unsettled-worker', 'unclean-close', 'not-true', 'extra-field')


if __name__ == '__main__':
    assert all(launcher['_ADAPTERS'][phase] is None for phase in make_phases())
    for scenario in ('good', 'wrong-approval', 'drift', 'unsettled', 'wrong-copy', 'late-change',
                     'window-lost', 'peer-loss', 'active-loss', *bad_exits, 'bad-stop', 'unknown', 'lost-ack',
                     'changed-pin', 'changed-project', 'reused-enrollment', 'no-retire', 'truthy-current',
                     'truthy-lease', 'wrong-token', 'skeleton', 'wrong-origin', 'wrong-sequence', 'outside-reap',
                     'none-then-true', 'none-until-late', 'group-ending',
                     *bad_proofs):
        with tempfile.TemporaryDirectory() as tmp:
            exercise(scenario, Path(tmp))
    print('launcher agent checks passed')
