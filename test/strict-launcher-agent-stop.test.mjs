// #75 agent stop owner with plain child processes this file starts. No
// namespace, Bubblewrap or display: the census is a stand-in over our pids.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EARLY } from './fixtures/early-signal.mjs';

const lib = fileURLToPath(new URL('../lib/', import.meta.url));
const linux = { skip: process.platform !== 'linux' };

function python(body) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', String.raw`
import json, os, runpy, select, signal, subprocess, sys, time
from types import SimpleNamespace
m = runpy.run_path(sys.argv[1] + 'strict-launcher-agent-stop.py')
InitPin, Owner = m['InitPin'], m['AgentStopOwner']
# The wrapper starts the init, prints its pid and waits for it, as Bubblewrap does.
WRAPPER = '''
import os, signal, sys, time
if sys.argv[1] == 'ignore':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)  # Before the fork: the init ignores it from its start.
pid = os.fork()
if pid == 0:
    time.sleep(60)
    os._exit(0)
signal.signal(signal.SIGTERM, signal.SIG_DFL)
print(pid, flush=True)
os.waitpid(pid, 0)
'''
started_here, members = [], []
def census(ns, since):
    assert ns == 'pid:[4026531836]' and since == 1
    return [p for p in members if not m['_zombie'](p)]
class Ctx:
    def remaining(self):
        return 10.0
class Stage:
    closed = 0
    def close(self):
        self.closed += 1
def launch(mode='term', pinned=True):
    w = subprocess.Popen([sys.executable, '-I', '-S', '-c', WRAPPER, mode], stdout=subprocess.PIPE, env={})
    started_here.append(w)
    init = int(w.stdout.readline())
    members[:] = [init]
    ns = SimpleNamespace(wrapper=w, gate=None, wrapper_started=None, init=None, release_attempted=False)
    if pinned:
        ns.init = InitPin(init, os.pidfd_open(init), 5, 'pid:[4026531836]', 1)
    return ns
def owner(**kw):
    return Owner((lambda c, g: True,), census=census, **kw)
def unreaped(w):
    return w.returncode is None and os.waitid(os.P_PID, w.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
out = {}
try:
` + body.split('\n').map(line => '    ' + line).join('\n') + String.raw`
finally:
    for w in started_here:
        if w.returncode is None:
            os.kill(w.pid, signal.SIGKILL)
            w.wait()
    for pid in members:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
print(json.dumps(out))
`, lib], { encoding: 'utf8', env: {}, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a forced stop proves exit, reaps once and retires once', linux, () => {
  const out = python(String.raw`
o, g, stage = owner(grace_seconds=0.2), object(), Stage()
ns = launch('ignore')
o.own(ns, g, stage)
out['running'] = o.exited(ns)
out['early_retire'] = o.retire(Ctx(), g)
start = time.monotonic()
out['path'] = o.request_stop(ns, start, start + 5)
out['prove'] = o.prove(ns, time.monotonic() + 5)
deadline = time.monotonic() + 5
while o.exited(ns) is not True and time.monotonic() < deadline:
    time.sleep(0.01)
out['exited'] = o.exited(ns)
out['code'] = ns.wrapper.returncode
out['retire'] = o.retire(Ctx(), g)
out['again'] = o.retire(Ctx(), g)
out['stage'] = stage.closed
try:
    os.fstat(ns.init.pidfd)
    out['closed'] = os.readlink('/proc/self/fd/%d' % ns.init.pidfd) != 'anon_inode:[pidfd]'
except OSError:
    out['closed'] = True
`);
  assert.deepEqual(out, { running: false, early_retire: false, path: 'forced', prove: true, exited: true,
    code: -9, retire: true, again: false, stage: 1, closed: true });
});

test('an init that ends on SIGTERM is a graceful stop', linux, () => {
  const out = python(String.raw`
o = owner()
ns = launch('term')
o.own(ns, object(), Stage())
start = time.monotonic()
out['path'] = o.request_stop(ns, start, start + 5)
out['exited'] = o.exited(ns)
`);
  assert.deepEqual(out, { path: 'graceful', exited: true });
});

test('before the init is pinned, nothing proves exit and the wrapper is never reaped', linux, () => {
  const out = python(String.raw`
o = owner()
ns = launch('term', pinned=False)
init = members[0]
o.own(ns, object(), Stage())
try:
    o.request_stop(ns, time.monotonic(), time.monotonic() + 5)
    out['request'] = 'answered'
except RuntimeError:
    out['request'] = 'refused'
o.terminate(ns)
time.sleep(0.3)
out['exited'] = o.exited(ns)
out['prove'] = o.prove(ns, time.monotonic() + 0.2)
out['unreaped'] = unreaped(ns.wrapper)
os.kill(init, signal.SIGKILL)
# A pin with bool or wrong-typed fields is not a pin.
for bad in (InitPin(True, 3, 5, 'pid:[4026531836]', 1), InitPin(init, True, 5, 'pid:[4026531836]', 1),
            InitPin(init, 3, 5, 'net:[4026531836]', 1), (init, 3, 5, 'pid:[4026531836]', 1)):
    ns.init = bad
    out.setdefault('bad', []).append(o.exited(ns))
`);
  assert.deepEqual(out, { request: 'refused', exited: null, prove: false, unreaped: true, bad: [null, null, null, null] });
});

test('a member left after the wrapper ends keeps the wrapper unreaped until it is gone', linux, () => {
  const out = python(String.raw`
o = owner(grace_seconds=0.1)
ns = launch('term')
o.own(ns, object(), Stage())
extra = subprocess.Popen(['/bin/sleep', '60'], env={})
started_here.append(extra)
members.append(extra.pid)
os.kill(members[0], signal.SIGKILL)
ns.wrapper.stdout.close()
deadline = time.monotonic() + 5
while not unreaped(ns.wrapper) and time.monotonic() < deadline:
    time.sleep(0.01)
out['with_member'] = o.exited(ns)
out['prove'] = o.prove(ns, time.monotonic() + 0.2)
out['unreaped'] = unreaped(ns.wrapper)
extra.kill()
extra.wait()
out['after'] = o.exited(ns)
out['code'] = ns.wrapper.returncode
`);
  assert.deepEqual(out, { with_member: null, prove: false, unreaped: true, after: true, code: 0 });
});

test('a wrapper reaped by other code, an unowned handle and odd deadlines stay unproven', linux, () => {
  const out = python(String.raw`
o = owner()
ns = launch('term')
o.terminate(ns)
out['unowned'] = o.exited(ns)
g = object()
o.own(ns, g, Stage())
ns.wrapper.wait()
out['outside'] = o.exited(ns)
out['retire'] = o.retire(Ctx(), g)
out['prove'] = o.prove(ns, True)
ns2 = launch('ignore')
o.own(ns2, object(), Stage())
for started, deadline in ((True, time.monotonic() + 5), (time.monotonic(), time.monotonic() - 1),
                          (time.monotonic(), float('inf'))):
    try:
        o.request_stop(ns2, started, deadline)
        out.setdefault('deadlines', []).append('answered')
    except RuntimeError:
        out.setdefault('deadlines', []).append('refused')
try:
    o.own(ns2, object(), Stage())
    out['twice'] = 'owned'
except RuntimeError:
    out['twice'] = 'refused'
`);
  assert.deepEqual(out, { unowned: null, outside: null, retire: false, prove: false, deadlines: ['refused', 'refused', 'refused'],
    twice: 'refused' });
});

test('current counts only literal true from every observer', linux, () => {
  const out = python(String.raw`
def boom(c, g):
    raise OSError('window gone')
for observers in ((lambda c, g: True, lambda c, g: True), (lambda c, g: True, lambda c, g: 1), (boom,)):
    out.setdefault('current', []).append(Owner(observers, census=census).current(Ctx(), object()))
for bad in ((), [lambda c, g: True], (lambda c, g: True, None)):
    try:
        Owner(bad)
        out.setdefault('built', []).append(True)
    except ValueError:
        out.setdefault('built', []).append(False)
try:
    Owner((lambda c, g: True,), grace_seconds=True)
    out['bool_grace'] = True
except ValueError:
    out['bool_grace'] = False
`);
  assert.deepEqual(out, { current: [true, false, false], built: [false, false, false], bool_grace: false });
});

test('after retire, a reused pidfd number is never signalled and stop refuses', linux, () => {
  const out = python(String.raw`
o, g = owner(grace_seconds=0.1), object()
ns = launch('ignore')
o.own(ns, g, Stage())
start = time.monotonic()
o.request_stop(ns, start, start + 5)
deadline = time.monotonic() + 5
while o.exited(ns) is not True and time.monotonic() < deadline:
    time.sleep(0.01)
out['retire'] = o.retire(Ctx(), g)
other = subprocess.Popen(['/bin/sleep', '60'], env={})
started_here.append(other)
fd = os.pidfd_open(other.pid)
if fd != ns.init.pidfd:
    os.dup2(fd, ns.init.pidfd)
    os.close(fd)
o.terminate(ns)
time.sleep(0.2)
out['survives'] = other.poll() is None
try:
    o.request_stop(ns, time.monotonic(), time.monotonic() + 5)
    out['request'] = 'answered'
except RuntimeError:
    out['request'] = 'refused'
out['prove'] = o.prove(ns, time.monotonic() + 1)
out['exited'] = o.exited(ns)
`);
  assert.deepEqual(out, { retire: true, survives: true, request: 'refused', prove: false, exited: true });
});

test('a failed init signal still kills the wrapper, then reports the error', linux, () => {
  const out = python(String.raw`
o = owner()
ns = launch('ignore')
o.own(ns, object(), Stage())
os.close(ns.init.pidfd)
try:
    o.terminate(ns)
    out['raised'] = None
except OSError as error:
    out['raised'] = error.errno == 9
deadline = time.monotonic() + 5
while not unreaped(ns.wrapper) and time.monotonic() < deadline:
    time.sleep(0.01)
out['wrapper_dead'] = unreaped(ns.wrapper)
out['exited'] = o.exited(ns)
`);
  assert.deepEqual(out, { raised: true, wrapper_dead: true, exited: null });
});

test('only the owner\'s own InitPin class is a pin', linux, () => {
  const out = python(String.raw`
o = owner()
out['same'] = o.InitPin is InitPin
other = runpy.run_path(sys.argv[1] + 'strict-launcher-agent-stop.py')['InitPin']
ns = launch('term')
o.own(ns, object(), Stage())
pin = ns.init
ns.init = other(*pin)
try:
    o.request_stop(ns, time.monotonic(), time.monotonic() + 5)
    out['foreign'] = 'answered'
except RuntimeError:
    out['foreign'] = 'refused'
ns.init = o.InitPin(*pin)
start = time.monotonic()
out['own'] = o.request_stop(ns, start, start + 5)
`);
  assert.deepEqual(out, { same: true, foreign: 'refused', own: 'graceful' });
});

const FINAL = String.raw`
h = runpy.run_path(sys.argv[1] + 'strict-supervisor-handoff.py')
Proof, Member = h['FinalizationProof'], h['FinalizationMember']
WorkerPin = runpy.run_path(sys.argv[1] + 'strict-launcher-agent.py')['WorkerPin']  # What pin_worker sets.
def client(ns, **kw):
    # A separate process of ours stands in for the client that startup will pin.
    child = subprocess.Popen(['/bin/sleep', '60'], env={})
    started_here.append(child)
    members.append(child.pid)
    ns.wrapper_started = m['_started'](ns.wrapper.pid)
    fields = dict(pid=child.pid, pidfd=os.pidfd_open(child.pid), started=6, namespace_pid=2)
    fields.update(kw)
    ns.worker = WorkerPin(**fields)
    return child
def finished(o, ns, child):
    child.kill()
    child.wait()
    o.terminate(ns)
def prove(o, ns, seconds=5):
    return o.prove_finalization(ns, time.monotonic() + seconds, Proof, Member)
`;

test('a finalization proof names the exact init, client and wrapper, and nothing is reaped', linux, () => {
  const out = python(FINAL + String.raw`
o, g, stage = owner(), object(), Stage()
ns = launch('ignore')
o.own(ns, g, stage)
child = client(ns)
out['alive'] = prove(o, ns, 0.1) is None
finished(o, ns, child)
p = prove(o, ns)
out['type'] = type(p) is Proof and all(type(x) is Member for x in p.exited_members)
out['facts'] = (p.namespace is ns and p.boot_id == open('/proc/sys/kernel/random/boot_id').read().strip()
                and p[2:] == ('pid:[4026531836]', 1, ns.wrapper.pid, ns.wrapper_started,
                              (('init', ns.init.pid, 5), ('worker', child.pid, 6))))
until = time.monotonic() + 5
while not unreaped(ns.wrapper) and time.monotonic() < until:
    time.sleep(0.01)
out['unreaped'] = unreaped(ns.wrapper)
def request(kind, code):
    seen = SimpleNamespace(wrapper_returncode=code, stop_kind='finalization-' + kind, proved_at_boot_ns=7)
    return h['prepare_finalization_request'](dict(projectId='p', sessionId='s', reviewRoundId='r'), 1, seen, p,
                                             lambda: SimpleNamespace(capture_version='a' * 64))[1]
out['members'] = [x['role'] for x in json.loads(request('forced', -9))['receipt']['members']]
try:
    request('graceful', 143)
    out['nonzero'] = 'accepted'
except h['StopUnproven'] as error:
    out['nonzero'] = str(error)
out['exited'] = o.exited(ns)
out['retire'] = o.retire(Ctx(), g)
def is_closed(fd):
    try:
        return os.readlink('/proc/self/fd/%d' % fd) != 'anon_inode:[pidfd]'
    except OSError:
        return True
out['closed'] = [is_closed(ns.init.pidfd), is_closed(ns.worker.pidfd)]
out['after'] = prove(o, ns) is None
`);
  assert.deepEqual(out, { alive: true, type: true, facts: true, unreaped: true, members: ['init', 'worker'],
    nonzero: 'finalization-wrapper-unavailable', exited: true, retire: true, closed: [true, true], after: true });
});

test('without an exact client pin the stop is proven but never finalized', linux, () => {
  const out = python(FINAL + String.raw`
o, g = owner(), object()
ns = launch('ignore')
o.own(ns, g, Stage())
child = client(ns)
good = ns.worker
finished(o, ns, child)
bad = dict(missing=None, plain=tuple(good), init_pid=good._replace(pid=ns.init.pid),
           wrapper_pid=good._replace(pid=ns.wrapper.pid), init_fd=good._replace(pidfd=ns.init.pidfd),
           older=good._replace(started=4), boolean=good._replace(started=True),
           as_init=good._replace(namespace_pid=1))
out['finalized'] = []
for name, pin in bad.items():
    ns.worker = pin
    if prove(o, ns) is not None or o.prove(ns, time.monotonic() + 5) is not True:
        out['finalized'].append(name)
ns.worker = good
for name, started in (('none', None), ('bool', True)):
    before, ns.wrapper_started = ns.wrapper_started, started
    if prove(o, ns) is not None:
        out['finalized'].append(name)
    ns.wrapper_started = before
pinned, o._census = ns.init, lambda *_: []
ns.init = pinned._replace(since=6)  # A cutoff after the init's own start.
if prove(o, ns) is not None:
    out['finalized'].append('since')
ns.init = pinned
out['good'] = prove(o, ns) is not None
until = time.monotonic() + 5
while o.exited(ns) is not True and time.monotonic() < until:
    time.sleep(0.01)
ns.worker = bad['plain']
out['retire'] = o.retire(Ctx(), g)
`);
  assert.deepEqual(out, { finalized: [], good: true, retire: false });
});

test('a client still running, a changed pin or a late answer gives no proof', linux, () => {
  const out = python(FINAL + String.raw`
o = owner()
ns = launch('ignore')
o.own(ns, object(), Stage())
child = client(ns)
o._census = lambda *_: []  # Misses the client, whose own pidfd still says it runs.
o.terminate(ns)
out['running'] = [o.prove(ns, time.monotonic() + 5), prove(o, ns) is None]
child.kill()
child.wait()
pin = ns.worker
def swap(*_):
    ns.worker = pin._replace(started=7)
    return []
o._census = swap
out['changed'] = prove(o, ns) is None
ns.worker, o._census = pin, lambda *_: []
g = o.prove_finalization.__globals__
boot = g['_boot_id']
def slow():
    time.sleep(0.3)
    return boot()
g['_boot_id'] = slow
out['late'] = prove(o, ns, 0.2) is None
g['_boot_id'] = lambda: 'not a boot id'
out['boot'] = prove(o, ns) is None
g['_boot_id'] = boot
out['good'] = prove(o, ns) is not None
`);
  assert.deepEqual(out, { running: [true, true], changed: true, late: true, boot: true, good: true });
});

test('SIGTERM goes to the pinned client and SIGKILL to the init', linux, () => {
  const out = python(FINAL + String.raw`
o = owner(grace_seconds=0.3)
ns = launch('term')  # This init would have ended on SIGTERM.
o.own(ns, object(), Stage())
child = client(ns)
start = time.monotonic()
out['path'] = o.request_stop(ns, start, start + 5)
out['client'] = child.wait(5)
out['proof'] = prove(o, ns) is not None
`);
  assert.deepEqual(out, { path: 'forced', client: -15, proof: true });
});

test('a start that fails in the real launcher closes each pin exactly once, and so does a full stop', linux, () => {
  const out = python(FINAL + String.raw`
launcher = runpy.run_path(sys.argv[1] + 'strict-launcher.py')
closes, real = [], os.close
def counting(fd):
    closes.append(fd)
    real(fd)
def run(kind):
    o, seen = owner(), {}
    def agent(c):
        ns = launch('ignore')
        o.own(ns, seen, Stage())
        c.own_child(lambda: ns, o.terminate, o.exited)
        if kind == 'unpinned':
            # Nothing under test can reach this init now, so the test ends it below.
            seen['spare'], ns.init = ns.init.pidfd, None
        c.own_stream(lambda: ns, o.discard)
        if kind not in ('init only', 'unpinned'):
            child = client(ns)
            child.kill()
            child.wait()
        seen.update(ns=ns, fds=[pin.pidfd for pin in (ns.init, getattr(ns, 'worker', None)) if pin])
        if kind == 'malformed':
            ns.worker = ns.worker._replace(started=1)
        closes.clear()  # Starting the children closed pipes whose numbers a pidfd may have taken.
        return dict(phase=c.phase, ok=False, code='step-failed')
    def steps(p):
        return agent if p == 'agent' else lambda c: dict(phase=c.phase, ok=True)
    os.close = counting
    try:
        found = launcher['rehearse_launcher']({p: steps(p) for p in launcher['PHASES']}, exit_seconds=3)
    finally:
        os.close = real
        if 'spare' in seen:
            signal.pidfd_send_signal(seen['spare'], signal.SIGKILL)
            real(seen['spare'])
    counts = [closes.count(fd) for fd in seen['fds']]
    closes.clear()
    again = o.discard(seen['ns'])
    return [found['phase'], found['cleanup'], counts, again]
out['both'], out['init only'] = run('both'), run('init only')
out['malformed'], out['unpinned'] = run('malformed')[1:3], run('unpinned')[1:3]
# discard first or retire first: one of them closes, once.
for first in ('retire', 'discard'):
    o, g = owner(), object()
    ns = launch('ignore')
    o.own(ns, g, Stage())
    child = client(ns)
    early = o.discard(ns)
    finished(o, ns, child)
    until = time.monotonic() + 5
    while o.exited(ns) is not True and time.monotonic() < until:
        time.sleep(0.01)
    os.close = counting
    answers = [o.retire(Ctx(), g), o.discard(ns)] if first == 'retire' else [o.discard(ns), o.retire(Ctx(), g)]
    os.close = real
    out[first] = [early, answers, [closes.count(pin.pidfd) for pin in (ns.init, ns.worker)]]
    closes.clear()
out['stranger'] = owner().discard(ns)
`);
  assert.deepEqual(out, { both: ['agent', 'stopped', [1, 1], true], 'init only': ['agent', 'stopped', [1], true],
    malformed: ['retained', [1, 0]], unpinned: ['unproven', []],
    retire: [false, [true, true], [1, 1]], discard: [false, [true, false], [1, 1]], stranger: false });
});

test('a signal just before the block leaves no signal blocked, and the call can be made again', linux, () => {
  const out = python(FINAL + EARLY + String.raw`
for name in ('retire', 'discard'):
    o, g = owner(), object()
    ns = launch('ignore')
    o.own(ns, g, Stage())
    child = client(ns)
    finished(o, ns, child)
    until = time.monotonic() + 5
    while not unreaped(ns.wrapper) and time.monotonic() < until:
        time.sleep(0.01)
    call = (lambda: o.retire(Ctx(), g)) if name == 'retire' else (lambda: o.discard(ns))
    out[name] = [early(lambda: o.exited(ns)), o.exited(ns), early(call), call()]
`);
  const again = [[true, true], true, [true, true], true];
  assert.deepEqual(out, { retire: again, discard: again });
});

test('a failed close is never hidden by a later discard, and nothing is closed twice', linux, () => {
  const out = python(FINAL + String.raw`
real = os.close
for first in ('discard', 'retire'):
    o, g, closes = owner(), object(), []
    ns = launch('ignore')
    o.own(ns, g, Stage())
    child = client(ns)
    finished(o, ns, child)
    until = time.monotonic() + 5
    while o.exited(ns) is not True and time.monotonic() < until:
        time.sleep(0.01)
    def failing(fd):
        closes.append(fd)
        real(fd)
        if fd == ns.init.pidfd:
            raise OSError(5, 'close failed')
    os.close = failing
    try:
        answer = o.discard(ns) if first == 'discard' else o.retire(Ctx(), g)
        out[first] = [answer, o.discard(ns), o.discard(ns), closes == [ns.init.pidfd, ns.worker.pidfd]]
    finally:
        os.close = real
`);
  assert.deepEqual(out, { discard: [false, false, false, true], retire: [false, false, false, true] });
});
