// #75: every real launcher phase we have, in one offline run. Real: preflight,
// directories, history, readiness, listener and browser. Stand-ins: authority,
// console, agent, stop, restart, the browser program, preflight's observations and
// the operator's mount policy. Each select below only picks published fields, so a
// phase that doesn't fit the one before it fails here. Strict stays unverified.
import { storeTest, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { elfFor, elfSkip } from "./fixtures/elf-exec.mjs";
import { enrollProject } from "./fixtures/strict-launcher-enrollment.mjs";
import { mockOperatorMetadata } from "./fixtures/strict-operator-metadata.mjs";
import { humanRecordInstanceId } from "../lib/strict-anchor-head.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { withProtectedHistory } from "../lib/strict-protected-history.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const url = (name) => pathToFileURL(path.join(ROOT, name)).href;
const skip = process.platform !== "linux" ? "the launcher is Linux only" : elfSkip || !process.geteuid?.() && "needs a non-root operator";
const test = (name, fn) => storeTest(name, { skip }, fn);

// Opens its startup page as Chrome would, and leaves a detached helper behind.
const BROWSER = String.raw`#!/usr/bin/python3 -IS
import http.client, json, os, subprocess, sys, time
here = os.path.dirname(os.path.abspath(__file__))
data = [a.partition("=")[2] for a in sys.argv if a.startswith("--user-data-dir=")][0]
subprocess.Popen(["/bin/sleep", "60"], start_new_session=True)
origin, nonce = json.load(open(data + "/Default/Preferences"))["session"]["startup_urls"][0].split("/#n=")
def call(method, path, body=None, **headers):
    c = http.client.HTTPConnection(origin[7:], timeout=5)
    c.request(method, path, body, {"Sec-Fetch-Site": "same-origin", **{k.replace("_", "-"): v for k, v in headers.items()}})
    return json.loads(c.getresponse().read())
if not os.path.exists(here + "/silent"):
    tab = call("POST", "/api/bind", json.dumps({"nonce": nonce}), Origin=origin, Content_Type="application/json")["tab"]
    call("GET", "/api/view", x_skel_tab=tab, x_skel_req="R" * 43)
time.sleep(60)
`;

function setup(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "skr-"));
  const home = fs.mkdtempSync("/tmp/skp-"); // The private path has a limit, so it can't sit under a store root of any length.
  t.after(() => [base, home].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const at = (name) => path.join(base, name);
  for (const name of ["store", "project", "scratch", "tools"]) fs.mkdirSync(at(name), { mode: 0o700 });
  const operator = mockOperatorMetadata(t.mock, at("store"));
  t.after(operator.check);
  const node = at("tools/node");
  fs.copyFileSync(fs.realpathSync(process.execPath), node);
  fs.chmodSync(node, 0o755);
  fs.writeFileSync(at("tools/browser.py"), BROWSER, { mode: 0o755 });
  fs.writeFileSync(at("tools/browser"), elfFor(at("tools/browser.py")), { mode: 0o755 });
  // The real history helper, after the same synthetic operator metadata.
  fs.writeFileSync(at("tools/helper.mjs"), `import { mock } from "node:test";
import { mockOperatorMetadata } from ${JSON.stringify(url("test/fixtures/strict-operator-metadata.mjs"))};
mockOperatorMetadata(mock, ${JSON.stringify(at("store"))});
await import(${JSON.stringify(url("lib/strict-launcher-history-helper.mjs"))});
`);
  // One enrolled session.
  fs.writeFileSync(at("project/plan.js"), "// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const observe = () => {
    const fd = fs.openSync(at("project"), fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); } finally { fs.closeSync(fd); }
  };
  const capture = observe(), plan = { storeParent: at("store"), project: at("project"), scratch: at("scratch"), agentHome: "fresh-tmpfs", writableBinds: [at("scratch")] };
  const selection = { projectId: "project", sessionId: "session", reviewRoundId: "round", phase: "skeleton", revision: 0,
    reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion };
  const initial = { ...selection, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null }, key = Buffer.alloc(32, 7);
  let record;
  assert.equal(withProtectedHistory(plan, { operation: "enroll", prompt: (text) => /Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1], use(layout) {
    const captureStore = createCaptureStore(layout.captures);
    captureStore.put(capture);
    const authority = createHumanAuthorityStore(layout.authority, { state: initial,
      policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } },
    { captureStore, observeUnderLock: observe, keyBytes: () => key });
    const code = deriveHumanCode(initial, "approve", key);
    assert.equal(authority.verifyAndCommit({ action: "approve", requestId: "approve", code }).kind, "committed");
    Object.assign(selection, { phase: "fill", revision: 1 });
    record = path.join(layout.authority, "human-authority.json");
    return true;
  } }), "history-checked");
  selection.authorityInstanceId = humanRecordInstanceId(JSON.parse(fs.readFileSync(record)));
  fs.rmdirSync(at("scratch")); // directories makes one for each launch.
  const { dev, ino } = fs.statSync(at("project")), before = fs.readFileSync(record);
  const pins = { selection, projectIdentity: { path: at("project"), dev, ino }, enrollmentIndex: at("tools/index") };
  fs.mkdirSync(pins.enrollmentIndex, { mode: 0o700 });
  enrollProject(pins.enrollmentIndex, { ...pins, storeParent: at("store") });
  return { base, home, unchanged: () => assert.deepEqual(fs.readFileSync(record), before, "no launch changes the authority record"), node, nodeSha: createHash("sha256").update(fs.readFileSync(node)).digest("hex"), nodeVersion: process.versions.node,
    pins };
}

const PRELUDE = String.raw`
import ctypes, json, os, runpy, signal, socket, subprocess, sys, time, traceback
load = lambda name: runpy.run_path("lib/strict-" + name + ".py")
m, seccomp, runtime = load("launcher"), load("desktop-seccomp"), load("runtime-policy")
D = json.loads(sys.stdin.read())
base, tools = D["base"], D["base"] + "/tools"
REAL = ("preflight", "directories", "history", "readiness", "listener", "browser")
receipt = runtime["receipt_from_observations"]({"platform": "Linux", "kernel_release": "6.6.0-test", "machine": "x86_64",
    "uid": str(os.geteuid()), "gid": str(os.getegid()), "client_role": "pinned-cli", "client_entrypoint_sha256": "1" * 64,
    "client_sha256": "2" * 64, "client_version": "1.0.0", "node_sha256": D["nodeSha"], "node_version": D["nodeVersion"],
    "bwrap_sha256": "3" * 64, "bwrap_version": "0.9.0", "filesystem_type": "ext4", "filesystem_source_sha256": "4" * 64,
    "mount_options_sha256": "5" * 64, "namespace_types": "user,mnt,pid,net,ipc,uts", "userns_max": "1000", "unprivileged_userns_clone": "1"})
filters = {"platform": "Linux", "arch": "x86_64", "filter_bytes": seccomp["seccomp_program"](), "seccomp_supported": True,
    "probe": {"status": "ok", "seccomp_mode": 2, "parent_filters": 0, "probe_filters": 1, "vsock_errno": seccomp["EAFNOSUPPORT"],
              "io_uring_errno": seccomp["ENOSYS"], "cleanup": "stopped"}}
isolation = {name: {"ok": True} for name in ("interop", "mnt", "session_bus", "browser_opener")}
display = {"platform": "Linux",
    "display_vars": {"sandbox": [], "control": {"injected": ["DISPLAY", "WAYLAND_DISPLAY"], "observed": ["DISPLAY", "WAYLAND_DISPLAY"]}},
    "display_paths": {"checked": ["/tmp/.X11-unix", "/mnt/wslg"], "sandbox_errnos": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2}, "control_present": True},
    "abstract_probe": {"status": "ok", "sandbox_errno": 111, "control_result": "connected"}, "cleanup": "stopped"}

def ok(c):
    return {"phase": c.phase, "ok": True}
events, reached = [], []
# Processes whose parent dies come to this one, so after a launch none can hide from descendants().
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
def peer(c, code, fds, *argv):
    return c.own_child(lambda: subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", code, *map(str, fds), *argv],
        stdin=subprocess.DEVNULL, pass_fds=fds, env={}), subprocess.Popen.kill, lambda p: p.poll() is not None)
AUTHORITY = "import socket, sys; socket.socket(fileno=int(sys.argv[1])).recv(1)"  # It holds both pipes until it is stopped.
CONSOLE = """
import json, os, sys, time
first, ask, answer, ask2, answer2 = map(int, sys.argv[2:7])
state = json.loads(sys.argv[7])
def send(fd, value):
    os.write(fd, json.dumps(value).encode())
    os.close(fd)
send(first, state)
for ask, answer in ((ask, answer), (ask2, answer2)):
    challenge = b""
    while chunk := os.read(ask, 64):
        challenge += chunk
    if challenge:
        send(answer, {"challenge": challenge.hex(), "state": state})
time.sleep(60)
"""
def authority(c, **binding):
    """A stand-in process on the real stage_authority, with the binding and the update pipe."""
    selection = D["pins"]["selection"]  # As enrolled, not as history published it: readiness compares the two.
    read, write = os.pipe()
    updates = c.own(lambda: os.fdopen(read, "rb", buffering=0), lambda file: file.close() is None)
    stage = load("protected-generation")["stage_authority"](c.published("history")["enrollment"],
        lambda fd: peer(c, AUTHORITY, (fd, write)), reconcile_history=lambda _: True)
    c.own(lambda: stage, lambda stage: stage.close() is None)  # After the child: an owned start inside another can't be proven.
    os.close(write)
    state = {k: v for k, v in selection.items() if k != "authorityInstanceId"}
    c.publish({"process": stage.authority, "stage": stage, "updates": updates,
               "binding": {**state, "protocolVersion": 2, "approvedVersion": state["reviewVersion"], "approvedCaptureVersion": state["captureVersion"], **binding}})
    return ok(c)
def console(c, **changes):
    """A stand-in process on the real stage_console."""
    given = c.published("authority")
    shown = {**{k: given["binding"][k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live", **changes}
    generation = load("protected-generation")["stage_console"](given["stage"], lambda fds: peer(c, CONSOLE, fds, json.dumps(shown)),
        refresh=True, launch_check=True)
    c.own(lambda: generation, lambda g: g.close_reports() is None)
    c.publish(generation)
    return ok(c)
def agent(c):
    for phase in REAL:
        reached.append(phase if c.published(phase) is not None else None)
    c.own_child(lambda: subprocess.Popen(["/bin/true"]), subprocess.Popen.kill, lambda p: p.poll() is not None)
    return ok(c)
def restart(c):
    c.publish("stopped")
    return ok(c)

def real(**host):
    """The real phases, with the host's configuration. Nothing here changes a published value."""
    host = {"receipt": receipt, "private": D["home"], "pins": D["pins"], "browser": tools + "/browser", **host}
    seen = lambda c: (c.published("preflight"), c.published("history"), c.published("authority"), c.published("console"))
    def for_readiness(c):
        _, history, authority, generation = seen(c)
        return {"enrollment": history["enrollment"], "selection": history["selection"], "authority": authority["process"],
                "state": authority["binding"], "generation": generation}
    def for_listener(c):
        preflight, history, authority, generation = seen(c)
        return {"node": preflight["node"], "captures": history["captures"], "state": authority["binding"],
                "generation": generation, "updates": authority["updates"]}
    return {
        "preflight": load("launcher-preflight")["make_preflight"](expected_receipt=host["receipt"], observe_runtime=lambda p, c: receipt,
            observe_seccomp=lambda c: filters, observe_isolation=lambda c: isolation, observe_display=lambda c: display, node_path=D["node"],
            excluded_roots=(base + "/store", base + "/project"), allow_self_owned_node=True,
            browser_path=host["browser"], allow_self_owned_browser=True),
        "directories": load("launcher-directories")["make_directories"](store_parent=base + "/store", project=base + "/project",
            scratch_parent=D["home"], private_parent=host["private"]),
        "history": load("launcher-history")["make_history"](lambda c: host["pins"], helper=tools + "/helper.mjs"),
        "readiness": load("launcher-readiness")["make_adapter"](for_readiness, noninteractive=True),
        "listener": load("launcher-listener")["make_adapter"](for_listener),
        "browser": load("launcher-browser")["make_adapter"]()}

def lease(status=None):
    """The project's enrollment record, after settling it as an operator would if it has this status."""
    name, = os.listdir(tools + "/index")
    with open(tools + "/index/" + name, "r+") as file:
        found = json.load(file)
        if found["status"] == status:
            found = {**found, "status": "closed"}
            del found["launchId"]
            file.seek(0)
            file.truncate()
            file.write(json.dumps(found, sort_keys=True, separators=(",", ":")) + "\n")
    return found["status"]

def updating(c):
    """The authority stand-in, with an update to the browser once preflight has seen it."""
    with open(tools + "/browser", "ab") as f:
        f.write(b"!")
    return authority(c)

class Watched:
    """The launcher's own context, noting when each owned thing is stopped and released."""
    def __init__(self, context):
        self._context = context
    def __getattr__(self, name):
        return getattr(self._context, name)
    def own_child(self, start, stop, exited, **options):
        phase = self.phase
        return self._context.own_child(start, lambda h: (events.append(("stop", phase)), stop(h))[1], exited, **options)
    def own(self, acquire, release, **options):
        phase = self.phase
        return self._context.own(acquire, lambda v: (events.append(("release", phase)), release(v))[1], **options)
    def own_stream(self, acquire, release):
        phase = self.phase
        return self._context.own_stream(acquire, lambda v: (events.append(("release", phase)), release(v))[1])

def descendants():
    """Every live process below this one, from /proc: no phase has to say what it started."""
    parents = {}
    for name in filter(str.isdigit, os.listdir("/proc")):
        try:
            state, parent = open("/proc/%s/stat" % name, errors="replace").read().rpartition(")")[2].split()[:2]
        except (FileNotFoundError, ProcessLookupError):
            continue
        if state != "Z":
            parents[int(name)] = int(parent)
    found, more = set(), {os.getpid()}
    while more:
        more = {pid for pid, parent in parents.items() if parent in more} - found
        found |= more
    return sorted(found)
def launch(deadlines=None, restarts=0, host=None, kept=0, **changes):
    """The refusal, or None. Whatever happened, nothing this launch made is left."""
    events.clear()
    reached.clear()
    assert descendants() == []
    steps = {"authority": authority, "console": console, "agent": agent, "stop": ok, "restart": restart, **real(**(host or {})), **changes}
    def watched(adapter):
        def call(c):
            try:
                return adapter(Watched(c))
            except Exception:
                trouble.append(traceback.format_exc())
                raise
        return call
    trouble = []
    result = m["rehearse_launcher"]({phase: watched(steps[phase]) for phase in m["PHASES"]}, deadlines, restarts=restarts)
    left = descendants()
    for pid in left:
        os.kill(pid, signal.SIGKILL)  # Started by this test.
    assert left == [], (left, result)
    assert sorted(os.listdir(base)) == ["project", "store", "tools"], (os.listdir(base), result, trouble)
    assert len(os.listdir(D["home"])) == kept, (os.listdir(D["home"]), result, trouble)
    launch.trouble = "\n".join(trouble)
    return result
def refused(phase, code, cleanup="stopped", **options):
    result = launch(**options)
    assert result == {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}, (result, launch.trouble)
    assert events == [e for e in events if e[0] == "stop"] + [e for e in events if e[0] == "release"], "files only after every exit"
    order = [m["PHASES"].index(p) for kind, p in events if kind == "release"]
    assert order == sorted(order, reverse=True) and max(order, default=0) <= m["PHASES"].index(phase), events
`;
const python = ({ unchanged, ...data }, code) => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint("done")`],
    { cwd: ROOT, input: JSON.stringify(data), encoding: "utf8", env: {}, timeout: 120_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([result.stdout, result.stderr], ["done\n", ""]);
  unchanged();
};

test("without injected phases the launcher still refuses at its first phase", (t) => {
  python(setup(t), String.raw`
assert [p for p, adapter in m["_ADAPTERS"].items() if adapter is not None] == ["preflight", "directories"]
result = m["_Supervisor"](m["_ADAPTERS"], m["_DEADLINES"]).run()
assert result == {"version": 1, "strictState": "unverified", "phase": "preflight", "code": "prerequisite-unavailable", "cleanup": "not-started"}, result
`);
});

test("every real phase accepts what the earlier ones publish, also after a restart", (t) => {
  python(setup(t), String.raw`
result = launch()
assert result is None and reached == list(REAL), (result, launch.trouble)
stops, releases = [[phase for kind, phase in events if kind == wanted] for wanted in ("stop", "release")]
assert stops == ["browser", "listener", "console", "authority"], stops  # The agent had already exited.
assert releases == ["browser", "browser", "browser", "listener", "console", "authority", "authority", "history", "directories", "directories", "directories"], releases
assert lease() == "closed"
result = launch(restarts=1)
assert result is None and reached == list(REAL) * 2, (result, launch.trouble)
`);
});

test("a refusal in each real phase cleans up every phase before it", (t) => {
  python(setup(t), String.raw`
other = {**D["pins"], "selection": {**D["pins"]["selection"], "authorityInstanceId": "0" * 64}}
refused("preflight", "evidence-invalid", "not-started", host={"receipt": {**receipt, "fingerprint_sha256": "0" * 64}})
refused("directories", "evidence-invalid", "not-started", host={"private": "/usr"})
refused("history", "evidence-invalid", host={"pins": other})
refused("readiness", "evidence-invalid", console=lambda c: console(c, revision=2))
refused("listener", "step-failed", authority=lambda c: authority(c, approvedVersion=None))  # Readiness can't see this field.
refused("preflight", "prerequisite-unavailable", "not-started", host={"browser": tools + "/missing"})
refused("preflight", "evidence-invalid", "not-started", host={"browser": tools + "/browser.py"})  # A script.
refused("browser", "evidence-invalid", authority=updating)
assert launch() is None, launch.trouble
`);
});

test("a lost child refuses the next phase, and a late one is stopped with everything before it", (t) => {
  python(setup(t), String.raw`
def process_of(c, phase):
    value = c.published(phase)
    return value["process"] if phase == "authority" else value.console if phase == "console" else value.process
for last, next_phase, children in (("listener", "browser", ("authority", "console")), ("browser", "agent", ("authority", "console", "listener"))):
    adapter = real()[last]
    for lost in children:
        def then_lose(c):
            reply, process = adapter(c), process_of(c, lost)
            process.kill()
            os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT)  # Only the phase may reap it.
            return reply
        refused(next_phase, "step-failed", **{last: then_lose})
        assert reached == [], lost
def silent_console(c):
    reply = console(c)
    process_of(c, "console").send_signal(signal.SIGSTOP)
    return reply
refused("readiness", "deadline-exceeded", deadlines={"readiness": 1}, console=silent_console)
open(tools + "/silent", "w").close()
started = time.monotonic()
refused("browser", "deadline-exceeded", deadlines={"browser": 2})
assert 2 <= time.monotonic() - started < 20
os.unlink(tools + "/silent")
assert launch() is None, launch.trouble
`);
});

test("a launch that keeps its directories doesn't block the next, which lists them and leaves them alone", (t) => {
  python(setup(t), String.raw`
lock, runs, records = base + "/store/history-v1/authority-v1/.authority-lock", D["home"], []
def noting():  # The phase remembers an unknown outcome, so each launch makes its own.
    history = real()["history"]
    def phase(c):
        records.append(c.published("directories"))
        return history(c)
    return phase
def browser_dies(c):  # The other way to keep them: an exit nobody can prove.
    time.sleep(1)  # The scope reports what the browser started several times a second. Killed sooner, it may not have.
    c.published("browser").process.kill()
    return {"phase": c.phase, "ok": False, "code": "step-failed"}
open(lock, "w").close()
refused("history", "store-outcome-unknown", "retained", kept=2, history=noting())
assert events == []
os.unlink(lock)
refused("agent", "step-failed", "unproven", kept=4, agent=browser_dies)
refused("history", "evidence-invalid", kept=4, history=noting())  # The lease is still open.
records.pop()
assert lease("open") == "closed"
before = sorted(os.walk(runs))
assert len(os.listdir(runs)) == 4 and not [f for _, _, files in before for f in files], "no URL is left"
assert launch(kept=4, restarts=1, history=noting()) is None and reached == list(REAL) * 2, launch.trouble
assert sorted(os.walk(runs)) == before
first, *later = records
mine = lambda record: {record["storePlan"]["scratch"], record["privatePath"]}
assert first["leftovers"] == () and len(later) == 2 and all(len(record["leftovers"]) == 4 and mine(first) <= set(record["leftovers"]) for record in later)
assert len(set.union(*map(mine, records))) == 6, "no name is used twice"
`);
});

test("a stopped listener is gone after the browser phase refuses, and one left behind is noticed", (t) => {
  python(setup(t), String.raw`
listener, stuck = real()["listener"], []
def stopped_listener(c):
    reply, process = listener(c), c.published("listener").process
    process.send_signal(signal.SIGSTOP)
    while open("/proc/%d/stat" % process.pid).read().rpartition(")")[2].split()[0] != "T":
        time.sleep(0.01)
    stuck.append(process)
    return reply
refused("browser", "evidence-invalid", listener=stopped_listener, authority=updating)
refused("browser", "deadline-exceeded", listener=stopped_listener, deadlines={"browser": 2})  # It never answers.
assert [process.returncode for process in stuck] == [-signal.SIGKILL] * 2
# The control: the launcher is told the exit is proven, so it never stops this one.
def believed(c):
    reply = stopped_listener(c)
    c._supervisor.children[-1].proven = True
    return reply
try:
    launch(listener=believed, authority=updating)
except AssertionError as error:
    left, result = error.args[0]
    assert left == [stuck[-1].pid] and result["cleanup"] == "stopped", (left, result)
else:
    raise SystemExit("a listener left behind wasn't noticed")
`);
});
