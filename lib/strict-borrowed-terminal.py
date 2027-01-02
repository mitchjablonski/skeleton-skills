"""Borrowed control terminal helper for Candidate A (#231 slice 3).

Stdlib-only module designed to run under ``/usr/bin/python3 -I -S``.

Provides:
- ``generate_discriminating_phrase()``: CSPRNG per-run phrase of 3 to 5
  space-separated lowercase ASCII words matching the browser phase's window
  phrase format.
- ``check_clean_terminal_session()``: read-only ``/proc`` check that our own
  controlling TTY matches ``tty_fd`` and no other live process (other than our
  direct parent when it is the session leader) shares the terminal's session or
  controlling TTY.
- ``run_preconsole_prompts()``: cooked-mode operator attestations (exact ``yes``
  only, flushing type-ahead with ``TCIFLUSH`` before each question) and
  comparison block printed before entering raw mode or spawning the console
  worker. Supports non-blocking polling through ``context.wait_for_human(poll)``
  so questions run off the console phase deadline and remain interruptible.
- ``prepare_borrowed_terminal()``: runs the clean-session check and preconsole
  attestations from ``select(context)`` (never inside ``open()``), then returns
  a zero-argument terminal factory for ``make_console()`` that registers
  ``context.restores_terminal`` before entering raw mode.
- ``make_borrowed_terminal()`` / ``terminal(context, phrase, capture)``: builds
  the callable expected by ``make_approval_table(host=..., terminal=...)``
  (returning ``None`` on refusal or invalid inputs, leaving nothing open).
- ``BorrowedTerminal``: opens a dedicated ``/dev/pts/<N>`` descriptor, saves and
  verifies raw-mode transition, keeps a private ``O_CLOEXEC`` duplicate FD solely
  for flushing unread input and restoring/verifying full original ``termios``
  attributes on every exit path (even after ``closeAfterSpawn`` closes the
  child-facing stream), blocks ``SIGTTOU`` when changing mode, treats closed
  tabs (``EIO`` / ``POLLHUP``) as released, and exposes the exact descriptor
  contract expected by the console phase adapter.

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
import signal
import stat
import termios
import time
import tty

_PTS_RE = re.compile(r"^/dev/pts/[0-9]+$")
_PHRASE_RE = re.compile(r"[a-z]{3,12}(?: [a-z]{3,12}){2,4}")
_RAW_FORBIDDEN_LFLAG = termios.ECHO | termios.ICANON | termios.ISIG
_MAX_YES_BYTES = len(b"yes\r\n") + 1
DEFAULT_WINDOW_TITLE = "Skeleton decision (prototype)"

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
    """Return a space-separated CSPRNG phrase of 3 to 5 distinct lowercase ASCII words."""
    if type(words) is not int or words < 3 or words > 5:
        raise ValueError("words must be an int between 3 and 5")
    pool = list(_PHRASE_WORDS)
    chosen = []
    for _ in range(words):
        word = secrets.choice(pool)
        pool.remove(word)
        chosen.append(word)
    return " ".join(chosen)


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


def _parse_proc_stat(raw):
    fields = raw[raw.rindex(")") + 2:].split()
    state = fields[0]
    ppid = int(fields[1])
    proc_sid = int(fields[3])
    tty_nr = int(fields[4])
    return state, ppid, proc_sid, tty_nr


def check_clean_terminal_session(tty_fd, *, proc_root="/proc", require_foreground=True):
    """Verify our controlling TTY is ``tty_fd`` and no other live process shares it.

    Allows only our own process and our direct parent when that parent is the
    session leader (the normal case when started from an interactive shell tab).
    """
    try:
        pts_path, tty_rdev = _validate_pts_fd(tty_fd)
    except BorrowedTerminalError as exc:
        return {"ok": False, "code": exc.code, "reason": exc.reason}

    self_pid = os.getpid()
    try:
        with open(f"{proc_root}/{self_pid}/stat", encoding="utf-8", errors="replace") as source:
            self_raw = source.read(4096)
        _, my_ppid, target_sid, my_tty_nr = _parse_proc_stat(self_raw)
    except (OSError, ValueError, IndexError):
        return {"ok": False, "code": "evidence-unreadable", "reason": "self-stat-unreadable"}

    if my_tty_nr == 0 or my_tty_nr != tty_rdev:
        return {"ok": False, "code": "terminal-session-not-clean", "reason": "not-controlling-tty"}

    allowed = {self_pid}
    if my_ppid > 1 and my_ppid == target_sid:
        allowed.add(my_ppid)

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
            state, _ppid, proc_sid, tty_nr = _parse_proc_stat(raw)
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


def _make_yes_poller(fd):
    """Return a non-blocking poll() returning None (pending), True (exact yes), or False."""
    buf = bytearray()

    def poll():
        while True:
            ready, _, _ = select.select([fd], [], [], 0)
            if not ready:
                return None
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

    return poll


def _read_exact_yes(fd, timeout_s):
    deadline = time.monotonic() + timeout_s
    poll = _make_yes_poller(fd)
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            return False
        ready, _, _ = select.select([fd], [], [], left)
        if not ready:
            return False
        result = poll()
        if result is not None:
            return result


def _flush_and_restore(fd, original):
    """Discard unread input and restore all termios attributes."""
    try:
        termios.tcflush(fd, termios.TCIFLUSH)
    except (OSError, termios.error):
        pass
    termios.tcsetattr(fd, termios.TCSAFLUSH, original)


def _is_pty_gone(fd):
    poller = select.poll()
    poller.register(fd, select.POLLHUP)
    events = poller.poll(0)
    return any((ev & select.POLLHUP) != 0 for _f, ev in events)


def _is_eio(exc):
    if isinstance(exc, OSError):
        return exc.errno == errno.EIO
    if isinstance(exc, termios.error):
        return bool(exc.args) and exc.args[0] == errno.EIO
    return False


def _with_sigttou_blocked(fn, *args):
    before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
    try:
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTTOU})
        return fn(*args)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, before)


def _resolve_stdin_pts():
    try:
        if not os.isatty(0):
            return None
        pts_path = os.readlink("/proc/self/fd/0")
    except OSError:
        return None
    return pts_path if _PTS_RE.fullmatch(pts_path) else None


def run_preconsole_prompts(
    tty_fd,
    *,
    phrase,
    capture_prefix,
    window_title,
    context=None,
    timeout_s=120.0,
    attestations=ATTESTATIONS,
):
    """Run cooked-mode operator attestations and print the comparison block.

    When ``context`` is provided, each answer is polled non-blockingly through
    ``context.wait_for_human(poll, seconds=timeout_s)`` so it runs off the phase
    deadline and remains interruptible. Never catches ``BaseException``.
    """
    if (
        type(phrase) is not str
        or not _PHRASE_RE.fullmatch(phrase)
        or not _is_safe_single_line(capture_prefix)
        or not _is_safe_single_line(window_title)
    ):
        return {"ok": False, "code": "evidence-invalid"}
    if type(timeout_s) not in (int, float) or timeout_s <= 0:
        return {"ok": False, "code": "evidence-invalid"}

    for prompt_text, refusal_code in attestations:
        try:
            _validate_pts_fd(tty_fd)
            termios.tcflush(tty_fd, termios.TCIFLUSH)
            _write_all(tty_fd, f"{prompt_text} Type yes to continue.\n".encode("ascii"))
        except BorrowedTerminalError as exc:
            return {"ok": False, "code": exc.code}
        except (OSError, termios.error):
            return {"ok": False, "code": refusal_code}

        if context is not None:
            poll = _make_yes_poller(tty_fd)
            try:
                accepted = context.wait_for_human(poll, seconds=timeout_s)
            except OSError:
                return {"ok": False, "code": refusal_code}
        else:
            try:
                accepted = _read_exact_yes(tty_fd, timeout_s)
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


def prepare_borrowed_terminal(
    tty_path,
    *,
    context,
    preconsole,
    clean_session=True,
    proc_root="/proc",
    require_foreground=True,
):
    """Run clean-session check and cooked-mode prompts from ``select(context)``.

    Uses ``context.wait_for_human`` so questions do not burn the console phase
    deadline and remain interruptible. Returns a zero-argument factory for
    ``make_console()`` that opens the terminal in raw mode without re-prompting.
    """
    if type(tty_path) is not str or not _PTS_RE.fullmatch(tty_path):
        raise BorrowedTerminalError("real-desktop-invocation-invalid", "invalid-tty-path")
    if type(preconsole) is not dict:
        raise BorrowedTerminalError("evidence-invalid", "invalid-preconsole")

    fd = None
    try:
        fd = os.open(tty_path, os.O_RDWR | os.O_NOCTTY | os.O_CLOEXEC)
        _validate_pts_fd(fd, expected_path=tty_path)
        if clean_session:
            clean = check_clean_terminal_session(
                fd,
                proc_root=proc_root,
                require_foreground=require_foreground,
            )
            if clean.get("ok") is not True:
                raise BorrowedTerminalError(clean.get("code", "terminal-session-not-clean"), clean.get("reason"))
        try:
            prompt_res = run_preconsole_prompts(fd, context=context, **preconsole)
        finally:
            try:
                termios.tcflush(fd, termios.TCIFLUSH)
            except (OSError, termios.error):
                pass
        if prompt_res.get("ok") is not True:
            raise BorrowedTerminalError(prompt_res.get("code", "evidence-invalid"))
    finally:
        _close_quiet(fd)

    return BorrowedTerminal.make_factory(
        tty_path,
        clean_session=clean_session,
        proc_root=proc_root,
        require_foreground=require_foreground,
        context=context,
    )


def make_borrowed_terminal(
    tty_path=None,
    *,
    window_title=DEFAULT_WINDOW_TITLE,
    timeout_s=120.0,
    clean_session=True,
    proc_root="/proc",
    require_foreground=True,
    attestations=ATTESTATIONS,
):
    """Build ``terminal(context, phrase, capture)`` for ``make_approval_table``."""
    if tty_path is not None and (type(tty_path) is not str or not _PTS_RE.fullmatch(tty_path)):
        raise ValueError("tty_path must be None or a /dev/pts/<N> path")
    if not _is_safe_single_line(window_title):
        raise ValueError("invalid window_title")
    if type(timeout_s) not in (int, float) or timeout_s <= 0:
        raise ValueError("timeout_s must be positive")
    if type(clean_session) is not bool or type(require_foreground) is not bool:
        raise ValueError("clean_session and require_foreground must be bool")

    def _terminal(context, phrase, capture):
        if (
            not callable(getattr(context, "wait_for_human", None))
            or not callable(getattr(context, "restores_terminal", None))
            or type(phrase) is not str
            or not _PHRASE_RE.fullmatch(phrase)
            or type(capture) is not str
            or not _is_safe_single_line(capture)
        ):
            return None
        resolved = _resolve_stdin_pts() if tty_path is None else tty_path
        if resolved is None:
            return None
        try:
            return prepare_borrowed_terminal(
                resolved,
                context=context,
                preconsole={
                    "phrase": phrase,
                    "capture_prefix": capture,
                    "window_title": window_title,
                    "timeout_s": timeout_s,
                    "attestations": attestations,
                },
                clean_session=clean_session,
                proc_root=proc_root,
                require_foreground=require_foreground,
            )
        except BorrowedTerminalError:
            return None

    return _terminal


class BorrowedTerminal:
    """Borrowed control terminal wrapper with guaranteed termios restoration."""

    def __init__(self, tty_file, restore_fd, original, *, restore_state=None):
        self.tty = tty_file
        self._restore_state = restore_state if restore_state is not None else [restore_fd]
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
        proc_root="/proc",
        require_foreground=True,
        context=None,
    ):
        if type(tty_path) is not str or not _PTS_RE.fullmatch(tty_path):
            raise BorrowedTerminalError("real-desktop-invocation-invalid", "invalid-tty-path")
        if context is not None and not callable(getattr(context, "restores_terminal", None)):
            raise BorrowedTerminalError("evidence-invalid", "missing-restores-terminal")

        fd = None
        restore_fd = None
        restore_state = [None]
        tty_file = None
        original = None
        entered_raw = False
        try:
            fd = os.open(tty_path, os.O_RDWR | os.O_NOCTTY | os.O_CLOEXEC)
            _validate_pts_fd(fd, expected_path=tty_path)
            try:
                original = termios.tcgetattr(fd)
            except termios.error as exc:
                raise BorrowedTerminalError("step-failed", f"termios-failed: {exc}") from exc

            if clean_session:
                clean = check_clean_terminal_session(
                    fd,
                    proc_root=proc_root,
                    require_foreground=require_foreground,
                )
                if clean.get("ok") is not True:
                    raise BorrowedTerminalError(clean.get("code", "terminal-session-not-clean"), clean.get("reason"))

            restore_fd = os.dup(fd)
            os.set_inheritable(restore_fd, False)
            restore_state[0] = restore_fd

            def restore_mode():
                rfd = restore_state[0]
                if rfd is None:
                    return
                try:
                    if _is_pty_gone(rfd):
                        return
                    _with_sigttou_blocked(_flush_and_restore, rfd, original)
                except (OSError, termios.error):
                    pass

            if context is not None:
                context.restores_terminal(restore_mode)

            entered_raw = True
            try:
                tty.setraw(fd, termios.TCSAFLUSH)
                current = termios.tcgetattr(fd)
            except termios.error as exc:
                raise BorrowedTerminalError("step-failed", f"termios-failed: {exc}") from exc
            if current[3] & _RAW_FORBIDDEN_LFLAG:
                raise BorrowedTerminalError("step-failed", "raw-mode-not-entered")

            tty_file = io.FileIO(fd, "r+b", closefd=True)
            fd = None
            return cls(tty_file, restore_fd, original, restore_state=restore_state)
        except BaseException:
            target = restore_fd if restore_fd is not None else (fd if fd is not None else None)
            if entered_raw and original is not None and target is not None:
                try:
                    _with_sigttou_blocked(_flush_and_restore, target, original)
                except (OSError, termios.error):
                    pass
            restore_state[0] = None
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
        rfd = self._restore_state[0]
        if rfd is not None:
            try:
                if not _is_pty_gone(rfd):
                    try:
                        _with_sigttou_blocked(_flush_and_restore, rfd, self.original)
                        restored = _with_sigttou_blocked(termios.tcgetattr, rfd)
                        if restored != self.original and not _is_pty_gone(rfd):
                            ok = False
                    except (OSError, termios.error) as exc:
                        if not _is_eio(exc) and not _is_pty_gone(rfd):
                            ok = False
            finally:
                self._restore_state[0] = None
                self._restore_fd = None
                try:
                    os.close(rfd)
                except OSError:
                    ok = False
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


terminal = make_borrowed_terminal()
