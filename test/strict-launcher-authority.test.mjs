// #75: the unattached authority phase adapter: what it holds, commits and proves when it
// retires. The harness says what is real here. Strict stays unverified.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { authority } from "./fixtures/strict-launcher-authority.mjs";
import { ROOT, test } from "./fixtures/strict-launcher-history.mjs";

test("the authority slot is empty, and only the unattached approval table names the adapter", () => {
  const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");
  for (const file of ["lib/strict-launcher.py", "lib/strict-launcher-approve.py"]) assert.match(read(file), /"authority": None,/, file);
  const own = ["lib/strict-launcher-authority.py", "lib/strict-launcher-authority-worker.mjs",
    "lib/strict-launcher-approval-table.py"]; // It builds the approval command's table. Nothing calls it.
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      const file = path.relative(ROOT, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/");
      if (!entry.isFile() || own.includes(file)) continue;
      // The selectors read what this phase publishes, so they name its schema, once.
      const source = file === "lib/strict-launcher-selectors.py" ? read(file).replace('"strict-launcher-authority/v1"', "") : read(file);
      assert.doesNotMatch(source, /strict-launcher-authority(?!-retirement\/v1)/, file);
    }
  }
});

test("the phase takes only exactly the state its selection opens, with typed numbers", () => {
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", String.raw`
import json, runpy
opened = runpy.run_path("lib/strict-launcher-authority.py")["_opened"]
pick = {"projectId": "p", "sessionId": "s", "reviewRoundId": "r", "phase": "skeleton", "reviewVersion": "a" * 64,
        "captureVersion": "b" * 64, "revision": 0}
skeleton = {**pick, "protocolVersion": 2, "approvedVersion": None, "approvedCaptureVersion": None}
fill = {**skeleton, "phase": "fill", "approvedVersion": "a" * 64, "approvedCaptureVersion": "b" * 64}
cases = [opened(skeleton, "skeleton", pick), opened(fill, "fill", {**pick, "phase": "fill"}),
         opened({**skeleton, "revision": False}, "skeleton", pick), opened({**skeleton, "protocolVersion": 2.0}, "skeleton", pick),
         opened({**skeleton, "protocolVersion": True}, "skeleton", {**pick, "revision": True}),
         opened({**skeleton, "approvedVersion": "a" * 64}, "skeleton", pick), opened(skeleton, "fill", pick),
         opened({**fill, "approvedCaptureVersion": None}, "fill", {**pick, "phase": "fill"}),
         opened({**skeleton, "extra": 1}, "skeleton", pick), opened({**skeleton, "revision": 1}, "skeleton", pick)]
print(json.dumps(cases))`], { cwd: ROOT, encoding: "utf8", env: {} });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [true, true, false, false, false, false, false, false, false, false]);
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
