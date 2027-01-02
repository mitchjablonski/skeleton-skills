// #75: the unattached authority phase adapter behind the real history phase, with
// stand-ins for the rest. The store, socket, pipe and processes are real. The console
// is this test speaking the real channel. Strict stays unverified.
// Shared by the test/strict-launcher-authority*.test.mjs files, which run in parallel.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalAnchorJson } from "../../lib/strict-anchor-head.mjs";
import { deriveHumanCode } from "../../lib/strict-human-command.mjs";
import { createStrictStopReceiptStore } from "../../lib/strict-stop-receipt-store.mjs";
import { ROOT, fixture, key, sha256 } from "./strict-launcher-history.mjs";

export const url = name => JSON.stringify(pathToFileURL(path.join(ROOT, name)).href);
export const PRELUDE = String.raw`
import select, signal, socket, struct, traceback
a = runpy.run_path("lib/strict-launcher-authority.py")
stage_console = runpy.run_path("lib/strict-protected-generation.py")["stage_console"]
def held():
    return {fd: os.readlink("/proc/self/fd/" + fd) for fd in os.listdir("/proc/self/fd") if os.path.lexists("/proc/self/fd/" + fd)}
def children():
    with open("/proc/self/task/%d/children" % os.getpid()) as file:
        return file.read().split()
class Console:
    """The console's end of the channel: one command at a time."""
    def __init__(self, fd):
        self.socket, self.sequence = socket.socket(fileno=os.dup(fd)), 0
        self.socket.settimeout(5)
    def exactly(self, size):
        data = b""
        while len(data) < size:
            part = self.socket.recv(size - len(data))
            if not part:
                raise EOFError
            data += part
        return data
    def call(self, operation, **args):
        self.sequence += 1
        body = json.dumps({"version": 1, "sequence": self.sequence, "operation": operation, "args": args}, separators=(",", ":")).encode()
        self.socket.sendall(struct.pack(">I", len(body)) + body)
        return json.loads(self.exactly(struct.unpack(">I", self.exactly(4))[0]))["result"]
    def miss(self):
        """A wrong code. In a fill this is the durable commit that leaves the session live."""
        return self.call("verifyAndCommit", action="reshape", requestId="miss", code="00000000")
    def reshape(self):
        return self.call("verifyAndCommit", action="reshape", requestId="reshape", code=D["code"])
def waiting(pipe):
    """What the listener would read now: its updates, or b'' at end of file, or None if nothing came."""
    return pipe.read(65536) if select.select([pipe], [], [], 0)[0] else None
def inside(pid):
    return {int(fd): os.readlink("/proc/%d/fd/%s" % (pid, fd)) for fd in os.listdir("/proc/%d/fd" % pid)}
UNAVAILABLE = {"kind": "rejected", "code": "unavailable"}
phase = a["make_authority"](worker=D["worker"])
published = {}
def launch(use=None, phase=phase, between=None, seconds=15, died=False, cleanup="stopped", exposed=False):
    """What the launcher reports, or "opened" once use() ran in the console phase. No
    process may be left, whatever happened."""
    settle()  # The launch before may have kept the project's lease.
    before = held()
    # A busy disk can hold a sync for longer than the launcher's 2 s a call. Only a case
    # that expects a clean end waits longer. The others keep the real limits.
    patient = cleanup == "stopped"
    launcher = m["rehearse_launcher"].__globals__
    launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8 if patient else 2
    phase.__globals__["_STOP_SECONDS"] = 6 if patient else 1.5
    def wrapped(c):
        published["history"] = c.published("history")
        c.own(lambda: "scratch", lambda _: True)  # As the real directories phase does.
        if between:
            between(c)
        try:
            return phase(c)
        finally:
            published["authority"] = c._supervisor.published.get("authority")
            published["children"] = [child.handle.pid for child in c._supervisor.children if child.lasting]
    def console(c):
        made = c.published("authority")
        if exposed:  # The stage still holds the console's end.
            return ok(c)
        fake = []
        generation = c.own_stream(lambda: stage_console(made["stage"], lambda fds: fake.append(Console(fds[0])), refresh=True, launch_check=True),
                           lambda g: g.close_reports() is None)
        assert generation.reconcile_history is made["stage"].reconcile_history, "admission asks the same question"
        assert generation.enrollment is c.published("history")["enrollment"] and generation.authority is made["process"]
        try:
            if use:
                use(c, made, fake[0])
        except Exception:
            traceback.print_exc()  # The launcher reports only a code.
            raise
        finally:
            fake[0].socket.close()
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    def readiness(c):
        c.accept_input(lambda: True)
        return {"phase": c.phase, "ok": False, "code": "step-failed"}
    result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "preflight": preflight, "directories": directories,
        "history": adapter, "authority": wrapped, "console": console, "readiness": readiness}, {"authority": seconds})
    # An unproven exit keeps what was held, until the launcher itself exits. "retained" keeps only files.
    assert (held().items() <= before.items() or result["cleanup"] == "unproven") and children() == [], (result, held(), before, children())
    for pid in published["children"]:
        assert not os.path.exists("/proc/%d" % pid)
    if result["phase"] == "console" and not died:
        assert (result["code"], result["cleanup"]) == ("prerequisite-unavailable", cleanup), result
        return "opened"
    assert died or exposed or published["authority"] is None, "published despite a refusal"
    return [result[name] for name in ("phase", "code", "cleanup")]
`;

// The launcher runs `python` and returns its `result`.
export function authority(t, fault, approved = true) {
  const f = fixture(t, { approved }), { tools, store } = f.places;
  const { authorityInstanceId, ...state } = f.pin;
  const extra = { worker: path.join(tools, "worker.mjs"), lock: path.join(store, "history-v1/authority-v1/.authority-lock"),
    binding: { ...state, protocolVersion: 2, approvedVersion: approved ? state.reviewVersion : null,
      approvedCaptureVersion: approved ? state.captureVersion : null } };
  extra.code = deriveHumanCode(extra.binding, approved ? "reshape" : "approve", key);
  extra.approved = { ...extra.binding, phase: "fill", revision: state.revision + 1,
    approvedVersion: state.reviewVersion, approvedCaptureVersion: state.captureVersion };
  // The real worker, after the same synthetic operator metadata and at most one fault.
  f.worker = (fault = "") => fs.writeFileSync(extra.worker, `import fs from "node:fs";
import { mock } from "node:test";
import { mockOperatorMetadata } from ${url("test/fixtures/strict-operator-metadata.mjs")};
mockOperatorMetadata(mock, ${JSON.stringify(store)});
${fault}
await import(${url("lib/strict-launcher-authority-worker.mjs")});
`);
  f.worker(fault);
  // A copy of the worker whose update limit is too small for any binding.
  f.smallUpdates = () => {
    const name = "lib/strict-launcher-authority-worker.mjs", source = fs.readFileSync(path.join(ROOT, name), "utf8");
    const copy = path.join(tools, "small.mjs"), limit = "MAX_UPDATE = 4096;";
    assert.equal(source.split(limit).length, 2);
    fs.writeFileSync(copy, source.replace(limit, "MAX_UPDATE = 64;").replace(/"\.\/(strict-[a-z-]+\.mjs)"/g, (_, file) => url("lib/" + file)));
    const shim = fs.readFileSync(extra.worker, "utf8");
    assert.ok(shim.includes(url(name)));
    fs.writeFileSync(extra.worker, shim.replace(url(name), JSON.stringify(pathToFileURL(copy).href)));
  };
  // This round's enrolled stop store, and the real one-shot helper that writes it.
  f.stops = () => {
    const context = { projectId: state.projectId, sessionId: state.sessionId, reviewRoundId: state.reviewRoundId };
    const parent = path.join(store, "stop-v1"), dir = path.join(parent, sha256(canonicalAnchorJson(context)));
    const requests = path.join(store, "stop-requests-v1");
    for (const dir of [parent, requests]) fs.mkdirSync(dir, { mode: 0o700 });
    const handle = createStrictStopReceiptStore(dir, context), worker = path.join(tools, "stops.mjs");
    fs.writeFileSync(worker, fs.readFileSync(extra.worker, "utf8").replace(url("lib/strict-launcher-authority-worker.mjs"),
      url("lib/strict-launcher-stop-store.mjs")));
    Object.assign(extra, { stops: { worker, instance: handle.readInstanceIdentity().instanceId } });
    return { handle, dir, context, requests, read: () => JSON.parse(fs.readFileSync(path.join(dir, "stop-evidence.json"), "utf8")) };
  };
  f.launch = (python, changes = {}) => f.python(`${PRELUDE}\n${python}`, { ...extra, ...changes });
  return Object.assign(f, { extra });
}

// The real agent, stop and restart phases over the real authority and stores. The sandbox,
// its proof, the console and the browser are stand-ins.
export const FILL = String.raw`
import shutil, types
final = runpy.run_path("lib/strict-launcher-final-capture.py")["make_final_capture"](D["node"]["path"])
def namespace_gone(started):
    return started[-1].returncode == 0
open_stops = runpy.run_path("lib/strict-launcher-stop-store.py")["open_stop_store"]
check = runpy.run_path("test/live/strict-launcher-agent-check.py")
launcher = m["rehearse_launcher"].__globals__
launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
phase.__globals__["_STOP_SECONDS"] = 6
times = {}
def child(c, args, fds=()):
    return c.own_child(lambda: subprocess.Popen(args, env={}, pass_fds=fds, stdin=subprocess.DEVNULL), subprocess.Popen.kill, lambda p: p.poll() is not None)
def attempt(restarts=0, change_in=None, refuse_in=None, ending=None, **how):
    """What the launcher reports, how many agents started, the record's status, and if it was left as changed."""
    settle()
    launches, started, changed, ends = [], [], [], []
    def directories(c):
        launches.append(1)
        plan, project = {**D["plan"], "writableBinds": tuple(D["plan"]["writableBinds"])}, D["identity"]
        shutil.rmtree(plan["scratch"] + "/stage", ignore_errors=True)
        stage = c.own(lambda: check["gate"]["WorkspaceStage"](plan["scratch"], plan["scratch"] + "/stage"), lambda s: s.close() is None)
        assert stage.prepare()
        root = plan["storeParent"] + "/history-v1"
        c.publish({"storePlan": plan, "privatePath": D["privatePath"], "projectIdentity": project, "stagePath": str(stage.path), "workspaceStage": stage,
                   "history": {"root": root, "captures": root + "/captures-v1", "firstEnrollment": False}})
        return ok(c)
    def console(c):
        selected = c.published("history")["selection"]
        shown = {**{name: selected[name] for name in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live"}
        def spawn(fds):
            # This test is the console that commands the authority and reports the end.
            ends[:] = [Console(fds[0]), os.dup(fds[6])]
            return child(c, [sys.executable, "-I", "-S", "-c", check["console"], *map(str, fds[1:6]), json.dumps(shown), "good"], tuple(fds[:6]))
        made = c.own_stream(lambda: stage_console(c.published("authority")["stage"], spawn, refresh=True, launch_check=True, end_report=True), lambda g: g.close_reports() is None)
        c.watch_end(made.end)
        c.publish(made)
        return ok(c)
    def peer(c):
        if c.phase == "browser" and len(launches) == change_in:
            with open(D["record"]) as file:
                text = file.read().replace(record()["launchId"], "0" * 64)
            with open(D["record"], "w") as file:
                file.write(text)
            changed.append(text)
        c.publish(types.SimpleNamespace(process=child(c, ["/bin/sleep", "60"]), generation=c.published("console")))
        return ok(c)
    class Host:
        def materialize(self, c, store, review, capture, path, *, helpers):
            shutil.copytree(D["plan"]["project"], path)
            os.chmod(path, 0o700)
            return (("plan.js", "fenced"),)
        def current(self, c, generation):
            return True
        def start(self, generation, workspace):
            # The client "runs" once the gate opens: the wrapper reads its end of the pipe and exits.
            # One that "stays" runs until it is killed.
            args = ["/bin/sh", "-c", "read x; exec /bin/sleep 120"] if how.get("stays") else ["/bin/head", "-c1"]
            wrapper = subprocess.Popen(args, env={}, stdin=subprocess.PIPE,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            started.append(wrapper)
            class Gate:
                def release(self):
                    wrapper.stdin.close()
                    return True
                def close(self):
                    wrapper.stdin.close()
                    return True
            return check["adapter"]["GatedNamespace"](wrapper, Gate())
        def verify(self, c, namespace):
            return check["pin_fixture"](namespace) and len(launches) != refuse_in
        def stop_store(self, c):
            return open_stops(c.published("preflight")["node"]["path"], c.published("directories")["storePlan"],
                              c.published("history")["selection"], D["stops"]["instance"], worker=D["stops"]["worker"])
        def terminate(self, namespace):
            times.setdefault("killed", (time.monotonic(), namespace.wrapper.poll()))
            namespace.wrapper.kill()
        def exited(self, namespace):
            return namespace.wrapper.poll() is not None
        def request_stop(self, namespace, begun, deadline):
            return "graceful"
        def final_capture(self, c, exit_proven, stage, captures, approved, *, helpers):
            times["captured"] = True
            assert exit_proven is True and namespace_gone(started)
            if how.get("slow_capture"):
                # Its kill doesn't land in time, as in a disk sync. The launcher's own does.
                worker = os.path.dirname(D["stops"]["worker"]) + "/slow-capture.mjs"
                with open(worker, "w") as file:
                    file.write("setTimeout(() => {}, 60000);")
                slow = runpy.run_path("lib/strict-launcher-final-capture.py")["make_final_capture"](D["node"]["path"], worker=worker)
                slow.__globals__["_end"] = lambda child: False
                found = slow(types.SimpleNamespace(remaining=lambda: 0.5), exit_proven, stage, captures, approved, helpers=helpers)
                assert found == {"outcome": "unknown"} and len(helpers) == 1 and helpers[0].poll() is None
                return found
            return final(c, exit_proven, stage, captures, "0" * 64 if how.get("other_capture") else approved, helpers=helpers)
        def prove_finalization(self, namespace, deadline, proof, member):
            times.setdefault("proof", deadline - time.monotonic())
            if how.get("no_client"):
                return None
            return proof(namespace, "12345678-1234-4234-8234-123456789abc", "pid:[123]", 1, namespace.wrapper.pid,
                         namespace.wrapper_started, (member("init", 11, 2), member("worker", 12, 3)))
        def retire(self, c, generation):
            return True
    def select(c):
        history, authority = c.published("history"), c.published("authority")
        return {"selection": history["selection"], "enrollment": history["enrollment"], "authority": authority["process"],
                "state": authority["binding"], "generation": c.published("console")}
    phases = check["make_phases"](Host())
    if how.get("slow_writer"):
        # Killed at its limit, but not gone within the second it gets, as in a disk sync.
        class Slow(subprocess.Popen):
            def wait(self, timeout=None):
                raise subprocess.TimeoutExpired("writer", timeout)
        writer = phases["stop"].__globals__["_HANDOFF"]["_host_reply"].__globals__
        writer.update(_WRITER_SECONDS=0.01, subprocess=type("Patched", (), {**vars(subprocess), "Popen": Slow}))
    def agent(c):
        """The client works, then the person ends the session in the ways "ending" names."""
        answer = phases["agent"](c)
        if answer["ok"]:
            if ending:
                with open(c.published("directories")["stagePath"] + "/plan.js", "w") as file:
                    file.write("// SKEL[1] body\ncompleted\n// /SKEL[1]\n")
            if ending in ("both", "revoked"):
                assert ends[0].call("endSession", requestId="end")["kind"] == "admissions-revoked"
            if ending in ("both", "frame", "partial"):
                os.write(ends[1], b"end-confirmed\n"[:4 if ending == "partial" else None])
            os.close(ends[1])
            ends[0].socket.close()
        elif ends:
            os.close(ends[1])
            ends[0].socket.close()
        return answer
    def stop(c):
        times["stop"] = (time.monotonic(), c.remaining())
        return phases["stop"](c)
    steps = {"preflight": preflight, "directories": directories, "history": adapter, "authority": phase, "console": console,
             "readiness": check["readiness"](select, noninteractive=True), "listener": peer, "browser": peer, **phases, "agent": agent, "stop": stop}
    result = m["rehearse_launcher"](steps, restarts=restarts)
    assert children() == [], (result, [(pid, open("/proc/%s/stat" % pid).read().split(") ")[-1][0], open("/proc/%s/cmdline" % pid).read()) for pid in children()])
    with open(D["record"]) as file:
        same = file.read() == changed[0] if changed else None
    return [result and [result[name] for name in ("phase", "code", "cleanup")], len(started), record()["status"], same]
`;

// The approval command's own phases, with the real history, authority and stop. The commands
// are sent from the browser phase, once the launcher has opened input.
export const APPROVAL = String.raw`
import contextlib, io
command = runpy.run_path("lib/strict-launcher-approve.py")
PHASES = command["PHASES"]
make_directories = runpy.run_path("lib/strict-launcher-directories.py")["make_directories"]
stop = runpy.run_path("lib/strict-launcher-approval-stop.py")["stop"]
approving = a["make_authority"]("skeleton", worker=D["worker"])
FIRST = D["pins"]["selection"]
def approval(use=None, between=None, phase=approving, stop=stop, whole=False, directories=directories, fails=None):
    """The refusal, the state that stop published, the record's status, and how the authority
    ended by itself. With whole, the command's exit code and line instead of the refusal.
    The phase that fails names does its work first, and then refuses."""
    settle()
    before, consoles, seen = held(), [], {}
    launcher = m["rehearse_launcher"].__globals__
    launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
    phase.__globals__["_STOP_SECONDS"] = 6
    def opening(c):
        c.own(lambda: "scratch", lambda _: True)
        if between:
            between(c)
        return phase(c)
    def console(c):
        generation = c.own_stream(lambda: stage_console(c.published("authority")["stage"], lambda fds: consoles.append(Console(fds[0])),
                                           refresh=True, launch_check=True), lambda g: g.close_reports() is None)
        generation.accept_input = lambda: True  # As the real console attaches its gate.
        c.publish(generation)
        return ok(c)
    def readiness(c):
        c.accept_input(lambda: True)
        return ok(c)
    def browser(c):
        process = c.published("authority")["process"]
        try:
            if use:
                use(c, c.published("authority"), consoles[0])
            until = time.monotonic() + 5  # Syncing can be slow.
            while process.poll() is None and time.monotonic() < until:
                time.sleep(0.02)
            seen["ended"] = process.returncode
        except Exception:
            traceback.print_exc()
            raise
        finally:
            consoles[0].socket.close()  # As when the person closes the terminal.
        return ok(c)
    def stopping(c):
        try:
            return stop(c)
        finally:
            seen["final"] = c._supervisor.published.get("stop")
    def pinned(c):
        c.publish({"schema": "strict-launcher-preflight/v1", "node": D["node"]})
        return ok(c)
    table = {**{p: ok for p in PHASES}, "preflight": pinned, "directories": directories, "history": adapter,
        "authority": opening, "console": console, "readiness": readiness, "browser": browser, "stop": stopping}
    if fails:
        work = table[fails]
        def failing(c):
            work(c)
            consoles[0].socket.close()
            return {"phase": c.phase, "ok": False, "code": "step-failed"}
        table[fails] = failing
    if whole:
        with contextlib.redirect_stdout(io.StringIO()) as said:
            code = m["launch"]([], "usage", table, PHASES, command["report"])
        return [[code, said.getvalue().split(".")[0]], seen["final"] and seen["final"]["selection"], record()["status"]]
    result = m["rehearse_launcher"](table, phases=PHASES)
    assert (held().items() <= before.items() or result["cleanup"] == "unproven") and children() == [], (result, held(), before)
    final = seen.get("final")
    return [result and [result[name] for name in ("phase", "code", "cleanup")], final and final["selection"], record()["status"], seen.get("ended")]
def approve(console, code=None):
    return console.call("verifyAndCommit", action="approve", requestId="approve", code=code or D["code"])
def send(console, operation, **args):
    """A command whose reply nobody waits for."""
    console.sequence += 1
    body = json.dumps({"version": 1, "sequence": console.sequence, "operation": operation, "args": args}, separators=(",", ":")).encode()
    console.socket.sendall(struct.pack(">I", len(body)) + body)
APPROVED = {**FIRST, "phase": "fill", "revision": 1}
COMMITTED = [None, APPROVED, "closed", 0]
def ordinary(selection):
    """An ordinary launch's history, with these pins and the record as it is."""
    return run(h["make_history"](lambda c: {**D["pins"], "selection": selection}, helper=D["helper"]))
`;
export const approval = (t, python, fault) => {
  const f = authority(t, fault, false);
  f.source = path.join(f.places.project, "plan.js");
  f.approval = code => f.launch(`${APPROVAL}\n${code}`);
  if (python) f.approval(`${python}\nresult = None`);
  return f;
};
