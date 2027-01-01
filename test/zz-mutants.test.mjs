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
const T = { [S]: 'strict-launcher-agent-stop' }, unused = { [G]: 'strict-protected-generation', [L]: 'strict-launcher', [C]: 'strict-launcher-console', [N]: 'strict-control-session', [K]: 'strict-control-session' };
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
mutant('worker nested pid', S, 'or not _int(inner, 2) or', 'or');
mutant('worker is init', S, 'pid in (init.pid, namespace.wrapper.pid)', 'pid in (namespace.wrapper.pid,)');
mutant('worker is wrapper', S, 'pid in (init.pid, namespace.wrapper.pid)', 'pid in (init.pid,)');
mutant('worker fd is init fd', S, ' or pidfd == init.pidfd', '');
mutant('worker older', S, '_int(started, init.started)', '_int(started, 0)');
mutant('pins closed before exit', S, 'entry is None or not entry[3]:\n            return False\n        before', 'entry is None:\n            return False\n        before');
mutant('since after init', S, ' or init.since > init.started', '');
mutant('wrapper tick', S, 'not _int(started, 0) or ', '');
mutant('no stop proof', S, '\n                or self.prove(namespace, deadline) is not True', '');
mutant('worker exit', S, 'not _gone(worker.pidfd) or ', '');
mutant('boot id', S, 'not _BOOT_ID.fullmatch(boot)', 'False');
mutant('pins rechecked', S, '!= (init, worker, started)', '== ()');
mutant('final deadline', S, '                    or time.monotonic() > deadline):\n                return None\n        except (OSError, ValueError):', '                    ):\n                return None\n        except (OSError, ValueError):');
mutant('SIGTERM target', S, '(_worker(namespace) or pin).pidfd', 'pin.pidfd');
mutant('worker fd closed', S, 'for pinned in (_pin(namespace), worker):', 'for pinned in (_pin(namespace),):');
mutant('pins closed twice', S, 'return entry[4] or self._close_pins(entry)', 'return self._close_pins(entry)');
mutant('malformed worker retired', S, 'settled = worker is not None or getattr(namespace, "worker", None) is None', 'settled = True');
