import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("waiting init requires one live pidfd, a matching nested PID 1, filter, clean environment and null stdio", {
  skip: process.platform !== "linux",
}, () => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", String.raw`
import os, runpy, signal, subprocess, sys
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

observe = runpy.run_path("lib/strict-launcher-init.py")["waiting_init"]

@contextmanager
def child(**options):
    args = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={})
    # Like the real init, acknowledge readiness from inside the final image.
    # Popen alone can return before /proc exposes its inherited environment.
    ready = "import os, signal; os.kill(os.getpid(), signal.SIGSTOP)"
    with subprocess.Popen([sys.executable, "-I", "-S", "-c", ready], **{**args, **options}) as proc:
        try:
            child_pid, status = os.waitpid(proc.pid, os.WUNTRACED)
            assert child_pid == proc.pid and os.WIFSTOPPED(status) and os.WSTOPSIG(status) == signal.SIGSTOP
            expected_env = (args | options)["env"]
            assert Path(f"/proc/{proc.pid}/environ").read_bytes() == b"".join(
                f"{k}={v}\0".encode() for k,v in expected_env.items())
            fd = os.pidfd_open(proc.pid)
            try:
                yield proc, fd
            finally:
                os.close(fd)
        finally:
            proc.kill()

# Ordinary children have no nested PID 1. Supply only the status observations
# of a nested process. The pidfds, /proc descriptors and environments are real.
with child() as (proc, fd), child() as (other, other_fd):
    pid = proc.pid
    assert observe(pid, fd) is None
    read = Path.read_bytes
    parent = b"Seccomp:\t0\nSeccomp_filters:\t0\n"
    def nested(pid):
        return b"NSpid:\t%d\t1\nSeccomp:\t2\nSeccomp_filters:\t1\n" % pid
    def data(path):
        if str(path) == "/proc/self/status":
            return parent
        if path.name == "status":
            return status
        return read(path)
    with patch.object(Path, "read_bytes", data):
        status = nested(pid)
        expected = {"addedFilters":1, "noInheritedEnvironment":True, "descriptors":dict.fromkeys("012","/dev/null")}
        assert observe(pid, fd) == expected
        assert observe(pid, other_fd) is None
        assert observe(True, fd) is None and observe(pid, False) is None
        assert observe(pid, -1) is None
        with open("/dev/null") as null:
            assert observe(pid, null.fileno()) is None
        for status in (b"", parent, nested(pid + 1), nested(pid).replace(b"\t1\n", b"\t2\n", 1),
                       nested(pid) + b"Seccomp:\t2\n", nested(pid).replace(b"filters:\t1", b"filters:\t2"),
                       nested(pid).replace(b"filters:\t1", b"filters:\t0"), nested(pid) + b"NSpid:\t1\n"):
            assert observe(pid, fd) is None
        # Counts must agree with mode on both sides, even when the delta is one.
        for parent, status in (
                (b"Seccomp:\t0\nSeccomp_filters:\t1\n", nested(pid).replace(b"filters:\t1", b"filters:\t2")),
                (b"Seccomp:\t0\nSeccomp_filters:\t0\n", nested(pid).replace(b"Seccomp:\t2", b"Seccomp:\t0")),
                (b"Seccomp:\t1\nSeccomp_filters:\t0\n", nested(pid)),
                (b"Seccomp:\t2\nSeccomp_filters:\t0\n", nested(pid)),
                (b"Seccomp:\t0\nSeccomp_filters:\t0\n", nested(pid).replace(b"filters:\t1", b"filters:\t-1")),
                (b"Seccomp:\t0\nSeccomp_filters:\t0\n", nested(pid).replace(b"filters:\t1", b"filters:\t1 2"))):
            assert observe(pid, fd) is None, (parent, status)
        parent = b"Seccomp:\t0\nSeccomp_filters:\t0\n"
        with open("/dev/null") as extra:
            for options in (dict(pass_fds=(extra.fileno(),)), dict(stderr=subprocess.PIPE),
                            dict(env={"PWD":"/other"}), dict(env={"DISPLAY":":0"})):
                with child(**options) as (wrong, handle):
                    status = nested(wrong.pid)
                    assert observe(wrong.pid, handle) is None, options
        status = nested(pid)
        assert observe(pid, fd) == expected
        live = observe.__globals__["_live"]
        checks = []
        def exit_during_observation(p, handle):
            checks.append(p)
            if len(checks) == 2:
                proc.kill()
                proc.wait()
            return live(p, handle)
        with patch.dict(observe.__globals__, _live=exit_during_observation):
            assert observe(pid, fd) is None and checks == [pid, pid]
        assert observe(pid, fd) is None

# WNOWAIT deliberately leaves the exited child unreaped: fdinfo still names
# its PID, so only polling the real pidfd distinguishes it from a live child.
with child() as (zombie, zombie_fd):
    zombie.kill()
    exited = os.waitid(os.P_PID, zombie.pid, os.WEXITED | os.WNOWAIT)
    assert exited.si_pid == zombie.pid
    live = observe.__globals__["_live"]
    info = Path(f"/proc/self/fdinfo/{zombie_fd}").read_bytes()
    assert observe.__globals__["_field"](info, b"Pid") == [str(zombie.pid).encode()]
    assert live(zombie.pid, zombie_fd) is False
`], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), env: {}, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("worker identity binds a live process to the pinned init before client release", {
  skip: process.platform !== "linux",
}, () => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", String.raw`
import os, runpy, subprocess, sys
from pathlib import Path
from unittest.mock import patch

check = runpy.run_path("lib/strict-launcher-init.py")["worker_identity"]
Pin = runpy.run_path("lib/strict-launcher-agent-stop.py")["InitPin"]
parent = os.getpid()
proc = Path("/proc") / str(parent)
started = check.__globals__["_started"](proc)
init = Pin(parent, os.pidfd_open(parent), started, os.readlink(proc / "ns/pid"), started)
with subprocess.Popen([sys.executable, "-I", "-S", "-c", "input()"], stdin=subprocess.PIPE) as child:
    pid = child.pid
    fd = os.pidfd_open(pid)
    try:
        # Real parent, child, pidfds, namespace links and start ticks. Only
        # simulate the inner pid column so CI needs no unshare privilege.
        read = Path.read_bytes
        path = Path("/proc") / str(pid)
        def nested(p):
            data = read(p)
            if p == path / "status":
                data += extra
            if p == proc / "status" or p == path / "status":
                tag = b"1" if p == proc / "status" else inner
                return b"\n".join(line.split()[0]+b"\t"+p.parent.name.encode()+b"\t"+tag
                    if line.startswith(b"NSpid:") else line for line in data.split(b"\n"))
            return data
        with patch.object(Path, "read_bytes", nested):
            inner, extra = b"2", b""
            assert check(init, pid, fd) == {"pid":pid, "started":check.__globals__["_started"](path), "namespacePid":2}
            assert check(init, pid, init.pidfd) is None
            assert check(init._replace(pidfd=fd), pid, fd) is None
            assert check(init._replace(started=started+1), pid, fd) is None
            assert check(init._replace(pid_namespace="pid:[0]"), pid, fd) is None
            assert check(init, parent, init.pidfd) is None
            for extra in (b"\nPPid: 1\n", b"\nTgid: 1\n"):
                assert check(init, pid, fd) is None
            extra = b""
            for inner in (b"1", b"0", b"2 3", b"x", b"2\nNSpid: 1 2"):
                assert check(init, pid, fd) is None
            inner = b"2"
            child.kill()
            os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
            assert check(init, pid, fd) is None
    finally:
        child.kill()
        os.close(fd)
        os.close(init.pidfd)
`], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), env: {}, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
