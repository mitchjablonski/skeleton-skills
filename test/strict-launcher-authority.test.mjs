// #75: the unattached authority phase adapter behind the real history phase, with
// stand-ins for the rest. The store, socket, pipe and processes are real. The console
// is this test speaking the real channel. Strict stays unverified.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { readPinnedApproval } from "../lib/strict-human-authority-store.mjs";
import { ROOT, fixture, key, temporary, test } from "./fixtures/strict-launcher-history.mjs";
import { tabHelpers } from "./fixtures/launcher-listener-harness.mjs";
import { enrollFirstSkeleton } from "../lib/strict-launcher-first-enrollment.mjs";
import { openLauncherEnrollment } from "../lib/strict-launcher-enrollment.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";

const url = name => JSON.stringify(pathToFileURL(path.join(ROOT, name)).href);
const PRELUDE = String.raw`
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
function authority(t, fault, approved = true, firstEnrollment) {
  const f = fixture(t, { approved, firstEnrollment }), { tools, store } = f.places;
  const { authorityInstanceId, ...state } = f.pin;
  const extra = { worker: path.join(tools, "worker.mjs"), lock: path.join(store, "history-v1/authority-v1/.authority-lock"),
    binding: { ...state, protocolVersion: 2, approvedVersion: approved ? state.reviewVersion : null,
      approvedCaptureVersion: approved ? state.captureVersion : null } };
  if (firstEnrollment) extra.fresh = true;
  else extra.code = approved ? deriveHumanCode(extra.binding, "reshape", key) :
    readPinnedApproval(path.dirname(f.record), { projectId: state.projectId, sessionId: state.sessionId },
      { captureStore: f.captures }, authorityInstanceId, extra.binding).code;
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
  f.launch = (python, changes = {}) => f.python(`${PRELUDE}\n${python}`, { ...extra, ...changes });
  return Object.assign(f, { extra });
}

test("the authority slot is empty, and nothing else in the product names the adapter or its worker", () => {
  const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");
  for (const file of ["lib/strict-launcher.py", "lib/strict-launcher-approve.py"]) assert.match(read(file), /"authority": None,/, file);
  const own = ["lib/strict-launcher-authority.py", "lib/strict-launcher-authority-worker.mjs"];
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      const file = path.relative(ROOT, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/");
      if (entry.isFile() && !own.includes(file)) assert.doesNotMatch(read(file), /strict-launcher-authority(?!-retirement\/v1)/, file);
    }
  }
});

test("the authority holds only its channel, its launcher's link and the updates", t => {
  const f = authority(t);
  const found = f.launch(String.raw`
seen = {}
def use(c, made, console):
    process, stage, updates = made["process"], made["stage"], made["updates"]
    fds = inside(process.pid)
    pipe = os.readlink("/proc/self/fd/%d" % updates.fileno())
    own = held()
    with open("/proc/%d/cmdline" % process.pid, "rb") as file:
        seen["arguments"] = file.read().split(b"\0")[1:-1] == [D["worker"].encode()]
    with open("/proc/%d/environ" % process.pid, "rb") as file:
        seen["environment"] = file.read().decode()
    seen["session"] = os.getsid(process.pid) == process.pid
    seen["keys"], seen["binding"] = sorted(made), made["binding"]
    seen["std"] = [fds[1], fds[2]]
    # Node's own event loop uses anonymous inodes and unnamed pipes. The update pipe and two sockets are ours.
    seen["sockets"] = sum(link.startswith("socket:") for link in fds.values())
    seen["writers"] = [fd for fd, link in fds.items() if link == pipe].__len__()
    seen["files"] = [link for link in fds.values() if link.startswith("/") and link != "/dev/null"]
    seen["launcher"] = list(own.values()).count(pipe)
    seen["shared"] = sorted(set(fds.values()) & set(own.values()) - {"/dev/null", pipe} - {l for l in own.values() if l.startswith("anon")})
    seen["state"] = console.call("state")
    seen["quiet"] = waiting(updates)
result = [launch(use), seen]`);
  const { phase, revision, reviewVersion, captureVersion } = f.extra.binding;
  assert.deepEqual(found, ["opened", { arguments: true, environment: "", session: true,
    keys: ["binding", "process", "retire", "schema", "stage", "updates"], binding: f.extra.binding, std: ["/dev/null", "/dev/null"],
    sockets: 2, writers: 1, files: [], launcher: 1, shared: [],
    state: { phase, revision, reviewVersion, captureVersion, admissions: "live" }, quiet: null }]);
});

test("each commit is sent before its reply, and ending the session closes the updates", t => {
  const f = authority(t);
  f.launch(String.raw`
def use(c, made, console):
    updates = made["updates"]
    assert console.miss()["kind"] == "mismatch"
    assert json.loads(waiting(updates)) == D["binding"], "already there when the reply arrives"
    assert console.miss()["kind"] == "mismatch" and waiting(updates) is None, "an exact retry commits nothing"
    assert console.call("endSession", requestId="end")["kind"] == "admissions-revoked"
    assert waiting(updates) == b"" and console.call("state")["admissions"] == "revoked"
    found = made["retire"](10)  # An ended session is never settled: a reopen can't tell it from a failed read.
    assert (found["settled"], found["binding"], found["code"]) == (False, None, "history-unsettled"), found
assert launch(use, cleanup="unproven") == "opened"
result = None`);
});

test("a full pipe or a lost listener closes the updates and stops further commits", t => {
  // The last command never reached the store, so it leaves nothing in doubt.
  const after = String.raw`
    assert console.call("recapture", requestId="later") == UNAVAILABLE
    found = made["retire"](10)
    assert found["settled"] is True and found["binding"] == D["binding"], found
assert launch(use) == "opened"
result = None`;
  authority(t).launch(String.raw`
def use(c, made, console):
    updates, pid = made["updates"], made["process"].pid
    pipe = os.readlink("/proc/self/fd/%d" % updates.fileno())
    fd = next(fd for fd, link in inside(pid).items() if link == pipe)
    other = os.open("/proc/%d/fd/%d" % (pid, fd), os.O_WRONLY | os.O_NONBLOCK)
    try:
        while True:
            os.write(other, b" " * 4096)
    except BlockingIOError:
        os.close(other)
    assert console.miss()["kind"] == "mismatch"
    while waiting(updates):  # Only the filler, then end of file.
        pass
    assert updates.read(1) == b""${after}`);
  authority(t).launch(String.raw`
def use(c, made, console):
    made["updates"].close()
    assert console.miss()["kind"] == "mismatch"${after}`);
  const small = authority(t);
  small.smallUpdates();
  small.launch(String.raw`
def use(c, made, console):
    assert console.miss()["kind"] == "mismatch"
    assert waiting(made["updates"]) == b"", "an update over the limit is never sent, even in part"${after}`);
  // The control: a reader.
  authority(t).launch(String.raw`
def use(c, made, console):
    assert console.miss()["kind"] == "mismatch"
    assert console.call("recapture", requestId="later") != UNAVAILABLE
assert launch(use) == "opened"
result = None`);
});

test("it opens approved fills only, and never observes the workspace", t => {
  const refused = authority(t, "", false);
  assert.deepEqual(refused.launch(String.raw`
asked = []
a["_EXEC"]["spawn_pinned_executable"] = lambda *_, **__: asked.append("process")
result = [launch(), asked]`),
  [["authority", "evidence-invalid", "stopped"], []], "a skeleton starts nothing");
  const f = authority(t), files = () => fs.readdirSync(f.root, { recursive: true }).sort();
  const before = [fs.readFileSync(f.record), files()];
  f.launch(String.raw`
def use(c, made, console):
    # The right code: a wrong one would be a mismatch.
    assert console.reshape() == UNAVAILABLE and waiting(made["updates"]) == b""
    assert console.miss() == UNAVAILABLE and console.call("state")["admissions"] == "live"
    found = made["retire"](10)  # The reply is the same as after a failed write, so an operator decides.
    assert (found["settled"], found["code"]) == (False, "history-unsettled"), found
assert launch(use, cleanup="unproven") == "opened"
result = None`);
  assert.deepEqual([fs.readFileSync(f.record), files()], before, "and it changed nothing");
});

test("retirement proves the final binding once, without a signal, also after the console is gone", t => {
  authority(t).launch(String.raw`
def use(c, made, console):
    found = made["retire"](10)
    assert found == {"schema": "strict-launcher-authority-retirement/v1", "settled": True, "binding": D["binding"], "code": None}, found
    assert made["process"].returncode == 0 and waiting(made["updates"]) == b""
    found["binding"].clear()
    assert made["retire"](0)["binding"] == D["binding"], "the first answer is kept"
assert launch(use) == "opened"
def console_gone(c, made, console):
    assert console.miss()["kind"] == "mismatch"
    console.socket.close()
    assert made["process"].wait(5) == 0, "it ends without its console"
    assert made["retire"](10)["binding"] == D["binding"]
assert launch(console_gone) == "opened"
result = None`);
  authority(t).launch(String.raw`
def link_gone(c, made, console):
    made["retire"].__self__.link.close()
    assert made["process"].wait(5) == 1, "it ends, though it can't say how"
    assert made["retire"](10)["code"] == "link-failed"
assert launch(link_gone, cleanup="unproven") == "opened"
result = None`);
});

test("retirement settles nothing it can't prove, and never stops the process itself", t => {
  const cases = {
    "exit-failed": ["", `made["process"].kill()`],
    "late": ["", `made["process"].send_signal(signal.SIGSTOP)`],
    // The launcher hears of this even with no listener left.
    "updates-close-failed": [`const close = fs.closeSync;
mock.method(fs, "closeSync", fd => { if (fd > 2 && fd < 100000 && fs.fstatSync(fd).isFIFO()) throw Error("close failed"); close(fd); });`, `made["updates"].close()`],
  };
  // In these the history is live at the known binding, and a later command succeeds.
  const renameFails = id => `const rename = fs.renameSync; let failed = false;
mock.method(fs, "renameSync", (from, to) => {
  if (!failed && String(fs.readFileSync(from)).includes('"requestId":"${id}"')) { failed = true; throw Error("rename failed"); }
  rename(from, to);
});`;
  // The new record is in place, but the commit reports failure.
  const syncFails = `const rename = fs.renameSync, sync = fs.fsyncSync; let renamed = false;
mock.method(fs, "renameSync", (...args) => { rename(...args); renamed = true; });
mock.method(fs, "fsyncSync", fd => { if (renamed) { renamed = false; throw Error("sync failed"); } sync(fd); });`;
  const live = `
    assert console.call("state")["admissions"] == "live"`;
  const uncertain = [
    [syncFails, `assert console.miss() == UNAVAILABLE${live}`],
    [renameFails("miss"), `assert console.miss() == UNAVAILABLE${live}`],
    [renameFails("end"), `assert console.call("endSession", requestId="end") == UNAVAILABLE${live}`],
    [renameFails("end"), `made["updates"].close()
    assert console.miss()["kind"] == "mismatch"  # The lost listener makes the worker close its end now.
    assert console.call("endSession", requestId="end") == UNAVAILABLE${live}`],
  ].map(example => ["history-unsettled", example]);
  // The report of that failed close fails too, once, with the link otherwise usable.
  const closeFails = cases["updates-close-failed"];
  const reportFails = [closeFails[0] + `
const write = fs.writeSync; let failed = false;
mock.method(fs, "writeSync", (fd, data, ...rest) => {
  if (!failed && fd === 0 && String(data).includes("close-failed")) { failed = true; throw Error("report failed"); }
  return write(fd, data, ...rest);
});`, `${closeFails[1]}
    assert console.miss()["kind"] == "mismatch"  # The lost listener makes the worker close its end now.
    assert console.call("state")["admissions"] == "live"`];
  for (const [code, [fault, act]] of [...Object.entries(cases), ...uncertain, ["exit-failed", reportFails]]) authority(t, fault).launch(String.raw`
def use(c, made, console):
    ${act}
    found = made["retire"](1 if "${code}" == "late" else 10)
    assert (found["settled"], found["binding"], found["code"]) == (False, None, "${code}"), found
    assert (made["process"].poll() is None) is ("${code}" == "late"), "retire never signals"
    if "${code}" == "late":
        made["process"].send_signal(signal.SIGCONT)
        made["process"].wait(5)
        assert made["retire"](10)["code"] == "late", "the first answer is final"
assert launch(use, cleanup="unproven") == "opened"
result = None`);
  // A deadline in the middle of it leaves no proof, though the worker then settles.
  authority(t).launch(String.raw`
def use(c, made, console):
    class Deadline(BaseException):
        pass
    def cut(*_, **__):
        raise Deadline
    owner = made["retire"].__self__
    owner._read = cut
    try:
        made["retire"](10)
    except Deadline:
        del owner._read
    assert made["process"].wait(10) == 0 and made["retire"](10)["code"] == "late"
assert launch(use, cleanup="unproven") == "opened"
result = None`);
  // A second request, or bytes after the first one, ends the process.
  authority(t).launch(String.raw`
def use(c, made, console):
    made["retire"].__self__.link.sendall(b"{}\n")
    assert made["process"].wait(5) == 1 and made["retire"](10)["code"] == "exit-failed"
assert launch(use, cleanup="unproven") == "opened"
result = None`);
});

test("once input was open, a refusal keeps the files but none of the authority's descriptors", t => {
  // launch() compares the descriptors: the updates, the worker's link and the stage.
  assert.deepEqual(authority(t).launch("result = launch(exposed=True)"), ["readiness", "store-outcome-unknown", "retained"]);
});

test("teardown lets a commit in progress finish, and calls it unproven if it had to kill", t => {
  const slow = ms => `const sync = fs.fsyncSync; let busy = false;
mock.method(fs, "fsyncSync", fd => { sync(fd); if (!busy) return; busy = false; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); });
const rename = fs.renameSync; mock.method(fs, "renameSync", (...args) => { busy = true; rename(...args); });`;
  const run = (f, cleanup) => f.launch(`
def use(c, made, console):
    console.sequence = 1
    body = json.dumps({"version": 1, "sequence": 1, "operation": "verifyAndCommit", "args": {"action": "reshape", "code": "00000000", "requestId": "miss"}}, separators=(",", ":")).encode()
    console.socket.sendall(struct.pack(">I", len(body)) + body)
    until = time.monotonic() + 5
    while not os.path.lexists(D["lock"]):
        assert time.monotonic() < until
assert launch(use, cleanup="${cleanup}") == "opened"
with open(${JSON.stringify(f.record)}) as file:
    result = [json.load(file)["current"]["roundMismatchCount"], os.path.lexists(D["lock"])]`);
  const finishes = authority(t, slow(500));
  assert.deepEqual(run(finishes, "stopped"), [1, false]);
  const stuck = authority(t, slow(5000));
  assert.deepEqual(run(stuck, "unproven"), [1, true], "the lock stays for the operator");
});

test("every refusal leaves no process, and the same launch without its cause opens", t => {
  const f = authority(t), { project } = f.places;
  const node = path.join(project, "node");
  const common = String.raw`
def answers(check):
    return launch(between=lambda c: c.published("history").update(holdsLease=check))
def raises():
    raise OSError("private")
good = dict(D["node"])
def publishes(phase, key, **changes):
    def between(c):
        c.published(phase)[key] = {**c.published(phase)[key], **changes}
    return launch(between=between)
`;
  const refused = (code, cleanup = "stopped") => ["authority", code, cleanup];
  const unknown = refused("store-outcome-unknown", "unproven");
  const invalid = refused("evidence-invalid"), unsettled = refused("store-outcome-unknown", "retained");
  // Each Python process has one minute for all its launches. Check recovery
  // after each group so unrelated slow refusals don't share the same budget.
  assert.deepEqual(f.launch(common + String.raw`
result = {
    "no lease check": answers(None),
    "none of these": launch(),
}`), { "no lease check": invalid, "none of these": "opened" });
  assert.deepEqual(f.launch(common + String.raw`
found = {
    "another answer": answers(lambda: False),
    "a truthy answer": answers(lambda: 1),
    "a failed check": answers(raises),
    "another node file": publishes("preflight", "node", sha256="0" * 64),
}
__import__("shutil").copy(good["path"], ${JSON.stringify(node)})
found["node from the workspace"] = publishes("preflight", "node", path=${JSON.stringify(node)})
os.unlink(${JSON.stringify(node)})
D["node"] = good
found["none of these"] = launch()
result = found`), { "another answer": unsettled, "a truthy answer": unsettled, "a failed check": unsettled,
    "another node file": invalid, "node from the workspace": invalid, "none of these": "opened" });
  assert.deepEqual(f.launch(common + String.raw`
found = {}
found["another selection"] = publishes("history", "selection", revision=2)
found["another instance"] = publishes("history", "selection", authorityInstanceId="0" * 64)
result = [found, launch()]`), [{ "another selection": unknown, "another instance": unknown }, "opened"]);
  assert.deepEqual(f.launch(common + String.raw`
found = {}
found["a lock left since history"] = launch(between=lambda c: os.mkdir(D["lock"], 0o700))
assert os.path.isdir(D["lock"])
os.rmdir(D["lock"])
Worker = a["_Worker"]
real = Worker.open
Worker.open = lambda self, request, seconds: real(self, {**request, "op": "other"}, seconds)
found["another operation"] = launch()
Worker.open = real
result = [found, launch()]`), [{ "a lock left since history": unknown, "another operation": unknown }, "opened"]);
  const reply = binding => `fs.writeSync(0, ${JSON.stringify(JSON.stringify({ binding }) + "\n")}); await new Promise(() => setInterval(() => {}, 1000));`;
  for (const [name, fault, seconds] of [["exits", "process.exit(0);"], ["never answers", "await new Promise(() => setInterval(() => {}, 1000));", 2],
    ["another answer", reply({})], ["another state", reply({ ...f.extra.binding, revision: 2 })]]) {
    f.worker(fault);
    assert.deepEqual(f.launch(`result = launch(seconds=${seconds ?? 15})`), unknown, name);
  }
});

test("the lease is checked before the authority starts, and any doubt keeps it open", t => {
  const f = authority(t), good = fs.readFileSync(f.helper, "utf8");
  // Only the check hangs. So if a doubt were forgotten, the close would succeed and show.
  f.shim(`if (step === "check") { setInterval(() => {}, 1000); await new Promise(() => {}); }`);
  const hangs = fs.readFileSync(f.helper, "utf8");
  f.shim();
  const found = f.launch(String.raw`
started = []
spawn = a["_EXEC"]["spawn_pinned_executable"]
a["_EXEC"]["spawn_pinned_executable"] = lambda *args, **options: (started.append(1), spawn(*args, **options))[1]
h["make_history"].__globals__["_CHECK_SECONDS"] = 2
def write(name, text):
    with open(name, "w") as file:
        file.write(text)
def after(change, seconds=15):
    """The answer, whether an authority started, and whether the record was left as it was changed."""
    started.clear()
    left = []
    def between(c):
        change()
        with open(D["record"]) as file:
            left.append(file.read())
    answer = launch(between=between, seconds=seconds)  # It also finds any helper left running.
    with open(D["record"]) as file:
        same = file.read() == left[0]
    write(D["helper"], ${JSON.stringify(good)})
    return [answer, len(started), same]
def taken_over():
    write(D["record"], open(D["record"]).read().replace(record()["launchId"], "0" * 64))
module = h["make_history"].__globals__["_run_pinned_helper"].__globals__
spawn_helper = module["spawn_open_pinned"]
def signalled():
    write(D["helper"], ${JSON.stringify(hangs)})
    def once(*args, **options):
        module["spawn_open_pinned"] = spawn_helper
        child = spawn_helper(*args, **options)
        os.kill(os.getpid(), signal.SIGTERM)
        time.sleep(0)  # Without the mask, it would arrive before anyone has the child.
        return child
    module["spawn_open_pinned"] = once
result = {
    "another launch holds it": after(taken_over),
    "the record was closed": after(settle),
    "unreadable": after(lambda: write(D["record"], "{}")),
    "the check fails": after(lambda: write(D["helper"], "process.exit(1);")),
    "another word": after(lambda: write(D["helper"], ${JSON.stringify(`process.stdout.write('"history-checked"');`)})),
    "no answer": after(lambda: write(D["helper"], ${JSON.stringify(hangs)})),
    "a signal right after the spawn": after(signalled),
    "the phase ends first": after(lambda: write(D["helper"], ${JSON.stringify(hangs)}), seconds=1),
    "none of these": after(lambda: None),
}`);
  const doubted = [["authority", "store-outcome-unknown", "retained"], 0, true];
  assert.deepEqual(found, { "another launch holds it": doubted, "the record was closed": doubted, unreadable: doubted,
    "the check fails": doubted, "another word": doubted, "no answer": doubted,
    "a signal right after the spawn": [["authority", "step-failed", "retained"], 0, true],
    "the phase ends first": [["authority", "deadline-exceeded", "retained"], 0, true], "none of these": ["opened", 1, false] });
});

test("admission checks the lease again, and after one doubt it is never asked again or closed", t => {
  assert.deepEqual(authority(t).launch(String.raw`
seen = []
def use(c, made, console):
    ask, enrollment = made["stage"].reconcile_history, c.published("history")["enrollment"]
    seen.extend([ask(enrollment), ask(enrollment), ask(dict(enrollment))])
    with open(D["record"]) as file:
        held = file.read()
    seen.append(record()["status"])
    if change:
        settle()
        seen.append(ask(enrollment))
        with open(D["record"], "w") as file:
            file.write(held)
        seen.append(ask(enrollment))  # The record is right again, but it wasn't all along.
change = False
result = [launch(use), record()["status"]]
change = True
result += [launch(use, cleanup="retained"), record()["status"], seen]`),
  ["opened", "closed", "opened", "open", [true, true, false, "open", true, true, false, "open", false, false]]);
});

test("the real agent phase starts nothing unless the lease is still held, also after a restart", t => {
  const f = authority(t);
  assert.deepEqual(f.launch(String.raw`
import shutil, types
check = runpy.run_path("test/live/strict-launcher-agent-check.py")
launcher = m["rehearse_launcher"].__globals__
launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
phase.__globals__["_STOP_SECONDS"] = 6
def child(c, args, fds=()):
    return c.own_child(lambda: subprocess.Popen(args, env={}, pass_fds=fds, stdin=subprocess.DEVNULL), subprocess.Popen.kill, lambda p: p.poll() is not None)
def attempt(restarts=0, change_in=None):
    """What the launcher reports, how many agents started, the record's status, and if it was left as changed."""
    settle()
    launches, started, changed = [], [], []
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
        spawn = lambda fds: child(c, [sys.executable, "-I", "-S", "-c", check["console"], *map(str, fds[1:]), json.dumps(shown), "good"], tuple(fds))
        c.publish(c.own_stream(lambda: stage_console(c.published("authority")["stage"], spawn, refresh=True, launch_check=True), lambda g: g.close_reports() is None))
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
        def materialize(self, c, store, review, capture, path):
            shutil.copytree(D["plan"]["project"], path)
            os.chmod(path, 0o700)
            return (("plan.js", "fenced"),)
        def current(self, c, generation):
            return True
        def start(self, generation, workspace):
            started.append(1)
            return types.SimpleNamespace(wrapper=subprocess.Popen(["/bin/true"], env={}))
        def terminate(self, namespace):
            namespace.wrapper.kill()
        def exited(self, namespace):
            return namespace.wrapper.poll() is not None
        def request_stop(self, namespace, begun, deadline):
            return "graceful"
        def prove(self, namespace, deadline):
            return True
        def retire(self, c, generation):
            return True
    def select(c):
        history, authority = c.published("history"), c.published("authority")
        return {"selection": history["selection"], "enrollment": history["enrollment"], "authority": authority["process"],
                "state": authority["binding"], "generation": c.published("console")}
    steps = {"preflight": preflight, "directories": directories, "history": adapter, "authority": phase, "console": console,
             "readiness": check["readiness"](select, noninteractive=True), "listener": peer, "browser": peer, **check["make_phases"](Host())}
    result = m["rehearse_launcher"](steps, restarts=restarts)
    assert children() == [], children()
    with open(D["record"]) as file:
        same = file.read() == changed[0] if changed else None
    return [result and [result[name] for name in ("phase", "code", "cleanup")], len(started), record()["status"], same]
result = [attempt(), attempt(restarts=1), attempt(change_in=1), attempt(restarts=1, change_in=2)]`),
  [[null, 1, "closed", null], [null, 2, "closed", null],
    [["agent", "evidence-invalid", "retained"], 0, "open", true], [["agent", "evidence-invalid", "retained"], 1, "open", true]]);
});

test("a deadline stops the phase with everything proven gone, and a dead authority never gets a console", t => {
  const f = authority(t);
  assert.deepEqual(f.launch(String.raw`
real = a["_EXEC"]["spawn_pinned_executable"]
def slow(*args, **options):
    child = real(*args, **options)
    until = time.monotonic() + 1.5
    while time.monotonic() < until:
        time.sleep(0.05)
    return child
def waits():
    time.sleep(5)
def kills(c):
    result = phase(c)
    process = c.published("authority")["process"]
    process.kill()
    # Not wait(): the launcher has to find the exit itself.
    os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT)
    return result
found = [launch(between=lambda c: c.published("history").update(holdsLease=waits), seconds=1)]
a["_EXEC"]["spawn_pinned_executable"] = slow
found.append(launch(seconds=1))
a["_EXEC"]["spawn_pinned_executable"] = real
consoles = []
found.append(launch(lambda *_: consoles.append(1), phase=kills, died=True))
assert consoles == []
result = [*found, launch(lambda *_: consoles.append(1)), consoles]`),
  [["authority", "deadline-exceeded", "stopped"], ["authority", "deadline-exceeded", "stopped"],
    ["console", "step-failed", "unproven"], "opened", [1]]);
});

test("the authority dies with the launcher while the console lives on, and takes no further command", t => {
  for (const stopped of [false, true]) {
    const f = authority(t), report = path.join(temporary(t, "report"), "report.json");
    // The launcher is killed in its console phase. A forked console keeps its end open.
    const launcher = `${PRELUDE}
def use(c, made, console):
    assert console.call("state")["admissions"] == "live"
    pid, launcher = made["process"].pid, os.getpid()
    if os.fork():
        ${stopped ? "os.kill(pid, signal.SIGSTOP)" : "pass"}
        os.kill(launcher, signal.SIGKILL)
    os.setsid()
    signal.setitimer(signal.ITIMER_REAL, 0)
    until = time.monotonic() + 10
    def gone():
        try:
            with open("/proc/%d/stat" % pid) as file:
                return file.read().rpartition(")")[2].split()[0] == "Z"
        except (FileNotFoundError, ProcessLookupError):  # Reaped, the second during the read.
            return True
    while (os.getppid() == launcher or not gone()) and time.monotonic() < until:
        time.sleep(0.01)
    try:
        reply = console.miss()
    except (EOFError, OSError):
        reply = "closed"
    with open(${JSON.stringify(report + ".new")}, "w") as file:
        json.dump({"gone": gone(), "reply": reply}, file)
    os.rename(${JSON.stringify(report + ".new")}, ${JSON.stringify(report)})
    os._exit(0)
launch(use)
result = None`;
    const before = fs.readFileSync(f.record);
    const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${f.prelude}\n${launcher}`],
      { cwd: ROOT, input: JSON.stringify({ ...f.data, ...f.extra }), encoding: "utf8", env: {}, timeout: 30_000, killSignal: "SIGKILL" });
    assert.equal(result.signal, "SIGKILL", result.stderr);
    for (let i = 0; i < 600 && !fs.existsSync(report); i++) spawnSync("/bin/sleep", ["0.02"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(report)), { gone: true, reply: "closed" });
    assert.deepEqual(fs.readFileSync(f.record), before);
    assert.equal(f.launch("result = launch()"), "opened", "killed between commands, it leaves no lock");
  }
});

// The approval command's own phases, with the real history, authority and stop. The commands
// are sent from the browser phase, once the launcher has opened input.
const APPROVAL = String.raw`
import contextlib, io
command = runpy.run_path("lib/strict-launcher-approve.py")
PHASES = command["PHASES"]
make_directories = runpy.run_path("lib/strict-launcher-directories.py")["make_directories"]
stop = runpy.run_path("lib/strict-launcher-approval-stop.py")["stop"]
approving = a["make_authority"]("skeleton", worker=D["worker"])
FIRST = D["pins"]["selection"]
def approval(use=None, between=None, phase=approving, stop=stop, whole=False, directories=directories, fails=None, listener=None):
    """The refusal, the state that stop published, the record's status, and how the authority
    ended by itself. With whole, the command's exit code and line instead of the refusal.
    The phase that fails names does its work first, and then refuses."""
    if not D.get("fresh"):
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
        c.own_stream(lambda: stage_console(c.published("authority")["stage"], lambda fds: consoles.append(Console(fds[0])),
                                           refresh=True, launch_check=True), lambda g: g.close_reports() is None)
        if listener is not None:
            c.publish(consoles[0])
        return ok(c)
    def readiness(c):
        if listener is not None:
            report = runpy.run_path("lib/strict-protected-generation.py")["Report"]
            requested = time.monotonic_ns()
            c.publish(report(consoles[0], consoles[0].call("state"), sequence=-1, requested_at=requested))
        c.accept_input(lambda: True)
        return ok(c)
    def browser(c):
        process = c.published("authority")["process"]
        try:
            if use:
                use(c, c.published("authority"), consoles[0])
            until = time.monotonic() + 1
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
    if listener is not None:
        table["listener"] = listener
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
const approval = (t, python, fault, firstEnrollment) => {
  const f = authority(t, fault, false, firstEnrollment);
  f.source = path.join(f.places.project, "plan.js");
  f.approval = code => f.launch(`${APPROVAL}\n${code}`);
  if (python) f.approval(`${python}\nresult = None`);
  return f;
};

// No test key, direct approval read, record rewrite or pre-issued code.
function initialSkeleton(plan, enrollmentIndex) {
  fs.writeFileSync(path.join(plan.project, "plan.js"), "// SKEL[1] step\nreturn 1;\n// /SKEL[1]\n");
  const projectFd = fs.openSync(plan.project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const input = { plan, projectFd, enrollmentIndex, projectId: "project", sessionId: "session", reviewRoundId: "round",
      policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } };
    assert.equal(enrollFirstSkeleton(input, text => /Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1]), "enrolled");
    const index = openLauncherEnrollment(enrollmentIndex, input.projectId);
    const saved = index.read();
    assert.equal(saved.status, "closed");
    return { index, pin: saved.record.selection };
  } finally { fs.closeSync(projectFd); }
}

const opening = String.raw`
${tabHelpers}
module = runpy.run_path("lib/strict-launcher-listener.py")
pending_notes = False
def select_listener(c):
    made = c.published("authority")
    return {"node": D["node"], "captures": c.published("directories")["history"]["captures"],
            "state": made["binding"], "updates": made["updates"], "generation": c.published("console"),
            "approval": {"pipe": made["approvalPipe"], "state": made["binding"],
                         "pendingNotes": pending_notes, "uncertain": False}}
phase = a["make_authority"]("skeleton", worker=D["worker"], known_outcome=lambda selected: selected == FIRST)
listener = module["make_adapter"](select_listener)
def open_tab(current):
    status, bound = bind(current.mint(5))
    assert status == 200
    status, shown = view(current.port, bound["tab"])
    assert status == 200
    if pending_notes:
        assert shown["codes"] == {} and shown["view"]["binding"]["pendingNotes"] is True
        return bound, None
    assert set(shown["codes"]) == {"approve"}
    entry = shown["codes"]["approve"]
    assert all(entry[k] == FIRST[k] for k in ("revision", "reviewVersion", "captureVersion"))
    return bound, entry
`;

test("a fresh skeleton survives terminal close and reopens for approval through the live console gate", t => {
  const f = approval(t, undefined, undefined, initialSkeleton);
  f.approval(String.raw`
${opening}
console = runpy.run_path("lib/strict-launcher-console.py")
readiness = runpy.run_path("lib/strict-launcher-readiness.py")
def select_ready(c):
    history, made = c.published("history"), c.published("authority")
    return {"selection": history["selection"], "enrollment": history["enrollment"],
            "authority": made["process"], "state": made["binding"], "generation": c.published("console")}
def read_until(master, marker):
    data = b""
    until = time.monotonic() + 5
    while marker not in data:
        left = until - time.monotonic()
        assert left > 0 and len(data) < 16384 and select.select([master], [], [], left)[0]
        part = master.read(4096)
        assert part
        data += part
    return data
def attempt(commit):
    before, terminals, visited = held(), [], []
    def acquire():
        terminal = console["PrivateTerminal"].open()
        terminals.append(terminal)
        return terminal
    def select_console(c):
        return {"stage": c.published("authority")["stage"], "terminal": acquire}
    def browser(c):
        terminal, generation = terminals[0], c.published("console")
        assert terminal.owns_foreground(generation.console)
        assert c.published("readiness").origin is generation
        master = terminal.master
        read_until(master, b"SKELETON STRICT CONTROL\r\n")
        assert master.write(b"help\r") == 5
        help_text = read_until(master, b"without approving.")
        assert b"reshape" not in help_text and b" end" not in help_text
        _, entry = open_tab(c.published("listener"))
        if commit:
            # Use only the fresh tab's offer. The final stop proof, not console
            # output, determines whether this command actually committed.
            data = b"approve " + entry["code"].encode("ascii") + b"\r"
            assert master.write(data) == len(data)
        else:
            master.close()
        visited.append(True)
        return ok(c)
    steps = {"preflight": preflight, "directories": directories, "history": adapter, "authority": phase,
             "console": console["make_console"](select_console), "readiness": readiness["make_adapter"](select_ready),
             "listener": listener, "browser": browser, "stop": stop}
    with contextlib.redirect_stdout(io.StringIO()) as said:
        code = m["launch"]([], "usage", steps, PHASES, command["report"])
    expected = APPROVED if commit else FIRST
    assert code == (0 if commit else 3), (code, len(visited))
    assert said.getvalue().strip() == command["report"]({"selection": expected})[1]
    assert visited == [True] and terminals[0].master.closed and terminals[0].slave.closed
    assert held().items() <= before.items() and children() == []
    assert record()["status"] == "closed" and record()["selection"] == expected
attempt(False)
attempt(True)
assert ordinary(APPROVED) == "opened" and record()["selection"] == APPROVED
result = None`);
});

for (const [mode, name] of [
  ["commit", "the launcher delivers approval from the authority worker to the bound tab and reopens the fill"],
  ["miss", "the launcher retires the displayed offer on a same-revision miss"],
  ["pending", "the launcher withholds the authority offer while notes are pending"],
]) test(name, t => {
  const f = approval(t, undefined, undefined, initialSkeleton);
  f.approval(String.raw`
${opening}
mode = "${mode}"
pending_notes = mode == "pending"
def use(c, made, console):
    current = c.published("listener")
    bound, entry = open_tab(current)
    if mode == "pending":
        return
    if mode == "miss":
        assert approve(console, "00000000" if entry["code"] != "0000-0000" else "11111111")["kind"] == "mismatch"
        until = time.monotonic() + 4
        while view(current.port, bound["tab"])[0] != 403:
            assert time.monotonic() < until
            time.sleep(0.01)
        status, fresh = bind(current.mint(5))
        assert status == 200
        status, reopened = view(current.port, fresh["tab"])
        assert status == 200 and reopened["codes"] == {} and console.call("state")["revision"] == FIRST["revision"]
    else:
        assert approve(console, entry["code"])["kind"] == "committed"
found = approval(use, phase=phase, listener=listener)
if mode != "commit":
    assert found == [None, FIRST, "closed", None], found
else:
    assert found == COMMITTED, found
    assert ordinary(APPROVED) == "opened" and record()["selection"] == APPROVED
result = None`);
});

test("a failed opening write or writer close stops startup before a listener can inherit the offer", t => {
  for (const operation of ["write", "close"]) {
    const f = approval(t, undefined, `
let opening;
const write = fs.writeSync, close = fs.closeSync;
mock.method(fs, "writeSync", (fd, data, ...args) => {
  if (Buffer.isBuffer(data) && data.includes("strict-approval-offer/v1")) {
    opening = fd;
    if ("${operation}" === "write") throw Error("opening write");
  }
  return write(fd, data, ...args);
});
mock.method(fs, "closeSync", fd => {
  close(fd);
  if (fd === opening) throw Error("opening close");
});`, initialSkeleton);
    f.approval(String.raw`
phase = a["make_authority"]("skeleton", worker=D["worker"], known_outcome=lambda selected: selected == FIRST)
started = []
found = approval(phase=phase, listener=lambda c: started.append(True))
assert not started and found == [["authority", "store-outcome-unknown", "unproven"], None, "open", None], found
assert record()["selection"] == FIRST
result = None`);
  }
});

test("the launcher refuses opening approval without an affirmative outcome check", t => {
  approval(t, String.raw`
for answer in (False, None, 1):
    phase = a["make_authority"]("skeleton", worker=D["worker"], known_outcome=lambda selected: answer)
    found = approval(phase=phase)
    assert found == [["authority", "evidence-invalid", "stopped"], None, "closed", None], found
    assert record()["selection"] == FIRST`);
});

test("an approval ends the run by itself, and the stop phase proves the fill", t => {
  approval(t, String.raw`
def use(c, made, console):
    assert made["binding"] == D["binding"], made["binding"]
    files = [link for link in inside(made["process"].pid).values() if link.startswith("/") and link != "/dev/null"]
    assert files == [D["plan"]["project"]], files
    assert D["plan"]["project"] not in held().values(), "the launcher keeps no copy"
    assert approve(console)["kind"] == "committed"
    assert json.loads(made["updates"].read(65536)) == D["approved"] and made["updates"].read(1) == b""
found = approval(use)
assert found == COMMITTED, found`);
});

test("an approval stands when its reply or update is lost, and no command can follow it", t => {
  approval(t, String.raw`
def use(c, made, console):
    made["updates"].close()
    assert approve(console)["kind"] == "committed"
found = approval(use)
assert found == COMMITTED, found`);
  approval(t, String.raw`
def use(c, made, console):
    send(console, "verifyAndCommit", action="approve", requestId="approve", code=D["code"])
    console.socket.close()
found = approval(use)
assert found == COMMITTED, found`);
  // The second command arrives while the approval is being written.
  approval(t, String.raw`
def use(c, made, console):
    send(console, "verifyAndCommit", action="approve", requestId="approve", code=D["code"])
    until = time.monotonic() + 5
    while not os.path.lexists(D["lock"]):
        assert time.monotonic() < until
    time.sleep(0.1)
    send(console, "endSession", requestId="end")
found = approval(use)
assert found == COMMITTED, found`, `const rename = fs.renameSync;
mock.method(fs, "renameSync", (...args) => { const until = Date.now() + 500; while (Date.now() < until); rename(...args); });`);
});

test("a wrong or stale code, or a recapture, doesn't end the run or approve anything", t => {
  const f = approval(t);
  const source = JSON.stringify(f.source);
  f.approval(String.raw`
def alive(made, console):
    assert console.call("state")["phase"] == "skeleton"
def wrong(c, made, console):
    assert approve(console, "00000000")["kind"] == "mismatch"
    alive(made, console)
found = approval(wrong)
assert found == [None, FIRST, "closed", None], found
def nothing(c, made, console):
    alive(made, console)
found = approval(nothing)
assert found == [None, FIRST, "closed", None], found
def stale(c, made, console):
    with open(${source}, "a") as file:
        file.write("// changed\n")
    answer = approve(console)
    assert answer["kind"] == "rejected" and answer["code"] != "unavailable", answer
    alive(made, console)
    answer = console.call("recapture", requestId="again")
    assert answer["kind"] == "recaptured" and answer["changed"] is True, answer
    alive(made, console)
found = approval(stale)
final = found[1]
assert final["phase"] == "skeleton" and final["revision"] == 1 and final["captureVersion"] != FIRST["captureVersion"], found
assert [found[0], found[2], found[3]] == [None, "closed", None], found
assert record()["selection"] == final, record()
result = None`);
});

test("it captures the enrolled directory itself, whatever its path names later", t => {
  const f = approval(t), { project } = f.places, aside = `${project}-aside`;
  t.after(() => fs.rmSync(aside, { recursive: true, force: true }));
  const swap = String.raw`
def swap():
    os.rename(${JSON.stringify(project)}, ${JSON.stringify(aside)})
    os.mkdir(${JSON.stringify(project)})
    with open(${JSON.stringify(f.source)}, "w") as file:
        file.write("// SKEL[1] other\nanother project\n// /SKEL[1]\n")
def back():
    os.unlink(${JSON.stringify(f.source)})
    os.rmdir(${JSON.stringify(project)})
    os.rename(${JSON.stringify(aside)}, ${JSON.stringify(project)})
started = []
spawn = a["_EXEC"]["spawn_pinned_executable"]
a["_EXEC"]["spawn_pinned_executable"] = lambda *args, **options: (started.append(1), spawn(*args, **options))[1]`;
  f.approval(String.raw`${swap}
# Only the code: the record can't always be closed while the path names something else.
refused = ["authority", "evidence-invalid"]
found = approval(between=lambda c: swap())
back()
assert found[0][:2] == refused and not started, ("another directory at its path", found)
def gone(c):
    os.rename(${JSON.stringify(project)}, ${JSON.stringify(aside)})
def link(c):
    gone(c)
    os.symlink(${JSON.stringify(aside)}, ${JSON.stringify(project)})
def device(c):
    c.published("history")["projectIdentity"]["dev"] += 1
found = approval(between=device)
assert found[0][:2] == refused and not started, ("the same inode on another device", found)
for change in (gone, link):
    found = approval(between=change)
    if change is link:
        os.unlink(${JSON.stringify(project)})
    os.rename(${JSON.stringify(aside)}, ${JSON.stringify(project)})
    assert found[0][:2] == refused and not started, (change.__name__, found)
def use(c, made, console):
    swap()
    assert approve(console)["kind"] == "committed"
    back()  # Or the record couldn't be closed.
found = approval(use)
assert found == COMMITTED and started == [1], found
result = None`);
});

test("the approval phase opens skeletons only, and only while the lease is held", t => {
  const started = String.raw`
started = []
a["_EXEC"]["spawn_pinned_executable"] = lambda *_, **__: started.append(1)`;
  const fill = authority(t);
  assert.deepEqual(fill.launch(`${APPROVAL}${started}
result = [approval(), started]`), [[["authority", "evidence-invalid", "stopped"], null, "closed", null], []]);
  assert.deepEqual(approval(t).approval(`${started}
result = [approval(between=lambda c: settle()), started]`), [[["authority", "store-outcome-unknown", "retained"], null, "closed", null], []]);
});

test("the approval command closes the record at what was proven, and the next ordinary launch opens it", t => {
  const f = approval(t), steps = path.join(f.places.tools, "steps");
  f.shim(`fs.appendFileSync(${JSON.stringify(steps)}, step + " ");`);
  const told = f.approval(String.raw`
told, theirs = os.pipe()
kept = os.dup(2)
os.dup2(theirs, 2)
first = ordinary(FIRST)
os.dup2(kept, 2); os.close(theirs)
result = [first, os.read(told, 4096).decode(), record()["status"]]`);
  assert.deepEqual(told, [["history", "prerequisite-unavailable"],
    "This project's skeleton is not approved yet. Approve it with the approval-only command first.\n", "closed"]);
  assert.equal(fs.readFileSync(steps, "utf8"), "inspect ", "refused before it takes the lease");
  f.approval(String.raw`
found = approval(whole=True)
assert found == [[3, "The skeleton is not approved"], FIRST, "closed"] and record()["selection"] == FIRST, found
def use(c, made, console):
    assert approve(console)["kind"] == "committed"
    assert record()["status"] == "open", "nothing closes it while a process may still write"
found = approval(use, whole=True)
assert found == [[0, "The skeleton is approved"], APPROVED, "closed"] and record()["selection"] == APPROVED, found
assert ordinary(FIRST) == ("history", "evidence-invalid"), "the old pins"
assert ordinary(APPROVED) == "opened" and record()["selection"] == APPROVED
result = run(), record()["status"]
assert result == (("history", "prerequisite-unavailable"), "closed"), ("already approved", result)`);
});

test("an approval that isn't proven leaves the record open and exits 1", t => {
  const uncertain = `const rename = fs.renameSync, sync = fs.fsyncSync; let renamed = false;
mock.method(fs, "renameSync", (...args) => { rename(...args); renamed = true; });
mock.method(fs, "fsyncSync", fd => { if (renamed) { renamed = false; throw Error("sync failed"); } sync(fd); });`;
  approval(t, String.raw`
def use(c, made, console):
    assert approve(console) == UNAVAILABLE
found = approval(use, whole=True)
assert found == [[1, ""], None, "open"], found`, uncertain);
  // A stop that gives the release another state than the one in the locked history.
  approval(t, String.raw`
def use(c, made, console):
    assert approve(console)["kind"] == "committed"
def wrong(c):
    assert c.published("authority")["retire"](10)["settled"] is True
    c.published("history")["closeAt"](FIRST)
    return ok(c)
found = approval(use, stop=wrong, whole=True)
assert found == [[1, ""], None, "open"], found`);
});

test("an approval run that fails early closes its record unchanged, and any later failure leaves it open", t => {
  approval(t, String.raw`
def breaks(c):
    raise OSError("private")
found = approval(between=breaks)
assert found == [["authority", "step-failed", "stopped"], None, "closed", None] and record()["selection"] == FIRST, ("before the authority", found)
found = approval(fails="console")
assert found == [["console", "step-failed", "stopped"], None, "closed", None] and record()["selection"] == FIRST, ("no input yet", found)
for late in ("readiness", "browser"):
    found = approval(fails=late)
    assert found[0][:2] == [late, "store-outcome-unknown"] and found[1:3] == [None, "open"], ("input had opened", found)
def stop_fails(c):
    raise OSError("private")
found = approval(stop=stop_fails)
assert found[0][0] == "stop" and found[1:3] == [None, "open"], ("nothing settled", found)
def unproven(c):
    c.own_child(object, lambda _: None, lambda _: None)
    raise OSError("private")
found = approval(between=unproven)
assert found == [["authority", "step-failed", "unproven"], None, "open", None], ("an unproven exit", found)
def use(c, made, console):
    assert approve(console)["kind"] == "committed"
assert approval(use) == COMMITTED, "the control"`);
});

test("a stop that never calls closeAt closes an unapproved record unchanged, and leaves an approved one open", t => {
  approval(t, String.raw`
def silent(c):
    assert c.published("authority")["retire"](10)["settled"] is True
    return ok(c)
found = approval(stop=silent)
assert found == [None, None, "closed", None] and record()["selection"] == FIRST, ("nobody approved", found)
def use(c, made, console):
    assert approve(console)["kind"] == "committed"
found = approval(use, stop=silent)
assert found == [["stop", "store-outcome-unknown", "unproven"], None, "open", 0], ("approved", found)`);
});

test("closeAt refuses an invalid selection and a second call", t => {
  approval(t, String.raw`
refused = []
def stopping(c):
    assert c.published("authority")["retire"](10)["settled"] is True
    for given in ({**APPROVED, "phase": "other"}, None, APPROVED, APPROVED, FIRST):
        try:
            c.published("history")["closeAt"](given)
            refused.append(False)
        except RuntimeError as error:
            refused.append(str(error) == "final selection refused")
    return ok(c)
def use(c, made, console):
    assert approve(console)["kind"] == "committed"
found = approval(use, stop=stopping)
assert refused == [True, True, False, True, True], refused
assert found == [None, None, "closed", 0] and record()["selection"] == APPROVED, found`);
});

test("after a failed close the launch's own folders are gone, but what settles the record is not", t => {
  const f = approval(t), { scratch, index, store } = f.places, home = fs.mkdtempSync("/tmp/ska-"); // A private path can be 50 bytes.
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const all = dir => fs.readdirSync(dir, { recursive: true }).sort(), before = all(store), good = fs.readFileSync(f.helper);
  f.shim(`if (step === "close") process.exit(1);`);
  f.approval(String.raw`
real = make_directories(store_parent=D["plan"]["storeParent"], project=D["plan"]["project"],
                        scratch_parent=${JSON.stringify(scratch)}, private_parent=${JSON.stringify(home)})
def use(c, made, console):
    assert len(os.listdir(${JSON.stringify(scratch)})) == len(os.listdir(${JSON.stringify(home)})) == 1
    assert approve(console)["kind"] == "committed"
found = approval(use, whole=True, directories=real)
assert found == [[1, ""], APPROVED, "open"], found
result = None`);
  assert.deepEqual([all(scratch), all(home)], [[], []]);
  assert.deepEqual(all(store), before, "no lock and no lost file");
  assert.equal(all(index).length, 1);
  // What an operator command will need: who holds the lease, and what the history says now.
  const { status, record } = f.index.read(), state = JSON.parse(fs.readFileSync(f.record)).authority.state;
  assert.equal(status, "open");
  assert.deepEqual(record.selection, f.pin, "the record still names the selection it was opened at");
  const final = Object.fromEntries(Object.keys(f.pin).map(name => [name, state[name] ?? f.pin[name]]));
  assert.deepEqual(final, { ...f.pin, phase: "fill", revision: 1 });
  const { launchId, selection, projectIdentity, storeParent, savedStop } = record;
  assert.equal(f.index.close({ launchId, selection, projectIdentity, storeParent, savedStop }, final), true);
  fs.writeFileSync(f.helper, good);
  f.approval(`assert ordinary(APPROVED) == "opened"\nresult = None`);
});

test("each exported adapter refuses the other command's phase and starts nothing", t => {
  const shipped = String.raw`
started = []
a["_EXEC"]["spawn_pinned_executable"] = lambda *_, **__: started.append(1)
def opens(adapter):
    """What make_history fixed. Without pins from a host, both refuse before they use it."""
    return dict(zip(adapter.__code__.co_freevars, adapter.__closure__))["opens"].cell_contents
assert [opens(h["history"]), opens(h["approval_history"])] == ["fill", "skeleton"]
`;
  const refused = ["authority", "evidence-invalid"];
  assert.deepEqual(authority(t).launch(`${APPROVAL}${shipped}
result = [approval(phase=a["approval_authority"])[0][:2], started]`), [refused, []], "a fill");
  assert.deepEqual(approval(t).approval(`${shipped}
result = [approval(phase=a["authority"])[0][:2], started]`), [refused, []], "a skeleton");
});

test("an unreadable project or refused end leaves a skeleton that can still be approved", t => {
  const f = approval(t);
  f.approval(String.raw`
def unreadable(c, made, console):
    os.symlink("plan.js", ${JSON.stringify(path.join(f.places.project, "link"))})
    with open(${JSON.stringify(f.record)}) as file:
        before = file.read()
    assert approve(console) == {"kind": "refused", "reason": "capture-failed", "requestId": "approve"}
    with open(${JSON.stringify(f.record)}) as file:
        assert file.read() == before
    os.unlink(${JSON.stringify(path.join(f.places.project, "link"))})
found = approval(unreadable)
assert found == [None, FIRST, "closed", None], found
def ends(c, made, console):
    assert console.call("endSession", requestId="end") == {"kind": "rejected", "code": "invalid-transition", "requestId": "end"}
found = approval(ends)
assert found == [None, FIRST, "closed", None], found
def retry(c, made, console):
    unreadable(c, made, console)
    assert approve(console)["kind"] == "committed"
found = approval(retry)
assert found == COMMITTED, found
result = None`);
});
