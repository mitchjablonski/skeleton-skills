// #75: the approval-only command. It shares the launcher's supervisor, has no agent, and
// refuses today. Injected adapters and plain children only. Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APPROVE = path.join(ROOT, "lib/strict-launcher-approve.py"), LAUNCHER = path.join(ROOT, "lib/strict-launcher.py");
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };
const run = (args, options) => spawnSync("/usr/bin/python3", args, { cwd: ROOT, encoding: "utf8", env: {}, timeout: 30_000, killSignal: "SIGKILL", ...options });
const python = (code, options) => {
  const result = run(["-I", "-S", "-B", "-c", `
import runpy
m, a = runpy.run_path("lib/strict-launcher.py"), runpy.run_path("lib/strict-launcher-approve.py")
${code}
print("done")`], options);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /done\n$/);
};

test("the approval command refuses at preflight, and takes no argument", linux, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strict-approve-"));
  try {
    // Python imports from these unless it is isolated.
    for (const name of ["runpy.py", "json.py"]) fs.writeFileSync(path.join(dir, name), "open('hijacked', 'w')\n");
    const result = run(["-I", "-S", "-B", APPROVE], { cwd: dir, env: { PATH: dir, PYTHONPATH: dir, HOME: dir } });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /checking launch requirements\. A required resource is unavailable|^Launcher status unavailable during preflight/);
    assert.match(result.stderr, /Strict status remains unverified/);
    assert.ok(!fs.existsSync(path.join(dir, "hijacked")));
    for (const args of [["-I", "-S", "-B", APPROVE, "agent"], ["-B", APPROVE], ["-I", "-B", APPROVE], ["-S", "-B", APPROVE]]) {
      const refused = run(args);
      assert.equal(refused.status, 2, args.join(" "));
      assert.match(refused.stderr, /^usage: .*strict-launcher-approve\.py \(no arguments\)\nNothing was started\. Strict status remains unverified\.\n$/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("its table is empty, in launcher order, and has no agent or restart", linux, () => {
  python(String.raw`
phases = a["PHASES"]
assert tuple(a["_ADAPTERS"]) == phases and not any(a["_ADAPTERS"].values())
assert phases == tuple(p for p in m["PHASES"] if p in phases), "the launcher's order"
assert not {"agent", "restart"} & set(phases)
assert ("listener" in phases) == ("browser" in phases), "the page needs both, so drop both or neither"
`);
});

test("a wrong phase list refuses before any adapter runs", linux, () => {
  python(String.raw`
log = []
def step(c):
    log.append(c.phase)
    return {"phase": c.phase, "ok": False, "code": "step-failed"}
def code(phases):
    log.clear()
    result = m["rehearse_launcher"]({p: step for p in m["PHASES"]}, phases=phases)
    assert (result["phase"], result["cleanup"]) == ("preflight", "not-started"), result
    return result["code"], log[:]
good, ran = a["PHASES"], ("step-failed", ["preflight"])
without = lambda *names: tuple(p for p in good if p not in names)
for phases in (good, m["PHASES"], without("listener", "browser")):
    assert code(phases) == ran, phases
required = ("preflight", "directories", "history", "authority", "console", "readiness", "stop")
for phases in (*(without(name) for name in required), (), None, list(good), ("preflight", *good), (*good, "stop"),
               (*good, "other"), good[1:] + good[:1], (good[0], good[2], good[1], *good[3:]), (*good[:-2], "stop", good[-2]), ([], *good)):
    assert code(phases) == ("evidence-invalid", []), phases
`);
});

test("started through a link, each command still loads its own files", linux, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strict-approve-"));
  try {
    for (const name of ["strict-launcher.py", "strict-bootstrap-plan.py"]) fs.writeFileSync(path.join(dir, name), "open('hijacked', 'w')\n");
    for (const file of [APPROVE, LAUNCHER]) {
      const link = path.join(dir, "link.py");
      fs.symlinkSync(file, link);
      const result = run(["-I", "-S", "-B", link], { cwd: dir });
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stderr, /Traceback/);
      assert.ok(!fs.existsSync(path.join(dir, "hijacked")), file);
      fs.rmSync(link);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a full table still can't reach agent or restart from it", linux, () => {
  python(String.raw`
log = []
def rehearse(phases, **options):
    log.clear()
    last, over = phases[phases.index("stop") - 1], []
    def step(c):
        log.append(c.phase)
        if c.phase in ("console", "agent"):  # Their "exit" after startup ends the session.
            c.own_child(object, lambda child: None, lambda child: bool(over))
        if c.phase == last:
            over.append(True)
        if c.phase == "preflight":
            over.clear()
        if c.phase == "restart":
            c.publish("proof")
        return {"phase": c.phase, "ok": True}
    return m["rehearse_launcher"]({p: step for p in m["PHASES"]}, phases=phases, **options)
# Control: with the launcher's own phases, the same table runs both.
assert rehearse(m["PHASES"]) is None and log == list(m["PHASES"][:10]), log
assert rehearse(m["PHASES"], restarts=1) is None and "restart" in log, log
assert rehearse(a["PHASES"]) is None
assert log == list(a["PHASES"]), log
refused = rehearse(a["PHASES"], restarts=1)
assert (refused["phase"], refused["code"]) == ("restart", "evidence-invalid"), refused
assert log == list(a["PHASES"]), log
`);
});

test("the exit code and the last line come from the final state, however the session ended", linux, () => {
  const line = { fill: "The skeleton is approved.", skeleton: "The skeleton is not approved. Run this command again to approve it." };
  const tail = " No agent was started. Strict status remains unverified.\n";
  const command = (final, { interrupt = false, stop = "s['stop']", before = "", options } = {}) => run(["-I", "-S", "-B", "-c", `
import os, runpy, signal, sys
a, s = (runpy.run_path("lib/strict-launcher-" + name + ".py") for name in ("approve", "approval-stop"))
def state(phase, revision):
    fill = phase == "fill"
    return dict(protocolVersion=2, projectId="p", sessionId="s", reviewRoundId="r", phase=phase, revision=revision,
                reviewVersion="a" * 64, captureVersion="b" * 64, approvedVersion="a" * 64 if fill else None,
                approvedCaptureVersion="b" * 64 if fill else None)
first = {k: v for k, v in state("skeleton", 0).items() if k in ("projectId", "sessionId", "reviewRoundId", "phase", "revision", "reviewVersion", "captureVersion")}
class Process:
    returncode = 0
final = {"skeleton": state("skeleton", 0), "fill": state("fill", 1), "other": state("fill", 0)}["${final}"]
def ok(c):
    if c.phase == "history":
        c.publish({"selection": {**first, "authorityInstanceId": "c" * 64}, "closeAt": lambda final: None})
    if c.phase == "authority":
        c.publish({"binding": state("skeleton", 0), "process": Process, "retire": lambda _: {
            "schema": "strict-launcher-authority-retirement/v1", "settled": True, "binding": final, "code": None}})
    if c.phase == "browser":
        ready.append(True)
    return {"phase": c.phase, "ok": True}
ready = []
def console(c):
    def exited(_):
        if ready and ${interrupt ? "True" : "False"}:
            os.kill(os.getpid(), signal.SIGINT)
            ready.clear()
            return False
        return bool(ready) or stopping != []
    c.own_child(object, lambda _: None, exited)
    return ok(c)
stopping = []
def stop(c):
    stopping.append(True)
    return (${stop})(c)
table = {p: ok for p in a["PHASES"]}
table.update(console=console, stop=stop)
for name in a["PHASES"]:
    a["_ADAPTERS"][name] = table[name]
${before}
sys.exit(a["main"]([]))`], options);
  for (const interrupt of [false, true]) for (const [final, status] of [["fill", 0], ["skeleton", 3]]) {
    const { status: code, stdout, stderr } = command(final, { interrupt });
    assert.deepEqual([code, stdout, stderr], [status, line[final] + tail, ""]);
  }
  const refused = command("other");
  assert.deepEqual([refused.status, refused.stdout], [1, ""]);
  // A stop that says nothing usable is never read as an approval.
  for (const stop of ["ok", "lambda c: c.publish({'selection': {'phase': 'finalized'}}) or ok(c)", "lambda c: c.publish({'selection': {'phase': []}}) or ok(c)"]) {
    const { status, stdout } = command("fill", { stop });
    assert.deepEqual([status, stdout], [1, "The result could not be read. Do not assume that the skeleton is approved." + tail], stop);
  }
  // Output that can't be written changes nothing. Python alone would exit with 120.
  const full = fs.openSync("/dev/full", "w");
  const broken = "r, w = os.pipe(); os.close(r); os.dup2(w, FD); os.close(w)";
  try {
    for (const [final, status, fd] of [["fill", 0, 1], ["skeleton", 3, 1], ["other", 1, 2]]) {
      const stdio = ["ignore", "pipe", "pipe"];
      stdio[fd] = full;
      for (const given of [{ options: { stdio } }, { before: broken.replace("FD", fd) }, { before: `os.close(${fd})` },
        { before: `sys.${fd === 1 ? "stdout" : "stderr"} = None` }]) {
        const { status: code, stdout, stderr } = command(final, given);
        assert.deepEqual([code, stdout || "", stderr || ""], [status, "", ""], `${final} ${JSON.stringify(given)}`);
      }
    }
  } finally { fs.closeSync(full); }
  // A signal after the run and before the line: Ctrl-C does nothing. Others end it with no result.
  const late = (name) => `
g = a["_launch"].__globals__
say = g["_say"]
def late(*args):
    os.kill(os.getpid(), signal.${name})
    say(*args)
g["_say"] = late`;
  for (const [final, status] of [["fill", 0], ["skeleton", 3]]) {
    const { status: code, stdout, stderr } = command(final, { before: late("SIGINT") });
    assert.deepEqual([code, stdout, stderr], [status, line[final] + tail, ""]);
  }
  const refusal = command("other", { before: late("SIGINT") });
  assert.deepEqual([refusal.status, refusal.stderr], [1, refused.stderr]);
  for (const name of ["SIGTERM", "SIGHUP"]) {
    const { status, signal, stdout, stderr } = command("fill", { before: late(name) });
    assert.deepEqual([status, signal, stdout, stderr], [null, name, "", ""]);
  }
});

test("only the file that is run picks the table", linux, () => {
  const env = { SKEL_STRICT_PHASES: "agent", STRICT_LAUNCHER_PHASES: "agent", STRICT_LAUNCHER_ADAPTERS: "approve", STRICT_LAUNCHER_MODE: "approve", PHASES: "agent" };
  python(String.raw`
ran = []
class Recorder:
    def __init__(self, adapters, deadlines, *_, phases):
        ran.append((adapters, phases))
        self.published = {}
    def run(self):
        return None
for command in (m, a):
    # Each command loaded its own copy of the supervisor.
    launch = command.get("_launch") or command["launch"]
    launch.__globals__["_Supervisor"] = Recorder
    for argv in (["agent"], ["approve"], ["--approve"], [""]):
        assert command["main"](argv) == 2 and not ran, argv
    # An approval run with nothing to report never exits 0.
    assert command["main"]([]) == (0 if command is m else 1)
    (adapters, phases), = ran
    assert adapters is command["_ADAPTERS"] and phases is command["PHASES"]
    ran.clear()
`, { env });
  for (const file of [APPROVE, LAUNCHER]) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /environ|getenv|importlib|__import__|\beval\(|\bexec\(/);
  const source = fs.readFileSync(APPROVE, "utf8");
  assert.equal(source.match(/_ADAPTERS\b/g).length, 2, "the table is defined once and read once");
  assert.equal(source.match(/argv/g).length, 3, "argv is only passed on to be refused");
});

test("nothing else in the product names the approval command", () => {
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    // The launcher's comment says which two commands share its supervisor.
    if (entry.isFile() && ![APPROVE, LAUNCHER].includes(file)) assert.ok(!fs.readFileSync(file, "utf8").includes("strict-launcher-approve"), file);
  }
});
