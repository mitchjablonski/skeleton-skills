// #75 (sts-r6in): provisional console phase adapter tests. Runs over real
// sockets, pipes, PTYs, and pinned Node processes via the launcher test seam,
// using the merged stage_authority/stage_console from
// lib/strict-protected-generation.py (#602). Strict remains unverified.
import { storeTest, storeRoot } from "./ext4-store-root.mjs";
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "launcher adapters are Linux only" };
const NODE_BIN_RAW = fs.realpathSync(process.execPath);

let cachedNode = null;
function resolveTestNode() {
  if (cachedNode) return cachedNode;
  const base = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "strict-cnode-"));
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

const STANDIN_AUTHORITY = String.raw`
import fs from "node:fs";
import net from "node:net";
import { createHumanCommandServer } from "./lib/strict-human-channel.mjs";

const [socketFdArg, stateJson, commitLogPath, acceptedCode] = process.argv.slice(1);
const socketFd = Number(socketFdArg);
const state = JSON.parse(stateJson);
const link = new net.Socket({ fd: socketFd, readable: true, writable: true });
let current = { ...state };
const record = (entry) => {
  if (commitLogPath) fs.appendFileSync(commitLogPath, JSON.stringify(entry) + "\n");
};
const server = createHumanCommandServer(link, {
  state() {
    return {
      phase: current.phase,
      revision: current.revision,
      reviewVersion: current.reviewVersion,
      captureVersion: current.captureVersion,
      admissions: current.admissions,
    };
  },
  verifyAndCommit(req) {
    record({ op: "verifyAndCommit", action: req.action, code: req.code, requestId: req.requestId });
    if (acceptedCode && req.code === acceptedCode) {
      current = { ...current, phase: "fill", revision: current.revision + 1 };
      return {
        kind: "committed",
        action: req.action,
        requestId: req.requestId,
        reviewVersion: current.reviewVersion,
        captureVersion: current.captureVersion,
        revision: current.revision,
        at: "2026-01-01T00:00:00.000Z",
      };
    }
    return {
      kind: "mismatch",
      requestId: req.requestId,
      revision: current.revision,
      reviewVersion: current.reviewVersion,
      captureVersion: current.captureVersion,
      attemptsLeft: 2,
    };
  },
  recapture(req) {
    record({ op: "recapture", requestId: req.requestId });
    return { kind: "refused", requestId: req.requestId, reason: "fill-phase" };
  },
  endSession(req) {
    record({ op: "endSession", requestId: req.requestId });
    current = { ...current, admissions: "revoked" };
    return { kind: "admissions-revoked", requestId: req.requestId, at: "2026-01-01T00:00:00.000Z" };
  },
});
// Exit promptly when the console end of the socketpair reaches EOF.
link.on("end", () => { server.close(); process.exit(0); });
link.on("close", () => { server.close(); process.exit(0); });
link.on("error", () => { server.close(); process.exit(0); });
`;

const PRELUDE = String.raw`
from contextlib import ExitStack
import fcntl, json, os, runpy, select, signal, socket, stat, subprocess, sys, tempfile, termios, time, tty

launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
dirs_mod = runpy.run_path("lib/strict-launcher-directories.py")
console_mod = runpy.run_path("lib/strict-launcher-console.py")
readiness_mod = runpy.run_path("lib/strict-launcher-readiness.py")
gen_mod = runpy.run_path("lib/strict-protected-generation.py")
exec_mod = runpy.run_path("lib/strict-pinned-exec.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
runtime_mod = runpy.run_path("lib/strict-runtime-policy.py")

PHASES, rehearse = launcher["PHASES"], launcher["rehearse_launcher"]
make_console = console_mod["make_console"]
PrivateTerminal = console_mod["PrivateTerminal"]
make_readiness = readiness_mod["make_adapter"]
EXPECTED_BPF = seccomp_mod["seccomp_program"]()
receipt_from_obs = runtime_mod["receipt_from_observations"]
DATA = json.loads(sys.stdin.read())
STATE = {
    "protocolVersion": 2,
    "projectId": "example-project",
    "sessionId": "example-session",
    "reviewRoundId": "example-round",
    "phase": "skeleton",
    "reviewVersion": "a" * 64,
    "captureVersion": "b" * 64,
    "approvedVersion": None,
    "approvedCaptureVersion": None,
    "revision": 0,
}
AUTH_STATE = {**STATE, "admissions": "live"}
SELECTION = {
    k: STATE[k]
    for k in ("projectId", "sessionId", "reviewRoundId", "phase", "reviewVersion", "captureVersion", "revision")
}
SELECTION["authorityInstanceId"] = "c" * 64

stage_authority = gen_mod["stage_authority"]
stage_console = gen_mod["stage_console"]

def held_fds():
    return {fd: os.readlink("/proc/self/fd/" + fd) for fd in os.listdir("/proc/self/fd")
            if os.path.lexists("/proc/self/fd/" + fd)}

def ok(c):
    return {"phase": c.phase, "ok": True}

def base_obs(node_sha=None):
    return {
        "platform": "Linux", "kernel_release": "6.6.0-test", "machine": "x86_64",
        "uid": str(os.geteuid()), "gid": str(os.getegid()), "client_role": "pinned-cli",
        "client_entrypoint_sha256": "1" * 64, "client_sha256": "2" * 64, "client_version": "1.0.0",
        "node_sha256": node_sha or DATA["nodeSha"], "node_version": DATA["nodeVersion"],
        "bwrap_sha256": "3" * 64, "bwrap_version": "0.9.0", "filesystem_type": "ext4",
        "filesystem_source_sha256": "4" * 64, "mount_options_sha256": "5" * 64,
        "namespace_types": "user,mnt,pid,net,ipc,uts", "userns_max": "1000",
        "unprivileged_userns_clone": "1",
    }

def valid_seccomp():
    return {
        "platform": "Linux", "arch": "x86_64", "filter_bytes": EXPECTED_BPF, "seccomp_supported": True,
        "probe": {"status": "ok", "seccomp_mode": 2, "parent_filters": 0, "probe_filters": 1,
                  "vsock_errno": seccomp_mod["EAFNOSUPPORT"], "io_uring_errno": seccomp_mod["ENOSYS"],
                  "cleanup": "stopped"},
    }

def valid_isolation():
    return {k: {"ok": True} for k in ("interop", "mnt", "session_bus", "browser_opener")}

def valid_display():
    return {
        "platform": "Linux",
        "display_vars": {"sandbox": [], "control": {"injected": ["DISPLAY", "WAYLAND_DISPLAY"], "observed": ["DISPLAY", "WAYLAND_DISPLAY"]}},
        "display_paths": {"checked": ["/tmp/.X11-unix", "/mnt/wslg"], "sandbox_errnos": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2}, "control_present": True},
        "abstract_probe": {"status": "ok", "sandbox_errno": 111, "control_result": "connected"},
        "cleanup": "stopped",
    }

def make_dirs():
    base = tempfile.mkdtemp(prefix="cp-", dir=DATA["storeBase"])
    store_parent = os.path.join(base, "sp")
    project = os.path.join(base, "pj")
    scratch = os.path.join(base, "sc")
    private = os.path.join(base, "pr")
    for p in (store_parent, project, scratch, private):
        os.makedirs(p, mode=0o700)
        os.chmod(p, 0o700)
    assert len(private.encode("utf-8")) <= 39, f"private_parent too long: {private}"
    return base, store_parent, project, scratch, private

def make_ok_preflight(node_bin=None, node_sha=None, allow_self=True):
    nb = node_bin or DATA["nodeBin"]
    ns = node_sha or DATA["nodeSha"]
    return preflight_mod["make_preflight"](
        expected_receipt=receipt_from_obs(base_obs(ns)),
        observe_runtime=lambda p, c: receipt_from_obs(base_obs(ns)),
        observe_seccomp=lambda c: valid_seccomp(),
        observe_isolation=lambda c: valid_isolation(),
        observe_display=lambda c: valid_display(),
        node_path=nb,
        allow_self_owned_node=allow_self,
        browser_path=nb,
        allow_self_owned_browser=True,
    )

def make_ok_directories(store_parent, project, scratch, private):
    return dirs_mod["make_directories"](
        store_parent=store_parent,
        project=project,
        scratch_parent=scratch,
        private_parent=private,
        first_enrollment=True,
        check_history=lambda *a: None,
    )

def fionread(fd):
    import array
    buf = array.array("i", [0])
    fcntl.ioctl(fd, termios.FIONREAD, buf, True)
    return buf[0]

def wait_for_bytes(fd, expected, timeout=2.0):
    deadline = time.monotonic() + timeout
    while fionread(fd) < expected and time.monotonic() < deadline:
        time.sleep(0.01)
    return fionread(fd)

def run_readiness_with_gate(real_readiness, c, *, on_before_accept=None):
    gen = c.published("console")
    if on_before_accept is not None:
        orig = gen.accept_input
        def wrapped_accept():
            return on_before_accept(orig)
        gen.accept_input = wrapped_accept
    return real_readiness(c)

def spawn_authority(fd, *, commit_log="", accepted_code="", state=None):
    return subprocess.Popen(
        [DATA["nodeBin"], "--input-type=module", "-e", DATA["authorityJs"],
         str(fd), json.dumps(state or AUTH_STATE), commit_log, accepted_code],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        pass_fds=(fd,), cwd=os.getcwd(), env={}, start_new_session=True,
    )

def read_until(fd, needle, timeout=15.0):
    buf = bytearray()
    deadline = time.monotonic() + timeout
    while needle not in buf:
        left = deadline - time.monotonic()
        if left <= 0:
            raise AssertionError(f"timed out waiting for {needle!r}; got {bytes(buf)!r}")
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            continue
        chunk = os.read(fd, 4096)
        if not chunk:
            raise AssertionError(f"EOF waiting for {needle!r}; got {bytes(buf)!r}")
        buf.extend(chunk)
    return bytes(buf)

def write_all(fd, data):
    view = memoryview(data)
    sent = 0
    while sent < len(view):
        n = os.write(fd, view[sent:])
        sent += n

def wait_for_exit(pid, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with open(f"/proc/{pid}/stat", "rb") as fh:
                raw = fh.read()
            end = raw.rfind(b")")
            if raw[end + 2:end + 3] == b"Z":
                return True
        except (FileNotFoundError, ProcessLookupError):
            return True
        time.sleep(0.02)
    return False

def wait_for_waitable_child(pid, timeout=5.0):
    """Wait until all threads of a direct child have exited so waitpid/poll see it."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                return True
        except ChildProcessError:
            return True
        time.sleep(0.02)
    return False

def synth_dirs(sp, pj, sc, pr):
    def fn(c):
        c.publish({"storePlan": {"storeParent": sp, "project": pj, "scratch": sc, "writableBinds": (sc,)},
                   "privatePath": pr})
        return ok(c)
    return fn

def make_adapters(base, *, preflight_fn=None, dirs_fn=None, select_fn=None, console_fn=None,
                  readiness_fn=None, listener_fn=None, agent_fn=None, stage_fn=None,
                  worker=None, accepted_code="", commit_log="", ptys=None, stages=None,
                  enrollment=None, keep_auth=None):
    store_parent, project, scratch, private = (
        os.path.join(base, n) for n in ("sp", "pj", "sc", "pr")
    )
    enr = object() if enrollment is None else enrollment
    def history(c):
        c.publish({"enrollment": enr, "selection": dict(SELECTION)})
        return {"phase": "history", "ok": True}
    def authority(c):
        # Shaped like claude/75-authority-phase (083f7c9): schema, process, stage, binding, updates.
        def open_updates():
            rfd, wfd = os.pipe()
            return os.fdopen(rfd, "rb", buffering=0), os.fdopen(wfd, "wb", buffering=0)
        def close_updates(pair):
            for f in pair:
                if not f.closed:
                    f.close()
            return True
        updates, _updates_w = c.own_stream(open_updates, close_updates)
        stage = c.own_stream(
            lambda: stage_authority(enr, lambda fd: spawn_authority(fd, commit_log=commit_log, accepted_code=accepted_code),
                                    reconcile_history=lambda e: e is enr),
            lambda s: (s.close(), True)[1],
        )
        c.own_child(lambda: stage.authority, subprocess.Popen.kill, lambda p: p.poll() is not None)
        if stages is not None:
            stages.append(stage)
        if keep_auth is not None:
            keep_auth.append(stage.authority)
        c.publish({
            "schema": "strict-launcher-authority/v1",
            "process": stage.authority,
            "stage": stage,
            "binding": dict(STATE),
            "updates": updates,
        })
        return {"phase": "authority", "ok": True}
    def default_select(c):
        def open_term():
            term = PrivateTerminal.open()
            if ptys is not None:
                ptys.append(term)
            return term
        return {"stage": c.published("authority")["stage"], "terminal": open_term}
    kwargs = {"stage_console": stage_console if stage_fn is None else stage_fn}
    if worker is not None:
        kwargs["worker"] = worker
    adapters = {p: ok for p in PHASES}
    adapters["preflight"] = preflight_fn or make_ok_preflight()
    adapters["directories"] = dirs_fn or make_ok_directories(store_parent, project, scratch, private)
    adapters["history"] = history
    adapters["authority"] = authority
    adapters["console"] = console_fn or make_console(select_fn or default_select, **kwargs)
    adapters["readiness"] = readiness_fn or make_readiness(lambda c: {
        "enrollment": c.published("history")["enrollment"],
        "selection": c.published("history")["selection"],
        "authority": c.published("authority")["process"],
        "state": c.published("authority")["binding"],
        "generation": c.published("console"),
    })
    adapters["listener"] = listener_fn or ok
    adapters["agent"] = agent_fn or (lambda c: (c.own_child(lambda: object(), lambda h: None, lambda h: True), ok(c))[1])
    return adapters
`;

function runPy(code, node, storeBase) {
  const payload = JSON.stringify({
    nodeBin: node.bin,
    nodeSha: node.sha,
    nodeVersion: process.versions.node,
    storeBase,
    authorityJs: STANDIN_AUTHORITY,
  });
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-W", "error", "-c", `${PRELUDE}\n${code}\nprint("OK")`], {
    cwd: ROOT,
    input: payload,
    encoding: "utf8",
    env: {},
    timeout: 45_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.equal(res.stderr, "");
  assert.ok(res.stdout.trimEnd().endsWith("OK"), res.stdout);
}

const t = (name, fn) => storeTest(name, linux, async (tCtx) => {
  const node = resolveTestNode();
  const base = storeRoot(tCtx, "c-");
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  fn(node, base);
});

t("console slot stays empty, default adapter refuses, and console never calls poll()", (node, base) => {
  runPy(String.raw`
import pathlib
assert launcher["_ADAPTERS"]["console"] is None
own = {"lib/strict-launcher-console.py", "lib/strict-launcher-console-worker.mjs"}
for top in ("bin", "lib", "hooks", "skills", "agents", ".claude-plugin"):
    root_dir = pathlib.Path(top)
    if not root_dir.exists():
        continue
    for p in root_dir.rglob("*"):
        rel = p.as_posix()
        if not p.is_file() or rel in own:
            continue
        text = p.read_text(encoding="utf-8", errors="replace")
        assert "strict-launcher-console" not in text, rel

# Non-reaping contract: lib/strict-launcher-console.py must never call .poll().
assert ".poll(" not in pathlib.Path("lib/strict-launcher-console.py").read_text(encoding="utf-8")

base, sp, pj, sc, pr = make_dirs()
# Default console refuses prerequisite-unavailable.
ad = make_adapters(base, console_fn=console_mod["console"])
res = rehearse(ad)
assert (res["phase"], res["code"], res["cleanup"]) == ("console", "prerequisite-unavailable", "stopped"), res

# Non-callable select and non-callable stage_console refuse evidence-invalid.
ad = make_adapters(base, console_fn=make_console("not-callable"))
assert rehearse(ad)["code"] == "evidence-invalid"
ad = make_adapters(base, stage_fn="not-callable")
assert rehearse(ad)["code"] == "evidence-invalid"
`, node, base);
});

t("end-to-end console -> readiness -> PTY gating/commands -> launch_report -> clean stop", (node, base) => {
  runPy(String.raw`
before = held_fds()
base, sp, pj, sc, pr = make_dirs()
commit_log = os.path.join(base, "commits.jsonl")
ptys, seen, gate_checked, dup_holders = [], {}, [], []

def open_read(p):
    with open(p, "r", encoding="utf-8") as fh:
        return fh.read()

def close_dup_holders():
    while dup_holders:
        fd = dup_holders.pop()
        try:
            os.close(fd)
        except OSError:
            pass

def listener_check(c):
    gen = c.published("console")
    term = ptys[0]
    seen["owns_fg"] = term.owns_foreground(gen.console)
    seen["lasting"] = any(rec.handle is gen.console and rec.lasting is True for rec in c._supervisor.children)
    # Inspect console child fds, env, cwd, and slave mode.
    child_pid = gen.console.pid
    seen["cwd"] = os.readlink(f"/proc/{child_pid}/cwd")
    with open(f"/proc/{child_pid}/environ", "rb") as fh:
        env_raw = fh.read()
    seen["env"] = env_raw
    # Slave fd was closed in parent after spawn.
    seen["slave_closed"] = term.slave.closed
    # Verify PTY mode remained owner-only 0600.
    slave_st = None
    for fd in os.listdir(f"/proc/{child_pid}/fd"):
        try:
            target = os.readlink(f"/proc/{child_pid}/fd/{fd}")
        except FileNotFoundError:
            continue
        if target.startswith("/dev/pts/"):
            slave_st = os.stat(target)
    seen["pts_mode"] = stat.S_IMODE(slave_st.st_mode) if slave_st else None
    seen["pts_open"] = slave_st is not None

    # After readiness + accept_input completed, banner is already emitted.
    banner = read_until(term.master.fileno(), b"SKELETON STRICT CONTROL\r\n")
    # Pre-gate bytes must have been flushed by accept_input: no approve occurred.
    assert not os.path.exists(commit_log) or open_read(commit_log) == ""
    assert b"Recorded:" not in banner

    # status command returns live state.
    write_all(term.master.fileno(), b"status\r")
    st_out = read_until(term.master.fileno(), b"Phase skeleton")
    assert b"revision 0." in st_out, st_out

    # A skeleton launch cannot permanently revoke the session before fill.
    write_all(term.master.fileno(), b"help\r")
    help_text = read_until(term.master.fileno(), b"without approving.")
    assert b"reshape" not in help_text and b" end" not in help_text, help_text
    for line in (b"end\r", b"yes\r", b"reshape K7M2-QX9D\r"):
        write_all(term.master.fileno(), line)
        assert b"Unknown command" in read_until(term.master.fileno(), b"Unknown command")

    # Multi-line bracketed paste is refused atomically without committing.
    write_all(term.master.fileno(), b"\x1b[200~approve K7M2-QX9D\rstatus\x1b[201~\r")
    rej = read_until(term.master.fileno(), b"Input refused:")
    assert not os.path.exists(commit_log) or open_read(commit_log) == "", rej

    # Valid approval commits via the stand-in authority.
    write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
    rec = read_until(term.master.fileno(), b"Recorded: approve")
    assert b"revision 1" in rec, rec

    # Downstream launch_report() (agent phase's pipe) still works and sees revision 1 / live admissions.
    lrep = gen.launch_report()
    seen["launch_rev"] = lrep.state["revision"]
    seen["launch_phase"] = lrep.state["phase"]
    seen["launch_admissions"] = lrep.state["admissions"]
    return {"phase": c.phase, "ok": True}

def pre_readiness_select(c):
    def open_term():
        term = PrivateTerminal.open()
        ptys.append(term)
        dup_holders.append(os.dup(term.slave.fileno()))
        # Pre-spawn bytes (18 bytes) must stay queued unread until accept_input() flushes them.
        write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
        return term
    return {"stage": c.published("authority")["stage"], "terminal": open_term}

real_readiness = make_readiness(lambda c: {
    "enrollment": c.published("history")["enrollment"],
    "selection": c.published("history")["selection"],
    "authority": c.published("authority")["process"],
    "state": c.published("authority")["binding"],
    "generation": c.published("console"),
})
def gated_readiness(c):
    # Post-spawn, pre-gate bytes (18 more bytes = 36 total) prove ZERO worker reads
    # start before accept_input(), and accept_input() flushes all 36 via tcflush.
    term = ptys[0]
    dup_slave = dup_holders[0]
    write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
    def verify_gate(orig_accept):
        assert wait_for_bytes(dup_slave, 36, timeout=2.0) == 36
        assert select.select([term.master.fileno()], [], [], 0)[0] == [], "banner emitted before accept_input"
        ok_accept = orig_accept()
        assert ok_accept is True
        assert fionread(dup_slave) == 0, "accept_input did not tcflush queued PTY bytes"
        assert orig_accept() is False, "accept_input must be single-use"
        gate_checked.append(True)
        return ok_accept
    return run_readiness_with_gate(real_readiness, c, on_before_accept=verify_gate)

try:
    ad = make_adapters(
        base,
        select_fn=pre_readiness_select,
        readiness_fn=gated_readiness,
        listener_fn=listener_check,
        accepted_code="K7M2-QX9D",
        commit_log=commit_log,
    )
    res = rehearse(ad)
finally:
    close_dup_holders()
assert res is None, res
assert gate_checked == [True], gate_checked
assert seen["owns_fg"] is True, seen
assert seen["lasting"] is True, seen
assert seen["cwd"] == "/", seen
assert seen["env"] == b"", seen
assert seen["slave_closed"] is True, seen
assert seen["pts_open"] is True and seen["pts_mode"] == 0o600, seen
assert seen["launch_rev"] == 1 and seen["launch_phase"] == "fill" and seen["launch_admissions"] == "live", seen
with open(commit_log, "r", encoding="utf-8") as fh:
    lines = [json.loads(l) for l in fh.read().splitlines()]
assert len(lines) == 1 and lines[0]["code"] == "K7M2-QX9D", lines
assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("parent-death cascade kills SIGSTOPped console and ends authority via socket EOF", (node, base) => {
  runPy(String.raw`
base, sp, pj, sc, pr = make_dirs()
info_path = os.path.join(base, "pids.json")
# Keep PTY master open in this parent process so killing mini_launcher does NOT
# deliver SIGHUP+SIGCONT via master hangup; ONLY PR_SET_PDEATHSIG can kill the
# SIGSTOPped console and trigger authority EOF.
term = PrivateTerminal.open()
pids = None
# Run a dedicated mini-launcher child that we SIGKILL after readiness succeeds.
child_script = os.path.join(base, "mini_launcher.py")
with open(child_script, "w", encoding="utf-8") as fh:
    fh.write(
        "import json, os, runpy, signal, subprocess, sys, time\n"
        "from contextlib import ExitStack\n"
        "import socket\n"
        "info_path = sys.argv[1]\n"
        "slave_fd = int(sys.argv[2])\n"
        "slave_io = os.fdopen(slave_fd, 'r+b', buffering=0)\n"
        "DATA = json.loads(sys.stdin.read())\n"
        "launcher = runpy.run_path('lib/strict-launcher.py')\n"
        "preflight_mod = runpy.run_path('lib/strict-launcher-preflight.py')\n"
        "dirs_mod = runpy.run_path('lib/strict-launcher-directories.py')\n"
        "console_mod = runpy.run_path('lib/strict-launcher-console.py')\n"
        "readiness_mod = runpy.run_path('lib/strict-launcher-readiness.py')\n"
        "gen_mod = runpy.run_path('lib/strict-protected-generation.py')\n"
        "seccomp_mod = runpy.run_path('lib/strict-desktop-seccomp.py')\n"
        "runtime_mod = runpy.run_path('lib/strict-runtime-policy.py')\n"
        "stage_authority, stage_console = gen_mod['stage_authority'], gen_mod['stage_console']\n"
        "STATE = {'protocolVersion':2,'projectId':'p','sessionId':'s','reviewRoundId':'r','phase':'skeleton','reviewVersion':'a'*64,'captureVersion':'b'*64,'approvedVersion':None,'approvedCaptureVersion':None,'revision':0}\n"
        "SEL = {k: STATE[k] for k in ('projectId','sessionId','reviewRoundId','phase','reviewVersion','captureVersion','revision')}; SEL['authorityInstanceId'] = 'c'*64\n"
        "obs = {'platform':'Linux','kernel_release':'6.6.0-test','machine':'x86_64','uid':str(os.geteuid()),'gid':str(os.getegid()),'client_role':'pinned-cli','client_entrypoint_sha256':'1'*64,'client_sha256':'2'*64,'client_version':'1.0.0','node_sha256':DATA['nodeSha'],'node_version':DATA['nodeVersion'],'bwrap_sha256':'3'*64,'bwrap_version':'0.9.0','filesystem_type':'ext4','filesystem_source_sha256':'4'*64,'mount_options_sha256':'5'*64,'namespace_types':'user,mnt,pid,net,ipc,uts','userns_max':'1000','unprivileged_userns_clone':'1'}\n"
        "rc = runtime_mod['receipt_from_observations'](obs)\n"
        "sc_obs = {'platform':'Linux','arch':'x86_64','filter_bytes':seccomp_mod['seccomp_program'](),'seccomp_supported':True,'probe':{'status':'ok','seccomp_mode':2,'parent_filters':0,'probe_filters':1,'vsock_errno':seccomp_mod['EAFNOSUPPORT'],'io_uring_errno':seccomp_mod['ENOSYS'],'cleanup':'stopped'}}\n"
        "iso = {k:{'ok':True} for k in ('interop','mnt','session_bus','browser_opener')}\n"
        "disp = {'platform':'Linux','display_vars':{'sandbox':[],'control':{'injected':['DISPLAY','WAYLAND_DISPLAY'],'observed':['DISPLAY','WAYLAND_DISPLAY']}},'display_paths':{'checked':['/tmp/.X11-unix','/mnt/wslg'],'sandbox_errnos':{'/tmp/.X11-unix':2,'/mnt/wslg':2},'control_present':True},'abstract_probe':{'status':'ok','sandbox_errno':111,'control_result':'connected'},'cleanup':'stopped'}\n"
        "enr = object()\n"
        "def ok(c): return {'phase': c.phase, 'ok': True}\n"
        "ad = {p: ok for p in launcher['PHASES']}\n"
        "ad['preflight'] = preflight_mod['make_preflight'](expected_receipt=rc, observe_runtime=lambda p,c: rc, observe_seccomp=lambda c: sc_obs, observe_isolation=lambda c: iso, observe_display=lambda c: disp, node_path=DATA['nodeBin'], allow_self_owned_node=True, browser_path=DATA['nodeBin'], allow_self_owned_browser=True)\n"
        "ad['directories'] = dirs_mod['make_directories'](store_parent=DATA['sp'], project=DATA['pj'], scratch_parent=DATA['sc'], private_parent=DATA['pr'], first_enrollment=True, check_history=lambda *a: None)\n"
        "ad['history'] = lambda c: (c.publish({'enrollment':enr,'selection':SEL}), ok(c))[1]\n"
        "def auth(c):\n"
        "    s = stage_authority(enr, lambda fd: subprocess.Popen([DATA['nodeBin'],'--input-type=module','-e',DATA['authorityJs'],str(fd),json.dumps({**STATE,'admissions':'live'}),'',''], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), cwd=os.getcwd(), env={}, start_new_session=True), reconcile_history=lambda e: e is enr)\n"
        "    c.publish({'schema':'strict-launcher-authority/v1','process':s.authority,'stage':s,'binding':STATE,'updates':None}); return ok(c)\n"
        "ad['authority'] = auth\n"
        "ad['console'] = console_mod['make_console'](lambda c: {'stage':c.published('authority')['stage'],'terminal':lambda: {'tty':slave_io,'acquireCtty':True,'closeAfterSpawn':True,'release':lambda: (slave_io.close(), True)[1]}}, stage_console=stage_console)\n"
        "ad['readiness'] = readiness_mod['make_adapter'](lambda c: {'enrollment':enr,'selection':SEL,'authority':c.published('authority')['process'],'state':STATE,'generation':c.published('console')})\n"
        "def wait_here(c):\n"
        "    g = c.published('console')\n"
        # The parent treats existence as readiness. Publish only after close.
        "    with open(info_path + '.tmp', 'x') as fh: fh.write(json.dumps({'console': g.console.pid, 'authority': g.authority.pid}))\n"
        "    os.replace(info_path + '.tmp', info_path)\n"
        "    time.sleep(30)\n"
        "ad['listener'] = wait_here\n"
        "launcher['rehearse_launcher'](ad)\n"
    )
mini_payload = json.dumps({**DATA, "sp": sp, "pj": pj, "sc": sc, "pr": pr})
proc = subprocess.Popen(
    ["/usr/bin/python3", "-I", "-S", "-B", child_script, info_path, str(term.slave.fileno())],
    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    pass_fds=(term.slave.fileno(),), env={},
)
term.slave.close()
proc.stdin.write(mini_payload.encode())
proc.stdin.close()
try:
    deadline = time.monotonic() + 10
    while not os.path.exists(info_path) and time.monotonic() < deadline:
        assert proc.poll() is None, proc.stderr.read().decode()
        time.sleep(0.05)
    assert os.path.exists(info_path), "mini launcher never reached listener"
    with open(info_path, "r", encoding="utf-8") as fh:
        pids = json.loads(fh.read())
    # SIGSTOP console first so only PR_SET_PDEATHSIG (not socket/pipe EOF) can kill it.
    os.kill(pids["console"], signal.SIGSTOP)
    time.sleep(0.05)
    # Kill only the launcher while term.master remains open here.
    os.kill(proc.pid, signal.SIGKILL)
    proc.wait(5)
    # Both SIGSTOPped console and the stand-in authority (via socketpair EOF) must die promptly.
    assert wait_for_exit(pids["console"], timeout=2.5), f"console {pids['console']} survived launcher SIGKILL"
    assert wait_for_exit(pids["authority"], timeout=2.5), f"authority {pids['authority']} survived launcher SIGKILL"
finally:
    if proc.poll() is None:
        os.kill(proc.pid, signal.SIGKILL)
        proc.wait(5)
    proc.stderr.close()
    if pids is not None:
        for role in ("console", "authority"):
            try:
                os.kill(pids[role], signal.SIGKILL)
            except ProcessLookupError:
                pass
    term.close()
`, node, base);
});

t("terminal master hangup exits console and triggers lost_child before next phase", (node, base) => {
  runPy(String.raw`
base, sp, pj, sc, pr = make_dirs()
before = held_fds()
ptys, auths = [], []
def listener_hangup(c):
    gen = c.published("console")
    term = ptys[0]
    read_until(term.master.fileno(), b"SKELETON STRICT CONTROL\r\n")
    term.master.close()
    assert wait_for_waitable_child(gen.console.pid, timeout=5.0)
    assert wait_for_waitable_child(gen.authority.pid, timeout=5.0)
    return {"phase": c.phase, "ok": True}

ad = make_adapters(base, ptys=ptys, keep_auth=auths, listener_fn=listener_hangup)
res = rehearse(ad)
assert (res["phase"], res["code"], res["cleanup"]) == ("browser", "store-outcome-unknown", "retained"), res
assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("stage/select/terminal boundary single-cause refusals", (node, base) => {
  runPy(String.raw`
before = held_fds()

# Positive control helper (also exercises callable terminal factory form)
def ok_run():
    base, sp, pj, sc, pr = make_dirs()
    assert rehearse(make_adapters(base)) is None

ok_run()
base, sp, pj, sc, pr = make_dirs()
assert rehearse(make_adapters(base, select_fn=lambda c: {"stage": c.published("authority")["stage"], "terminal": PrivateTerminal.open})) is None

# Callable terminal factory raising OSError -> prerequisite-unavailable with zero leaks
base, sp, pj, sc, pr = make_dirs()
def failing_open():
    raise OSError("no ptys")
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": c.published("authority")["stage"], "terminal": failing_open}))
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "prerequisite-unavailable", "stopped"), r

# Missing preflight / directories
base, sp, pj, sc, pr = make_dirs()
ad = make_adapters(base, preflight_fn=ok, dirs_fn=synth_dirs(sp, pj, sc, pr))
r = rehearse(ad)
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

base, sp, pj, sc, pr = make_dirs()
ad = make_adapters(base, dirs_fn=ok)
r = rehearse(ad)
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

# Bad select return shape / None stage / None terminal
for bad in (None, [], {"stage": None}, {"stage": object(), "terminal": object(), "extra": 1}):
    base, sp, pj, sc, pr = make_dirs()
    r = rehearse(make_adapters(base, select_fn=lambda c, b=bad: b))
    assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), (bad, r)

# Factory-only contract: pre-opened dicts and PrivateTerminal instances passed directly are refused.
_release_fn = console_mod["make_console"].__globals__["_release_terminal"]
assert _release_fn({}) is False
assert _release_fn({"release": None}) is False
assert _release_fn({"release": "nope"}) is False
assert _release_fn({"release": lambda: 1}) is False
assert _release_fn(object()) is False
assert _release_fn({"release": lambda: True}) is True

for direct_kind in ("dict", "instance"):
    base, sp, pj, sc, pr = make_dirs()
    _t_direct = PrivateTerminal.open()
    try:
        if direct_kind == "dict":
            r = rehearse(make_adapters(base, select_fn=lambda c, t=_t_direct: {"stage": c.published("authority")["stage"], "terminal": t.descriptor()}))
        else:
            r = rehearse(make_adapters(base, select_fn=lambda c, t=_t_direct: {"stage": c.published("authority")["stage"], "terminal": t}))
        assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), (direct_kind, r)
    finally:
        _t_direct.close()

# Extra key in chosen dict refuses evidence-invalid without running factory.
base, sp, pj, sc, pr = make_dirs()
_extra_called = []
def _extra_factory():
    _extra_called.append(True)
    return PrivateTerminal.open()
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": c.published("authority")["stage"], "terminal": _extra_factory, "extra": 1}))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
assert _extra_called == [], "factory must not run when chosen dict is invalid"

base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": None, "terminal": None}))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": c.published("authority")["stage"], "terminal": None}))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

# Bad stage object refuses without calling factory.
base, sp, pj, sc, pr = make_dirs()
_bad_stage_called = []
def _bad_stage_factory():
    _bad_stage_called.append(True)
    return PrivateTerminal.open()
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": object(), "terminal": _bad_stage_factory}))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
assert _bad_stage_called == [], "factory must not run on bad stage"

# Close at handoff, after the live-authority check and terminal acquisition.
# Closing during selection also sends EOF to the authority, letting its exit
# preempt the closed-stage refusal. The dead-authority case is tested below.
base, sp, pj, sc, pr = make_dirs()
_terms = []
def close_at_handoff(stage, launch_console, **options):
    stage.close()
    return stage_console(stage, launch_console, **options)
try:
    r = rehearse(make_adapters(base, stage_fn=close_at_handoff, ptys=_terms))
    assert (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), r
    assert len(_terms) == 1
    assert _terms[0].slave.closed and _terms[0].master.closed, "terminal not closed on closed stage"
finally:
    for _t in _terms:
        _t.close()

# Interrupted terminal acquisition (SIGTERM raised inside factory after opening PTY)
# still closes the terminal via context.own and refuses cleanly.
base, sp, pj, sc, pr = make_dirs()
_sig_terms = []
def sigterm_in_factory(c):
    def open_then_sigterm():
        t = PrivateTerminal.open()
        _sig_terms.append(t)
        os.kill(os.getpid(), signal.SIGTERM)
        return t
    return {"stage": c.published("authority")["stage"], "terminal": open_then_sigterm}
try:
    r = rehearse(make_adapters(base, select_fn=sigterm_in_factory))
    assert r["phase"] == "console" and r["cleanup"] == "stopped", r
    assert _sig_terms and _sig_terms[0].slave.closed and _sig_terms[0].master.closed, "terminal leaked on SIGTERM during acquisition"
finally:
    for _t in _sig_terms:
        _t.close()

# Helper: stand-in authority owned via own_pinned_child so external .poll() flips cleanup to "unproven"
def make_pinned_authority_adapter(enr, *, rc_seen):
    def pinned_auth(c):
        stage = c.own_stream(
            lambda: stage_authority(
                enr,
                lambda fd: exec_mod["own_pinned_child"](
                    c, DATA["nodeBin"], DATA["nodeSha"],
                    ["--input-type=module", "-e", DATA["authorityJs"], str(fd), json.dumps(AUTH_STATE), "", ""],
                    excluded_roots=(), allow_self_owned=True, pass_fds=(fd,), cwd=os.getcwd(), lasting=True,
                ),
                reconcile_history=lambda e: e is enr,
            ),
            lambda s: (s.close(), True)[1],
        )
        # Spy on own_pinned_child's registered exited callback to prove returncode is still None before teardown.
        child_rec = c._supervisor.children[-1]
        orig_exited = child_rec.exited
        def spy_exited(h):
            if not rc_seen:
                rc_seen.append(h.returncode)
            return orig_exited(h)
        child_rec.exited = spy_exited
        c.publish({
            "schema": "strict-launcher-authority/v1",
            "process": stage.authority,
            "stage": stage,
            "binding": dict(STATE),
            "updates": None,
        })
        return {"phase": "authority", "ok": True}
    return pinned_auth

# Dead authority BEFORE console launch (unreaped! Must NOT be reaped by console)
base, sp, pj, sc, pr = make_dirs()
_terms, _rc_pre = [], []
_enr_pre = object()
def dead_auth_select(c):
    s = c.published("authority")["stage"]
    os.kill(s.authority.pid, signal.SIGKILL)
    assert wait_for_waitable_child(s.authority.pid, timeout=5.0)
    def open_t():
        t = PrivateTerminal.open()
        _terms.append(t)
        return t
    return {"stage": s, "terminal": open_t}
try:
    ad = make_adapters(base, enrollment=_enr_pre, select_fn=dead_auth_select)
    ad["authority"] = make_pinned_authority_adapter(_enr_pre, rc_seen=_rc_pre)
    r = rehearse(ad)
    assert (r["phase"], r["code"], r["cleanup"]) == ("console", "step-failed", "stopped"), r
    assert _rc_pre and _rc_pre[0] is None, f"console reaped authority before teardown: {_rc_pre}"
    assert _terms == [], "factory must not run when authority already exited"
finally:
    for _t in _terms:
        _t.close()

# Authority exits DURING staging (unreaped! Must NOT be reaped by console)
base, sp, pj, sc, pr = make_dirs()
_terms_mid, _rc_mid = [], []
_enr_mid = object()
def mid_stage_kill(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
    def wrap(fds):
        p = launch_console(fds)
        os.kill(stage.authority.pid, signal.SIGKILL)
        assert wait_for_waitable_child(stage.authority.pid, timeout=5.0)
        return p
    return stage_console(stage, wrap, refresh=refresh, launch_check=launch_check, end_report=end_report)
def mid_select(c):
    def open_t():
        t = PrivateTerminal.open()
        _terms_mid.append(t)
        return t
    return {"stage": c.published("authority")["stage"], "terminal": open_t}
try:
    ad = make_adapters(base, enrollment=_enr_mid, select_fn=mid_select, stage_fn=mid_stage_kill)
    ad["authority"] = make_pinned_authority_adapter(_enr_mid, rc_seen=_rc_mid)
    r = rehearse(ad)
    assert (r["phase"], r["code"], r["cleanup"]) == ("console", "step-failed", "stopped"), r
    assert _rc_mid and _rc_mid[0] is None, f"console reaped authority during staging: {_rc_mid}"
    assert _terms_mid[0].slave.closed and _terms_mid[0].master.closed, "terminal not closed on mid-staging authority exit"
finally:
    for _t in _terms_mid:
        _t.close()

# Terminal descriptor shape & type checks (returned by factory)
def bad_term(mutate, expected="evidence-invalid", expect_closed=True, expect_cleanup="stopped"):
    base, sp, pj, sc, pr = make_dirs()
    terms = []
    def sel(c):
        def open_t():
            t = PrivateTerminal.open()
            terms.append(t)
            return mutate(t)
        return {"stage": c.published("authority")["stage"], "terminal": open_t}
    try:
        r = rehearse(make_adapters(base, select_fn=sel))
        assert (r["phase"], r["code"], r["cleanup"]) == ("console", expected, expect_cleanup), r
        if expect_closed:
            assert terms[0].slave.closed and terms[0].master.closed, "terminal not closed before test cleanup"
    finally:
        for t in terms:
            t.close()

# Missing or non-callable release must NOT be reported as cleanup="stopped".
bad_term(lambda t: {**t.descriptor(), "release": None}, expect_closed=False, expect_cleanup="retained")
bad_term(lambda t: {**t.descriptor(), "release": "nope"}, expect_closed=False, expect_cleanup="retained")
bad_term(lambda t: None, expect_closed=False, expect_cleanup="retained")
bad_term(lambda t: [], expect_closed=False, expect_cleanup="retained")
bad_term(lambda t: {**t.descriptor(), "extra": 1})
bad_term(lambda t: {**t.descriptor(), "acquireCtty": 1})
bad_term(lambda t: {**t.descriptor(), "closeAfterSpawn": "yes"})
bad_term(lambda t: {**t.descriptor(), "tty": t.slave.fileno()})  # raw int, not FileIO
bad_term(lambda t: (t.slave.close(), t.descriptor())[1])  # closed FileIO

# Non-PTY FileIO (pipe)
_pipe_rf = []
def pipe_term(c):
    def open_p():
        rfd, wfd = os.pipe()
        rf = os.fdopen(rfd, "rb", buffering=0)
        _pipe_rf.append(rf)
        os.close(wfd)
        return {"tty": rf, "acquireCtty": True, "closeAfterSpawn": True, "release": lambda: (rf.close(), True)[1]}
    return {"stage": c.published("authority")["stage"], "terminal": open_p}
base, sp, pj, sc, pr = make_dirs()
try:
    r = rehearse(make_adapters(base, select_fn=pipe_term))
    assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
finally:
    for _rf in _pipe_rf:
        _rf.close()

# Cooked PTY: each flag (ECHO, ICANON, ISIG) individually refused
for flag in (termios.ECHO, termios.ICANON, termios.ISIG):
    def set_flag(t, f=flag):
        attrs = termios.tcgetattr(t.slave.fileno())
        attrs[3] |= f
        termios.tcsetattr(t.slave.fileno(), termios.TCSANOW, attrs)
        return t.descriptor()
    bad_term(set_flag)

# O_NONBLOCK refused
def set_nonblock(t):
    fd = t.slave.fileno()
    fl = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
    return t.descriptor()
bad_term(set_nonblock)

# O_RDONLY / O_WRONLY refused
for mode in (os.O_RDONLY, os.O_WRONLY):
    _extra_f = []
    def wrong_mode(t, m=mode, ef=_extra_f):
        path = os.readlink(f"/proc/self/fd/{t.slave.fileno()}")
        fd2 = os.open(path, m | os.O_NOCTTY)
        f2 = os.fdopen(fd2, "rb" if m == os.O_RDONLY else "wb", buffering=0)
        ef.append(f2)
        return {"tty": f2, "acquireCtty": True, "closeAfterSpawn": True, "release": lambda: (f2.close(), t.close())[1]}
    try:
        bad_term(wrong_mode)
    finally:
        for _f in _extra_f:
            _f.close()

# 0o620 refused on Candidate B (acquireCtty=True), accepted on Candidate A (acquireCtty=False)
bad_term(lambda t: (os.fchmod(t.slave.fileno(), 0o620), t.descriptor())[1])

base, sp, pj, sc, pr = make_dirs()
ptys_a = []
def sel_a(c):
    def open_a():
        t = PrivateTerminal.open()
        os.fchmod(t.slave.fileno(), 0o620)
        ptys_a.append(t)
        d = t.descriptor()
        d["acquireCtty"] = False
        return d
    return {"stage": c.published("authority")["stage"], "terminal": open_a}
assert rehearse(make_adapters(base, select_fn=sel_a)) is None

# 0o606 refused on Candidate A (world access)
def bad_a_world(t):
    os.fchmod(t.slave.fileno(), 0o606)
    d = t.descriptor()
    d["acquireCtty"] = False
    return d
bad_term(bad_a_world)

# acquireCtty=True on a PTY already owned by another session fails step-failed with zero leaks
base, sp, pj, sc, pr = make_dirs()
holder_m, holder_s = os.openpty()
os.fchmod(holder_s, 0o600)
tty.setraw(holder_s)
ready_r, ready_w = os.pipe()
holder = subprocess.Popen(
    ["/usr/bin/python3", "-I", "-S", "-c",
     "import fcntl, os, sys, termios, time\n"
     "os.setsid()\n"
     "fcntl.ioctl(int(sys.argv[1]), termios.TIOCSCTTY, 0)\n"
     "os.write(int(sys.argv[2]), b'1'); os.close(int(sys.argv[2]))\n"
     "time.sleep(10)\n",
     str(holder_s), str(ready_w)],
    pass_fds=(holder_s, ready_w), close_fds=True, env={},
)
os.close(ready_w)
assert os.read(ready_r, 1) == b"1"
os.close(ready_r)
holder_sf = os.fdopen(holder_s, "r+b", buffering=0)
holder_mf = os.fdopen(holder_m, "r+b", buffering=0)
try:
    def stolen_pty_select(c):
        return {"stage": c.published("authority")["stage"],
                "terminal": lambda: {"tty": holder_sf, "acquireCtty": True, "closeAfterSpawn": True, "release": lambda: (holder_sf.close(), True)[1]}}
    r = rehearse(make_adapters(base, select_fn=stolen_pty_select))
    assert (r["phase"], r["code"], r["cleanup"]) == ("console", "step-failed", "stopped"), r
finally:
    holder.kill()
    holder.wait(5)
    holder_sf.close()
    holder_mf.close()
assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("pinned Node, worker, bad stage_console, instant-crash worker, and deadline refusals", (node, base) => {
  runPy(String.raw`
before = held_fds()

# Missing Node binary
base, sp, pj, sc, pr = make_dirs()
gone_node = os.path.join(base, "no-node")
def fake_pf(c):
    c.publish({"node": {"path": gone_node, "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
    return ok(c)
r = rehearse(make_adapters(base, preflight_fn=fake_pf, dirs_fn=synth_dirs(sp, pj, sc, pr)))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

# Wrong Node sha256 does not consume the stage
base, sp, pj, sc, pr = make_dirs()
taken = []
def bad_sha_pf(c):
    c.publish({"node": {"path": DATA["nodeBin"], "sha256": "0" * 64, "allowSelfOwned": True}})
    return ok(c)
def spy_select(c):
    s = c.published("authority")["stage"]
    orig_take = s._take
    def spy():
        taken.append(True)
        return orig_take()
    s._take = spy
    def open_t():
        return PrivateTerminal.open()
    return {"stage": s, "terminal": open_t}
r = rehearse(make_adapters(base, preflight_fn=bad_sha_pf, dirs_fn=synth_dirs(sp, pj, sc, pr), select_fn=spy_select))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
assert taken == [], "bad Node sha256 must not consume stage"

# Node inside excluded root (project): pre-check refuses before select/stage.
base, sp, pj, sc, pr = make_dirs()
proj_node = os.path.join(pj, "node")
with open(DATA["nodeBin"], "rb") as _src, open(proj_node, "wb") as _dst:
    _dst.write(_src.read())
os.chmod(proj_node, 0o755)
def proj_pf(c):
    c.publish({"node": {"path": proj_node, "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
    return ok(c)
r = rehearse(make_adapters(base, preflight_fn=proj_pf, dirs_fn=synth_dirs(sp, pj, sc, pr)))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r

# Spawn-time excluded_roots check: bypass _open_pinned_executable pre-check so
# only _own_pinned_child enforces excluded_roots when spawning the worker.
base, sp, pj, sc, pr = make_dirs()
proj_node_2 = os.path.join(pj, "node")
with open(DATA["nodeBin"], "rb") as _src, open(proj_node_2, "wb") as _dst:
    _dst.write(_src.read())
os.chmod(proj_node_2, 0o755)
def proj_pf_2(c):
    c.publish({"node": {"path": proj_node_2, "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
    return ok(c)
_c_globals_ex = console_mod["make_console"].__globals__
_orig_open_pin = _c_globals_ex["_open_pinned_executable"]
_c_globals_ex["_open_pinned_executable"] = lambda *a, **kw: open(proj_node_2, "rb")
try:
    r = rehearse(make_adapters(base, preflight_fn=proj_pf_2, dirs_fn=synth_dirs(sp, pj, sc, pr)))
finally:
    _c_globals_ex["_open_pinned_executable"] = _orig_open_pin
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), r

# Missing worker and symlink worker
base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, worker=os.path.join(base, "missing-worker.mjs")))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

sym_worker = os.path.join(base, "sym-worker.mjs")
os.symlink(os.path.abspath("lib/strict-launcher-console-worker.mjs"), sym_worker)
r = rehearse(make_adapters(base, worker=sym_worker))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r

# stage_console passing wrong fd count (4 instead of 7)
base, sp, pj, sc, pr = make_dirs()
def bad_stage_4(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
    assert refresh is True and launch_check is True and end_report is True
    return stage_console(stage, lambda fds: launch_console(fds[:4]), refresh=True, launch_check=True, end_report=True)
r = rehearse(make_adapters(base, stage_fn=bad_stage_4))
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), r

# stage_console passing wrong fd type/mode (swap socket into pipe slot)
base, sp, pj, sc, pr = make_dirs()
def bad_stage_swap(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
    return stage_console(stage, lambda fds: launch_console((fds[1], fds[0], *fds[2:])), refresh=True, launch_check=True, end_report=True)
r = rehearse(make_adapters(base, stage_fn=bad_stage_swap))
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), r

# Only the seventh descriptor, the end report, has the wrong type or direction
for wrong in ("type", "direction"):
    base, sp, pj, sc, pr = make_dirs()
    pipe_r, pipe_w = os.pipe()
    null = os.open(os.devnull, os.O_WRONLY)
    swapped = []
    def bad_stage_end(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
        def launch(fds):
            assert len(fds) == 7, fds
            swapped.append(wrong)
            return launch_console((*fds[:6], null if wrong == "type" else pipe_r))
        return stage_console(stage, launch, refresh=True, launch_check=True, end_report=True)
    r = rehearse(make_adapters(base, stage_fn=bad_stage_end))
    for fd in (pipe_r, pipe_w, null):
        os.close(fd)
    assert swapped == [wrong] and (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), (wrong, r)

# stage_console raising after spawn still stops console cleanly and leaks zero fds
base, sp, pj, sc, pr = make_dirs()
spawned_pids = []
def raising_after_spawn(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
    def wrap(fds):
        p = launch_console(fds)
        spawned_pids.append(p.pid)
        return p
    gen = stage_console(stage, wrap, refresh=True, launch_check=True, end_report=True)
    gen.close_reports()
    raise RuntimeError("boom after spawn")
r = rehearse(make_adapters(base, stage_fn=raising_after_spawn))
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "step-failed", "stopped"), r
assert spawned_pids and wait_for_exit(spawned_pids[0], timeout=5.0)

# Instant-crash worker: non-destructive waitid(WNOWAIT) preserves own_pinned_child cleanup="stopped"
base, sp, pj, sc, pr = make_dirs()
crash_worker = os.path.join(base, "crash.mjs")
with open(crash_worker, "w", encoding="utf-8") as fh:
    fh.write("process.exit(1);\n")
r = rehearse(make_adapters(base, worker=crash_worker))
assert r["phase"] in ("console", "readiness") and r["code"] == "step-failed" and r["cleanup"] == "stopped", r
# Direct deterministic check: _child_exited_non_destructive must not reap the child.
_exited_fn = console_mod["make_console"].__globals__["_child_exited_non_destructive"]
_p = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", "pass"])
assert wait_for_exit(_p.pid, timeout=5.0)
assert _exited_fn(_p) is True
assert _p.returncode is None, f"expected unreaped child, got returncode={_p.returncode}"
_p.wait(5)

# Expired deadline
base, sp, pj, sc, pr = make_dirs()
def expired_console(c):
    time.sleep(0.2)
    return make_console(lambda ctx: {"stage": ctx.published("authority")["stage"],
                                     "terminal": PrivateTerminal.open})(c)
r = rehearse(make_adapters(base, console_fn=expired_console), deadlines={"console": 0.05})
assert r["phase"] == "console" and r["code"] == "deadline-exceeded", r

# Teardown closes unread report and challenge pipes when readiness never runs.
base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, readiness_fn=lambda c: {"phase": "readiness", "ok": False, "code": "prerequisite-unavailable"}))
assert (r["phase"], r["code"], r["cleanup"]) == ("readiness", "prerequisite-unavailable", "stopped"), r

assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("idle console exits promptly on authority death with zero keystrokes", (node, base) => {
  runPy(String.raw`
before = held_fds()
base, sp, pj, sc, pr = make_dirs()
ptys = []
def listener_kill_auth(c):
    gen = c.published("console")
    term = ptys[0]
    read_until(term.master.fileno(), b"SKELETON STRICT CONTROL\r\n")
    # Send NO keystrokes: epoll-backed tty.ReadStream must exit promptly when authority dies.
    os.kill(gen.authority.pid, signal.SIGKILL)
    assert wait_for_waitable_child(gen.authority.pid, timeout=2.0)
    assert wait_for_waitable_child(gen.console.pid, timeout=2.0), "idle console hung after authority death"
    return {"phase": c.phase, "ok": True}

ad = make_adapters(base, ptys=ptys, listener_fn=listener_kill_auth)
res = rehearse(ad)
assert (res["phase"], res["code"], res["cleanup"]) == ("browser", "store-outcome-unknown", "retained"), res
assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("an unused gate closes after proven exits, even when a possible write keeps the files", (node, base) => {
  runPy(String.raw`
for opened in (False, True):
    base, sp, pj, sc, pr = make_dirs()
    kept = []
    def unused(c):
        gen = c.published("console")
        cells = dict(zip(gen.accept_input.__code__.co_freevars, gen.accept_input.__closure__))
        kept.append((gen, cells["gate"].cell_contents))
        assert not kept[0][1]["write"].closed and not kept[0][1]["flush"].closed
        # The attempt counts even if the signal never reaches the console's own gate.
        assert not opened or c.accept_input(lambda: False) is False
        return {"phase": "readiness", "ok": False, "code": "step-failed"}
    res = rehearse(make_adapters(base, readiness_fn=unused))
    assert (res["phase"], res["code"], res["cleanup"]) == (
        ("readiness", "store-outcome-unknown", "retained") if opened else ("readiness", "step-failed", "stopped")), res
    assert bool(os.listdir(sc)) == opened and bool(os.listdir(pr)) == opened, "only a possible write keeps the files"
    assert all(kept[0][1][key].closed for key in ("read", "write", "flush")), ("the gate stayed open", opened)
`, node, base);
});

t("refused readiness, dead-peer accept_input, malformed gate frames, and premature gate leave input closed", (node, base) => {
  runPy(String.raw`
before = held_fds()

# Case A: launcher refuses at readiness without calling accept_input().
base, sp, pj, sc, pr = make_dirs()
commit_log = os.path.join(base, "refused-commits.jsonl")
ptys = []
def refusing_readiness(c):
    write_all(ptys[0].master.fileno(), b"approve K7M2-QX9D\r")
    return {"phase": "readiness", "ok": False, "code": "prerequisite-unavailable"}
res = rehearse(make_adapters(base, ptys=ptys, readiness_fn=refusing_readiness, accepted_code="K7M2-QX9D", commit_log=commit_log))
assert (res["phase"], res["code"], res["cleanup"]) == ("readiness", "prerequisite-unavailable", "stopped"), res
assert not os.path.exists(commit_log)

# Case B: accept_input() returns False when console or authority dies before the gate fires.
for target in ("console", "authority"):
    base, sp, pj, sc, pr = make_dirs()
    seen_accept = []
    def dead_before_accept(c, tgt=target, sa=seen_accept):
        gen = c.published("console")
        proc = gen.console if tgt == "console" else gen.authority
        os.kill(proc.pid, signal.SIGKILL)
        assert wait_for_waitable_child(proc.pid, timeout=2.0)
        sa.append(gen.accept_input())
        return {"phase": "readiness", "ok": False, "code": "step-failed"}
    res = rehearse(make_adapters(base, readiness_fn=dead_before_accept))
    assert (res["phase"], res["code"], res["cleanup"]) == ("readiness", "step-failed", "stopped"), res
    assert seen_accept == [False], (target, seen_accept)

# Case C: direct worker gate-frame tests (positive control + 4 refusal frames).
def run_direct_gate(mode):
    base, sp, pj, sc, pr = make_dirs()
    clog = os.path.join(base, f"direct-{mode}.jsonl")
    term = PrivateTerminal.open()
    dup_slave = os.dup(term.slave.fileno())
    gate_r, gate_w = os.pipe()
    auth_sock, con_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    init_r, init_w = os.pipe()
    rs_r, rs_w = os.pipe()
    rr_r, rr_w = os.pipe()
    ls_r, ls_w = os.pipe()
    lr_r, lr_w = os.pipe()
    end_r, end_w = os.pipe()
    auth_proc = None
    worker_proc = None
    try:
        auth_proc = spawn_authority(auth_sock.fileno(), commit_log=clog, accepted_code="K7M2-QX9D")
        auth_sock.close()
        worker_proc = subprocess.Popen(
            [DATA["nodeBin"], os.path.abspath("lib/strict-launcher-console-worker.mjs"),
             *map(str, (con_sock.fileno(), init_w, rs_r, rr_w, ls_r, lr_w, end_w, term.slave.fileno(), gate_r))],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            pass_fds=(con_sock.fileno(), init_w, rs_r, rr_w, ls_r, lr_w, end_w, term.slave.fileno(), gate_r),
            cwd="/", env={}, start_new_session=True,
        )
        con_sock.close()
        for fd in (init_w, rs_r, rr_w, ls_r, lr_w, end_w, gate_r):
            os.close(fd)
        term.slave.close()
        # Drain initial report through EOF.
        init_buf = bytearray()
        while True:
            chunk = os.read(init_r, 1024)
            if not chunk:
                break
            init_buf.extend(chunk)
        assert json.loads(init_buf.decode("utf-8"))["admissions"] == "live"
        # Queue 18 bytes in PTY before gate.
        write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
        assert wait_for_bytes(dup_slave, 18, timeout=2.0) == 18
        if mode == "premature":
            os.write(gate_w, b"\x01")
            os.close(gate_w)
            gate_w = None
            rc = worker_proc.wait(timeout=3.0)
            assert rc == 4, (mode, rc)
            assert select.select([term.master.fileno()], [], [], 0)[0] == [], "premature gate emitted banner"
            assert fionread(dup_slave) == 18, "premature gate read terminal bytes"
            assert not os.path.exists(clog)
            return
        if mode == "premature_split":
            # Send 0x01 BEFORE readiness closes, then send EOF after readiness reply closes
            # (or after the worker already exited 4 on the early byte).
            os.write(gate_w, b"\x01")
            try:
                os.write(rs_w, os.urandom(32))
            except BrokenPipeError:
                pass
            os.close(rs_w)
            rs_w = None
            while True:
                try:
                    chunk = os.read(rr_r, 1024)
                except OSError:
                    break
                if not chunk:
                    break
            os.close(gate_w)
            gate_w = None
            rc = worker_proc.wait(timeout=3.0)
            assert rc == 4, (mode, rc)
            assert select.select([term.master.fileno()], [], [], 0)[0] == [], "premature_split gate emitted banner"
            assert fionread(dup_slave) == 18, "premature_split gate read terminal bytes"
            assert not os.path.exists(clog)
            return
        # Exchange readiness challenge and drain reply through EOF.
        os.write(rs_w, os.urandom(32))
        os.close(rs_w)
        rs_w = None
        rr_buf = bytearray()
        while True:
            chunk = os.read(rr_r, 1024)
            if not chunk:
                break
            rr_buf.extend(chunk)
        assert json.loads(rr_buf.decode("utf-8"))["state"]["admissions"] == "live"
        if mode == "valid":
            termios.tcflush(dup_slave, termios.TCIFLUSH)
            os.write(gate_w, b"\x01")
            os.close(gate_w)
            gate_w = None
            read_until(term.master.fileno(), b"SKELETON STRICT CONTROL\r\n")
            write_all(term.master.fileno(), b"status\r")
            read_until(term.master.fileno(), b"Phase skeleton")
            assert not os.path.exists(clog)
            return
        payload = {"empty": b"", "wrong_byte": b"\x02", "extra_bytes": b"\x01\x01"}[mode]
        if payload:
            os.write(gate_w, payload)
        os.close(gate_w)
        gate_w = None
        rc = worker_proc.wait(timeout=3.0)
        assert rc == 4, (mode, rc)
        assert select.select([term.master.fileno()], [], [], 0)[0] == [], f"{mode} emitted banner"
        assert fionread(dup_slave) == 18, f"{mode} read terminal bytes"
        assert not os.path.exists(clog)
    finally:
        for fd in (gate_w, init_r, rs_w, rr_r, ls_w, lr_r, end_r, dup_slave):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        if worker_proc is not None and worker_proc.poll() is None:
            worker_proc.kill()
            worker_proc.wait(timeout=3.0)
        if auth_proc is not None and auth_proc.poll() is None:
            auth_proc.kill()
            auth_proc.wait(timeout=3.0)
        for s in (auth_sock, con_sock):
            try:
                s.close()
            except OSError:
                pass
        term.close()

for m in ("valid", "empty", "wrong_byte", "extra_bytes", "premature", "premature_split"):
    run_direct_gate(m)

assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("launch_report reflects revoked admissions after end -> yes", (node, base) => {
  runPy(String.raw`
# Ending a session requires the ordinary, already approved fill path.
STATE.update(phase="fill", revision=1, approvedVersion=STATE["reviewVersion"],
             approvedCaptureVersion=STATE["captureVersion"])
AUTH_STATE.update(STATE)
SELECTION.update(phase="fill", revision=1)
before = held_fds()
base, sp, pj, sc, pr = make_dirs()
ptys, seen = [], {}
def listener_revoke(c):
    gen = c.published("console")
    term = ptys[0]
    read_until(term.master.fileno(), b"SKELETON STRICT CONTROL\r\n")
    write_all(term.master.fileno(), b"end\r")
    read_until(term.master.fileno(), b"Type yes to continue")
    write_all(term.master.fileno(), b"yes\r")
    read_until(term.master.fileno(), b"New decisions are now closed")
    lrep = gen.launch_report()
    seen["admissions"] = lrep.state["admissions"]
    return {"phase": c.phase, "ok": True}

res = rehearse(make_adapters(base, ptys=ptys, listener_fn=listener_revoke))
assert res is None, res
assert seen["admissions"] == "revoked", seen
assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("only a confirmed end reaches the launcher, which then stops and never restarts", (node, base) => {
  runPy(String.raw`
STATE.update(phase="fill", revision=1, approvedVersion=STATE["reviewVersion"],
             approvedCaptureVersion=STATE["captureVersion"])
AUTH_STATE.update(STATE)
SELECTION.update(phase="fill", revision=1)
before = held_fds()

def run(act, restarts):
    base, sp, pj, sc, pr = make_dirs()
    ptys, seen, launches = [], {}, []
    def agent(c):
        gen, fd = c.published("console"), ptys[-1].master.fileno()
        launches.append(gen)
        c.own_child(lambda: object(), lambda h: None, lambda h: seen.get("stopped", False))
        read_until(fd, b"SKELETON STRICT CONTROL\r\n")
        write_all(fd, b"end\r")
        asked = read_until(fd, b"Type yes to continue")
        assert b"have the launcher stop the agent?" in asked, asked
        assert gen.end.poll(0.2) is None, "a question is not an answer"
        act(gen, fd)
        return ok(c)
    def stop(c):
        seen.setdefault("ends", []).append(c.session_end())
        seen["stopped"] = True
        return ok(c)
    def restart(c):
        c.publish("proof")
        return ok(c)
    ad = make_adapters(base, ptys=ptys, agent_fn=agent)
    ad.update(stop=stop, restart=restart)
    return rehearse(ad, restarts=restarts), seen["ends"], len(launches)

def confirm(gen, fd):
    write_all(fd, b"yes\r")
    read_until(fd, b"the launcher has been asked to stop the agent")
def cancel(gen, fd):
    write_all(fd, b"no\r")
    read_until(fd, b"Cancelled.")
    gen.console.kill()
for act, restarts, expected in ((confirm, 1, "ended"), (cancel, 0, "absent")):
    found = run(act, restarts)
    assert found == (None, [expected], 1), (act.__name__, found)
assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});

t("foreign PTY uid and invalid Generation objects refuse evidence-invalid", (node, base) => {
  runPy(String.raw`
before = held_fds()

# Foreign PTY st_uid check on _validate_terminal_tty (positive control + foreign uid).
_c_globals = console_mod["make_console"].__globals__
_validate_tty = _c_globals["_validate_terminal_tty"]
_c_os = _c_globals["os"]
_orig_fstat = _c_os.fstat
_t = PrivateTerminal.open()
try:
    _fd = _t.slave.fileno()
    assert _validate_tty(_t.slave, acquire_ctty=True, excluded_roots=()) == _fd
    class _FakeStat:
        def __init__(self, real):
            self.st_mode = real.st_mode
            self.st_uid = _c_os.geteuid() + 1
    def _fake_fstat(fd):
        real = _orig_fstat(fd)
        return _FakeStat(real) if fd == _fd else real
    _c_os.fstat = _fake_fstat
    try:
        assert _validate_tty(_t.slave, acquire_ctty=True, excluded_roots=()) is None
    finally:
        _c_os.fstat = _orig_fstat
finally:
    _t.close()

# _validate_generation single-cause refusals via wrapped stage_fn.
def bad_gen(name, mutate):
    base, sp, pj, sc, pr = make_dirs()
    def wrap_stage(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
        gen = stage_console(stage, launch_console, refresh=refresh, launch_check=launch_check, end_report=end_report)
        return mutate(gen)
    res = rehearse(make_adapters(base, stage_fn=wrap_stage))
    assert (res["phase"], res["code"], res["cleanup"]) == ("console", "evidence-invalid", "stopped"), (name, res)

def _drop_close_reports(g):
    class _NoClose:
        enrollment = g.enrollment
        authority = g.authority
        console = g.console
        reader = g.reader
        restart = g.restart
        launch = g.launch
        end = g.end
    g.close_reports()
    return _NoClose()

bad_gen("missing_close_reports", _drop_close_reports)
bad_gen("wrong_enrollment", lambda g: (setattr(g, "enrollment", object()), g)[1])
bad_gen("wrong_authority", lambda g: (setattr(g, "authority", object()), g)[1])
bad_gen("wrong_console", lambda g: (setattr(g, "console", object()), g)[1])
bad_gen("closed_reader", lambda g: (g.reader.close(), g)[1])
bad_gen("closed_restart_request", lambda g: (g.restart.request.close(), g)[1])
bad_gen("closed_restart_reader", lambda g: (g.restart.reader.close(), g)[1])
bad_gen("closed_launch_request", lambda g: (g.launch.request.close(), g)[1])
bad_gen("closed_launch_reader", lambda g: (g.launch.reader.close(), g)[1])
bad_gen("closed_end_reader", lambda g: (g.end.reader.close(), g)[1])
def _drop_end(g):
    g.end.close()
    g.end = None
    return g
bad_gen("missing_end", _drop_end)

assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});
