// Scratch only. Never merged. How much of the agent and stop deadlines the fixture launches use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const ROOT = path.resolve(import.meta.dirname, '..');
test('phase times', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'time-')), log = path.join(dir, 'times.txt');
  for (const name of fs.readdirSync(ROOT)) if (!['.git', 'node_modules'].includes(name)) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const edit = (file, pairs) => {
    let text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [from, to] of pairs) { assert.equal(text.split(from).length, 2, from); text = text.replace(from, () => to); }
    fs.writeFileSync(path.join(dir, file), text);
  };
  const say = what => `open(${JSON.stringify(log)}, "a").write(${what} + "\\n")`;
  edit('lib/strict-launcher.py', [
    ['        try:\n            code = "step-failed" if self.pending and not stopping', '        begun_here = _now()\n        try:\n            code = "step-failed" if self.pending and not stopping'],
    ['        finally:\n            self.context = None\n', `        finally:\n            self.context = None\n            if phase in ("agent", "stop"):\n                ${say('"%s %.3f of %s" % (phase, _now() - begun_here, self.deadlines[phase])')}\n`]]);
  edit('lib/strict-launcher-agent.py', [['type(run.stops.register()) is not int', '_timed(run.stops.register) is not int'],
    ['class GatedNamespace:', `def _timed(call):\n    begun = time.monotonic()\n    answer = type(call())\n    ${say('"register %.3f" % (time.monotonic() - begun)')}\n    return answer\n\n\nclass GatedNamespace:`]]);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  for (let n = 0; n < 4; n++) {
    fs.appendFileSync(log, `load ${os.loadavg().map(x => x.toFixed(1)).join(' ')} cpus ${os.cpus().length}\n`);
    const r = spawnSync(process.execPath, ['--test', '--test-name-pattern=the real agent phase starts nothing', 'test/strict-launcher-authority.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
    fs.appendFileSync(log, `status ${r.status}\n`);
  }
  for (const line of fs.readFileSync(log, 'utf8').trim().split('\n')) t.diagnostic('expected ' + line);
});
