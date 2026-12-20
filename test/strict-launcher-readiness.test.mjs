// #75: the unattached readiness phase adapter, run by the launcher's test seam.
// The peers are stand-ins that use the real channel and control session over a
// real stage_generation. Every refusal is paired with the same run without its cause.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };

// argv: role, faults, state, descriptors. Runs only as a child of the test below.
const PEER = String.raw`
import fs from "node:fs"; import net from "node:net"; import { spawn } from "node:child_process";
import { createHumanCommandServer, createHumanCommandClient, stateReadFailure } from "./lib/strict-human-channel.mjs";
import { createControlSession } from "./lib/strict-control-session.mjs";
const [role, faults, shown, ...fds] = process.argv.slice(1);
const f = JSON.parse(faults), state = JSON.parse(shown), [socket, first, ask, answer] = fds.map(Number);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms ?? 0));
const no = () => ({ kind: "rejected", code: "unavailable" });
const link = new net.Socket({ fd: socket, readable: true, writable: true });
setTimeout(() => process.exit(9), 20000);
if (role === "authority") {
  let calls = 0;
  createHumanCommandServer(link, { verifyAndCommit: no, recapture: no, endSession: no, state() {
    calls++;
    if (f.authorityExitsAt === calls) process.exit(0);
    if (f.authorityExitsAfterMs) setTimeout(() => process.exit(0), f.authorityExitsAfterMs);
    if (f.unavailableAt === calls) return no();
    return f.changesAt <= calls ? { ...state, ...f.change } : state;
  } });
} else {
  const client = createHumanCommandClient(link);
  const session = createControlSession({ write() {}, newRequestId: () => "unused",
    authority: { state: () => client.state(), verifyAndCommit: no, recapture: no, endSession: no } });
  const put = (fd, value, raw) => { fs.writeFileSync(fd, raw ?? JSON.stringify(value)); fs.closeSync(fd); };
  const exit = () => {
    if (f.pipesHeld) spawn("/usr/bin/sleep", ["5"], { stdio: ["ignore", first, answer], detached: true, env: {} });
    process.exit(0);
  };
  const initial = await client.state(), reason = stateReadFailure(initial);
  await sleep(f.firstDelay);
  if (f.consoleExits === "first") exit();
  if (f.stale) fs.writeSync(answer, JSON.stringify({ challenge: "0".repeat(64), state }));
  put(first, reason ? { ...initial, reason } : { ...initial, ...f.first }, f.firstRaw);
  const chunks = [];
  for await (const chunk of new net.Socket({ fd: ask, readable: true, writable: false })) chunks.push(chunk);
  await sleep(f.answerDelay);
  if (f.consoleExits === "answer") exit();
  await session.observe(Buffer.concat(chunks), (reply) => f.stale ? fs.closeSync(answer)
    : put(answer, { ...reply, ...f.answer }, f.answerRaw));
}`;

const state = { protocolVersion: 2, projectId: "example-project", sessionId: "example-session",
  reviewRoundId: "example-round", phase: "skeleton", reviewVersion: "a".repeat(64), captureVersion: "b".repeat(64),
  approvedVersion: null, approvedCaptureVersion: null, revision: 0 };
const PRELUDE = String.raw`
import json, runpy, subprocess, sys, time, traceback
m = runpy.run_path("lib/strict-launcher.py")
r = runpy.run_path("lib/strict-launcher-readiness.py")
stage = runpy.run_path("lib/strict-protected-generation.py")["stage_generation"]
LaunchAdmission = runpy.run_path("lib/strict-launch-admission.py")["LaunchAdmission"]
node, peer, state = json.loads(sys.argv[1])
selection = {k: state[k] for k in ("projectId", "sessionId", "reviewRoundId", "phase", "reviewVersion", "captureVersion", "revision")}
selection["authorityInstanceId"] = "c" * 64
shown = {**{k: state[k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live"}
def ok(c):
    return {"phase": c.phase, "ok": True}
def run(faults=None, seconds=5, staging=None, listener=None, whole=None, noninteractive=True, **changes):
    """(refusal code, or None once the listener phase was reached; report or None; how long it took)."""
    made, seen, took = {}, [], []
    def console(c):
        def start(role):
            def launch(fds):
                fds = (fds,) if type(fds) is int else fds
                return c.own_child(lambda: subprocess.Popen(
                    [node, "--input-type=module", "-e", peer, role, json.dumps(faults or {}), json.dumps(shown), *map(str, fds)],
                    stdin=subprocess.DEVNULL, pass_fds=fds, env={}), subprocess.Popen.kill, lambda p: p.poll() is not None)
            return launch
        enrollment = object()
        generation = c.own(lambda: stage(enrollment, start("authority"), start("console"), reconcile_history=lambda _: True,
            **{"refresh": True, "launch_check": True, **(staging or {})}), lambda g: g.close_reports() is None)
        made.update(enrollment=enrollment, selection=selection, authority=generation.authority, state=state, generation=generation)
        return ok(c)
    def readiness(c):
        began = time.monotonic()
        try:
            select = lambda _: whole(made) if whole else {**made, **{k: v(made) if callable(v) else v for k, v in changes.items()}}
            return r["make_adapter"](select, noninteractive=noninteractive)(c)
        finally:
            took.append(time.monotonic() - began)
            seen.append(c._supervisor.published.get("readiness"))
    def stop_here(c):
        if listener:
            listener(c, made)
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    steps = {**{p: ok for p in m["PHASES"]}, "console": console, "readiness": readiness, "listener": stop_here}
    refusal = m["rehearse_launcher"](steps, {"readiness": seconds})
    unknown = refusal["code"] == "store-outcome-unknown"
    assert refusal["cleanup"] == ("retained" if unknown else "stopped"), refusal
    if refusal["phase"] == "listener":
        expected = "store-outcome-unknown" if hasattr(made["generation"], "accept_input") else "prerequisite-unavailable"
        assert refusal["code"] == expected, refusal
        return None, seen[0], took[0]
    assert refusal["phase"] == "readiness", refusal
    return refusal["code"], seen[0], took[0]
def refused(code, faults=None, control=None, within=None, **options):
    """Refused and unpublished with the cause; accepted without it."""
    found, report, took = run(faults, **options)
    assert (found, report) == (code, None), (faults, options, found, report)
    assert within is None or took < within, (faults, took)
    kept = {k: v for k, v in options.items() if k == "seconds" and control is not None}
    found, report, _ = run(control, **kept)
    assert found is None and report is not None, ("control", control, found)
`;
const python = (code) => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint("done")`,
    JSON.stringify([process.execPath, PEER, state])], { cwd: ROOT, encoding: "utf8", env: {}, timeout: 110_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "done\n");
};

test("the readiness slot is empty, and nothing else in the product names the adapter", () => {
  const launcher = fs.readFileSync(path.join(ROOT, "lib/strict-launcher.py"), "utf8");
  assert.match(launcher, /"readiness": None,/);
  assert.match(launcher, /"readiness": 5,/, "the launcher's five-second limit");
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath ?? entry.path, entry.name);
      if (entry.isFile() && entry.name !== "strict-launcher-readiness.py") {
        assert.ok(!fs.readFileSync(file, "utf8").includes("strict-launcher-readiness"), file);
      }
    }
  }
});

test("it publishes the challenged report, and leaves the agent phase its own challenge", linux, () => python(String.raw`
checked, began = [], time.monotonic_ns()
def listener(c, made):
    report, generation = c.published("readiness"), made["generation"]
    assert report.origin is generation and report.state == shown and type(report.requested_at) is int
    assert began < report.requested_at < time.monotonic_ns(), "the challenge was made during this run"
    assert generation.reader.closed and generation.restart.request.closed and generation.restart.reader.closed
    assert not generation.launch.request.closed and not generation.launch.reader.closed
    admission = LaunchAdmission(generation, shown, lambda _: True)
    admit = lambda item, sequence: admission.admit(made["enrollment"], item, sequence, lambda *_: True, lambda _: "started")
    for sequence in (-1, 0, 1):
        assert admit(report, sequence) is None, "a readiness report admitted an agent"
    assert admit(type(report)(generation, shown), 0) == "started"
    checked.append(True)
assert run(listener=listener)[0] is None and checked
`));

test("only accepted readiness signals the console, once, without using launch", linux, () => python(String.raw`
import os
calls = []
def interactive(made):
    g = made["generation"]
    def accept():
        calls.append(g)
        assert g.reader.closed and g.restart.reader.closed and g.restart.request.closed
        assert not g.launch.request.closed and not g.launch.reader.closed
        return True
    g.accept_input = accept
    return made
for fault in ({"first": {"revision": 2}}, {"answer": {"challenge": "wrong"}}, {"changesAt": 2, "change": {"revision": 2}}):
    assert run(fault, whole=interactive)[:2] == ("evidence-invalid", None)
    assert not calls
def accepted(c, made):
    assert calls == [made["generation"]] and c.published("readiness").origin is calls[0]
assert run(whole=interactive, listener=accepted, noninteractive=False)[0] is None
assert len(calls) == 1
for flag in (False, 1):
    assert run(noninteractive=flag)[:2] == ("evidence-invalid", None)

def broken():
    raise BrokenPipeError()
for gate, code in ((None, "evidence-invalid"), (lambda: 1, "store-outcome-unknown"), (broken, "store-outcome-unknown")):
    def choose(made):
        made["generation"].accept_input = gate
        return made
    assert run(whole=choose, noninteractive=False)[:2] == (code, None)

for role in ("authority", "console"):
    def loses_peer(made):
        def send():
            child = getattr(made["generation"], role)
            child.kill()
            os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
            return True
        made["generation"].accept_input = send
        return made
    assert run(whole=loses_peer, noninteractive=False)[:2] == ("store-outcome-unknown", None)

# A peer that dies inside the callback refuses, even though the callback says True.
for role in ("authority", "console"):
    def dies(made):
        g = interactive(made)["generation"]
        accept = g.accept_input
        def then_dies():
            peer = getattr(g, role)
            peer.kill()
            os.waitid(os.P_PID, peer.pid, os.WEXITED | os.WNOWAIT)
            return accept()
        g.accept_input = then_dies
        return made
    calls.clear()
    assert run(whole=dies)[:2] == ("step-failed", None), role
    assert len(calls) == 1

# Simulate the budget expiring before the handoff or inside it without sleeping.
scope = r["make_adapter"].__globals__
observe = scope["_observe"]
for before in (True, False):
    calls.clear()
    def expire(generation, expected, context):
        report = observe(generation, expected, context)
        context.remaining = lambda: 0 if before or calls else 1
        return report
    scope["_observe"] = expire
    expected = "deadline-exceeded" if before else "store-outcome-unknown"
    assert run(whole=interactive)[:2] == (expected, None)
    assert len(calls) == int(not before)
scope["_observe"] = observe

# No call to poll()/wait() by readiness, even with an exited worker.
for role in ("authority", "console"):
    with subprocess.Popen(["/bin/true"]) as exited, subprocess.Popen(["/bin/sleep", "5"]) as living:
        try:
            os.waitid(os.P_PID, exited.pid, os.WEXITED | os.WNOWAIT)
            pair = type("Peers", (), {"authority": living, "console": living, role: exited})
            try:
                r["_require_peers"](pair)
                assert False
            except RuntimeError:
                pass
            assert exited.returncode is None
            assert os.waitid(os.P_PID, exited.pid, os.WEXITED | os.WNOWAIT).si_pid == exited.pid
        finally:
            living.kill()
`));

test("a missing, late, malformed or stale report refuses", linux, () => python(String.raw`
refused("step-failed", {"firstRaw": ""})
refused("step-failed", {"answerRaw": ""})
for where in ("firstDelay", "answerDelay"):
    refused("deadline-exceeded", {where: 10000}, {where: 300}, seconds=2.5, within=3)
for where in ("firstRaw", "answerRaw"):
    for raw in ("[]", "{", "\x00", '{"a":NaN}', '{"a":1,"a":1}', "[" * 400, '["challenge","state"]'):
        assert run({where: raw})[:2] == ("evidence-invalid", None), (where, raw)
# Valid but for its size, or a repeated key.
text = json.dumps(shown)
assert run({"firstRaw": text.ljust(512)})[0] is None
for raw in (text.ljust(513), text[:-1] + ',"revision":0}'):
    assert run({"firstRaw": raw})[:2] == ("evidence-invalid", None), raw
refused("evidence-invalid", {"stale": True})
refused("evidence-invalid", {"answer": {"challenge": "0" * 64}})
refused("evidence-invalid", {"answer": {"extra": 1}})
refused("evidence-invalid", {"first": {"extra": 1}})
`));

test("another enrollment, generation, binding or state refuses", linux, () => python(String.raw`
refused("evidence-invalid", enrollment=lambda made: object())
refused("evidence-invalid", enrollment=None)
refused("evidence-invalid", authority=lambda made: made["generation"].console)
refused("evidence-invalid", authority=None)
refused("evidence-invalid", generation=None)
refused("evidence-invalid", generation=None, enrollment=None)
refused("evidence-invalid", extra=1)
for missing in ("refresh", "launch_check"):
    refused("evidence-invalid", staging={missing: False})
other = {"projectId": "other", "sessionId": "other", "reviewRoundId": "other", "phase": "fill", "revision": 1,
         "reviewVersion": "d" * 64, "captureVersion": "d" * 64}
for name, value in other.items():
    assert run(selection={**selection, name: value})[:2] == ("evidence-invalid", None), name
    assert run(state={**state, name: value})[:2] == ("evidence-invalid", None), name
assert run(state={**state, "extra": 1})[:2] == ("evidence-invalid", None)
# Malformed the same way everywhere is still malformed.
bad = {"revision": "0"}
assert run({"first": bad, "answer": {"state": {**shown, **bad}}}, selection={**selection, **bad},
           state={**state, **bad})[:2] == ("evidence-invalid", None)
# The authority's own answer differs, from the first read or only by the challenged one.
for name, value in {**{k: other[k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "revoked"}.items():
    for call in (1, 2):
        refused("evidence-invalid", {"changesAt": call, "change": {name: value}}, {"changesAt": 3, "change": {name: value}})
    assert run({"first": {name: value}})[:2] == ("evidence-invalid", None), name
`));

test("inputs of the wrong shape are invalid evidence, not a failed step", linux, () => python(String.raw`
assert run()[0] is None
def invalid(label, **options):
    assert run(**options)[:2] == ("evidence-invalid", None), label
def without(value, name):
    return {k: v for k, v in value.items() if k != name}
for name in ("enrollment", "selection", "authority", "state", "generation"):
    invalid(("chosen", name), whole=lambda made: without(made, name))
for wrong in (lambda made: None, lambda made: 1, list, lambda made: tuple(made.items())):
    invalid("chosen type", whole=wrong)
for label, value in (("selection", selection), ("state", state)):
    for name in value:
        if name != "authorityInstanceId":  # Not in the binding, so there is nothing to compare it with.
            invalid((label, name), **{label: without(value, name)})
    for wrong in (None, 1, "x", list(value), set(value), list(value.items())):
        invalid((label, wrong), **{label: wrong})
for name in ("phase", "revision", "reviewVersion", "captureVersion"):
    for wrong in (None, [], {}, True, 1.0):
        invalid((name, wrong), selection={**selection, name: wrong}, state={**state, name: wrong})
`));

test("an authority or console that exits or can't answer refuses without waiting for the deadline", linux, () => python(String.raw`
for call in (1, 2):
    refused("step-failed", {"authorityExitsAt": call}, {"authorityExitsAt": 3}, within=4)
    refused("step-failed", {"unavailableAt": call}, {"unavailableAt": 3}, within=4)
for when in ("first", "answer"):
    refused("step-failed", {"consoleExits": when}, within=4)
# Only the exit itself can be noticed here: the console is still waiting, or its pipes stay open.
for when in ("firstDelay", "answerDelay"):
    refused("step-failed", {"authorityExitsAfterMs": 300, when: 10000}, {when: 300}, within=4)
for when in ("first", "answer"):
    refused("step-failed", {"consoleExits": when, "pipesHeld": True}, within=4)
# Both answered well, and one exits before the report is published.
scope = r["make_adapter"].__globals__
observe = scope["_observe"]
for role in ("authority", "console"):
    def then_exits(generation, *args):
        report = observe(generation, *args)
        getattr(generation, role).kill()
        getattr(generation, role).wait()
        return report
    scope["_observe"] = then_exits
    assert run()[:2] == ("step-failed", None), role
    scope["_observe"] = observe
    assert run()[0] is None
`));
