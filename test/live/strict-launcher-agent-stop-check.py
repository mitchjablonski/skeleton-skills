#!/usr/bin/python3 -ISB
"""Opt-in #75 check of the agent stop owner against a real Bubblewrap namespace.

For CI or the build box only: `strict-launcher-agent-stop-check.py --run`.
Needs Linux, /usr/bin/bwrap and unprivileged pid namespaces. No display, no
client, no launcher slot. Stops only the processes it starts.
Exit 0 passed, 1 failed, 77 skipped.
"""
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import time
from types import SimpleNamespace

LIB = Path(__file__).resolve().parents[2] / "lib"
STOP = runpy.run_path(str(LIB / "strict-launcher-agent-stop.py"))
BWRAP = "/usr/bin/bwrap"


def children(pid):
    data = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
    return [int(value) for value in data]


def find_init(wrapper, deadline):
    """The wrapper's child that is PID 1 of a new pid namespace, or None."""
    while time.monotonic() < deadline:
        for pid in children(wrapper.pid):
            rows = [row for row in Path(f"/proc/{pid}/status").read_text().splitlines() if row.startswith("NSpid:")]
            if len(rows) == 1 and rows[0].split()[1:] == [str(pid), "1"]:
                return pid
        time.sleep(0.01)
    return None


def launch(owner, generation, started, *, pin=True):
    wrapper = subprocess.Popen([BWRAP, "--unshare-pid", "--die-with-parent", "--ro-bind", "/", "/",
                                "--proc", "/proc", "--dev", "/dev", "--", "/bin/sleep", "60"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env={})
    started.append(wrapper)  # Before anything that can fail, so cleanup always finds it.
    ns = SimpleNamespace(wrapper=wrapper, gate=None, wrapper_started=None, init=None, release_attempted=False)
    owner.own(ns, generation, SimpleNamespace(close=lambda: None))
    init = find_init(wrapper, time.monotonic() + 5)
    if init is None:
        raise RuntimeError("no namespace init")
    if pin:
        pidfd = os.pidfd_open(init)
        ns.init = owner.InitPin(init, pidfd, STOP["_started"](init), os.readlink(f"/proc/{init}/ns/pid"),
                                  STOP["_started"](init))
    return ns, init


def main():
    if sys.argv[1:] != ["--run"]:
        print(__doc__.strip())
        return 77
    if sys.platform != "linux" or not os.access(BWRAP, os.X_OK):
        print("skipped: needs Linux and /usr/bin/bwrap")
        return 77
    os.environ.pop("DISPLAY", None)
    os.environ.pop("WAYLAND_DISPLAY", None)

    class Ctx:
        @staticmethod
        def remaining():
            return 10.0

    owner, started, failures = STOP["AgentStopOwner"]((lambda c, g: True,), grace_seconds=0.5), [], []
    try:
        generation = object()
        ns, _ = launch(owner, generation, started)
        begin = time.monotonic()
        path = owner.request_stop(ns, begin, begin + 10)
        print(f"stop path: {path}")  # Either one passes. PID 1 is Bubblewrap's own init, which ignores SIGTERM.
        proved = owner.prove(ns, time.monotonic() + 5)
        deadline = time.monotonic() + 5
        while owner.exited(ns) is not True and time.monotonic() < deadline:
            time.sleep(0.01)
        census = STOP["scan"](ns.init.pid_namespace, ns.init.since)
        if (path not in ("graceful", "forced") or proved is not True or owner.exited(ns) is not True
                or type(ns.wrapper.returncode) is not int or census or owner.retire(Ctx(), generation) is not True):
            failures.append(f"stop: path={path} proved={proved} code={ns.wrapper.returncode} left={len(census)}")

        # Partial start: the wrapper is killed before its init is pinned.
        partial, _ = launch(owner, object(), started, pin=False)
        owner.terminate(partial)
        time.sleep(0.5)
        if owner.exited(partial) is not None or partial.wrapper.returncode is not None:
            failures.append("partial start counted as proven")
    except (OSError, RuntimeError, ValueError) as error:
        failures.append(f"{type(error).__name__}: {error}")
    finally:
        for wrapper in started:
            if wrapper.returncode is None:
                try:
                    os.kill(wrapper.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                wrapper.wait()
    for failure in failures:
        print("FAIL", failure)
    print("passed" if not failures else "failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
