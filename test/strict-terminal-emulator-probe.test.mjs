// Static self-check for the opt-in N6 emulator probe: every X client goes through
// the wrappers that check display ownership right before it starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./live/strict-terminal-emulator-probe.py', import.meta.url));
const AUDIT = String.raw`
import ast, json, sys
tree = ast.parse(open(sys.argv[1]).read())
calls, env_uses, first = [], [], {}
def name(node):
    return ast.unparse(node.func) if isinstance(node, ast.Call) else None
for fn in ast.walk(tree):
    if not isinstance(fn, ast.FunctionDef):
        continue
    body = [s for s in fn.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant))]
    first[fn.name] = ast.unparse(body[0]) if body else ""
    for node in ast.walk(fn):
        if isinstance(node, ast.Call) and name(node) in ("subprocess.run", "subprocess.Popen", "self.spawn"):
            calls.append({"fn": fn.name, "call": name(node), "src": ast.unparse(node)})
        if isinstance(node, ast.Attribute) and ast.unparse(node) == "self.env":
            env_uses.append(fn.name)
print(json.dumps({"calls": calls, "env": env_uses, "first": first}))
`;

const audit = () => {
  const run = spawnSync('python3', ['-I', '-c', AUDIT, probe], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};

test('the display environment is only handed out by the checked wrappers', () => {
  const { env } = audit();
  assert.deepEqual([...new Set(env)].sort(), ['__init__', 'spawn', 'x_client']);
});

test('both wrappers check ownership first', () => {
  const { first } = audit();
  assert.equal(first.x_client, 'self.require_display()');
  assert.equal(first.x_spawn, 'self.require_display()');
});

test('no subprocess call names an X client outside the wrappers', () => {
  const { calls } = audit();
  const X_CLIENTS = /TOOLS\['(xprop|xdotool|import|xterm)'\]|sys\.executable/;
  for (const { fn, call, src } of calls) {
    if (fn === 'x_client' || fn === 'x_spawn') continue;
    if (fn === 'spawn' && call === 'subprocess.Popen') {
      assert.match(src, /env=self\.env if display else self\.host_env/);
      continue;
    }
    if (call === 'self.spawn') {
      assert.doesNotMatch(src, /display\s*=/, `${fn}: only x_spawn may give a spawned child the display`);
      assert.doesNotMatch(src, X_CLIENTS, `${fn}: X client spawned outside x_spawn`);
      continue;
    }
    // Remaining direct calls must not get the display and must not be an X client,
    // except xterm -version, which gets an explicit PATH-only environment.
    assert.doesNotMatch(src, /env=self\.env\b/, `${fn}: ${src}`);
    if (/TOOLS\['xterm'\]/.test(src)) {
      assert.match(src, /'-version'\], env=\{'PATH': '\/usr\/bin:\/bin'\}/, `${fn}: ${src}`);
    } else {
      assert.doesNotMatch(src, X_CLIENTS, `${fn}: ${src}`);
    }
  }
});
