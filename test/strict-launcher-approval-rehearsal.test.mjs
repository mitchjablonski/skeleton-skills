// #75: the whole approval command, in its own process, with the table that
// make_approval_table() builds. Every phase, worker and store is real. Replaced: the display
// and browser, the person at their terminal, the host's configuration, and the operator's
// mount policy. Some limits are longer, for a busy disk. Strict stays unverified.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test as plain } from "node:test";
import { pathToFileURL } from "node:url";
import { isWindowPhrase } from "../lib/strict-capture-view-dom.mjs";
import { CAPTURE_PREFIX_LENGTH } from "../lib/strict-decision-codes.mjs";
import { elfFor, elfSkip } from "./fixtures/elf-exec.mjs";
import { storeRoot } from "./ext4-store-root.mjs";
import { ROOT, fixture, test as storeTest } from "./fixtures/strict-launcher-history.mjs";

const test = (name, fn) => elfSkip ? plain(name, { skip: elfSkip }, () => {}) : storeTest(name, fn);
const url = name => JSON.stringify(pathToFileURL(path.join(ROOT, name)).href);

// Loads its startup page as Chrome would, keeps what the page shows, and leaves a detached
// helper behind. It opens no display.
const BROWSER = String.raw`#!/usr/bin/python3 -IS
import http.client, json, os, signal, subprocess, sys, time
here = os.path.dirname(os.path.abspath(__file__))
def save(name, value):
    with open(here + "/" + name + ".new", "w") as f:
        json.dump(value, f)
    os.rename(here + "/" + name + ".new", here + "/" + name)
signal.signal(signal.SIGUSR2, lambda *_: sys.exit(0))  # As when its window is closed.
subprocess.Popen(["/bin/sleep", "60"], start_new_session=True)
save("window", [os.getpid(), os.environ["DISPLAY"]])
if os.path.exists(here + "/blank"):
    time.sleep(60)
data = [a.partition("=")[2] for a in sys.argv if a.startswith("--user-data-dir=")][0]
origin, nonce = json.load(open(data + "/Default/Preferences"))["session"]["startup_urls"][0].split("/#n=")
def call(method, path, body=None, **headers):
    c = http.client.HTTPConnection(origin[7:], timeout=5)
    c.request(method, path, body, {"Sec-Fetch-Site": "same-origin", **{k.replace("_", "-"): v for k, v in headers.items()}})
    return json.loads(c.getresponse().read())
tab = call("POST", "/api/bind", json.dumps({"nonce": nonce}), Origin=origin, Content_Type="application/json")["tab"]
save("view", call("GET", "/api/view", x_skel_tab=tab, x_skel_req="R" * 43))
time.sleep(60)
`;

// The command's process. It only watches what it doesn't replace.
const COMMAND = String.raw`
import json, os, re, runpy, select, subprocess, sys, termios, time, tty
from collections import namedtuple
D = json.loads(sys.stdin.read())
a = runpy.run_path("lib/strict-launcher-approve.py")
build = runpy.run_path("lib/strict-launcher-approval-table.py")["make_approval_table"]
preflight = runpy.run_path("lib/strict-launcher-approval-preflight.py")
directories = runpy.run_path("lib/strict-launcher-directories.py")["make_directories"]
names, launcher = build.__globals__, a["_launch"].__globals__
# The operator's mount policy, and the display. The real seat check would look at this machine's.
names["_make_history"].__kwdefaults__["helper"] = D["helper"]
names["_make_authority"].__kwdefaults__["worker"] = D["worker"]
window = names["_make_window_adapter"].__globals__
window["_WINDOW_DISPLAY"] = ":test-only"  # No X client could parse it.
class MadeUp:
    """One seat's answers in turn, then None. Another seat would start again."""
    def __init__(self):
        self.answers = list(D["seat"])
    def check(self):
        notes["seat"].append(len(notes["seat"]))
        return self.answers.pop(0) if self.answers else None
window["_SEAT"]["Seat"] = MadeUp
launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
names["_make_authority"].__globals__["_STOP_SECONDS"] = 6
launcher["_DEADLINES"].update(D["deadlines"])

def enrolled(c):
    with open(D["record"]) as file:
        return {**D["pins"], "selection": json.load(file)["selection"]}
Host = namedtuple("Host", "preflight directories pins")
host = Host(preflight["make_approval_preflight"](node_path=D["node"]["path"], node_sha256=D["node"]["sha256"],
                browser_path=D["tools"] + "/browser", allow_self_owned_node=True, allow_self_owned_browser=True),
            directories(store_parent=D["plan"]["storeParent"], project=D["plan"]["project"], scratch_parent=D["scratch"],
                        private_parent=D["privateParent"], preflight_schema=preflight["SCHEMA"]), enrolled)

def own_terminal():
    """A borrowed terminal: raw while the console has it, and put back from a private copy."""
    fd = os.open(D["tty"], os.O_RDWR | os.O_NOCTTY)
    before, keep, file = termios.tcgetattr(fd), os.dup(fd), os.fdopen(fd, "r+b", buffering=0)
    tty.setraw(fd)
    done = []
    def release():
        if not done:
            done.append(True)
            file.close()
            try:
                termios.tcsetattr(keep, termios.TCSANOW, before)
            except termios.error as error:
                notes["restore"] = error.args[0]
                if D["strictRestore"]:
                    return False
            finally:
                os.close(keep)
        return True
    return {"tty": file, "acquireCtty": False, "closeAfterSpawn": True, "release": release}
def terminal(context, phrase, capture):
    fd = os.open(D["tty"], os.O_RDWR | os.O_NOCTTY)
    try:
        os.write(fd, ("Window phrase: %s\nCapture: %s\nReady? " % (phrase, capture)).encode())
        answer = context.wait_for_human(lambda: os.read(fd, 16) if select.select([fd], [], [], 0)[0] else None)
        return own_terminal if answer == b"yes\n" else None
    finally:
        os.close(fd)

notes = {"refusal": None, "published": None, "seat": []}
def texts(value, seen):
    """Every string that can be reached from a published value."""
    if id(value) in seen or isinstance(value, type) or type(value).__name__ in ("function", "module"):
        return []
    seen[id(value)] = value
    if isinstance(value, (str, bytes)):
        return [value if type(value) is str else value.decode("latin-1")]
    inside = [*value, *value.values()] if isinstance(value, dict) else list(value) if isinstance(value, (list, tuple, set, frozenset)) else []
    return [text for item in (*inside, *getattr(value, "__dict__", {}).values()) for text in texts(item, seen)]
table = build(host=host, terminal=terminal)
assert tuple(table) == a["PHASES"]
real_stop, real_browser = table["stop"], table["browser"]
def browser(c):
    reply = real_browser(c)
    if reply["ok"]:
        open(D["tools"] + "/shown", "w").close()  # The last phase, so the session begins.
    return reply
def stop(c):
    notes["published"] = texts(c._supervisor.published, {})
    with open(D["tools"] + "/stopping", "w"):
        pass
    while D["hold"] and not os.path.exists(D["tools"] + "/go"):
        time.sleep(0.01)
    return real_stop(c)
a["_ADAPTERS"].update(table, browser=browser, stop=stop)
finish = launcher["_finish"]
launcher["_finish"] = lambda refusal: (notes.update(refusal=refusal), finish(refusal))[1]
def descriptors():
    found = {}
    for fd in os.listdir("/proc/self/fd"):
        try:
            found[fd] = os.readlink("/proc/self/fd/" + fd)
        except FileNotFoundError:
            pass  # The one that listed them.
    return found
before = descriptors()
code = a["main"]([])
after = descriptors()
notes["descriptors"] = [where for fd, where in after.items() if before.get(fd) != where]
with open(D["tools"] + "/notes", "w") as file:
    json.dump(notes, file)
sys.exit(code)
`;

// The person, in the parent process: reads the terminal and the page, types, closes things.
const PERSON = String.raw`
import ctypes, fcntl, re, select, signal, termios
tools = D["tools"]
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER: no stray can hide.
def until(done, what, seconds=40):
    end = time.monotonic() + seconds
    while not (found := done()):
        assert time.monotonic() < end, ("too late", what)
        time.sleep(0.01)
    return found
def descendants():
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
def saved(name):
    try:
        with open(tools + "/" + name) as file:
            return json.load(file)
    except FileNotFoundError:
        return None
def touch(name):
    with open(tools + "/" + name, "w"):
        pass

class Session:
    def __init__(self, *, hold=False, deadlines={}, strict_restore=False, seat=(), private=None):
        self.phrase = None
        for name in ("window", "view", "shown", "stopping", "notes"):  # An earlier session's.
            if os.path.exists(tools + "/" + name):
                os.unlink(tools + "/" + name)
        self.master, self.slave = os.openpty()
        self.cooked, self.text = termios.tcgetattr(self.slave), ""
        given = {**D, "tty": os.ttyname(self.slave), "hold": hold, "deadlines": deadlines, "strictRestore": strict_restore,
                 "seat": seat, "privateParent": private or D["memory"]}
        self.process = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "-c", D["command"]], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={}, start_new_session=True,
            preexec_fn=lambda: fcntl.ioctl(self.slave, termios.TIOCSCTTY, 0))  # So closing it reaches the command.
        self.process.stdin.write(json.dumps(given).encode())
        self.process.stdin.close()
        self.process.stdin = None
    def see(self, pattern):
        def look():
            if self.process.poll() is not None:
                raise AssertionError((pattern, self.text, self.process.communicate()))
            while select.select([self.master], [], [], 0)[0]:
                self.text += os.read(self.master, 4096).decode()
            return re.search(pattern, self.text)
        return until(look, pattern)
    def type(self, text):
        os.write(self.master, text.encode())
    def hear(self, command, pattern):
        """What the console answers to this command, and not to an earlier one."""
        self.text = ""
        self.type(command + "\r")
        return self.see(pattern)
    def begin(self):
        self.phrase = self.see(r"Window phrase: ([a-z ]+)\r\n")[1]
        self.capture = self.see(r"Capture: ([0-9a-f]+)\r\n")[1]
        self.see("Ready[?] ")
    def start(self):
        """Up to the page with its code, in a window that shows this terminal's phrase."""
        self.begin()
        self.type("yes\n")
        self.see("SKELETON STRICT CONTROL\r\n")
        self.page = until(lambda: saved("view"), "the page")
        self.code = self.page["codes"]["approve"]["code"]
        return self
    def ready(self):
        """Every phase is done, so the session has begun."""
        until(lambda: os.path.exists(tools + "/shown"), "the session")
        return self
    def signal(self, number):
        os.kill(self.process.pid, number)
    def close_window(self):
        os.kill(until(lambda: saved("window"), "the window")[0], signal.SIGUSR2)
    def close_terminal(self):
        os.close(self.master)
        self.master = None
    def end(self, *, released=True, unused_profile=False):
        out, err = self.process.communicate(timeout=50)
        left = descendants()
        for pid in left:
            os.kill(pid, signal.SIGKILL)  # Started by this test.
        assert left == [], left
        notes = saved("notes")
        assert notes is not None, err.decode()
        if released:
            for file in notes["descriptors"]:  # The browser phase keeps its profile open until the command exits.
                assert re.fullmatch(re.escape(D["memory"]) + r"/p-[0-9a-f]{8}/b-\w+" + ("" if unused_profile else r" \(deleted\)"), file), notes["descriptors"]
            assert len(notes["descriptors"]) <= 1, notes["descriptors"]
        said = out.decode() + err.decode()
        assert self.phrase is None or self.phrase not in said and self.phrase not in json.dumps(notes), "the phrase is for the person only"
        if self.master is not None:
            assert (termios.tcgetattr(self.slave) == self.cooked) is released, "the terminal is as it was"
            os.close(self.master)
        os.close(self.slave)
        self.notes, self.kept = notes, sorted(name[:2] for place in (D["scratch"], D["memory"]) for name in os.listdir(place))
        return self.process.returncode, out.decode(), err.decode()
TAIL = " No agent was started. Strict status remains unverified.\n"
FIRST = D["pins"]["selection"]
APPROVED = (0, "The skeleton is approved." + TAIL, "")
NOT_APPROVED = (3, "The skeleton is not approved. Run this command again to approve it." + TAIL, "")
def stopped(session, expected, selection):
    """A proven end: nothing is kept, and the record is closed at this state."""
    found = session.end()
    assert found == expected, (found, session.notes, session.text)
    assert session.kept == [] and session.notes["refusal"] is None, (session.kept, session.notes["refusal"])
    assert (record()["status"], record()["selection"]) == ("closed", selection), record()
def refused(session, phase, code, cleanup, *, status, kept, **how):
    exit_code, out, err = session.end(**how)
    assert (exit_code, out) == (1, "") and "Strict status remains unverified" in err, (exit_code, out, err)
    assert session.notes["refusal"] == {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}, session.notes["refusal"]
    assert session.kept == kept and (record()["status"], record()["selection"]) == (status, FIRST), (session.kept, record())
    files = [name for place in (D["scratch"], D["memory"]) for _, _, names in os.walk(place) for name in names]
    assert files == [], ("no file is kept, so no review address", files)
    return err
AFTER = {**FIRST, "phase": "fill", "revision": 1}
`;

// `fault` runs in the authority's process before the real worker.
function rehearse(t, code, { fault = "" } = {}) {
  const f = fixture(t, { approved: false }), { tools, scratch, store } = f.places;
  const memory = fs.mkdtempSync("/dev/shm/sap-"); // Window mode needs it in memory, and its path short.
  t.after(() => fs.rmSync(memory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tools, "browser.py"), BROWSER, { mode: 0o755 });
  fs.writeFileSync(path.join(tools, "browser"), elfFor(path.join(tools, "browser.py")), { mode: 0o755 });
  const worker = path.join(tools, "worker.mjs");
  fs.writeFileSync(worker, `import fs from "node:fs";
import { mock } from "node:test";
import { mockOperatorMetadata } from ${url("test/fixtures/strict-operator-metadata.mjs")};
mockOperatorMetadata(mock, ${JSON.stringify(store)});
const at = name => ${JSON.stringify(tools + "/")} + name;
${fault}
await import(${url("lib/strict-launcher-authority-worker.mjs")});
`);
  f.python(`${PERSON}\n${code}\nresult = None`, { command: COMMAND, worker, tools, scratch, memory });
}

test("an approval: the person compares the phrase, types the page's code, and the record closes at the fill", t => {
  rehearse(t, String.raw`
s = Session(deadlines={"console": 8})
s.begin()
time.sleep(9)  # Longer than the phase has. A person's answer is off its clock.
s.type("yes\n")
s.see("SKELETON STRICT CONTROL\r\n")
page = until(lambda: saved("view"), "the page")
assert page["windowPhrase"] == s.phrase and saved("window")[1] == ":test-only"
assert page["view"]["binding"]["captureVersion"].startswith(s.capture) and len(s.capture) == D["prefix"]
for pid in (s.process.pid, *descendants()):
    for name in ("cmdline", "environ"):
        assert s.phrase not in open("/proc/%d/%s" % (pid, name), errors="replace").read(), (pid, name)
s.ready()
s.type("approve %s\r" % page["codes"]["approve"]["code"].lower())
stopped(s, APPROVED, AFTER)
assert s.notes["published"] and s.phrase not in json.dumps(s.notes["published"])
`.replace('D["prefix"]', CAPTURE_PREFIX_LENGTH));
});

test("declining: a no to the question, or a closed terminal, leaves the skeleton and a closed record", t => {
  rehearse(t, String.raw`
s = Session()
s.begin()
s.type("no\n")
refused(s, "console", "prerequisite-unavailable", "stopped", status="closed", kept=[])
assert saved("window") is None, "nothing was shown"
s = Session().start().ready()
s.close_terminal()
stopped(s, NOT_APPROVED, FIRST)
assert s.notes["restore"] == 5, "EIO: a terminal that is gone can't be restored"
`);
});

test("a terminal that calls a failed restore unreleased turns a closed terminal into a refusal", t => {
  rehearse(t, String.raw`
s = Session(strict_restore=True).start().ready()
s.close_terminal()
refused(s, "stop", "store-outcome-unknown", "unproven", status="closed", kept=[])
`);
});

test("the window closed early: after the page a clean end, before it a refusal that leaves the record open", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
s.close_window()
stopped(s, NOT_APPROVED, FIRST)
touch("blank")
s = Session()
s.begin()
s.type("yes\n")
s.close_window()
# Input is open before the window is, so the launcher can't call this one settled.
refused(s, "browser", "store-outcome-unknown", "retained", status="open", kept=["p-", "s-"])
`);
});

test("no display, or a private folder on disk, refuses before the record is opened", t => {
  const disk = fs.mkdtempSync(path.join(storeRoot(), "sad-"));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  rehearse(t, String.raw`
def mark():
    info = os.stat(D["record"])
    return info.st_ino, info.st_mtime_ns, info.st_ctime_ns
before = mark()
for code in ("prerequisite-unavailable", "evidence-invalid"):
    s = Session(seat=[code])
    refused(s, "preflight", code, "not-started", status="closed", kept=[])
    assert s.text == "" and mark() == before and saved("window") is None, (s.text, mark(), before)
s = Session(private=${JSON.stringify(disk)})
refused(s, "directories", "evidence-invalid", "stopped", status="closed", kept=[])
assert os.listdir(${JSON.stringify(disk)}) == [] and mark() == before and len(s.notes["seat"]) == 1
# The control: the same launch with both in order. The seat was looked at three times.
s = Session().start().ready()
s.close_window()
stopped(s, NOT_APPROVED, FIRST)
assert mark() != before and len(s.notes["seat"]) == 3
`);
});

test("a display that changed after preflight still refuses in the browser phase, and leaves the record open", t => {
  rehearse(t, String.raw`
s = Session(seat=[None, "evidence-invalid"])
s.begin()
s.type("yes\n")
# No scope ran to remove its profile, so the empty one is kept with the rest.
refused(s, "browser", "store-outcome-unknown", "retained", status="open", kept=["p-", "s-"], unused_profile=True)
assert saved("window") is None, "nothing was started on it"
`);
});

test("a wrong phrase or code approves nothing, and the next launch can still approve", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
assert s.phrase != "amber river stone"
s.hear(s.phrase, "Unknown command")
s.hear("approve " + s.phrase, "That isn't a decision code")
wrong = "0000-0000" if s.code != "0000-0000" else "1111-1111"
s.hear("approve " + wrong, "No approval was recorded")
s.close_window()
stopped(s, NOT_APPROVED, FIRST)
again = Session().start().ready()
assert again.phrase != s.phrase, "each launch makes its own"
again.type("approve %s\r" % again.code)
stopped(again, APPROVED, AFTER)
`);
});

test("a wrong code ends nothing: the code that the page already showed still works", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
s.hear("approve " + ("0000-0000" if s.code != "0000-0000" else "1111-1111"), "1 attempt left")
s.type("approve %s\r" % s.code)
stopped(s, APPROVED, AFTER)
`);
});

test("used-up codes: the next launch says so, asks nothing, and leaves the record closed and unchanged", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
wrong = "approve " + ("0000-0000" if s.code != "0000-0000" else "1111-1111")
s.hear(wrong, "1 attempt left")
s.hear(wrong, "This session accepts no more codes")
s.close_terminal()
stopped(s, NOT_APPROVED, FIRST)
def files():
    found = []
    for name in (D["record"], D["plan"]["storeParent"] + "/history-v1/authority-v1/human-authority.json"):
        with open(name, "rb") as file:
            found.append((os.stat(name).st_ino, os.stat(name).st_mtime_ns, file.read()))
    return found
before, code = files(), s.code
for _ in range(2):  # It is as true the next time.
    s = Session()
    err = refused(s, "history", "prerequisite-unavailable", "stopped", status="closed", kept=[])
    assert err.startswith("The approval codes for this session are used up. Only a new session can be approved.\n"), err
    assert code not in err and "again" not in err, err
    assert s.text == "" and saved("window") is None and files() == before, (s.text, files(), before)
`);
});

test("a stop signal before the commit ends unapproved, and one after it ends approved", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
s.signal(signal.SIGTERM)
stopped(s, NOT_APPROVED, FIRST)
s = Session(hold=True).start().ready()
s.type("approve %s\r" % s.code)
until(lambda: os.path.exists(tools + "/stopping"), "the stop phase")  # The authority ended the run, so it has committed.
s.signal(signal.SIGTERM)
time.sleep(0.2)
touch("go")
stopped(s, APPROVED, AFTER)
`);
});

test("a stop signal during the commit waits for it, and reports the approval", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
s.type("approve %s\r" % s.code)
until(lambda: os.path.exists(tools + "/committing"), "the commit")
s.signal(signal.SIGTERM)
until(lambda: os.path.exists(tools + "/stopping"), "the stop phase")
touch("go")
stopped(s, APPROVED, AFTER)
`, { fault: `const rename = fs.renameSync;
mock.method(fs, "renameSync", (from, to) => {
  if (to.endsWith("/human-authority.json")) {
    fs.writeFileSync(at("committing"), "");
    while (!fs.existsSync(at("go"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  rename(from, to);
});` });
});

test("a commit nobody confirmed is never reported as an approval, and the record stays open", t => {
  rehearse(t, String.raw`
s = Session().start().ready()
s.type("approve %s\r" % s.code)
# With an exit unproven the launcher releases nothing, so a borrowed terminal stays raw.
refused(s, "stop", "store-outcome-unknown", "unproven", status="open", kept=["p-", "s-"], released=False)
`, { fault: `const rename = fs.renameSync;
mock.method(fs, "renameSync", (from, to) => {
  rename(from, to);
  if (to.endsWith("/human-authority.json")) process.kill(process.pid, "SIGKILL");
});` });
});

plain("the table needs every input, and nothing attaches it", () => {
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", String.raw`
import json, runpy
from collections import namedtuple
t, a = runpy.run_path("lib/strict-launcher-approval-table.py"), runpy.run_path("lib/strict-launcher-approve.py")
build, Host, call = t["make_approval_table"], namedtuple("Host", "preflight directories pins"), lambda *_: None
full = Host(call, call, call)
assert tuple(build(host=full, terminal=call)) == a["PHASES"] and all(map(callable, build(host=full, terminal=call).values()))
for given in ({}, {"host": full}, {"terminal": call}, {"host": None, "terminal": call}, {"host": full, "terminal": "/dev/pts/1"},
              *({"host": full._replace(**{name: None}), "terminal": call} for name in Host._fields)):
    assert build(**given) is None, given
assert not any(a["_ADAPTERS"].values())
print(json.dumps([t["_WORDS"], [t["_make_phrase"]() for _ in range(50)]]))`], { cwd: ROOT, encoding: "utf8", env: {} });
  assert.equal(run.status, 0, run.stderr);
  const [words, phrases] = JSON.parse(run.stdout);
  assert.equal(new Set(words).size, 64);
  assert.ok(words.every(word => isWindowPhrase(`${word} ${word} ${word}`)), "the page takes every word");
  assert.ok(phrases.every(phrase => isWindowPhrase(phrase) && new Set(phrase.split(" ")).size === 4));
  assert.ok(new Set(phrases).size > 40);
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name !== "strict-launcher-approval-table.py") assert.ok(!fs.readFileSync(path.join(entry.parentPath ?? entry.path, entry.name), "utf8").includes("approval-table"), entry.name);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "lib/strict-launcher-approval-table.py"), "utf8"), /environ|getenv|argv|print\(|allow_self_owned/);
});
