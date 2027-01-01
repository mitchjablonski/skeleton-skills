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
  R = 'lib/strict-stop-receipt-store.mjs', P = 'lib/strict-launcher-stop-store.py', H = 'lib/strict-protected-history.mjs', U = 'lib/strict-launcher-authority.py', W = 'lib/strict-launcher-authority-worker.mjs';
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
  claim: 'a launch claims the next receipt generation once', final: 'a stop finalizes only', ended: 'an ended session retires only' };
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
function mutant(name, file, from, to, suite = T[file], pattern = '') {
  test(`killed: ${name}`, () => {
    const dir = copy([[file, from, to]]);
    const r = spawnSync(process.execPath, ['--test', ...(pattern ? [`--test-name-pattern=${pattern}`] : []), `test/${suite}.test.mjs`], { cwd: dir, env, encoding: 'utf8' });
    // A timeout on a busy box is not a kill.
    if (/ETIMEDOUT/.test(r.stdout)) assert.fail('INCONCLUSIVE');
    fs.rmSync(dir, { recursive: true, force: true });
    assert.notEqual(r.status, 0, 'SURVIVED');
  });
}
for (const file of Object.keys(T)) test(`control: ${T[file]} ${file}`, () => {
  const dir = copy([]);
  const r = spawnSync(process.execPath, ['--test', `test/${T[file]}.test.mjs`], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(-3000));
});
mutant('bad frame is absent', G, "END_FRAME: 'ended'}.get(self._data, 'invalid')", "END_FRAME: 'ended'}.get(self._data, 'absent')");
mutant('no EOF needed', G, "            if not chunk:\n                self._answer", "            if not chunk or self._data == END_FRAME:\n                self._answer");
mutant('half frame is absent', G, "'invalid' if self._data else 'absent'", "'absent'");
mutant('wrong bytes wait', G, 'elif not END_FRAME.startswith(self._data):', 'elif False:');
mutant('unconfirmed end', N, ' && control.ended()', '');
mutant('end sent twice', N, ' && !ended', '');
mutant('end after hangup', N, 'if (!closed && !ended', 'if (!ended');
mutant('copy still says the agent runs on', K, 'stopsAgent ? STOPPING_COPY', 'stopsAgent ? CONSOLE_COPY');
mutant('restart after an end', L, ' or self.session_end != "absent"', '');
mutant('frame does not stop', L, ' and not self.end_seen()', '');
mutant('signal waits', L, '0 if self.pending else _END_SECONDS', '_END_SECONDS');
mutant('no wait for a late frame', L, '0 if self.pending else _END_SECONDS', '0');
mutant('odd answer kept', L, 'answer if answer in ("ended", "absent") else "invalid"', 'answer or "absent"');
mutant('watch_end anywhere', L, 'self.phase != "console" or supervisor.end_report', 'supervisor.end_report');
mutant('session_end anywhere', L, 'if self.phase != "stop":\n            raise RuntimeError("session end', 'if False:\n            raise RuntimeError("session end');
mutant('generation without an end pipe', C, 'return callable(getattr(end, "final", None)) and _is_open_file(getattr(end, "reader", None))', 'return True');


for (const pattern of Object.values(only)) test(`control: ${pattern}`, () => {
  const dir = copy([]);
  const r = spawnSync(process.execPath, ['--test', `--test-name-pattern=${pattern}`, `test/${REAL}.test.mjs`], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(-3000));
});
test('control: strict-launcher-agent', () => {
  const dir = copy([]);
  const r = spawnSync(process.execPath, ['--test', 'test/strict-launcher-agent.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(-3000));
});
const agent = (name, from, to) => mutant(name, A, from, to, 'strict-launcher-agent');
agent('worker not rechecked', ' or not ns.worker_current())', ')');
agent('registered before the first check', 'is not True or unready():', 'is not True:');
agent('no deadline recheck', ' or context.remaining() <= 0\n', '\n');
agent('no recheck after registration', ' or unready() or context.remaining() <= 0\n', '\n');
agent('unknown registration releases', 'type(run.stops.register()) is not int', 'run.stops.register() == "never"');
agent('tombstone not required', ' or run.stops.retire(observed) is not True', ' or run.stops.retire(observed) == "never"');
agent('proof of another namespace', ' or proof.namespace is not namespace:', ':');
const real = (name, file, from, to, which) => mutant(name, file, from, to, REAL, only[which]);
real('stale active generation taken over', R, '        record.activeGeneration !== null) return null;\n    const seq = safeInt(record.highestGeneration + 1,', '        false) return null;\n    if (record.activeGeneration !== null) return record.activeGeneration;\n    const seq = safeInt(record.highestGeneration + 1,', 'claim');
real('unpinned store', R, '    if (!Object.hasOwn(record, "enrollmentNonce") || stopStoreInstanceId(record, record.enrollmentNonce) !== instanceId ||\n        record.activeGeneration !== null) return null;', '    if (record.activeGeneration !== null) return null;', 'claim');
real('registration repeated', P, '        if operation in self._done:', '        if False:', 'claim');
real('another generation retired', P, ' or observed["generationSequence"] != self.sequence', '', 'claim');
real('frame alone finalizes', U, 'history != ("history-ended" if ended else "history-checked")', 'False', 'final');
real('ended accepted as live', U, 'history != ("history-ended" if ended else "history-checked")', 'ended and history != "history-ended"', 'ended');
real('live accepted as ended', U, 'history != ("history-ended" if ended else "history-checked")', 'not ended and history != "history-checked"', 'ended');
real('revocation not checked in the store', H, 'record.current.admissions !== admissions', 'false', 'ended');
real('worker never says ended', W, 'history = "history-ended";', ';', 'ended');
real('partial frame treated as none', A, 'ending not in ("absent", "ended")', 'False', 'final');
real('wrong retirement schema', A, '(_ENDED if ended else "strict-launcher-authority-retirement/v1")', '"strict-launcher-authority-retirement/v1"', 'final');
real('capture outcome ignored', A, 'found["captureVersion"] if found["outcome"] == "captured" else None', 'found.get("captureVersion", "a" * 64)', 'final');
real('request custody not confirmed', A, 'retain_request=lambda _, sent: run.stops.retain(sent)', 'retain_request=lambda _, sent: True', 'final');
