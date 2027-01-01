// #75 agent stop owner with plain child processes this file starts. No
// namespace, Bubblewrap or display: the census is a stand-in over our pids.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
