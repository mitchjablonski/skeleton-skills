// Scratch only. Never merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const ROOT = path.resolve(import.meta.dirname, '..');
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
function run(t, change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chi-'));
  for (const name of fs.readdirSync(ROOT)) if (!['.git', 'node_modules'].includes(name)) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  const file = path.join(dir, 'test/strict-launcher-authority.test.mjs'), text = fs.readFileSync(file, 'utf8'), from = 'result = m["rehearse_launcher"](steps, restarts=restarts';
  assert.equal(text.split(from).length, 2);
  fs.writeFileSync(file, text.replace(from, from + change));
  const r = spawnSync(process.execPath, ['--test', '--test-name-pattern=a stop finalizes only', 'test/strict-launcher-authority.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
  t.diagnostic(`expected status ${r.status} load ${os.loadavg()[0].toFixed(1)}`);
  for (const line of r.stdout.split('\n')) if (/Error: |AssertionError/.test(line)) t.diagnostic('expected ' + line.trim().slice(0, 600));
}
test('short exit budget', t => run(t, ', exit_seconds=0.02'));
for (let n = 0; n < 4; n++) test(`natural ${n}`, t => run(t, ''));
