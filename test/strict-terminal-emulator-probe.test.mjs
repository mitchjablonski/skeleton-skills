// Static self-check for the opt-in N6 emulator probe. A slip here could aim an X client
// at a real desktop, so every X client must go through the wrappers that check display
// ownership right before it starts, and nothing else may see the display environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROBE = fileURLToPath(new URL('./live/strict-terminal-emulator-probe.py', import.meta.url));
const AUDIT = String.raw`
import ast, json, re, sys
tree = ast.parse(open(sys.argv[1]).read())
X_TOOLS = ("xprop", "xdotool", "xwininfo", "xdpyinfo", "import", "xterm", "xauth", "xset", "xsel",
           "xclip", "xev", "xwd", "xmessage", "xlsclients", "xrandr", "xinput", "xhost", "wmctrl",
           "xkill", "xmodmap", "setxkbmap", "xrdb", "xlsatoms", "xvinfo", "glxinfo")
TOOL = re.compile(r"^(?:.*/)?(?:%s)$" % "|".join(X_TOOLS))
WRAPPERS = ("x_client", "x_spawn")
DISPLAY_KEYS = {"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"}
parent = {}
for node in ast.walk(tree):
    for child in ast.iter_child_nodes(node):
        parent[child] = node
def ancestors(node):
    while node in parent:
        node = parent[node]
        yield node
def function(node):
    return next((a.name for a in ancestors(node) if isinstance(a, ast.FunctionDef)), None)
def wrapper_argument(node):
    # Inside the argument list of a self.x_client(...) or self.x_spawn(...) call.
    prev = node
    for a in ancestors(node):
        if (isinstance(a, ast.Call) and ast.unparse(a.func) in ("self." + w for w in WRAPPERS)
                and prev is not a.func):
            return True
        prev = a
    return False
def tools_table(node):
    return any(isinstance(a, ast.Assign) and [ast.unparse(t) for t in a.targets] == ["TOOLS"]
               for a in ancestors(node))
problems = []
def flag(node, why):
    problems.append(f"{function(node)}:{node.lineno}: {why}: {ast.unparse(node)[:90]}")
first, env_uses, host_env_defs = {}, set(), []
for node in ast.walk(tree):
    if isinstance(node, ast.FunctionDef):
        body = [s for s in node.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant))]
        first[node.name] = ast.unparse(body[0]) if body else ""
        if node.name == "spawn":
            if "display" in [a.arg for a in node.args.args + node.args.posonlyargs]:
                flag(node, "spawn display must be keyword-only")
            if "display" not in [a.arg for a in node.args.kwonlyargs]:
                flag(node, "spawn must take a keyword-only display")
    if isinstance(node, ast.ImportFrom) and node.module in ("subprocess", "os", "pty"):
        flag(node, "import the module, not names from it")
    if isinstance(node, ast.Import):
        for alias in node.names:
            if alias.name == "subprocess" and alias.asname:
                flag(node, "subprocess must not be aliased")
    if isinstance(node, ast.Attribute) and ast.unparse(node) == "self.env":
        env_uses.add(function(node))
    if isinstance(node, ast.Call):
        name = ast.unparse(node.func)
        if re.match(r"^(os\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*)|pty\.spawn)$", name):
            flag(node, "process creation outside subprocess")
        if name.startswith("subprocess."):
            where = function(node)
            env = [k.value for k in node.keywords if k.arg == "env"]
            unpacked = any(k.arg is None for k in node.keywords)
            # x_client may forward **options: a second env there is a TypeError, not an override.
            if (unpacked and where != "x_client") or len(env) != 1:
                flag(node, "subprocess call needs exactly one explicit env= and no **kwargs")
            elif where == "x_client":
                if ast.unparse(env[0]) != "self.env":
                    flag(node, "x_client must pass self.env")
            elif where == "spawn":
                if ast.unparse(env[0]) != "self.env if display else self.host_env":
                    flag(node, "spawn must choose the env only by its display flag")
            elif ast.unparse(env[0]) != "self.host_env":
                value = env[0]
                if not isinstance(value, ast.Dict) or any(
                        not isinstance(k, ast.Constant) or not isinstance(k.value, str) or k.value in DISPLAY_KEYS
                        for k in value.keys):
                    flag(node, "env outside the wrappers must be self.host_env or a literal dict without display keys")
        if name == "self.spawn":
            if len(node.args) > 3:
                flag(node, "self.spawn takes at most label, command and cwd positionally")
            if any(k.arg in ("display", None) for k in node.keywords) and function(node) != "x_spawn":
                flag(node, "only x_spawn may spawn with the display")
    # host_env is the only non-literal env allowed outside the wrappers, so it must be a
    # literal without display keys, assigned once in __init__ and never changed.
    if isinstance(node, ast.Attribute) and ast.unparse(node) == "self.host_env":
        up = parent.get(node)
        if isinstance(node.ctx, ast.Store):
            host_env_defs.append(node)
            if function(node) != "__init__" or not isinstance(up, ast.Assign) or len(up.targets) != 1:
                flag(node, "host_env may only be assigned once, in __init__")
            elif not isinstance(up.value, ast.Dict) or any(
                    not isinstance(k, ast.Constant) or not isinstance(k.value, str) or k.value in DISPLAY_KEYS
                    for k in up.value.keys):
                flag(node, "host_env must be a literal dict without display keys")
        elif isinstance(node.ctx, ast.Del):
            flag(node, "host_env must not be deleted")
        elif isinstance(up, ast.Attribute):
            flag(up, "host_env must not be mutated through a method")
        elif isinstance(up, ast.Subscript) and not isinstance(up.ctx, ast.Load):
            flag(up, "host_env must not be changed by item")
    tool = None
    if isinstance(node, ast.Constant) and isinstance(node.value, str) and TOOL.match(node.value):
        tool = node
    if isinstance(node, ast.Subscript) and ast.unparse(node.value) == "TOOLS":
        key = node.slice
        if not (isinstance(key, ast.Constant) and key.value == "Xvfb"):
            tool = node
    if tool is not None and not tools_table(tool) and not wrapper_argument(tool):
        if not (isinstance(tool, ast.Constant) and isinstance(parent.get(tool), ast.Subscript)
                and ast.unparse(parent[tool].value) == "TOOLS"):
            flag(tool, "X client tool named outside the arguments of x_client or x_spawn")
if len(host_env_defs) != 1:
    problems.append(f"host_env must be defined exactly once, found {len(host_env_defs)}")
print(json.dumps({"problems": problems, "first": first, "env": sorted(env_uses, key=str)}))
`;

export function auditProbe(source = PROBE) {
  const run = spawnSync('python3', ['-I', '-c', AUDIT, source], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('no subprocess call, X tool name or display flag escapes the checked wrappers', () => {
  assert.deepEqual(auditProbe().problems, []);
});

test('the display environment is only handed out by the checked wrappers', () => {
  assert.deepEqual(auditProbe().env, ['__init__', 'spawn', 'x_client']);
});

test('both wrappers check ownership first', () => {
  const { first } = auditProbe();
  assert.equal(first.x_client, 'self.require_display()');
  assert.equal(first.x_spawn, 'self.require_display()');
});
