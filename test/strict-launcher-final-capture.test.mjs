// #75 final capture of the stopped stage. Real capture store and the copy and
// capture workers this file starts. No namespace, agent or display.
import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore, openCaptureStore } from '../lib/strict-capture-store.mjs';
import { computeStrictFillChain } from '../lib/strict-fill-chain.mjs';

const lib = fileURLToPath(new URL('../lib/', import.meta.url));
const test = (name, fn) => storeTest(name, { skip: process.platform !== 'linux' }, fn);
const PLAN = "// outside\n// SKEL[1] first\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n";
const SECRET = 'agent-secret-7f3a';
const SIGNALS = ['SIGALRM', 'SIGINT', 'SIGTERM', 'SIGHUP'];  // What the launcher handles.

function fixture(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), 'skel-final-capture-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.chmodSync(base, 0o700);
  const work = path.join(base, 'work');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'context.txt'), 'context\n');
  fs.writeFileSync(path.join(work, 'src', 'plan.js'), PLAN);
  fs.chmodSync(path.join(work, 'src', 'plan.js'), 0o640);
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  let approved;
  try { approved = captureStrictManifest(fd, [{ path: 'context.txt', mode: 'whole' }, { path: 'src/plan.js', mode: 'fenced' }]); }
  finally { fs.closeSync(fd); }
  const captures = path.join(base, 'captures');
  createCaptureStore(captures).put(approved);
  const scratch = path.join(base, 'scratch');
  fs.mkdirSync(scratch, { mode: 0o700 });
  // Workers that stall just before or just after the store write, for the kill cases.
  const stalls = {};
  for (const where of ['before', 'marker', 'after']) {
    stalls[where] = path.join(base, `stall-${where}.mjs`);
    fs.writeFileSync(stalls[where], `import { runFinalCapture } from ${JSON.stringify(pathToFileURL(lib + 'strict-launcher-final-capture.mjs').href)};
const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
process.exitCode = runFinalCapture(process.argv.slice(2), { ${{ before: 'beforePut', marker: 'afterMarker', after: 'afterPut' }[where]}: stall });\n`);
  }
  // Signals the launcher just before the store write, then goes on. The pause gives a signal that
  // wasn't held the time to stop the worker first, also on a slow machine.
  for (const name of SIGNALS) {
    stalls[name] = path.join(base, `ring-${name}.mjs`);
    fs.writeFileSync(stalls[name], `import { runFinalCapture } from ${JSON.stringify(pathToFileURL(lib + 'strict-launcher-final-capture.mjs').href)};
process.exitCode = runFinalCapture(process.argv.slice(2), { beforePut: () => {
  process.kill(process.ppid, '${name}');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
} });\n`);
  }
  // Leaves its pipe open in another process, as the real worker never does.
  stalls.pipe = path.join(base, 'pipe.mjs');
  fs.writeFileSync(stalls.pipe, `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const held = spawn('/bin/sleep', ['40'], { stdio: ['ignore', 'inherit', 'ignore'] });
fs.writeFileSync(${JSON.stringify(path.join(base, 'held.pid'))}, String(held.pid));
setTimeout(() => {}, 60000);\n`);
  return { base, captures, scratch, approved, stalls };
}

// One stage per case: copy the approved capture, let `edit` play the agent
// through the stage path, then capture through a descriptor opened before it.
function run(f, cases) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', String.raw`
import json, os, runpy, sys
from pathlib import Path
lib, node, captures, scratch, review, approved, cases = sys.argv[1:8]
copy = runpy.run_path(lib + 'strict-launcher-capture-copy.py')['make_materialize'](node)
final = runpy.run_path(lib + 'strict-launcher-final-capture.py')['make_final_capture']
admission = runpy.run_path(lib + 'strict-launch-admission.py')
class Alarm(Exception):
    pass
class Ctx:
    def __init__(self, seconds=20.0):
        self.seconds = seconds
    def remaining(self):
        return self.seconds
out = {}
for name, spec in json.loads(cases).items():
    stage = admission['WorkspaceStage'](Path(scratch), Path(scratch) / name)
    try:
        assert stage.prepare()
        manifest = copy(Ctx(), captures, review, approved, stage.path, helpers=[])
        assert stage.materialized() and stage.bind_capture(manifest, approved)
        fd = os.open(stage.path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            exec(spec['edit'], {'stage': stage.path, 'os': os})
            exec(spec.get('before', ''), globals())
            worker = spec.get('worker')
            capture, helpers = final(node, worker=worker) if worker else final(node), []
            proven = spec.get('proven', True)
            try:
                out[name] = capture(Ctx(spec.get('seconds', 20.0)), proven, fd, captures, approved, helpers=helpers)
            except Alarm:
                out[name] = {'outcome': 'interrupted'}
            exec(spec.get('then', ''), globals())
            assert helpers == [], 'only a worker that may still run stays owned'
        finally:
            os.close(fd)
    finally:
        stage.close()
print(json.dumps(out))
`, lib, process.execPath, f.captures, f.scratch, f.approved.shapeVersion, f.approved.captureVersion,
  JSON.stringify(cases)], { encoding: 'utf8', env: {}, timeout: 120_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(SECRET));
  return JSON.parse(result.stdout);
}

const fill = "p = stage / 'src' / 'plan.js'\np.write_text(p.read_text().replace(\"throw Error('SKEL_TODO');\", 'return 1;'))";

test('captures the filled stage, stores it, and the fill chain accepts it', t => {
  const f = fixture(t);
  const out = run(f, { filled: { edit: fill } });
  assert.equal(out.filled.outcome, 'captured');
  const final = openCaptureStore(f.captures).get(out.filled.captureVersion);
  assert.equal(final.files.find(file => file.path === 'src/plan.js').unixMode, 0o640);
  const chain = computeStrictFillChain(f.approved, final);
  assert.deepEqual(chain.fills, [{ path: 'src/plan.js', fenceId: '1' }]);
  // Capturing the same stage again stores nothing new and answers the same.
  assert.equal(run(f, { again: { edit: fill } }).again.captureVersion, out.filled.captureVersion);
});

test('refuses changed members, links, special files, modes and shapes with fixed codes', t => {
  const f = fixture(t);
  const out = run(f, {
    added: { edit: `(stage / '${SECRET}.txt').write_text('${SECRET}')` },
    removed: { edit: "(stage / 'context.txt').unlink()" },
    renamed: { edit: "os.rename(stage / 'context.txt', stage / 'other.txt')" },
    git: { edit: "(stage / '.git').mkdir()" },
    symlink: { edit: "(stage / 'context.txt').unlink(); os.symlink('/etc/hostname', stage / 'context.txt')" },
    fifo: { edit: "(stage / 'context.txt').unlink(); os.mkfifo(stage / 'context.txt')" },
    hardlink: { edit: "os.link(stage / 'context.txt', stage / 'src' / 'extra')" },
    mode: { edit: fill + "\nos.chmod(stage / 'src' / 'plan.js', 0o755)" },
    shape: { edit: `(stage / 'src' / 'plan.js').write_text('${SECRET}\\n')` },
    unproven: { edit: fill, proven: 1 },
  });
  const outcome = name => out[name].outcome === 'refused' ? out[name].code : out[name].outcome;
  assert.deepEqual(Object.fromEntries(Object.keys(out).map(name => [name, outcome(name)])), {
    added: 'FINAL_MEMBERS', removed: 'FINAL_MEMBERS', renamed: 'FINAL_MEMBERS', git: 'FINAL_MEMBERS',
    symlink: 'FINAL_LINK', fifo: 'FINAL_LINK', hardlink: 'FINAL_LINK', mode: 'FINAL_MODE', shape: 'FINAL_SHAPE',
    unproven: 'not-started',
  });
  assert.deepEqual(fs.readdirSync(f.captures), [`${f.approved.captureVersion}.json`]);
});

test('a kill before the store write is a failure, after it an unknown outcome', t => {
  const f = fixture(t);
  const out = run(f, {
    before: { edit: fill, worker: f.stalls.before, seconds: 3 },
  });
  assert.deepEqual(out.before, { outcome: 'failed' });
  assert.deepEqual(fs.readdirSync(f.captures), [`${f.approved.captureVersion}.json`]);
  // Killed once the store write may have begun, though it hadn't yet.
  assert.deepEqual(run(f, { marker: { edit: fill, worker: f.stalls.marker, seconds: 3 } }).marker, { outcome: 'unknown' });
  assert.deepEqual(fs.readdirSync(f.captures), [`${f.approved.captureVersion}.json`]);
  const later = run(f, { after: { edit: fill, worker: f.stalls.after, seconds: 3 } });
  assert.deepEqual(later.after, { outcome: 'unknown' });
  assert.equal(fs.readdirSync(f.captures).length, 2);
});

test('each signal waits until the worker has ended and its capture is stored', t => {
  const f = fixture(t);
  // Each fills the fence differently, so each stores a capture of its own.
  const out = run(f, Object.fromEntries(SIGNALS.map((name, i) => [name, { edit: fill.replace('return 1;', `return ${i};`), worker: f.stalls[name], before: String.raw`
import signal
def ring(number, frame):
    raise Alarm()
signal.signal(getattr(signal, name), ring)  # The worker sends it.
`, then: String.raw`
try:
    os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG)
    raise AssertionError('a worker is left')
except ChildProcessError:
    pass
out[name]['stored'] = len(os.listdir(captures))  # The approved one, and one for each signal so far.
` }])));
  assert.deepEqual(out, Object.fromEntries(SIGNALS.map((name, i) => [name, { outcome: 'interrupted', stored: i + 2 }])));
});

test('a worker that outlasts its kill is unknown, and is not waited for without limit', t => {
  const f = fixture(t);
  // SIGKILL can't be resisted here, so it is withheld, as if the worker were stuck in the kernel.
  const out = run(f, { stuck: { edit: fill, worker: f.stalls.before, seconds: 1, before: String.raw`
import subprocess, time
real, stuck = subprocess.Popen.kill, []
subprocess.Popen.kill = lambda child: stuck.append(child)
began = time.monotonic()
`, then: String.raw`
took = time.monotonic() - began
subprocess.Popen.kill = real
alive = stuck[0].poll() is None and helpers == stuck  # The launcher can still stop it.
real(stuck[0]); stuck[0].wait(); helpers.clear()
assert alive and len(stuck) == 1 and took < 15, (alive, len(stuck), took)
` } });
  assert.deepEqual(out.stuck, { outcome: 'unknown' });
});

test('a pipe that something else holds open is not waited for without limit', t => {
  const f = fixture(t);
  const out = run(f, { held: { edit: fill, worker: f.stalls.pipe, seconds: 3, before: 'import time\nbegan = time.monotonic()', then: String.raw`
took = time.monotonic() - began
with open(${JSON.stringify(path.join(f.base, 'held.pid'))}) as file:
    os.kill(int(file.read()), 9)  # Still running: this is what held the pipe.
assert took < 20, took
` } });
  assert.deepEqual(out.held, { outcome: 'unknown' });
});
