// #75: the unattached listener phase adapter, run by the launcher's test seam
// with stand-ins for every other phase. Loopback only. Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { pinnedNode } from "./fixtures/pinned-node.mjs";
import { parseDecisionCodes } from "../lib/strict-decision-codes.mjs";
import { openingFrame } from "../lib/strict-approval-offer.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKER = path.join(ROOT, "lib/strict-launcher-listener-worker.mjs");
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };

function selection(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "strict-launcher-listener-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  const captures = path.join(base, "captures"), store = createCaptureStore(captures);
  const [capture, second] = ["step", "another step"].map((title) => {
    fs.writeFileSync(path.join(root, "a.js"), `// SKEL[1] ${title}\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n`);
    const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return store.put(captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }])); } finally { fs.closeSync(fd); }
  });
  return { second: { reviewVersion: second.shapeVersion, captureVersion: second.captureVersion }, node: pinnedNode(), captures, state: { protocolVersion: 2, projectId: "example-project",
    sessionId: "example-session", reviewRoundId: "example-round", phase: "skeleton", reviewVersion: capture.shapeVersion,
    captureVersion: capture.captureVersion, approvedVersion: null, approvedCaptureVersion: null, revision: 0 } };
}

const prelude = (chosen) => String.raw`
import http.client, json, os, runpy, signal, subprocess, sys, threading, time, traceback
m = runpy.run_path("lib/strict-launcher.py")
a = runpy.run_path("lib/strict-launcher-listener.py")
chosen = json.loads(${JSON.stringify(JSON.stringify(chosen))})
second = chosen.pop("second")
def fresh():
    """A new update pipe. The phase closes its read end, so each launch needs one."""
    global commits
    read, commits = os.pipe()
    chosen["updates"] = os.fdopen(read, "rb", buffering=0)
fresh()
def commit(state):
    os.write(commits, json.dumps(state).encode() + b"\n")
generation = chosen["generation"] = object()
Report = runpy.run_path("lib/strict-protected-generation.py")["Report"]
seen = {**{k: chosen["state"][k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live"}
def report(origin=generation, requested_at=1, sequence=-1, **changes):
    return Report(origin, {**seen, **changes}, sequence=sequence, requested_at=requested_at)
page = {**chosen["state"], "phase": "scaffold", "pendingNotes": True}
del page["revision"]
pids, started = [], a["_start"]
def start(*args):
    child = started(*args)
    pids.append(child.pid)
    return child
a["make_adapter"].__globals__["_start"] = start
def ok(c):
    return {"phase": c.phase, "ok": True}
def stop_here(c):
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
def shown(adapter):  # The launcher hides details, and a failing test needs them.
    def call(c):
        try:
            return adapter(c)
        except Exception:
            traceback.print_exc()
            raise
    return call
def launch(browser=ok, listener=None, deadlines=None, published=report(), **changes):
    def readiness(c):
        c.publish(published)
        return ok(c)
    adapter = listener or a["make_adapter"](lambda c: {**chosen, **changes})
    steps = {**{p: ok for p in m["PHASES"]}, "readiness": readiness, "listener": adapter, "browser": shown(browser), "agent": stop_here}
    try:
        return m["rehearse_launcher"](steps, deadlines)
    finally:
        if chosen["updates"].closed:
            os.close(commits)
            fresh()
def check(refusal, phase, code, cleanup="stopped"):
    assert refusal == {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}, refusal
def gone():
    for pid in pids:
        assert not os.path.exists("/proc/%d" % pid), "a listener was left behind"
def ended(process):
    """Wait for its exit without reaping it: only the phase's own check may do that."""
    until = time.monotonic() + 5
    while (info := os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)) is None:
        assert time.monotonic() < until, "still running"
        time.sleep(0.01)
    return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status
def http_call(port, method, path, body=None, **headers):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c.request(method, path, body, {"Sec-Fetch-Site": "same-origin", **{k.replace("_", "-"): v for k, v in headers.items()}})
    r = c.getresponse()
    data = json.loads(r.read())
    c.close()
    return r.status, data
def bind(url):
    origin, nonce = url.split("/#n=")
    port = int(origin.rsplit(":", 1)[1])
    return http_call(port, "POST", "/api/bind", json.dumps({"nonce": nonce}), Origin=origin, Content_Type="application/json")
def view(port, tab):
    return http_call(port, "GET", "/api/view", x_skel_tab=tab, x_skel_req="R" * 43)
`;
const args = (chosen, code) => ["-I", "-S", "-B", "-c", `${prelude(chosen)}\n${code}`];
const python = (chosen, code) => {
  const result = spawnSync("/usr/bin/python3", args(chosen, `${code}\ngone()\nprint("done")`),
    { cwd: ROOT, encoding: "utf8", env: {}, timeout: 60_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "done\n");
};

// Every static import form, from Node's own parser.
function staticImports(source) {
  const code = `const m = new (require("node:vm").SourceTextModule)(require("node:fs").readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(m.moduleRequests?.map((r) => r.specifier) ?? m.dependencySpecifiers));`;
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-vm-modules", "-e", code], { input: source, encoding: "utf8", env: {}, timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return [...new Set(JSON.parse(result.stdout))].sort();
}
// Ways to load code or write output that the parser can't list. process.exit() is the only use of process allowed.
const INDIRECT = /\bimport\s*(?:\(|\.|\/\*)|\bprocess\b(?!\.exit\()|\brequire\b|\beval\b|\bFunction\b|\bglobalThis\b|\bconsole\b/;

// Three older guards exempt the worker by name, so this pins what they relied on.
test("the listener slot is empty and nothing else in the product names the adapter or worker", () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  assert.match(read("lib/strict-launcher.py"), /"listener": None,/);
  const own = ["lib/strict-launcher-listener.py", "lib/strict-launcher-listener-worker.mjs"];
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      const file = path.relative(ROOT, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/");
      if (entry.isFile() && !own.includes(file)) assert.ok(!read(file).includes("strict-launcher-listener"), file);
    }
  }
  const worker = read(own[1]);
  const allowed = ["./strict-approval-offer.mjs", "./strict-capture-store.mjs", "./strict-capture-view-model.mjs", "./strict-decision-listener.mjs", "node:net"];
  assert.deepEqual(staticImports(worker), allowed);
  assert.doesNotMatch(worker.replace(/^\s*\/\/.*$/gm, ""), INDIRECT); // Comments may say "process".
  // The pin itself: each of these would load something without the text check above it noticing.
  for (const line of ['import "./x.mjs";', "import x from './x.mjs';", 'import {\n  x,\n} from "./x.mjs";', 'export * from "./x.mjs";', 'export { x } from "./x.mjs";'])
    assert.deepEqual(staticImports(`${worker}\n${line}\n`), [...allowed, "./x.mjs"].sort(), line);
  for (const line of ['await import("./x.mjs")', "import /* x */ ('./x.mjs')", 'process.getBuiltinModule("fs")', 'process["getBuiltinModule"]("fs")',
    "const { getBuiltinModule } = process;", "globalThis.process", 'require("fs")', 'eval("1")', 'new Function("1")', 'console.error("x")', "import.meta.resolve"]) assert.match(line, INDIRECT, line);
});

test("the phase owns a checked listener with one live tab, and teardown proves its exit", linux, (t) => {
  python(selection(t), String.raw`
seen, minted, mint = [], [], a["Listener"].mint
a["Listener"].mint = lambda *args: minted.append(mint(*args)) or minted[-1]
def browser(c):
    assert len(minted) == 2, "the check's own tab was revoked"
    l = c.published("listener")
    assert l.generation is generation and l.process.pid == pids[0] and l.process.poll() is None
    assert l.viewed(5) is False
    first = l.mint(5)
    second = l.mint(5, "amber river stone")
    assert bind(first) == (403, {"error": "nonce"})
    status, tab = bind(second)
    assert status == 200 and bind(second)[0] == 403
    status, shown = view(l.port, tab["tab"])
    assert status == 200 and shown["view"]["binding"] == page
    assert shown["windowPhrase"] == "amber river stone" and shown["codes"] == {} and "outcome" not in shown
    deadline = time.monotonic() + 5
    while not (viewed := l.viewed(5)) and time.monotonic() < deadline:
        time.sleep(0.01)
    assert viewed and l.viewed(5) is False, "observed once"
    l.mint(5)
    assert view(l.port, tab["tab"]) == (403, {"error": "tab-binding"})
    seen.append(l)
    return ok(c)
check(launch(browser), "agent", "prerequisite-unavailable")
assert len(seen) == 1 and seen[0].process.returncode == -signal.SIGKILL
assert seen[0]._link.parent.fileno() == -1
`);
});

test("a separate approval pipe serves only the matching view until the first commit, even at the same revision", linux, (t) => {
  const chosen = selection(t);
  const frame = openingFrame(chosen.state, "ABCD-1234");
  python(chosen, String.raw`
frame = bytes.fromhex("${frame.toString("hex")}")
def opening(data=frame, **changes):
    read, write = os.pipe()
    with os.fdopen(write, "wb") as writer:
        writer.write(data)
    return {"pipe": os.fdopen(read, "rb", buffering=0), "state": chosen["state"],
            "uncertain": False, "pendingNotes": False, **changes}
def browser(c):
    listener = c.published("listener")
    assert approval["pipe"].closed
    def opened():
        status, bound = bind(listener.mint(5))
        assert status == 200
        tab = bound["tab"]
        status, shown = view(listener.port, tab)
        assert status == 200
        assert http_call(listener.port, "GET", "/api/state", x_skel_tab=tab, x_skel_req="S" * 43) == (
            200, {"binding": shown["view"]["binding"]})
        return tab, shown
    tab, shown = opened()
    assert shown["view"]["binding"] == {**page, "pendingNotes": pending}
    assert shown["codes"] == ({} if pending else {"approve": {
        "code": "ABCD-1234", "revision": 0, "reviewVersion": page["reviewVersion"], "captureVersion": page["captureVersion"]}})
    commit(next_state)
    deadline = time.monotonic() + 5
    while view(listener.port, tab)[0] != 403:
        assert time.monotonic() < deadline
        time.sleep(0.01)
    assert listener.viewed(5) is False
    _, after = opened()
    assert after["codes"] == {} and after["view"]["binding"]["pendingNotes"] is True
    assert after["view"]["binding"]["captureVersion"] == next_state["captureVersion"]
    return ok(c)
for pending, next_state in ((False, chosen["state"]), (True, chosen["state"]),
                            (False, {**chosen["state"], **second, "revision": 1})):
    approval = opening(pendingNotes=pending)
    check(launch(browser, approval=approval), "agent", "prerequisite-unavailable")
    gone()
    pids.clear()
# These refusals happen before acquiring anything in this listener-only
# rehearsal, so the launcher cannot report a proven stop at this phase.
for changes in ({"uncertain": True}, {"uncertain": 0}, {"pendingNotes": 0}, {"extra": False},
                {"state": {**chosen["state"], "revision": 1}}, {"data": b""}):
    approval = opening(**changes)
    with approval["pipe"]:
        check(launch(approval=approval), "listener", "evidence-invalid", "unproven")
    assert pids == []
approval = opening()
with approval["pipe"]:
    commit(chosen["state"])
    check(launch(approval=approval), "listener", "evidence-invalid", "unproven")
    assert pids == []
os.read(chosen["updates"].fileno(), 4096)
for bad in (frame[:-1], frame + frame, frame.replace(b'"revision":0', b'"revision":1'), b'x' * 4097):
    approval = opening(bad)
    check(launch(approval=approval), "listener", "step-failed")
    assert approval["pipe"].closed
    gone()
`);
});

test("the worker gets no terminal, environment, extra descriptor or identifying argument", linux, (t) => {
  python(selection(t), String.raw`
read, write = os.pipe()
os.set_inheritable(write, True)
secret = os.readlink("/proc/self/fd/%d" % write)
def browser(c):
    proc = "/proc/%d/" % pids[0]
    held = []
    for fd in os.listdir(proc + "fd"):
        try:
            held.append(os.readlink(proc + "fd/" + fd))
        except FileNotFoundError:
            pass  # A finished connection just closed. An inherited descriptor would stay.
    assert held and secret not in held
    assert [os.readlink(proc + "fd/%d" % fd) for fd in (1, 2)] == ["/dev/null"] * 2, "no output reaches the launcher's terminal"
    inodes = {name[8:-1] for name in held if name.startswith("socket:[")}
    bound = [row.split()[1] for kind in ("tcp", "tcp6", "udp", "udp6") for row in open("/proc/net/" + kind).readlines()[1:]
             if row.split()[9] in inodes and (kind[0] == "u" or row.split()[3] == "0A")]
    assert bound == ["0100007F:%04X" % c.published("listener").port], "127.0.0.1 and nothing else"
    def holding(where):
        return [fd for fd in os.listdir(where) if os.path.lexists(where + "/" + fd) and os.readlink(where + "/" + fd) == pipe]
    pipe = os.readlink("/proc/self/fd/%d" % commits)
    ours = holding(proc + "fd")
    assert chosen["updates"].closed and holding("/proc/self/fd") == [str(commits)], "the launcher keeps no read end"
    assert held.count(pipe) == len(ours) == 1, "the pipe is held once, for reading"
    assert open(proc + "fdinfo/" + ours[0]).read().split()[3][-1] == "0"
    assert open(proc + "environ", "rb").read() == b""
    argv = open(proc + "cmdline", "rb").read()
    assert argv.count(b"\0") == 2 and b"example-" not in argv and chosen["captures"].encode() not in argv
    fields = open(proc + "stat").read().rpartition(")")[2].split()
    assert int(fields[3]) == pids[0] and fields[4] == "0", "own session, no controlling terminal"
    return ok(c)
check(launch(browser), "agent", "prerequisite-unavailable")
`);
});

test("missing, malformed or mismatched inputs refuse and leave nothing running", linux, (t) => {
  python(selection(t), String.raw`
links = []
class Link(a["_Link"]):
    def __init__(self):
        super().__init__()
        links.append(self)
a["make_adapter"].__globals__["_Link"] = Link
def refused(code, **changes):
    refusal = launch(**changes)
    assert (refusal["phase"], refusal["code"]) == ("listener", code), (changes, refusal)
    gone()
refused("prerequisite-unavailable", node=None)
good_node = chosen["node"]
at = lambda path: {**good_node, "path": path}
for changes in (dict(node=good_node["path"]), *(dict(node={k: v for k, v in good_node.items() if k != key}) for key in good_node),
                dict(captures="captures"), dict(captures="/" + chosen["captures"]), dict(captures=chosen["captures"] + "/"),
                dict(state=None), dict(generation=None), dict(extra=1)):
    refused("evidence-invalid", **changes)
assert links == [], "refused before the link exists"
for node in (at("node"), at("/" + good_node["path"]), at("/usr/.." + good_node["path"]), at(3), {**good_node, "sha256": "0" * 64},
             {**good_node, "allowSelfOwned": False}, {**good_node, "allowSelfOwned": 1}):
    refused("evidence-invalid", node=node)
assert pids == [], "nothing starts before the file is checked"
links.clear()
plain = os.path.dirname(chosen["captures"]) + "/not-a-program"
open(plain, "w").close()
for node in (plain, os.path.dirname(plain)):  # There, but not a program.
    refused("evidence-invalid", node=at(node))
assert len(links) == 2
hidden = os.path.dirname(plain) + "/hidden"
os.mkdir(hidden, 0)  # It can't be searched.
refused("prerequisite-unavailable", node=at(hidden + "/node"))
os.chmod(hidden, 0o700)
refused("prerequisite-unavailable", node=at(hidden + "/node"))
assert pids == []
good = chosen["state"]
for state in ({**good, "phase": "scaffold"}, {**good, "phase": "done"}, {**good, "phase": None}, {**good, "phase": []},
              {**good, "pendingNotes": False}, {k: v for k, v in good.items() if k != "reviewRoundId"},
              {**good, "revision": True}, {**good, "revision": -1}, {**good, "revision": 1 << 53}):
    refused("evidence-invalid", state=state)
assert pids == []
for state in ({**good, "captureVersion": "0" * 64}, {**good, "reviewVersion": "0" * 64}, {**good, "phase": "fill"},
              {**good, "approvedVersion": "0" * 64}):
    refused("step-failed", state=state, published=report(**{k: state[k] for k in seen if k in state}))
assert len(pids) == 4
convert = a["_page_binding"]
assert [convert({**good, "phase": p})["phase"] for p in ("skeleton", "fill", "finalized")] == ["scaffold", "fill", "done"]
assert [convert({**good, "revision": r}) for r in (True, 1.0, "1", None, -1, 1 << 53)] == [None] * 6
`);
});

test("a failure right after the worker starts still stops it", linux, (t) => {
  python(selection(t), String.raw`
class Stuck:
    """The worker's end of the link, whose first close fails."""
    def __init__(self, end):
        self.end, self.fileno, self.failed = end, end.fileno, False
    def close(self):
        if not self.failed:
            self.failed = True
            raise OSError("close failed")
        self.end.close()
class Link(a["_Link"]):
    def __init__(self):
        super().__init__()
        self.child = Stuck(self.child)
def lost(context, node, link, updates):
    child = start(context, node, link, updates)
    os.close(updates.fileno())  # Closing the file object now fails.
    return child
names = a["make_adapter"].__globals__
for name, value, good in (("_Link", Link, a["_Link"]), ("_start", lost, start)):
    names[name] = value
    check(launch(), "listener", "step-failed")
    names[name] = good
    assert len(pids) == 1
    gone()
    pids.clear()
    check(launch(), "agent", "prerequisite-unavailable")
    pids.clear()
`);
});

test("a startup binding the fresh console report no longer matches is never served", linux, (t) => {
  python(selection(t), String.raw`
def refused(name, value, **changes):
    refusal = launch(published=value, **changes)
    assert (refusal["phase"], refusal["code"], pids) == ("listener", "evidence-invalid", []), (name, refusal)
for name, value in dict(phase="fill", revision=1, reviewVersion="0" * 64, captureVersion="0" * 64).items():
    refused(name, report(**{name: value}))
for admissions in ("closed", "revoked", None, True):
    refused("admissions", report(admissions=admissions))
refused("other generation", report(origin=object()))
refused("no generation", report(origin=None), generation=None)
refused("not challenged", report(requested_at=None))
refused("loose revision", report(revision=False))
refused("extra field", report(extra=1))
for name in seen:
    refused("missing " + name, Report(generation, {k: v for k, v in seen.items() if k != name}, -1, 1))
refused("no report", None)
refused("no sequence", report(sequence=None))
# Only the report that readiness makes will do. The console's other reports are for later phases.
assert a["_READINESS_SEQUENCE"] == runpy.run_path("lib/strict-launcher-readiness.py")["_NOT_FOR_ADMISSION"]
G = runpy.run_path("lib/strict-protected-generation.py")
def challenge():
    (asked, ask), (answers, answer) = os.pipe(), os.pipe()
    def console():
        with os.fdopen(asked, "rb") as request, os.fdopen(answer, "wb") as reply:
            reply.write(json.dumps({"challenge": request.read().hex(), "state": seen}).encode())
    threading.Thread(target=console).start()
    return G["_Challenge"](os.fdopen(ask, "wb", buffering=0), os.fdopen(answers, "rb", buffering=0))
console = G["Generation"](None, None, None, None, frozenset(), None, launch=challenge(), restart=challenge())
for other in (console.launch_report(), console.fresh_report()):
    assert other.origin is console and other.state == seen
    refused("another phase's report", other, generation=console)
    # A good report doesn't help if the selector offers it, whatever readiness published.
    for published in (other, report(origin=console)):
        refused("selected", published, generation=console, report=report(origin=console))
check(launch(published=report(origin=console), generation=console), "agent", "prerequisite-unavailable")
pids.clear()
refused("plain state", seen)
# A commit after attachment: the report moved on, the binding did not.
refused("commit", report(phase="fill", revision=1))
`);
});

test("a commit revokes the page, and the next page shows the new state", linux, (t) => {
  python(selection(t), String.raw`
def until(call):
    deadline = time.monotonic() + 5
    while not call():
        assert time.monotonic() < deadline
        time.sleep(0.01)
def browser(c):
    l, state = c.published("listener"), chosen["state"]
    def opened():
        tab = bind(l.mint(5))[1]["tab"]
        status, body = view(l.port, tab)
        assert status == 200
        until(lambda: l.viewed(5))
        return tab, body["view"]["binding"]
    def apply(tab, state):
        unused = l.mint(5) if tab is None else None
        commit(state)
        if tab is None:
            time.sleep(0.2)
            assert bind(unused) == (403, {"error": "nonce"}), "an unused URL dies too"
        else:
            until(lambda: view(l.port, tab) == (403, {"error": "tab-binding"}))
        assert l.viewed(5) is False
        _, binding = opened()
        expected = {**state, "phase": {"skeleton": "scaffold", "fill": "fill"}[state["phase"]], "pendingNotes": True}
        del expected["revision"]
        assert binding == expected
    tab, _ = opened()
    commit(state)  # A commit that changed nothing.
    time.sleep(0.2)
    assert view(l.port, tab)[0] == 200
    recaptured = {**state, **second, "revision": 1}
    apply(tab, recaptured)
    approved = {**recaptured, "phase": "fill", "revision": 2, "approvedVersion": second["reviewVersion"], "approvedCaptureVersion": second["captureVersion"]}
    apply(None, approved)
    # Two commits in one write, the first cut in half.
    tab, _ = opened()
    first = {**state, "revision": 3, "reviewRoundId": "next-round"}
    data = b"".join(json.dumps(s).encode() + b"\n" for s in (first, {**first, **second, "revision": 4}))
    os.write(commits, data[:40])
    time.sleep(0.1)
    assert view(l.port, tab)[0] == 200
    os.write(commits, data[40:])
    until(lambda: view(l.port, tab)[0] == 403)
    assert opened()[1]["captureVersion"] == second["captureVersion"]
    return ok(c)
check(launch(browser), "agent", "prerequisite-unavailable")
`);
});

test("a lost, invalid or skipped update ends the listener", linux, (t) => {
  python(selection(t), String.raw`
state = chosen["state"]
changed = {**state, **second, "revision": 1}
line = lambda value: json.dumps(value).encode() + b"\n"
bad = {
    "skipped": line({**changed, "revision": 2}), "same revision": line({**changed, "revision": 0}),
    "not JSON": b"{\n", "null": b"null\n", "too long": b"x" * 20000, "padded past the limit": b" " * 20000 + line(changed), "other session": line({**changed, "sessionId": "other-session"}),
    "other project": line({**changed, "projectId": "other-project"}), "page phase": line({**changed, "phase": "scaffold"}),
    "missing field": line({k: v for k, v in changed.items() if k != "approvedVersion"}), "extra field": line({**changed, "x": 1}),
    "notes": line({**changed, "pendingNotes": False}), "unknown capture": line({**changed, "captureVersion": "0" * 64}),
    "mismatched pair": line({**changed, "reviewVersion": state["reviewVersion"]}), "negative": line({**changed, "revision": -1}),
    "end of file": None, "cut off": line(changed)[:-5],
}
for name, data in bad.items():
    read, write = os.pipe()
    def browser(c):
        child = c.published("listener").process
        assert child.poll() is None
        if data is not None:
            os.write(write, data)
        if name in ("end of file", "cut off"):
            os.close(write)
        assert ended(child) == 1, name
        return ok(c)
    check(launch(browser, updates=os.fdopen(read, "rb", buffering=0)), "agent", "step-failed")
# The authority finds out at its next write, before any teardown.
def browser(c):
    child = c.published("listener").process
    child.kill()
    ended(child)
    try:
        commit(changed)
    except BrokenPipeError:
        return ok(c)
    raise AssertionError("the write succeeded")
check(launch(browser), "agent", "step-failed")
# Going back is refused too, after a good update.
def browser(c):
    commit(changed)
    commit(state)
    assert c.published("listener").process.returncode is None and ended(c.published("listener").process) == 1
    return ok(c)
check(launch(browser), "agent", "step-failed")
`);
});

test("a commit already waiting when the listener starts is never hidden", linux, (t) => {
  python(selection(t), String.raw`
commit({**chosen["state"], **second, "revision": 1})
def browser(c):
    l = c.published("listener")
    assert view(l.port, bind(l.mint(5))[1]["tab"])[1]["view"]["binding"]["captureVersion"] == second["captureVersion"]
    return ok(c)
refusal = launch(browser)
assert (refusal["phase"], refusal["code"]) in (("listener", "step-failed"), ("agent", "prerequisite-unavailable")), refusal
`);
});

test("updates must be the read end of a pipe", linux, (t) => {
  python(selection(t), String.raw`
import socket
pair = socket.socketpair()
both = os.open("/dev/null", os.O_RDWR)
plain = os.open("/dev/null", os.O_RDONLY)
number = chosen["updates"].fileno()
closed, write = os.pipe()
os.dup2(number, 0)  # The worker's stdin would replace it.
opened = lambda fd, mode="rb": os.fdopen(fd, mode, buffering=0, closefd=False)
shut = opened(number)
shut.close()
buffered, stale = os.fdopen(os.dup(number), "rb"), opened(closed)
os.close(closed)  # Last, so that nothing above reuses the number.
for updates in (None, True, number, "3", opened(0), opened(commits, "wb"), opened(pair[0].fileno()), opened(both), opened(plain),
                shut, stale, buffered):
    refusal = launch(updates=updates)
    assert (refusal["phase"], refusal["code"], pids) == ("listener", "evidence-invalid", []), (updates, refusal)
`);
});

test("the starting pendingNotes value can't carry an approve code", linux, (t) => {
  const { state } = selection(t);
  const entry = { code: "K7M2-QX9D", revision: state.revision, reviewVersion: state.reviewVersion, captureVersion: state.captureVersion };
  const { revision, ...rest } = state;
  const binding = { ...rest, phase: "scaffold" };
  assert.equal(parseDecisionCodes({ approve: entry }, { binding: { ...binding, pendingNotes: true } }), null);
  assert.ok(parseDecisionCodes({ approve: entry }, { binding: { ...binding, pendingNotes: false } }).approve);
});

test("a wrong or silent worker is refused and stopped", linux, (t) => {
  python(selection(t), String.raw`
g = a["make_adapter"].__globals__
real = g["_WORKER"]
def worker(source):
    path = os.path.join(os.path.dirname(chosen["captures"]), "worker.mjs")
    with open(path, "w") as f:
        f.write("import net from 'node:net'; import http from 'node:http'; const c = new net.Socket({ fd: 0, readable: true, writable: true });"
                "const say = (v) => c.write(JSON.stringify(v) + '\\n');" + source)
    g["_WORKER"] = path
def refused(source, code, deadlines=None):
    worker(source)
    check(launch(deadlines=deadlines), "listener", code)
    gone()
refused("c.on('data', () => {}); setInterval(() => {}, 1000);", "deadline-exceeded", {"listener": 1})
refused("c.on('data', () => say({ port: '80' }));", "evidence-invalid")
refused("c.on('data', () => c.write('x'.repeat(9000)));", "step-failed")
# Right shape, then either a MAC not made with the bound key or another binding.
fake = """
import { createHmac } from 'node:crypto';
const T = 'T'.repeat(43), signs = %s; let port;
const s = http.createServer((q, r) => { q.resume();
  const body = JSON.stringify(q.method === 'POST' ? { tab: T, key: T } : { binding: %s });
  r.setHeader('x-skel-mac', signs ? createHmac('sha256', Buffer.from(T, 'base64url'))
    .update(['200', q.url, T, q.headers['x-skel-req'], body].join('\\n')).digest('base64url') : T);
  r.end(body); });
s.listen(0, '127.0.0.1', () => { port = s.address().port; });
c.on('data', (d) => { const go = () => port ? say(String(d).includes('"open"') ? { port } : { url: 'http://127.0.0.1:' + port + '/#n=' + T }) : setTimeout(go, 5); go(); });
"""
good = page
refused(fake % ("false", json.dumps(good)), "step-failed")
refused(fake % ("true", json.dumps({**good, "reviewRoundId": "other-round"})), "step-failed")
worker(fake % ("true", json.dumps(good)))
check(launch(), "agent", "prerequisite-unavailable")  # The stand-in is otherwise sound.
assert len(pids) == 6
`);
});

test("a late reply can't answer a later request", linux, (t) => {
  python(selection(t), String.raw`
link = a["_Link"]()
def raises(kind, call):
    try:
        call()
    except kind:
        return
    raise AssertionError("expected a refusal")
raises(TimeoutError, lambda: link.ask({"op": "viewed"}, 0.05))
link.child.sendall(b'{"viewed":true}\n')
raises(RuntimeError, lambda: link.ask({"op": "viewed"}, 1))
assert link.close() is True
`);
});

test("losing the listener after its phase refuses the launch", linux, (t) => {
  python(selection(t), String.raw`
def browser(c):
    child = c.published("listener").process
    os.kill(child.pid, signal.SIGKILL)
    ended(child)
    return ok(c)
check(launch(browser), "agent", "step-failed")
`);
});

test("the link closes after proven exits, even when a possible write keeps the files", linux, (t) => {
  python(selection(t), String.raw`
for opened in (False, True):
    listeners, log = [], []
    def directories(c):
        c.own(lambda: "scratch", lambda _: log.append("removed") or True)
        return ok(c)
    def readiness(c):
        c.publish(report())
        if opened:
            assert c.accept_input(lambda: True) is True
        return ok(c)
    def browser(c):
        listeners.append(c.published("listener"))
        assert listeners[0]._link.parent.fileno() > 2, "the link is open while the listener runs"
        return {"phase": c.phase, "ok": False, "code": "step-failed"}
    result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "directories": directories, "readiness": readiness,
                                     "listener": a["make_adapter"](lambda c: chosen), "browser": browser})
    check(result, "browser", *(("store-outcome-unknown", "retained") if opened else ("step-failed", "stopped")))
    assert log == ([] if opened else ["removed"])
    assert listeners[0]._link.parent.fileno() == -1, ("the link stayed open", opened)
    os.close(commits)
    fresh()
`);
});

test("the listener dies with a killed launcher, even when it can't run", linux, async (t) => {
  const child = spawn("/usr/bin/python3", args(selection(t), String.raw`
def browser(c):
    os.kill(pids[0], signal.SIGSTOP)
    print(pids[0], flush=True)
    time.sleep(60)
launch(browser, deadlines={"browser": 60})`), { cwd: ROOT, env: {}, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const pid = Number(String((await once(child.stdout, "data"))[0]));
  assert.ok(fs.existsSync(`/proc/${pid}`));
  child.kill("SIGKILL");
  await once(child, "exit");
  // Its new parent may reap it late, so a zombie counts as dead.
  const running = () => { try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
  const deadline = performance.now() + 5000;
  while (running() && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const left = running();
  if (left) process.kill(pid, "SIGKILL"); // started by this test
  assert.equal(left, false);
});

test("the worker also ends when its link closes or a request is out of turn", linux, async (t) => {
  python(selection(t), String.raw`
class Alone:  # No launcher: the test owns the child.
    NotAcquired = RuntimeError
    own_child = staticmethod(lambda begin, stop, exited, lasting: begin())
link = a["_Link"]()
number = chosen["updates"].fileno()
child = start(Alone, chosen["node"], link, chosen["updates"])
assert type(link.ask({"op": "open", "captures": chosen["captures"], "state": chosen["state"], "updates": number}, 10)["port"]) is int
link.close()
assert child.wait(timeout=5) == 0
fresh()
link = a["_Link"]()
number = chosen["updates"].fileno()
child = start(Alone, chosen["node"], link, chosen["updates"])
link.child.close()  # As the phase does once it owns the worker.
request = {"op": "open", "captures": chosen["captures"], "state": chosen["state"], "updates": number}
link.parent.sendall(json.dumps(request).encode() + b"\n" + json.dumps(request).encode() + b"\n")
assert child.wait(timeout=5) == 1
assert link.parent.recv(100) == b"", "no reply to either request"
link.close()
`);
  // It has no fixed error codes to report, so anything on either stream is a leak.
  const chosen = selection(t);
  const open = (state) => `${JSON.stringify({ op: "open", captures: chosen.captures, state, updates: 3 })}\n`;
  for (const [request, update] of [[open(chosen.state), "{}\n"], [open(chosen.state), ""], [open({ ...chosen.state, captureVersion: "0".repeat(64) })],
    [open({ ...chosen.state, reviewVersion: "0".repeat(64) })], [open(null)], ["not json\n"]]) {
    const child = spawn(process.execPath, [WORKER], { env: {}, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    for (const end of [child.stdin, child.stdio[3]]) end.on("error", () => {});
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    if (update !== undefined) child.stdio[3].end(update);
    child.stdin.write(request);
    assert.deepEqual(await once(child, "close"), [1, null], request);
    clearTimeout(timer);
    assert.equal(output, "");
  }
  for (const [input, status] of [["", 0], ["{\"op\":\"mint\",\"phrase\":null}\n", 1], ["not json\n", 1], ["{}\n{}\n", 1]]) {
    const child = spawn(process.execPath, [WORKER], { env: {}, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.stdin.on("error", () => {});
    if (input) child.stdin.write(input); else child.stdin.end();
    const [code] = await once(child, "exit");
    clearTimeout(timer);
    assert.equal(code, status, JSON.stringify(input));
  }
  assert.doesNotMatch(fs.readFileSync(WORKER, "utf8"), /child_process|worker_threads|cluster/);
});
