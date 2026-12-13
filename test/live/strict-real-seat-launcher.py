#!/usr/bin/python3
"""Operator entry for the synthetic WSLg window and retained checkpoint."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import termios
import time


SUCCESS = "real-seat-window-checkpoint-passed"
CONTAINED_SUCCESS = "real-seat-contained-restart-passed"
INTERACTIVE_SUCCESS = "real-seat-interactive-restart-passed"
REFUSED = "real-desktop-invocation-invalid"
UNPROVEN = "real-seat-cleanup-unproven"


def operation(argv):
    if argv == ["--real-seat-launcher"]:
        return "--supervised-wslg-window", SUCCESS, [], None
    state_root = "/tmp"
    if len(argv) >= 2 and argv[-2] == "--state-root":
        state_root = argv[-1]
        if state_root not in ("/tmp", "/var/tmp"):
            return None
        argv = argv[:-2]
    if (len(argv) == 3 and argv[0] == "--real-seat-contained"
            and Path(argv[1]).is_absolute() and re.fullmatch(r"[0-9a-f]{64}", argv[2])):
        return "--supervised-wslg-contained", CONTAINED_SUCCESS, argv[1:], state_root
    if (len(argv) == 5 and argv[0] == "--real-seat-interactive"
            and all(Path(value).is_absolute() for value in (argv[1], argv[3]))
            and all(re.fullmatch(r"[0-9a-f]{64}", value) for value in (argv[2], argv[4]))):
        return "--supervised-wslg-interactive", INTERACTIVE_SUCCESS, argv[1:], state_root
    return None


def check_state_root(root):
    if root not in ("/tmp", "/var/tmp") or os.path.realpath(root, strict=True) != root:
        raise OSError("invalid state root")


def create_workspace(root):
    check_state_root(root)
    return tempfile.mkdtemp(prefix="skel-wslg-state-", dir=root)


def foreground_terminal():
    left, right = (os.fstat(fd) for fd in (0, 1))
    if (not stat.S_ISCHR(left.st_mode) or not stat.S_ISCHR(right.st_mode)
            or (left.st_dev, left.st_ino, left.st_rdev) != (right.st_dev, right.st_ino, right.st_rdev)
            or os.tcgetpgrp(0) != os.getpgrp()):
        return None
    return left.st_dev, left.st_ino, left.st_rdev


def run(argv):
    selected = operation(argv)
    if selected is None or not (sys.stdin.isatty() and sys.stdout.isatty()):
        return REFUSED
    flag, success, args, state_root = selected
    # Refuse before allocating scratch. Check again at workspace creation,
    # where an OSError follows the normal supervised cleanup path.
    if state_root is not None:
        check_state_root(state_root)
    terminal = None
    terminal_settings = None
    if flag != "--supervised-wslg-window":
        try:
            terminal = foreground_terminal()
            if terminal is not None:
                terminal_settings = termios.tcgetattr(0)
        except OSError:
            return REFUSED
        if terminal is None:
            return REFUSED
    node = shutil.which("node")
    if not node or not os.path.isabs(node):
        return "real-seat-node-unavailable"
    directory = Path(__file__).resolve().parent
    helpers = runpy.run_path(str(directory / "strict-browser-endpoint-probe.py"))
    helpers["enable_child_supervision"]()

    interrupted_at = None

    def mark_interrupted(_sig, _frame):
        nonlocal interrupted_at
        if interrupted_at is None:
            interrupted_at = time.monotonic()

    for name in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(name, mark_interrupted)
    scratch = tempfile.mkdtemp(prefix="skel-wslg-", dir="/dev/shm")
    LEFT.append(scratch)
    workspace = None
    child = None
    timed_out = False
    terminal_lost = False
    terminal_restore_unproven = False
    try:
        try:
            if flag != "--supervised-wslg-window":
                workspace = create_workspace(state_root)
                LEFT.append(workspace)
                args = [workspace, *args]
            environment = {"DISPLAY": os.environ.get("DISPLAY", ""), "PATH": "/usr/bin:/bin"}
            if PHASE_LOG["path"] is not None:
                # Opt-in X8 markers (sts-56mm): the host launcher appends to the same file.
                environment[PHASE_LOG_ENV] = PHASE_LOG["path"]
            child = subprocess.Popen(
                [node, str(directory / "strict-real-seat-launcher.mjs"), flag, scratch, *args],
                env=environment,
                # This single-threaded wrapper keeps supervision as a fallback
                # while the Node child samples its own adopted Chrome helpers.
                preexec_fn=helpers["enable_child_supervision"],
                # Chrome and the X tools each replace stderr. Hand off no
                # additional descriptor for them to inherit.
                stderr=subprocess.PIPE,
            )
        except (OSError, subprocess.SubprocessError):
            pass

        minutes = {"--supervised-wslg-window": 19, "--supervised-wslg-contained": 24,
                   "--supervised-wslg-interactive": 29}[flag]
        watchdog = time.monotonic() + minutes * 60
        forwarded = False
        while child is not None and child.poll() is None:
            now = time.monotonic()
            if terminal is not None and interrupted_at is None:
                try:
                    terminal_lost = foreground_terminal() != terminal
                except OSError:
                    terminal_lost = True
                if terminal_lost:
                    mark_interrupted(None, None)
            if now >= watchdog and interrupted_at is None:
                timed_out = True
                mark_interrupted(None, None)
            if interrupted_at is not None:
                if now >= interrupted_at + 8:
                    break
                if not forwarded:
                    child.terminate()
                    forwarded = True
            time.sleep(0.05)
    finally:
        cleanup = helpers["stop_owned_children"](child)
        if terminal_settings is not None:
            try:
                if termios.tcgetattr(0) != terminal_settings:
                    if foreground_terminal() != terminal:
                        terminal_restore_unproven = True
                    else:
                        termios.tcsetattr(0, termios.TCSANOW, terminal_settings)
                        os.write(1, b"\x1b[?2004l")
            except (OSError, termios.error):
                terminal_restore_unproven = True
    packet = b""
    if child is not None:
        with child.stderr as report:
            if cleanup:
                os.set_blocking(report.fileno(), False)
                try:
                    packet = os.read(report.fileno(), 192)
                except BlockingIOError:
                    pass
    removed = remove_run_dirs(cleanup, packet, workspace, scratch)
    if removed is not None:
        return removed
    if terminal_restore_unproven:
        return UNPROVEN
    if timed_out:
        return "real-seat-timeout"
    if terminal_lost:
        return "protected-control-terminal-lost"
    if interrupted_at is not None:
        return "real-seat-interrupted"
    parsed = parse_packet(packet, success)
    if parsed is None:
        return "real-seat-evidence-unavailable"
    result, recorded = parsed
    if (result == success) != (child.returncode == 0):
        return "real-seat-evidence-unavailable"
    if recorded is not None:
        RECORDED.update(recorded)
    return result


def remove_run_dirs(cleanup, packet, workspace, scratch):
    """Remove the run directories only after proven cleanup. Returns None when
    removed, or UNPROVEN, keeping them, when cleanup is unproven, the child
    reported UNPROVEN, or removal fails. The state directory goes with its
    authority store, including any lock or staged record (#78, sts-h8ot)."""
    if not cleanup or packet == (UNPROVEN + "\n").encode("ascii"):
        return UNPROVEN
    try:
        if workspace is not None:
            shutil.rmtree(workspace)
        shutil.rmtree(scratch)
    except OSError:
        return UNPROVEN
    return None


# The Node child's result: one code line, and on success the approval's
# Recorded fields from the control console (#78, sts-1j7b).
PACKET = re.compile(
    rb"([a-z][a-z0-9-]{0,95})\n"
    rb"(?:recorded (approve) ([0-9a-f]{12}) ([0-9a-f]{12}) ([1-9][0-9]{0,8}) "
    rb"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z)\n)?")


def parse_packet(packet, success):
    """Return (code, recorded or None), or None for a malformed packet."""
    match = PACKET.fullmatch(packet)
    if match is None:
        return None
    code = match.group(1).decode("ascii")
    if match.group(2) is None:
        return code, None
    if code != success:
        return None
    action, shape, capture, revision, at = (value.decode("ascii") for value in match.group(2, 3, 4, 5, 6))
    return code, {"action": action, "shapePrefix": shape, "capturePrefix": capture,
                  "revision": int(revision), "at": at}


# Run directories, so the result can name any left behind. Unproven cleanup
# deliberately keeps them: a surviving process may still use them, and the
# state directory holds the key snapshot and client transcripts (#270).
LEFT = []
# The approval's Recorded fields, reported only with the success code.
RECORDED = {}

# Opt-in, host-only X8 phase markers (#79, sts-56mm). Off unless the variable
# names an absolute file; see test/live/strict-phase-log.mjs for the format.
PHASE_LOG_ENV = "SKEL_STRICT_PHASE_LOG"
PHASE_LOG = {"path": None, "fd": None}
_RUN_DIRECTORIES = (re.compile(r"^/dev/shm/skel-wslg-"), re.compile(r"^/(?:var/)?tmp/skel-wslg-state-"))
# Pseudo and device filesystems: never a phase log (sts-66pc).
_SYSTEM_TREES = re.compile(r"^/(?:proc|sys|dev)(?:/|$)")
_EXT4_MAGIC = 0xEF53
_MOUNT_TYPE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def _refused_path(candidate):
    return bool(_SYSTEM_TREES.match(candidate)) or any(r.match(candidate) for r in _RUN_DIRECTORIES)


def _resolve_phase_log_path(value):
    """(value, parent-resolved path), or None."""
    if (not isinstance(value, str) or not os.path.isabs(value) or "\0" in value or len(value) > 4096
            or os.path.normpath(value) != value or _refused_path(value)):
        return None
    try:
        parent = os.path.realpath(os.path.dirname(value), strict=True)
    except (OSError, ValueError):
        return None
    resolved = os.path.join(parent, os.path.basename(value))
    if _refused_path(resolved):
        return None
    return value, resolved


def phase_log_path(value):
    """The validated absolute path, or None. Run directories, /proc, /sys and
    /dev are refused on the path as given and on its parent after realpath."""
    checked = _resolve_phase_log_path(value)
    return checked[0] if checked else None


def parse_mount_type(fd_info, mount_info):
    """The same rule as parseMountType in lib/strict-storage-filesystem.mjs:
    exactly one mnt_id line, exactly one mountinfo row with that id, and a
    plain type name after the " - " separator. Anything else is None."""
    ids = re.findall(r"^mnt_id:[ \t]*([0-9]+)$", fd_info, re.M)
    if len(ids) != 1:
        return None
    rows = [row for row in mount_info.split("\n") if row.startswith(ids[0] + " ")]
    if len(rows) != 1:
        return None
    fields = rows[0].split(" ")
    try:
        separator = fields.index("-", 6)
    except ValueError:
        return None
    if len(fields) < separator + 4:
        return None
    name = fields[separator + 1]
    return name if _MOUNT_TYPE.match(name) else None


def descriptor_filesystem(fd):
    """(statfs f_type, mountinfo type) for an open descriptor; either is None
    when it can't be observed. f_type comes from libc fstatfs: f_type is the
    first, word-sized field of struct statfs on Linux. Mountinfo is decoded
    with surrogateescape, so a non-UTF-8 mount path elsewhere in the table
    can't hide this descriptor's row (Node decodes it with replacement)."""
    magic = None
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        buffer = ctypes.create_string_buffer(512)
        if libc.fstatfs(ctypes.c_int(fd), buffer) == 0:
            magic = ctypes.c_long.from_buffer(buffer).value & 0xFFFFFFFF
    except (OSError, AttributeError, ImportError, ValueError):
        magic = None
    try:
        with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info, open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as mounts:
            mount_type = parse_mount_type(info.read(), mounts.read())
    except (OSError, ValueError):
        mount_type = None
    return magic, mount_type


def phase_log_host():
    """The host gate: Linux, getuid, positive no-follow, non-blocking, no-ctty
    and exclusive-create flags, and a usable uid. Returns the uid or None."""
    flags = [getattr(os, name, None) for name in ("O_NOFOLLOW", "O_NONBLOCK", "O_NOCTTY", "O_EXCL")]
    if not sys.platform.startswith("linux") or not callable(getattr(os, "getuid", None)) \
            or not all(isinstance(flag, int) and flag > 0 for flag in flags):
        return None
    uid = os.getuid()
    return uid if isinstance(uid, int) and 0 <= uid < 2 ** 53 else None


def open_phase_log(environment):
    """Return True when off or opened; False when set but unusable.

    The same rules as openPhaseLogFromEnvironment (sts-66pc): an ext4 regular
    file only. An existing entry is lstat-ed first and must already be an
    owner-only regular file, so a device or FIFO is never opened; a new file
    is created with O_EXCL; O_NOCTTY always. After the open: same dev/ino,
    /proc/self/fd/<fd> names the checked path outside the run directories,
    and statfs magic plus mountinfo name say ext4."""
    value = environment.pop(PHASE_LOG_ENV, None)
    if value is None:
        return True
    uid = phase_log_host()
    if uid is None:
        return False
    checked = _resolve_phase_log_path(value)
    if checked is None:
        return False
    path, resolved = checked

    def trusted(entry):
        return stat.S_ISREG(entry.st_mode) and entry.st_uid == uid and not entry.st_mode & 0o077

    try:
        before = os.lstat(path)
    except FileNotFoundError:
        before = None
    except OSError:
        return False
    if before is not None and not trusted(before):
        return False
    # O_NONBLOCK and O_NOCTTY stay as defence in depth for an entry swapped
    # after the lstat; the checks below then refuse it.
    flags = os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK | os.O_NOCTTY
    try:
        fd = os.open(path, flags | (0 if before is not None else os.O_CREAT | os.O_EXCL), 0o600)
    except OSError:
        return False
    try:
        entry = os.fstat(fd)
        same = before is None or (entry.st_dev == before.st_dev and entry.st_ino == before.st_ino)
        opened = os.readlink(f"/proc/self/fd/{fd}")
        magic, mount_type = descriptor_filesystem(fd)
        if (not trusted(entry) or not same or opened != resolved or _refused_path(opened)
                or magic != _EXT4_MAGIC or mount_type != "ext4"):
            os.close(fd)
            return False
    except OSError:
        os.close(fd)
        return False
    PHASE_LOG.update(path=path, fd=fd)
    return True


def phase_mark(phase, mark, clock=time.monotonic_ns, wall=None):
    """Append one marker line when the sink is on. Never affects the run."""
    if PHASE_LOG["fd"] is None or phase not in ("launch", "ack", "restart", "cleanup", "prompt") \
            or mark not in ("start", "end"):
        return
    when = wall() if wall else datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    line = '{"phase":"%s","mark":"%s","t":%d,"wall":%s}\n' % (phase, mark, clock(), json.dumps(when))
    try:
        os.write(PHASE_LOG["fd"], line.encode("ascii"))
    except OSError:
        pass


if __name__ == "__main__":
    scope, success = {
        "--real-seat-contained": ("synthetic-contained-restart", CONTAINED_SUCCESS),
        "--real-seat-interactive": ("interactive-cli-local-fixture", INTERACTIVE_SUCCESS),
    }.get(next(iter(sys.argv[1:2]), ""), ("synthetic-window-checkpoint", SUCCESS))
    try:
        code = run(sys.argv[1:]) if open_phase_log(os.environ) else "real-seat-phase-log-invalid"
    except KeyboardInterrupt:
        code = "real-seat-interrupted"
    except (OSError, RuntimeError, ValueError):
        code = "real-seat-evidence-unavailable"
    leftover = [path for path in LEFT if os.path.lexists(path)]
    phase_mark("cleanup", "end")
    print(json.dumps({
        "ok": code == success, "strictState": "unverified", "code": code,
        "scope": scope,
        "windowAttribution": "attribution-unavailable",
        **({"recorded": RECORDED} if RECORDED and code == success else {}),
        **({"leftover": leftover} if leftover else {}),
    }), flush=True)
    sys.exit(0 if code == success else 2 if code == REFUSED else 1)
