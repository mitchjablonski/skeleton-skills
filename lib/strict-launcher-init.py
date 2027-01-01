"""Observe the waiting namespace init before the host releases a client (#75).

The owner keeps the pidfd open and the start gate closed throughout. No
observation here releases the gate or proves which filter bytes were loaded.
"""
import os
from pathlib import Path
import select
import stat


def _field(data, key):
    rows = [line.split()[1:] for line in data.split(b"\n") if line.startswith(key + b":")]
    if len(rows) != 1:
        raise ValueError("missing or ambiguous kernel field")
    return rows[0]


def _live(pid, pidfd):
    if (type(pid) is not int or pid <= 1 or type(pidfd) is not int or pidfd < 0
            or os.readlink(f"/proc/self/fd/{pidfd}") != "anon_inode:[pidfd]"):
        return False
    info = Path(f"/proc/self/fdinfo/{pidfd}").read_bytes()
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    return _field(info, b"Pid") == [str(pid).encode()] and not poller.poll(0)


def _filters(status):
    mode, count = _field(status, b"Seccomp"), _field(status, b"Seccomp_filters")
    if len(count) != 1 or not count[0].isdigit():
        raise ValueError("invalid filter count")
    number = int(count[0])
    if mode != ([b"2"] if number else [b"0"]):
        raise ValueError("inconsistent filter mode")
    return number


def _stdio(folder):
    if set(os.listdir(folder)) != {"0", "1", "2"}:
        return None
    found = {}
    for name in "012":
        info = os.stat(folder / name)
        if not stat.S_ISCHR(info.st_mode) or info.st_rdev != os.makedev(1, 3):
            return None
        found[name] = "/dev/null"
    return found


def waiting_init(pid, pidfd):
    """Evidence for the observed nested PID 1, or None on any missed check.

    The single extra filter is relative to the spawning host. The host must
    separately verify the program, mounts, ancestry, desktop and peer state.
    """
    try:
        if not _live(pid, pidfd):
            return None
        proc = Path("/proc") / str(pid)
        status = (proc / "status").read_bytes()
        host = Path("/proc/self/status").read_bytes()
        added = _filters(status) - _filters(host)
        clean = (proc / "environ").read_bytes() in (b"", b"PWD=/work\0")
        descriptors = _stdio(proc / "fd")
        if (_field(status, b"NSpid") != [str(pid).encode(), b"1"] or added != 1
                or not clean or descriptors is None or not _live(pid, pidfd)):
            return None
        return {"addedFilters": added, "noInheritedEnvironment": clean, "descriptors": descriptors}
    except (OSError, ValueError, OverflowError):
        return None


def _started(proc):
    # comm may contain spaces, closing parentheses and newlines.
    return int((proc / "stat").read_bytes().rsplit(b") ", 1)[1].split()[19])


def worker_identity(init, pid, pidfd):
    """Check the host's candidate worker against its previously verified InitPin.

    Both pidfds are borrowed and must remain open. The caller owns the closed
    worker gate and identifies the trusted stub. This checks process identity
    only, never readiness, executable provenance, or permission to release.
    """
    try:
        if (type(init.started) is not int or init.started < 0 or pid == init.pid
                or not _live(init.pid, init.pidfd) or not _live(pid, pidfd)):
            return None
        parent = Path("/proc") / str(init.pid)
        worker = Path("/proc") / str(pid)
        if (_started(parent) != init.started
                or _field((parent / "status").read_bytes(), b"NSpid") != [str(init.pid).encode(), b"1"]
                or os.readlink(parent / "ns/pid") != init.pid_namespace
                or os.readlink(worker / "ns/pid") != init.pid_namespace):
            return None
        status = (worker / "status").read_bytes()
        nested = _field(status, b"NSpid")
        started = _started(worker)
        if (len(nested) != 2 or nested[0] != str(pid).encode() or not nested[1].isdigit()
                or int(nested[1]) <= 1 or _field(status, b"PPid") != [str(init.pid).encode()]
                or _field(status, b"Tgid") != [str(pid).encode()] or started < init.started
                or not _live(pid, pidfd) or not _live(init.pid, init.pidfd)):
            return None
        return {"pid": pid, "started": started, "namespacePid": int(nested[1])}
    except (AttributeError, IndexError, OSError, ValueError, OverflowError):
        return None
