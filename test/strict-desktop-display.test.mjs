// Offline tests for #231 slice 4: display-isolation preflight evaluator and
// read-only /proc agent sandbox verifier (lib/strict-desktop-display.py).
//
// SAFETY: never connects to any live WSLg, X11, Wayland, Pulse, or session-bus
// socket. Real desktop paths are checked via readlink/lstat/environ only.
// Strict status remains unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "Linux /proc and bwrap checks only" };

function runPy(code) {
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", code], {
    cwd: ROOT,
    encoding: "utf8",
    env: {},
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr + "\n" + res.stdout);
  return res.stdout;
}

test("evaluate_display_preflight accepts valid observation and fails closed on every invalid or leaked input", linux, () => {
  const out = runPy(String.raw`
import copy, runpy
mod = runpy.run_path("lib/strict-desktop-display.py")
ev = mod["evaluate_display_preflight"]
ENOENT, ENOTDIR, EACCES, ECONNREFUSED = 2, 20, 13, 111

def valid():
    return {
        "platform": "Linux",
        "display_vars": {
            "sandbox": [],
            "control": {"injected": ["DISPLAY", "WAYLAND_DISPLAY"], "observed": ["DISPLAY", "WAYLAND_DISPLAY"]},
        },
        "display_paths": {
            "checked": ["/tmp/.X11-unix", "/mnt/wslg"],
            "sandbox_errnos": {"/tmp/.X11-unix": ENOENT, "/mnt/wslg": ENOTDIR},
            "control_present": True,
        },
        "abstract_probe": {
            "status": "ok",
            "sandbox_errno": ECONNREFUSED,
            "control_result": "connected",
        },
        "cleanup": "stopped",
    }

def check(obs, code):
    got = ev(obs)
    assert got == {"check": "n4-display", "ok": False, "code": code}, (obs, got, code)

assert ev(valid()) == {"check": "n4-display", "ok": True}

# Structural / malformed top-level inputs.
for bad in (None, [], "ok", {k: v for k, v in valid().items() if k != "cleanup"}, {**valid(), "extra": 1}):
    check(bad, "evidence-invalid")
check({**valid(), "platform": ""}, "evidence-invalid")
check({**valid(), "platform": "Darwin"}, "prerequisite-unavailable")
check({**valid(), "cleanup": "unproven"}, "step-failed")
check({**valid(), "cleanup": "maybe"}, "evidence-invalid")

# display_vars: leaked var in sandbox or weak/malformed positive control.
for var in sorted(mod["DISPLAY_ENV_VARS"]):
    o = valid()
    o["display_vars"]["sandbox"] = [var]
    check(o, "step-failed")
o = valid(); o["display_vars"]["sandbox"] = "DISPLAY"; check(o, "evidence-invalid")
o = valid(); o["display_vars"]["sandbox"] = [1]; check(o, "evidence-invalid")
o = valid(); o["display_vars"]["control"] = {"injected": [], "observed": []}; check(o, "evidence-invalid")
o = valid(); o["display_vars"]["control"] = {"injected": ["UNRELATED"], "observed": ["UNRELATED"]}; check(o, "evidence-invalid")
o = valid(); o["display_vars"]["control"] = {"injected": ["DISPLAY", "WAYLAND_DISPLAY"], "observed": ["DISPLAY"]}; check(o, "step-failed")
o = valid(); o["display_vars"]["control"]["extra"] = 1; check(o, "evidence-invalid")

# display_paths: missing required path, non-canonical, duplicates, bool-as-int, present/unreadable errno, failed control.
for bad_checked in (["/tmp/.X11-unix"], ["/mnt/wslg"], ["/tmp/.X11-unix", "/mnt/wslg", "/tmp/.X11-unix"], ["/tmp/.X11-unix/", "/mnt/wslg"], ["/tmp/../tmp/.X11-unix", "/mnt/wslg"], []):
    o = valid()
    o["display_paths"]["checked"] = bad_checked
    o["display_paths"]["sandbox_errnos"] = {p: ENOENT for p in bad_checked}
    check(o, "evidence-invalid")
for bad_errno, want in ((0, "step-failed"), (EACCES, "step-failed"), (True, "evidence-invalid"), ("ENOENT", "evidence-invalid")):
    o = valid()
    o["display_paths"]["sandbox_errnos"]["/tmp/.X11-unix"] = bad_errno
    check(o, want)
o = valid(); o["display_paths"]["sandbox_errnos"] = {"/tmp/.X11-unix": ENOENT}; check(o, "evidence-invalid")
o = valid(); o["display_paths"]["control_present"] = False; check(o, "step-failed")
o = valid(); o["display_paths"]["control_present"] = 1; check(o, "evidence-invalid")

# abstract_probe: status mapping, errno, positive control.
for status, want in (("timeout", "deadline-exceeded"), ("unavailable", "prerequisite-unavailable"), ("failed", "step-failed"), ("unknown", "evidence-invalid"), (123, "evidence-invalid")):
    o = valid(); o["abstract_probe"]["status"] = status; check(o, want)
for err, want in ((0, "step-failed"), (ENOENT, "step-failed"), (False, "evidence-invalid")):
    o = valid(); o["abstract_probe"]["sandbox_errno"] = err; check(o, want)
for ctrl, want in (("ECONNREFUSED", "step-failed"), ("", "step-failed"), (True, "evidence-invalid")):
    o = valid(); o["abstract_probe"]["control_result"] = ctrl; check(o, want)

print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("check_agent_display_isolation and check_agent_sandbox_display verify synthetic /proc trees strictly", linux, () => {
  const out = runPy(String.raw`
import os, runpy, shutil, tempfile
mod = runpy.run_path("lib/strict-desktop-display.py")
check_one = mod["check_agent_display_isolation"]
check_all = mod["check_agent_sandbox_display"]

tmp = tempfile.mkdtemp(prefix="disp-proc-")
try:
    def make_proc(pid, *, net="net:[200]", mnt="mnt:[200]", env=b"PATH=/usr/bin\0", paths=(), fds=()):
        p = os.path.join(tmp, str(pid))
        os.makedirs(os.path.join(p, "ns"), exist_ok=True)
        os.makedirs(os.path.join(p, "root"), exist_ok=True)
        os.makedirs(os.path.join(p, "fd"), exist_ok=True)
        os.symlink(net, os.path.join(p, "ns", "net"))
        os.symlink(mnt, os.path.join(p, "ns", "mnt"))
        with open(os.path.join(p, "environ"), "wb") as f:
            f.write(env)
        for rel in paths:
            full = os.path.join(p, "root", rel.lstrip("/"))
            os.makedirs(full, exist_ok=True)
        for idx, target in enumerate(fds):
            os.symlink(target, os.path.join(p, "fd", str(idx)))
        return p

    self_ns = os.path.join(tmp, "self", "ns")
    os.makedirs(self_ns, exist_ok=True)
    os.symlink("net:[100]", os.path.join(self_ns, "net"))
    os.symlink("mnt:[100]", os.path.join(self_ns, "mnt"))

    # Happy path.
    make_proc(10, fds=("/dev/null", "/tmp/work/file.txt"))
    assert check_one(10, proc_root=tmp) == {"check": "n4-display-sandbox", "ok": True}
    make_proc(11)
    assert check_all([10, 11], proc_root=tmp) == {"check": "n4-display-sandbox", "ok": True, "checked": 2}

    # Invalid PIDs.
    for bad in (0, -1, True, "10", None):
        assert check_one(bad, proc_root=tmp)["code"] == "evidence-invalid", bad
    for bad in ([], [10, 10], "10", [0]):
        assert check_all(bad, proc_root=tmp)["code"] == "evidence-invalid", bad

    # Shared namespaces.
    make_proc(20, net="net:[100]")
    assert check_one(20, proc_root=tmp)["reason"] == "shared-net-ns"
    make_proc(21, mnt="mnt:[100]")
    assert check_one(21, proc_root=tmp)["reason"] == "shared-mnt-ns"
    assert check_one(9999, proc_root=tmp)["reason"] == "ns-unreadable"

    # Every forbidden display/desktop env var fails closed.
    for i, var in enumerate(sorted(mod["DISPLAY_ENV_VARS"])):
        pid = 30 + i
        make_proc(pid, env=f"PATH=/usr/bin\0{var}=val\0".encode("ascii"))
        r = check_one(pid, proc_root=tmp)
        assert r["ok"] is False and r["reason"] == "display-env-present", (var, r)

    # Oversize environ fails closed.
    make_proc(50, env=b"A=" + b"x" * (mod["MAX_ENVIRON_BYTES"] + 1))
    assert check_one(50, proc_root=tmp)["reason"] == "environ-unreadable"

    # Each forbidden desktop path fails closed when present in /proc/<pid>/root.
    for i, rel in enumerate(mod["SANDBOX_DESKTOP_PATHS"]):
        pid = 60 + i
        make_proc(pid, paths=(rel,))
        r = check_one(pid, proc_root=tmp)
        assert r["ok"] is False and r["reason"] == "display-path-present", (rel, r)

    # Unreadable metadata fails closed (non-root only).
    if os.geteuid() != 0:
        make_proc(70, paths=("/tmp",))
        locked = os.path.join(tmp, "70", "root", "tmp")
        os.chmod(locked, 0o000)
        try:
            assert check_one(70, proc_root=tmp)["reason"] == "display-path-unreadable"
        finally:
            os.chmod(locked, 0o700)

    # Forbidden fd symlink targets refuse; unrelated sibling prefixes pass.
    for i, target in enumerate(("/tmp/.X11-unix", "/tmp/.X11-unix/X0", "/mnt/wslg/wayland-0", "/run/WSL/1_interop")):
        pid = 80 + i
        make_proc(pid, fds=(target,))
        r = check_one(pid, proc_root=tmp)
        assert r["ok"] is False and r["reason"] == "display-fd-present", (target, r)
    make_proc(90, fds=("/tmp/.X11-unix-other",))
    assert check_one(90, proc_root=tmp) == {"check": "n4-display-sandbox", "ok": True}

    # Namespace-wide check fails on first failing PID.
    r_all = check_all([10, 20], proc_root=tmp)
    assert r_all["ok"] is False and r_all["reason"] == "shared-net-ns"
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("real bwrap sandbox passes check_agent_display_isolation and positive controls fail closed", linux, (t) => {
  if (!fs.existsSync("/usr/bin/bwrap")) {
    t.skip("/usr/bin/bwrap unavailable");
    return;
  }
  const probe = spawnSync("/usr/bin/bwrap", ["--unshare-all", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--", "/bin/true"], {
    env: {},
    timeout: 15_000,
  });
  if (probe.status !== 0) {
    t.skip(`bwrap unprivileged userns unavailable: ${probe.stderr?.toString() ?? probe.status}`);
    return;
  }

  const out = runPy(String.raw`
import os, runpy, shutil, subprocess, tempfile, time
mod = runpy.run_path("lib/strict-desktop-display.py")
check_one = mod["check_agent_display_isolation"]

fake_x11 = tempfile.mkdtemp(prefix="disp-fake-x11-")
try:
    def base_argv(net=True, clearenv=True, extra=()):
        argv = ["/usr/bin/bwrap", "--unshare-user-try", "--unshare-ipc", "--unshare-pid",
                "--unshare-uts", "--unshare-cgroup-try", "--die-with-parent", "--new-session"]
        if net:
            argv.append("--unshare-net")
        if clearenv:
            argv.append("--clearenv")
        argv += ["--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib"]
        if os.path.exists("/lib64"):
            argv += ["--ro-bind", "/lib64", "/lib64"]
        argv += ["--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev"]
        argv += list(extra)
        return argv + ["--", "/usr/bin/python3", "-I", "-c", "import time; print('READY', flush=True); time.sleep(30)"]

    def run_case(argv, env):
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        try:
            line = p.stdout.readline()
            assert line == b"READY\n", (line, p.stderr.read())
            return check_one(p.pid)
        finally:
            p.kill()
            p.wait(timeout=5)
            p.stdout.close()
            p.stderr.close()

    # Isolated sandbox passes.
    assert run_case(base_argv(), {}) == {"check": "n4-display-sandbox", "ok": True}

    # Positive control 1: leaked DISPLAY env var.
    r_env = run_case(base_argv(clearenv=False), {"DISPLAY": ":0"})
    assert r_env["ok"] is False and r_env["reason"] == "display-env-present", r_env

    # Positive control 2: shared network namespace.
    r_net = run_case(base_argv(net=False), {})
    assert r_net["ok"] is False and r_net["reason"] == "shared-net-ns", r_net

    # Positive control 3: private temp dir bound at /tmp/.X11-unix (never touches real WSLg sockets).
    r_path = run_case(base_argv(extra=["--ro-bind", fake_x11, "/tmp/.X11-unix"]), {})
    assert r_path["ok"] is False and r_path["reason"] == "display-path-present", r_path
finally:
    shutil.rmtree(fake_x11, ignore_errors=True)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});
