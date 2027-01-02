// #75: the authority phase in the approval-only command. The harness says what is real
// here. Strict stays unverified.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { APPROVAL, approval, authority, url } from "./fixtures/strict-launcher-authority.mjs";
import { test } from "./fixtures/strict-launcher-history.mjs";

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

test("once the codes are used up no authority starts, and one that finds them so is still unknown", t => {
  const f = approval(t), steps = path.join(f.places.tools, "steps");
  f.shim(`fs.appendFileSync(${JSON.stringify(steps)}, step + " ");`);
  f.approval(String.raw`
def wrong(c, made, console):
    for left in (1, 0):
        answer = console.call("verifyAndCommit", action="approve", requestId="miss-%d" % left, code="00000000")
        assert (answer["kind"], answer["attemptsLeft"]) == ("mismatch", left), answer
    answer = approve(console)
    assert (answer["kind"], answer["unlock"]) == ("locked", "new-session"), answer
found = approval(wrong)
assert found == [None, FIRST, "closed", None] and record()["selection"] == FIRST, found
result = None`);
  const before = fs.readFileSync(f.record);
  fs.rmSync(steps);
  const [found, said, started, selection] = f.approval(String.raw`
started = []
a["_EXEC"]["spawn_pinned_executable"] = lambda *_, **__: started.append(1)
def scratch(c):  # Owned here, as the real phase does, so a refusal by history has something to clean up.
    c.own(lambda: "scratch", lambda _: True)
    return directories(c)
told, theirs = os.pipe()
kept = os.dup(2)
os.dup2(theirs, 2)
found = approval(directories=scratch)
os.dup2(kept, 2); os.close(theirs)
result = [found, os.read(told, 4096).decode(), started, record()["selection"]]`);
  assert.deepEqual([found, started, selection], [[["history", "prerequisite-unavailable", "stopped"], null, "closed", null], [], f.pin]);
  assert.equal(said, "The approval codes for this session are used up. Only a new session can be approved.\n");
  assert.equal(fs.readFileSync(steps, "utf8"), "inspect ", "refused before it takes the lease");
  assert.deepEqual(fs.readFileSync(f.record), before);
  // Used up after the check: the authority can't say why it gave no opening, so this stays unknown.
  const late = approval(t);
  late.worker(`const { openHumanAuthorityStore } = await import(${url("lib/strict-human-authority-store.mjs")});
const { openCaptureStore } = await import(${url("lib/strict-capture-store.mjs")});
const used = openHumanAuthorityStore(${JSON.stringify(path.dirname(late.record))}, { projectId: "project", sessionId: "session" },
  { captureStore: openCaptureStore(${JSON.stringify(path.join(late.root, "captures-v1"))}), observeUnderLock() { throw Error("not asked"); } });
for (const requestId of ["one", "two"]) if (used.verifyAndCommit({ action: "approve", requestId, code: "00000000" }).kind !== "mismatch") process.exit(9);`);
  late.approval(String.raw`
found = approval(lambda c, made, console: None)
assert found[0][:2] == ["authority", "store-outcome-unknown"] and found[1:3] == [None, "open"], found
result = None`);
  assert.equal(JSON.parse(fs.readFileSync(late.record)).current.roundMismatchCount, 2, "the cause");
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

test("the approval authority writes one opening for the listener, closes it, and the selectors take it", t => {
  approval(t, String.raw`
import fcntl
selectors = runpy.run_path("lib/strict-launcher-selectors.py")
listener = runpy.run_path("lib/strict-launcher-listener.py")
records = runpy.run_path("test/fixtures/strict-launcher-preflight-record.py")
class View:
    """The real published values. Only preflight's is made here, by the approval command's own
    adapter: this harness's stands in."""
    phase = "listener"
    def __init__(self, c):
        self.c = c
    def published(self, phase):
        if phase != "preflight":
            return self.c.published(phase)
        return records["approval_published"](self.c.published("preflight")["node"])
def use(c, made, console):
    pipe = made["approvalPipe"]
    mine = os.readlink("/proc/self/fd/%d" % pipe.fileno())
    assert mine.startswith("pipe:[") and mine not in inside(made["process"].pid).values(), "the worker closed its end"
    assert mine != os.readlink("/proc/self/fd/%d" % made["updates"].fileno())
    view = View(c)
    assert selectors["_console"]("skeleton")(view)["stage"] is made["stage"]
    ready = selectors["_readiness"]("skeleton")(view)
    assert ready["state"] is made["binding"] and ready["authority"] is made["process"]
    chosen = selectors["_listener"]("skeleton")(view)
    assert chosen["approval"]["pipe"] is pipe and chosen["approval"]["pendingNotes"] is False
    assert listener["_opening"](chosen["approval"], chosen["state"], chosen["updates"]), "the listener would take it"
    frame = pipe.read(65536)
    assert pipe.read(1) == b"" and frame.endswith(b"\n") and frame.count(b"\n") == 1, frame
    sent = json.loads(frame)
    assert set(sent) == {"schema", "binding", "code"} and sent["binding"] == D["binding"] and sent["code"] == D["code"], (sent, D["code"])
    assert D["code"] not in json.dumps(made["binding"]) and D["code"] not in json.dumps(made["retire"].__self__.__dict__, default=str)
    assert console.call("state")["phase"] == "skeleton"
found = approval(use)
assert found == [None, FIRST, "closed", None], found
fill = a["make_authority"](worker=D["worker"])
assert fill.__code__ is approving.__code__, "one adapter for both commands"`);
  // A withheld opening ends the worker before any command, and nothing is published.
  // Only the opening's write comes up short, as a full or broken pipe would.
  const f = approval(t, null, `const write = fs.writeSync;
mock.method(fs, "writeSync", (fd, data, ...args) => String(data).includes("strict-approval-offer") ? 0 : write(fd, data, ...args));`);
  const before = fs.readFileSync(f.record);
  f.approval(String.raw`
found = approval(lambda c, made, console: None)
assert found[0][:2] == ["authority", "store-outcome-unknown"] and found[1] is None, found
result = None`);
  assert.deepEqual(fs.readFileSync(f.record), before);
});

test("the approval authority needs both the opening and the project, or neither", t => {
  const f = approval(t), before = fs.readFileSync(f.record);
  for (const missing of ["opening", "project"]) {
    f.approval(String.raw`
Worker = a["_Worker"]
real = Worker.open
Worker.open = lambda self, request, seconds: real(self, {name: request[name] for name in request if name != "${missing}"}, seconds)
found = approval(lambda c, made, console: None)
assert found[0][:2] == ["authority", "store-outcome-unknown"] and found[1] is None, found
result = None`);
    assert.deepEqual(fs.readFileSync(f.record), before, missing);
  }
});

test("the approval authority opens nothing if its two looks at the history differ", t => {
  // -0 is another value to the worker's own comparison, but the same JSON, so nothing else refuses it.
  approval(t, String.raw`
found = approval(lambda c, made, console: None)
assert found[0][:2] == ["authority", "store-outcome-unknown"] and found[1] is None, found`, `const freeze = Object.freeze;
Object.freeze = value => freeze(value?.uncertain && value.binding ? { ...value, binding: { ...value.binding, revision: -0 } } : value);`);
});

test("an opened skeleton must say revision 0, not false", t => {
  // Equal in Python, so only the phase's type check can refuse it.
  approval(t, String.raw`
found = approval(lambda c, made, console: None)
assert found[0][:2] == ["authority", "store-outcome-unknown"] and found[1] is None, found`, `const stringify = JSON.stringify;
let first = true;
JSON.stringify = (value, ...args) => {
  const text = stringify(value, ...args);
  if (!first || !value || Object.keys(value).join() !== "binding") return text;
  first = false;
  return text.replace('"revision":0', '"revision":false');
};`);
});

// A failed capture writes nothing and says so, and this command can't end a session.
test("a failed capture and an attempt to end the session both leave the record closed and unchanged", t => {
  const unchanged = `[None, FIRST, "closed", None]`;
  const f = approval(t);
  f.approval(String.raw`
def unreadable(c, made, console):
    os.symlink("plan.js", ${JSON.stringify(path.join(f.places.project, "link"))})
    with open(${JSON.stringify(f.record)}) as file:
        before = file.read()
    assert approve(console) == {"kind": "refused", "reason": "capture-failed", "requestId": "approve"}
    with open(${JSON.stringify(f.record)}) as file:
        assert file.read() == before, "nothing was written"
    os.unlink(${JSON.stringify(path.join(f.places.project, "link"))})  # Repaired, but not retried in this run.
found = approval(unreadable)
assert found == ${unchanged} and record()["selection"] == FIRST, ("left without trying again", found)
def ends(c, made, console):
    assert console.call("endSession", requestId="end") == {"kind": "rejected", "code": "invalid-transition", "requestId": "end"}
found = approval(ends)
assert found == ${unchanged} and record()["selection"] == FIRST, ("end refused", found)
def repaired(c, made, console):
    os.symlink("plan.js", ${JSON.stringify(path.join(f.places.project, "link"))})
    assert approve(console)["kind"] == "refused"
    os.unlink(${JSON.stringify(path.join(f.places.project, "link"))})
    assert approve(console)["kind"] == "committed"
assert approval(repaired) == COMMITTED, "a repaired project can be approved in the same run"  # Last: it moves the record on.
result = None`);
});
