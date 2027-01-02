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
adapter = load('launcher-agent')
# The fixture's ordinary child stands in for both the wrapper and the gated
# worker. Simulate the namespace fields only in this test module.
def observe_worker(init, pid, pidfd):
    init.samples += 1
    if init.samples == 4 and init.drop_at_release:
        return None
    if init.pid != pid or init.fd != pidfd or init.gone:
        return None
    return dict(pid=pid, started=init.started, namespacePid=2)


def pin_fixture(ns):
    ns.init = SimpleNamespace(pid=ns.wrapper.pid, fd=ns.wrapper.pid, started=ns.wrapper_started, gone=False,
                              samples=0, drop_at_release=False)
    return ns.pin_worker(ns.init.pid, ns.init.fd)


adapter['GatedNamespace'].pin_worker.__globals__['_worker_identity'] = observe_worker
make_phases = adapter['make_phases']
readiness = load('launcher-readiness')['make_adapter']
manifest = (('source', 'whole'),)
payload = b'approved\n'
sleep = ['/bin/sleep', '60']
waiting = """
import os, sys
fd = int(sys.argv[1])
if os.read(fd, 1) != b'G':
    sys.exit(2)
os.close(fd)
with open(sys.argv[2], 'xb') as marker:
    marker.write(b'ran')
os.execv(sys.argv[3], sys.argv[3:])
"""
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


def straggler(ends):
    """A helper killed at its time limit, but not gone: at first, or ever."""
    until = time.monotonic() + (0.3 if ends else 60)
    return SimpleNamespace(kill=lambda: None, poll=lambda: -9 if time.monotonic() >= until else None)


def ok(c):
    return {'phase': c.phase, 'ok': True}


def exercise(case, root):
    events, children, runs, workspaces, listeners = [], [], [], [], []
    handles, releases, checks = [], [], []
    odd_exit, reached = [], []  # What exited() says once, straight after prove(); the odd cases that got there.
    claims, retired = [], []  # What each launch's stop store was asked for.
    kept, released = [], []  # The stop store's own helpers, and what teardown released.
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
        if case in (*stragglers, *copies):
            c.own(lambda: 'lease', lambda _: released.append('lease') is None)
            c.own_stream(lambda: 'pipes', lambda _: released.append(kept[0].poll()) is None)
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
            if handles and not handles[-1].release_attempted:
                checks.append('lease')
                if case == 'late-lease' and claims:
                    return False
                return case != 'lost-lease' and e is owner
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
        def materialize(self, c, store, review, capture, path, *, helpers):
            assert (store, review, capture) == ('store', selection['reviewVersion'], selection['captureVersion'])
            events.append('copy')
            source(path)
            if case in copies:
                helpers.append(straggler(case == 'copy-ends'))
                kept.extend(helpers)
                return None
            if case == 'wrong-copy':
                (path / 'source').write_bytes(b'other')
            if case == 'peer-loss':
                listener = c.published('listener').process
                listener.kill()
                listener.wait(timeout=2)
            return manifest

        def current(self, c, g):
            if handles and not handles[-1].release_attempted:
                checks.append('current')
                if case == 'worker-gone' or case == 'late-pin' and claims:
                    handles[-1].init.gone = True
                if case == 'worker-changed':
                    handles[-1].init.started += 1
                if case == 'worker-new-init':
                    handles[-1].init = SimpleNamespace(**vars(handles[-1].init))
                if case == 'stale-window':
                    return False
                if case == 'late-window' and claims:
                    return False
                if case == 'stale-workspace':
                    (c.published('directories')['workspaceStage'].path / 'source').write_bytes(b'changed')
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
                sleep if group or case == 'no-returncode' or case in bad_close else ['/bin/true'])
            reader, writer = os.pipe()
            marker = root / ('ran-' + str(len(runs)))
            class Gate:
                closed = False
                def release(self):
                    assert ns.release_attempted and ns.init is not None and not self.closed
                    assert checks[-6:] == ['verify', *ready, 'claim', *ready]
                    assert ns not in releases and not marker.exists()
                    releases.append(ns)
                    if case == 'truthy-release':
                        return 1
                    if case == 'interrupt-before-send':
                        os.kill(os.getpid(), signal.SIGINT)
                    assert os.write(writer, b'G') == 1
                    if case == 'interrupt-after-send':
                        os.kill(os.getpid(), signal.SIGINT)
                    if case == 'lost-release':
                        raise OSError('reply lost')
                    return True

                def close(self):
                    assert not self.closed
                    self.closed = True
                    os.close(writer)
                    if case == 'failed-close':
                        raise OSError('close failed')
                    if case == 'truthy-close':
                        return 1
                    return True
            child = subprocess.Popen([sys.executable, '-I', '-S', '-c', waiting, str(reader), str(marker), *args],
                                     pass_fds=(reader,), env={}, start_new_session=group,
                                     stdin=subprocess.PIPE if case == 'group-ending' else None)
            os.close(reader)
            children.append(child)
            runs.append(g)
            ns = adapter['GatedNamespace'](child, Gate())
            handles.append(ns)
            if case == 'interrupt-spawn':
                os.kill(os.getpid(), signal.SIGINT)
            return ns

        def verify(self, c, ns):
            assert c.remaining() > 0 and not ns.release_attempted and ns.init is None
            assert ns.wrapper_started > 0 and ns is handles[-1]
            assert any(item.handle is ns for item in c._live().children)
            checks.append('verify')
            if case == 'failed-verify':
                raise OSError('init unavailable')
            if case == 'missing-init':
                return True
            if case == 'missing-worker' or (case == 'restart-missing-worker' and len(handles) == 2):
                ns.init = object()
                return True
            assert pin_fixture(ns)
            ns.init.drop_at_release = case == 'worker-lost-at-release'
            assert ns.pin_worker(ns.init.pid, ns.init.fd) is False
            if case == 'invalid-latch':
                ns.release_attempted = 0  # Falsey is not a fresh gate.
            if case == 'failed-identity':
                ns.wrapper_started += 1
            if case == 'peer-during-verify':
                listeners[-1].kill()
                listeners[-1].wait(timeout=2)
            if case == 'interrupt-verify':
                os.kill(os.getpid(), signal.SIGINT)
            if case == 'late-verify':
                os.kill(os.getpid(), signal.SIGALRM)
            return 1 if case == 'truthy-verify' else True

        def stop_store(self, c):
            assert c.phase == 'agent' and not handles[-1].release_attempted
            n = len(claims) + 1
            class Stops:
                sequence, context = None, dict(projectId='project', sessionId='session', reviewRoundId='round')
                helpers = kept
                def register(self, seconds):
                    assert 0 < seconds <= 30
                    assert checks[-3:] == ['verify', *ready] and not handles[-1].release_attempted
                    checks.append('claim')
                    claims.append(n)
                    if case == 'claim-raises':
                        raise OSError('reply lost')
                    if case in stragglers:
                        kept.append(straggler(case == 'straggler-ends'))
                        raise OSError('helper still there')
                    if case == 'claim-late':
                        os.kill(os.getpid(), signal.SIGALRM)
                    if case == 'claim-interrupted':
                        os.kill(os.getpid(), signal.SIGINT)
                    if case == 'claim-peer-loss':
                        listeners[-1].kill()
                        listeners[-1].wait(timeout=2)
                    if case == 'claim-swaps-pin':
                        handles[-1].init = SimpleNamespace(**vars(handles[-1].init))
                    if case == 'claim-unknown':
                        return None
                    self.sequence = n
                    return n
                def retire(self, observed, seconds):
                    assert 0 < seconds <= 30
                    assert events[-1] == 'drain' and runs[-1].authority.returncode == 0
                    events.append('tombstone')
                    retired.append(observed)
                    if case == 'tombstone-raises':
                        raise OSError('reply lost')
                    return 1 if case == 'tombstone-truthy' else case != 'tombstone-refused'
            return Stops()

        def terminate(self, ns):
            assert ns.gate.closed
            if case in bad_close:
                events.append('force')
            if group:
                return group_stop(ns.wrapper)
            ns.wrapper.kill()

        def exited(self, ns):
            if odd_exit:
                return odd_exit.pop()
            if case in ('active-loss', 'outside-reap', 'no-returncode', *bad_close) and listeners[-1].poll() is None:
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
            assert ns.gate.closed and ns.release_attempted
            events.append('request')
            assert 0 < deadline - started <= 20.001  # Leave 10 of 30 s for writer retirement.
            if group and case != 'group-ending':
                assert ns.wrapper.returncode is None
                os.kill(ns.wrapper.pid, signal.SIGKILL)
                if case == 'outside-reap':
                    ns.wrapper.wait(timeout=2)
            return 'forced' if case != 'bad-stop' else None

        def prove_finalization(self, ns, deadline, proof, member):
            answer = self.prove(ns, deadline)
            if answer is not True or case == 'no-client-proof':
                return None if answer is True else answer
            return proof(object() if case == 'foreign-proof' else ns, 'boot', 'pid:[1]', 1,
                         ns.wrapper.pid + (case == 'foreign-wrapper'), 2,
                         (member('init', 3, 4), member('worker', 5, 6)))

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
            assert events[-1] == 'tombstone'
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
                                          exit_seconds=0.25 if case == 'outside-reap' else 2 if case in ('straggler-stays', 'copy-stays') else 10)
    assert all(p.returncode is not None for p in children), case
    assert all(ns.gate.closed for ns in handles), case
    for child in children:
        if child.stdin is not None:
            child.stdin.close()
    cycle = ['check', 'check', 'copy', 'start', 'request', 'prove', 'drain', 'tombstone', 'retire']
    if late:
        # None might still become True, so the whole budget goes by before the refusal.
        # For 'outside-reap' it never can: the shared exited() lost its proof to the other reaper.
        (until, said), = proofs
        # A third of the budget, 1 s, is left then. Near its end the launcher's own deadline would have stopped it.
        assert 0 <= stop_ended[0] - until < 0.9 and said.count(None) > 1, (case, stop_ended[0] - until, said)
    if case in blocked:
        assert result['phase'] == 'agent' and events == cycle[:4], (case, result, events)
        assert len(handles) == 1 and not releases and not handles[0].release_attempted, case
        assert not (root / 'ran-0').exists() and result['cleanup'] == 'stopped', (case, result)
        assert not claims, 'refused before registration'
    elif case in claimed:
        assert (result['phase'], result['code'], result['cleanup']) == (
            'agent', 'store-outcome-unknown', 'unproven' if case == 'straggler-stays' else 'retained'), (case, result)
        assert released == ([-9] if case == 'straggler-ends' else []), (case, released)
        assert events == cycle[:4] and claims == [1] and not retired, (case, events)
        assert len(handles) == 1 and not releases and not handles[0].release_attempted, case
        assert not (root / 'ran-0').exists()
        workspaces[0].close()
    elif case in copies:
        assert (result['phase'], result['code'], result['cleanup']) == (
            'agent', 'evidence-invalid', 'stopped' if case == 'copy-ends' else 'unproven'), (case, result)
        assert released == ([-9, 'lease'] if case == 'copy-ends' else []), (case, released)
        assert events == cycle[:3] and not handles and not claims, (case, events)
        workspaces[0].close()
    elif case == 'worker-lost-at-release':
        assert result['phase'] == 'agent' and result['code'] == 'store-outcome-unknown', result
        assert result['cleanup'] == 'retained' and len(handles) == 1 and not releases
        assert not (root / 'ran-0').exists() and not handles[0].release_attempted
        assert claims == [1] and not retired
        workspaces[0].close()
    elif case == 'restart-missing-worker':
        assert result['phase'] == 'agent' and result['cleanup'] == 'stopped', result
        assert len(handles) == 2 and claims == [1] and len(retired) == 1 and releases == handles[:1] and not handles[1].release_attempted
        assert (root / 'ran-0').exists() and not (root / 'ran-1').exists()
    elif case in bad_close:
        assert result['phase'] == 'stop' and result['code'] == 'store-outcome-unknown', result
        assert result['cleanup'] == 'unproven' and events == cycle[:4] + ['force'], (result, events)
        assert releases == handles and len(handles) == 1
        workspaces[0].close()
    elif case in uncertain_release:
        assert result['phase'] == 'agent' and result['code'] == 'store-outcome-unknown', result
        assert result['cleanup'] == 'retained' and releases == handles and len(handles) == 1
        assert events == cycle[:4]
        workspaces[0].close()
    elif case in ('good', 'none-then-true', 'group-ending'):
        assert len(releases) == 2 and releases == handles and checks == ['verify', *ready, 'claim', *ready] * 2
        for n, ns in enumerate(handles):
            assert (root / ('ran-' + str(n))).read_bytes() == b'ran'
            try:
                ns.release()
            except RuntimeError:
                pass
            else:
                raise AssertionError('gate reused')
        assert claims == [1, 2] and [(r['generationSequence'], r['retirementKind'], r['quiescenceKind']) for r in retired] == [
            (n, 'checkpoint-restart', 'non-finalizing-forced') for n in claims], retired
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
    elif case in (*bad_exits, 'none-until-late', 'bad-stop', 'unknown', 'lost-ack', 'truthy-lease', *bad_proofs, *bad_tombstones):
        assert result['phase'] == 'stop' and result['cleanup'] == 'retained', (result, events)
        assert events == cycle[:{'bad-stop': 5, 'none-until-late': 6, **dict.fromkeys(bad_exits, 6)}.get(case, 7 if case in bad_proofs else 8 if case in bad_tombstones else 9)], events
        assert result['code'] == 'store-outcome-unknown'
        assert bool(reached) == (case in bad_exits[1:4]) and not odd_exit, (case, reached, odd_exit)
        assert workspaces[0].capture_ready(), 'the launcher must keep the stage on stop failure'
        workspaces[0].close()
    else:
        assert result['phase'] == 'agent' and result['cleanup'] == 'stopped' and not runs, (case, result, events)
        before_copy = ('wrong-approval', 'no-retire', 'drift', 'skeleton', 'wrong-origin', 'wrong-sequence')
        assert events == cycle[:1 if case in before_copy else 2 if case == 'unsettled' else 3], events


blocked = ('missing-worker', 'worker-gone', 'worker-changed', 'worker-new-init',
           'interrupt-spawn', 'failed-verify', 'missing-init', 'truthy-verify', 'invalid-latch', 'peer-during-verify',
           'interrupt-verify', 'late-verify', 'lost-lease', 'stale-window', 'stale-workspace', 'failed-identity')
bad_close = ('failed-close', 'truthy-close')
uncertain_release = ('truthy-release', 'lost-release', 'interrupt-before-send', 'interrupt-after-send')
ready = ['lease', 'current']
stragglers = ('straggler-ends', 'straggler-stays')
copies = ('copy-ends', 'copy-stays')  # The same for the worker that copies the capture.
# The generation is registered, or may be, and the client never ran.
claimed = ('claim-unknown', 'claim-raises', 'claim-late', 'claim-interrupted', 'claim-peer-loss', 'claim-swaps-pin',
           'late-lease', 'late-window', 'late-pin', *stragglers)
bad_exits = ('unproven', 'truthy-prove', 'truthy-exit', 'no-returncode', 'no-client-proof', 'foreign-proof', 'foreign-wrapper')
bad_tombstones = ('tombstone-raises', 'tombstone-truthy', 'tombstone-refused')
bad_proofs = ('still-running', 'abnormal-exit', 'lost-proof', 'late-proof', 'changed-binding', 'boolean-revision',
              'unsettled-worker', 'unclean-close', 'not-true', 'extra-field')


if __name__ == '__main__':
    assert all(launcher['_ADAPTERS'][phase] is None for phase in make_phases())
    for scenario in ('good', 'worker-lost-at-release', 'restart-missing-worker', 'wrong-approval', 'drift', 'unsettled', 'wrong-copy', 'late-change',
                     'window-lost', 'peer-loss', 'active-loss', *bad_exits, 'bad-stop', 'unknown', 'lost-ack',
                     'changed-pin', 'changed-project', 'reused-enrollment', 'no-retire', 'truthy-current',
                     'truthy-lease', 'wrong-token', 'skeleton', 'wrong-origin', 'wrong-sequence', 'outside-reap',
                     'none-then-true', 'none-until-late', 'group-ending',
                     *bad_proofs, *bad_tombstones, *blocked, *copies, *claimed, *uncertain_release, *bad_close):
        with tempfile.TemporaryDirectory() as tmp:
            exercise(scenario, Path(tmp))
    print('launcher agent checks passed')
