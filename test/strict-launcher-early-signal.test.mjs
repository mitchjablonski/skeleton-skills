// #75: a signal just before a launcher module blocks signals must not leave them blocked.
// No worker or helper starts here. The stop owner and publish have this case in their own tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EARLY } from './fixtures/early-signal.mjs';

const lib = fileURLToPath(new URL('../lib/', import.meta.url));

test('a signal just before the block starts nothing and leaves no signal blocked', { skip: process.platform !== 'linux' }, () => {
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', String.raw`${EARLY}
import json, os, runpy, subprocess, sys
from types import SimpleNamespace
load = lambda name: runpy.run_path(sys.argv[1] + 'strict-launcher-' + name + '.py')
started, helpers, version = [], [], 'a' * 64
subprocess.Popen = lambda *_, **__: started.append('worker')
context = SimpleNamespace(remaining=lambda: 5.0)
copy = load('capture-copy')['make_materialize']('/node')
final = load('final-capture')['make_final_capture']('/node')
own = load('history')['_OwnTime'](5)
spawn = runpy.run_path(sys.argv[1] + 'strict-supervisor-handoff.py')['_spawn_kept']
launcher = runpy.run_path(sys.argv[1] + 'strict-launcher.py')['_Supervisor']({}, {})
stage = os.open('/', os.O_RDONLY)
out = {
    'copy': early(lambda: copy(context, '/captures', version, version, '/stage', helpers=helpers)),
    'final': early(lambda: final(context, True, stage, '/captures', version, helpers=helpers)),
    'own': early(lambda: own.own_child(lambda: started.append('helper'), None, None, lasting=False)),
    'finish': early(own.finish),
    'spawn': early(lambda: spawn(helpers, lambda: started.append('helper'))),
    'terminal': early(lambda: launcher.in_background(lambda: started.append('restore'))),
}
out.update(started=started + helpers, gone=[own.gone, own.finish()])
print(json.dumps(out))`, lib], { encoding: 'utf8', env: {}, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  const held = [true, true];
  // The helper never started, so finish() can still prove that none is left.
  assert.deepEqual(JSON.parse(result.stdout), { copy: held, final: held, own: held, finish: held,
    spawn: held, terminal: held, started: [], gone: [false, true] });
});
