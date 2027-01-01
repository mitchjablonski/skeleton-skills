// Offline + real headless bwrap tests for #75 (sts-21k3k PR 1):
// lib/strict-launcher-observers.py (shared probe runner, observe_seccomp, observe_isolation).
// Never connects to live WSLg/X11/Wayland/Pulse/session-bus sockets and never
// executes any Windows binary. Strict status remains unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { elfFor, elfSkip } from "./fixtures/elf-exec.mjs";
import { pinnedNode } from "./fixtures/pinned-node.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const hasBwrap = process.platform === "linux" && fs.existsSync("/usr/bin/bwrap");
const linux = {
  skip: process.platform !== "linux"
    ? "Linux bwrap and /proc only"
    : !hasBwrap
      ? "bwrap unavailable"
      : elfSkip,
};

function runPy(code, data = {}) {
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", code], {
    cwd: ROOT,
    input: JSON.stringify(data),
    encoding: "utf8",
    env: {},
    timeout: 90_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  return res.stdout;
}

function makeFakeBwrap(dir, name, scriptBody) {
  const scriptPath = path.join(dir, `${name}.py`);
  const elfPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, `#!/usr/bin/python3 -ISB\n${scriptBody}`, { mode: 0o755 });
  fs.writeFileSync(elfPath, elfFor(scriptPath), { mode: 0o755 });
  return elfPath;
}

const BASE_SANDBOX_ARGS = `
class ProbeCtx:
    class NotAcquired(Exception):
        pass
    def __init__(self, rem=20.0):
        self._rem = rem
    def remaining(self):
        return self._rem
    def own_child(self, start, _stop, _exited, lasting=False):
        return start()

def base_sandbox_args():
    args = [
        "--unshare-user-try", "--unshare-ipc", "--unshare-pid", "--unshare-uts",
        "--unshare-cgroup-try", "--unshare-net", "--die-with-parent", "--new-session",
        "--clearenv", "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib",
    ]
    if os.path.isdir("/lib64"):
        args.extend(["--ro-bind", "/lib64", "/lib64"])
    args.extend(["--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev"])
    return tuple(args)
`;

test("module guard: no forbidden browser reference, no slots attached, and validate_sandbox_args enforces rules", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib/strict-launcher-observers.py"), "utf8");
  assert.equal(src.includes("strict-launcher-browser"), false);
  assert.equal(src.includes("whoami.exe"), false);
  assert.match(fs.readFileSync(path.join(ROOT, "lib/strict-launcher.py"), "utf8"), /"preflight": _PREFLIGHT,/);

  if (process.platform !== "linux") return;
  const out = runPy(String.raw`
import runpy
obs = runpy.run_path("lib/strict-launcher-observers.py")
val = obs["validate_sandbox_args"]
assert val(["--unshare-net", "--clearenv"]) == ("--unshare-net", "--clearenv")
for bad in ([], (), "str", ["--"], ["--seccomp"], ["--args"], ["--add-seccomp-fd"], ["--seccomp=3"], ["--args=3"], ["--add-seccomp-fd=3"], [""], ["--foo\x00bar"], [123]):
    try:
        val(bad)
    except ValueError:
        pass
    else:
        raise AssertionError(f"expected ValueError for {bad!r}")
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("bwrap and python pinning refuse mismatched digest, non-ELF, excluded path, and missing binary before exec", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-pin-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = path.join(dir, "not-elf.sh");
  fs.writeFileSync(scriptPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const elfPath = makeFakeBwrap(dir, "fake-bwrap", `import sys\nopen(${JSON.stringify(path.join(dir, "ran"))}, "w").write("ran")\nsys.exit(0)\n`);

  const out = runPy(String.raw`
import hashlib, json, os, runpy, sys
D = json.loads(sys.stdin.read())
obs = runpy.run_path("lib/strict-launcher-observers.py")
run_probe = obs_mod["run_sandbox_probe"] if "obs_mod" in globals() else obs["run_sandbox_probe"]
class Ctx:
    class NotAcquired(Exception):
        pass
    def remaining(self): return 10.0
    def own_child(self, start, _stop, _exited, lasting=False): return start()
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
args = ("--unshare-net", "--clearenv")
py = os.path.realpath("/usr/bin/python3")

# Wrong bwrap digest
r1 = run_probe(Ctx(), bwrap_path=D["elf"], bwrap_sha256="0" * 64, sandbox_args=args, worker_code="pass", plan={}, allow_self_owned_bwrap=True)
assert r1["status"] == "failed" and r1["code"] == "evidence-invalid", r1

# Non-ELF bwrap
r2 = run_probe(Ctx(), bwrap_path=D["script"], bwrap_sha256=sha(D["script"]), sandbox_args=args, worker_code="pass", plan={}, allow_self_owned_bwrap=True)
assert r2["status"] == "failed" and r2["code"] == "evidence-invalid", r2

# Excluded root
r3 = run_probe(Ctx(), bwrap_path=D["elf"], bwrap_sha256=sha(D["elf"]), sandbox_args=args, worker_code="pass", plan={}, excluded_roots=(D["dir"],), allow_self_owned_bwrap=True)
assert r3["status"] == "failed" and r3["code"] == "evidence-invalid", r3

# Missing bwrap
missing = os.path.join(D["dir"], "missing-bwrap")
r4 = run_probe(Ctx(), bwrap_path=missing, bwrap_sha256="a" * 64, sandbox_args=args, worker_code="pass", plan={}, allow_self_owned_bwrap=True)
assert r4["status"] == "unavailable" and r4["code"] == "prerequisite-unavailable", r4

# Wrong python digest
r5 = run_probe(Ctx(), bwrap_path=D["elf"], bwrap_sha256=sha(D["elf"]), sandbox_args=args, worker_code="pass", plan={}, python_path=py, python_sha256="0" * 64, allow_self_owned_bwrap=True)
assert r5["status"] == "failed" and r5["code"] == "evidence-invalid", r5

# Missing own_child / NotAcquired refuses before running anything.
class BareCtx:
    def remaining(self): return 10.0
r6 = run_probe(BareCtx(), bwrap_path=D["elf"], bwrap_sha256=sha(D["elf"]), sandbox_args=args, worker_code="pass", plan={}, allow_self_owned_bwrap=True)
assert r6["status"] == "failed" and r6["code"] == "evidence-invalid" and r6["cleanup"] == "stopped", r6

# Non-NotAcquired error from own_child reports cleanup == "unproven".
class BoomCtx(Ctx):
    def own_child(self, _start, _stop, _exited, lasting=False):
        raise RuntimeError("boom after possible spawn")
r7 = run_probe(BoomCtx(), bwrap_path=D["elf"], bwrap_sha256=sha(D["elf"]), sandbox_args=args, worker_code="pass", plan={}, allow_self_owned_bwrap=True)
assert r7["status"] == "failed" and r7["code"] == "step-failed" and r7["cleanup"] == "unproven", r7

assert not os.path.exists(os.path.join(D["dir"], "ran")), "unverified binary executed"
print("OK")
`, { dir, script: scriptPath, elf: elfPath });
  assert.equal(out.trim(), "OK");
});

test("real bwrap seccomp and isolation observers pass and publish strict-launcher-preflight/v1", linux, () => {
  const node = pinnedNode();
  const out = runPy(String.raw`
import hashlib, json, os, platform, runpy, subprocess, sys
D = json.loads(sys.stdin.read())
launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
display_mod = runpy.run_path("lib/strict-desktop-display.py")
runtime_mod = runpy.run_path("lib/strict-runtime-policy.py")
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
${BASE_SANDBOX_ARGS}

bwrap_path = os.path.realpath("/usr/bin/bwrap")
bwrap_sha = hashlib.sha256(open(bwrap_path, "rb").read()).hexdigest()
args = base_sandbox_args()
observe_seccomp = obs_mod["make_seccomp_observer"](bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=args)
observe_isolation = obs_mod["make_isolation_observer"](bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=args)

s_obs = observe_seccomp(ProbeCtx(20.0))
s_eval = seccomp_mod["evaluate_x13_preflight"](s_obs)
assert s_eval == {"check": "x13-seccomp", "ok": True}, (s_obs, s_eval)

before_tmp = {n for n in os.listdir("/tmp") if n.startswith("skel-iso-")}
iso_obs = observe_isolation(ProbeCtx(20.0))
after_tmp = {n for n in os.listdir("/tmp") if n.startswith("skel-iso-")}
assert after_tmp == before_tmp, after_tmp - before_tmp
assert iso_obs == {k: {"ok": True} for k in preflight_mod["HOST_ISOLATION_CHECKS"]}, iso_obs

# Wire both real observers into make_preflight + rehearse_launcher.
desc = dict.fromkeys(runtime_mod["FIELDS"], "fixture")
desc.update(
    platform="Linux", kernel_release=platform.release(), machine=platform.machine(),
    uid=str(os.getuid()), gid=str(os.getgid()), client_role="pinned-cli",
    namespace_types="ipc,mnt,net,pid,user,uts", userns_max="100", unprivileged_userns_clone="1",
    client_sha256="1" * 64, client_entrypoint_sha256="2" * 64,
    node_sha256=D["nodeSha"], bwrap_sha256=bwrap_sha,
    filesystem_source_sha256="3" * 64, mount_options_sha256="4" * 64,
)
receipt = runtime_mod["receipt_from_observations"](desc)
disp_obs = {
    "platform": "Linux",
    "display_vars": {"sandbox": [], "control": {"injected": ["DISPLAY"], "observed": ["DISPLAY"]}},
    "display_paths": {"checked": ["/tmp/.X11-unix", "/mnt/wslg"], "sandbox_errnos": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2}, "control_present": True},
    "abstract_probe": {"status": "ok", "sandbox_errno": 111, "control_result": "connected"},
    "cleanup": "stopped",
}
published = {}
def ok(c): return {"phase": c.phase, "ok": True}
def dirs(c):
    published["preflight"] = c.published("preflight")
    return ok(c)
pf = preflight_mod["make_preflight"](
    expected_receipt=receipt,
    observe_runtime=lambda _pins, _ctx: receipt,
    observe_seccomp=observe_seccomp,
    observe_isolation=observe_isolation,
    observe_display=lambda _ctx: disp_obs,
    node_path=D["nodeBin"],
    allow_self_owned_node=True,
    browser_path=bwrap_path,
    allow_self_owned_browser=False,
)
def agent(c):
    c.own_child(lambda: subprocess.Popen(["/bin/sleep", "10"]), subprocess.Popen.kill, lambda p: p.poll() is not None)
    return ok(c)
ad = {p: ok for p in launcher["PHASES"]}
ad["preflight"] = pf
ad["directories"] = dirs
ad["agent"] = agent
res = launcher["rehearse_launcher"](ad)
assert res is None, res
rec = published["preflight"]
assert rec["schema"] == "strict-launcher-preflight/v1", rec
assert rec["seccomp"]["check"] == "x13-seccomp", rec
assert all(rec["isolation"][k] is True for k in preflight_mod["HOST_ISOLATION_CHECKS"]), rec
print("OK")
`, { nodeBin: node.path, nodeSha: node.sha256 });
  assert.equal(out.trim(), "OK");
});

test("seccomp observer refuses missing filter delta, times out cleanly, and surfaces unproven cleanup", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-sec-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dropSeccomp = makeFakeBwrap(dir, "drop-seccomp", String.raw`
import os, sys
argv = sys.argv[1:]
clean = []
i = 0
while i < len(argv):
    if argv[i] == "--seccomp":
        i += 2
        continue
    clean.append(argv[i])
    i += 1
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *clean])
`);
  const sleeper = makeFakeBwrap(dir, "sleeper", String.raw`
import os, time
open(${JSON.stringify(path.join(dir, "sleeper.pid"))}, "w").write(str(os.getpid()))
time.sleep(30)
`);
  const sameFilters = makeFakeBwrap(dir, "same-filters", String.raw`
import json, sys
print(json.dumps({"seccomp_mode": 2, "probe_filters": 5, "vsock_errno": 97, "io_uring_errno": 38}))
`);

  const out = runPy(String.raw`
import hashlib, json, os, runpy, sys
D = json.loads(sys.stdin.read())
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
${BASE_SANDBOX_ARGS}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
args = base_sandbox_args()
# 1. Fake bwrap drops --seccomp -> control delta fails -> step-failed.
drop_obs = obs_mod["make_seccomp_observer"](
    bwrap_path=D["drop"], bwrap_sha256=sha(D["drop"]), sandbox_args=args, allow_self_owned_bwrap=True
)(ProbeCtx(10.0))
res_drop = seccomp_mod["evaluate_x13_preflight"](drop_obs)
assert res_drop == {"check": "x13-seccomp", "ok": False, "code": "step-failed"}, (drop_obs, res_drop)

# 1b. Filtered & unfiltered probes both report identical Seccomp_filters -> control delta catches it.
same_obs = obs_mod["make_seccomp_observer"](
    bwrap_path=D["sameFilters"], bwrap_sha256=sha(D["sameFilters"]), sandbox_args=args, allow_self_owned_bwrap=True
)(ProbeCtx(10.0))
assert same_obs["probe"]["status"] == "failed" and same_obs["probe"]["cleanup"] == "stopped", same_obs
assert seccomp_mod["evaluate_x13_preflight"](same_obs) == {"check": "x13-seccomp", "ok": False, "code": "step-failed"}

# 2. Timeout kills and reaps sleeper cleanly.
to_obs = obs_mod["make_seccomp_observer"](
    bwrap_path=D["sleeper"], bwrap_sha256=sha(D["sleeper"]), sandbox_args=args, allow_self_owned_bwrap=True, timeout_s=0.4
)(ProbeCtx(10.0))
res_to = seccomp_mod["evaluate_x13_preflight"](to_obs)
assert res_to == {"check": "x13-seccomp", "ok": False, "code": "deadline-exceeded"}, (to_obs, res_to)
spid_file = os.path.join(D["dir"], "sleeper.pid")
if os.path.exists(spid_file):
    spid = int(open(spid_file).read())
    try:
        os.kill(spid, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(f"sleeper {spid} still alive after timeout")

# 3. Unproven cleanup surfaces cleanup == "unproven" and refuses step-failed.
bwrap_path = os.path.realpath("/usr/bin/bwrap")
orig_controls = obs_mod["_make_group_controls"]
def unproven_controls():
    stop, exited = orig_controls()
    return (lambda p: None, lambda p: False)
obs_mod["make_seccomp_observer"].__globals__["_make_group_controls"] = unproven_controls
try:
    u_obs = obs_mod["make_seccomp_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=sha(bwrap_path), sandbox_args=args, timeout_s=0.3
    )(ProbeCtx(10.0))
finally:
    obs_mod["make_seccomp_observer"].__globals__["_make_group_controls"] = orig_controls
assert u_obs["probe"]["cleanup"] == "unproven", u_obs
assert seccomp_mod["evaluate_x13_preflight"](u_obs) == {"check": "x13-seccomp", "ok": False, "code": "step-failed"}
# 3b. Even if status == "ok" and control delta looks valid, cleanup == "unproven" must fail closed.
orig_run_probe = obs_mod["make_seccomp_observer"].__globals__["run_sandbox_probe"]
probe_calls = [0]
def fake_unproven_ok(*_a, **_kw):
    probe_calls[0] += 1
    if probe_calls[0] == 1:
        return {"status": "ok", "code": None, "cleanup": "unproven",
                "data": {"seccomp_mode": 2, "probe_filters": 99, "vsock_errno": 97, "io_uring_errno": 38}}
    return {"status": "ok", "code": None, "cleanup": "stopped",
            "data": {"seccomp_mode": 0, "probe_filters": 1, "vsock_errno": 0, "io_uring_errno": 0}}
obs_mod["make_seccomp_observer"].__globals__["run_sandbox_probe"] = fake_unproven_ok
try:
    u2_obs = obs_mod["make_seccomp_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=sha(bwrap_path), sandbox_args=args
    )(ProbeCtx(10.0))
finally:
    obs_mod["make_seccomp_observer"].__globals__["run_sandbox_probe"] = orig_run_probe
assert u2_obs["probe"]["cleanup"] == "unproven", u2_obs
assert seccomp_mod["evaluate_x13_preflight"](u2_obs) == {"check": "x13-seccomp", "ok": False, "code": "step-failed"}
print("OK")
`, { dir, drop: dropSeccomp, sleeper, sameFilters });
  assert.equal(out.trim(), "OK");
});

test("isolation observer refuses leaked /mnt, env, net, and broken positive controls", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-iso-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stripBinds = makeFakeBwrap(dir, "strip-binds", String.raw`
import os, sys
argv = sys.argv[1:]
clean = []
i = 0
while i < len(argv):
    if argv[i] in ("--ro-bind", "--bind") and i + 2 < len(argv) and (
        "skel-iso-" in argv[i + 1] or argv[i + 1] == "/mnt"
    ):
        i += 3
        continue
    clean.append(argv[i])
    i += 1
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *clean])
`);
  const forceUnshareNet = makeFakeBwrap(dir, "force-net", String.raw`
import os, sys
argv = sys.argv[1:]
sep = argv.index("--")
left, right = argv[:sep], argv[sep:]
if "--unshare-net" not in left:
    left.append("--unshare-net")
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *left, *right])
`);
  const forceClearenv = makeFakeBwrap(dir, "force-clearenv", String.raw`
import os, sys
argv = sys.argv[1:]
sep = argv.index("--")
left, right = argv[:sep], argv[sep:]
if "--clearenv" not in left:
    left.append("--clearenv")
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *left, *right])
`);

  const out = runPy(String.raw`
import hashlib, json, os, runpy, sys
D = json.loads(sys.stdin.read())
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
${BASE_SANDBOX_ARGS}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
bwrap_path = os.path.realpath("/usr/bin/bwrap")
bwrap_sha = sha(bwrap_path)
base = base_sandbox_args()
# 1. Leaked /mnt -> mnt fails step-failed.
if os.path.isdir("/mnt"):
    r_mnt = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=(*base, "--ro-bind", "/mnt", "/mnt")
    )(ProbeCtx(20.0))
    assert r_mnt["mnt"] == {"ok": False, "code": "step-failed"}, r_mnt

# 1b. Leaked /run/WSL (with --clearenv intact) -> interop fails step-failed.
if os.path.isdir("/run/WSL"):
    r_rw = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=(*base, "--ro-bind", "/run/WSL", "/run/WSL")
    )(ProbeCtx(20.0))
    assert r_rw["interop"] == {"ok": False, "code": "step-failed"}, r_rw

# 2. Missing --clearenv -> env-gated checks fail step-failed.
no_clr = tuple(a for a in base if a != "--clearenv")
r_env = obs_mod["make_isolation_observer"](
    bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=no_clr
)(ProbeCtx(20.0))
for k in ("interop", "session_bus", "browser_opener"):
    assert r_env[k] == {"ok": False, "code": "step-failed"}, (k, r_env)

# 3. Missing --unshare-net -> net-gated checks fail step-failed.
no_net = tuple(a for a in base if a != "--unshare-net")
r_net = obs_mod["make_isolation_observer"](
    bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=no_net
)(ProbeCtx(20.0))
for k in ("session_bus", "browser_opener"):
    assert r_net[k] == {"ok": False, "code": "step-failed"}, (k, r_net)

# 4. Broken bind positive control -> all 4 fail closed.
r_cb = obs_mod["make_isolation_observer"](
    bwrap_path=D["stripBinds"], bwrap_sha256=sha(D["stripBinds"]), sandbox_args=base, allow_self_owned_bwrap=True
)(ProbeCtx(20.0))
assert all(v == {"ok": False, "code": "step-failed"} for v in r_cb.values()), r_cb

# 5. Broken net positive control -> session_bus and browser_opener fail closed.
r_cn = obs_mod["make_isolation_observer"](
    bwrap_path=D["forceNet"], bwrap_sha256=sha(D["forceNet"]), sandbox_args=base, allow_self_owned_bwrap=True
)(ProbeCtx(20.0))
for k in ("session_bus", "browser_opener"):
    assert r_cn[k] == {"ok": False, "code": "step-failed"}, (k, r_cn)

# 6. Broken env positive control -> env-gated checks fail closed.
r_ce = obs_mod["make_isolation_observer"](
    bwrap_path=D["forceClearenv"], bwrap_sha256=sha(D["forceClearenv"]), sandbox_args=base, allow_self_owned_bwrap=True
)(ProbeCtx(20.0))
for k in ("interop", "session_bus", "browser_opener"):
    assert r_ce[k] == {"ok": False, "code": "step-failed"}, (k, r_ce)

# 7. WSLInterop F vs non-F, WSLInterop-late, unreadable, and malformed handlers.
import errno, shutil, tempfile
bm = tempfile.mkdtemp(prefix="obs-bm-")
try:
    fake_interp = os.path.join(bm, "fake-init")
    open(fake_interp, "wb").write(b"1")
    with_f = os.path.join(bm, "WSLInterop-F")
    open(with_f, "w").write(f"enabled\ninterpreter {fake_interp}\nflags: PF\n")
    no_f = os.path.join(bm, "WSLInterop-noF")
    open(no_f, "w").write(f"enabled\ninterpreter {fake_interp}\nflags: P\n")
    late_no_f = os.path.join(bm, "WSLInterop-late")
    open(late_no_f, "w").write(f"enabled\ninterpreter {fake_interp}\nflags: P\n")
    bad_hdr = os.path.join(bm, "WSLInterop-bad")
    open(bad_hdr, "w").write("corrupt\n")
    no_interp = os.path.join(bm, "WSLInterop-nointerp")
    open(no_interp, "w").write("enabled\nflags: PF\n")

    leaked_interp = (*base, "--ro-bind", fake_interp, fake_interp)
    # With F flag set, interpreter presence inside sandbox is not counted as failure.
    r_f = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=leaked_interp, binfmt_paths=(with_f,)
    )(ProbeCtx(20.0))
    assert r_f["interop"] == {"ok": True}, r_f

    # Without F flag, leaked interpreter fails interop.
    r_nf = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=leaked_interp, binfmt_paths=(no_f,)
    )(ProbeCtx(20.0))
    assert r_nf["interop"] == {"ok": False, "code": "step-failed"}, r_nf

    # WSLInterop-late without F flag also fails interop when interpreter is leaked.
    r_late = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=leaked_interp, binfmt_paths=(late_no_f,)
    )(ProbeCtx(20.0))
    assert r_late["interop"] == {"ok": False, "code": "step-failed"}, r_late

    # Malformed handlers fail interop closed.
    for bp in (bad_hdr, no_interp):
        r_m = obs_mod["make_isolation_observer"](
            bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base, binfmt_paths=(bp,)
        )(ProbeCtx(20.0))
        assert r_m["interop"] == {"ok": False, "code": "step-failed"}, (bp, r_m)

    # Unreadable handler fails interop closed (non-root only).
    if os.geteuid() != 0:
        unr = os.path.join(bm, "WSLInterop-unreadable")
        open(unr, "w").write(f"enabled\ninterpreter {fake_interp}\nflags: PF\n")
        os.chmod(unr, 0o000)
        try:
            r_u = obs_mod["make_isolation_observer"](
                bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base, binfmt_paths=(unr,)
            )(ProbeCtx(20.0))
            assert r_u["interop"] == {"ok": False, "code": "step-failed"}, r_u
        finally:
            os.chmod(unr, 0o600)
finally:
    shutil.rmtree(bm, ignore_errors=True)

# 8. Host stat EACCES on /mnt refuses mnt fail-closed (exercises real _host_stat_kind).
orig_os_stat = obs_mod["make_isolation_observer"].__globals__["os"].stat
def eacces_os_stat(p, *a, **kw):
    if p == "/mnt":
        raise PermissionError(errno.EACCES, "denied", p)
    return orig_os_stat(p, *a, **kw)
obs_mod["make_isolation_observer"].__globals__["os"].stat = eacces_os_stat
try:
    r_ea = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base
    )(ProbeCtx(20.0))
finally:
    obs_mod["make_isolation_observer"].__globals__["os"].stat = orig_os_stat
assert r_ea["mnt"] == {"ok": False, "code": "step-failed"}, r_ea

# 9. Temp dir cleanup failure refuses all 4 checks fail-closed.
orig_rmtree = obs_mod["make_isolation_observer"].__globals__["shutil"].rmtree
def boom_rmtree(path):
    orig_rmtree(path)
    raise OSError(errno.EACCES, "simulated cleanup failure")
obs_mod["make_isolation_observer"].__globals__["shutil"].rmtree = boom_rmtree
try:
    r_rm = obs_mod["make_isolation_observer"](
        bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base
    )(ProbeCtx(20.0))
finally:
    obs_mod["make_isolation_observer"].__globals__["shutil"].rmtree = orig_rmtree
assert all(v == {"ok": False, "code": "step-failed"} for v in r_rm.values()), r_rm

print("OK")
`, { stripBinds, forceNet: forceUnshareNet, forceClearenv });
  assert.equal(out.trim(), "OK");
});
