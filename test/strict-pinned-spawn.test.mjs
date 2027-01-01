// #75 (sts-wump): offline tests for long-lived pinned ELF spawn, FD_CLOEXEC
// on the verified executable descriptor, NotAcquired mapping, parent-death
// signal, and latched proven-exit PGID-reuse protection. Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "pinned spawn is Linux only" };
const NODE_BIN_RAW = fs.realpathSync(process.execPath);
let cachedNode = null;
function resolveTestNode() {
  if (cachedNode) return cachedNode;
  const base = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "strict-spawn-node-"));
  fs.chmodSync(dir, 0o700);
  const copy = path.join(dir, "node");
  fs.copyFileSync(NODE_BIN_RAW, copy);
  fs.chmodSync(copy, 0o755);
  cachedNode = {
    bin: copy,
    sha: createHash("sha256").update(fs.readFileSync(copy)).digest("hex"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  process.once("exit", cachedNode.cleanup);
  return cachedNode;
}

const PRELUDE = String.raw`
import hashlib, json, os, runpy, signal, socket, stat, subprocess, sys, time
launcher = runpy.run_path("lib/strict-launcher.py")
exec_mod = runpy.run_path("lib/strict-pinned-exec.py")
PHASES, rehearse = launcher["PHASES"], launcher["rehearse_launcher"]
PinnedExecError = exec_mod["PinnedExecError"]
spawn_pinned = exec_mod["spawn_pinned_executable"]
own_pinned_child = exec_mod["own_pinned_child"]
run_pinned_helper = exec_mod["run_pinned_helper"]
make_pdeathsig = exec_mod["make_pdeathsig_preexec"]
DATA = json.loads(sys.stdin.read())

def ok(c):
    return {"phase": c.phase, "ok": True}

def refusal(phase, code, cleanup):
    return {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}

def run_with(adapters, *, deadlines=None, exit_seconds=None):
    kw = {"deadlines": deadlines}
    if exit_seconds is not None:
        kw["exit_seconds"] = exit_seconds
    return rehearse({**{p: ok for p in PHASES}, **adapters}, **kw)

def node_fd_count():
    st = os.stat(DATA["nodeBin"])
    count = 0
    for name in os.listdir("/proc/self/fd"):
        try:
            fst = os.stat("/proc/self/fd/" + name)
            if fst.st_dev == st.st_dev and fst.st_ino == st.st_ino:
                count += 1
        except OSError:
            pass
    return count

def child_holds_bin(pid, bin_path):
    st = os.stat(bin_path)
    hits = []
    for name in os.listdir(f"/proc/{pid}/fd"):
        p = f"/proc/{pid}/fd/{name}"
        try:
            target = os.readlink(p)
        except OSError:
            target = ""
        try:
            fst = os.stat(p)
            same = (fst.st_dev == st.st_dev and fst.st_ino == st.st_ino)
        except OSError:
            same = False
        if same or target == bin_path:
            hits.append((name, target))
    return hits
`;

function runPy(code, data = {}) {
  const node = resolveTestNode();
  const payload = JSON.stringify({ nodeBin: node.bin, nodeSha: node.sha, ...data });
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint("OK")`], {
    cwd: ROOT,
    input: payload,
    encoding: "utf8",
    env: {},
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr + "\n" + res.stdout);
  assert.ok(res.stdout.endsWith("OK\n"), res.stdout);
  return res.stdout;
}

test("long-lived pinned Node spawn uses socket stdin, /dev/null stdio, keeps pass_fds, hides exe fd, and leaks zero parent fds", linux, () => {
  runPy(String.raw`
r_upd, w_upd = os.pipe()
r_secret, w_secret = os.pipe()
os.set_inheritable(w_secret, True)
secret_target = os.readlink(f"/proc/self/fd/{w_secret}")
p_sock, c_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
before_bin_fds = node_fd_count()
script = r"""
const fs = require("node:fs");
const net = require("node:net");
const updFd = Number(process.argv[1]);
const ch = new net.Socket({ fd: 0, readable: true, writable: true });
const upd = fs.readFileSync(updFd, "utf8").trim();
ch.write(JSON.stringify({ ok: true, upd }) + "\n");
ch.on("end", () => process.exit(0));
"""
proc = None
try:
    os.write(w_upd, b"PIPE_OK\n")
    os.close(w_upd)
    w_upd = -1
    proc = spawn_pinned(
        DATA["nodeBin"],
        DATA["nodeSha"],
        ["-e", script, str(r_upd)],
        allow_self_owned=True,
        stdin=c_sock,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        pass_fds=(r_upd,),
        cwd="/",
        start_new_session=True,
        preexec_fn=make_pdeathsig(),
    )
    c_sock.close()
    c_sock = None
    assert node_fd_count() == before_bin_fds, "parent leaked pinned executable fd"
    p_sock.settimeout(5)
    raw = b""
    while not raw.endswith(b"\n"):
        chunk = p_sock.recv(4096)
        assert chunk, "unexpected EOF"
        raw += chunk
    assert json.loads(raw.decode("utf8")) == {"ok": True, "upd": "PIPE_OK"}, raw
    # Verify child fd hygiene, empty env, own session, no controlling tty.
    pid = proc.pid
    assert child_holds_bin(pid, DATA["nodeBin"]) == [], "child inherited executable fd"
    assert os.readlink(f"/proc/{pid}/fd/1") == "/dev/null"
    assert os.readlink(f"/proc/{pid}/fd/2") == "/dev/null"
    assert os.readlink(f"/proc/{pid}/fd/0").startswith("socket:[")
    held = []
    for name in os.listdir(f"/proc/{pid}/fd"):
        try:
            held.append(os.readlink(f"/proc/{pid}/fd/{name}"))
        except OSError:
            pass
    assert secret_target not in held, "unrelated inheritable fd leaked"
    assert open(f"/proc/{pid}/environ", "rb").read() == b""
    fields = open(f"/proc/{pid}/stat").read().rpartition(")")[2].split()
    assert int(fields[3]) == pid and fields[4] == "0", fields
    p_sock.close()
    p_sock = None
    assert proc.wait(timeout=5) == 0
finally:
    if proc is not None and proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
    for fd in (r_upd, w_upd, r_secret, w_secret):
        if fd >= 0:
            try: os.close(fd)
            except OSError: pass
    for s in (p_sock, c_sock):
        if s is not None:
            try: s.close()
            except OSError: pass
assert node_fd_count() == before_bin_fds
`);
});

test("spawn_pinned_executable runs verified open descriptor even if swapped right before execve", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-spawn-swap-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const swapNode = path.join(tmp, "swap-node");
    fs.copyFileSync(resolveTestNode().bin, swapNode);
    fs.chmodSync(swapNode, 0o755);
    const swapSha = createHash("sha256").update(fs.readFileSync(swapNode)).digest("hex");
    runPy(String.raw`
p_sock, c_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
swap_target = DATA["swapNode"]
def swap_in_child():
    os.unlink(swap_target)
    os.symlink("/bin/false", swap_target)
proc = None
try:
    proc = spawn_pinned(
        swap_target,
        DATA["swapSha"],
        ["-e", "const net=require('node:net'); const c=new net.Socket({fd:0,readable:true,writable:true}); c.end('FROM_VERIFIED_ELF\\n');"],
        allow_self_owned=True,
        stdin=c_sock,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        preexec_fn=swap_in_child,
    )
    c_sock.close()
    c_sock = None
    p_sock.settimeout(5)
    data = p_sock.recv(1024)
    assert data == b"FROM_VERIFIED_ELF\n", data
    p_sock.close()
    p_sock = None
    assert proc.wait(timeout=5) == 0
    assert os.path.islink(swap_target) and os.readlink(swap_target) == "/bin/false"
finally:
    if proc is not None and proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
    for s in (p_sock, c_sock):
        if s is not None:
            try: s.close()
            except OSError: pass
`, { swapNode, swapSha });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pin and spawn argument refusals map cleanly to NotAcquired or PinnedExecError with zero fd leak", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-spawn-ref-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const writable = path.join(tmp, "node-775");
    fs.writeFileSync(writable, "#!/bin/sh\n", { mode: 0o775 });
    fs.chmodSync(writable, 0o775);
    const writableSha = createHash("sha256").update("#!/bin/sh\n").digest("hex");
    const sym = path.join(tmp, "node-sym");
    fs.symlinkSync(resolveTestNode().bin, sym);
    const groupDir = path.join(tmp, "group-dir");
    fs.mkdirSync(groupDir, { mode: 0o775 });
    fs.chmodSync(groupDir, 0o775);
    const groupExe = path.join(groupDir, "node");
    fs.writeFileSync(groupExe, "#!/bin/sh\n", { mode: 0o755 });
    fs.chmodSync(groupExe, 0o755);
    const groupExeSha = createHash("sha256").update("#!/bin/sh\n").digest("hex");
    const shExe = path.join(tmp, "script.sh");
    fs.writeFileSync(shExe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(shExe, 0o755);
    const shSha = createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex");
    const projDir = path.join(tmp, "proj");
    fs.mkdirSync(projDir, { mode: 0o700 });
    const projNode = path.join(projDir, "node");
    fs.copyFileSync(resolveTestNode().bin, projNode);
    fs.chmodSync(projNode, 0o755);
    const rootPy = fs.realpathSync("/usr/bin/python3");
    const rootPySha = createHash("sha256").update(fs.readFileSync(rootPy)).digest("hex");

    runPy(String.raw`
class MyNotAcquired(Exception):
    pass

before_bin_fds = node_fd_count()
cases = [
    ("missing", DATA["tmp"] + "/missing", DATA["nodeSha"], (), {}, "prerequisite-unavailable"),
    ("wrong-sha", DATA["nodeBin"], "f" * 64, (), {}, "evidence-invalid"),
    ("symlink", DATA["sym"], DATA["nodeSha"], (), {}, "evidence-invalid"),
    ("group-writable-bin", DATA["writable"], DATA["writableSha"], (), {}, "evidence-invalid"),
    ("group-writable-parent", DATA["groupExe"], DATA["groupExeSha"], (), {}, "evidence-invalid"),
    ("mnt-path", "/mnt/c/node", DATA["nodeSha"], (), {}, "evidence-invalid"),
    ("double-slash", "/" + DATA["nodeBin"], DATA["nodeSha"], (), {}, "evidence-invalid"),
    ("excluded-root", DATA["projNode"], DATA["nodeSha"], (), {"excluded_roots": (DATA["projDir"],)}, "evidence-invalid"),
    ("non-elf", DATA["shExe"], DATA["shSha"], (), {}, "evidence-invalid"),
    ("pass-fd-0", DATA["nodeBin"], DATA["nodeSha"], (), {"pass_fds": (0,)}, "evidence-invalid"),
    ("pass-fd-1", DATA["nodeBin"], DATA["nodeSha"], (), {"pass_fds": (1,)}, "evidence-invalid"),
    ("pass-fd-2", DATA["nodeBin"], DATA["nodeSha"], (), {"pass_fds": (2,)}, "evidence-invalid"),
    ("pass-fd-bool", DATA["nodeBin"], DATA["nodeSha"], (), {"pass_fds": (True,)}, "evidence-invalid"),
    ("pass-fd-neg", DATA["nodeBin"], DATA["nodeSha"], (), {"pass_fds": (-1,)}, "evidence-invalid"),
    ("pass-fd-str", DATA["nodeBin"], DATA["nodeSha"], (), {"pass_fds": ("3",)}, "evidence-invalid"),
    ("bad-arg-nul", DATA["nodeBin"], DATA["nodeSha"], ("a\x00b",), {}, "evidence-invalid"),
    ("bad-arg-type", DATA["nodeBin"], DATA["nodeSha"], (123,), {}, "evidence-invalid"),
    ("bad-cwd-rel", DATA["nodeBin"], DATA["nodeSha"], (), {"cwd": "tmp"}, "evidence-invalid"),
    ("bad-cwd-ds", DATA["nodeBin"], DATA["nodeSha"], (), {"cwd": "//tmp"}, "evidence-invalid"),
    ("bad-session", DATA["nodeBin"], DATA["nodeSha"], (), {"start_new_session": 1}, "evidence-invalid"),
    ("bad-preexec", DATA["nodeBin"], DATA["nodeSha"], (), {"preexec_fn": "nope"}, "evidence-invalid"),
    ("nonroot-default", DATA["nodeBin"], DATA["nodeSha"], (), {"allow_self_owned": False}, "evidence-invalid"),
]
for label, exe, sha, args, kw, expected in cases:
    opts = {"allow_self_owned": True, **kw}
    try:
        spawn_pinned(exe, sha, args, **opts)
    except PinnedExecError as err:
        assert err.code == expected, (label, err.code, expected)
    else:
        raise AssertionError(f"expected PinnedExecError for {label}")
    try:
        spawn_pinned(exe, sha, args, not_acquired=MyNotAcquired, **opts)
    except MyNotAcquired as err:
        assert str(err) == expected, (label, str(err), expected)
    else:
        raise AssertionError(f"expected MyNotAcquired for {label}")

# Isolate allow_self_owned exact-bool check on a root-owned ELF binary (7872487019).
if os.stat(DATA["rootPy"]).st_uid == 0:
    for bad_bool in ("no", 1, None):
        try:
            spawn_pinned(DATA["rootPy"], DATA["rootPySha"], ("-c", "pass"), allow_self_owned=bad_bool)
        except PinnedExecError as err:
            assert err.code == "evidence-invalid", (bad_bool, err.code)
        else:
            raise AssertionError(f"expected refusal on root-owned binary for allow_self_owned={bad_bool!r}")

assert node_fd_count() == before_bin_fds
`, { tmp, writable, writableSha, sym, groupExe, groupExeSha, shExe, shSha, projDir, projNode, rootPy, rootPySha });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("make_pdeathsig_preexec kills a SIGSTOPped pinned Node child when launcher dies", linux, async () => {
  const node = resolveTestNode();
  const payload = JSON.stringify({ nodeBin: node.bin, nodeSha: node.sha });
  const driver = `
import json, os, runpy, signal, subprocess, sys, time
launcher = runpy.run_path("lib/strict-launcher.py")
exec_mod = runpy.run_path("lib/strict-pinned-exec.py")
DATA = json.loads(sys.stdin.read())
PHASES, rehearse = launcher["PHASES"], launcher["rehearse_launcher"]
ok = lambda c: {"phase": c.phase, "ok": True}
def agent(c):
    child = exec_mod["own_pinned_child"](
        c, DATA["nodeBin"], DATA["nodeSha"],
        ["-e", "setInterval(() => {}, 1000)"],
        allow_self_owned=True,
        preexec_fn=exec_mod["make_pdeathsig_preexec"](),
        lasting=True,
    )
    os.kill(child.pid, signal.SIGSTOP)
    print(child.pid, flush=True)
    time.sleep(60)
rehearse({**{p: ok for p in PHASES}, "agent": agent}, deadlines={"agent": 60})
`;
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-B", "-c", driver], {
    cwd: ROOT,
    env: {},
    stdio: ["pipe", "pipe", "inherit"],
  });
  let targetPid = null;
  try {
    child.stdin.end(payload);
    const [chunk] = await once(child.stdout, "data");
    targetPid = Number(String(chunk).trim());
    assert.ok(targetPid > 0 && fs.existsSync(`/proc/${targetPid}`));
    child.kill("SIGKILL");
    await once(child, "exit");
    const running = () => {
      // Z: dead, not reaped yet. X: being reaped right now.
      try { return !/\) [ZX] /.test(fs.readFileSync(`/proc/${targetPid}/stat`, "utf8")); }
      catch { return false; }
    };
    const deadline = performance.now() + 5000;
    let alive;
    while ((alive = running()) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(alive, false, `child pid ${targetPid} survived launcher SIGKILL`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (targetPid) {
      try { process.kill(targetPid, "SIGKILL"); } catch {}
    }
  }
});

test("own_pinned_child integrates with launcher teardown, lost_child detection, and latched PGID-reuse guard", linux, () => {
  runPy(String.raw`
# 1. Lasting pinned Node child lives until teardown, then stops and is reaped.
seen = []
def agent_run(c):
    child = own_pinned_child(
        c, DATA["nodeBin"], DATA["nodeSha"],
        ["-e", "setInterval(() => {}, 1000)"],
        allow_self_owned=True,
        preexec_fn=make_pdeathsig(),
        lasting=True,
    )
    seen.append(child)
    return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"agent": agent_run}) == refusal("agent", "prerequisite-unavailable", "stopped")
assert len(seen) == 1 and seen[0].poll() == -signal.SIGKILL and not os.path.exists(f"/proc/{seen[0].pid}")

# 1b. Killing a lasting pinned child after its phase triggers lost_child() failure.
lost_seen = []
def listener_start(c):
    child = own_pinned_child(
        c, DATA["nodeBin"], DATA["nodeSha"],
        ["-e", "setInterval(() => {}, 1000)"],
        allow_self_owned=True,
        preexec_fn=make_pdeathsig(),
        lasting=True,
    )
    lost_seen.append(child)
    return ok(c)
def browser_kill(c):
    os.kill(lost_seen[0].pid, signal.SIGKILL)
    os.waitid(os.P_PID, lost_seen[0].pid, os.WEXITED | os.WNOWAIT)
    return ok(c)
assert run_with({"listener": listener_start, "browser": browser_kill}) == refusal("agent", "step-failed", "stopped")

# 2. PGID-reuse simulation (7872487019) on BOTH own_pinned_child and run_pinned_helper.
class CaptureCtx:
    def __init__(self, inner):
        self._inner = inner
        self.NotAcquired = inner.NotAcquired
        self.calls = []
    def remaining(self):
        return self._inner.remaining()
    def own_child(self, start, stop, exited, *, lasting=True):
        proc = self._inner.own_child(start, stop, exited, lasting=lasting)
        self.calls.append((proc, stop, exited))
        return proc

def verify_pgid_reuse(proc, stop, exited):
    assert exited(proc) is True, "expected exit proven before reuse test"
    decoy = subprocess.Popen(
        ["/bin/sleep", "30"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    orig_pid = proc.pid
    try:
        proc.pid = decoy.pid
        assert exited(proc) is True, "exited() forgot proven exit and probed reused PGID"
        stop(proc)
        time.sleep(0.05)
        assert decoy.poll() is None, "stop() killed unrelated reused process group"
        os.killpg(decoy.pid, 0)
    finally:
        proc.pid = orig_pid
        try: os.killpg(decoy.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        try: decoy.wait(timeout=5)
        except Exception: pass

cap_own = {}
def agent_capture(c):
    cc = CaptureCtx(c)
    cap_own["cc"] = cc
    proc = own_pinned_child(cc, DATA["nodeBin"], DATA["nodeSha"], ["-e", "process.exit(0)"], allow_self_owned=True, lasting=True)
    os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)
    return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"agent": agent_capture}) == refusal("agent", "prerequisite-unavailable", "stopped")
verify_pgid_reuse(*cap_own["cc"].calls[0])

cap_hlp = {}
def dir_capture(c):
    cc = CaptureCtx(c)
    cap_hlp["cc"] = cc
    rc, out, _err = run_pinned_helper(
        cc, DATA["nodeBin"], DATA["nodeSha"],
        ["-e", "const fs=require('node:fs'); const st=fs.statSync(process.argv[1]); const hits=fs.readdirSync('/proc/self/fd').filter(n=>{try{const f=fs.statSync('/proc/self/fd/'+n);return f.dev===st.dev&&f.ino===st.ino;}catch{return false;}}); process.stdout.write(JSON.stringify(hits));", DATA["nodeBin"]],
        allow_self_owned=True,
        timeout_s=10,
    )
    assert rc == 0 and json.loads(out.decode("utf8")) == [], out
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"directories": dir_capture}) == refusal("directories", "prerequisite-unavailable", "not-started")
verify_pgid_reuse(*cap_hlp["cc"].calls[0])
`);
});

test("own_pinned_child hardening: no start_new_session arg, unreaped leader while descendant lives, external-reap guard, direct stop latch, fstat pass_fds, launcher refusals, non-ELF fd close, and getppid check", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-spawn-h-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const shExe = path.join(tmp, "script.sh");
    fs.writeFileSync(shExe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(shExe, 0o755);
    const shSha = createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex");
    const projDir = path.join(tmp, "proj");
    fs.mkdirSync(projDir, { mode: 0o700 });
    const projNode = path.join(projDir, "node");
    fs.copyFileSync(resolveTestNode().bin, projNode);
    fs.chmodSync(projNode, 0o755);

    runPy(String.raw`
class CaptureCtx:
    def __init__(self, inner):
        self._inner = inner
        self.NotAcquired = inner.NotAcquired
        self.calls = []
    def remaining(self):
        return self._inner.remaining()
    def own_child(self, start, stop, exited, *, lasting=True):
        proc = self._inner.own_child(start, stop, exited, lasting=lasting)
        self.calls.append((proc, stop, exited))
        return proc

def total_fds():
    return len(os.listdir("/proc/self/fd"))

# 1. own_pinned_child rejects start_new_session param completely and enforces sid == pid == pgrp.
def reject_sns_arg(c):
    try:
        own_pinned_child(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", "process.exit(0)"], allow_self_owned=True, start_new_session=False)
    except TypeError:
        return {"phase": "directories", "ok": False, "code": "evidence-invalid"}
    raise AssertionError("own_pinned_child must not accept start_new_session")
assert run_with({"directories": reject_sns_arg}) == refusal("directories", "evidence-invalid", "not-started")

def check_own_session(c):
    proc = own_pinned_child(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", "setInterval(() => {}, 1000)"], allow_self_owned=True, lasting=True)
    fields = open(f"/proc/{proc.pid}/stat").read().rpartition(")")[2].split()
    assert int(fields[2]) == proc.pid and int(fields[3]) == proc.pid, fields
    return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"agent": check_own_session}) == refusal("agent", "prerequisite-unavailable", "stopped")

# 2. Descendant outliving leader: exited() returns None, with the leader unreaped until stop() kills group and latches.
desc_state = {}
def check_descendant_unreaped(c):
    cc = CaptureCtx(c)
    desc_state["cc"] = cc
    script = (
        "const { spawn } = require('node:child_process');"
        "const ch = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });"
        "console.log(ch.pid);"
        "process.exit(0);"
    )
    r_fd, w_fd = os.pipe()
    try:
        proc = own_pinned_child(cc, DATA["nodeBin"], DATA["nodeSha"], ["-e", script], allow_self_owned=True, stdout=w_fd, lasting=True)
        os.close(w_fd)
        w_fd = -1
        os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)
        data = b""
        while b"\n" not in data:
            chunk = os.read(r_fd, 64)
            if not chunk:
                break
            data += chunk
        sleep_pid = int(data.decode("utf8").strip())
        desc_state["sleep_pid"] = sleep_pid
        stop, exited = cc.calls[0][1], cc.calls[0][2]
        assert exited(proc) is None, "a dead leader is lost, even while its descendant lives"
        assert proc.returncode is None, "leader must stay unreaped while descendant lives"
        os.kill(sleep_pid, 0)
        stop(proc)
        assert exited(proc) is True, "exited() must latch True after stop() clears group"
        assert proc.returncode is not None
        assert not os.path.exists(f"/proc/{sleep_pid}")
    finally:
        if w_fd >= 0:
            os.close(w_fd)
        os.close(r_fd)
    return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"agent": check_descendant_unreaped}) == refusal("agent", "prerequisite-unavailable", "stopped")

# 3. External proc.wait() before stop()/exited() prevents signaling a reused PGID and yields cleanup: "unproven".
ext_cap = {}
def check_external_reap(c):
    cc = CaptureCtx(c)
    ext_cap["cc"] = cc
    proc = own_pinned_child(cc, DATA["nodeBin"], DATA["nodeSha"], ["-e", "process.exit(0)"], allow_self_owned=True, lasting=True)
    proc.wait(timeout=5)
    return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"agent": check_external_reap}, exit_seconds=0.3) == refusal("agent", "prerequisite-unavailable", "unproven")
ext_proc, ext_stop, ext_exited = ext_cap["cc"].calls[0]
decoy = subprocess.Popen(["/bin/sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
orig_pid = ext_proc.pid
try:
    ext_proc.pid = decoy.pid
    assert ext_exited(ext_proc) is None, "externally reaped handle must return None"
    ext_stop(ext_proc)
    time.sleep(0.05)
    assert decoy.poll() is None, "stop() must not signal decoy for externally reaped handle"
    os.killpg(decoy.pid, 0)
finally:
    ext_proc.pid = orig_pid
    try: os.killpg(decoy.pid, signal.SIGKILL)
    except ProcessLookupError: pass
    try: decoy.wait(timeout=5)
    except Exception: pass

# 4. Direct stop() latch: calling stop() once latches proven exit WITHOUT calling exited() in between.
direct_cap = {}
def check_direct_stop_latch(c):
    cc = CaptureCtx(c)
    direct_cap["cc"] = cc
    proc = own_pinned_child(cc, DATA["nodeBin"], DATA["nodeSha"], ["-e", "setInterval(() => {}, 1000)"], allow_self_owned=True, lasting=True)
    stop, _exited = cc.calls[0][1], cc.calls[0][2]
    stop(proc)
    decoy2 = subprocess.Popen(["/bin/sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    saved = proc.pid
    try:
        proc.pid = decoy2.pid
        stop(proc)
        time.sleep(0.05)
        assert decoy2.poll() is None, "second stop() must not signal reused PGID"
        os.killpg(decoy2.pid, 0)
    finally:
        proc.pid = saved
        try: os.killpg(decoy2.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        try: decoy2.wait(timeout=5)
        except Exception: pass
    return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"agent": check_direct_stop_latch}) == refusal("agent", "prerequisite-unavailable", "stopped")

# 5. Closed fd (that open_pinned_executable would otherwise reuse) and oversized fd in pass_fds refuse cleanly.
r_tmp, w_tmp = os.pipe()
os.close(w_tmp)
closed_fd = r_tmp
os.close(r_tmp)
for bad_fd in (closed_fd, 1 << 40):
    def bad_pass_fd(c, fd=bad_fd):
        own_pinned_child(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", "process.exit(0)"], allow_self_owned=True, pass_fds=(fd,))
        return ok(c)
    assert run_with({"directories": bad_pass_fd}) == refusal("directories", "step-failed", "not-started"), bad_fd

# 6. own_pinned_child refusals through real launcher expect cleanup: "not-started".
for label, exe, sha, kw in [
    ("excluded-roots", DATA["projNode"], DATA["nodeSha"], {"excluded_roots": (DATA["projDir"],)}),
    ("missing-exe", DATA["tmp"] + "/does-not-exist", DATA["nodeSha"], {}),
    ("wrong-sha", DATA["nodeBin"], "0" * 64, {}),
    ("non-elf", DATA["shExe"], DATA["shSha"], {}),
    ("spawn-failed-cwd", DATA["nodeBin"], DATA["nodeSha"], {"cwd": DATA["tmp"] + "/missing-cwd"}),
]:
    def refuse_case(c, exe=exe, sha=sha, kw=kw):
        own_pinned_child(c, exe, sha, ["-e", "process.exit(0)"], allow_self_owned=True, **kw)
        return ok(c)
    assert run_with({"directories": refuse_case}) == refusal("directories", "step-failed", "not-started"), label

# Direct spawn_pinned_executable spawn-failure maps to PinnedExecError / NotAcquired.
class MyNA(Exception):
    pass
try:
    spawn_pinned(DATA["nodeBin"], DATA["nodeSha"], ["-e", "process.exit(0)"], allow_self_owned=True, cwd=DATA["tmp"] + "/missing-cwd")
except PinnedExecError as err:
    assert err.code == "prerequisite-unavailable", err.code
else:
    raise AssertionError("expected PinnedExecError for bad cwd")
try:
    spawn_pinned(DATA["nodeBin"], DATA["nodeSha"], ["-e", "process.exit(0)"], allow_self_owned=True, cwd=DATA["tmp"] + "/missing-cwd", not_acquired=MyNA)
except MyNA as err:
    assert str(err) == "spawn-failed", str(err)
else:
    raise AssertionError("expected MyNA for bad cwd")

# 7. Non-ELF refusal closes parent's copy (total /proc/self/fd count unchanged).
before_total = total_fds()
try:
    spawn_pinned(DATA["shExe"], DATA["shSha"], (), allow_self_owned=True)
except PinnedExecError as err:
    assert err.code == "evidence-invalid"
else:
    raise AssertionError("expected non-ELF refusal")
assert total_fds() == before_total, "non-ELF refusal leaked executable descriptor"

# 8. make_pdeathsig_preexec exits 127 when called in a process whose ppid != launcher.
orig_getppid = os.getppid
die_check = make_pdeathsig()
p_chk = os.fork()
if p_chk == 0:
    os.getppid = lambda: orig_getppid() + 1
    die_check()
    os._exit(0)
_, st_chk = os.waitpid(p_chk, 0)
assert os.WIFEXITED(st_chk) and os.WEXITSTATUS(st_chk) == 127, st_chk

# 9. Blocker 1: killing + polling a lasting child in listener stops launch before browser/agent run, cleanup: "unproven".
next_ran = []
def listener_kill_and_poll(c):
    proc = own_pinned_child(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", "setInterval(() => {}, 1000)"], allow_self_owned=True, lasting=True)
    os.kill(proc.pid, signal.SIGKILL)
    deadline = time.monotonic() + 2
    while proc.poll() is None and time.monotonic() < deadline:
        time.sleep(0.01)
    assert proc.poll() is not None
    return ok(c)
def browser_must_not_run(c):
    next_ran.append("browser")
    return ok(c)
def agent_must_not_run(c):
    next_ran.append("agent")
    return ok(c)
res_polled = run_with({"listener": listener_kill_and_poll, "browser": browser_must_not_run, "agent": agent_must_not_run}, exit_seconds=0.3)
assert res_polled == refusal("browser", "step-failed", "unproven"), res_polled
assert next_ran == [], next_ran

# 10. Blocker 2: forking descendants cannot escape pre-reap SIGKILL + rescan across repeated runs.
fork_script = (
    "const { spawn } = require('node:child_process');"
    "const inner = \"const { spawn } = require('node:child_process'); function go() { const c = spawn('/bin/true', [], { stdio: 'ignore' }); c.on('exit', go); } go(); setTimeout(() => {}, 5000);\";"
    "spawn(process.execPath, ['-e', inner], { stdio: 'ignore' });"
    "setTimeout(() => process.exit(0), 20);"
)
for i in range(6):
    fork_cap = {}
    def fork_agent(c):
        cc = CaptureCtx(c)
        fork_cap["cc"] = cc
        proc = own_pinned_child(cc, DATA["nodeBin"], DATA["nodeSha"], ["-e", fork_script], allow_self_owned=True, lasting=True)
        os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)
        stop, exited = cc.calls[0][1], cc.calls[0][2]
        assert exited(proc) is None, f"iter {i}: exited() claimed an exit, or a live leader, while forking group active"
        stop(proc)
        assert exited(proc) is True, f"iter {i}: exited() failed to prove exit after stop()"
        try:
            os.killpg(proc.pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise AssertionError(f"iter {i}: process group survived stop()")
        return {"phase": "agent", "ok": False, "code": "prerequisite-unavailable"}
    assert run_with({"agent": fork_agent}) == refusal("agent", "prerequisite-unavailable", "stopped"), i

# 11. _io_without_reap coverage: multi-chunk stdout, large stdin, stderr, I/O timeout, and post-EOF waitid timeout.
big_in = os.urandom(256 * 1024 + 137)
big_in_hex = hashlib.sha256(big_in).hexdigest()
big_err_len = 192 * 1024 + 55
io_script = (
    "const fs = require('node:fs');"
    "const crypto = require('node:crypto');"
    "const chunks = [];"
    "process.stdin.on('data', (d) => chunks.push(d));"
    "process.stdin.on('end', () => {"
    "  const buf = Buffer.concat(chunks);"
    "  process.stderr.write(Buffer.alloc(" + str(big_err_len) + ", 0x65), () => {"
    "    process.stdout.write(buf, () => process.exit(0));"
    "  });"
    "});"
)
def check_helper_io(c):
    rc, out, err = run_pinned_helper(
        c, DATA["nodeBin"], DATA["nodeSha"], ["-e", io_script],
        stdin_bytes=big_in, allow_self_owned=True, timeout_s=10,
    )
    assert rc == 0, (rc, len(out), len(err))
    assert hashlib.sha256(out).hexdigest() == big_in_hex, len(out)
    assert len(err) == big_err_len and err == b"e" * big_err_len, len(err)
    # I/O timeout: child holds stdout open and sleeps.
    t0 = time.monotonic()
    try:
        run_pinned_helper(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", "setTimeout(() => {}, 10000)"], allow_self_owned=True, timeout_s=0.35)
    except PinnedExecError as e:
        assert e.code == "deadline-exceeded", e.code
    else:
        raise AssertionError("expected I/O deadline-exceeded")
    assert time.monotonic() - t0 < 3.0
    # Post-EOF waitid timeout: child closes stdout and stderr immediately, then sleeps.
    t1 = time.monotonic()
    try:
        run_pinned_helper(
            c, DATA["nodeBin"], DATA["nodeSha"],
            ["-e", "const fs=require('node:fs'); fs.closeSync(1); fs.closeSync(2); setTimeout(() => {}, 10000);"],
            allow_self_owned=True, timeout_s=0.35,
        )
    except PinnedExecError as e:
        assert e.code == "deadline-exceeded", e.code
    else:
        raise AssertionError("expected post-EOF waitid deadline-exceeded")
    assert time.monotonic() - t1 < 3.0
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"directories": check_helper_io}) == refusal("directories", "prerequisite-unavailable", "not-started")

# 12. Extra mutant-killing unit tests: failed /proc listdir, post-reap killpg(0) check, and setpgid() descendant.
orig_listdir = os.listdir
def fail_proc(path):
    if path == "/proc":
        raise OSError("permission denied")
    return orig_listdir(path)
os.listdir = fail_proc
try:
    assert exec_mod["_other_pgid_members_exist"](os.getpid(), os.getpid()) is True
finally:
    os.listdir = orig_listdir

orig_killpg = os.killpg
p_fake = subprocess.Popen(["/bin/true"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
os.waitid(os.P_PID, p_fake.pid, os.WEXITED | os.WNOWAIT)
_s_fake, e_fake = exec_mod["_make_group_controls"]()
def fake_alive_killpg(pgid, sig):
    if pgid == p_fake.pid and sig == 0:
        return None
    return orig_killpg(pgid, sig)
os.killpg = fake_alive_killpg
try:
    assert e_fake(p_fake) is None, "exited() must not latch when post-reap killpg(0) succeeds"
finally:
    os.killpg = orig_killpg
assert e_fake(p_fake) is None and p_fake.returncode == 0

# setpgid() descendant stays visible via session ID so exited() returns None rather than lying.
setpgid_script = (
    "import os, subprocess, sys, time\n"
    "p = subprocess.Popen(['/usr/bin/python3', '-c', 'import os, time; os.setpgid(0, 0); time.sleep(30)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
    "print(p.pid, flush=True)\n"
    "os._exit(0)\n"
)
p_spg = subprocess.Popen(["/usr/bin/python3", "-c", setpgid_script], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
spg_child = int(p_spg.stdout.read().strip())
p_spg.stdout.close()
os.waitid(os.P_PID, p_spg.pid, os.WEXITED | os.WNOWAIT)
spg_deadline = time.monotonic() + 2
child_pgrp = p_spg.pid
child_sid = -1
while time.monotonic() < spg_deadline:
    try:
        raw_spg = open(f"/proc/{spg_child}/stat", "rb").read()
        f_spg = raw_spg[raw_spg.rfind(b")") + 2 :].split()
        child_pgrp, child_sid = int(f_spg[2]), int(f_spg[3])
        if child_pgrp != p_spg.pid and child_sid == p_spg.pid:
            break
    except (OSError, ValueError):
        pass
    time.sleep(0.01)
assert child_pgrp != p_spg.pid and child_sid == p_spg.pid, (p_spg.pid, child_pgrp, child_sid)
_s_spg, e_spg = exec_mod["_make_group_controls"]()
try:
    assert e_spg(p_spg) is None, "setpgid() descendant must keep exited() from proving an exit, via session ID"
finally:
    try: os.kill(spg_child, signal.SIGKILL)
    except ProcessLookupError: pass
    try: os.killpg(p_spg.pid, signal.SIGKILL)
    except ProcessLookupError: pass
    try: p_spg.wait(timeout=5)
    except Exception: pass

# Deterministic M2 check: exited() sends SIGKILL to the group and rescans before reaping.
p_rescan = subprocess.Popen(["/bin/true"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
os.waitid(os.P_PID, p_rescan.pid, os.WEXITED | os.WNOWAIT)
_s_rescan, e_rescan = exec_mod["_make_group_controls"]()
g_exec = exec_mod["_make_group_controls"].__globals__
orig_other = g_exec["_other_pgid_members_exist"]
scan_calls = [0]
sig_calls = []
def two_scan(pgid, leader_pid):
    scan_calls[0] += 1
    return scan_calls[0] >= 2
def rec_killpg(pgid, sig):
    if pgid == p_rescan.pid:
        sig_calls.append((pgid, sig))
    return orig_killpg(pgid, sig)
g_exec["_other_pgid_members_exist"] = two_scan
os.killpg = rec_killpg
try:
    assert e_rescan(p_rescan) is None, "rescan finding a new member must not prove an exit"
    assert p_rescan.returncode is None, "leader must remain unreaped when rescan finds a member"
    assert (p_rescan.pid, signal.SIGKILL) in sig_calls and scan_calls[0] == 2, (sig_calls, scan_calls)
finally:
    g_exec["_other_pgid_members_exist"] = orig_other
    os.killpg = orig_killpg
assert e_rescan(p_rescan) is True and p_rescan.returncode == 0
`, { tmp, shExe, shSha, projDir, projNode });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a leader that dies while its descendant lives is lost, and each doubt about an exit counts against it", linux, () => {
  runPy(String.raw`
# Through the launcher: the next phase doesn't start, and stop() still clears the descendant.
def leaves_one(c):
    read, write = os.pipe()
    child = own_pinned_child(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", "console.log(require('node:child_process').spawn('/bin/sleep', ['30'], { stdio: 'ignore' }).pid); setInterval(() => {}, 1000)"],
        allow_self_owned=True, stdout=write)
    os.close(write)
    seen.update(leader=child, descendant=int(os.read(read, 64)))
    os.close(read)
    return ok(c)
def agent(c):
    seen["ran"] = True
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
def browser(killed):
    def phase(c):
        if killed:
            os.kill(seen["leader"].pid, signal.SIGKILL)
            os.waitid(os.P_PID, seen["leader"].pid, os.WEXITED | os.WNOWAIT)
            os.kill(seen["descendant"], 0)
        return ok(c)
    return phase
for killed, code in ((True, "step-failed"), (False, "prerequisite-unavailable")):
    seen = {}
    assert run_with({"listener": leaves_one, "browser": browser(killed), "agent": agent}) == refusal("agent", code, "stopped")
    assert ("ran" in seen) is not killed and not os.path.exists("/proc/%d" % seen["descendant"]), seen

from types import SimpleNamespace
# A wrap that raises leaves its child owned by nobody, so it is stopped and reaped first.
# The result is unproven, so nothing is released. NotAcquired would say nothing was made.
names = exec_mod["_make_group_controls"].__globals__
def wraps(error, stop_error=None, digest=DATA["nodeSha"]):
    def listener(c):
        c.own(lambda: 1, lambda _: released.append(1) is None)
        def wrap(process, stop, exited):
            seen.append(process)
            if error is not None:
                raise error("from wrap")
            return SimpleNamespace(stop=lambda: stop(process), exited=lambda: exited(process))
        def controls():
            stop, exited = real_controls()
            def fails(process):
                stop(process)
                raise stop_error("from stop")
            return (fails if stop_error else stop), exited
        real_controls, names["_make_group_controls"] = names["_make_group_controls"], controls
        try:
            own_pinned_child(c, DATA["nodeBin"], digest, ["-e", "setInterval(() => {}, 1000)"], allow_self_owned=True, wrap=wrap)
        finally:
            names["_make_group_controls"] = real_controls
        assert seen[0].returncode is None  # Still running once it is owned.
        return ok(c)
    return listener
NotAcquired = launcher["NotAcquired"]
UNPROVEN, AGENT = refusal("listener", "step-failed", "unproven"), refusal("agent", "prerequisite-unavailable", "stopped")
for args, expected, spawned, releases in (
        ((None,), AGENT, 1, 1),
        ((KeyboardInterrupt,), UNPROVEN, 1, 0),
        ((NotAcquired,), UNPROVEN, 1, 0),
        ((ValueError, NotAcquired), UNPROVEN, 1, 0),
        ((NotAcquired, None, "0" * 64), refusal("listener", "step-failed", "stopped"), 0, 1)):  # Refused before any spawn.
    seen, released = [], []
    assert run_with({"listener": wraps(*args), "browser": ok, "agent": lambda c: {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}}) == expected, args
    assert [process.returncode for process in seen] == [-signal.SIGKILL] * spawned and len(released) == releases, (args, seen, released)
# A wrapped helper may finish, like any other, unless it is a lasting one.
def finishes(lasting):
    def listener(c):
        wrap = lambda process, stop, exited: SimpleNamespace(process=process, stop=lambda: stop(process), exited=lambda: exited(process))
        handle = own_pinned_child(c, DATA["nodeBin"], DATA["nodeSha"], ["-e", ""], allow_self_owned=True, lasting=lasting, wrap=wrap)
        c.own(lambda: 1, lambda _: True)  # With nothing left to stop, the launcher would say "not-started".
        os.waitid(os.P_PID, handle.process.pid, os.WEXITED | os.WNOWAIT)
        return ok(c)
    return listener
for lasting, phase, code in ((False, "agent", "prerequisite-unavailable"), (True, "browser", "step-failed")):
    result = run_with({"listener": finishes(lasting), "browser": ok, "agent": lambda c: {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}})
    assert result == refusal(phase, code, "stopped"), result

def dead_leader():
    child = subprocess.Popen(["/bin/true"], start_new_session=True)
    os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
    return child
# A stat file that can't be read counts as a member, as under hidepid.
me, members = "/proc/%d/stat" % os.getpid(), exec_mod["_other_pgid_members_exist"]
def hidden(path, *args):
    if path == me:
        raise PermissionError(path)
    return open(path, *args)
child = dead_leader()
stop, exited = exec_mod["_make_group_controls"]()
assert members(child.pid, child.pid) is False
names["open"] = hidden
try:
    assert members(child.pid, child.pid) is True and exited(child) is None and child.returncode is None
finally:
    del names["open"]
assert exited(child) is True
# The kernel won't say: not proven, and not running either.
child = subprocess.Popen(["/bin/sleep", "30"], start_new_session=True)
stop, exited = exec_mod["_make_group_controls"]()
waitid = os.waitid
def fails(*args):
    raise ChildProcessError()
os.waitid = fails
try:
    assert exited(child) is None
finally:
    os.waitid = waitid
assert exited(child) is False
stop(child)
assert exited(child) is True
# A reap that fails proves nothing either.
child = dead_leader()
stop, exited = exec_mod["_make_group_controls"]()
def late(timeout):
    raise subprocess.TimeoutExpired("child", timeout)
child.wait = late
assert exited(child) is None
del child.wait
assert exited(child) is True
# stop() looks again after its kill, and doesn't reap the leader if that look finds someone.
child, scans = dead_leader(), []
stop, exited = exec_mod["_make_group_controls"]()
def second_finds_one(pgid, leader):
    scans.append(child.returncode)
    return len(scans) == 2
names["_other_pgid_members_exist"] = second_finds_one
try:
    stop(child)
finally:
    names["_other_pgid_members_exist"] = members
assert scans == [None] * 4 and child.returncode == 0 and exited(child) is True, scans
`);
});
