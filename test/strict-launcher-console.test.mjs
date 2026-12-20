// #75 (sts-r6in): provisional console phase adapter tests. Runs over real
// sockets, pipes, PTYs, and pinned Node processes via the launcher test seam.
// Uses stage_authority/stage_console from lib/strict-protected-generation.py
// when present (#75 comment 7877138852 / 53b67cc); otherwise uses an exact
// test shim reusing the real Generation, _Challenge, and _pipe helpers.
// Strict remains unverified.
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

USES_REAL_STAGE = "stage_console" in gen_mod and "stage_authority" in gen_mod
if os.environ.get("REQUIRE_REAL_STAGE_CONSOLE") == "1" and not USES_REAL_STAGE:
    raise AssertionError("expected real stage_console in lib/strict-protected-generation.py")
if USES_REAL_STAGE:
    stage_authority = gen_mod["stage_authority"]
    stage_console = gen_mod["stage_console"]
else:
    # Exact test shim of #75 comment 7877138852 / 53b67cc reusing real Generation, _Challenge, _pipe.
    _Generation = gen_mod["Generation"]
    _Challenge = gen_mod["_Challenge"]
    _pipe = gen_mod["_pipe"]

    class _AuthorityStage:
        def __init__(self, enrollment, authority, reconcile_history, console_end, descriptors):
            self.enrollment, self.authority, self.reconcile_history = enrollment, authority, reconcile_history
            self.descriptors = frozenset(descriptors)
            self._console_end = console_end

        def _take(self):
            console_end, self._console_end = self._console_end, None
            if console_end is None:
                raise RuntimeError("console already staged or stage closed")
            return console_end

        def close(self):
            console_end, self._console_end = self._console_end, None
            if console_end is not None:
                console_end.close()

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            self.close()

    def stage_authority(enrollment, launch_authority, *, reconcile_history):
        if enrollment is None or not callable(reconcile_history) or reconcile_history(enrollment) is not True:
            raise RuntimeError("store-outcome-unknown")
        with ExitStack() as peers:
            left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
            peers.enter_context(left)
            peers.enter_context(right)
            descriptors = {os.readlink(f"/proc/self/fd/{left.fileno()}")}
            authority = launch_authority(left.fileno())
            left.close()
            stage = _AuthorityStage(enrollment, authority, reconcile_history, right, descriptors)
            peers.pop_all()
            return stage

    def stage_console(stage, launch_console, *, refresh=False, launch_check=False):
        take = getattr(stage, "_take", None)
        if take is None:
            raise RuntimeError("authority stage unavailable")
        with ExitStack() as peers, ExitStack() as reports:
            right = peers.enter_context(take())
            descriptors = set(stage.descriptors)
            reader, write = _pipe(peers, reports, parent_reads=True)
            console_fds = (right.fileno(), write)

            def challenge():
                nonlocal console_fds
                request, signal_read = _pipe(peers, reports, parent_reads=False)
                response, response_write = _pipe(peers, reports, parent_reads=True)
                console_fds += (signal_read, response_write)
                return _Challenge(request, response)

            restart = challenge() if refresh else None
            launch = challenge() if launch_check else None
            descriptors.update(os.readlink(f"/proc/self/fd/{fd}") for fd in console_fds)
            console = launch_console(console_fds)
            generation = _Generation(
                stage.enrollment, stage.authority, console, reader, frozenset(descriptors),
                reconcile_history=stage.reconcile_history, launch=launch, restart=restart,
            )
            peers.close()
            reports.pop_all()
            return generation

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

def make_dirs():
    base = tempfile.mkdtemp(prefix="cp-", dir=DATA["storeBase"])
    store_parent = os.path.join(base, "sp")
    project = os.path.join(base, "pj")
    scratch = os.path.join(base, "sc")
    private = os.path.join(base, "pr")
    for p in (store_parent, project):
        os.makedirs(p, mode=0o700)
        os.chmod(p, 0o700)
    return base, store_parent, project, scratch, private

def make_ok_preflight(node_bin=None, node_sha=None, allow_self=True):
    nb = node_bin or DATA["nodeBin"]
    ns = node_sha or DATA["nodeSha"]
    return preflight_mod["make_preflight"](
        expected_receipt=receipt_from_obs(base_obs(ns)),
        observe_runtime=lambda p, c: receipt_from_obs(base_obs(ns)),
        observe_seccomp=lambda c: valid_seccomp(),
        observe_isolation=lambda c: valid_isolation(),
        node_path=nb,
        allow_self_owned_node=allow_self,
    )

def make_ok_directories(store_parent, project, scratch, private):
    return dirs_mod["make_directories"](
        store_parent=store_parent,
        project=project,
        scratch_path=scratch,
        private_path=private,
        first_enrollment=True,
        check_history=lambda *a: None,
    )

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
        updates, _updates_w = c.own(open_updates, close_updates)
        stage = c.own(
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
        term = PrivateTerminal.open()
        if ptys is not None:
            ptys.append(term)
        return {"stage": c.published("authority")["stage"], "terminal": term.descriptor()}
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
    env: process.env.REQUIRE_REAL_STAGE_CONSOLE === "1" ? { REQUIRE_REAL_STAGE_CONSOLE: "1" } : {},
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

t("console slot stays empty, default adapter refuses, and missing stage_console refuses", (node, base) => {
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

base, sp, pj, sc, pr = make_dirs()
# Default console refuses prerequisite-unavailable.
ad = make_adapters(base, console_fn=console_mod["console"])
res = rehearse(ad)
assert (res["phase"], res["code"], res["cleanup"]) == ("console", "prerequisite-unavailable", "stopped"), res

# Explicit None stage_console when library lacks it refuses prerequisite-unavailable.
fake_gen = {}
old_gen = console_mod["make_console"].__globals__["_GENERATION"]
console_mod["make_console"].__globals__["_GENERATION"] = fake_gen
try:
    ad = make_adapters(base, console_fn=make_console(lambda c: (_ for _ in ()).throw(AssertionError("should not call select"))))
    res = rehearse(ad)
    assert (res["phase"], res["code"], res["cleanup"]) == ("console", "prerequisite-unavailable", "stopped"), res
finally:
    console_mod["make_console"].__globals__["_GENERATION"] = old_gen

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
ptys, seen = [], {}

def listener_check(c):
    gen = c.published("console")
    term = ptys[0]
    seen["owns_fg"] = term.owns_foreground(gen.console)
    # Inspect console child fds, env, cwd, and slave mode.
    child_pid = gen.console.pid
    seen["cwd"] = os.readlink(f"/proc/{child_pid}/cwd")
    with open(child_pid_env := f"/proc/{child_pid}/environ", "rb") as fh:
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

    # After readiness completed, banner is already emitted.
    banner = read_until(term.master.fileno(), b"SKELETON STRICT CONTROL\r\n")
    # Pre-readiness bytes must have been discarded: no approve occurred.
    assert not os.path.exists(commit_log) or open_read(commit_log) == ""
    assert b"Recorded:" not in banner

    # status command returns live state.
    write_all(term.master.fileno(), b"status\r")
    st_out = read_until(term.master.fileno(), b"Phase skeleton")
    assert b"revision 0." in st_out, st_out

    # Multi-line bracketed paste is refused atomically without committing.
    write_all(term.master.fileno(), b"\x1b[200~approve K7M2-QX9D\rstatus\x1b[201~\r")
    rej = read_until(term.master.fileno(), b"Input refused:")
    assert not os.path.exists(commit_log) or open_read(commit_log) == "", rej

    # Valid approval commits via the stand-in authority.
    write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
    rec = read_until(term.master.fileno(), b"Recorded: approve")
    assert b"revision 1" in rec, rec

    # Downstream launch_report() (agent phase's pipe) still works and sees revision 1.
    lrep = gen.launch_report()
    seen["launch_rev"] = lrep.state["revision"]
    seen["launch_phase"] = lrep.state["phase"]
    return {"phase": c.phase, "ok": True}

def open_read(p):
    with open(p, "r", encoding="utf-8") as fh:
        return fh.read()

def pre_readiness_select(c):
    term = PrivateTerminal.open()
    ptys.append(term)
    # Pre-spawn bytes exercise kernel termios.tcflush(TCIFLUSH) before spawn.
    write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
    return {"stage": c.published("authority")["stage"], "terminal": term.descriptor()}

real_readiness = make_readiness(lambda c: {
    "enrollment": c.published("history")["enrollment"],
    "selection": c.published("history")["selection"],
    "authority": c.published("authority")["process"],
    "state": c.published("authority")["binding"],
    "generation": c.published("console"),
})
def gated_readiness(c):
    # Post-spawn, pre-readiness bytes exercise the worker's !admittingCommands gate.
    term = ptys[0]
    write_all(term.master.fileno(), b"approve K7M2-QX9D\r")
    time.sleep(0.15)
    return real_readiness(c)

ad = make_adapters(
    base,
    select_fn=pre_readiness_select,
    readiness_fn=gated_readiness,
    listener_fn=listener_check,
    accepted_code="K7M2-QX9D",
    commit_log=commit_log,
)
res = rehearse(ad)
assert res is None, res
assert seen["owns_fg"] is True, seen
assert seen["cwd"] == "/", seen
assert seen["env"] == b"", seen
assert seen["slave_closed"] is True, seen
assert seen["pts_open"] is True and seen["pts_mode"] == 0o600, seen
assert seen["launch_rev"] == 1 and seen["launch_phase"] == "fill", seen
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
        "if 'stage_console' in gen_mod:\n"
        "    stage_authority, stage_console = gen_mod['stage_authority'], gen_mod['stage_console']\n"
        "else:\n"
        "    _G, _C, _P = gen_mod['Generation'], gen_mod['_Challenge'], gen_mod['_pipe']\n"
        "    class _S:\n"
        "        def __init__(self, e, a, r, c, d): self.enrollment, self.authority, self.reconcile_history, self._c, self.descriptors = e, a, r, c, frozenset(d)\n"
        "        def _take(self): c, self._c = self._c, None; assert c is not None; return c\n"
        "        def close(self): c, self._c = self._c, None; c and c.close()\n"
        "    def stage_authority(e, la, *, reconcile_history):\n"
        "        l, r = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)\n"
        "        d = {os.readlink(f'/proc/self/fd/{l.fileno()}')}\n"
        "        a = la(l.fileno()); l.close()\n"
        "        return _S(e, a, reconcile_history, r, d)\n"
        "    def stage_console(s, lc, *, refresh=False, launch_check=False):\n"
        "        with ExitStack() as p, ExitStack() as rp:\n"
        "            r = p.enter_context(s._take()); d = set(s.descriptors)\n"
        "            rd, wr = _P(p, rp, parent_reads=True); fds = (r.fileno(), wr)\n"
        "            def ch():\n"
        "                nonlocal fds\n"
        "                rq, sr = _P(p, rp, parent_reads=False); rs, rw = _P(p, rp, parent_reads=True)\n"
        "                fds += (sr, rw); return _C(rq, rs)\n"
        "            rst = ch() if refresh else None; ln = ch() if launch_check else None\n"
        "            d.update(os.readlink(f'/proc/self/fd/{fd}') for fd in fds)\n"
        "            co = lc(fds); g = _G(s.enrollment, s.authority, co, rd, frozenset(d), reconcile_history=s.reconcile_history, launch=ln, restart=rst)\n"
        "            p.close(); rp.pop_all(); return g\n"
        "STATE = {'protocolVersion':2,'projectId':'p','sessionId':'s','reviewRoundId':'r','phase':'skeleton','reviewVersion':'a'*64,'captureVersion':'b'*64,'approvedVersion':None,'approvedCaptureVersion':None,'revision':0}\n"
        "SEL = {k: STATE[k] for k in ('projectId','sessionId','reviewRoundId','phase','reviewVersion','captureVersion','revision')}; SEL['authorityInstanceId'] = 'c'*64\n"
        "obs = {'platform':'Linux','kernel_release':'6.6.0-test','machine':'x86_64','uid':str(os.geteuid()),'gid':str(os.getegid()),'client_role':'pinned-cli','client_entrypoint_sha256':'1'*64,'client_sha256':'2'*64,'client_version':'1.0.0','node_sha256':DATA['nodeSha'],'node_version':DATA['nodeVersion'],'bwrap_sha256':'3'*64,'bwrap_version':'0.9.0','filesystem_type':'ext4','filesystem_source_sha256':'4'*64,'mount_options_sha256':'5'*64,'namespace_types':'user,mnt,pid,net,ipc,uts','userns_max':'1000','unprivileged_userns_clone':'1'}\n"
        "rc = runtime_mod['receipt_from_observations'](obs)\n"
        "sc_obs = {'platform':'Linux','arch':'x86_64','filter_bytes':seccomp_mod['seccomp_program'](),'seccomp_supported':True,'probe':{'status':'ok','seccomp_mode':2,'parent_filters':0,'probe_filters':1,'vsock_errno':seccomp_mod['EAFNOSUPPORT'],'io_uring_errno':seccomp_mod['ENOSYS'],'cleanup':'stopped'}}\n"
        "iso = {k:{'ok':True} for k in ('interop','mnt','session_bus','browser_opener')}\n"
        "enr = object()\n"
        "def ok(c): return {'phase': c.phase, 'ok': True}\n"
        "ad = {p: ok for p in launcher['PHASES']}\n"
        "ad['preflight'] = preflight_mod['make_preflight'](expected_receipt=rc, observe_runtime=lambda p,c: rc, observe_seccomp=lambda c: sc_obs, observe_isolation=lambda c: iso, node_path=DATA['nodeBin'], allow_self_owned_node=True)\n"
        "ad['directories'] = dirs_mod['make_directories'](store_parent=DATA['sp'], project=DATA['pj'], scratch_path=DATA['sc'], private_path=DATA['pr'], first_enrollment=True, check_history=lambda *a: None)\n"
        "ad['history'] = lambda c: (c.publish({'enrollment':enr,'selection':SEL}), ok(c))[1]\n"
        "def auth(c):\n"
        "    s = stage_authority(enr, lambda fd: subprocess.Popen([DATA['nodeBin'],'--input-type=module','-e',DATA['authorityJs'],str(fd),json.dumps({**STATE,'admissions':'live'}),'',''], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), cwd=os.getcwd(), env={}, start_new_session=True), reconcile_history=lambda e: e is enr)\n"
        "    c.publish({'schema':'strict-launcher-authority/v1','process':s.authority,'stage':s,'binding':STATE,'updates':None}); return ok(c)\n"
        "ad['authority'] = auth\n"
        "ad['console'] = console_mod['make_console'](lambda c: {'stage':c.published('authority')['stage'],'terminal':{'tty':slave_io,'acquireCtty':True,'closeAfterSpawn':True,'release':None}}, stage_console=stage_console)\n"
        "ad['readiness'] = readiness_mod['make_adapter'](lambda c: {'enrollment':enr,'selection':SEL,'authority':c.published('authority')['process'],'state':STATE,'generation':c.published('console')})\n"
        "def wait_here(c):\n"
        "    g = c.published('console')\n"
        "    with open(info_path, 'w') as fh: fh.write(json.dumps({'console': g.console.pid, 'authority': g.authority.pid}))\n"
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
assert res["phase"] == "browser" and res["code"] == "step-failed" and res["cleanup"] == "stopped", res
`, node, base);
});

t("stage/select/terminal boundary single-cause refusals", (node, base) => {
  runPy(String.raw`
# Positive control helper
def ok_run():
    base, sp, pj, sc, pr = make_dirs()
    assert rehearse(make_adapters(base)) is None

ok_run()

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

base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": None, "terminal": None}))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": c.published("authority")["stage"], "terminal": None}))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

# Bad stage object
base, sp, pj, sc, pr = make_dirs()
_t_bad_stage = PrivateTerminal.open()
try:
    r = rehearse(make_adapters(base, select_fn=lambda c: {"stage": object(), "terminal": _t_bad_stage.descriptor()}))
    assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
finally:
    _t_bad_stage.close()

# Already-used/closed stage
base, sp, pj, sc, pr = make_dirs()
_terms = []
def closed_stage_select(c):
    s = c.published("authority")["stage"]
    s.close()
    t = PrivateTerminal.open()
    _terms.append(t)
    return {"stage": s, "terminal": t.descriptor()}
try:
    r = rehearse(make_adapters(base, select_fn=closed_stage_select))
    assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
finally:
    for _t in _terms:
        _t.close()

# Dead authority before console launch
base, sp, pj, sc, pr = make_dirs()
_terms = []
def dead_auth_select(c):
    s = c.published("authority")["stage"]
    s.authority.kill()
    s.authority.wait(5)
    t = PrivateTerminal.open()
    _terms.append(t)
    return {"stage": s, "terminal": t.descriptor()}
try:
    r = rehearse(make_adapters(base, select_fn=dead_auth_select))
    assert (r["phase"], r["code"]) == ("console", "step-failed"), r
finally:
    for _t in _terms:
        _t.close()

# Terminal descriptor shape & type checks
def bad_term(mutate, expected="evidence-invalid"):
    base, sp, pj, sc, pr = make_dirs()
    terms = []
    def sel(c):
        t = PrivateTerminal.open()
        terms.append(t)
        d = mutate(t)
        return {"stage": c.published("authority")["stage"], "terminal": d}
    try:
        r = rehearse(make_adapters(base, select_fn=sel))
        assert (r["phase"], r["code"]) == ("console", expected), r
    finally:
        for t in terms:
            t.close()

bad_term(lambda t: None, expected="prerequisite-unavailable")
bad_term(lambda t: [])
bad_term(lambda t: {**t.descriptor(), "extra": 1})
bad_term(lambda t: {**t.descriptor(), "acquireCtty": 1})
bad_term(lambda t: {**t.descriptor(), "closeAfterSpawn": "yes"})
bad_term(lambda t: {**t.descriptor(), "release": "nope"})
bad_term(lambda t: {**t.descriptor(), "tty": t.slave.fileno()})  # raw int, not FileIO
bad_term(lambda t: (t.slave.close(), t.descriptor())[1])  # closed FileIO

# Non-PTY FileIO (pipe)
_pipe_rf = []
def pipe_term(c):
    rfd, wfd = os.pipe()
    rf = os.fdopen(rfd, "rb", buffering=0)
    _pipe_rf.append(rf)
    os.close(wfd)
    return {"stage": c.published("authority")["stage"],
            "terminal": {"tty": rf, "acquireCtty": True, "closeAfterSpawn": True, "release": lambda: (rf.close(), True)[1]}}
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
    t = PrivateTerminal.open()
    os.fchmod(t.slave.fileno(), 0o620)
    ptys_a.append(t)
    d = t.descriptor()
    d["acquireCtty"] = False
    return {"stage": c.published("authority")["stage"], "terminal": d}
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
                "terminal": {"tty": holder_sf, "acquireCtty": True, "closeAfterSpawn": True, "release": None}}
    r = rehearse(make_adapters(base, select_fn=stolen_pty_select))
    assert (r["phase"], r["code"], r["cleanup"]) == ("console", "step-failed", "stopped"), r
finally:
    holder.kill()
    holder.wait(5)
    holder_sf.close()
    holder_mf.close()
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
    t = PrivateTerminal.open()
    return {"stage": s, "terminal": t.descriptor()}
r = rehearse(make_adapters(base, preflight_fn=bad_sha_pf, dirs_fn=synth_dirs(sp, pj, sc, pr), select_fn=spy_select))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r
assert taken == [], "bad Node sha256 must not consume stage"

# Node inside excluded root (project)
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

# Missing worker and symlink worker
base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, worker=os.path.join(base, "missing-worker.mjs")))
assert (r["phase"], r["code"]) == ("console", "prerequisite-unavailable"), r

sym_worker = os.path.join(base, "sym-worker.mjs")
os.symlink(os.path.abspath("lib/strict-launcher-console-worker.mjs"), sym_worker)
r = rehearse(make_adapters(base, worker=sym_worker))
assert (r["phase"], r["code"]) == ("console", "evidence-invalid"), r

# stage_console passing wrong fd count (4 instead of 6)
base, sp, pj, sc, pr = make_dirs()
def bad_stage_4(stage, launch_console, *, refresh=False, launch_check=False):
    assert refresh is True and launch_check is True
    return stage_console(stage, lambda fds: launch_console(fds[:4]), refresh=True, launch_check=True)
r = rehearse(make_adapters(base, stage_fn=bad_stage_4))
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), r

# stage_console passing wrong fd type/mode (swap socket into pipe slot)
base, sp, pj, sc, pr = make_dirs()
def bad_stage_swap(stage, launch_console, *, refresh=False, launch_check=False):
    return stage_console(stage, lambda fds: launch_console((fds[1], fds[0], *fds[2:])), refresh=True, launch_check=True)
r = rehearse(make_adapters(base, stage_fn=bad_stage_swap))
assert (r["phase"], r["code"], r["cleanup"]) == ("console", "evidence-invalid", "stopped"), r

# stage_console raising after spawn still stops console cleanly and leaks zero fds
base, sp, pj, sc, pr = make_dirs()
spawned_pids = []
def raising_after_spawn(stage, launch_console, *, refresh=False, launch_check=False):
    def wrap(fds):
        p = launch_console(fds)
        spawned_pids.append(p.pid)
        return p
    gen = stage_console(stage, wrap, refresh=True, launch_check=True)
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
                                     "terminal": PrivateTerminal.open().descriptor()})(c)
r = rehearse(make_adapters(base, console_fn=expired_console), deadlines={"console": 0.05})
assert r["phase"] == "console" and r["code"] == "deadline-exceeded", r

# Teardown closes unread report and challenge pipes when readiness never runs.
base, sp, pj, sc, pr = make_dirs()
r = rehearse(make_adapters(base, readiness_fn=lambda c: {"phase": "readiness", "ok": False, "code": "prerequisite-unavailable"}))
assert (r["phase"], r["code"], r["cleanup"]) == ("readiness", "prerequisite-unavailable", "stopped"), r

assert held_fds() == before, (set(held_fds().items()) ^ set(before.items()))
`, node, base);
});
