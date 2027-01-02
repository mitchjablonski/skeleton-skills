// #75: the authority phase's refusals, lease checks, deadlines and teardown. The harness
// says what is real here. Strict stays unverified.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PRELUDE, authority } from "./fixtures/strict-launcher-authority.mjs";
import { ROOT, temporary, test } from "./fixtures/strict-launcher-history.mjs";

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

test("only the two known phases make an authority, and a failed look at the project closes it", t => {
  authority(t).launch(String.raw`
for opens in ("publish", "Fill", "", None, True, ["fill"]):
    try:
        a["make_authority"](opens)
        raise AssertionError(opens)
    except ValueError:
        pass
before, look = held(), os.fstat
def fails(fd):
    raise OSError("no look")
for fstat, identity, error in ((fails, {"path": "/", "dev": 0, "ino": 0}, OSError), (look, {"path": "/"}, KeyError)):
    os.fstat = fstat
    try:
        a["_Project"](identity)
        raise AssertionError("made")
    except error:
        pass
    finally:
        os.fstat = look
    assert held() == before, error
result = None`);
});

test("an ordinary authority publishes no opening and holds no pipe for one", t => {
  authority(t).launch(String.raw`
def use(c, made, console):
    assert "approvalPipe" not in made and made["binding"] == D["binding"]
assert launch(use) == "opened"
result = None`);
});
