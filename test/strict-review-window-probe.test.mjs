// #231: the review-window live probe's own logic, offline. No display, Xvfb or browser:
// a stand-in server (test/fixtures/fake-x-server.py) on an abstract socket named after a
// temporary folder. DISPLAY and WAYLAND_DISPLAY stay unset in every child.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROBE = path.join(ROOT, "test/live/strict-review-window-probe.py");
const FAKE = path.join(ROOT, "test/fixtures/fake-x-server.py");
const linux = { skip: process.platform !== "linux" && "Linux only" };
const ENV = { PATH: "/usr/bin:/bin" };

// The probe's functions in /usr/bin/python3 -I -S -B. The code prints one JSON value.
function py(code, data = {}) {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `
import json, os, runpy, socket, struct, sys, time
P = runpy.run_path(${JSON.stringify(PROBE)})
D = json.loads(sys.stdin.read())
${code}`], { input: JSON.stringify(data), encoding: "utf8", env: ENV, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// A folder that stands in for /tmp, with the fake server installed as its Xvfb.
const SHM = new Map();
// Both folders a run removes: the profile's on tmpfs and the stores' on disk.
const removed = dir => !fs.existsSync(path.join(SHM.get(dir), "base")) && !fs.existsSync(path.join(dir, "stores"));
function folder(t, { windows, mode } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "window-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["bin", "base", "stores", ".X11-unix"]) fs.mkdirSync(path.join(dir, name), { mode: 0o700 });
  // As live: the profile's folder on tmpfs, the stores' on disk (<dir>/stores).
  const shm = fs.mkdtempSync("/dev/shm/window-probe-");
  t.after(() => fs.rmSync(shm, { recursive: true, force: true }));
  fs.mkdirSync(path.join(shm, "base"), { mode: 0o700 });
  SHM.set(dir, shm);
  fs.copyFileSync(FAKE, path.join(dir, "bin/Xvfb"));
  fs.chmodSync(path.join(dir, "bin/Xvfb"), 0o700);
  if (windows) fs.writeFileSync(path.join(dir, "windows.json"), JSON.stringify(windows));
  if (mode) fs.writeFileSync(path.join(dir, "mode"), mode);
  return dir;
}
const requests = dir => fs.existsSync(path.join(dir, "requests.jsonl"))
  ? fs.readFileSync(path.join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Starts the fake through PrivateX, runs `code` with `x` and `display`, then stops it.
const START = `
X = P["PrivateX"](D["dir"] + "/base", xvfb=D["dir"] + "/bin/Xvfb", tmp=D["dir"], numbers=lambda: 321)
out = {}
try:
    out["display"] = X.start()
    out["pid"] = X.server.pid
    x = X.x
`;
const STOP = `
finally:
    X.stop()
out["running"] = X.server.poll() is None
print(json.dumps(out))
`;

test("refuses to run off Linux, with a display set, on WSL, or without Xvfb or Chrome", linux, t => {
  const dir = folder(t);
  fs.writeFileSync(path.join(dir, "release"), "6.8.0-generic\n");
  fs.writeFileSync(path.join(dir, "wsl-release"), "6.6.87.2-microsoft-standard-WSL2\n");
  fs.writeFileSync(path.join(dir, "marker"), "");
  const got = py(`
base = dict(platform="linux", markers=(D["dir"] + "/absent",), release=D["dir"] + "/release", xvfb=D["dir"] + "/bin/Xvfb", chrome="/c")
cases = {"control": ({}, {}), "platform": ({}, dict(platform="win32")), "display": ({"DISPLAY": ":test-only"}, {}),
         "wayland": ({"WAYLAND_DISPLAY": "w"}, {}), "marker": ({}, dict(markers=(D["dir"] + "/marker",))),
         "release": ({}, dict(release=D["dir"] + "/wsl-release")), "unreadable": ({}, dict(release=D["dir"] + "/none")),
         "xvfb": ({}, dict(xvfb=D["dir"] + "/none")), "chrome": ({}, dict(chrome=None))}
print(json.dumps({k: P["refusal"](env, **{**base, **change}) for k, (env, change) in cases.items()}))
`, { dir });
  assert.deepEqual(got, {
    control: null, platform: "not Linux", display: "unset DISPLAY and WAYLAND_DISPLAY",
    wayland: "unset DISPLAY and WAYLAND_DISPLAY", marker: "WSL: run this in the live CI job",
    release: "WSL: run this in the live CI job", unreadable: "kernel release unreadable",
    xvfb: `no ${dir}/none`, chrome: "no Chrome",
  });
});

test("the real WSL markers are in the list, and the probe exits 2 with a display set", linux, () => {
  const got = py(`print(json.dumps([P["WSL_MARKERS"], P["FIRST"], P["LAST"]]))`);
  assert.deepEqual(got, [["/mnt/wslg", "/run/WSL", "/proc/sys/fs/binfmt_misc/WSLInterop"], 100, 999]);
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", PROBE, process.execPath],
    { env: { ...ENV, DISPLAY: ":test-only" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 2, run.stderr);
  assert.equal(JSON.parse(run.stdout).result, "unsupported");
});

test("a display number is free only without a lock, a socket file or an abstract socket", linux, t => {
  const dir = folder(t);
  const got = py(`
header = b"Num       RefCount Protocol Flags    Type St Inode Path\\n"
row = lambda path: b"0000000000000000: 00000002 00000000 00010000 0001 01 4242 " + path + b"\\n"
free = lambda n, table=header: P["slot_free"](n, D["dir"], table)
out = {"free": free(321), "zero": free(0), "high": free(1000)}
out["abstract"] = free(321, header + row(("@" + D["dir"] + "/.X11-unix/X321").encode()))
out["otherAbstract"] = free(321, header + row(("@" + D["dir"] + "/.X11-unix/X3210").encode()) + row(b"@/tmp/.X11-unix/X321"))
out["file"] = free(321, header + row((D["dir"] + "/.X11-unix/X321").encode()))
open(D["dir"] + "/.X321-lock", "w").close()
out["lock"] = free(321)
os.unlink(D["dir"] + "/.X321-lock")
try:
    free(321, b"not a table\\n")
except ValueError:
    out["badTable"] = "refused"
os.mkdir(D["dir"] + "/.X11-unix/X321")
out["socketFile"] = free(321)
print(json.dumps(out))
`, { dir });
  assert.deepEqual(got, { free: true, zero: false, high: false, abstract: false, otherAbstract: true, file: false,
    lock: false, socketFile: false, badTable: "refused" });
});

test("the authority record has Xvfb's layout", linux, () => {
  const got = py(`
entry = P["authority_entry"](321, bytes(range(16)))
host = socket.gethostname().encode()
expected = struct.pack(">HH", 256, len(host)) + host + b"\\0\\x03321\\0\\x12MIT-MAGIC-COOKIE-1\\0\\x10" + bytes(range(16))
print(json.dumps(entry == expected))
`);
  assert.equal(got, true);
});

test("the one-window rule needs one shown window, made by the browser, with the page's title", linux, () => {
  const got = py(`
T = P["TITLE"]
w = lambda **k: {"id": 1, "shown": True, "override": False, "owner": 10, "claims": 10, "title": T + " - Chrome", **k}
rule = lambda windows: P["review_window"](windows, {10, 11})[0]
print(json.dumps({"one": rule([w(), w(id=2, shown=False, owner=99)]), "none": rule([w(shown=False)]),
  "two": rule([w(), w(id=2, owner=11)]), "claimsOnly": rule([w(owner=99, claims=10)]), "unknownMaker": rule([w(owner=None)]),
  "title": rule([w(title="Skeleton decision")]), "empty": rule([])}))
`);
  assert.deepEqual(got, { one: "one", none: "no-window", two: "more-than-one-window", claimsOnly: "not-the-browser",
    unknownMaker: "not-the-browser", title: "other-title", empty: "no-window" });
});

test("its own server: started, proven by peer pid, let this user in, and stopped with its lock", linux, t => {
  const windows = { "0x200": { shown: true, owner: 4242, properties: { _NET_WM_PID: 4242, _NET_WM_NAME: "Skeleton decision (prototype)" } },
    "0x201": { shown: false, owner: 4242, properties: {} } };
  const dir = folder(t, { windows });
  const got = py(START + `
    out["inventory"] = P["inventory"](x, X.resource)
    out["seat"] = P["OwnSeat"](X).check()
    fake = x.look_alike(P["TITLE"], 4242)
    out["withFake"] = [w for w in P["inventory"](x, X.resource) if w["id"] == fake]
    x.close_window(0x200)
    x.destroy(fake)
    out["afterDestroy"] = [w["id"] for w in P["inventory"](x, X.resource)]
    out["lockWhileRunning"] = os.path.exists(D["dir"] + "/.X321-lock")
    out["user"] = P["_user"]()
` + STOP, { dir });
  assert.equal(got.display, ":321");
  assert.equal(got.running, false);
  assert.equal(alive(got.pid), false);
  assert.equal(got.seat, null);
  assert.equal(got.lockWhileRunning, true);
  assert.equal(fs.existsSync(path.join(dir, ".X321-lock")), false);
  assert.deepEqual(got.inventory, [
    { id: 0x200, shown: true, override: false, owner: 4242, claims: 4242, title: "Skeleton decision (prototype)" },
    { id: 0x201, shown: false, override: false, owner: 4242, claims: null, title: "" }]);
  // The look-alike claims the browser's pid. The server records the probe as its maker.
  assert.equal(got.withFake.length, 1);
  assert.equal(got.withFake[0].claims, 4242);
  assert.equal(got.withFake[0].title, "Skeleton decision (prototype)");
  assert.notEqual(got.withFake[0].owner, 4242);
  assert.deepEqual(got.afterDestroy, [0x200, 0x201]);
  const sent = requests(dir);
  const hosts = sent.find(r => r.opcode === 109);
  assert.equal(Buffer.from(hosts.body, "hex").subarray(4, 14 + got.user.length).toString("latin1"), `localuser\0${got.user}`);
  assert.equal(Buffer.from(hosts.body, "hex")[0], 5); // ServerInterpreted
  const event = Buffer.from(sent.find(r => r.opcode === 25).body, "hex");
  assert.equal(event.readUInt32LE(0), 0x200); // Sent to the window,
  assert.equal(event.readUInt32LE(4), 0); // with no event mask: to the client that made it.
  assert.equal(event[8], 33); // ClientMessage,
  assert.equal(event[9], 32); // format 32, WM_PROTOCOLS with WM_DELETE_WINDOW.
  const atoms = sent.filter(r => r.opcode === 16).map(r => Buffer.from(r.body, "hex"));
  assert.ok(atoms.some(a => a.subarray(4, 4 + a.readUInt16LE(0)).toString() === "WM_DELETE_WINDOW"));
  // Every request came from the probe's one connection.
  assert.equal(new Set(sent.map(r => r.peer)).size, 1);
});

test("a wrong cookie, a lock naming another pid, or a socket the server doesn't hold refuses", linux, t => {
  for (const [mode, reason] of [["wrong-lock", "the probe's Xvfb did not start"], ["other-holder", "the probe's Xvfb did not start"],
    ["old-resource", "Xvfb has no X-Resource 1.2, so a window's maker can't be told"]]) {
    const dir = folder(t, { mode });
    const started = Date.now();
    const got = py(`
X = P["PrivateX"](D["dir"] + "/base", xvfb=D["dir"] + "/bin/Xvfb", tmp=D["dir"], numbers=lambda: 321)
out = {}
try:
    X.start()
except P["Refused"] as error:
    out["refused"] = str(error)
finally:
    out["pid"] = X.server.pid if X.server else None
    X.stop()
print(json.dumps(out))
`, { dir });
    assert.equal(got.refused, reason, mode);
    assert.equal(alive(got.pid), false, mode);
    assert.ok(Date.now() - started < 30_000);
  }
  // The control and the cookie: the same server, its authority file changed after start.
  const dir = folder(t);
  const got = py(`
X = P["PrivateX"](D["dir"] + "/base", xvfb=D["dir"] + "/bin/Xvfb", tmp=D["dir"], numbers=lambda: 321)
out = {}
try:
    out["display"] = X.start()
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect("\\0" + D["dir"] + "/.X11-unix/X321")
    try:
        P["XClient"](sock, b"x" * 16)
    except P["Refused"] as error:
        out["wrongCookie"] = str(error)
finally:
    X.stop()
print(json.dumps(out))
`, { dir });
  assert.deepEqual(got, { display: ":321", wrongCookie: "the display refused the probe's cookie" });
});

test("after a kill it removes only the lock its own server made", linux, t => {
  const dir = folder(t);
  const got = py(START + `
    X.kill()
    out["lockLeft"] = os.path.exists(D["dir"] + "/.X321-lock")
` + STOP, { dir });
  assert.equal(got.lockLeft, true); // SIGKILL: the server couldn't remove it,
  assert.equal(fs.existsSync(path.join(dir, ".X321-lock")), false); // so stop() did.
  const other = folder(t);
  const kept = py(START + `
    X.kill()
    os.unlink(D["dir"] + "/.X321-lock")
    with open(D["dir"] + "/.X321-lock", "w") as f:
        f.write("someone else\\n")  # Another file in its place.
` + STOP, { dir: other });
  assert.equal(kept.running, false);
  assert.equal(fs.readFileSync(path.join(other, ".X321-lock"), "utf8"), "someone else\n");
});

test("the profile goes on the first tmpfs base, and none refuses", linux, t => {
  const dir = folder(t);
  fs.mkdirSync(path.join(dir, "mem"));
  fs.mkdirSync(path.join(dir, "disk"));
  const got = py(`
mem = D["dir"] + "/mem"
on = lambda fd: os.path.samestat(os.fstat(fd), os.stat(mem))
# A test folder's paths are longer than a real base's: the real limit is checked below.
made = P["tmpfs_base"]((D["dir"] + "/absent", D["dir"] + "/disk", mem), on, 4096)
out = {"parent": os.path.dirname(made), "mode": oct(os.stat(made).st_mode & 0o777)}
try:
    P["tmpfs_base"]((D["dir"] + "/disk",), on, 4096)
except P["Refused"] as error:
    out["none"] = str(error)
# A base whose profile path would be too long is skipped, and leaves nothing.
need = len(os.fsencode(made + "/%d/private" % P["LAUNCHES"]))
out["fits"] = os.path.dirname(P["tmpfs_base"]((mem,), on, need)) == mem
try:
    P["tmpfs_base"]((mem,), on, need - 1)
except P["Refused"] as error:
    out["tooLong"] = str(error)
out["left"] = len(os.listdir(mem))
# The stores' folder: the first ext4 base, and none refuses. The real check knows /dev/shm isn't.
disk = P["disk_base"]((D["dir"] + "/absent", mem, D["dir"] + "/disk"), lambda fd: not on(fd))
out["stores"] = [os.path.dirname(disk), oct(os.stat(disk).st_mode & 0o777)]
try:
    P["disk_base"]((mem,), lambda fd: not on(fd))
except P["Refused"] as error:
    out["noDisk"] = str(error)
shm = os.open("/dev/shm", os.O_RDONLY | os.O_DIRECTORY)
out["shmIsExt4"] = P["_on_ext4"](shm)
os.close(shm)
# The real limit, and the real bases with this user's id: the longest launch's profile fits.
B = runpy.run_path(D["root"] + "/lib/strict-launcher-browser.py")
out["limit"] = B["_MAX_PRIVATE"]
out["longest"] = max(len(os.fsencode(b + "/skel-window-12345678/%d/private" % P["LAUNCHES"])) for b in P["TMPFS_BASES"])
print(json.dumps(out))
`, { dir, root: ROOT });
  assert.equal(got.parent, path.join(dir, "mem"));
  assert.equal(got.mode, "0o700");
  assert.equal(got.none, "no tmpfs for the profile, or its path is too long");
  assert.equal(got.fits, true);
  assert.deepEqual(got.stores, [path.join(dir, "disk"), "0o700"]);
  assert.equal(got.noDisk, "no ext4 folder for the stores");
  assert.equal(got.shmIsExt4, false);
  assert.equal(got.tooLong, "no tmpfs for the profile, or its path is too long");
  assert.equal(got.left, 2, "the two folders that fit stay; the one too long is removed");
  assert.ok(got.longest <= got.limit, `${got.longest} > ${got.limit}`);
});

// The probe's five launches, with the browser phase and Chrome replaced: a "scope" process
// whose child makes one window on the fake display, the way Chrome would, and exits when its
// connection ends. Shows the scenario code itself runs and judges as intended.
const DRY = String.raw`
import select, signal, subprocess, tempfile, types
BP0 = runpy.run_path(D["root"] + "/test/live/strict-launcher-browser-probe.py")
CHROME = """
import os, runpy, socket, sys
P = runpy.run_path(sys.argv[1])
number, tmp, auth, count = sys.argv[2:6]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect("\\0%s/.X11-unix/X%s" % (tmp, number))
x = P["XClient"](s, open(auth, "rb").read()[-16:])
for _ in range(int(count)):
    x.look_alike(P["TITLE"] + " - Chromium", os.getpid())
    __import__("time").sleep(0.5)
print("ready", flush=True)  # The server has answered for every window.
while s.recv(1):
    pass
"""
# Like Chrome's crash handler: a second direct child of the scope without --type=, which
# makes no window. Only the window's maker is the browser.
SCOPE = ("import subprocess, sys; h = subprocess.Popen(['/usr/bin/python3', '-I', '-S', '-B', '-c', 'import time; time.sleep(60)']); "
         "subprocess.run(['/usr/bin/python3', '-I', '-S', '-B', '-c', *sys.argv[1:]]); h.kill(); h.wait()")

B0 = runpy.run_path(D["root"] + "/lib/strict-launcher-browser.py")

class Probe:
    """As strict as the real one (test/live/strict-launcher-browser-probe.py) about what it is
    given: it makes private/ and scratch/ in a folder that must exist, CAPTURE's project/ the
    same way, the same plan, and the real phase's check of the private path and its length."""
    def __init__(self, base, node, chrome):
        assert os.path.isabs(node) and os.path.isabs(chrome), (node, chrome)
        on = os.open(base, os.O_RDONLY | os.O_DIRECTORY)  # A missing folder fails here, as in the real one.
        try:
            if not P["_on_ext4"](on):  # CAPTURE's capture store refuses anything but ext4.
                raise subprocess.CalledProcessError(1, [node, "--input-type=module"])
        finally:
            os.close(on)
        self.base, self.node, self.chrome, self.private = base, node, chrome, base + "/private"
        for name in ("private", "scratch"):
            os.mkdir(f"{base}/{name}", 0o700)
        self.log = base + "/requests"
        open(self.log, "a").close()
        os.mkdir(base + "/project", 0o700)  # As CAPTURE does, not recursively.
        self.plan = {"scratch": base + "/scratch", "project": base + "/project", "storeParent": base + "/captures",
                     "writableBinds": (base + "/scratch",)}
    def run(self, adapter, agent=None):
        runs.append(1)
        if D.get("crash") and len(runs) == 1:
            raise RuntimeError("a bug in the probe, http://127.0.0.1:1/#n=madeUpSecretValue")
        if not B0["_private"](self.private, self.plan):  # As the real phase checks it.
            return {"phase": "browser", "ok": False, "code": "evidence-invalid"}
        profile = tempfile.mkdtemp(prefix="b-", dir=self.private)  # As _Profile is made, and removed.
        if D.get("signal") == "during" and len(runs) == 1:
            # As the launcher does: its own handler takes the signal, and the launch ends.
            number = getattr(signal, D.get("sig", "SIGTERM"))
            previous = signal.signal(number, lambda *_: None)
            os.kill(os.getpid(), number)
            signal.signal(number, previous)
        server = adapter.display
        scope = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "-c", SCOPE, CHROME, D["probe"],
                                  str(server.number), server.tmp, server.authority, str(D["windows"])],
                                 stdout=subprocess.PIPE)
        context = types.SimpleNamespace(phase="agent", published=lambda name: types.SimpleNamespace(process=scope))
        try:
            # The probe may look at once, so all the windows are there first: between the
            # first and the second it would rightly answer "one".
            assert select.select([scope.stdout], [], [], 10)[0] and scope.stdout.readline() == b"ready\\n"
            return {**agent(context), "cleanup": "stopped"}
        finally:
            scope.stdout.close()
            os.rmdir(profile)
            for pid in BP0["family"](scope.pid) - {scope.pid}:
                os.kill(pid, signal.SIGKILL)
            scope.kill()
            scope.wait()
            if D.get("signal") == "between" and len(runs) == 1:
                os.kill(os.getpid(), getattr(signal, D.get("sig", "SIGTERM")))  # Outside the launcher, once it has returned.

made, runs = [], []
BASE, DISK = D["shm"] + "/base", D["dir"] + "/stores"
def display(base):
    made.append(P["PrivateX"](base, xvfb=D["dir"] + "/bin/Xvfb", tmp=D["dir"]))
    return made[-1]
BP = {"Probe": Probe, "family": BP0["family"], "processes": BP0["processes"], "read": BP0["read"]}
phase = {"_adapter": lambda name, phrase, seat: types.SimpleNamespace(display=seat.display, phrase=phrase)}
if D.get("popenSignal"):
    # The first Popen is the display's server: signal the probe right after the fork.
    real, calls = subprocess.Popen, []
    def popen(*args, **kwargs):
        if D.get("ignoreTerm") and not calls:
            given = kwargs["preexec_fn"]
            def preexec():
                given()
                signal.signal(signal.SIGTERM, signal.SIG_IGN)  # Right after the fork: terminate() does nothing.
            kwargs["preexec_fn"] = preexec
        child = real(*args, **kwargs)
        if not calls:
            calls.append(child.pid)
            os.kill(os.getpid(), getattr(signal, D["popenSignal"]))
        return child
    subprocess.Popen = popen
if D.get("report"):
    code = P["run_probe"](lambda signals, progress: P["scenarios"]("/node", "/chrome", BASE, BP, disk=DISK,
        browser_phase=phase, make_display=display, signals=signals, progress=progress), (BASE, DISK), {})
    with open(D["dir"] + "/runs", "w") as f:
        json.dump({"code": code, "runs": len(runs), "servers": [m.server.pid for m in made if m.server]}, f)
    sys.exit(0)
out, checks = P["scenarios"]("/node", "/chrome", BASE, BP, disk=DISK, browser_phase=phase, make_display=display)
print(json.dumps({"checks": checks, "servers": [m.server.pid for m in made], "rules": {k: v.get("rule") for k, v in out.items() if type(v) is dict}}))
`;

// The whole run as main() does it: report on stdout, exit code and runs in <dir>/runs.
function report(data) {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `
import json, os, runpy, socket, struct, sys, time
P = runpy.run_path(${JSON.stringify(PROBE)})
D = json.loads(sys.stdin.read())
${DRY}`], { input: JSON.stringify({ root: ROOT, probe: PROBE, windows: 1, report: true, shm: SHM.get(data.dir), ...data }), encoding: "utf8",
    env: ENV, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return { ...result, ...JSON.parse(fs.readFileSync(path.join(data.dir, "runs"), "utf8")), report: JSON.parse(result.stdout) };
}
// Processes whose command line names the folder: its servers and stand-in browsers.
const running = dir => fs.readdirSync("/proc").filter(n => /^\d+$/.test(n)).filter(n => {
  try { return fs.readFileSync(`/proc/${n}/cmdline`).includes(dir); } catch { return false; }
});

test("dry run: every scenario passes with one window, and the rule refuses two", linux, t => {
  const dir = folder(t);
  const good = py(DRY, { dir, shm: SHM.get(dir), root: ROOT, probe: PROBE, windows: 1 });
  assert.deepEqual(Object.entries(good.checks).filter(([, ok]) => ok !== true), []);
  assert.equal(Object.keys(good.checks).length, 13);
  for (const pid of good.servers) assert.equal(alive(pid), false);
  // The control: Chrome showing two windows fails the one-window checks, and only those.
  const second = folder(t);
  const two = py(DRY, { dir: second, shm: SHM.get(second), root: ROOT, probe: PROBE, windows: 2 });
  assert.deepEqual(two.rules, { opens: "more-than-one-window", closed: "more-than-one-window", crashed: "more-than-one-window",
    second: "more-than-one-window", displayLost: "more-than-one-window" });
  assert.equal(two.checks["one window, made by the browser, with the page's title"], false);
  for (const pid of two.servers) assert.equal(alive(pid), false);
  assert.deepEqual(fs.readdirSync(path.join(os.tmpdir())).filter(n => n.startsWith(".X321")), []);
});

test("a stop signal between or during launches ends the run after that launch, and leaves nothing", linux, t => {
  for (const [when, sig] of [["between", "SIGTERM"], ["during", "SIGTERM"], ["between", "SIGHUP"], ["during", "SIGHUP"]]) {
    const dir = folder(t);
    const got = report({ dir, signal: when, sig });
    assert.equal(got.code, 1, when);
    assert.deepEqual(got.report, { result: "interrupted" }, when);
    assert.equal(got.runs, 1, `${when}: no launch after the signal`);
    for (const pid of got.servers) assert.equal(alive(pid), false, when);
    assert.deepEqual(running(dir), [], when);
    assert.deepEqual(fs.readdirSync(dir).filter(n => /^\.X\d+-lock$/.test(n)), [], when);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".X11-unix")), [], when);
    assert.ok(removed(dir), `${when}: the folders, one with the cookie, are gone`);
  }
});

test("no window title reaches the output, even one holding a review secret", linux, t => {
  const secret = "#n=madeUpSecretValue0123456789abcdefghijklmn";
  const windows = { "0x300": { shown: true, owner: 4242, properties: { _NET_WM_PID: 4242,
    _NET_WM_NAME: `127.0.0.1:1234/${secret}`, WM_NAME: `127.0.0.1:1234/${secret}` } } };
  const dir = folder(t, { windows });
  const got = report({ dir });
  assert.equal(got.code, 1);
  assert.equal(got.report.result, "failed");
  assert.equal(got.report.checks["nothing is shown before the launch"], false);
  assert.equal(got.stdout.includes("madeUpSecretValue") || got.stderr.includes("madeUpSecretValue"), false);
  assert.equal(got.stdout.includes("titleMatches"), true, "the windows are reported, without their titles");
});

test("a refusal after the first launch is a failure, not an exit 2", linux, t => {
  const dir = folder(t);
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `
import json, os, runpy, sys
P = runpy.run_path(${JSON.stringify(PROBE)})
codes = []
for launched in (False, True):
    base = sys.argv[1] + "/base-" + str(launched)
    os.mkdir(base)
    def run(signals, progress, launched=launched):
        progress["launched"] = launched
        raise P["Refused"]("the display hung up")
    codes.append(P["run_probe"](run, base, {}))
    codes.append(os.path.exists(base))
open(sys.argv[1] + "/codes", "w").write(json.dumps(codes))
`, dir], { encoding: "utf8", env: ENV, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "codes"), "utf8")), [2, false, 1, false]);
  const [before, after] = result.stdout.trim().split("\n").map(line => JSON.parse(line).result);
  assert.deepEqual([before, after], ["unsupported", "failed"]);
});

test("a stop signal right after the display server's fork still stops it and leaves nothing", linux, t => {
  for (const sig of ["SIGTERM", "SIGHUP"]) {
    const dir = folder(t);
    const got = report({ dir, popenSignal: sig });
    assert.equal(got.code, 1, sig);
    assert.deepEqual(got.report, { result: "interrupted" }, sig);
    assert.equal(got.runs, 0, `${sig}: no launch began`);
    assert.equal(got.servers.length, 1, `${sig}: the server was recorded`);
    for (const pid of got.servers) assert.equal(alive(pid), false, sig);
    assert.deepEqual(running(dir), [], sig);
    assert.deepEqual(fs.readdirSync(dir).filter(n => /^\.X\d+-lock$/.test(n)), [], sig);
    assert.ok(removed(dir), sig);
  }
});

test("a stop before its lock was recorded removes that lock only if it names the server", linux, t => {
  // The server ignores SIGTERM from the fork on, so only the kill ends it and its lock stays.
  const ours = folder(t, { mode: "ignore-term" });
  const got = report({ dir: ours, popenSignal: "SIGTERM", ignoreTerm: true });
  assert.deepEqual(got.report, { result: "interrupted" });
  for (const pid of got.servers) assert.equal(alive(pid), false);
  assert.deepEqual(fs.readdirSync(ours).filter(n => /^\.X\d+-lock$/.test(n)), [], "the lock naming the reaped server is removed");
  // The opposite: a lock naming another pid isn't provably ours, so it stays.
  const other = folder(t, { mode: "wrong-lock ignore-term" });
  const kept = report({ dir: other, popenSignal: "SIGTERM", ignoreTerm: true });
  assert.deepEqual(kept.report, { result: "interrupted" });
  assert.equal(fs.readdirSync(other).filter(n => /^\.X\d+-lock$/.test(n)).length, 1, "a lock naming another pid stays");
});

test("an unexpected error in a launch still removes the display, its lock and the folder", linux, t => {
  const dir = folder(t);
  const got = report({ dir, crash: true });
  assert.equal(got.code, 1);
  assert.deepEqual(Object.keys(got.report).sort(), ["error", "result", "where"]);
  assert.equal(got.report.result, "failed");
  assert.equal(got.report.error, "RuntimeError");
  assert.ok(got.report.where.some(w => w.startsWith("strict-review-window-probe.py:")), got.report.where);
  assert.equal(got.stdout.includes("madeUpSecretValue") || got.stderr.includes("madeUpSecretValue"), false, "not its message");
  assert.equal(got.runs, 1);
  for (const pid of got.servers) assert.equal(alive(pid), false);
  assert.deepEqual(running(dir), []);
  assert.deepEqual(fs.readdirSync(dir).filter(n => /^\.X\d+-lock$/.test(n)), []);
  assert.deepEqual(fs.readdirSync(path.join(dir, ".X11-unix")), []);
  assert.ok(removed(dir));
});
