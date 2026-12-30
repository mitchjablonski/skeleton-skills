// #75: the approval command's preflight. Each refusal is the working configuration with
// one thing changed, and that configuration publishes. No process, namespace or socket.
// Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };

// A folder only this user can write, with this Node, a script and a folder others can write.
function places(t) {
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "strict-approval-preflight-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = fs.readFileSync(process.execPath), node = path.join(dir, "node");
  fs.writeFileSync(node, bytes, { mode: 0o755 });
  const script = path.join(dir, "browser.sh");
  fs.writeFileSync(script, "#!/bin/sh\n", { mode: 0o755 });
  const open = path.join(dir, "open");
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  fs.writeFileSync(path.join(open, "node"), bytes, { mode: 0o755 });
  return { dir, node, script, open: path.join(open, "node"), sha256: createHash("sha256").update(bytes).digest("hex") };
}

function python(code, data) {
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", code],
    { cwd: ROOT, encoding: "utf8", env: {}, input: JSON.stringify(data), timeout: 60_000, killSignal: "SIGKILL" });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const CHECK = String.raw`
import json, runpy, sys
D = json.loads(sys.stdin.read())
mod = runpy.run_path("lib/strict-launcher-approval-preflight.py")
class Context:
    phase = "preflight"
    def __init__(self, left):
        self.left, self.records = left, []
    def remaining(self):
        return self.left.pop(0) if self.left else 30.0
    def publish(self, value):
        self.records.append(value)
GOOD = {"node_path": D["node"], "node_sha256": D["sha256"], "browser_path": D["node"],
        "allow_self_owned_node": True, "allow_self_owned_browser": True}
def run(left=(), adapter=None, **changes):
    c = Context(list(left))
    result = (adapter or mod["make_approval_preflight"](**{**GOOD, **changes}))(c)
    return {"result": result, "records": c.records}
out = {"ok": run(), "default": run(adapter=mod["approval_preflight"]), "cases": {}}
for name, changes in {
    "no node": {"node_path": None}, "no digest": {"node_sha256": None}, "no browser": {"browser_path": None},
    "another digest": {"node_sha256": "0" * 64}, "digest not hex": {"node_sha256": "A" * 64}, "digest a number": {"node_sha256": 7},
    "relative node": {"node_path": "node"}, "node in an open folder": {"node_path": D["open"]},
    "not self-owned node": {"allow_self_owned_node": False}, "self-owned node not bool": {"allow_self_owned_node": 1},
    "relative browser": {"browser_path": "node"}, "script browser": {"browser_path": D["script"]},
    "not self-owned browser": {"allow_self_owned_browser": False}, "self-owned browser not bool": {"allow_self_owned_browser": 1},
    "relative root": {"excluded_roots": ("tmp",)}, "roots not a sequence": {"excluded_roots": D["dir"]},
    "root holds both": {"excluded_roots": (D["dir"],)},
}.items():
    out["cases"][name] = run(**changes)
for n in range(3):  # The deadline before each check, and before publishing.
    out["cases"]["deadline %d" % n] = run(left=[30.0] * n + [0])
# Reused, not copied: the checks are the very functions the full preflight calls.
out["reused"] = {name: mod[name] is mod["_PREFLIGHT"][name] and mod[name].__code__.co_filename.rsplit("/", 1)[1]
                 for name in ("_check_browser", "_writable_parent", "_open_pinned_executable", "_refuse")}
print(json.dumps(out))
`;

test("the approval preflight publishes exactly its schema, node and browser, and refuses one change at a time", linux, t => {
  const p = places(t);
  const out = python(CHECK, p);
  assert.deepEqual(out.ok, { result: { phase: "preflight", ok: true }, records: [{
    schema: "strict-launcher-approval-preflight/v1",
    node: { path: p.node, sha256: p.sha256, allowSelfOwned: true },
    browser: { path: p.node, sha256: p.sha256, allowSelfOwned: true } }] });
  assert.deepEqual(out.default, { result: { phase: "preflight", ok: false, code: "prerequisite-unavailable" }, records: [] });
  const expected = name => name.startsWith("no ") ? "prerequisite-unavailable" : name.startsWith("deadline") ? "deadline-exceeded"
    : "evidence-invalid";
  assert.equal(Object.keys(out.cases).length, 20);
  for (const [name, got] of Object.entries(out.cases)) {
    assert.deepEqual(got, { result: { phase: "preflight", ok: false, code: expected(name) }, records: [] }, name);
  }
  assert.deepEqual(out.reused, { _check_browser: "strict-launcher-preflight.py", _refuse: "strict-launcher-preflight.py",
    _writable_parent: "strict-pinned-exec.py", _open_pinned_executable: "strict-pinned-exec.py" });
});

test("the approval preflight runs no sandbox check and takes nothing from the environment", () => {
  const source = fs.readFileSync(path.join(ROOT, "lib/strict-launcher-approval-preflight.py"), "utf8");
  const code = source.replace(/"""[\s\S]*?"""/g, "").replace(/#.*$/gm, "");
  for (const banned of ["observe", "x13", "seccomp", "isolation", "display", "receipt", "os.environ", "sys.argv", "getenv",
    "subprocess", "socket", "def _check_browser", "def open_pinned", "def writable_parent"]) {
    assert.equal(code.toLowerCase().includes(banned), false, banned);
  }
});

// Every phase that reads the preflight record, and the top-level keys it reads. The
// approval record has only node and browser, so a reader that needs more refuses it.
const READERS = String.raw`
import ast, json
def keys(file):
    tree = ast.parse(open("lib/" + file).read())
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    def is_read(node):
        return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "published"
                and len(node.args) == 1 and isinstance(node.args[0], ast.Constant) and node.args[0].value == "preflight")
    found, names = set(), set()
    def use(node):
        up = parents[node]
        if isinstance(up, ast.Subscript) and up.value is node and isinstance(up.slice, ast.Constant):
            found.add(up.slice.value)
        elif (isinstance(up, ast.Attribute) and up.attr == "get" and isinstance(parents[up], ast.Call)
              and isinstance(parents[up].args[0], ast.Constant)):
            found.add(parents[up].args[0].value)
        elif isinstance(up, ast.Call) and isinstance(up.func, ast.Name) and up.func.id == "type":
            pass
        else:
            found.add("<whole: %s>" % type(up).__name__)
    for node in ast.walk(tree):
        if not is_read(node):
            continue
        up = parents[node]
        if isinstance(up, ast.Tuple):  # a, b = context.published("preflight"), ...
            assign = parents[up]
            names.add(assign.targets[0].elts[up.elts.index(node)].id)
        elif isinstance(up, ast.Assign):
            names.add(up.targets[0].id)
        else:
            use(node)
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id in names and isinstance(node.ctx, ast.Load):
            use(node)
    return sorted(found)
print(json.dumps({f: keys(f) for f in ("strict-launcher-history.py", "strict-launcher-directories.py",
    "strict-launcher-console.py", "strict-launcher-browser.py", "strict-launcher-authority.py")}))
`;

test("the phases before the listener read only node and browser from the preflight record", linux, () => {
  assert.deepEqual(python(READERS, {}), {
    "strict-launcher-history.py": ["node"],
    // Directories also requires the full preflight's schema, so it refuses the approval record
    // until it accepts this schema too.
    "strict-launcher-directories.py": ["node", "schema"],
    "strict-launcher-console.py": ["node"],
    "strict-launcher-browser.py": ["browser"],
    "strict-launcher-authority.py": ["node"],
  });
});
