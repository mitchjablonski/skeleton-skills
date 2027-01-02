// #75 agent host copy of the approved capture. Real capture store, no processes
// beyond the copy worker and the Python driver this file starts.
import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureStrictManifest } from '../lib/strict-capture.mjs';
import { createCaptureStore } from '../lib/strict-capture-store.mjs';
import { materializeApproved } from '../lib/strict-launcher-capture-copy.mjs';

const lib = fileURLToPath(new URL('../lib/', import.meta.url));
const skip = process.platform !== 'linux';
const test = (name, fn) => storeTest(name, { skip }, fn);
const PLAN = '// outside\n// SKEL[1] first\nbody\n// /SKEL[1]\n';
const FILES = [['context.txt', 'context\n', 0o640, 'whole'], ['src/plan.js', PLAN, 0o755, 'fenced'],
  ['src/deep/notes.txt', 'notes\n', 0o600, 'whole']];

function fixture(t, files = FILES) {
  const base = fs.mkdtempSync(path.join(storeRoot(), 'skel-capture-copy-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.chmodSync(base, 0o700);
  const work = path.join(base, 'work');
  for (const [name, text, mode] of files) {
    fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    fs.writeFileSync(path.join(work, name), text);
    fs.chmodSync(path.join(work, name), mode);
  }
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  let capture;
  try { capture = captureStrictManifest(fd, files.map(([p, , , mode]) => ({ path: p, mode }))); }
  finally { fs.closeSync(fd); }
  const captures = path.join(base, 'captures');
  createCaptureStore(captures).put(capture);
  const scratch = path.join(base, 'scratch');
  fs.mkdirSync(scratch, { mode: 0o700 });
  return { base, captures, scratch, stage: path.join(scratch, 'stage'), capture,
    blob: id => path.join(captures, `${id}.json`) };
}

const code = fn => { try { fn(); } catch (error) { return error.code ?? error.message; } assert.fail('no refusal'); };
const copy = (f, options, stage = f.stage) =>
  materializeApproved(f.captures, stage, f.capture.shapeVersion, f.capture.captureVersion, 5, options);

test('copies the approved pair with its modes into a fresh private stage', t => {
  const f = fixture(t);
  const manifest = copy(f);
  assert.deepEqual(manifest, [['context.txt', 'whole'], ['src/deep/notes.txt', 'whole'], ['src/plan.js', 'fenced']]);
  for (const [name, text, mode] of FILES) {
    const info = fs.lstatSync(path.join(f.stage, name));
    assert.equal(info.mode & 0o7777, mode);
    assert.equal(fs.readFileSync(path.join(f.stage, name), 'utf8'), text);
  }
  for (const dir of ['', 'src', 'src/deep']) assert.equal(fs.lstatSync(path.join(f.stage, dir)).mode & 0o7777, 0o700);
  const fd = fs.openSync(f.stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    assert.equal(captureStrictManifest(fd, manifest.map(([p, mode]) => ({ path: p, mode }))).captureVersion,
      f.capture.captureVersion);
  } finally { fs.closeSync(fd); }
  // A stage is never reused, even for the same pair.
  assert.equal(code(() => copy(f)), 'EEXIST');
});

test('refuses a stored copy that does not match its pair, before creating the stage', t => {
  const f = fixture(t);
  const other = 'e'.repeat(64);
  fs.copyFileSync(f.blob(f.capture.captureVersion), f.blob(other));
  assert.match(code(() => materializeApproved(f.captures, f.stage, f.capture.shapeVersion, other, 5)), /identity mismatch/);
  assert.equal(code(() => materializeApproved(f.captures, f.stage, 'f'.repeat(64), f.capture.captureVersion, 5)), 'review-pair');
  // Same name, changed bytes: the rebuilt identity no longer matches.
  const blob = f.blob(f.capture.captureVersion), stored = JSON.parse(fs.readFileSync(blob, 'utf8'));
  stored.files[0].text = 'other\n';
  fs.chmodSync(blob, 0o600);
  fs.writeFileSync(blob, JSON.stringify(stored) + '\n');
  assert.ok(code(() => copy(f)));
  assert.throws(() => fs.lstatSync(f.stage), { code: 'ENOENT' });
});

test('refuses a stored name with .. or a leading slash, before creating the stage', t => {
  const f = fixture(t);
  const blob = f.blob(f.capture.captureVersion), original = fs.readFileSync(blob, 'utf8');
  for (const name of ['../escape.txt', '/abs.txt', 'src/../../x', 'src//x']) {
    const stored = JSON.parse(original);
    stored.files[0].path = name;
    fs.writeFileSync(blob, JSON.stringify(stored) + '\n');
    assert.ok(code(() => copy(f)), name);
    assert.throws(() => fs.lstatSync(f.stage), { code: 'ENOENT' }, name);
  }
  assert.throws(() => fs.lstatSync(path.join(f.scratch, '..', 'escape.txt')), { code: 'ENOENT' });
});

test('refuses set-id and sticky modes', t => {
  for (const mode of [0o4755, 0o2755, 0o1644]) {
    const f = fixture(t, [['run.sh', 'echo\n', mode, 'whole']]);
    assert.equal(code(() => copy(f)), 'capture-mode');
  }
});

test('refuses a file that appears in the stage during the copy', t => {
  const f = fixture(t);
  assert.equal(code(() => copy(f, { afterFile: name => name === 'context.txt'
    && fs.writeFileSync(path.join(f.stage, 'extra'), 'x') })), 'stage-changed');
  // A planted name the copy is about to write is refused, never overwritten.
  const g = fixture(t);
  assert.equal(code(() => copy(g, { afterFile: name => name === 'src/deep/notes.txt'
    && fs.writeFileSync(path.join(g.stage, 'src', 'plan.js'), 'planted', { flag: 'wx' }) })), 'EEXIST');
  assert.equal(fs.readFileSync(path.join(g.stage, 'src', 'plan.js'), 'utf8'), 'planted');
  // The planted file sits where a directory is expected next.
  const h = fixture(t);
  assert.equal(code(() => copy(h, { afterFile: name => name === 'context.txt'
    && fs.writeFileSync(path.join(h.stage, 'src'), 'planted') })), 'EEXIST');
  assert.equal(fs.readFileSync(path.join(h.stage, 'src'), 'utf8'), 'planted');
  // A replaced file is caught by the final census.
  const k = fixture(t);
  assert.equal(code(() => copy(k, { afterFile: name => {
    if (name !== 'src/plan.js') return;
    const target = path.join(k.stage, 'context.txt');
    fs.rmSync(target);
    fs.writeFileSync(target, 'context\n', { mode: 0o640 });
  } })), 'stage-changed');
});

test('a deadline in the middle of the copy refuses and leaves the stage unusable', t => {
  const f = fixture(t);
  let clock = 0;
  const options = { now: () => clock, afterFile: () => { clock += 10; } };
  assert.equal(code(() => copy(f, options)), 'deadline');
  assert.deepEqual(fs.readdirSync(f.stage), ['context.txt']);
  clock = 0;
  assert.equal(code(() => copy(f, { now: () => clock })), 'EEXIST');
  assert.equal(code(() => materializeApproved(f.captures, f.stage + '2', f.capture.shapeVersion,
    f.capture.captureVersion, 0)), 'invalid-request');
});

function python(f, body, ...args) {
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', String.raw`
import json, os, runpy, signal, sys, time
lib, node, captures, stage, review, capture = sys.argv[1:7]
make = runpy.run_path(lib + 'strict-launcher-capture-copy.py')['make_materialize']
helpers = []  # What the launcher would still own.
class Context:
    def __init__(self, seconds):
        self.seconds = seconds
    def remaining(self):
        return self.seconds
` + body, lib, process.execPath, f.captures, f.stage, f.capture.shapeVersion, f.capture.captureVersion, ...args],
  { encoding: 'utf8', env: {}, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('the host wrapper runs the fixed worker and returns tuples, or None', t => {
  const f = fixture(t);
  const out = python(f, String.raw`
m = make(node)
first = m(Context(10.0), captures, review, capture, stage, helpers=helpers)
again = m(Context(10.0), captures, review, capture, stage, helpers=helpers)
refusals = [make('relative/node'), make(True),
  m(Context(True), captures, review, capture, stage + 'b', helpers=helpers),
  m(Context(float('nan')), captures, review, capture, stage + 'c', helpers=helpers),
  m(Context(0), captures, review, capture, stage + 'd', helpers=helpers),
  m(Context(10.0), captures, review.upper(), capture, stage + 'e', helpers=helpers),
  m(Context(10.0), captures, review, capture, stage + '/../f', helpers=helpers),
  m(Context(10.0), captures, review, capture, stage + '\n', helpers=helpers)]
print(json.dumps({'first': [list(e) for e in first], 'tuple': type(first) is tuple and all(type(e) is tuple for e in first),
                  'again': again, 'refusals': refusals, 'owned': len(helpers)}))
`);
  assert.deepEqual(out.first, [['context.txt', 'whole'], ['src/deep/notes.txt', 'whole'], ['src/plan.js', 'fenced']]);
  assert.equal(out.tuple, true);
  assert.equal(out.again, null);
  assert.equal(out.owned, 0);
  assert.deepEqual(out.refusals, [null, null, null, null, null, null, null, null]);
  for (const suffix of ['b', 'c', 'd', 'e']) assert.throws(() => fs.lstatSync(f.stage + suffix), { code: 'ENOENT' });
});

test('an interruption waits until the worker is reaped, and a timeout kills it', t => {
  const f = fixture(t);
  const out = python(f, String.raw`
seen = []
class Stop(Exception):
    pass
def handler(number, frame):
    seen.append(number)
    raise Stop()
signal.signal(signal.SIGALRM, handler)
m = make(node)
signal.setitimer(signal.ITIMER_REAL, 0.02)  # Fires while the worker starts.
try:
    result = m(Context(30.0), captures, review, capture, stage, helpers=helpers)
    raised = False
except Stop:
    raised = True
def reaped():
    try:
        os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG)
    except ChildProcessError:
        return True  # No child of ours is left, running or unreaped.
    return False
signal.setitimer(signal.ITIMER_REAL, 0)
timed = m(Context(0.001), captures, review, capture, stage + 't', helpers=helpers)
print(json.dumps({'raised': raised, 'seen': seen, 'staged': sorted(os.listdir(stage)),
                  'reaped': reaped(), 'timed': timed, 'owned': len(helpers)}))
`);
  // The alarm arrived during the copy, was held, and raised only after the reap.
  assert.equal(out.raised, true);
  assert.deepEqual(out.seen, [14]);
  assert.deepEqual(out.staged, ['context.txt', 'src']);
  assert.equal(out.reaped, true);
  assert.equal(out.timed, null);
  assert.equal(out.owned, 0);
});

test('a copy worker that outlasts its kill refuses, and is not waited for without limit', t => {
  const f = fixture(t);
  const out = python(f, String.raw`
import subprocess
real, stuck = subprocess.Popen.kill, []
subprocess.Popen.kill = lambda child: stuck.append(child)  # As if the worker were stuck in the kernel.
m = make(node)
stall = os.path.join(os.path.dirname(stage), 'stall.mjs')
with open(stall, 'w') as file:
    file.write('setTimeout(() => {}, 60000);')
m.__globals__['_WORKER'] = stall
began = time.monotonic()
result = m(Context(1.0), captures, review, capture, stage, helpers=helpers)
took = time.monotonic() - began
alive = stuck[0].poll() is None and helpers == stuck  # The launcher can still stop it.
real(stuck[0]); stuck[0].wait()
print(json.dumps({'result': result, 'alive': alive, 'quick': took < 15}))
`);
  assert.deepEqual(out, { result: null, alive: true, quick: true });
});

test('joins the real admission stage: prepare, copy, materialized, bind and capture_ready', t => {
  const f = fixture(t);
  const out = python(f, String.raw`
from pathlib import Path
admission = runpy.run_path(lib + 'strict-launch-admission.py')
def admitted(stage_path, change):
    stage = admission['WorkspaceStage'](Path(stage_path).parent, Path(stage_path))
    try:
        steps = [stage.prepare()]
        manifest = make(node)(Context(10.0), captures, review, capture, stage.path, helpers=helpers)
        steps += [type(manifest) is tuple, stage.materialized(), stage.bind_capture(manifest, capture)]
        if change:
            target = Path(stage_path) / 'src' / 'plan.js'
            target.write_text(target.read_text().replace('body', 'other'))
        steps.append(stage.capture_ready())
        return steps
    finally:
        stage.close()
print(json.dumps({'clean': admitted(stage, False), 'changed': admitted(stage + '2', True)}))
`);
  assert.deepEqual(out.clean, [true, true, true, true, true]);
  assert.deepEqual(out.changed, [true, true, true, true, false]);
});
