// Scratch only. Never merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const ROOT = path.resolve(import.meta.dirname, '..');
const S = 'lib/strict-launcher-agent-stop.py', G = 'lib/strict-protected-generation.py', L = 'lib/strict-launcher.py',
  C = 'lib/strict-launcher-console.py', N = 'lib/strict-control-session.mjs', K = 'lib/strict-control-console.mjs', A = 'lib/strict-launcher-agent.py',
  R = 'lib/strict-stop-receipt-store.mjs', Q = 'lib/strict-supervisor-handoff.py', P = 'lib/strict-launcher-stop-store.py', H = 'lib/strict-protected-history.mjs', U = 'lib/strict-launcher-authority.py', W = 'lib/strict-launcher-authority-worker.mjs';
function copy(edits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-'));
  for (const name of fs.readdirSync(ROOT)) if (!['.git', 'node_modules'].includes(name)) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  for (const [file, from, to] of edits) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.equal(text.split(from).length, 2, `${file}: ${from}`);
    fs.writeFileSync(path.join(dir, file), text.replace(from, () => to));
  }
  return dir;
}
const T = { [G]: 'strict-protected-generation', [L]: 'strict-launcher', [C]: 'strict-launcher-console', [N]: 'strict-control-session', [K]: 'strict-control-session' };
// The agent's rules, by the launcher check, and by the real authority and stores, one test each.
const REAL = 'strict-launcher-authority', only = {
  claim: 'a launch claims the next receipt generation once', final: 'a stop finalizes only', ended: 'an ended session retires only', slow: 'the stop store waits for' };
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
function mutant(name, file, from, to, suite = T[file], pattern = '', hangs = '') {
  test(`killed: ${name}`, () => {
    const dir = copy([[file, from, to]]);
    const r = spawnSync(process.execPath, ['--test', ...(pattern ? [`--test-name-pattern=${pattern}`] : []), `test/${suite}.test.mjs`], { cwd: dir, env, encoding: 'utf8' });
    // A timeout on a busy box is not a kill.
    if (/ETIMEDOUT/.test(r.stdout) && !(hangs && (r.stdout.match(/^not ok .*$/gm) ?? []).every(line => line.includes(hangs)))) assert.fail('INCONCLUSIVE');
    fs.rmSync(dir, { recursive: true, force: true });
    assert.notEqual(r.status, 0, 'SURVIVED');
  });
}
test('control: strict-launcher-agent', () => {
  const dir = copy([]);
  const r = spawnSync(process.execPath, ['--test', 'test/strict-launcher-agent.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(-3000));
});
const agent = (name, from, to) => mutant(name, A, from, to, 'strict-launcher-agent');
agent('worker not rechecked', ' or not ns.worker_current())', ')');
agent('registered before the first check', 'is not True or unready():', 'is not True:');
agent('no recheck after registration', ' or unready()\n', '\n');
agent('unknown registration releases', 'type(run.stops.register(context.remaining())) is not int', 'run.stops.register(context.remaining()) == "never"');
agent('tombstone not required', ' or run.stops.retire(observed, context.remaining()) is not True', ' or run.stops.retire(observed, context.remaining()) == "never"');
agent('proof of another namespace', ' or proof.namespace is not namespace:', ':');
agent('helpers not owned', '        context.own_child(lambda: run.stops.helpers, _kill_all, _all_gone, lasting=False)\n', '');
agent('helper still there counts as gone', 'all(process.poll() is not None for process in helpers)', 'True');
