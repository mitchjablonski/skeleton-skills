import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("waiting init requires one live pidfd, a matching nested PID 1, filter, clean environment and null stdio", {
  skip: process.platform !== "linux",
}, () => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", String.raw`
import os, runpy, subprocess
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

observe = runpy.run_path("lib/strict-launcher-init.py")["waiting_init"]

@contextmanager
def child(**options):
    args = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={})
    with subprocess.Popen(["/usr/bin/sleep", "20"], **{**args, **options}) as proc:
        try:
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
`], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), env: {}, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
