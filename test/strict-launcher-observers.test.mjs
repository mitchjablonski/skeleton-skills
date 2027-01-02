// Offline + real headless bwrap tests for #75 (sts-21k3k PRs 1–3):
// lib/strict-launcher-observers.py (shared probe runner, observe_seccomp, observe_isolation, observe_display, observe_runtime).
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
run_probe = obs["run_sandbox_probe"]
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

test("real bwrap seccomp, isolation, display, and runtime observers pass and publish strict-launcher-preflight/v1", linux, (t) => {
  const node = pinnedNode();
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-rt-e2e-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const epPath = path.join(dir, "entrypoint.mjs");
  fs.writeFileSync(epPath, "export {};\n", { mode: 0o644 });

  const out = runPy(String.raw`
import hashlib, json, os, runpy, subprocess, sys
D = json.loads(sys.stdin.read())
launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
display_mod = runpy.run_path("lib/strict-desktop-display.py")
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
${BASE_SANDBOX_ARGS}

sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
bwrap_path = os.path.realpath("/usr/bin/bwrap")
bwrap_sha = sha(bwrap_path)
ep_sha = sha(D["epPath"])
args = base_sandbox_args()
observe_seccomp = obs_mod["make_seccomp_observer"](bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=args)
observe_isolation = obs_mod["make_isolation_observer"](bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=args)
observe_display = obs_mod["make_display_observer"](bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=args)
observe_runtime = obs_mod["make_runtime_observer"](
    client_path=D["nodeBin"],
    client_entrypoint=D["epPath"],
    node_path=D["nodeBin"],
    bwrap_path=bwrap_path,
    store_parent=D["storeParent"],
    sandbox_args=args,
    allow_self_owned_client=True,
    allow_self_owned_node=True,
)

s_obs = observe_seccomp(ProbeCtx(20.0))
s_eval = seccomp_mod["evaluate_x13_preflight"](s_obs)
assert s_eval == {"check": "x13-seccomp", "ok": True}, (s_obs, s_eval)

before_tmp = {n for n in os.listdir("/tmp") if n.startswith("skel-iso-")}
iso_obs = observe_isolation(ProbeCtx(20.0))
after_tmp = {n for n in os.listdir("/tmp") if n.startswith("skel-iso-")}
assert after_tmp == before_tmp, after_tmp - before_tmp
assert iso_obs == {k: {"ok": True} for k in preflight_mod["HOST_ISOLATION_CHECKS"]}, iso_obs

before_disp = {n for n in os.listdir("/tmp") if n.startswith("skel-disp-")}
disp_real = observe_display(ProbeCtx(20.0))
after_disp = {n for n in os.listdir("/tmp") if n.startswith("skel-disp-")}
assert after_disp == before_disp, after_disp - before_disp
assert display_mod["evaluate_display_preflight"](disp_real) == {"check": "n4-display", "ok": True}, disp_real

# Wire all four real production observers into make_preflight + rehearse_launcher.
pins = {
    "client_sha256": D["nodeSha"],
    "client_entrypoint_sha256": ep_sha,
    "node_sha256": D["nodeSha"],
    "bwrap_sha256": bwrap_sha,
}
receipt = observe_runtime(pins, ProbeCtx(20.0))
assert receipt["schema"] == "strict-runtime-receipt/v1", receipt
assert receipt["descriptor"]["client_version"].startswith("v"), receipt
assert receipt["descriptor"]["node_version"] == receipt["descriptor"]["client_version"], receipt
assert "bubblewrap" in receipt["descriptor"]["bwrap_version"], receipt
published = {}
def ok(c): return {"phase": c.phase, "ok": True}
def dirs(c):
    published["preflight"] = c.published("preflight")
    return ok(c)
pf = preflight_mod["make_preflight"](
    expected_receipt=receipt,
    observe_runtime=observe_runtime,
    observe_seccomp=observe_seccomp,
    observe_isolation=observe_isolation,
    observe_display=observe_display,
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
assert rec["display"]["check"] == "n4-display", rec
assert rec["runtimeFingerprintSha256"] == receipt["fingerprint_sha256"], rec
assert all(rec["isolation"][k] is True for k in preflight_mod["DESKTOP_ISOLATION_CHECKS"]), rec
print("OK")
`, { nodeBin: node.path, nodeSha: node.sha256, epPath, storeParent: dir });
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

test("display observer refuses leaked display paths, env, net, broken controls, EACCES, and unproven cleanup", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-disp-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stripBinds = makeFakeBwrap(dir, "strip-disp-binds", String.raw`
import os, sys
argv = sys.argv[1:]
clean = []
i = 0
while i < len(argv):
    if argv[i] == "--ro-bind" and i + 2 < len(argv) and (
        "skel-disp-" in argv[i + 1] or argv[i + 1] in ("/tmp/.X11-unix", "/mnt/wslg")
    ):
        i += 3
        continue
    clean.append(argv[i])
    i += 1
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *clean])
`);
  const forceNet = makeFakeBwrap(dir, "force-disp-net", String.raw`
import os, sys
argv = sys.argv[1:]
sep = argv.index("--")
left, right = argv[:sep], argv[sep:]
if "--unshare-net" not in left:
    left.append("--unshare-net")
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *left, *right])
`);
  const forceClearenv = makeFakeBwrap(dir, "force-disp-clr", String.raw`
import os, sys
argv = sys.argv[1:]
sep = argv.index("--")
left, right = argv[:sep], argv[sep:]
if "--clearenv" not in left:
    left.append("--clearenv")
os.execv("/usr/bin/bwrap", ["/usr/bin/bwrap", *left, *right])
`);

  const out = runPy(String.raw`
import errno, hashlib, json, os, runpy, sys
D = json.loads(sys.stdin.read())
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
disp_mod = runpy.run_path("lib/strict-desktop-display.py")
${BASE_SANDBOX_ARGS}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
bwrap_path = os.path.realpath("/usr/bin/bwrap")
bwrap_sha = sha(bwrap_path)
base = base_sandbox_args()
mk = obs_mod["make_display_observer"]
ev = disp_mod["evaluate_display_preflight"]

# 0. Reject bad extra_display_paths.
for bad in ("/tmp/x", ["relative"], ["/proc/self/status"]):
    try:
        mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base, extra_display_paths=bad)
    except ValueError:
        pass
    else:
        raise AssertionError(f"expected ValueError for {bad!r}")

# 1. Leaked /tmp/.X11-unix -> step-failed.
if os.path.isdir("/tmp/.X11-unix"):
    o = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=(*base, "--ro-bind", "/tmp/.X11-unix", "/tmp/.X11-unix"))(ProbeCtx(20.0))
    assert ev(o) == {"check": "n4-display", "ok": False, "code": "step-failed"}, (o, ev(o))

# 1b. Isolated leak cases where every positive control still works.
# Env leak: --setenv DISPLAY :0 after --clearenv leaves DISPLAY visible in sandbox.
o_env_leak = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=(*base, "--setenv", "DISPLAY", ":0"))(ProbeCtx(20.0))
assert "DISPLAY" in o_env_leak["display_vars"]["sandbox"], o_env_leak
assert set(o_env_leak["display_vars"]["control"]["observed"]) == set(disp_mod["DISPLAY_ENV_VARS"]), o_env_leak
assert o_env_leak["display_paths"]["control_present"] is True, o_env_leak
assert o_env_leak["abstract_probe"]["control_result"] == "connected", o_env_leak
assert ev(o_env_leak) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_env_leak

# Net leak: --unshare-all --share-net keeps ctrl_net connected while exposing the abstract socket in strict.
no_net = tuple(a for a in base if a != "--unshare-net")
o_net_leak = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=(*no_net, "--unshare-all", "--share-net"))(ProbeCtx(20.0))
assert o_net_leak["abstract_probe"]["control_result"] == "connected", o_net_leak
assert o_net_leak["abstract_probe"]["sandbox_errno"] != 111, o_net_leak
assert ev(o_net_leak) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_net_leak

# Path leak: plain file in /var/tmp passed as extra_display_paths and bound into sandbox (no X11 folder needed).
extra_file = os.path.join(D["dir"], "extra-display-file")
open(extra_file, "wb").write(b"x")
os.chmod(extra_file, 0o600)
o_path_leak = mk(
    bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha,
    sandbox_args=(*base, "--ro-bind", extra_file, extra_file),
    extra_display_paths=(extra_file,),
)(ProbeCtx(20.0))
assert extra_file in o_path_leak["display_paths"]["checked"], o_path_leak
assert o_path_leak["display_paths"]["control_present"] is True, o_path_leak
assert o_path_leak["display_paths"]["sandbox_errnos"][extra_file] == -1, o_path_leak
assert ev(o_path_leak) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_path_leak

# 2. Missing --clearenv -> step-failed.
no_clr = tuple(a for a in base if a != "--clearenv")
assert ev(mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=no_clr)(ProbeCtx(20.0))) == {"check": "n4-display", "ok": False, "code": "step-failed"}

# 3. Missing --unshare-net -> step-failed.
assert ev(mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=no_net)(ProbeCtx(20.0))) == {"check": "n4-display", "ok": False, "code": "step-failed"}

# 4. Broken positive controls (bind, net, clearenv) -> step-failed on the specific control field.
o_cb = mk(bwrap_path=D["stripBinds"], bwrap_sha256=sha(D["stripBinds"]), sandbox_args=base, allow_self_owned_bwrap=True)(ProbeCtx(20.0))
assert o_cb["display_paths"]["control_present"] is False and ev(o_cb) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_cb
o_cn = mk(bwrap_path=D["forceNet"], bwrap_sha256=sha(D["forceNet"]), sandbox_args=base, allow_self_owned_bwrap=True)(ProbeCtx(20.0))
assert o_cn["abstract_probe"]["control_result"] == "failed" and ev(o_cn) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_cn
o_ce = mk(bwrap_path=D["forceClearenv"], bwrap_sha256=sha(D["forceClearenv"]), sandbox_args=base, allow_self_owned_bwrap=True)(ProbeCtx(20.0))
assert o_ce["display_vars"]["control"]["observed"] == [] and ev(o_ce) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_ce

# 5. Host os.stat EACCES on /tmp/.X11-unix -> step-failed.
orig_stat = mk.__globals__["os"].stat
def eacces_x11(p, *a, **kw):
    if p == "/tmp/.X11-unix":
        raise PermissionError(errno.EACCES, "denied", p)
    return orig_stat(p, *a, **kw)
mk.__globals__["os"].stat = eacces_x11
try:
    o_ea = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base)(ProbeCtx(20.0))
finally:
    mk.__globals__["os"].stat = orig_stat
assert o_ea["display_paths"]["control_present"] is False and ev(o_ea) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_ea

# 6. Temp dir cleanup failure -> cleanup == "unproven" and step-failed.
orig_rmtree = mk.__globals__["shutil"].rmtree
def boom_rmtree(p):
    orig_rmtree(p)
    raise OSError(errno.EACCES, "simulated cleanup failure")
mk.__globals__["shutil"].rmtree = boom_rmtree
try:
    o_rm = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base)(ProbeCtx(20.0))
finally:
    mk.__globals__["shutil"].rmtree = orig_rmtree
assert o_rm["cleanup"] == "unproven" and ev(o_rm) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_rm

# 7. Unproven probe cleanup on strict OR any of the three control probes -> cleanup == "unproven".
orig_run = mk.__globals__["run_sandbox_probe"]
for unproven_call in (1, 2, 3, 4):
    disp_calls = [0]
    def fake_unproven(*_a, _target=unproven_call, **_kw):
        disp_calls[0] += 1
        return {"status": "ok", "code": None, "cleanup": "unproven" if disp_calls[0] == _target else "stopped",
                "data": {"env": [], "stat": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2}, "connect": {"abs-sock": 111}}}
    mk.__globals__["run_sandbox_probe"] = fake_unproven
    try:
        o_up = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base)(ProbeCtx(20.0))
    finally:
        mk.__globals__["run_sandbox_probe"] = orig_run
    assert o_up["cleanup"] == "unproven" and ev(o_up) == {"check": "n4-display", "ok": False, "code": "step-failed"}, (unproven_call, o_up)

# 8. If display-sentinel is visible in strict probe (with all controls passing), observation refuses step-failed.
def fake_sentinel_present(*_a, plan=None, extra_bwrap_args=(), **_kw):
    is_bind = bool(extra_bwrap_args)
    if is_bind:
        st = {p: "present" for p in plan.get("stat", [])}
        for i in range(len(plan.get("stat", []))):
            p = plan["stat"][i]
            if not p.endswith("display-sentinel") and os.path.isdir(p):
                st[p] = "present"
            elif os.path.exists(p):
                import stat as _st
                st[p] = "socket" if _st.S_ISSOCK(os.stat(p).st_mode) else "present"
    else:
        st = {p: ("present" if p.endswith("display-sentinel") else 2) for p in plan.get("stat", [])}
    return {"status": "ok", "code": None, "cleanup": "stopped",
            "data": {"env": list(plan.get("envKeys", [])) if not _kw.get("sandbox_args") or "--clearenv" not in _kw["sandbox_args"] else [],
                     "stat": st,
                     "connect": {"abs-sock": "connected" if not _kw.get("sandbox_args") or "--unshare-net" not in _kw["sandbox_args"] else 111}}}
mk.__globals__["run_sandbox_probe"] = fake_sentinel_present
try:
    o_sen = mk(bwrap_path=bwrap_path, bwrap_sha256=bwrap_sha, sandbox_args=base)(ProbeCtx(20.0))
finally:
    mk.__globals__["run_sandbox_probe"] = orig_run
assert ev(o_sen) == {"check": "n4-display", "ok": False, "code": "step-failed"}, o_sen

print("OK")
`, { dir, stripBinds, forceNet, forceClearenv });
  assert.equal(out.trim(), "OK");
});

test("runtime observer validates factory config, rejects mismatched pins before exec, and runs --version inside sandbox", linux, (t) => {
  const node = pinnedNode();
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-rt-pin-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const markerPath = path.join(dir, "ran.marker");
  const epGood = path.join(dir, "ep-good.mjs");
  fs.writeFileSync(epGood, "export const v = 1;\n", { mode: 0o644 });
  const epWritable = path.join(dir, "ep-writable.mjs");
  fs.writeFileSync(epWritable, "export const v = 2;\n");
  fs.chmodSync(epWritable, 0o664);

  const dirtyHome = path.join(dir, "dirty-home");
  fs.mkdirSync(dirtyHome, { mode: 0o700 });
  fs.writeFileSync(path.join(dirtyHome, "host-secret"), "nope", { mode: 0o600 });

  const clientScriptPath = path.join(dir, "fake-client.py");
  const fakeClient = makeFakeBwrap(dir, "fake-client", String.raw`
import errno, json, os, socket, sys
assert sys.argv[1:] == ["--version"], sys.argv
# --chdir / sets PWD and Python 3 PEP 538 may inject LC_CTYPE=C.UTF-8; no caller/leaked vars may survive.
assert "LEAKED_VAR" not in os.environ and set(os.environ) <= {"PWD", "LC_CTYPE"}, os.environ
assert os.listdir("/home") == [], os.listdir("/home")
assert os.listdir("/tmp") == [], os.listdir("/tmp")
sock_name = os.path.basename(${JSON.stringify(path.join(dir, "sock-placeholder"))})
addr_file = ${JSON.stringify(path.join(dir, "abs.addr"))}
if os.path.exists(addr_file):
    addr = open(addr_file, "r", encoding="ascii").read().strip()
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.connect("\0" + addr[1:])
    except OSError as exc:
        assert exc.errno == errno.ECONNREFUSED, exc
    else:
        raise AssertionError("abstract socket reachable from sandboxed --version")
    finally:
        s.close()
print("fake-client 1.2.3")
`);
  const markedClientScript = path.join(dir, "marked-client.py");
  const markedClient = makeFakeBwrap(dir, "marked-client", String.raw`
import os
p = ${JSON.stringify(markerPath)}
if os.path.isdir(os.path.dirname(p)):
    open(p, "a").write("client\n")
print("marked-client 0.0.1")
`);
  const markedFindmnt = makeFakeBwrap(dir, "marked-findmnt", String.raw`
open(${JSON.stringify(markerPath)}, "a").write("findmnt\n")
print('{"filesystems":[{"fstype":"ext4","source":"dev","options":"rw"}]}')
`);
  const fmOne = makeFakeBwrap(dir, "fm-one", String.raw`
print('{"filesystems":[{"fstype":"ext4","source":"/dev/fake0","options":"rw,relatime"}]}')
`);
  const fmTwo = makeFakeBwrap(dir, "fm-two", String.raw`
print('{"filesystems":[{"fstype":"ext4","source":"/dev/a","options":"rw"},{"fstype":"ext4","source":"/dev/b","options":"ro"}]}')
`);
  const fmNull = makeFakeBwrap(dir, "fm-null", String.raw`
print('{"filesystems":[{"fstype":"ext4","source":null,"options":"rw"}]}')
`);

  const out = runPy(String.raw`
import hashlib, json, os, runpy, secrets, socket, sys
D = json.loads(sys.stdin.read())
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
rt_mod = runpy.run_path("lib/strict-runtime-policy.py")
${BASE_SANDBOX_ARGS}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
bwrap_path = os.path.realpath("/usr/bin/bwrap")
bwrap_sha = sha(bwrap_path)
base = base_sandbox_args()
mk = obs_mod["make_runtime_observer"]
ReceiptUnavailable = obs_mod["_ReceiptUnavailable"]
PIN_FIELDS = obs_mod["_PIN_FIELDS"]

# 1. Factory config validation.
no_clr = tuple(a for a in base if a != "--clearenv")
no_net = tuple(a for a in base if a != "--unshare-net")
no_dwp = tuple(a for a in base if a != "--die-with-parent")
no_pid = tuple(a for a in base if a != "--unshare-pid")
shared_net = (*base, "--share-net")
for bad_kw in (
    {"sandbox_args": no_clr},
    {"sandbox_args": no_net},
    {"sandbox_args": no_dwp},
    {"sandbox_args": no_pid},
    {"sandbox_args": shared_net},
    {"client_role": "bad-role"},
    {"client_path": "relative/client"},
    {"node_path": "relative/node"},
    {"bwrap_path": "relative/bwrap"},
    {"store_parent": "relative/store"},
    {"client_entrypoint": "relative/ep"},
    {"findmnt_path": "relative/findmnt"},
    {"findmnt_sha256": "not-a-digest"},
    {"timeout_s": 0},
    {"allow_self_owned_client": "yes"},
):
    kw = dict(
        client_path=D["nodeBin"], node_path=D["nodeBin"], bwrap_path=bwrap_path,
        store_parent=D["dir"], sandbox_args=base,
    )
    kw.update(bad_kw)
    try:
        mk(**kw)
    except ValueError:
        pass
    else:
        raise AssertionError(f"expected ValueError for {bad_kw!r}")

# 2. Mismatched or invalid pins refuse BEFORE executing any command.
marked_pins = {
    "client_sha256": sha(D["markedClient"]),
    "client_entrypoint_sha256": sha(D["epGood"]),
    "node_sha256": D["nodeSha"],
    "bwrap_sha256": bwrap_sha,
}
obs_marked = mk(
    client_path=D["markedClient"], client_entrypoint=D["epGood"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    findmnt_path=D["markedFindmnt"], findmnt_sha256=sha(D["markedFindmnt"]),
    store_parent=D["dir"], sandbox_args=base,
    allow_self_owned_client=True, allow_self_owned_node=True, allow_self_owned_findmnt=True,
)
for bad_pins in (None, {}, *({**marked_pins, k: "0" * 64} for k in PIN_FIELDS)):
    try:
        obs_marked(bad_pins, ProbeCtx(10.0))
    except ReceiptUnavailable:
        pass
    else:
        raise AssertionError(f"accepted bad pins {bad_pins!r}")
assert not os.path.exists(D["marker"]), "command ran before pins matched"

# 2b. Wrong findmnt_sha256 with good pins refuses BEFORE running findmnt.
obs_bad_fm = mk(
    client_path=D["markedClient"], client_entrypoint=D["epGood"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    findmnt_path=D["markedFindmnt"], findmnt_sha256="0" * 64,
    store_parent=D["dir"], sandbox_args=(*base, "--ro-bind", D["markedClientScript"], D["markedClientScript"]),
    allow_self_owned_client=True, allow_self_owned_node=True, allow_self_owned_findmnt=True,
)
try:
    obs_bad_fm(marked_pins, ProbeCtx(10.0))
except ReceiptUnavailable:
    pass
else:
    raise AssertionError("wrong findmnt_sha256 accepted")
assert not os.path.exists(D["marker"]), "findmnt ran despite mismatched findmnt_sha256"

# 2c. Positive control: matching pins + findmnt_sha256 lets marked findmnt write its marker.
obs_marked_ok = mk(
    client_path=D["markedClient"], client_entrypoint=D["epGood"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    findmnt_path=D["markedFindmnt"], findmnt_sha256=sha(D["markedFindmnt"]),
    store_parent=D["dir"], sandbox_args=(*base, "--ro-bind", D["markedClientScript"], D["markedClientScript"]),
    allow_self_owned_client=True, allow_self_owned_node=True, allow_self_owned_findmnt=True,
)
rec_ok = obs_marked_ok(marked_pins, ProbeCtx(10.0))
assert rec_ok["descriptor"]["client_version"] == "marked-client 0.0.1", rec_ok
assert os.path.exists(D["marker"]), "positive control: marked findmnt did not write marker"
os.unlink(D["marker"])

# 3. Group-writable entrypoint refuses before exec.
writable_pins = {**marked_pins, "client_entrypoint_sha256": sha(D["epWritable"])}
obs_writable = mk(
    client_path=D["markedClient"], client_entrypoint=D["epWritable"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    findmnt_path=D["markedFindmnt"], findmnt_sha256=sha(D["markedFindmnt"]),
    store_parent=D["dir"], sandbox_args=base,
    allow_self_owned_client=True, allow_self_owned_node=True, allow_self_owned_findmnt=True,
)
try:
    obs_writable(writable_pins, ProbeCtx(10.0))
except ReceiptUnavailable:
    pass
else:
    raise AssertionError("group-writable entrypoint accepted")
assert not os.path.exists(D["marker"]), "command ran with group-writable entrypoint"

# 4. Sandboxed --version sees empty env, fresh /home, and ECONNREFUSED on host abstract socket.
abs_addr = f"@skel-rt-{secrets.token_hex(8)}"
listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
listener.bind("\0" + abs_addr[1:])
listener.listen(4)
addr_file = os.path.join(D["dir"], "abs.addr")
open(addr_file, "w", encoding="ascii").write(abs_addr)
try:
    hostile_args = (
        *base,
        "--setenv", "LEAKED_VAR", "sentinel",
        "--ro-bind", D["dirtyHome"], "/home",
        "--ro-bind", D["clientScript"], D["clientScript"],
        "--ro-bind", addr_file, addr_file,
    )
    obs_sbx = mk(
        client_path=D["fakeClient"], client_entrypoint=D["epGood"],
        node_path=D["nodeBin"], bwrap_path=bwrap_path,
        store_parent=D["dir"], sandbox_args=hostile_args,
        allow_self_owned_client=True, allow_self_owned_node=True,
    )
    sbx_pins = {
        "client_sha256": sha(D["fakeClient"]),
        "client_entrypoint_sha256": sha(D["epGood"]),
        "node_sha256": D["nodeSha"],
        "bwrap_sha256": bwrap_sha,
    }
    rec1 = obs_sbx(sbx_pins, ProbeCtx(20.0))
    assert rec1["descriptor"]["client_version"] == "fake-client 1.2.3", rec1
    assert rec1["descriptor"]["node_version"].startswith("v"), rec1
    assert "bubblewrap" in rec1["descriptor"]["bwrap_version"], rec1
    # Verify distinct fresh invocation produces matching canonical receipt (no stale cache).
    rec2 = obs_sbx(sbx_pins, ProbeCtx(20.0))
    assert rec2 == rec1, (rec1, rec2)
finally:
    listener.close()

# 5. Controlled fake findmnt JSON checks exact field hashes and refuses two mounts or null source.
node_pins = {
    "client_sha256": D["nodeSha"],
    "client_entrypoint_sha256": sha(D["epGood"]),
    "node_sha256": D["nodeSha"],
    "bwrap_sha256": bwrap_sha,
}
rec_fm = mk(
    client_path=D["nodeBin"], client_entrypoint=D["epGood"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    findmnt_path=D["fmOne"], findmnt_sha256=sha(D["fmOne"]),
    store_parent=D["dir"], sandbox_args=base,
    allow_self_owned_client=True, allow_self_owned_node=True, allow_self_owned_findmnt=True,
)(node_pins, ProbeCtx(20.0))
assert rec_fm["descriptor"]["filesystem_type"] == "ext4", rec_fm
assert rec_fm["descriptor"]["filesystem_source_sha256"] == hashlib.sha256(b"/dev/fake0").hexdigest(), rec_fm
assert rec_fm["descriptor"]["mount_options_sha256"] == hashlib.sha256(b"rw,relatime").hexdigest(), rec_fm

for bad_fm_key in ("fmTwo", "fmNull"):
    obs_fm_bad = mk(
        client_path=D["nodeBin"], client_entrypoint=D["epGood"],
        node_path=D["nodeBin"], bwrap_path=bwrap_path,
        findmnt_path=D[bad_fm_key], findmnt_sha256=sha(D[bad_fm_key]),
        store_parent=D["dir"], sandbox_args=base,
        allow_self_owned_client=True, allow_self_owned_node=True, allow_self_owned_findmnt=True,
    )
    try:
        obs_fm_bad(node_pins, ProbeCtx(20.0))
    except ReceiptUnavailable:
        pass
    else:
        raise AssertionError(f"bad findmnt accepted: {bad_fm_key}")

print("OK")
`, {
    nodeBin: node.path,
    nodeSha: node.sha256,
    dir,
    marker: markerPath,
    epGood,
    epWritable,
    dirtyHome,
    clientScript: clientScriptPath,
    fakeClient,
    markedClient,
    markedClientScript,
    markedFindmnt,
    fmOne,
    fmTwo,
    fmNull,
  });
  assert.equal(out.trim(), "OK");
});

test("runtime observer maps DigestCleanupFailed and unproven helper cleanup to cleanup-unproven and poisons preflight teardown", linux, (t) => {
  const node = pinnedNode();
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "obs-rt-cln-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const epPath = path.join(dir, "ep.mjs");
  fs.writeFileSync(epPath, "export {};\n", { mode: 0o644 });
  const sleeperScript = path.join(dir, "sleeper.py");
  const sleeper = makeFakeBwrap(dir, "sleeper", String.raw`
import time
time.sleep(30)
`);

  const out = runPy(String.raw`
import errno, hashlib, json, os, runpy, signal, subprocess, sys
D = json.loads(sys.stdin.read())
launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
obs_mod = runpy.run_path("lib/strict-launcher-observers.py")
rt_mod = runpy.run_path("lib/strict-runtime-policy.py")
${BASE_SANDBOX_ARGS}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
bwrap_path = os.path.realpath("/usr/bin/bwrap")
bwrap_sha = sha(bwrap_path)
base = base_sandbox_args()
mk = obs_mod["make_runtime_observer"]
ReceiptUnavailable = obs_mod["_ReceiptUnavailable"]
DigestCleanupFailed = obs_mod["_DigestCleanupFailed"]

pins = {
    "client_sha256": D["nodeSha"],
    "client_entrypoint_sha256": sha(D["epPath"]),
    "node_sha256": D["nodeSha"],
    "bwrap_sha256": bwrap_sha,
}
obs = mk(
    client_path=D["nodeBin"], client_entrypoint=D["epPath"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    store_parent=D["dir"], sandbox_args=base,
    allow_self_owned_client=True, allow_self_owned_node=True,
)
real_receipt = obs(pins, ProbeCtx(20.0))

# 1. DigestCleanupFailed -> {"kind": "cleanup-unproven"} AND poisons make_preflight teardown.
g = mk.__globals__
orig_digests = g["_runtime_digests"]
def fail_digest(_paths):
    raise DigestCleanupFailed("stuck digest worker")
g["_runtime_digests"] = fail_digest
try:
    assert obs(pins, ProbeCtx(10.0)) == {"kind": "cleanup-unproven"}
    pf = preflight_mod["make_preflight"](
        expected_receipt=real_receipt,
        observe_runtime=obs,
        observe_seccomp=lambda _c: {
            "platform": "Linux", "arch": "x86_64",
            "filter_bytes": runpy.run_path("lib/strict-desktop-seccomp.py")["seccomp_program_for_arch"]("x86_64"),
            "seccomp_supported": True,
            "probe": {"status": "ok", "seccomp_mode": 2, "parent_filters": 0, "probe_filters": 1,
                      "vsock_errno": errno.EAFNOSUPPORT, "io_uring_errno": errno.ENOSYS, "cleanup": "stopped"},
        },
        observe_isolation=lambda _c: {k: {"ok": True} for k in preflight_mod["HOST_ISOLATION_CHECKS"]},
        observe_display=lambda _c: {
            "platform": "Linux",
            "display_vars": {"sandbox": [], "control": {"injected": list(runpy.run_path("lib/strict-desktop-display.py")["DISPLAY_ENV_VARS"]),
                                                        "observed": list(runpy.run_path("lib/strict-desktop-display.py")["DISPLAY_ENV_VARS"])}},
            "display_paths": {"checked": list(runpy.run_path("lib/strict-desktop-display.py")["REQUIRED_DISPLAY_PATHS"]),
                              "sandbox_errnos": {p: errno.ENOENT for p in runpy.run_path("lib/strict-desktop-display.py")["REQUIRED_DISPLAY_PATHS"]},
                              "control_present": True},
            "abstract_probe": {"status": "ok", "sandbox_errno": errno.ECONNREFUSED, "control_result": "connected"},
            "cleanup": "stopped",
        },
        node_path=D["nodeBin"],
        allow_self_owned_node=True,
        browser_path=bwrap_path,
        allow_self_owned_browser=False,
    )
    ad = {p: (lambda c: {"phase": c.phase, "ok": True}) for p in launcher["PHASES"]}
    ad["preflight"] = pf
    rep = launcher["rehearse_launcher"](ad)
    assert rep is not None and rep["code"] == "step-failed" and rep["cleanup"] == "unproven", rep
finally:
    g["_runtime_digests"] = orig_digests

# 2. Unproven cleanup in findmnt child (call 1) -> {"kind": "cleanup-unproven"}.
orig_controls = g["_make_group_controls"]
def unproven_ctrl():
    return (lambda p: None, lambda p: False)
g["_make_group_controls"] = unproven_ctrl
try:
    assert obs(pins, ProbeCtx(10.0)) == {"kind": "cleanup-unproven"}
finally:
    g["_make_group_controls"] = orig_controls

# 3. Unproven cleanup in sandboxed --version child (call 2) -> {"kind": "cleanup-unproven"}.
ctrl_calls = [0]
def unproven_on_version():
    ctrl_calls[0] += 1
    if ctrl_calls[0] == 2:
        return (lambda p: None, lambda p: False)
    return orig_controls()
g["_make_group_controls"] = unproven_on_version
try:
    assert obs(pins, ProbeCtx(10.0)) == {"kind": "cleanup-unproven"}
finally:
    g["_make_group_controls"] = orig_controls

# 4. EACCES on /proc/sys/kernel/unprivileged_userns_clone raises ReceiptUnavailable (never "not-exposed").
orig_open = open
def eacces_clone(p, *a, **kw):
    if p == "/proc/sys/kernel/unprivileged_userns_clone":
        raise PermissionError(errno.EACCES, "denied", p)
    return orig_open(p, *a, **kw)
g["open"] = eacces_clone
try:
    try:
        obs(pins, ProbeCtx(20.0))
    except ReceiptUnavailable:
        pass
    else:
        raise AssertionError("EACCES clone policy accepted")
finally:
    g.pop("open", None)

# 5. Timeout on sleeper client raises TimeoutError and kills/reaps the real host bwrap process.
class RecordingCtx(ProbeCtx):
    def __init__(self, rem=10.0):
        super().__init__(rem)
        self.procs = []
    def own_child(self, start, _stop, _exited, lasting=False):
        p = start()
        self.procs.append(p)
        return p

obs_slp = mk(
    client_path=D["sleeper"], client_entrypoint=D["epPath"],
    node_path=D["nodeBin"], bwrap_path=bwrap_path,
    store_parent=D["dir"],
    sandbox_args=(*base, "--ro-bind", D["sleeperScript"], D["sleeperScript"]),
    allow_self_owned_client=True, allow_self_owned_node=True, timeout_s=1.0,
)
slp_pins = {**pins, "client_sha256": sha(D["sleeper"])}
rc = RecordingCtx(10.0)
try:
    obs_slp(slp_pins, rc)
except TimeoutError:
    pass
else:
    raise AssertionError("expected TimeoutError on sleeper client")
assert len(rc.procs) == 2, f"expected findmnt + sleeper bwrap, got {len(rc.procs)}"
bwrap_proc = rc.procs[-1]
try:
    try:
        os.kill(bwrap_proc.pid, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(f"timed-out bwrap {bwrap_proc.pid} still alive after timeout")
finally:
    try:
        os.killpg(bwrap_proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        bwrap_proc.wait(timeout=2)
    except (OSError, subprocess.SubprocessError):
        pass

print("OK")
`, { nodeBin: node.path, nodeSha: node.sha256, epPath, dir, sleeper, sleeperScript });
  assert.equal(out.trim(), "OK");
});
