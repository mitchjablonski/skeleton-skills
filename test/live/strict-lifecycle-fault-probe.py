#!/usr/bin/python3
"""Opt-in Linux N10 lifecycle fault fixture (#154). Never human proof.

The host plays the launcher. It starts an authority stub that holds one
request without replying, and a Bubblewrap PID namespace with a worker, a
fixed child and a session-escaping descendant. On each fault it stops the
namespace by killing its init through a pidfd, without calling the
authority, and proves the stop independently: every member's pidfd reports
exit and no process remains in the namespace's pid-ns inode. Only then may
the stub reply.

Exit 0: passed. Exit 1: a scenario, negative control or cleanup failed.
Exit 2: unsupported arguments or prerequisites.
"""
import json
import os
import pathlib
import platform
import runpy
import select
import shutil
import signal
import socket
import stat as stat_mod
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple
from uuid import UUID

HERE = pathlib.Path(__file__).resolve().parent
HELPER = HERE / "strict-lifecycle-fault-helper.py"
MAX = 32768
WALL_SECONDS = 60
STOP_BOUND = 2.0      # seconds from the fault to a proven namespace stop (scan included)
KILL_BOUND = 0.25     # seconds from the fault to the kill being issued
CLEANUP_BOUND = 10.0  # one shared deadline for all cleanup
DEADLINE = 0.3        # the launcher's authority request deadline
NEGATIVE_BOUND = 0.5  # how long the negative control waits before judging


class Unproven(Exception):
    pass


def limits():
    import resource
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX, MAX))
    resource.setrlimit(resource.RLIMIT_CPU, (10, 10))


def ms(seconds):
    return round(seconds * 1000, 1)


def exited(fd, timeout=0):
    return bool(select.select([fd], [], [], timeout)[0])


class Run:
    def __init__(self, root):
        self.root = root
        self.recorded = False  # a namespace record arrived: later failures are fixture failures
        self.processes = []  # Popen objects, each in its own session
        self.fds = []
        self.inits = []      # pidfds of namespace inits
        self.launcher_children = []  # validated Bubblewrap children of a stand-in
        self.extras = []     # other pidfds whose exit cleanup must confirm
        self.members = []    # every member pidfd ever opened
        self.namespaces = []

    def fd(self, value):
        self.fds.append(value)
        return value

    def launch(self, argv, label, pass_fds=(), stdout=None, stdin=subprocess.DEVNULL):
        err = (self.root / (label + ".err")).open("wb")
        try:
            process = subprocess.Popen(
                argv, stdin=stdin,
                stdout=stdout if stdout is not None else subprocess.DEVNULL,
                stderr=err, pass_fds=pass_fds, env={}, start_new_session=True,
                preexec_fn=limits)
        finally:
            err.close()
        self.processes.append(process)
        return process


def bwrap_argv(stage=None, *, stop_mode=None, silent_child=False, desktop_filter=None, interactive=None):
    argv = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
            "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib"]
    if pathlib.Path("/lib64").exists():
        argv += ["--ro-bind", "/lib64", "/lib64"]
    argv += ["--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev",
             "--ro-bind", str(HELPER), "/helper.py"]
    if stage is not None:
        if (stage.anchor != "/" or stage.parts[:2] == ("/", "mnt")
                or stage.resolve(strict=True) != stage):
            raise RuntimeError("workspace stage refused")
        argv += ["--ro-bind", str(stage), "/fixture-stage"]
    mode = "agent-capture" if stage is not None else "agent"
    if stop_mode is not None:
        assert stop_mode in ("cooperative", "stubborn")
        mode += "-" + stop_mode
    if silent_child:
        assert stage is None and stop_mode is None
        mode = "agent-silent-child"
    if desktop_filter is not None:
        assert not silent_child and (stop_mode is None or (stage is not None and stop_mode == "cooperative"))
        argv += ["--seccomp", str(desktop_filter)]
        mode += "-desktop-policy"
    if interactive is not None:
        assert stage is not None and desktop_filter is not None and stop_mode == "cooperative"
        for source, target in (
            (interactive["client"], "/opt/claude"), (interactive["node"], "/opt/node"),
            (HERE / "strict-interactive-claude-inner.mjs", "/opt/interactive-claude.mjs"),
            (HERE / "strict-interactive-claude-pty.py", "/opt/interactive-pty.py"),
        ):
            argv += ["--ro-bind", str(source), target]
        argv += ["--dir", "/home", "--perms", "0700", "--size", str(64 * 1024 * 1024),
                 "--tmpfs", "/home/agent",
                 "--ro-bind", str(stage), "/work",
                 "--tmpfs", "/tmp", "--chdir", "/work"]
        mode += "-interactive"
    return argv + ["--", "/usr/bin/python3", "-I", "/helper.py", mode]


def seccomp_filter_count(pid):
    status = pathlib.Path(f"/proc/{pid}/status").read_text()
    mode = [line.split()[-1] for line in status.splitlines() if line.startswith("Seccomp:")]
    count = [line.split()[-1] for line in status.splitlines() if line.startswith("Seccomp_filters:")]
    if len(mode) != 1 or len(count) != 1 or not count[0].isascii() or not count[0].isdigit():
        raise RuntimeError("seccomp state unavailable")
    value = int(count[0])
    if not ((mode[0] == "0" and value == 0) or (mode[0] == "2" and value > 0)):
        raise RuntimeError("seccomp state unavailable")
    return value


def desktop_policy_verified(report, worker_filters, parent_filters):
    return report == "vsock-denied" and worker_filters > parent_filters


DESKTOP_VARS = frozenset({b"DISPLAY", b"WAYLAND_DISPLAY", b"XDG_RUNTIME_DIR", b"DBUS_SESSION_BUS_ADDRESS",
                          b"WSL_INTEROP", b"WSLENV", b"PULSE_SERVER"})
DESKTOP_PATHS = ("/tmp/.X11-unix", "/mnt/wslg", "/run/WSL", "/proc/sys/fs/binfmt_misc/WSLInterop")


# bwrap --dev provides these: null, zero, full, random, urandom.
SANDBOX_CHAR_DEVICES = frozenset({(1, 3), (1, 5), (1, 7), (1, 8), (1, 9)})


def namespace_devpts(worker_pid):
    """st_dev of the namespace's own devpts, read through the worker's root.
    None when it is the host's (no private instance), so nothing on it is allowed."""
    private = os.stat(f"/proc/{worker_pid}/root/dev/pts").st_dev
    return None if private == os.stat("/dev/pts").st_dev else private


def host_terminal_held(pid, private_devpts):
    """Host-side check of one member at census time (#270), by allowlist: a
    character device descriptor must be one of bwrap's --dev nodes or sit on
    the namespace's own devpts. Anything else (a host pty master or slave,
    /dev/ptmx, /dev/tty, a console, hvc or vcs) refuses, as does a controlling
    terminal. Reads /proc only; connects to nothing. Later descriptors and
    descendants are not covered."""
    with open(f"/proc/{pid}/stat") as source:
        data = source.read(4096)
    if int(data[data.rindex(")") + 2:].split()[4]) != 0:  # tty_nr
        return True
    base = f"/proc/{pid}/fd"
    for name in os.listdir(base):
        try:
            entry = os.stat(f"{base}/{name}")
        except FileNotFoundError:
            continue
        if not stat_mod.S_ISCHR(entry.st_mode):
            continue
        device = (os.major(entry.st_rdev), os.minor(entry.st_rdev))
        if device not in SANDBOX_CHAR_DEVICES and (private_devpts is None or entry.st_dev != private_devpts):
            return True
    return False


def desktop_reachable(pid):
    """Host-side view of one member's initial environment and filesystem at
    census time (#270): no desktop variable, and no desktop path exists
    through /proc/<pid>/root. lstat only; no socket is opened or connected.
    A path whose metadata can't be read counts as reachable, not missing."""
    with open(f"/proc/{pid}/environ", "rb") as record:
        environ = record.read(1024 * 1024 + 1)
    if len(environ) > 1024 * 1024:
        return True
    names = {entry.split(b"=", 1)[0] for entry in environ.split(b"\0") if entry}
    return bool(DESKTOP_VARS & names) or any(desktop_path_present(f"/proc/{pid}/root{path}") for path in DESKTOP_PATHS)


def desktop_path_present(path):
    try:
        os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        return True  # unreadable metadata refuses
    return True


def read_record(fd, deadline):
    data = b""
    while not data.endswith(b"\n"):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            raise RuntimeError("helper record timeout")
        chunk = os.read(fd, 1024)
        if not chunk or len(data) + len(chunk) > 4096:
            raise RuntimeError("helper record malformed")
        data += chunk
    return json.loads(data)


def boot_ticks():
    """Now, in the clock ticks /proc/<pid>/stat uses for start times."""
    return int(time.clock_gettime(time.CLOCK_BOOTTIME) * os.sysconf("SC_CLK_TCK"))


def host_boot_id():
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as source:
        return parse_boot_id(source.read(38))


def parse_boot_id(value):
    boot_id = value.removesuffix("\n")
    if value != str(UUID(boot_id)) + "\n":
        raise ValueError("noncanonical host boot ID")
    return boot_id


def started_at(pid):
    with open("/proc/%d/stat" % pid) as source:
        data = source.read(4096)
    return int(data[data.rindex(")") + 2:].split()[19])


def ns_of(pid, since=None, *, scanning_owned_child=False):
    try:
        return os.readlink("/proc/%d/ns/pid" % pid)
    except (FileNotFoundError, ProcessLookupError):
        return None  # gone, or a zombie that has released its namespaces
    except PermissionError:
        # Other users' processes, and our own older ones such as the user
        # manager, are normal. One of ours that started after the namespace
        # did could be a member we can't inspect, so the scan is unproven.
        try:
            if since is not None and os.stat("/proc/%d" % pid).st_uid == os.getuid() and started_at(pid) >= since:
                observer_pid = os.getpid()
                observer = observed_nspid(observer_pid)
                candidate = observed_nspid(pid)
                # These single-entry lists prove both processes are at the root of
                # this proc view. An owned Bubblewrap child namespace is below it.
                if scanning_owned_child and observer == [observer_pid] and candidate == [pid]:
                    return None
                raise Unproven({"inaccessible": 1, "observerPidDepth": len(observer) if observer else None,
                                "unreadablePidDepth": len(candidate) if candidate else None})
        except (FileNotFoundError, ProcessLookupError):
            pass
        return None


def nspid_of(pid):
    with open("/proc/%d/status" % pid, "rb") as source:
        complete_rows = source.read(16384).split(b"\n")[:-1]
    rows = [row for row in complete_rows if row.startswith(b"NSpid:")]
    if len(rows) != 1:
        raise RuntimeError("invalid NSpid field")
    return [int(value) for value in rows[0].split()[1:]]


def observed_nspid(pid):
    try:
        identifiers = nspid_of(pid)
    except (OSError, RuntimeError, ValueError):
        return None
    if not identifiers or identifiers[0] != pid or any(number <= 0 for number in identifiers):
        return None
    return identifiers


def stat_of(pid):
    with open("/proc/%d/stat" % pid) as source:
        data = source.read(4096)
    fields = data[data.rindex(")") + 2:].split()
    return {"state": fields[0], "ppid": int(fields[1]), "pgrp": int(fields[2]), "session": int(fields[3])}


def parent_of(pid):
    try:
        return stat_of(pid)["ppid"]
    except (OSError, ValueError):
        return None


def zombie(pid):
    """True only when the whole thread group has exited and awaits reaping.

    A leader that called pthread_exit shows state Z while other threads run,
    so every task must be Z or X. A task that vanishes mid-read counts as gone.
    """
    try:
        tasks = os.listdir("/proc/%d/task" % pid)
    except (FileNotFoundError, ProcessLookupError):
        return True
    for tid in tasks:
        try:
            with open("/proc/%d/task/%s/stat" % (pid, tid)) as source:
                data = source.read(4096)
        except (FileNotFoundError, ProcessLookupError):
            continue
        if data[data.rindex(")") + 2:].split()[0] not in ("Z", "X"):
            return False
    return True


def scan(pid_ns, since):
    """Host PIDs of live processes in an owned nested Bubblewrap PID namespace."""
    found = []
    for name in os.listdir("/proc"):
        if name.isdigit() and ns_of(int(name), since, scanning_owned_child=True) == pid_ns:
            if not zombie(int(name)):
                found.append(int(name))
    return sorted(found)


class PinnedMember(NamedTuple):
    role: str
    pid: int
    start_ticks: int


class PinnedNamespace(NamedTuple):
    boot_id: str
    pid_namespace: str
    since_ticks: int
    outer_pid: int
    outer_start_ticks: int
    outer_fd: int
    member_handles: tuple[tuple[PinnedMember, int], ...]


def start_namespace(run, label, launcher=False, *, stage=None, stop_mode=None, silent_child=False,
                    desktop_policy=False, interactive=None, stage_check=None):
    """Start the agent namespace, directly or under a launcher stand-in."""
    def launch(argv, **kwargs):
        # The managed launcher keeps its stage pins until this call returns.
        if stage_check is not None and stage_check() is not True:
            raise RuntimeError("workspace stage changed")
        return run.launch(argv, label, **kwargs)

    boot_id = host_boot_id()
    read_end, write_end = os.pipe()
    run.fd(read_end)
    since = max(0, boot_ticks() - 1)  # one tick of margin for rounding
    try:
        if desktop_policy:
            if launcher or platform.machine() != "x86_64":
                raise RuntimeError("desktop policy setup unsupported")
            parent_filters = seccomp_filter_count("self")
            policy = runpy.run_path(str(HERE / "strict-desktop-seccomp.py"))
            with tempfile.TemporaryFile(dir=run.root) as compiled:
                compiled.write(policy["seccomp_program"]())
                compiled.seek(0)
                fd = compiled.fileno()
                argv = bwrap_argv(stage, stop_mode=stop_mode, silent_child=silent_child, desktop_filter=fd,
                                 interactive=interactive)
                process = launch(argv, pass_fds=(fd,), stdout=write_end,
                                 stdin=interactive["channel"] if interactive is not None else subprocess.DEVNULL)
        else:
            assert interactive is None
            argv = bwrap_argv(stage, stop_mode=stop_mode, silent_child=silent_child)
            if launcher:
                argv = ["/usr/bin/python3", "-I", str(HELPER), "launcher", "--"] + argv
            process = launch(argv, stdout=write_end)
    finally:
        os.close(write_end)
    record = read_record(read_end, time.monotonic() + 5)
    run.recorded = True
    # Anchor the namespace from the host: the outer Bubblewrap process is the
    # one we launched (or the launcher stand-in's only child), and init is its
    # only child. The namespace identity comes from that verified init, and
    # the record from inside must agree with it.
    procs = [int(n) for n in os.listdir("/proc") if n.isdigit()]
    outer = process.pid
    if launcher:
        kids = [pid for pid in procs if parent_of(pid) == process.pid]
        assert len(kids) == 1, "launcher stand-in should have one child"
        outer = kids[0]
    outer_started = started_at(outer)
    outer_fd = run.fd(os.pidfd_open(outer))
    assert (parent_of(outer) == (process.pid if launcher else os.getpid())
            and started_at(outer) == outer_started and outer_started >= since and not exited(outer_fd))
    run.extras.append(outer_fd)
    if launcher:
        run.launcher_children.append(outer_fd)
    inits = [pid for pid in procs if parent_of(pid) == outer]
    assert len(inits) == 1, "bubblewrap should have one child, the namespace init"
    init_pid = inits[0]
    init_started = started_at(init_pid)
    init_fd = os.pidfd_open(init_pid)
    run.members.append(init_fd)
    pid_ns = ns_of(init_pid)
    assert parent_of(init_pid) == outer and started_at(init_pid) == init_started and init_started >= since
    assert not exited(outer_fd) and not exited(init_fd), "init changed while opening it"
    assert nspid_of(init_pid)[-1] == 1, "bubblewrap's child is not namespace PID 1"
    assert isinstance(pid_ns, str) and pid_ns.startswith("pid:[") and len(pid_ns) < 64
    assert pid_ns != os.readlink("/proc/self/ns/pid")
    run.inits.append(init_fd)
    members = {"init": {"pid": init_pid, "fd": init_fd, "startTicks": init_started}}
    namespace = {"pidNs": pid_ns, "members": members, "process": process, "since": since,
                 "outer": outer, "outerFd": outer_fd}
    if interactive is not None:
        namespace["interactive"] = True
    run.namespaces.append(namespace)
    assert record["pidNs"] == pid_ns
    roles = {1: "init", record["worker"]: "worker", record["child"]: "child", record["escapee"]: "escapee"}
    assert len(roles) == 4
    expected_roles = set(roles.values())
    if silent_child:
        assert record.keys() == {"pidNs", "worker", "child", "escapee"}
        expected_roles.add("silentChild")
    for pid in scan(pid_ns, since):
        if pid == init_pid:
            continue
        started = started_at(pid)
        assert started >= since and ns_of(pid) == pid_ns
        fd = os.pidfd_open(pid)
        run.members.append(fd)
        # The census identifies the member, then the pidfd pins that identity.
        nspid = nspid_of(pid)
        assert started_at(pid) == started and ns_of(pid) == pid_ns and not exited(fd)
        assert len(nspid) >= 2 and nspid[0] == pid
        role = roles.get(nspid[-1])
        if role is None and silent_child:
            role = "silentChild"
        assert role and role not in members, "unexpected namespace member"
        members[role] = {"pid": pid, "fd": fd, "startTicks": started}
    assert set(members) == expected_roles, "namespace members missing"
    assert started_at(init_pid) == init_started and ns_of(init_pid) == pid_ns
    assert not exited(init_fd), "namespace init exited during the census"
    worker, child, escapee = (stat_of(members[r]["pid"]) for r in ("worker", "child", "escapee"))
    assert child["pgrp"] == members["child"]["pid"] != worker["pgrp"], "agent group not separate"
    assert escapee["pgrp"] != child["pgrp"] and escapee["session"] not in (worker["session"], child["session"])
    if silent_child:
        member = members["silentChild"]
        child_stat = stat_of(member["pid"])
        assert child_stat["ppid"] == members["worker"]["pid"]
        assert (child_stat["pgrp"], child_stat["session"]) == (worker["pgrp"], worker["session"])
        assert not exited(member["fd"])
    if desktop_policy:
        owned_worker = members["worker"]
        if (exited(owned_worker["fd"])
                or not desktop_policy_verified(record.get("desktopIsolation"),
                                               seccomp_filter_count(owned_worker["pid"]), parent_filters)
                or (stage is not None and record.get("controlTerminalAbsent") is not True)
                or (interactive is not None and record.get("desktopEndpointsAbsent") is not True)
                # The worker's own report is backed by the host's view of every member.
                or (stage is not None and any(host_terminal_held(m["pid"], namespace_devpts(owned_worker["pid"]))
                                              for m in members.values()))
                or (interactive is not None and any(desktop_reachable(m["pid"]) for m in members.values()))
                # Each pid was read by number, so every member must still be the pinned one.
                or any(exited(m["fd"]) for m in members.values())):
            raise RuntimeError("desktop policy proof unavailable")
    if stop_mode is not None:
        namespace["workerStatus"] = read_end
    if stage is not None:
        digests = record["digests"]
        assert isinstance(digests, dict) and digests.keys() == {"context.txt", "plan.js"}
        assert all(isinstance(value, str) and len(value) == 64
                   and all(ch in "0123456789abcdef" for ch in value)
                   for value in digests.values())
        namespace["digests"] = digests
    namespace["pinned"] = PinnedNamespace(
        boot_id, pid_ns, since, outer, outer_started, outer_fd,
        tuple((PinnedMember(role, member["pid"], member["startTicks"]), member["fd"])
              for role, member in members.items()))
    return namespace


def stop_namespace(namespace):
    """Physical stop: kill the namespace init through its pidfd. No authority call."""
    try:
        signal.pidfd_send_signal(namespace["members"]["init"]["fd"], signal.SIGKILL)
    except ProcessLookupError:
        pass


class NamespaceStopProof(NamedTuple):
    boot_id: str
    pid_namespace: str
    since_ticks: int
    outer_pid: int
    outer_start_ticks: int
    exited_members: tuple[PinnedMember, ...]


def prove_stopped(namespace, deadline, extra=()):
    """By the deadline, every member (and any extra handle) has exited and the namespace is empty."""
    pinned = namespace["pinned"]
    alive = []
    members = []
    for member, fd in pinned.member_handles:
        if exited(fd, max(0, deadline - time.monotonic())):
            members.append(member)
        else:
            alive.append(member.role)
    for role, fd in extra:
        if not exited(fd, max(0, deadline - time.monotonic())):
            alive.append(role)
    left = scan(pinned.pid_namespace, pinned.since_ticks)
    if alive or left:
        raise Unproven({"alive": sorted(alive), "remaining": len(left)})
    proof = NamespaceStopProof(pinned.boot_id, pinned.pid_namespace, pinned.since_ticks,
                               pinned.outer_pid, pinned.outer_start_ticks, tuple(members))
    if time.monotonic() > deadline:
        raise Unproven({"late": True})  # the proof, scan included, overran the bound
    return proof


def start_authority(run, label):
    host, stub = socket.socketpair()
    host_fd = run.fd(host.detach())
    release_r, release_w = os.pipe()
    run.fd(release_w)
    status_r, status_w = os.pipe()
    run.fd(status_r)
    try:
        process = run.launch(["/usr/bin/python3", "-I", str(HELPER), "authority",
                              str(stub.fileno()), str(release_r), str(status_w)],
                             label, pass_fds=(stub.fileno(), release_r, status_w))
    finally:
        stub.close()  # the stub holds the only peer end, so its exit is EOF here
        os.close(release_r)
        os.close(status_w)
    authority = {"sock": host_fd, "release": release_w, "status": status_r,
                 "process": process, "fd": run.fd(os.pidfd_open(process.pid))}
    os.write(host_fd, b"endSession\n")
    authority["sentAt"] = time.monotonic()
    assert read_record_raw(status_r, time.monotonic() + 5) == b"held\n", "authority did not hold"
    return authority


def read_record_raw(fd, deadline):
    data = b""
    while not data.endswith(b"\n"):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            raise RuntimeError("helper status timeout")
        chunk = os.read(fd, 64)
        if not chunk or len(data) + len(chunk) > 64:
            raise RuntimeError("helper status malformed")
        data += chunk
    return data


def still_held(authority):
    return not exited(authority["fd"]) and not select.select([authority["sock"]], [], [], 0)[0]


def release_and_reply(authority, stopped_ns):
    """Let the stub reply only now, and show its reply came after the stop."""
    assert still_held(authority), "authority replied or exited before release"
    os.write(authority["release"], b"R")
    reply = read_record(authority["sock"], time.monotonic() + 5)
    assert reply["result"] == "admissions-revoked"
    assert isinstance(reply["releasedAtNs"], int) and reply["releasedAtNs"] > stopped_ns
    # Observed by the stub, not read from our code: no byte reached it
    # between the request and the release, so the stop made no authority call.
    assert reply["bytesBeforeRelease"] == 0, "the launcher wrote to the authority before release"
    authority["process"].wait(timeout=5)
    assert authority["process"].returncode == 0
    return True


def alive_at_fault(namespace):
    """No-fault observation: until the fault, every member is alive and the namespace is intact."""
    dead = [role for role, m in namespace["members"].items() if exited(m["fd"])]
    recorded_pids = sorted(m["pid"] for m in namespace["members"].values())
    live = scan(namespace["pidNs"], namespace["since"])
    assert not dead
    if not namespace.get("interactive"):
        assert live == recorded_pids, "namespace changed before the fault"
        return
    interactive_census(namespace["pidNs"], namespace["since"], recorded_pids,
                       namespace["members"]["worker"]["pid"], live)


def namespace_identity(pid, pid_ns):
    """(ppid, start ticks) of a live member of pid_ns, or None. With pid_ns
    None, of any live process.

    Every read goes through one /proc/<pid> directory fd, so they describe
    the same process; once it exits they fail instead of reading a reused
    PID. Liveness is the whole thread group's: a leader that called
    pthread_exit reads Z while its other threads still run, and that process
    is alive.
    """
    try:
        dir_fd = os.open("/proc/%d" % pid, os.O_RDONLY | os.O_DIRECTORY)
    except (FileNotFoundError, ProcessLookupError):
        return None
    try:
        with open(os.open("stat", os.O_RDONLY, dir_fd=dir_fd), "rb") as source:
            data = source.read(4096)
        if pid_ns is not None and os.readlink("ns/pid", dir_fd=dir_fd) != pid_ns:
            return None
        task_fd = os.open("task", os.O_RDONLY | os.O_DIRECTORY, dir_fd=dir_fd)
        try:
            live = False
            for tid in os.listdir(task_fd):
                try:
                    with open(os.open(tid + "/stat", os.O_RDONLY, dir_fd=task_fd), "rb") as task:
                        state = task.read(4096)
                except (FileNotFoundError, ProcessLookupError):
                    continue
                if state[state.rindex(b")") + 2:].split()[0] not in (b"Z", b"X"):
                    live = True
                    break
        finally:
            os.close(task_fd)
    except (FileNotFoundError, ProcessLookupError):
        return None
    finally:
        os.close(dir_fd)
    if not live:
        return None
    fields = data[data.rindex(b")") + 2:].split()
    return int(fields[1]), int(fields[19])


def parent_namespace(pid):
    """The PID namespace link of a parent, None only if it has gone. A live
    parent whose link can't be read (another user's, or one that made itself
    non-dumpable) reads as unreadable, which the census treats as outside."""
    try:
        return os.readlink("/proc/%d/ns/pid" % pid)
    except (FileNotFoundError, ProcessLookupError):
        return None
    except PermissionError:
        return "unreadable"


CENSUS_PASSES = 10
CENSUS_PAUSE = 0.05


def interactive_census(pid_ns, since, recorded, worker, live, *, identity=namespace_identity,
                       namespace=parent_namespace, rescan=scan, pause=CENSUS_PAUSE, passes=CENSUS_PASSES):
    """Every unrecorded live member must descend from the verified worker.

    Interactive startup follows the initial census, so later processes are
    expected, but only as the worker's descendants inside the same namespace.
    A process that exits, or leaves the namespace, between the scan and its
    parent read is gone rather than unaccounted. Ownership is kept by (PID,
    start time) across passes, so a child seen under an owned parent stays
    owned after that parent exits and it is reparented to init. A process
    whose live parent is outside the namespace was put there from outside
    (a setns joiner's child) and refuses at once, even if it exits later.
    Any other process still unaccounted after the last pass refuses too.
    """
    worker_identity = identity(worker, pid_ns)
    assert worker_identity is not None, "the verified worker has gone"
    owned = {worker: worker_identity[1]}
    recorded = set(recorded)
    for attempt in range(passes):
        if attempt:
            time.sleep(pause)
            live = rescan(pid_ns, since)
        assert recorded <= set(live), "a recorded member left the namespace"
        assert len(live) - len(recorded) <= 32, "too many interactive descendants"
        pending = {}
        for pid in set(live) - recorded:
            found = identity(pid, pid_ns)
            if found is not None and owned.get(pid) != found[1]:
                parent_ns = namespace(found[0])
                assert parent_ns is None or parent_ns == pid_ns, "interactive process with a parent outside the namespace"
                pending[pid] = found
        progress = True
        while pending and progress:
            progress = False
            for pid, (ppid, start) in list(pending.items()):
                parent = owned.get(ppid)
                if parent is None or parent > start:
                    continue
                # The parent PID must still name the process that was owned,
                # or be absent; a reused PID confers nothing. Looked up in any
                # namespace, so a live process elsewhere doesn't read as exited.
                current = identity(ppid, None)
                if current is not None and current[1] != parent:
                    continue
                owned[pid] = start
                del pending[pid]
                progress = True
        if not pending:
            return
    raise AssertionError("unaccounted interactive descendant")


def selective_child_stop(namespace):
    """Stop only the agent-group child, through its pidfd (it is alone in its group)."""
    signal.pidfd_send_signal(namespace["members"]["child"]["fd"], signal.SIGKILL)


def fault_stop(namespace, inject, fault_at):
    """The launcher's stop step, timed from the fault itself.

    fault_at is when the fault objectively happened (the request deadline, or
    the moment the host caused the exit or hangup), not when the host noticed.
    The kill must be issued within KILL_BOUND and proven, scan included,
    within STOP_BOUND of it, so a wait on the authority before stopping fails
    the run. The injected failure replaces the stop with a selective child stop.
    """
    alive_at_fault(namespace)
    if inject:
        selective_child_stop(namespace)
    else:
        stop_namespace(namespace)
    killed = time.monotonic()
    assert killed - fault_at <= KILL_BOUND, "stop was delayed after the fault"
    prove_stopped(namespace, fault_at + STOP_BOUND)
    return ms(killed - fault_at), ms(time.monotonic() - fault_at), time.monotonic_ns()


def scenario_authority_stall(run, inject):
    namespace = start_namespace(run, "stall-agent")
    authority = start_authority(run, "stall-authority")
    # The fault: the outstanding request passes its deadline unanswered.
    fault_at = authority["sentAt"] + DEADLINE
    assert not select.select([authority["sock"]], [], [], max(0, fault_at - time.monotonic()))[0]
    kill_ms, stop_ms, stopped_ns = fault_stop(namespace, inject, fault_at)
    assert still_held(authority), "authority replied or exited during the stop"
    release_and_reply(authority, stopped_ns)
    return {"fault": "authority-deadline", "killMs": kill_ms, "stopMs": stop_ms,
            "authorityHeldThroughStop": True, "authorityBytesBeforeRelease": 0}


def scenario_authority_exit(run, inject):
    namespace = start_namespace(run, "exit-agent")
    authority = start_authority(run, "exit-authority")
    fault_at = time.monotonic()  # the fault: the authority is killed
    signal.pidfd_send_signal(authority["fd"], signal.SIGKILL)
    # Detected when the authority link reaches end of file.
    assert select.select([authority["sock"]], [], [], 5)[0] and os.read(authority["sock"], 64) == b""
    kill_ms, stop_ms, _ = fault_stop(namespace, inject, fault_at)
    authority["process"].wait(timeout=5)
    return {"fault": "authority-exited", "killMs": kill_ms, "stopMs": stop_ms, "authorityReplied": False}


def scenario_control_loss(run, inject):
    namespace = start_namespace(run, "control-agent")
    authority = start_authority(run, "control-authority")
    host, stub = socket.socketpair()
    control_fd = run.fd(host.detach())
    try:
        control = run.launch(["/usr/bin/python3", "-I", str(HELPER), "control", str(stub.fileno())],
                             "control", pass_fds=(stub.fileno(),))
    finally:
        stub.close()
    fault_at = time.monotonic()  # the fault: the control stand-in is told to hang up
    os.write(control_fd, b"hangup\n")
    # Detected when the control link reaches end of file.
    assert select.select([control_fd], [], [], 5)[0] and os.read(control_fd, 64) == b""
    kill_ms, stop_ms, stopped_ns = fault_stop(namespace, inject, fault_at)
    control.wait(timeout=5)
    assert still_held(authority), "authority replied or exited during the stop"
    release_and_reply(authority, stopped_ns)
    return {"fault": "control-link-closed", "killMs": kill_ms, "stopMs": stop_ms,
            "authorityHeldThroughStop": True, "authorityBytesBeforeRelease": 0}


def negative_selective_stop(run):
    """A selective stop of the agent-group child is not a namespace stop."""
    namespace = start_namespace(run, "negative-agent")
    selective_child_stop(namespace)
    try:
        prove_stopped(namespace, time.monotonic() + NEGATIVE_BOUND)
    except Unproven as detail:
        survivors = detail.args[0]
    else:
        raise RuntimeError("negative control: a selective child stop was accepted as a stop")
    assert survivors["alive"] == ["escapee", "init", "worker"], "negative control: unexpected survivors"
    # Positive control for the /proc scan: it must see the three survivors too.
    assert survivors["remaining"] == 3, "negative control: the namespace scan missed survivors"
    stop_namespace(namespace)
    prove_stopped(namespace, time.monotonic() + STOP_BOUND)
    return {"selectiveChildStopSurvivors": survivors["alive"], "detectedUnproven": True}


def no_fault_control(run):
    """Without a fault nothing stops: the namespace stays intact and the authority stays held."""
    namespace = start_namespace(run, "nofault-agent")
    authority = start_authority(run, "nofault-authority")
    held_until = time.monotonic() + 2 * DEADLINE
    while time.monotonic() < held_until:
        alive_at_fault(namespace)
        assert still_held(authority), "authority replied or exited with no fault"
        time.sleep(0.05)
    stop_namespace(namespace)
    prove_stopped(namespace, time.monotonic() + STOP_BOUND)
    release_and_reply(authority, time.monotonic_ns())
    return {"heldMs": ms(2 * DEADLINE), "namespaceIntact": True, "authorityHeld": True}


def scenario_launcher_crash(run):
    namespace = start_namespace(run, "launcher-crash", launcher=True)
    launcher = namespace["process"]
    outer_fd = namespace["outerFd"]
    launcher_fd = run.fd(os.pidfd_open(launcher.pid))
    started = time.monotonic()
    signal.pidfd_send_signal(launcher_fd, signal.SIGKILL)
    # Nothing else is done: the namespace must die through parent-death alone.
    prove_stopped(namespace, started + STOP_BOUND, extra=[("launcher", launcher_fd), ("bwrap", outer_fd)])
    return {"fault": "launcher-killed", "stopMs": ms(time.monotonic() - started), "hostActions": "none"}


def cleanup_run(run):
    """Stop and reap owned processes, then confirm the namespace census is empty."""
    cleanup = True
    cleanup_deadline = time.monotonic() + CLEANUP_BOUND
    left = lambda: max(0.0, cleanup_deadline - time.monotonic())
    for fd in run.inits + run.launcher_children:
        try:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError:
            cleanup = False
    for process in run.processes:
        if process.returncode is not None:
            continue  # already reaped: its numeric PID/PGID may be reused, never signal it
        try:
            # Unreaped, so the PID and its group stay reserved until wait().
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait(timeout=left())
        except (OSError, subprocess.SubprocessError):
            cleanup = False
    for fd in run.members + run.extras:
        try:
            if not exited(fd, left()):
                cleanup = False
        except OSError:
            cleanup = False
    for namespace in run.namespaces:
        if not left():
            cleanup = False
            break
        try:
            if scan(namespace["pidNs"], namespace["since"]):
                cleanup = False
        except (OSError, Unproven, ValueError, IndexError):
            cleanup = False
    for fd in set(run.fds + run.members):
        try:
            os.close(fd)
        except OSError:
            pass  # already closed by its owner
    if not left():
        cleanup = False
    return cleanup


def main():
    result = {"ok": False, "strictState": "unverified", "code": "unsupported"}
    exit_code = 2
    root = None
    run = None
    retain = False

    def wall(signum, frame):
        raise RuntimeError("wall bound")

    try:
        if sys.flags.optimize:
            raise RuntimeError("optimized interpreter unsupported")
        args = sys.argv[1:]
        assert args in ([], ["--inject-unproven"]) and sys.platform.startswith("linux")
        inject = args == ["--inject-unproven"]
        assert pathlib.Path(sys.executable).resolve() == pathlib.Path("/usr/bin/python3").resolve()
        assert pathlib.Path("/usr/bin/bwrap").is_file() and HELPER.is_file()
        assert all(hasattr(os, n) for n in ("pidfd_open", "killpg")) and hasattr(signal, "pidfd_send_signal")
        observations = {"kernelRelease": platform.release(), "machine": platform.machine(),
                        "pythonVersion": platform.python_version()}
        assert all(len(v) <= 256 for v in observations.values())
        root = pathlib.Path(tempfile.mkdtemp(prefix="strict-lifecycle-fault-")).resolve()
        os.chmod(root, 0o700)
        run = Run(root)
        signal.signal(signal.SIGALRM, wall)
        signal.alarm(WALL_SECONDS)
        # Prerequisite: the namespace starts and its members can be observed.
        probe = start_namespace(run, "prerequisite")
        exit_code = 1
        result["code"] = "fixture-failed"
        stop_namespace(probe)
        prove_stopped(probe, time.monotonic() + STOP_BOUND)
        scenarios = {}
        try:
            scenarios["authorityStall"] = scenario_authority_stall(run, inject)
            scenarios["authorityExit"] = scenario_authority_exit(run, inject)
            scenarios["controlLoss"] = scenario_control_loss(run, inject)
        except Unproven as detail:
            retain = True
            result.update(code="stop-unproven", stopUnproven=detail.args[0], injected=inject)
            raise
        scenarios["launcherCrash"] = scenario_launcher_crash(run)
        negative = negative_selective_stop(run)
        no_fault = no_fault_control(run)
        result.update(ok=True, code="lifecycle-fault-fixture-passed", scenarios=scenarios,
                      negativeControl=negative, noFaultControl=no_fault, platform=observations,
                      boundary="bubblewrap PID namespace init; pidfds on init, worker, child and a "
                               "session-escaping descendant; /proc pid-ns inode scan",
                      limitations=["synthetic fixture only", "no real authority, console, listener or launcher",
                                   "stand-in faults, not every bootstrap step",
                                   "no hostile ptrace, cgroup escape or user-namespace nesting coverage",
                                   "the inode scan skips zombies; their pidfds report exit"])
        exit_code = 0
    except (AssertionError, OSError, ValueError, TypeError, RuntimeError, KeyError, Unproven,
            subprocess.SubprocessError):
        if exit_code == 2 and run is not None and run.recorded:
            exit_code = 1  # the namespace started: a layout or discovery failure is not "unsupported"
            result["code"] = "fixture-failed"
    finally:
        signal.alarm(0)
        if run is not None and not cleanup_run(run):
            retain = True
            result.update(ok=False, code="cleanup-failed", cleanupFailed=True)
            exit_code = 1
        if root is not None and not retain and exit_code != 1:
            try:
                assert root.parent == pathlib.Path(tempfile.gettempdir()).resolve()
                assert root.name.startswith("strict-lifecycle-fault-") and not root.is_symlink()
                shutil.rmtree(root)
            except (OSError, AssertionError):
                retain = True
                result.update(ok=False, code="cleanup-failed", cleanupFailed=True)
                exit_code = 1
        if exit_code == 1:
            result["ok"] = False
            if root is not None and root.exists():
                result["retainedScratch"] = str(root)
        print(json.dumps(result, sort_keys=True))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
