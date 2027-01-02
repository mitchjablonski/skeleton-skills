// #75: the refusing launcher entry point. Injected adapters and plain children
// only: no real phase, client or desktop. Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseBootstrapRefusal, renderBootstrapRefusal } from "../lib/strict-bootstrap-status.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LAUNCHER = path.join(ROOT, "lib/strict-launcher.py");
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };
const PRELUDE = String.raw`
import json, os, runpy, signal, subprocess, sys, time
m = runpy.run_path("lib/strict-launcher.py")
PHASES, rehearse = m["PHASES"], m["rehearse_launcher"]
log, pids = [], []
def ok(c):
    log.append(c.phase)
    return {"phase": c.phase, "ok": True}
def sleeper():
    child = subprocess.Popen(["/bin/sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    pids.append(child.pid)
    return child
def start(c, name, *, stop=None, exited=None, **options):
    def kill(child):
        log.append("stop:" + name)
        child.kill()
    def gone(child):
        if child.poll() is None:
            return False
        if "exit:" + name not in log:
            log.append("exit:" + name)
        return True
    return c.own_child(sleeper, stop or kill, exited or gone, **options)
def keep(c, name, release=None):
    return c.own(lambda: log.append("make:" + name) or name, release or (lambda value: log.append("remove:" + value) or True))
def directories(c):
    keep(c, "scratch")
    return ok(c)
def authority(c):
    c.own_admission(lambda: log.append("close-admission") or True)
    start(c, "authority")
    return ok(c)
def agent(c):
    start(c, "agent")
    return ok(c)
def steps(**changes):
    return {**{p: ok for p in PHASES}, "directories": directories, "authority": authority, "agent": agent, **changes}
def refusal(phase, code, cleanup):
    return {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}
def check(actual, *expected):
    assert actual == refusal(*expected), (actual, log)
def fail(c):
    raise RuntimeError("private detail")
def signal_self(number=signal.SIGTERM):
    os.kill(os.getpid(), number)
`;
const python = (code, options = {}) => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}
for pid in pids:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        continue
    raise AssertionError("a child was left behind")
print("done")`], { cwd: ROOT, encoding: "utf8", env: {}, timeout: 60_000, killSignal: "SIGKILL", ...options });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.endsWith("done\n"));
  return result;
};
const launch = (args, options) => spawnSync("/usr/bin/python3", args, { cwd: ROOT, encoding: "utf8", env: {}, timeout: 30_000, killSignal: "SIGKILL", ...options });

test("the launcher refuses at preflight, whatever the environment or directory offers", linux, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strict-launcher-"));
  try {
    for (const name of ["node", "strict-launcher.json", "json.py"]) fs.writeFileSync(path.join(dir, name), "#!/bin/sh\necho active > hijacked\necho active\n", { mode: 0o755 });
    const env = { PATH: dir, PYTHONPATH: dir, HOME: dir, SKEL_STRICT_ADAPTERS: dir, STRICT_LAUNCHER_ADAPTERS: dir };
    const result = launch(["-I", "-S", "-B", LAUNCHER], { cwd: dir, env });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /checking launch requirements\. A required resource is unavailable|^Launcher status unavailable during preflight/);
    assert.match(result.stderr, /Strict status remains unverified/);
    assert.doesNotMatch(result.stderr, /active|default mode|Traceback/i);
    assert.ok(!fs.existsSync(path.join(dir, "hijacked")));
    for (const args of [["-I", "-S", "-B", LAUNCHER, "--adapter=x"], ["-B", LAUNCHER], ["-I", "-B", LAUNCHER], ["-S", "-B", LAUNCHER]]) {
      const refused = launch(args);
      assert.equal(refused.status, 2, args.join(" "));
      assert.match(refused.stderr, /^usage: .*\nNothing was started\. Strict status remains unverified\.\n$/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("one slot per phase, preflight and directories default-refusing, and nothing in skel reaches the launcher", linux, () => {
  python(String.raw`
assert tuple(m["_ADAPTERS"]) == PHASES
assert callable(m["_ADAPTERS"]["preflight"]) and callable(m["_ADAPTERS"]["directories"])
assert all(v is None for k, v in m["_ADAPTERS"].items() if k not in ("preflight", "directories"))
assert tuple(m["_DEADLINES"]) == PHASES and all(0 < s <= 60 for s in m["_DEADLINES"].values())
assert m["_NODES"] == ("/usr/bin/node", "/usr/local/bin/node"), "never looked up in PATH"
assert "rehearse_launcher" not in m["main"].__code__.co_names
`);
  const source = fs.readFileSync(LAUNCHER, "utf8");
  assert.doesNotMatch(source, /environ|getenv|importlib|__import__|\beval\(|\bexec\(/);
  assert.equal(source.match(/_ADAPTERS\b/g).length, 2, "the table is defined once and read once");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).bin, { skel: "bin/skel.mjs" });
  for (const dir of ["bin", "hooks", "skills", "agents", ".claude-plugin"]) for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.ok(!fs.readFileSync(path.join(entry.parentPath ?? entry.path, entry.name), "utf8").match(/strict-launcher(-approve)?\.py/), entry.name);
  }
});

test("every phase has a limit, and the doc states what they add up to", linux, () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs/strict-protected-bootstrap.md"), "utf8").replace(/\s+/g, " ");
  const stated = /the (\w+) phase limits add up to (\d+) seconds\..* at most (\d+) seconds each\..* restart:\*\* (\d+) and (\d+) seconds.* (\d+) seconds for all exit proofs together\. Added to that, at most (\d+) seconds/.exec(doc);
  assert.ok(stated, "the doc states the limits");
  assert.equal(stated[1], "nine");
  python(String.raw`
limits = m["_DEADLINES"]
assert set(limits) == set(PHASES) and all(type(s) is int and s > 0 for s in limits.values()), limits
found = [sum(limits[p] for p in m["STARTUP"]), m["_HUMAN_SECONDS"], limits["stop"], limits["restart"], m["_EXIT_SECONDS"], m["_CALL_SECONDS"]]
assert len(m["STARTUP"]) == 9 and found == ${JSON.stringify(stated.slice(2).map(Number))}, found
`);
});

test("an empty slot refuses at its own phase, after tearing down what came before", linux, () => {
  python(String.raw`
for i, phase in enumerate(PHASES[:9]):
    log.clear()
    result = rehearse(steps(**{phase: None}))
    check(result, phase, "prerequisite-unavailable", "not-started" if i < 2 else "stopped")
    started = [entry for entry in log if entry in PHASES]
    assert started == list(PHASES[:i]), (phase, log)
    if i > 3:
        assert log[-4:] == ["close-admission", "stop:authority", "exit:authority", "remove:scratch"], log
check(rehearse({}), "preflight", "prerequisite-unavailable", "not-started")
`);
});

test("the whole lifecycle: startup, session, stop, and a restart that carries over only its proof", linux, () => {
  python(String.raw`
seen = []
def preflight(c):
    seen.append(c.reopen_proof())
    return ok(c)
def history(c):
    assert c.published("directories") == "private"
    return ok(c)
def make(c):
    c.publish("private")
    return directories(c)
def short_agent(c):
    start(c, "agent").kill()
    return ok(c)
def stop(c):
    assert "close-admission" in log, "admission closes before the stop adapter runs"
    return ok(c)
def restart(c):
    c.publish("proof-%d" % len(seen))
    return ok(c)
plan = steps(preflight=preflight, directories=make, history=history, agent=short_agent, stop=stop, restart=restart)
assert rehearse(plan) is None
assert [p for p in log if p in PHASES] == list(PHASES[:10]), log
assert log[-3:] == ["stop:authority", "exit:authority", "remove:scratch"], log
log.clear(); seen.clear()
assert rehearse(plan, restarts=2) is None
assert [p for p in log if p in PHASES] == [*PHASES, *PHASES, *PHASES[:10]], log
assert seen == [None, "proof-1", "proof-2"]
check(rehearse({**plan, "restart": None}, restarts=1), "restart", "prerequisite-unavailable", "stopped")
# No proof, no second launch.
for missing in (ok, lambda c: c.publish(None) or ok(c)):
    seen.clear()
    check(rehearse({**plan, "restart": missing}, restarts=1), "restart", "evidence-invalid", "stopped")
    assert seen == [None], "preflight ran again"
check(rehearse({**plan, "stop": None}), "stop", "prerequisite-unavailable", "unproven")
assert "remove:scratch" not in log[log.index("agent", -8):], "a failed stop keeps scratch"
# A stop adapter's word is not proof.
check(rehearse({**plan, "agent": lambda c: (start(c, "agent", exited=lambda child: child.poll() is not None and None).kill(), ok(c))[1]}, exit_seconds=0.2),
      "stop", "step-failed", "unproven")
check(rehearse(steps(agent=ok)), "agent", "evidence-invalid", "stopped")
`);
});

test("an admission that isn't provably closed skips stop and restart, and forces teardown", linux, () => {
  python(String.raw`
def stop(c):
    with c.mutation():
        log.append("stop-write")
    return ok(c)
for close in (lambda: False, lambda: None, lambda: 1, lambda: fail(None), lambda: time.sleep(30)):
    def gated(c):
        c.own_admission(lambda: log.append("other-admission") or True)
        c.own_admission(close)
        start(c, "authority")
        return ok(c)
    def short_agent(c):
        start(c, "agent").kill()
        return ok(c)
    log.clear()
    check(rehearse(steps(authority=gated, agent=short_agent, stop=stop), restarts=1), "stop", "step-failed", "unproven")
    assert log.count("preflight") == 1 and not {"stop", "stop-write", "restart", "remove:scratch"} & set(log), log
    assert log[-3:] == ["other-admission", "stop:authority", "exit:authority"], log
`);
});

test("one proof deadline covers the first sweep, and every child still gets a forced stop", linux, () => {
  python(String.raw`
def hang(child):
    log.append("proof")
    time.sleep(30)
children = []
def three(c):
    for i in range(3):
        children.append(start(c, "console%d" % i, exited=hang, lasting=False))
    return ok(c)
began = time.monotonic()
check(rehearse(steps(authority=ok, console=three, readiness=None), exit_seconds=0.5), "readiness", "prerequisite-unavailable", "unproven")
assert time.monotonic() - began < 1.5, "proofs went past their shared deadline"
assert log.count("proof") == 1 and [e for e in log if e.startswith("stop:")] == ["stop:console2", "stop:console1", "stop:console0"], log
assert len(children) == 3
for child in children:
    child.wait(timeout=5)
`);
});

test("a deadline interrupts an adapter, even one that hides exceptions or finishes late", linux, () => {
  python(String.raw`
def slow(c):
    try:
        time.sleep(30)
    except Exception:
        pass
    return ok(c)
def swallow(c):
    try:
        time.sleep(30)
    except BaseException:
        pass
    return ok(c)
def late_acquire(c):
    start(c, "console") and None
    c.own_child(lambda: time.sleep(0.4) or sleeper(), lambda child: child.kill(), lambda child: child.poll() is not None)
    log.append("not interrupted")
def keeps_trying(c):
    while True:
        try:
            time.sleep(30)
        except Exception:
            pass
for adapter in (slow, swallow, keeps_trying, late_acquire, lambda c: (_ for _ in ()).throw(TimeoutError())):
    began = time.monotonic()
    check(rehearse(steps(console=adapter), {"console": 0.2}), "console", "deadline-exceeded", "stopped")
    assert time.monotonic() - began < 10
assert "readiness" not in log and "not interrupted" not in log
def budget(c):
    assert 0 < c.remaining() <= 15
    return ok(c)
check(rehearse(steps(console=budget, readiness=None)), "readiness", "prerequisite-unavailable", "stopped")
`);
});

test("only history release can opt into more time, after proof and without retries", linux, () => {
  python(String.raw`
limits = []
supervisor = m["_Supervisor"]
bounded = supervisor.bounded
def measure(self, seconds, call, *, hold):
    self.measured_limit = seconds
    return bounded(self, seconds, call, hold=hold)
supervisor.bounded = measure

def history(c):
    def release(name):
        limits.append((name, c._supervisor.measured_limit))
        if name == "index" and expire:
            raise m["_Expired"]()
        return True
    c.own(lambda: "index", release, release_seconds=10, on_retain=lambda _: release("kept"))
    c.own(lambda: "other", release)
    c.own_stream(lambda: "stream", release)
    return ok(c)
for expire in (False, True):
    limits.clear()
    # An interrupted history release can't say that its helper is gone.
    check(rehearse(steps(history=history, authority=fail)), "authority", "step-failed",
          "unproven" if expire else "stopped")
    assert limits == [("stream", 2), ("other", 2), ("index", 10)], limits
# Only False says the helper is gone. Any other answer keeps everything older too.
for answer, cleanup, older in ((False, "retained", ["older"]), ("unproven", "unproven", []), (1, "unproven", [])):
    released = []
    def first(c):
        c.own(lambda: "older", lambda name: released.append(name) or True)
        return directories(c)
    def closing(c):
        c.own(lambda: "index", lambda _: answer, release_seconds=10)
        return ok(c)
    check(rehearse(steps(directories=first, history=closing, authority=fail)), "authority", "step-failed", cleanup)
    assert released == older, (answer, released)
limits.clear()
def exposed(c):
    c.accept_input(lambda: True)
    return fail(c)
check(rehearse(steps(history=history, readiness=exposed)), "readiness", "store-outcome-unknown", "retained")
assert limits == [("stream", 2), ("kept", 2)], limits

def invalid(c):
    c.own(lambda: log.append("acquired"), lambda _: True, release_seconds=limit)
    return ok(c)
for phase, limit in [("directories", 10), *(("history", n) for n in (0, -1, True, 1.5, 11, "10"))]:
    check(rehearse(steps(**{phase: invalid})), phase, "step-failed",
          "not-started" if phase == "directories" else "stopped")
assert "acquired" not in log
`);
});

test("input can commit before the launcher hears back, until a proven stop", linux, () => {
  python(String.raw`
def open_gate(c):
    assert c.accept_input(lambda: True) is True
    return ok(c)
def streams(c):
    close = lambda name: log.append("close:" + name) or True
    c.own_stream(lambda: "link", close)
    keep(c, "evidence")
    c.own_stream(lambda: "gate", close)
    return ok(c)
for phase in ("listener", "browser", "agent"):
    log.clear()
    result = rehearse(steps(console=streams, readiness=open_gate, **{phase: fail}))
    check(result, phase, "store-outcome-unknown", "retained")
    assert not any(event.startswith("remove:") for event in log)
    assert log.index("exit:authority") < log.index("close:gate") < log.index("close:link")

def failed_release(c):
    c.own_stream(lambda: "link", lambda _: 1)
    return fail(c)
check(rehearse(steps(console=failed_release)), "console", "step-failed", "retained")

def profile_remains(c):
    c.holds_review_url(lambda: False)
    return fail(c)
result = rehearse(steps(readiness=open_gate, browser=profile_remains))
assert result == {**refusal("browser", "store-outcome-unknown", "retained"), "reviewUrl": "may-remain"}, result
warning = m["_render"](result, [])
assert "A write may have completed." in warning and m["_URL_REMAINS"] in warning

def interrupted(c):
    c.accept_input(signal_self)
    return ok(c)
check(rehearse(steps(readiness=interrupted)), "readiness", "store-outcome-unknown", "retained")
def duplicate(c):
    open_gate(c)
    return open_gate(c)
check(rehearse(steps(readiness=duplicate)), "readiness", "store-outcome-unknown", "retained")
check(rehearse(steps(listener=open_gate)), "listener", "step-failed", "stopped")

def ending(c):
    start(c, "agent").kill()
    return ok(c)
def bad_close(c):
    c.own_admission(lambda: False)
    return ending(c)
log.clear()
check(rehearse(steps(console=streams, readiness=open_gate, agent=bad_close)), "stop", "store-outcome-unknown", "unproven")
assert not any(event.startswith(("remove:", "close:")) for event in log)
check(rehearse(steps(readiness=open_gate, agent=ending, stop=fail)), "stop", "store-outcome-unknown", "retained")
def partial_release(c):
    c.own_stream(lambda: "link", lambda _: False)
    return ending(c)
for gate, code in ((ok, "step-failed"), (open_gate, "store-outcome-unknown")):
    log.clear()
    result = rehearse(steps(readiness=gate, agent=partial_release), restarts=1)
    check(result, "stop", code, "unproven")
    assert "remove:scratch" in log and "restart" not in log
check(rehearse(steps(readiness=open_gate, agent=ending, restart=fail), restarts=1),
      "restart", "step-failed", "stopped")
`);
});

test("a refusal before input is attempted stays a plain refusal", linux, () => {
  python(String.raw`
sent = []
def hides(stopped):
    """Swallow the launcher's interruption, then try to open input anyway."""
    def adapter(c):
        try:
            stopped()
            time.sleep(30)
        except BaseException:
            pass
        c.accept_input(lambda: sent.append(c.phase) or True)
        return ok(c)
    return adapter
check(rehearse(steps(readiness=hides(lambda: None)), {"readiness": 0.2}), "readiness", "deadline-exceeded", "stopped")
check(rehearse(steps(readiness=hides(signal_self))), "readiness", "step-failed", "stopped")
check(rehearse(steps(readiness=lambda c: c.accept_input(None))), "readiness", "step-failed", "stopped")
assert not sent and log.count("remove:scratch") == 3, (sent, log)
`);
});

test("agent release is phase-bound, uncertain before send and available once per generation", linux, () => {
  python(String.raw`
sent = []
def send():
    sent.append("sent")
    return True
def before(c):
    try:
        signal_self()
    except BaseException:
        pass  # Catching the interruption cannot restore permission.
    c.release_agent(send)
    return ok(c)
def release(c):
    c.release_agent(send)
    return ok(c)
check(rehearse(steps(agent=before)), "agent", "step-failed", "stopped")
check(rehearse(steps(listener=release)), "listener", "step-failed", "stopped")
check(rehearse(steps(agent=lambda c: c.release_agent(None))), "agent", "step-failed", "stopped")
assert not sent
def interrupted(c):
    c.release_agent(lambda: send() and signal_self())
    return ok(c)
check(rehearse(steps(agent=interrupted)), "agent", "store-outcome-unknown", "retained")
assert len(sent) == 1
def duplicate(c):
    release(c)
    return release(c)
check(rehearse(steps(agent=duplicate)), "agent", "store-outcome-unknown", "retained")
assert len(sent) == 2
def interactive(c):
    assert c.accept_input(lambda: True) is True
    return ok(c)
def ending(c):
    child = start(c, "agent")
    assert c.release_agent(send) is True
    child.kill()
    return ok(c)
def restart(c):
    c.publish(object())
    return ok(c)
assert rehearse(steps(readiness=interactive, agent=ending, restart=restart), restarts=1) is None
assert len(sent) == 4
`);
});

test("exceptions, bad replies, a lost peer and signals refuse and tear down", linux, () => {
  python(String.raw`
for adapter, code in ((fail, "step-failed"), (lambda c: sys.exit(0), "step-failed"), (lambda c: None, "evidence-invalid"),
                      (lambda c: {"phase": "agent", "ok": True}, "evidence-invalid"), (lambda c: {"phase": c.phase, "ok": False, "code": "store-outcome-unknown"}, "evidence-invalid")):
    check(rehearse(steps(listener=adapter)), "listener", code, "stopped")
def dying(c):
    start(c, "console").kill()
    return ok(c)
def settle(c):
    time.sleep(0.2)
    return ok(c)
check(rehearse(steps(console=dying, readiness=settle)), *(("listener" if "readiness" in log[-9:] else "readiness"), "step-failed", "stopped"))
for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    def interrupted(c):
        signal_self(number)
        time.sleep(30)
    log.clear()
    check(rehearse(steps(browser=interrupted)), "browser", "step-failed", "stopped")
    assert log[-4:] == ["close-admission", "stop:authority", "exit:authority", "remove:scratch"], log
# In the middle of acquiring: the child is recorded first, so it is stopped.
def racing(c):
    c.own_child(lambda: (signal_self(), sleeper())[1], lambda child: child.kill(), lambda child: child.poll() is not None)
    log.append("not interrupted")
def swallowed(c):
    try:
        signal_self()
        time.sleep(30)
    except BaseException:
        pass
    return ok(c)
for adapter in (racing, swallowed):
    check(rehearse(steps(browser=adapter)), "browser", "step-failed", "stopped")
assert "not interrupted" not in log
# During the session: the ordinary stop phase. During stop and teardown: no effect.
def agent_then_signal(c):
    agent(c)
    signal.setitimer(signal.ITIMER_REAL, 0)
    subprocess.Popen(["/bin/sh", "-c", "sleep 0.3; kill -TERM %d" % os.getpid()])
    return {"phase": "agent", "ok": True}
def stubborn_stop(c):
    signal_self()
    time.sleep(0.1)
    return ok(c)
log.clear()
assert rehearse(steps(agent=agent_then_signal, stop=stubborn_stop)) is None, log
assert "stop" in log and log[-1] == "remove:scratch"
`);
});

test("teardown order, and anything unproven keeps scratch", linux, () => {
  python(String.raw`
def two(c):
    start(c, "console")
    keep(c, "mount")
    return ok(c)
log.clear()
check(rehearse(steps(console=two, readiness=fail)), "readiness", "step-failed", "stopped")
tail = log[log.index("close-admission"):]
assert tail[:3] == ["close-admission", "stop:console", "stop:authority"], log
assert sorted(tail[3:5]) == ["exit:authority", "exit:console"] and tail[5:] == ["remove:mount", "remove:scratch"], log

def stuck(child):
    child.kill(); child.wait()
    time.sleep(30)
cases = {
    "never proven": dict(authority=lambda c: start(c, "authority", exited=lambda child: child.kill() or child.wait() and False) and ok(c)),
    "proof raises": dict(authority=lambda c: start(c, "authority", exited=lambda child: child.kill() or child.wait() and fail(c)) and ok(c), console=None),
    "truthy proof": dict(authority=lambda c: start(c, "authority", exited=lambda child: (child.kill(), child.wait(), 1)[2]) and ok(c), console=None),
    "admission": dict(authority=lambda c: c.own_admission(lambda: False) or start(c, "authority") and ok(c)),
    "failed acquire": dict(console=lambda c: c.own(lambda: fail(c), print)),
}
for name, change in cases.items():
    log.clear()
    result = rehearse(steps(**{"console": fail, **change}), exit_seconds=0.3)
    assert result["cleanup"] == "unproven" and "remove:scratch" not in log, (name, result, log)
log.clear()
check(rehearse(steps(authority=lambda c: start(c, "authority", stop=stuck) and ok(c), console=fail)), "console", "step-failed", "stopped")

def collide(c):
    c.own(lambda: (_ for _ in ()).throw(c.NotAcquired()), print)
check(rehearse(steps(directories=collide)), "directories", "step-failed", "not-started")
for release in (lambda v: fail(None), lambda v: False, lambda v: None, lambda v: 1):
    check(rehearse(steps(directories=lambda c: keep(c, "scratch", release=release) and ok(c), console=fail)), "console", "step-failed", "retained")
for use in (lambda c: start(c, "x"), lambda c: keep(c, "x"), lambda c: c.own_admission(print)):
    check(rehearse(steps(preflight=use)), "preflight", "step-failed", "not-started")
check(rehearse(steps(preflight=lambda c: start(c, "probe", lasting=False).kill() or fail(c))), "preflight", "step-failed", "not-started")
`);
});

test("the person's terminal is put back last, also after an unproven exit, and never changes the result", linux, () => {
  python(String.raw`
import termios, tty
master, slave = os.openpty()
cooked = termios.tcgetattr(slave)
def borrowed(restore, *, proven=True):
    """A raw terminal beside everything else that a launch can hold."""
    def console(c):
        if restore:
            c.restores_terminal(restore)
        tty.setraw(slave)
        c.own_stream(lambda: "terminal", lambda _: log.append("close:terminal") or True)
        start(c, "console", exited=None if proven else lambda child: None)
        return ok(c)
    return console
def put_back():
    log.append("restore")
    termios.tcsetattr(slave, termios.TCSANOW, cooked)
def run(restore, *, proven=True, **changes):
    log.clear()
    termios.tcsetattr(slave, termios.TCSANOW, cooked)
    result = rehearse(steps(console=borrowed(restore, proven=proven), **{"readiness": fail, **changes}), exit_seconds=0.5)
    for pid in pids:  # The launcher couldn't say that this one exited.
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
    return result, termios.tcgetattr(slave) == cooked
unproven = refusal("readiness", "step-failed", "unproven")
assert run(None, proven=False) == (unproven, False), "the control: without it the terminal stays raw"
assert run(put_back, proven=False) == (unproven, True), log
assert log[-1] == "restore" and log.count("restore") == 1 and {"stop:console", "stop:authority"} <= set(log), log
assert not any(event.startswith(("close:terminal", "remove:")) for event in log), "nothing else is released"

# After a proven exit too, behind every release. A kept scratch stays kept.
assert run(put_back) == (refusal("readiness", "step-failed", "stopped"), True)
assert log[-3:] == ["close:terminal", "remove:scratch", "restore"], log
opened = lambda c: c.accept_input(lambda: True) and ok(c)
assert run(put_back, readiness=opened, listener=fail) == (refusal("listener", "store-outcome-unknown", "retained"), True)
assert log[-2:] == ["close:terminal", "restore"], log
# Also when admission couldn't be closed, and when acquiring it failed halfway.
assert run(put_back, readiness=lambda c: c.own_admission(lambda: False) or fail(c)) == (unproven, True) and log[-1] == "restore"
def halfway(c):
    c.restores_terminal(put_back)
    def acquire():
        tty.setraw(slave)
        raise OSError
    c.own_stream(acquire, print)
log.clear()
check(rehearse(steps(console=halfway)), "console", "step-failed", "unproven")
assert termios.tcgetattr(slave) == cooked and log[-1] == "restore", log

# Whatever it does, the report is the same. It has as long as any other release.
def leave():
    raise SystemExit(0)
bad = {"raises": lambda: fail(None), "says no": lambda: False, "says yes": lambda: True, "leaves": leave,
       "a signal": signal_self, "hangs": lambda: time.sleep(30)}
for name, restore in bad.items():
    began = time.monotonic()
    assert run(restore, proven=False)[0] == unproven, name
    assert run(restore)[0] == refusal("readiness", "step-failed", "stopped"), name
    assert time.monotonic() - began < 15, name

# A last alarm just before the signal mask changes, on either side of restore(): it still runs, once,
# and SIGTTOU doesn't stay blocked. Nothing else in these launches changes the mask.
change = signal.pthread_sigmask
for side in (signal.SIG_BLOCK, signal.SIG_SETMASK):
    def alarmed(how, numbers):
        if how == side:
            signal.raise_signal(signal.SIGALRM)
        return change(how, numbers)
    signal.pthread_sigmask = alarmed
    try:
        found = run(put_back)
    finally:
        signal.pthread_sigmask = change
    assert found == (refusal("readiness", "step-failed", "stopped"), True) and log.count("restore") == 1, (side, found, log)
    assert signal.SIGTTOU not in change(signal.SIG_BLOCK, ()), side

# A teardown that fails itself restores too. After a normal stop the launcher then tears down again,
# without a second restore.
supervisor = rehearse.__globals__["_Supervisor"]
release = supervisor.stop_and_release
def breaks(self, keep):
    supervisor.stop_and_release = release
    release(self, keep)
    log.append("breaks")
    raise RuntimeError
for changes, expected in (({}, unproven), ({"readiness": ok, "agent": lambda c: start(c, "agent").kill() or ok(c)}, refusal("stop", "step-failed", "unproven"))):
    supervisor.stop_and_release = breaks
    assert run(put_back, **changes) == (expected, True), log
    assert log[log.index("breaks") + 1] == "restore" and log.count("restore") == 1, log

# Also from the background of the person's own terminal, where a plain change stops the process.
def background(act):
    """act() in a background process group of a session on this terminal: how it ended."""
    leader = os.fork()
    if leader == 0:
        os.setsid()
        os.close(os.open(os.ttyname(slave), os.O_RDWR))  # Its controlling terminal.
        tty.setraw(slave)
        worker = os.fork()
        if worker == 0:
            os.setpgid(0, 0)
            try:
                act()
                os._exit(0)
            except BaseException:
                os._exit(1)
        _, status = os.waitpid(worker, os.WUNTRACED)
        if os.WIFSTOPPED(status):
            os.kill(worker, signal.SIGKILL)
            os.waitpid(worker, 0)
            os._exit(7)
        os._exit(os.WEXITSTATUS(status))
    return os.WEXITSTATUS(os.waitpid(leader, 0)[1])
def behind(c):
    c.restores_terminal(put_back)
    c.own_child(object, lambda _: None, lambda _: None)
    return ok(c)
def launch():
    assert rehearse(steps(console=behind, readiness=fail), exit_seconds=0.3) == unproven
    assert termios.tcgetattr(slave) == cooked
    assert signal.SIGTTOU not in signal.pthread_sigmask(signal.SIG_BLOCK, ())
assert background(put_back) == 7, "the control: it stops"
assert background(launch) == 0

# One per launch, from the console phase, as a function. Each refusal changes nothing else.
for phase in ("directories", "history", "authority", "readiness", "browser", "stop"):
    result = rehearse(steps(**{phase: lambda c: c.restores_terminal(put_back) or ok(c), "agent": lambda c: start(c, "agent").kill() or ok(c)}))
    assert result["phase"] == phase and result["code"] == "step-failed", (phase, result)
for wrong in (None, True, "restore"):
    check(rehearse(steps(console=lambda c: c.restores_terminal(wrong) or ok(c))), "console", "step-failed", "stopped")
log.clear()
twice = lambda c: c.restores_terminal(put_back) or c.restores_terminal(print) or ok(c)
check(rehearse(steps(console=twice)), "console", "step-failed", "stopped")
assert log.count("restore") == 1, "the first one still counts"
# A clean end and a restart: each launch puts back its own, once.
log.clear()
again = lambda c: c.restores_terminal(put_back) or ok(c)
ends = lambda c: start(c, "agent").kill() or ok(c)
assert rehearse(steps(console=again, agent=ends, restart=lambda c: c.publish("proof") or ok(c)), restarts=1) is None
assert log.count("restore") == 2 and log[-1] == "restore", log
`);
});

test("unacknowledged writes, human waits and stale contexts", linux, () => {
  python(String.raw`
def write(c, inside):
    with c.mutation():
        inside()
    return ok(c)
def hidden(c):
    try:
        write(c, lambda: fail(c))
    except Exception:
        pass
    return ok(c)
for adapter in (hidden, lambda c: write(c, lambda: fail(c)), lambda c: write(c, lambda: time.sleep(30)), lambda c: write(c, signal_self)):
    log.clear()
    check(rehearse(steps(history=adapter), {"history": 0.3}), "history", "store-outcome-unknown", "retained")
    assert "remove:scratch" not in log and "authority" not in log
assert rehearse(steps(history=lambda c: write(c, lambda: None), console=None))["phase"] == "console"
check(rehearse(steps(console=lambda c: write(c, lambda: None))), "console", "step-failed", "stopped")

def human(c, seconds=5, delay=0.4):
    until = time.monotonic() + delay
    assert c.wait_for_human(lambda: "yes" if time.monotonic() > until else None, seconds) == "yes"
    assert c.remaining() <= 0.2, "the phase gets back only what it had left"
    return ok(c)
check(rehearse(steps(history=human, authority=None), {"history": 0.2}), "authority", "prerequisite-unavailable", "stopped")
check(rehearse(steps(history=lambda c: human(c, 0.2, 30))), "history", "deadline-exceeded", "stopped")
check(rehearse(steps(history=lambda c: write(c, lambda: human(c)), authority=None), {"history": 0.2}), "history", "store-outcome-unknown", "retained")
check(rehearse(steps(history=lambda c: human(c, 601), authority=None), {"history": 0.2}), "history", "step-failed", "stopped")
def dead_peer(c):
    start(c, "console").kill()
    c.wait_for_human(lambda: None, 20)
began = time.monotonic()
check(rehearse(steps(console=dead_peer)), "console", "step-failed", "stopped")
assert time.monotonic() - began < 10

saved = []
check(rehearse(steps(directories=lambda c: saved.append(c) or directories(c), history=lambda c: keep(saved[0], "late") and ok(c))), "history", "step-failed", "stopped")
assert "make:late" not in log
`);
});

test("refusals go through the Node renderer, and the fixed fallback when it fails", linux, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strict-launcher-"));
  try {
    const script = (name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return file; };
    const bad = [path.join(dir, "missing"), script("claims", "echo 'Strict is active.'"), script("fails", "echo 'The launcher could not finish x'; exit 3"),
      script("control", "printf 'The launcher could not finish \\033[2J'"), script("long", "echo \"The launcher could not finish $(head -c 4000 /dev/zero | tr '\\0' x)\""), script("silent", "exit 0")];
    const run = (nodes, report) => {
      const { stdout, stderr } = python(`assert m["_finish"](json.loads(${JSON.stringify(JSON.stringify(report))}), ${JSON.stringify(nodes)}) == 1`);
      assert.equal(stdout, "done\n");
      return stderr;
    };
    for (const report of [{ phase: "preflight", code: "prerequisite-unavailable", cleanup: "not-started" }, { phase: "history", code: "store-outcome-unknown", cleanup: "retained" }]) {
      const full = { version: 1, strictState: "unverified", ...report };
      assert.ok(parseBootstrapRefusal(full));
      assert.equal(run([process.execPath], full), `${renderBootstrapRefusal(full)}\n`);
      assert.equal(run([...bad, process.execPath], full), `${renderBootstrapRefusal(full)}\n`);
      for (const node of bad) assert.match(run([node], full), new RegExp(`^Launcher status unavailable during ${report.phase}\\. Strict status remains unverified\\.\n`));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a signal to a running launcher stops its child and exits", linux, async (t) => {
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}
def waiting(c):
    start(c, "console")
    print(pids[-1], flush=True)
    time.sleep(60)
sys.exit(m["_finish"](rehearse({**steps(), "authority": ok, "console": waiting}, {"console": 60}), ()))`], { cwd: ROOT, env: {}, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const pid = Number(String((await once(child.stdout, "data"))[0]));
  assert.ok(fs.existsSync(`/proc/${pid}`));
  child.kill("SIGTERM");
  assert.deepEqual(await once(child, "close"), [1, null]);
  assert.ok(!fs.existsSync(`/proc/${pid}`));
  assert.match(stderr, /^Launcher status unavailable during console\./);
});

test("a confirmed end stops the session, is fixed before stop runs, and rules out a restart", linux, () => {
  python(String.raw`
class End:
    """Answers None until after seconds have passed, then answer."""
    def __init__(self, answer, after=0):
        self.answer, self.at, self.waits = answer, time.monotonic() + after, []
    def poll(self, seconds=0):
        return self.answer if time.monotonic() >= self.at else None
    def final(self, seconds=0):
        assert admission == ["closed"], "still open while the end is awaited"
        self.waits.append(seconds)
        until = time.monotonic() + seconds
        while self.poll() is None and time.monotonic() < until:
            time.sleep(0.01)
        if self.answer == "raise":
            raise OSError("pipe")
        return self.poll() or "absent"
seen, ends, admission = [], [], []
def run(end, *, lost=False):
    log.clear(); seen.clear(); ends.clear()
    def console(c):
        ends.append(end() if not ends else End("absent"))
        c.watch_end(ends[-1])
        for misuse in (lambda: c.watch_end(ends[-1]), c.session_end):
            try:
                misuse()
            except RuntimeError:
                continue
            raise AssertionError("accepted")
        return ok(c)
    def agent(c):
        admission[:] = ["open"]
        c.own_admission(lambda: admission.__setitem__(0, "closed") is None)
        child = start(c, "agent")
        if lost or len(ends) > 1:
            child.kill()
        return ok(c)
    def stop(c):
        seen.append(c.session_end())
        return ok(c)
    def restart(c):
        c.publish("proof")
        return ok(c)
    return rehearse(steps(console=console, agent=agent, stop=stop, restart=restart), restarts=1), list(seen)
# The frame alone ends the session: no child was lost and no signal came.
assert run(lambda: End("ended")) == (None, ["ended"]) and "restart" not in log, log
assert run(lambda: End("invalid")) == (None, ["invalid"]) and "restart" not in log, log
# The listener can go first. The frame then still counts, if it comes soon.
assert run(lambda: End("ended", 1), lost=True) == (None, ["ended"]) and "restart" not in log, log
assert 1 < ends[0].waits[0] < m["_CALL_SECONDS"], ends[0].waits
assert run(lambda: End("ended", 60), lost=True) == (None, ["absent", "absent"]) and log.count("restart") == 1, log
for odd in ("raise", "yes", True):
    assert run(lambda: End(odd), lost=True) == (None, ["invalid"]) and "restart" not in log, (odd, log)
def late(c):
    c.watch_end(End("ended"))
for other in ("readiness", "stop"):
    check(rehearse(steps(**{other: late, "agent": lambda c: (start(c, "agent").kill(), ok(c))[1]})), other, "step-failed",
          "stopped" if other == "readiness" else "unproven")
`);
});

test("a signal never waits for an end, and takes one that is already there", linux, () => {
  python(String.raw`
for answer, expected in ((None, "absent"), ("ended", "ended")):
    asked, seen = [], []
    class End:
        def poll(self, seconds=0):
            return None
        def final(self, seconds=0):
            asked.append(seconds)
            return answer or "absent"
    def stop(c):
        seen.append(c.session_end())
        return ok(c)
    supervisor = m["_Supervisor"](steps(console=lambda c: (c.watch_end(End()), ok(c))[1], stop=stop), m["_DEADLINES"])
    real = supervisor.lost_child
    def signalled():
        if supervisor.phase == "agent" and supervisor.context is None:
            supervisor.pending = True
        return real()
    supervisor.lost_child = signalled
    assert supervisor.run(1) is None
    assert (asked, seen) == ([0], [expected]), (asked, seen)
`);
});
