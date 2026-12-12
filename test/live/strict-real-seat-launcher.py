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


def phase_log_path(value):
    """The validated absolute path, or None. Run directories are refused on the
    path as given and on its parent after realpath."""
    if (not isinstance(value, str) or not os.path.isabs(value) or "\0" in value or len(value) > 4096
            or os.path.normpath(value) != value or any(r.match(value) for r in _RUN_DIRECTORIES)):
        return None
    try:
        parent = os.path.realpath(os.path.dirname(value), strict=True)
    except (OSError, ValueError):
        return None
    if any(r.match(os.path.join(parent, os.path.basename(value))) for r in _RUN_DIRECTORIES):
        return None
    return value


def open_phase_log(environment):
    """Return True when off or opened; False when set but unusable."""
    value = environment.pop(PHASE_LOG_ENV, None)
    if value is None:
        return True
    path = phase_log_path(value)
    if path is None:
        return False
    try:
        # O_NONBLOCK: a FIFO with no reader fails with ENXIO instead of blocking
        # before the watchdog exists. It has no effect on regular-file writes.
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC
                     | os.O_NONBLOCK, 0o600)
    except OSError:
        return False
    entry = os.fstat(fd)
    if not stat.S_ISREG(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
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
