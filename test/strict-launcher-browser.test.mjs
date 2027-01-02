// #75: the unattached browser phase adapter with the real listener and a fake
// browser process. No real browser, display or desktop: window mode only gives the
// stand-in an address, which it records and never opens. Strict stays unverified.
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
import { elfFor, elfSkip } from "./fixtures/elf-exec.mjs";
import { pinnedNode } from "./fixtures/pinned-node.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" ? "the launcher is Linux only" : elfSkip };

// Reads its startup page as Chrome would, and leaves a detached helper behind.
// The file "mode" beside it says what to get wrong.
const FAKE = String.raw`#!/usr/bin/python3 -IS
import http.client, json, os, signal, subprocess, sys, time
here = os.path.dirname(os.path.abspath(__file__))
mode = open(here + "/mode").read()
data = [a.partition("=")[2] for a in sys.argv if a.startswith("--user-data-dir=")][0]
def spawn():  # Its SIGTERM stays ignored across the exec.
    child = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True, preexec_fn=lambda: signal.signal(signal.SIGTERM, signal.SIG_IGN))
    with open(here + "/helpers", "a") as f:
        f.write("%d\n" % child.pid)
    return child
def another(*_):
    with open(here + "/late.new", "w") as f:
        f.write(str(spawn().pid))
    os.rename(here + "/late.new", here + "/late")
with open(here + "/started", "w") as f:
    json.dump([sys.argv[1:], os.environ.get("DISPLAY")], f)
signal.signal(signal.SIGUSR1, another)
signal.signal(signal.SIGUSR2, lambda *_: sys.exit(0))  # As when its window is closed.
helper = spawn()
with open(here + "/pids.new", "w") as f:
    json.dump([os.getpid(), helper.pid], f)
os.rename(here + "/pids.new", here + "/pids")
if mode == "exits":
    sys.exit(0)
url = json.load(open(data + "/Default/Preferences"))["session"]["startup_urls"][0]
os.mkdir(data + "/Default/Sessions")
with open(data + "/Default/Sessions/Session_1", "w") as f:
    f.write(url)  # As Chrome does now and then.
for name in ("History", "Top Sites", "Sessions/inner"):  # And these, later.
    with open(data + "/Default/" + name, "w") as f:
        f.write(url)
with open(data + "/Some New File", "w") as f:  # A later version may add its own.
    f.write(url)
origin, nonce = url.split("/#n=")
def call(method, path, body=None, **headers):
    c = http.client.HTTPConnection(origin[7:], timeout=5)
    c.request(method, path, body, {"Sec-Fetch-Site": "same-origin", **{k.replace("_", "-"): v for k, v in headers.items()}})
    return json.loads(c.getresponse().read())
if mode != "silent":
    tab = call("POST", "/api/bind", json.dumps({"nonce": nonce}), Origin=origin, Content_Type="application/json")["tab"]
    if mode != "no view":
        with open(here + "/view.new", "w") as f:
            json.dump(call("GET", "/api/view", x_skel_tab=tab, x_skel_req="R" * 43), f)
        os.rename(here + "/view.new", here + "/view")
until = time.monotonic() + 60
while time.monotonic() < until:
    time.sleep(1)
`;

/** A scope killed early leaves helpers it never reported. End this test's own: the path
 * in its environment shows that the pid is still the same process. */
function endHelpers(base) {
  let pids = [];
  try { pids = fs.readFileSync(path.join(base, "bin/helpers"), "utf8").split("\n").filter(Boolean); } catch { /* None started. */ }
  for (const pid of pids) {
    try { if (fs.readFileSync(`/proc/${pid}/environ`, "utf8").includes(`${base}/`)) process.kill(Number(pid), "SIGKILL"); } catch { /* Already gone. */ }
  }
  return pids.length;
}

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "strict-launcher-browser-"));
  t.after(() => {
    endHelpers(base);
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const name of ["root", "private", "bin", "scratch", "bound"]) fs.mkdirSync(path.join(base, name), { mode: 0o700 });
  fs.writeFileSync(path.join(base, "bin/browser.py"), FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(base, "bin/browser"), elfFor(path.join(base, "bin/browser.py")), { mode: 0o755 });
  fs.writeFileSync(path.join(base, "bin/mode"), "good");
  fs.writeFileSync(path.join(base, "root/a.js"), "const a = 1;\n");
  const fd = fs.openSync(path.join(base, "root"), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  let capture;
  try { capture = createCaptureStore(path.join(base, "captures")).put(captureStrictManifest(fd, [{ path: "a.js", mode: "whole" }])); } finally { fs.closeSync(fd); }
  return { base, node: pinnedNode(), state: { protocolVersion: 2, projectId: "example-project", sessionId: "example-session",
    reviewRoundId: "example-round", phase: "skeleton", reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
    approvedVersion: null, approvedCaptureVersion: null, revision: 0 } };
}

const prelude = (given) => String.raw`
import hashlib, json, os, re, runpy, shutil, signal, socket, subprocess, sys, threading, time, traceback
m = runpy.run_path("lib/strict-launcher.py")
b = runpy.run_path("lib/strict-launcher-browser.py")
Report = runpy.run_path("lib/strict-protected-generation.py")["Report"]
assert not {"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"} & set(os.environ), "these tests have no display"
TEST_DISPLAY = ":test-only"  # No X client could parse it.
asked = []
class Checked:
    """The launcher's end of the link. It holds back what would name the person's display,
    even to a stand-in, and judges the bytes themselves."""
    def __init__(self, link):
        self.link = link
    def __getattr__(self, name):
        return getattr(self.link, name)
    def sendall(self, data):
        asked.append(data.split(b" ")[0].decode())
        assert re.fullmatch(rb"(headless|%s) http://127\.0\.0\.1:[0-9]+/#n=[\w-]{43}\n" % TEST_DISPLAY.encode(), data), "not a test request"
        self.link.sendall(data)
def guard(module):
    class Guarded(module["_Scope"]):
        def __init__(self, *args):
            super().__init__(*args)
            self.link = Checked(self.link)
    module["_Scope"] = module["make_adapter"].__globals__["_Scope"] = Guarded
    return module
guard(b)
given = json.loads(${JSON.stringify(JSON.stringify(given))})
base, state, generation = given["base"], given["state"], object()
private = base + "/private"
plan = {"storeParent": base + "/captures", "project": base + "/root", "scratch": base + "/scratch", "writableBinds": [base + "/scratch", base + "/bound"]}
def profile():
    (name,) = os.listdir(private)
    return private + "/" + name
def updates():  # The listener phase closes it, so each launch needs its own.
    read, write = os.pipe()
    ends.append(write)
    return os.fdopen(read, "rb", buffering=0)
ends = []
listening = runpy.run_path("lib/strict-launcher-listener.py")["make_adapter"](lambda c: {
    "node": given["node"], "captures": base + "/captures", "state": state, "generation": generation, "updates": updates()})
report = Report(generation, {**{k: state[k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live"}, -1, 1)
def readiness(c):
    c.publish(report)
    return ok(c)
urls = []
def listener(c):
    reply = listening(c)
    l = c.published("listener")
    mint = l.mint
    l.mint = lambda *args: urls.append(mint(*args)) or urls[-1]
    return reply
def ok(c):
    return {"phase": c.phase, "ok": True}
def agent(c):
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
def mode(value):
    with open(base + "/bin/mode", "w") as f:
        f.write(value)
def pids():
    with open(base + "/bin/pids") as f:
        return json.load(f)
def alive(pid):
    try:
        return open("/proc/%d/stat" % pid).read().rpartition(")")[2].split()[0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False
def wait(done):
    until = time.monotonic() + 5
    while not done():
        assert time.monotonic() < until, "too late"
        time.sleep(0.01)
def shown(adapter):  # The launcher hides details, and a failing test needs them.
    def call(c):
        try:
            return adapter(c)
        except Exception:
            traceback.print_exc()
            raise
    return call
def checked(path):
    """What preflight publishes."""
    try:
        with open(path, "rb") as f:
            sha256 = hashlib.sha256(f.read()).hexdigest()
    except OSError:
        sha256 = "0" * 64
    return {"path": path, "sha256": sha256, "allowSelfOwned": True}
def ended(process):
    """Wait for its exit without reaping it: only the phase's own check may do that."""
    until = time.monotonic() + 5
    while (info := os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)) is None:
        assert time.monotonic() < until, "still running"
        time.sleep(0.01)
    return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status
def launch(agent=agent, seconds=10, exit_seconds=10, browser_phase=b["make_adapter"](), stop=None, **changes):
    record = {"privatePath": private, "storePlan": plan, **changes}
    program = record.pop("browser", base + "/bin/browser")
    def preflight(c):
        c.publish({"browser": program if type(program) in (dict, list) else checked(program)} if program else {})
        return ok(c)
    record = {name: value for name, value in record.items() if value is not ...}
    def directories(c):
        c.publish(record)
        return ok(c)
    steps = {**{p: ok for p in m["PHASES"]}, "preflight": preflight, "directories": directories, "readiness": readiness, "listener": listener, "browser": browser_phase, "agent": shown(agent), "stop": shown(stop or ok)}
    return m["rehearse_launcher"](steps, {"browser": seconds}, exit_seconds=exit_seconds)
def check(refusal, phase, code, cleanup="stopped", **more):
    assert refusal == {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup, **more}, refusal
def passes():
    """The control: the same launch gets past the browser phase and leaves nothing."""
    check(launch(), "agent", "prerequisite-unavailable")
    assert os.listdir(private) == [] and not any(map(alive, pids()))
`;
const args = (given, code) => ["-I", "-S", "-B", "-c", `${prelude(given)}\n${code}`];
const python = (given, code) => {
  const result = spawnSync("/usr/bin/python3", args(given, `${code}\nprint("done")`),
    { cwd: ROOT, encoding: "utf8", env: {}, timeout: 240_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([result.stdout, result.stderr], ["done\n", ""]);
};

test("the browser slot is empty and only the unattached approval table names the adapter", () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  assert.match(read("lib/strict-launcher.py"), /"browser": None,/);
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath ?? entry.path, entry.name);
      // The approval command's table builder asks for the window. Nothing calls it.
      if (entry.isFile() && !["strict-launcher-browser.py", "strict-launcher-approval-table.py"].includes(entry.name)) assert.ok(!fs.readFileSync(file, "utf8").includes("strict-launcher-browser"), file);
    }
  }
  const source = read("lib/strict-launcher-browser.py");
  assert.doesNotMatch(source, /time\.time\(|datetime|environ\b|which\(|webbrowser|print\(/, "steady clock, no lookup, no output");
});

test("the phase completes once the page is connected, hides its URL, and cleanup leaves nothing", linux, (t) => {
  python(setup(t), String.raw`
os.environ["LEAK"] = "1"
def opened(pid, path=base + "/bin/browser"):
    links = []
    for fd in os.listdir("/proc/%s/fd" % pid):
        try:
            links.append(os.readlink("/proc/%s/fd/%s" % (pid, fd)))
        except FileNotFoundError:
            pass  # The one that listed them.
    return path in links
seen, handles = [], []
class Scope(b["_Scope"]):
    def __init__(self, *args):
        super().__init__(*args)
        handles.append(self)
b["make_adapter"].__globals__["_Scope"] = Scope
def agent(c):
    window = c.published("browser")
    main, helper = pids()
    url = urls[-1]
    assert len(urls) == 1 and alive(window.process.pid) and alive(main) and alive(helper)
    nonce = url.partition("#n=")[2].encode()
    for pid in (os.getpid(), window.process.pid, main, helper):
        for name in ("cmdline", "environ"):
            assert nonce not in open("/proc/%d/%s" % (pid, name), "rb").read(), (pid, name)
    argv = open("/proc/%d/cmdline" % main).read().split("\0")[:-1]
    assert "--disable-dev-shm-usage" in argv, "shared memory belongs in the profile"
    assert "--headless=new" in argv and "--user-data-dir=" + profile() + "/data" in argv
    assert not [a for a in argv if "debug" in a or "sandbox" in a or "http" in a], argv
    names = {row.partition("=")[0] for row in open("/proc/%d/environ" % main).read().split("\0") if row}
    assert names == {"HOME", "TMPDIR", "PATH", "DBUS_SESSION_BUS_ADDRESS"}, names
    modes = [os.stat(profile() + name).st_mode & 0o777 for name in ("", "/data", "/data/Default", "/data/Default/Preferences")]
    assert modes == [0o700, 0o700, 0o700, 0o600], modes
    held = [os.readlink("/proc/%d/fd/%d" % (main, fd)) for fd in (0, 1, 2)]
    assert held == ["/dev/null"] * 3
    assert opened("self"), "the control: the launcher still has the binary open"
    assert not opened(window.process.pid) and not opened(main), "the scope and the browser don't keep it"
    assert opened(window.process.pid, profile()) and not opened(main, profile()), "only the scope gets the open profile"
    (handle,) = handles
    wait(lambda: handle.exited() is False and len(handle.members) >= 2)  # Each check takes in what was reported.
    assert not any(map(os.get_inheritable, handle.members))
    seen.extend([window.process, main, helper])
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
check(launch(agent), "agent", "prerequisite-unavailable")
scope, main, helper = seen
assert scope.returncode == 0 and not alive(main) and not alive(helper) and os.listdir(private) == []
assert not opened("self"), "teardown closes the binary"
`);
});

/** Window mode needs its private directory in memory, and everything else can stay. */
function inMemory(t) {
  const given = setup(t);
  const memory = fs.mkdtempSync("/dev/shm/strict-window-");
  t.after(() => fs.rmSync(memory, { recursive: true, force: true }));
  return { ...given, memory };
}
const TMPFS = 0x01021994;
const windowed = String.raw`
phrase = " ".join(("amber", "river", "stone"))  # Joined here, because this script is in a command line itself.
mounts = base + "/mountinfo"
def seat():
    """A made-up WSLg: one real directory through two paths, and a mount table that fits it."""
    if not os.path.exists(mounts):
        os.makedirs(base + "/wslg/.X11-unix")
        os.symlink(base + "/wslg", base + "/same")
        x0.bind(base + "/wslg/.X11-unix/X0")
        x0.listen()
        x0.setblocking(False)
        device = os.stat(base + "/wslg").st_dev
        with open(mounts, "w") as f:
            f.write("81 80 %d:%d / %s/wslg rw - tmpfs none rw\n82 80 %d:%d /.X11-unix %s/same/.X11-unix ro - tmpfs none rw\n"
                    % (os.major(device), os.minor(device), base, os.major(device), os.minor(device), base))
        with open(base + "/sockets", "w") as f:
            f.write("Num       RefCount Protocol Flags    Type St Inode Path\n")
    return b["_SEAT"]["Seat"](wslg=base + "/wslg", local=base + "/same/.X11-unix", table=mounts, sockets=base + "/sockets")
x0 = socket.socket(socket.AF_UNIX)  # This test's own. Nothing may ever connect to it.
def untouched():
    try:
        x0.accept()
    except BlockingIOError:
        return True
    return False
window = b["_adapter"](TEST_DISPLAY, phrase, seat())
def view():
    with open(base + "/bin/view") as f:
        return json.load(f)
`;

test("window mode differs from headless only in one switch and two variables, and its phrase reaches only the page", linux, (t) => {
  python(inMemory(t), windowed + String.raw`
private = given["memory"]
def run(**how):
    # The listener acknowledges GET before the fake browser can finish
    # writing its response. The prior launch must not satisfy this wait.
    snapshot = base + "/bin/view"
    if os.path.exists(snapshot):
        os.unlink(snapshot)
    seen = []
    def agent(c):
        scope, (main, helper) = c.published("browser").process.pid, pids()
        root = profile()
        raw = {(pid, name): open("/proc/%d/%s" % (pid, name), "rb").read().decode()
               for pid in (os.getpid(), c.published("listener").process.pid, scope, main, helper) for name in ("cmdline", "environ")}
        nonce = urls[-1].partition("#n=")[2]
        for where, text in raw.items():
            assert nonce not in text and phrase not in text, where
            assert TEST_DISPLAY not in text or where in ((main, "environ"), (helper, "environ"), (os.getpid(), "cmdline")), where
        argv = [a.replace(root, "ROOT") for a in raw[main, "cmdline"].split("\0")[:-1]]
        assert not [a for a in argv if "http" in a or re.search("[0-9A-Z]{4}-[0-9A-Z]{4}", a) or "debug" in a or "sandbox" in a], argv
        until = time.monotonic() + 5
        while not os.path.exists(snapshot):  # Published by atomic rename.
            assert time.monotonic() < until, "browser did not save this launch's view"
            time.sleep(0.01)
        seen.append((argv[3:], sorted(row.replace(root, "ROOT") for row in raw[main, "environ"].split("\0") if row), view().get("windowPhrase")))
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    check(launch(agent, **how), "agent", "prerequisite-unavailable")
    assert os.listdir(private) == [] and not any(map(alive, pids()))
    return seen[0]
headless, shown_window = run(), run(browser_phase=window)
(argv, env, words), (window_argv, window_env, window_words) = headless, shown_window
assert argv[0] == "--headless=new" and window_argv == ["--ozone-platform=x11"] + argv[1:], (argv, window_argv)
assert len(argv) == 9 and argv[-1] == "--user-data-dir=ROOT/data", argv
assert env == ["DBUS_SESSION_BUS_ADDRESS=disabled:", "HOME=ROOT", "PATH=/usr/bin:/bin", "TMPDIR=ROOT"], env
assert window_env == sorted(env + ["DISPLAY=" + TEST_DISPLAY, "XAUTHORITY=/dev/null"]), window_env
assert words is None and window_words == phrase
assert asked == ["headless", TEST_DISPLAY]
`);
});

test("only code asks for a window, its display is fixed, and these tests refuse that display", linux, (t) => {
  python(inMemory(t), windowed + String.raw`
import inspect
private = given["memory"]
make = b["make_window_adapter"]
fake_seat = lambda *args, **how: seats.append((args, how)) or made_up
b["_SEAT"]["Seat"] = fake_seat
seats, made_up = [], type("MadeUp", (), {"check": lambda self: None})()  # The real one would look at this machine.
assert str(inspect.signature(b["make_adapter"])) == "()" and str(inspect.signature(make)) == "(phrase, seat=None)" and str(inspect.signature(b["make_seat"])) == "()"
check(launch(browser_phase=make(phrase)), "browser", "step-failed")
assert asked == [":0"] and seats == [((), {})], "both are fixed: no caller names them"
# Nor does the environment choose one, whether it is read on loading or later.
os.environ.update(DISPLAY=TEST_DISPLAY, WAYLAND_DISPLAY="test-only", XAUTHORITY=base + "/other")
late = guard(runpy.run_path("lib/strict-launcher-browser.py"))
late["_SEAT"]["Seat"] = fake_seat
asked.clear(); seats.clear()
check(launch(browser_phase=late["make_window_adapter"](phrase)), "browser", "step-failed")
assert asked == [":0"] and seats == [((), {})], asked
assert not os.path.exists(base + "/bin/pids") and os.listdir(private) == [], "the guard stopped it before any browser"
check(launch(browser_phase=late["make_adapter"]()), "agent", "prerequisite-unavailable")
assert asked == [":0", "headless"], asked
for name in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"):
    del os.environ[name]
check(launch(browser_phase=window), "agent", "prerequisite-unavailable")  # The control: the same, on the test display.
for bad in (None, "", "amber river", phrase + "\n", phrase.upper(), phrase.encode(), phrase + " --flag", "ab river stone"):
    try:
        make(bad)
    except ValueError:
        continue
    raise AssertionError(bad)
`);
});

test("nothing in the listener's URL can choose the mode or the display", linux, (t) => {
  python(inMemory(t), windowed + String.raw`
private = given["memory"]
def answered(phase, change):
    """The browser phase, with a listener that answers mint with another URL."""
    def call(c):
        link = c.published("listener")._link
        ask = link.ask
        link.ask = lambda request, seconds: {k: change(v) if k == "url" else v for k, v in ask(request, seconds).items()}
        return phase(c)
    return call
for phase, word in ((b["make_adapter"](), "headless"), (window, TEST_DISPLAY)):
    for change in (lambda u: u + " " + TEST_DISPLAY, lambda u: u + " headless", lambda u: u + "\n", lambda u: u + "x", lambda u: u[:-1],
                   lambda u: u[:-1] + "=", lambda u: u.replace("/#n=", "/x#n="), lambda u: TEST_DISPLAY + " " + u, lambda u: u.replace("127.0.0.1", "127x0.0.1"), lambda u: None):
        asked.clear()
        check(launch(browser_phase=answered(phase, change)), "browser", "step-failed")
        assert asked == [] and os.listdir(private) == [] and not os.path.exists(base + "/bin/pids"), "nothing was sent"
    check(launch(browser_phase=answered(phase, lambda u: u)), "agent", "prerequisite-unavailable")  # The control.
    assert asked == [word]
    os.unlink(base + "/bin/pids")
# The scope itself, given a URL that mint() would have refused, and then malformed requests.
mode("exits")
def scope(request):
    for name in ("started", "pids"):
        if os.path.exists(base + "/bin/" + name):
            os.unlink(base + "/bin/" + name)
    own = private + "/own"
    os.mkdir(own, 0o700)
    link, theirs = socket.socketpair()
    program, folder = os.open(base + "/bin/browser", os.O_RDONLY), b["_open_root"](own)
    process = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "lib/strict-launcher-browser.py", str(program), str(folder), own], stdin=theirs, pass_fds=(program, folder))
    theirs.close(); os.close(program); os.close(folder)
    link.sendall(request)
    assert process.wait(timeout=20) == 0 and os.listdir(private) == []
    link.close()
    if not os.path.exists(base + "/bin/started"):
        return None
    argv, display = json.load(open(base + "/bin/started"))
    return argv[0], display
url = b"http://127.0.0.1:1/#n=x"
assert scope(b"headless " + url + b" :test-only\n") == ("--headless=new", None)
assert scope(b":test-only " + url + b" headless\n") == ("--ozone-platform=x11", TEST_DISPLAY)
for request in (url, url + b" :test-only", b"headless", b"headless ", b" " + url, b"window " + url):
    assert scope(request + b"\n") is None, request
`);
});

test("window mode refuses a private directory that isn't on tmpfs", linux, (t) => {
  const given = inMemory(t);
  const disk = [given.base, "/var/tmp", ROOT].find((dir) => fs.statfsSync(dir).type !== TMPFS);
  assert.ok(disk, "this test needs one writable directory on a disk");
  const onDisk = fs.mkdtempSync(path.join(disk, "w-"));
  t.after(() => fs.rmSync(onDisk, { recursive: true, force: true }));
  python({ ...given, onDisk }, windowed + String.raw`
private = given["onDisk"]
check(launch(browser_phase=window), "browser", "evidence-invalid")
assert urls == [] and asked == [] and os.listdir(private) == [], "refused before there was a URL"
check(launch(), "agent", "prerequisite-unavailable")  # Headless has no such rule.
private = given["memory"]
check(launch(browser_phase=window), "agent", "prerequisite-unavailable")
`);
});

test("a window opens only on a checked seat that is still the same once the page has loaded", linux, (t) => {
  python(inMemory(t), windowed + String.raw`
private = given["memory"]
socket_file, refused = base + "/wslg/.X11-unix/X0", []
good = open(mounts).read()
def replace():  # Another server takes the address.
    os.rename(socket_file, socket_file + "-old")
    other.append(socket.socket(socket.AF_UNIX))
    other[-1].bind(socket_file)
other = []
def put_back():
    os.unlink(socket_file)
    os.rename(socket_file + "-old", socket_file)
def attempt(display_phase, code, before=lambda: None, meanwhile=lambda: None):
    asked.clear(); urls.clear()
    viewed = listening_class.viewed
    def once(self, seconds):
        answer = viewed(self, seconds)
        if answer:
            meanwhile()
        return answer
    listening_class.viewed = once
    try:
        before()
        check(launch(browser_phase=display_phase), "browser" if code else "agent", code or "prerequisite-unavailable")
    finally:
        listening_class.viewed = viewed
    assert os.listdir(private) == [] and not (os.path.exists(base + "/bin/pids") and any(map(alive, pids())))
listening_class = listening.__globals__["Listener"]
fresh = lambda: b["_adapter"](TEST_DISPLAY, phrase, seat())
# Wrong from the start: no scope, no URL, no browser.
def table(text):
    with open(mounts, "w") as f:
        f.write(text)
attempt(fresh(), "evidence-invalid", before=lambda: table(good.replace(" ro ", " rw ")))
attempt(fresh(), "prerequisite-unavailable", before=lambda: table(""))
assert asked == [] and urls == [] and not os.path.exists(base + "/bin/pids"), "refused before anything started"
table(good)
attempt(fresh(), None)
# Changed while the page loaded.
attempt(fresh(), "evidence-invalid", meanwhile=replace)
assert asked == [TEST_DISPLAY], "this one had started"
put_back()
attempt(fresh(), None)
# The same adapter serves a restart, so it compares with the first launch.
same = fresh()
attempt(same, None)
attempt(same, "evidence-invalid", before=replace)
assert asked == []
put_back()
attempt(same, "evidence-invalid")  # Too late: it has failed once.
attempt(b["make_adapter"](), None, before=lambda: table(""))  # Headless never asks.
assert untouched(), "nothing connected in any of these launches"
client = socket.socket(socket.AF_UNIX)
client.connect(socket_file)  # The control, on this test's own socket.
assert not untouched()
`);
});

test("closing the window ends the session through the normal stop", linux, (t) => {
  python(inMemory(t), windowed + String.raw`
private = given["memory"]
events = []
def agent(c):
    # It ends by itself later, so a close that goes unnoticed can't hang the test.
    until = time.monotonic() + 8
    c.own_child(lambda: None, lambda _: events.append("agent stopped"), lambda _: "agent stopped" in events or time.monotonic() > until)
    scope = c.published("browser").process
    def close():
        events.append("closed")
        os.kill(pids()[0], signal.SIGUSR2)
    threading.Timer(0.5, close).start()
    events.append(("running", scope, until))
    return ok(c)
def stop(c):
    (_, scope, until) = events[0]
    assert events[1:] == ["closed"] and time.monotonic() < until and scope.returncode == 0, events
    events.append("stop")
    return ok(c)
assert launch(agent, browser_phase=window, stop=stop) is None, "a normal end, not a refusal"
assert events[1:] == ["closed", "stop", "agent stopped"], events
assert os.listdir(private) == [] and not any(map(alive, pids()))
`);
});

test("each bad input refuses, and passes once only that is put right", linux, (t) => {
  python(setup(t), String.raw`
def refused(code, undo=lambda: None, **changes):
    refusal = launch(**changes)
    assert (refusal["phase"], refusal["code"], refusal["cleanup"]) == ("browser", code, "stopped"), (changes, refusal)
    undo()
    passes()
refused("evidence-invalid", browser=None)
good = checked(base + "/bin/browser")
for key in good:
    refused("evidence-invalid", browser={k: v for k, v in good.items() if k != key})
refused("evidence-invalid", browser=[good])
refused("evidence-invalid", browser=base + "/bin/browser.py")  # A script.
refused("evidence-invalid", browser={**good, "allowSelfOwned": False})  # It isn't root's.
# An update between preflight and this phase.
with open(good["path"], "a") as f:
    f.write("# updated\n")
refused("evidence-invalid", browser=good)  # The control checks the file afresh.
# In a directory the agent or this launch can write. Read-only for the agent is fine.
for place in ("scratch", "root", "captures", "bound", "private"):
    shutil.copy2(good["path"], base + "/" + place + "/browser")
    refused("evidence-invalid", lambda: os.unlink(base + "/" + place + "/browser"), browser=base + "/" + place + "/browser")
os.symlink(base + "/bin", base + "/bin-link")
refused("evidence-invalid", storePlan={**plan, "writableBinds": [base + "/bin-link"]})
check(launch(storePlan={**plan, "readOnlyBinds": [base + "/bin"]}), "agent", "prerequisite-unavailable")
refused("evidence-invalid", privatePath=...)
refused("evidence-invalid", storePlan=...)
for changes in (dict(browser="browser"), dict(browser=3), dict(privatePath="private"), dict(privatePath=None),
                dict(browser="/" + base + "/bin/browser"), dict(browser="/usr/.." + base + "/bin/browser"), dict(privatePath="/" + private), dict(privatePath=private + "/"), dict(privatePath=base + "/missing")):
    refused("evidence-invalid", **changes)
refused("prerequisite-unavailable", browser=base + "/bin/missing")
refused("prerequisite-unavailable", browser="/nonexistent/browser")
os.chmod(base + "/bin", 0o1777)  # Others could add a library beside it.
refused("evidence-invalid", lambda: os.chmod(base + "/bin", 0o700))
os.mkdir(base + "/hidden", 0)  # It can't be searched.
refused("prerequisite-unavailable", lambda: os.chmod(base + "/hidden", 0o700), browser=base + "/hidden/browser")
refused("prerequisite-unavailable", browser=base + "/hidden/browser")
refused("evidence-invalid", browser=base + "/bin/mode")  # Not executable.
os.chmod(private, 0o750)
refused("evidence-invalid", lambda: os.chmod(private, 0o700))
os.chmod(private, 0o500)  # Private, but nothing can be made in it, so nothing was.
refused("step-failed", lambda: os.chmod(private, 0o700))
os.symlink(private, base + "/link")
refused("evidence-invalid", privatePath=base + "/link")
for key in ("scratch", "project", "storeParent"):
    for path in (private, private + "/inner", base, "/", base + "/link"):  # Same, inside, around, and by symlink.
        refused("evidence-invalid", storePlan={**plan, key: path})
    refused("evidence-invalid", storePlan={k: v for k, v in plan.items() if k != key})
for binds in ([base + "/bound", private], [base], None, [3], ["bound"]):
    refused("evidence-invalid", storePlan={**plan, "writableBinds": binds})
refused("evidence-invalid", storePlan=None)
for binds in ([private], [base], [base + "/link"], None, ["bound"]):
    refused("evidence-invalid", storePlan={**plan, "readOnlyBinds": binds})
refused("evidence-invalid", storePlan={**plan, "otherBinds": []})
check(launch(storePlan={**plan, "agentHome": "fresh-tmpfs", "readOnlyBinds": ["/usr", base + "/bound"]}), "agent", "prerequisite-unavailable")
# The scope's Python must be root's. A copy works just as well, but this user could change it.
if os.geteuid() != 0:
    names = b["make_adapter"].__globals__
    shutil.copy2(os.path.realpath(names["_PYTHON"]), base + "/bin/python3")
    names["_PYTHON"], usual = base + "/bin/python3", names["_PYTHON"]
    refused("step-failed", lambda: names.update(_PYTHON=usual))
# The longest path that Chrome's socket allows, and one byte more.
limit = b["_MAX_PRIVATE"]
for length in (limit, limit + 1):
    long = base + "/" + "x" * (length - len(base) - 1)
    os.mkdir(long, 0o700)
    refusal = launch(privatePath=long)
    assert (refusal["phase"], refusal["code"]) == (("agent", "prerequisite-unavailable") if length == limit else ("browser", "evidence-invalid")), refusal
root = "/b-" + "x" * 8
assert limit + len(root + "/.org.chromium.Chromium.XXXXXX/SingletonSocket") == 107
`);
});

test("the profile goes in the privatePath of the real directories phase", linux, (t) => {
  python(setup(t), String.raw`
class Stage:
    def __init__(self, scratch, stage): pass
    def prepare(self): return True
    def close(self): pass
def preflight(c):
    c.publish({"schema": "strict-launcher-preflight/v1", "browser": checked(base + "/bin/browser"), "node": given["node"]})
    return ok(c)
made, seen = [], []
directories = runpy.run_path("lib/strict-launcher-directories.py")["make_directories"](store_parent=base + "/captures", project=base + "/root",
    scratch_parent=base, private_parent=base, check_history=lambda *a: None, stage_factory=Stage)
def noted(c):
    reply = directories(c)
    made.append(c.published("directories")["privatePath"])
    return reply
def real(c):
    fresh = made[-1]
    (name,) = os.listdir(fresh)
    seen.append(os.path.isfile(fresh + "/" + name + "/data/Default/Preferences"))
    return agent(c)
def run(end, cleanup):
    steps = {**{p: ok for p in m["PHASES"]}, "preflight": preflight, "directories": noted, "readiness": readiness, "listener": listener,
             "browser": b["make_adapter"](), "agent": end}
    check(m["rehearse_launcher"](steps, exit_seconds=3), "agent", "prerequisite-unavailable", cleanup)
run(real, "stopped")
assert seen == [True] and not os.path.exists(made[0]) and not [name for name in os.listdir(base) if name[:2] in ("s-", "p-")]
def lost(c):
    c.published("browser").process.kill()
    return agent(c)
run(lost, "unproven")
fresh = made[1]
assert os.listdir(fresh) and not [f for _, _, files in os.walk(fresh) for f in files], "kept without its URL file"
`);
});

test("a browser whose page never connects, or that exits, refuses and is cleared away", linux, (t) => {
  python(setup(t), String.raw`
for name, code in {"silent": "deadline-exceeded", "no view": "deadline-exceeded", "exits": "step-failed"}.items():
    mode(name)
    started = time.monotonic()
    check(launch(seconds=3), "browser", code)
    assert code == "step-failed" or time.monotonic() - started >= 3
    assert not any(map(alive, pids())) and os.listdir(private) == [], name
    mode("good")
    passes()
`);
});

test("losing the browser ends the launch", linux, (t) => {
  python(setup(t), String.raw`
def agent(c):
    os.kill(pids()[0], signal.SIGKILL)
    assert c.published("browser").process.returncode is None and ended(c.published("browser").process) == 0
    return ok(c)
steps = launch(agent)
assert (steps["phase"], steps["code"], steps["cleanup"]) == ("agent", "evidence-invalid", "stopped"), steps
assert not any(map(alive, pids())) and os.listdir(private) == []
`);
});

test("cleanup wakes a stopped scope, and forces one that stays stuck or is gone", linux, (t) => {
  python(setup(t), String.raw`
url_file = "/data/Default/Preferences"
def ignores_term(pid):
    (row,) = [row for row in open("/proc/%d/status" % pid) if row.startswith("SigIgn")]
    return bool(int(row.split()[1], 16) >> signal.SIGTERM - 1 & 1)
def refuse_after(act):
    def agent(c):
        assert os.path.isfile(profile() + url_file) and ignores_term(pids()[1])
        started.append(c.published("browser").process)
        act(started[-1])
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    return agent
started = []
def stopped(scope):
    scope.send_signal(signal.SIGSTOP)
    wait(lambda: open("/proc/%d/stat" % scope.pid).read().rpartition(")")[2].split()[0] == "T")
check(launch(refuse_after(stopped)), "agent", "prerequisite-unavailable")
assert os.listdir(private) == [] and not any(map(alive, pids())) and started[-1].returncode == 0

def forced(act, late):
    """Never called stopped. Every process and the URL are gone, and the rest of the profile stays."""
    check(launch(refuse_after(act), exit_seconds=3), "agent", "prerequisite-unavailable", "unproven")
    assert started[-1].returncode == -signal.SIGKILL
    left = [pid for pid in pids() + late() if alive(pid)]
    for pid in left:
        os.kill(pid, signal.SIGKILL)  # Started by this test.
    assert left == []
    assert os.listdir(profile()) == [], "only the directory stays, to show that the launch kept it"
    assert os.stat(profile()).st_mode & 0o777 == 0o500, "nothing that survived can write there again"
    shutil.rmtree(profile())
    passes()
def stuck(scope):
    """Stopped again as soon as anything wakes it."""
    stopped(scope)
    def hold():
        while scope.returncode is None:
            scope.send_signal(signal.SIGSTOP)
    threading.Thread(target=hold, daemon=True).start()
    os.kill(pids()[0], signal.SIGUSR1)  # The browser starts a helper that the scope can't report.
    wait(lambda: os.path.exists(base + "/bin/late"))
forced(stuck, lambda: [int(open(base + "/bin/late").read())])
def killed(scope):
    time.sleep(0.5)  # It reports new processes every 0.2 seconds.
    scope.kill()
    scope.wait(timeout=5)
    main, helper = pids()
    wait(lambda: not alive(main))
    assert alive(helper), "only the launcher can end it now"
forced(killed, list)
`);
});

test("a failure right after the scope or profile is made never leaves it unowned", linux, (t) => {
  python(setup(t), String.raw`
names, made = b["make_adapter"].__globals__, []
class Stuck:
    """The scope's end of the link, whose first close fails."""
    def __init__(self, end):
        self.fileno, self.end, self.failed = end.fileno, end, False
    def close(self):
        if not self.failed:
            self.failed = True
            raise OSError("close failed")
        self.end.close()
class Sockets:
    def __getattr__(self, name):
        return getattr(socket, name)
    def socketpair(self):
        ours, theirs = socket.socketpair()
        return ours, Stuck(theirs)
class Scope(b["_Scope"]):
    def started(self, process, *args):
        made.append(process)
        return super().started(process, *args)
names.update(socket=Sockets(), _Scope=Scope)
check(launch(), "browser", "step-failed")
(process,) = made
assert process.returncode == 0 and os.listdir(private) == []
names.update(socket=socket, _Scope=b["_Scope"])
passes()
class Profile(b["_Profile"]):
    def __init__(self, root):
        raise OSError("lstat failed")
names["_Profile"] = Profile
check(launch(), "browser", "step-failed", "unproven")
os.rmdir(profile())  # There, and reported as such.
names["_Profile"] = b["_Profile"]
passes()
`);
});

test("only processes under the scope are recorded, and a reused pid is not", linux, (t) => {
  python(setup(t), String.raw`
record = b["_record"]
inner = "import subprocess, sys; p = subprocess.Popen(['/bin/sleep', '60']); print(p.pid, flush=True); sys.stdin.read(); p.kill(); p.wait()"
start = lambda: subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", inner], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
scope, other = start(), start()
child, outside = int(scope.stdout.readline()), int(other.stdout.readline())
held = {}
assert len(record(scope.pid, held)) == 1 and list(held) == [child]
assert record(scope.pid, held) == [], "reported once"
real, asked = b["_parent"], []
def reused(times):
    """outside looks like a child of the scope for that many reads."""
    def parent(pid):
        if pid != outside:
            return real(pid)
        asked.append(pid)
        return scope.pid if len(asked) <= times else real(pid)
    return parent
for times, expected in ((1, {child}), (2, {child, outside})):
    asked.clear()
    record.__globals__["_parent"] = reused(times)
    held = {}
    record(scope.pid, held)
    assert set(held) == expected, (times, held)
# A held parent that has ended by the second look can't vouch for a child.
ended = b["_ended"]
for looks, expected in ((1, {child}), (9, {child, outside})):
    held = {child: os.pidfd_open(child)}
    parent_fd, asked = held[child], []
    def lost(pidfd):
        if pidfd != parent_fd:
            return ended(pidfd)
        asked.append(pidfd)
        return len(asked) > looks
    record.__globals__.update(_ended=lost, _parent=lambda pid: child if pid == outside else real(pid))
    record(scope.pid, held)
    assert set(held) == expected, (looks, held)
record.__globals__.update(_ended=ended, _parent=real)
for process in (scope, other):
    process.communicate()
record(scope.pid, held)
assert held == {}, "ended processes are dropped"
`);
});

test("cleanup never removes a directory it didn't make, and a scope that can't clear says so", linux, (t) => {
  python(setup(t), String.raw`
def agent(c):
    path = profile()
    os.rename(path, base + "/moved")
    os.makedirs(path + "/data/Default")
    open(path + "/data/Default/Preferences", "w").close()
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
check(launch(agent), "agent", "prerequisite-unavailable", "retained")
assert os.path.exists(profile() + "/data/Default/Preferences")
assert os.listdir(base + "/moved") == [], "the launch's own directory is emptied wherever it went"
shutil.rmtree(profile())
passes()
def swapped(c):  # An empty one could be removed by mistake.
    path = profile()
    os.rename(path, base + "/moved-too")
    os.mkdir(path)
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
check(launch(swapped), "agent", "prerequisite-unavailable", "retained")
os.rmdir(profile())
passes()
mode("exits")
code = """
import runpy, sys
b = runpy.run_path("lib/strict-launcher-browser.py")
b["_scope"].__globals__["_CLEAR_SECONDS"] = float(sys.argv[1])
sys.exit(b["_scope"](*sys.argv[2:]))
"""
for seconds, status in (("5", 0), ("-1", 1)):
    os.unlink(base + "/bin/pids")
    own = private + "/own"
    os.mkdir(own, 0o700)
    link, theirs = socket.socketpair()
    program, folder = os.open(base + "/bin/browser", os.O_RDONLY), b["_open_root"](own)
    scope = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "-c", code, seconds, str(program), str(folder), own], stdin=theirs, pass_fds=(program, folder))
    os.close(program)
    os.close(folder)
    link.sendall(b"headless http://127.0.0.1:1/#n=x\n")
    status_now = scope.wait(timeout=20)
    main, helper = pids()
    assert status_now == status and alive(helper) is os.path.lexists(own) is bool(status), (seconds, status_now)
    assert not os.path.lexists(own + "/data/Default/Preferences"), "the URL goes either way"
os.kill(helper, signal.SIGKILL)  # Started by this test.
`);
});

test("cleanup never follows a link, at any level", linux, (t) => {
  python(setup(t), String.raw`
def outside():
    """Laid out so that it matches whichever level links to it."""
    shutil.rmtree(base + "/outside", ignore_errors=True)
    for name in ("data/Default/Sessions", "Default/Sessions", "Sessions"):
        os.makedirs(base + "/outside/" + name)
    for folder, _, _ in os.walk(base + "/outside"):
        for name in ("Preferences", "History"):
            open(folder + "/" + name, "w").close()
everything = lambda: sorted(os.path.join(f, n) for f, d, names in os.walk(base + "/outside") for n in d + names)
for level in ("", "/data", "/data/Default", "/data/Default/Sessions", "/data/Default/Preferences"):
    for lost in (False, True):  # Cleared by the scope, or by the launcher.
        outside()
        before = everything()
        def agent(c):
            global path
            path = profile()
            if lost:
                c.published("browser").process.kill()
                wait(lambda: not alive(pids()[0]))
            os.rename(path + level, base + "/moved")
            os.symlink(base + "/outside", path + level)
            return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
        check(launch(agent, exit_seconds=3), "agent", "prerequisite-unavailable", "unproven" if lost else "stopped" if level else "retained")
        assert everything() == before and len(before) == 20, (level, lost)
        if not level:
            assert os.path.islink(path) and os.listdir(base + "/moved") == []
            os.unlink(path)
        elif lost:
            assert os.listdir(path) == [], level
            os.rmdir(path)
        moved = base + "/moved"
        shutil.rmtree(moved) if os.path.isdir(moved) else os.unlink(moved)
passes()
`);
});

test("the scope only ever touches the directory the launcher opened", linux, (t) => {
  python(setup(t), String.raw`
fill = lambda folder: (os.makedirs(folder + "/data/Default"), open(folder + "/data/Default/History", "w").close(), open(folder + "/keep", "w").close())
everything = lambda folder: sorted(os.path.join(f, n) for f, d, names in os.walk(folder) for n in d + names)
def scope(swap):
    """Run as the launcher does, with the profile already open, but swap its path first."""
    for name in ("parent", "elsewhere", "opened", "link"):
        if os.path.islink(base + "/" + name):
            os.unlink(base + "/" + name)
        else:
            shutil.rmtree(base + "/" + name, ignore_errors=True)
    if os.path.exists(base + "/bin/pids"):
        os.unlink(base + "/bin/pids")
    os.makedirs(base + "/parent/own", mode=0o700)
    os.symlink(base + "/parent", base + "/link")
    os.mkdir(base + "/elsewhere")
    fill(base + "/elsewhere/own")
    os.chmod(base + "/elsewhere/own", 0o751)
    root = base + "/link/own"
    program, folder = os.open(base + "/bin/browser", os.O_RDONLY), b["_open_root"](root)
    open(base + "/parent/own/old", "w").close()  # Shows that the opened one was emptied.
    link, theirs = socket.socketpair()
    process = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "-c", "import runpy, sys; b = runpy.run_path('lib/strict-launcher-browser.py'); sys.exit(b['_scope'](*sys.argv[1:]))",
                                str(program), str(folder), root], stdin=theirs, pass_fds=(program, folder))
    theirs.close()
    swap()  # It waits for the URL, so this comes before any file is touched.
    before = everything(base + "/elsewhere")
    link.sendall(b"headless http://127.0.0.1:1/#n=x\n")
    if swap is nothing:
        wait(lambda: os.path.exists(base + "/bin/pids"))
        link.shutdown(socket.SHUT_RDWR)  # Otherwise it ends by itself.
    assert process.wait(timeout=20) == 0
    link.close()
    left = os.listdir("/proc/self/fd/%d" % folder)
    os.close(program)
    os.close(folder)
    assert left == [], left
    return before
def nothing():
    pass
def folder_swapped():
    os.rename(base + "/parent/own", base + "/opened")
    os.rename(base + "/elsewhere/own", base + "/parent/own")
    os.symlink(base + "/parent/own", base + "/elsewhere/own")
def parent_swapped():
    os.unlink(base + "/link")
    os.symlink(base + "/elsewhere", base + "/link")
mode("silent")
scope(nothing)
assert os.listdir(base + "/parent") == [], "the control: it starts the browser, then removes the profile"
for swap, other in ((folder_swapped, "/parent/own"), (parent_swapped, "/elsewhere/own")):
    before = scope(swap)
    assert everything(base + "/elsewhere") == before
    assert everything(base + other) == [base + other + name for name in ("/data", "/data/Default", "/data/Default/History", "/keep")], swap.__name__
    assert os.stat(base + other).st_mode & 0o777 == 0o751, "not even its mode changes"
    assert not os.path.exists(base + "/bin/pids"), "no browser on another directory"
# The launcher never opens a link as the profile.
try:
    b["_open_root"](base + "/link")
except OSError:
    pass
else:
    raise AssertionError("followed")
os.close(b["_open_root"](os.path.realpath(base + "/link")))
`);
});

test("the operator learns that the URL may remain, and only when it may", linux, (t) => {
  python(setup(t), String.raw`
def blocked(lost):
    def agent(c):
        global stuck
        stuck = profile() + "/data/Default/stuck"
        os.mkdir(stuck)
        open(stuck + "/file", "w").close()
        os.chmod(stuck, 0o500)  # Its file can't be removed.
        if lost:
            c.published("browser").process.kill()
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    return agent
for lost, cleanup in ((False, "retained"), (True, "unproven")):
    refusal = launch(blocked(lost), exit_seconds=3)
    check(refusal, "agent", "prerequisite-unavailable", cleanup, reviewUrl="may-remain")
    left = [f for _, _, files in os.walk(private) for f in files]
    assert left == ["file"], "one that stays doesn't save the others"
    plain = {k: v for k, v in refusal.items() if k != "reviewUrl"}
    for nodes in ([given["node"]], []):
        text, usual = m["_render"](refusal, nodes), m["_render"](plain, nodes)
        assert text == usual + "\n" + m["_URL_REMAINS"] and "review address" not in usual, text
    os.chmod(profile(), 0o700)
    os.chmod(stuck, 0o700)
    shutil.rmtree(profile())
    passes()
# One more try after teardown is enough, as when the stop ran out of time.
forget, calls = b["_Profile"].forget, []
def late(self):
    calls.append(1)
    if len(calls) == 1:
        raise OSError("cut short")
    return forget(self)
b["_Profile"].forget = late
def agent(c):
    c.published("browser").process.kill()
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
check(launch(agent, exit_seconds=3), "agent", "prerequisite-unavailable", "unproven")
assert len(calls) == 2 and os.listdir(profile()) == []
shutil.rmtree(profile())
for answer in (None, 1):  # Only exactly True says that nothing is left.
    b["_Profile"].forget = lambda self: forget(self) and answer
    check(launch(), "agent", "prerequisite-unavailable", reviewUrl="may-remain")
def fails(self):
    raise OSError("every time")
b["_Profile"].forget = fails
check(launch(), "agent", "prerequisite-unavailable", reviewUrl="may-remain")
b["_Profile"].forget = forget
passes()
`);
});

test("a process that outlives cleanup can't write the profile again", linux, (t) => {
  python(setup(t), String.raw`
own = private + "/own"
os.mkdir(own, 0o700)
os.makedirs(own + "/data/Default")
code = """
import os, sys, time
os.chdir(sys.argv[1] + "/data/Default")
print(flush=True)
while True:
    for path in ("History", sys.argv[1] + "/data/Default/History", sys.argv[1] + "/History"):
        try:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            open(path, "w").close()
        except OSError:
            pass
    time.sleep(0.001)  # Without it, on a busy disk, it now and then wins every round for 5 seconds.
"""
writer = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", code, own], stdout=subprocess.PIPE)
try:
    writer.stdout.readline()
    wait(lambda: os.path.exists(own + "/History"))
    folder = b["_open_root"](own)
    b["_forget"].__globals__["_EMPTY_SECONDS"] = 5
    assert b["_forget"](folder) is True
    time.sleep(0.3)
    assert writer.poll() is None and os.listdir(own) == []
    os.chmod(own, 0o700)  # The control: it was still trying.
    wait(lambda: os.listdir(own))
finally:
    writer.kill()
    writer.wait()
`);
});

test("cleanup looks again when its first look finds a file, and gives up only when time is out", linux, (t) => {
  python(setup(t), String.raw`
own = private + "/own"
os.mkdir(own, 0o700)
folder, real, locks, late = b["_open_root"](own), os.fchmod, [], 1
def fchmod(fd, mode):
    if mode == 0o500:  # Emptied, and about to be locked: here a survivor can still write.
        locks.append(fd)
        if len(locks) <= late:
            open(own + "/History", "w").close()
    real(fd, mode)
os.fchmod = fchmod
b["_forget"].__globals__["_EMPTY_SECONDS"] = 60
assert b["_forget"](folder) is True and len(locks) == 2 and os.listdir(own) == [], locks
late, b["_forget"].__globals__["_EMPTY_SECONDS"] = 1000, 0.05
assert b["_forget"](folder) is False and os.listdir(own) == ["History"]
os.chmod(own, 0o700)  # So that the test can remove it.
`);
});

test("a killed launcher leaves no browser or helper running", linux, async (t) => {
  const given = setup(t);
  const child = spawn("/usr/bin/python3", args(given, String.raw`
def agent(c):
    print(json.dumps([c.published("browser").process.pid, *pids()]), flush=True)
    time.sleep(60)
m["rehearse_launcher"].__globals__["_DEADLINES"]["agent"] = 60
launch(agent)`), { cwd: ROOT, env: {}, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const started = JSON.parse(String((await once(child.stdout, "data"))[0]));
  const running = () => started.filter((pid) => { try { return !/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } });
  assert.equal(running().length, 3);
  child.kill("SIGKILL");
  await once(child, "exit");
  const deadline = performance.now() + 8000;
  let left;
  while ((left = running()).length && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  for (const pid of left) process.kill(pid, "SIGKILL"); // started by this test
  assert.deepEqual(left, []);
  while (fs.readdirSync(path.join(given.base, "private")).length && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fs.readdirSync(path.join(given.base, "private")), [], "the URL file is gone too");
});
