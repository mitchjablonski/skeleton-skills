"""Borrowed control terminal helper for Candidate A (#231 slice 3).

Stdlib-only module designed to run under ``/usr/bin/python3 -I -S``.

Provides:
- ``generate_discriminating_phrase()``: CSPRNG per-run phrase for visual comparison.
- ``check_clean_terminal_session()``: read-only ``/proc`` check that no other live
  process shares the terminal's session or controlling TTY.
- ``run_preconsole_prompts()``: cooked-mode operator attestations (exact ``yes``
  only) and comparison block (window title, capture prefix, phrase) printed
  before entering raw mode or spawning the console worker.
- ``BorrowedTerminal``: opens a dedicated ``/dev/pts/<N>`` descriptor, saves and
  verifies raw-mode transition, keeps a private ``O_CLOEXEC`` duplicate FD solely
  for restoring original ``termios`` attributes on every exit path (even after
  ``closeAfterSpawn`` closes the child-facing stream), and exposes the exact
  descriptor contract expected by the console phase adapter.

Strict status remains ``unverified``: operator attestations are the operator's
word and do not rule out Windows-side capture, UI Automation, clipboard sync,
or other unsandboxed clients.
"""

import errno
import io
import os
import re
import secrets
import select
import stat
import termios
import time
import tty

_PTS_RE = re.compile(r"^/dev/pts/[0-9]+$")
_RAW_FORBIDDEN_LFLAG = termios.ECHO | termios.ICANON | termios.ISIG
_MAX_YES_BYTES = len(b"yes\r\n") + 1

ATTESTATIONS = (
    ("Did you personally start this command in a fresh dedicated terminal tab with no other jobs?",
     "operator-initiation-not-attested"),
    ("Are all other unsandboxed agents and automation for your user stopped on Windows and WSL?",
     "unsandboxed-agent-not-excluded"),
    ("Are terminal broadcast input and pane synchronization off?",
     "terminal-broadcast-unconfirmed"),
    ("Are screen capture, recording, sharing and remote viewing off?",
     "windows-capture-not-excluded"),
    ("Are other tools that read the desktop through Windows UI Automation stopped?",
     "windows-ui-automation-not-excluded"),
    ("Are clipboard managers, history and cloud clipboard off?",
     "windows-clipboard-observer-not-excluded"),
    ("Are third-party input methods that record or predict input off?",
     "ime-not-excluded"),
)

_PHRASE_WORDS = (
    "amber", "aspen", "birch", "brisk", "cedar", "chalk", "cider", "cobalt",
    "coral", "crisp", "delta", "ember", "fern", "flint", "frost", "harbor",
    "hazel", "indigo", "ivory", "jasper", "larch", "linen", "maple", "moss",
    "oak", "ochre", "olive", "opal", "quartz", "ridge", "slate", "spruce",
)


class BorrowedTerminalError(OSError):
    """Refusal raised while acquiring or preparing a borrowed terminal.

    Inherits from ``OSError`` so ``make_console()`` treats it as a failed
    terminal acquisition and releases any partially opened state.
    """

    def __init__(self, code, reason=None):
        super().__init__(reason or code)
        self.code = code
        self.reason = reason


def generate_discriminating_phrase(words=4):
    """Return a hyphen-joined CSPRNG phrase of distinct lowercase ASCII words."""
    if type(words) is not int or words < 2 or words > len(_PHRASE_WORDS):
        raise ValueError("words must be an int between 2 and 32")
    pool = list(_PHRASE_WORDS)
    chosen = []
    for _ in range(words):
        word = secrets.choice(pool)
        pool.remove(word)
        chosen.append(word)
    return "-".join(chosen)


def _is_safe_single_line(value):
    return (
        type(value) is str
        and 0 < len(value) <= 256
        and all(32 <= ord(ch) <= 126 for ch in value)
    )


def _validate_pts_fd(tty_fd, *, expected_path=None):
    if type(tty_fd) is not int or tty_fd <= 2:
        raise BorrowedTerminalError("real-desktop-invocation-invalid", "invalid-tty-fd")
    try:
        if not os.isatty(tty_fd):
            raise BorrowedTerminalError("real-desktop-invocation-invalid", "not-a-tty")
        st = os.fstat(tty_fd)
        if not stat.S_ISCHR(st.st_mode):
            raise BorrowedTerminalError("real-desktop-invocation-invalid", "not-char-device")
        if st.st_uid != os.geteuid():
            raise BorrowedTerminalError("real-desktop-invocation-invalid", "wrong-tty-owner")
        if (st.st_mode & 0o007) != 0:
            raise BorrowedTerminalError("real-desktop-invocation-invalid", "world-accessible-tty")
        pts_path = os.readlink(f"/proc/self/fd/{tty_fd}")
    except BorrowedTerminalError:
        raise
    except OSError as exc:
        raise BorrowedTerminalError("evidence-unreadable", f"tty-stat-failed: {exc}") from exc
    if not _PTS_RE.fullmatch(pts_path):
        raise BorrowedTerminalError("real-desktop-invocation-invalid", "not-a-pts")
    if expected_path is not None and pts_path != expected_path:
        raise BorrowedTerminalError("real-desktop-invocation-invalid", "tty-path-mismatch")
    return pts_path, st.st_rdev


def check_clean_terminal_session(tty_fd, *, allowed_pids=None, proc_root="/proc", require_foreground=False):
    """Verify no other live process shares this terminal's session or controlling TTY."""
    try:
        pts_path, tty_rdev = _validate_pts_fd(tty_fd)
    except BorrowedTerminalError as exc:
        return {"ok": False, "code": exc.code, "reason": exc.reason}

    if allowed_pids is None:
        allowed = {os.getpid()}
    elif type(allowed_pids) in (list, tuple, set, frozenset) and all(type(p) is int and p > 0 for p in allowed_pids):
        allowed = set(allowed_pids) | {os.getpid()}
    else:
        return {"ok": False, "code": "evidence-invalid", "reason": "invalid-allowed-pids"}

    try:
        target_sid = os.tcgetsid(tty_fd)
    except (AttributeError, OSError) as exc:
        if isinstance(exc, OSError) and exc.errno not in (errno.ENOTTY, errno.EINVAL):
            return {"ok": False, "code": "evidence-unreadable", "reason": "tcgetsid-failed"}
        target_sid = os.getsid(os.getpid())

    if require_foreground:
        try:
            fg_pgrp = os.tcgetpgrp(tty_fd)
        except OSError:
            return {"ok": False, "code": "terminal-session-not-clean", "reason": "foreground-check-failed"}
        if fg_pgrp != os.getpgrp():
            return {"ok": False, "code": "terminal-session-not-clean", "reason": "not-foreground"}

    my_uid = os.geteuid()
    try:
        names = os.listdir(proc_root)
    except OSError:
        return {"ok": False, "code": "evidence-unreadable", "reason": "proc-unreadable"}

    for name in names:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid in allowed:
            continue
        stat_path = f"{proc_root}/{name}/stat"
        try:
            with open(stat_path, encoding="utf-8", errors="replace") as source:
                raw = source.read(4096)
        except (FileNotFoundError, ProcessLookupError):
            continue
        except OSError:
            try:
                owner = os.stat(f"{proc_root}/{name}").st_uid
            except (FileNotFoundError, ProcessLookupError):
                continue
            except OSError:
                return {"ok": False, "code": "evidence-unreadable", "reason": "proc-unreadable"}
            if owner == my_uid:
                return {"ok": False, "code": "evidence-unreadable", "reason": "proc-unreadable"}
            continue
        try:
            fields = raw[raw.rindex(")") + 2:].split()
            state = fields[0]
            proc_sid = int(fields[3])
            tty_nr = int(fields[4])
        except (ValueError, IndexError):
            return {"ok": False, "code": "evidence-unreadable", "reason": "stat-malformed"}
        if state in ("Z", "X"):
            continue
        if proc_sid == target_sid or (tty_nr != 0 and tty_nr == tty_rdev):
            return {"ok": False, "code": "terminal-session-not-clean", "reason": "other-session-process"}

    return {"ok": True, "sessionId": target_sid, "pts": pts_path}


def _write_all(fd, payload):
    view = memoryview(payload)
    sent = 0
    while sent < len(view):
        written = os.write(fd, view[sent:])
        if written <= 0:
            raise OSError(errno.EIO, "short write")
        sent += written


def _read_exact_yes(fd, timeout_s):
    deadline = time.monotonic() + timeout_s
    buf = bytearray()
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            return False
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            return False
        chunk = os.read(fd, _MAX_YES_BYTES - len(buf))
        if not chunk:
            return False
        buf.extend(chunk)
        if len(buf) > _MAX_YES_BYTES:
            return False
        nl = buf.find(b"\n")
        if nl != -1:
            if nl != len(buf) - 1:
                return False
            line = bytes(buf[:nl])
            return line in (b"yes", b"yes\r")
        if len(buf) == _MAX_YES_BYTES:
            return False


def run_preconsole_prompts(
    tty_fd,
    *,
    phrase,
    capture_prefix,
    window_title,
    timeout_s=120.0,
    attestations=ATTESTATIONS,
):
    """Run cooked-mode operator attestations and print the comparison block."""
    if not (_is_safe_single_line(phrase) and _is_safe_single_line(capture_prefix) and _is_safe_single_line(window_title)):
        return {"ok": False, "code": "evidence-invalid"}
    if type(timeout_s) not in (int, float) or timeout_s <= 0:
        return {"ok": False, "code": "evidence-invalid"}

    for prompt_text, refusal_code in attestations:
        try:
            _validate_pts_fd(tty_fd)
            _write_all(tty_fd, f"{prompt_text} Type yes to continue.\n".encode("ascii"))
            accepted = _read_exact_yes(tty_fd, timeout_s)
        except BorrowedTerminalError as exc:
            return {"ok": False, "code": exc.code}
        except OSError:
            return {"ok": False, "code": refusal_code}
        if not accepted:
            return {"ok": False, "code": refusal_code}

    banner = (
        f"Window title: {window_title}\n"
        f"Capture prefix: {capture_prefix}\n"
        f"Discriminating phrase: {phrase}\n"
        "Verify the review window matches all three values, then type the decision code at the prompt.\n"
    ).encode("ascii")
    try:
        _validate_pts_fd(tty_fd)
        _write_all(tty_fd, banner)
        try:
            termios.tcdrain(tty_fd)
        except termios.error as exc:
            if exc.args and exc.args[0] not in (errno.ENOTTY, errno.EINVAL):
                return {"ok": False, "code": "evidence-unreadable"}
    except BorrowedTerminalError as exc:
        return {"ok": False, "code": exc.code}
    except OSError:
        return {"ok": False, "code": "evidence-unreadable"}

    return {"ok": True, "phrase": phrase}


def _close_quiet(fd):
    if fd is None:
        return
    try:
        os.close(fd)
    except OSError:
        pass


class BorrowedTerminal:
    """Borrowed control terminal wrapper with guaranteed termios restoration."""

    def __init__(self, tty_file, restore_fd, original):
        self.tty = tty_file
        self._restore_fd = restore_fd
        self.original = original
        self._released = False
        self._release_ok = None

    @classmethod
    def open(
        cls,
        tty_path,
        *,
        clean_session=True,
        allowed_pids=None,
        proc_root="/proc",
        require_foreground=False,
        preconsole=None,
    ):
        if type(tty_path) is not str or not _PTS_RE.fullmatch(tty_path):
            raise BorrowedTerminalError("real-desktop-invocation-invalid", "invalid-tty-path")

        fd = None
        restore_fd = None
        tty_file = None
        original = None
        entered_raw = False
        try:
            fd = os.open(tty_path, os.O_RDWR | os.O_NOCTTY | os.O_CLOEXEC)
            _validate_pts_fd(fd, expected_path=tty_path)
            original = termios.tcgetattr(fd)

            if clean_session:
                clean = check_clean_terminal_session(
                    fd,
                    allowed_pids=allowed_pids,
                    proc_root=proc_root,
                    require_foreground=require_foreground,
                )
                if clean.get("ok") is not True:
                    raise BorrowedTerminalError(clean.get("code", "terminal-session-not-clean"), clean.get("reason"))

            if preconsole is not None:
                if type(preconsole) is not dict:
                    raise BorrowedTerminalError("evidence-invalid", "invalid-preconsole")
                prompt_res = run_preconsole_prompts(fd, **preconsole)
                if prompt_res.get("ok") is not True:
                    raise BorrowedTerminalError(prompt_res.get("code", "evidence-invalid"))

            restore_fd = os.dup(fd)
            os.set_inheritable(restore_fd, False)
            tty.setraw(fd, termios.TCSAFLUSH)
            entered_raw = True
            current = termios.tcgetattr(fd)
            if current[3] & _RAW_FORBIDDEN_LFLAG:
                raise BorrowedTerminalError("step-failed", "raw-mode-not-entered")

            tty_file = io.FileIO(fd, "r+b", closefd=True)
            fd = None
            return cls(tty_file, restore_fd, original)
        except BaseException:
            target = restore_fd if restore_fd is not None else (fd if fd is not None else None)
            if entered_raw and original is not None and target is not None:
                try:
                    termios.tcsetattr(target, termios.TCSANOW, original)
                except (OSError, termios.error):
                    pass
            if tty_file is not None:
                try:
                    tty_file.close()
                except OSError:
                    pass
            _close_quiet(fd)
            _close_quiet(restore_fd)
            raise

    def descriptor(self):
        return {
            "tty": self.tty,
            "acquireCtty": False,
            "closeAfterSpawn": True,
            "release": self.release,
        }

    def release(self):
        if self._released:
            return self._release_ok is True
        self._released = True
        ok = True
        if self._restore_fd is not None:
            try:
                termios.tcsetattr(self._restore_fd, termios.TCSANOW, self.original)
                restored = termios.tcgetattr(self._restore_fd)
                if (restored[3] & _RAW_FORBIDDEN_LFLAG) != (self.original[3] & _RAW_FORBIDDEN_LFLAG):
                    ok = False
            except (OSError, termios.error):
                ok = False
            try:
                os.close(self._restore_fd)
            except OSError:
                ok = False
            self._restore_fd = None
        else:
            ok = False
        if self.tty is not None and not self.tty.closed:
            try:
                self.tty.close()
            except OSError:
                ok = False
        self._release_ok = ok
        return ok

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc, _tb):
        self.release()
        return False

    @classmethod
    def make_factory(cls, tty_path, **kwargs):
        """Return a zero-argument factory suitable for ``make_console()``."""
        def factory():
            return cls.open(tty_path, **kwargs).descriptor()
        return factory
