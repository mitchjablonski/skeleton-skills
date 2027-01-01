// Scratch only. Never merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const ROOT = path.resolve(import.meta.dirname, '..');
const S = 'lib/strict-launcher-agent-stop.py', G = 'lib/strict-protected-generation.py', L = 'lib/strict-launcher.py',
  C = 'lib/strict-launcher-console.py', N = 'lib/strict-control-session.mjs', K = 'lib/strict-control-console.mjs', A = 'lib/strict-launcher-agent.py';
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
const T = { [S]: 'strict-launcher-agent-stop', [G]: 'strict-protected-generation', [L]: 'strict-launcher', [C]: 'strict-launcher-console', [N]: 'strict-control-session', [K]: 'strict-control-session' };
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
function mutant(name, file, from, to) {
  test(`killed: ${name}`, () => {
    const dir = copy([[file, from, to]]);
    const r = spawnSync(process.execPath, ['--test', `test/${T[file]}.test.mjs`], { cwd: dir, env, encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.notEqual(r.status, 0, 'SURVIVED');
  });
}
for (const file of Object.keys(T)) test(`control: ${T[file]} ${file}`, () => {
  const dir = copy([]);
  const r = spawnSync(process.execPath, ['--test', `test/${T[file]}.test.mjs`], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout.slice(-3000));
});
mutant('worker type', S, 'type(pin) is not WorkerPin or ', '');
mutant('worker is init', S, 'pin.pid in (init.pid, namespace.wrapper.pid)', 'pin.pid in (namespace.wrapper.pid,)');
mutant('worker is wrapper', S, 'pin.pid in (init.pid, namespace.wrapper.pid)', 'pin.pid in (init.pid,)');
mutant('worker fd is init fd', S, ' or pin.pidfd == init.pidfd', '');
mutant('worker older', S, '_int(pin.started, init.started)', '_int(pin.started, 0)');
mutant('worker namespace', S, 'or pin.pid_namespace != init.pid_namespace\n', '\n');
mutant('since after init', S, ' or init.since > init.started', '');
mutant('wrapper tick', S, 'not _int(started, 0) or ', '');
mutant('no stop proof', S, '\n                or self.prove(namespace, deadline) is not True', '');
mutant('worker exit', S, 'not _gone(worker.pidfd) or ', '');
mutant('boot id', S, 'not _BOOT_ID.fullmatch(boot)', 'False');
mutant('pins rechecked', S, '!= (init, worker, started)', '== ()');
mutant('final deadline', S, '                    or time.monotonic() > deadline):\n                return None\n        except (OSError, ValueError):', '                    ):\n                return None\n        except (OSError, ValueError):');
mutant('SIGTERM target', S, '(_worker(namespace) or pin).pidfd', 'pin.pidfd');
mutant('worker fd closed', S, 'for pinned in (pin, worker):', 'for pinned in (pin,):');
mutant('malformed worker retired', S, "settled = False  # Its descriptor can't", "pass  # Its descriptor can't");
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

// The ordering question: registration after verify and before release.
const check = 'test/live/strict-launcher-agent-check.py';
function ordering(name, store, answer, code, cleanup, more = []) {
  test(`ordering: ${name}`, () => {
    const dir = copy([
      ...(store ? [['lib/strict-bootstrap-plan.py', '_STORE_PHASES = ("history", "authority", "stop"', '_STORE_PHASES = ("history", "authority", "agent", "stop"']] : []),
      [A, '        if context.release_agent(ns.release) is not True', `        try:
            with context.mutation():
                if host.register(ns) is not True:
                    raise RuntimeError("registration unknown")
        except ValueError:
            raise
        if context.release_agent(ns.release) is not True`],
      [check, '        def terminate(self, ns):', `        def register(self, ns):
            checks.append('register')
            assert not ns.release_attempted
            ${answer}

        def terminate(self, ns):`],
      [check, '    for scenario in (\'good\', \'wrong-approval\'', `    with tempfile.TemporaryDirectory() as tmp:
        exercise('registration', Path(tmp))
    print('ordering checked')
    sys.exit(0)
    for scenario in ('good', 'wrong-approval'`],
      [check, '    if case in blocked:\n', `    if case == 'registration':
        assert (result['phase'], result['code'], result['cleanup']) == ('agent', '${code}', '${cleanup}'), result
        assert not releases and not handles[0].release_attempted and handles[0].gate.closed
        assert not (root / 'ran-0').exists() and handles[0].wrapper.returncode is not None
        assert events == cycle[:4] and ('register' in checks) is ${store ? 'True' : 'False'}, (events, checks)
        workspaces[0].close()
    elif case in blocked:\n`], ...more]);
    const r = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', check], { cwd: dir, env: {}, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr.slice(-2500));
    assert.equal(r.stdout, 'ordering checked\n');
  });
}
ordering('an unknown registration never releases', true, 'return None', 'store-outcome-unknown', 'retained');
ordering('a raised registration never releases', true, "raise OSError('reply lost')", 'store-outcome-unknown', 'retained');
ordering('a deadline in registration never releases', true, 'os.kill(os.getpid(), signal.SIGALRM); time.sleep(1)', 'store-outcome-unknown', 'retained');
ordering('today mutation() is refused in the agent phase', false, 'return True', 'step-failed', 'stopped');
