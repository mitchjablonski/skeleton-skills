"""#75 console phase: start the control console on a private terminal. Not attached.

Provisional: `lib/strict-launcher.py` still has None in its console slot.
make_console() requires a select(context) returning the staged authority
(`AuthorityStage` from `stage_authority`, #75 comment 7877138852) and a
validated raw terminal descriptor. See docs/strict-protected-bootstrap.md,
"Console phase", for the terminal boundary and open questions for Codex review.

Runs under `/usr/bin/python3 -I -S` with stdlib only. Never catches
`BaseException`. Spawns the pinned Node worker through `own_pinned_child` with
`PR_SET_PDEATHSIG` so a launcher death kills the console and breaks the
authority socketpair (#75 comment 7860463153). Strict remains unverified.
"""
import fcntl
import io
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import termios
import tty

_LIB = Path(__file__).resolve().parent
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))
_GENERATION = runpy.run_path(str(_LIB / "strict-protected-generation.py"))

_own_pinned_child = _EXEC["own_pinned_child"]
_open_pinned_executable = _EXEC["open_pinned_executable"]
_make_pdeathsig_preexec = _EXEC["make_pdeathsig_preexec"]
_is_canonical_abs = _EXEC["is_canonical_abs"]
_is_digest = _EXEC["is_digest"]
_overlaps = _EXEC["overlaps"]
_PinnedExecError = _EXEC["PinnedExecError"]
_stage_console = _GENERATION["stage_console"]

_WORKER = _LIB / "strict-launcher-console-worker.mjs"
_PTS_RE = re.compile(r"^/dev/pts/[0-9]+$")
_REFUSAL_CODES = ("prerequisite-unavailable", "evidence-invalid", "step-failed", "deadline-exceeded")
_RAW_FORBIDDEN_LFLAG = termios.ECHO | termios.ICANON | termios.ISIG
_CHOSEN_KEYS = frozenset(("stage", "terminal"))
_TERMINAL_KEYS = frozenset(("tty", "acquireCtty", "closeAfterSpawn", "release"))
_PLAN_KEYS = ("storeParent", "project", "scratch")


class _EvidenceInvalid(Exception):
    """Raised inside launch_console before spawning when descriptors are invalid."""


class PrivateTerminal:
    """Owner-only raw PTY pair for Candidate B (launcher-created control terminal)."""

    def __init__(self, master, slave, original):
        self.master = master
        self.slave = slave
        self.original = original

    @classmethod
    def open(cls):
        master_fd, slave_fd = os.openpty()
        master = None
        slave = None
        try:
            os.fchmod(slave_fd, 0o600)
            original = termios.tcgetattr(slave_fd)
            tty.setraw(slave_fd)
            if termios.tcgetattr(slave_fd)[3] & _RAW_FORBIDDEN_LFLAG:
                raise RuntimeError("pty did not enter raw mode")
            master = os.fdopen(master_fd, "r+b", buffering=0)
            master_fd = None
            slave = os.fdopen(slave_fd, "r+b", buffering=0)
            slave_fd = None
            return cls(master, slave, original)
        except BaseException:
            for stream in (slave, master):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass
            for fd in (slave_fd, master_fd):
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
            raise

    def descriptor(self):
        return {
            "tty": self.slave,
            "acquireCtty": True,
            "closeAfterSpawn": True,
            "release": self.close,
        }

    def owns_foreground(self, proc):
        if self.master.closed or proc is None:
            return False
        try:
            return os.tcgetpgrp(self.master.fileno()) == proc.pid
        except OSError:
            return False

    def close(self):
        for stream in (self.slave, self.master):
            try:
                if not stream.closed:
                    stream.close()
            except OSError:
                return False
        return True


def _refuse(code):
    return {"phase": "console", "ok": False, "code": code}


def _call_release(release_fn):
    return release_fn() is True


def _release_terminal(spec):
    if isinstance(spec, PrivateTerminal):
        return spec.close() is True
    if type(spec) is dict:
        rel = spec.get("release")
        if callable(rel):
            return rel() is True
    return True


def _close_reports(generation):
    generation.close_reports()
    return True


def _node_missing(path):
    try:
        os.stat(path)
    except FileNotFoundError:
        return True
    except OSError:
        pass
    return False


def _is_open_file(value):
    return value is not None and getattr(value, "closed", True) is False


def _validate_stage(stage):
    if not callable(getattr(stage, "_take", None)):
        return False
    if getattr(stage, "enrollment", None) is None:
        return False
    authority = getattr(stage, "authority", None)
    if authority is None or not callable(getattr(authority, "poll", None)):
        return False
    pid = getattr(authority, "pid", None)
    if type(pid) is not int or pid <= 0:
        return False
    if type(getattr(stage, "descriptors", None)) is not frozenset:
        return False
    if not callable(getattr(stage, "reconcile_history", None)):
        return False
    return True


def _validate_terminal_tty(tty_file, *, acquire_ctty, excluded_roots):
    if type(tty_file) is not io.FileIO or tty_file.closed:
        return None
    try:
        fd = tty_file.fileno()
        if type(fd) is not int or fd <= 2:
            return None
        if not os.isatty(fd):
            return None
        st = os.fstat(fd)
        if not stat.S_ISCHR(st.st_mode) or st.st_uid != os.geteuid():
            return None
        if acquire_ctty:
            if (st.st_mode & 0o077) != 0:
                return None
        else:
            if (st.st_mode & 0o007) != 0:
                return None
        link = os.readlink(f"/proc/self/fd/{fd}")
        if not _PTS_RE.fullmatch(link):
            return None
        if _overlaps(link, "/mnt") or any(_overlaps(link, root) for root in excluded_roots):
            return None
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        if (flags & os.O_ACCMODE) != os.O_RDWR or (flags & os.O_NONBLOCK) != 0:
            return None
        attrs = termios.tcgetattr(fd)
        if attrs[3] & _RAW_FORBIDDEN_LFLAG:
            return None
        return fd
    except (OSError, ValueError, termios.error):
        return None


def _validate_console_fds(console_fds, terminal_fd, gate_read_fd):
    if type(console_fds) is not tuple or len(console_fds) != 6:
        return False
    if any(type(fd) is not int or fd <= 2 for fd in console_fds):
        return False
    if type(gate_read_fd) is not int or gate_read_fd <= 2:
        return False
    if len(set(console_fds)) != 6 or terminal_fd in console_fds:
        return False
    if gate_read_fd == terminal_fd or gate_read_fd in console_fds:
        return False
    expected = (
        (stat.S_ISSOCK, os.O_RDWR),   # authority/console socketpair
        (stat.S_ISFIFO, os.O_WRONLY), # initial report write
        (stat.S_ISFIFO, os.O_RDONLY), # restart (readiness) request read
        (stat.S_ISFIFO, os.O_WRONLY), # restart (readiness) response write
        (stat.S_ISFIFO, os.O_RDONLY), # launch request read
        (stat.S_ISFIFO, os.O_WRONLY), # launch response write
    )
    for fd, (check_kind, access_mode) in zip(console_fds, expected):
        try:
            st = os.fstat(fd)
            if not check_kind(st.st_mode):
                return False
            if (fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE) != access_mode:
                return False
        except (OSError, ValueError):
            return False
    try:
        st = os.fstat(gate_read_fd)
        if not stat.S_ISFIFO(st.st_mode):
            return False
        if (fcntl.fcntl(gate_read_fd, fcntl.F_GETFL) & os.O_ACCMODE) != os.O_RDONLY:
            return False
    except (OSError, ValueError):
        return False
    return True


def _validate_generation(generation, stage, spawned_proc):
    if getattr(generation, "enrollment", None) is not stage.enrollment:
        return False
    if getattr(generation, "authority", None) is not stage.authority:
        return False
    if getattr(generation, "console", None) is not spawned_proc:
        return False
    if not _is_open_file(getattr(generation, "reader", None)):
        return False
    for name in ("restart", "launch"):
        challenge = getattr(generation, name, None)
        if challenge is None:
            return False
        if not _is_open_file(getattr(challenge, "request", None)):
            return False
        if not _is_open_file(getattr(challenge, "reader", None)):
            return False
    return True


def _child_exited_non_destructive(proc):
    """True if `proc` has exited (or been externally reaped) without reaping it."""
    if getattr(proc, "returncode", None) is not None:
        return True
    pid = getattr(proc, "pid", None)
    if type(pid) is not int or pid <= 0:
        return True
    try:
        return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
    except ChildProcessError:
        return True


def make_console(select=None, *, stage_console=None, worker=str(_WORKER)):
    """Build a console phase adapter.

    `select(context)` returns exactly `{"stage": AuthorityStage, "terminal": ...}`,
    where `terminal` is either a callable factory returning a `PrivateTerminal`
    (or descriptor dict), a pre-opened descriptor dict `{"tty", "acquireCtty",
    "closeAfterSpawn", "release"}`, or `None`. Pre-opened dicts with a callable
    `release` are owned immediately on return from `select(context)`, including
    on validation refusal paths. `stage_console` defaults to the merged
    `strict-protected-generation.py` implementation (#602).
    """

    def adapter(context):
        if select is None:
            return _refuse("prerequisite-unavailable")
        if not callable(select):
            return _refuse("evidence-invalid")

        stage_fn = _stage_console if stage_console is None else stage_console
        if not callable(stage_fn):
            return _refuse("evidence-invalid")

        try:
            preflight = context.published("preflight")
            directories = context.published("directories")
        except KeyError:
            return _refuse("prerequisite-unavailable")

        if type(preflight) is not dict or type(directories) is not dict:
            return _refuse("evidence-invalid")
        node = preflight.get("node")
        plan = directories.get("storePlan")
        private_path = directories.get("privatePath")
        if type(node) is not dict or type(plan) is not dict:
            return _refuse("evidence-invalid")

        node_path = node.get("path")
        node_sha256 = node.get("sha256")
        allow_self_owned = node.get("allowSelfOwned", False)
        if not _is_canonical_abs(node_path) or not _is_digest(node_sha256) or type(allow_self_owned) is not bool:
            return _refuse("evidence-invalid")
        if any(not _is_canonical_abs(plan.get(k)) for k in _PLAN_KEYS) or not _is_canonical_abs(private_path):
            return _refuse("evidence-invalid")
        excluded_roots = (plan["storeParent"], plan["project"], plan["scratch"], private_path)

        if not _is_canonical_abs(worker):
            return _refuse("evidence-invalid")
        if any(_overlaps(worker, root) for root in (plan["storeParent"], plan["scratch"], private_path)):
            return _refuse("evidence-invalid")
        try:
            wst = os.lstat(worker)
        except FileNotFoundError:
            return _refuse("prerequisite-unavailable")
        except OSError:
            return _refuse("evidence-invalid")
        if not stat.S_ISREG(wst.st_mode) or stat.S_ISLNK(wst.st_mode):
            return _refuse("evidence-invalid")

        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # Pre-check the pinned Node binary before calling select(context), owning
        # terminal release, or consuming the one-shot AuthorityStage.
        pinned = None
        try:
            pinned = _open_pinned_executable(
                node_path,
                node_sha256,
                excluded_roots=excluded_roots,
                allow_self_owned=allow_self_owned,
            )
        except _PinnedExecError as err:
            return _refuse(err.code if err.code in _REFUSAL_CODES else "evidence-invalid")
        finally:
            if pinned is not None:
                pinned.close()

        chosen = select(context)
        # Single owner from the moment a pre-opened terminal descriptor is returned,
        # including every validation refusal path below.
        if type(chosen) is dict and type(chosen.get("terminal")) is dict:
            early_release = chosen["terminal"].get("release")
            if callable(early_release):
                context.own(lambda: early_release, _call_release)

        if type(chosen) is not dict or frozenset(chosen) != _CHOSEN_KEYS:
            return _refuse("evidence-invalid")
        stage = chosen["stage"]
        terminal_spec = chosen["terminal"]
        if stage is None or terminal_spec is None:
            return _refuse("prerequisite-unavailable")
        if not _validate_stage(stage):
            return _refuse("evidence-invalid")
        if _child_exited_non_destructive(stage.authority):
            return _refuse("step-failed")

        if callable(terminal_spec):
            def acquire_terminal():
                try:
                    return terminal_spec()
                except OSError as err:
                    raise context.NotAcquired("terminal-unavailable") from err

            try:
                acquired = context.own(acquire_terminal, _release_terminal)
            except context.NotAcquired:
                return _refuse("prerequisite-unavailable")
            terminal = acquired.descriptor() if isinstance(acquired, PrivateTerminal) else acquired
        elif type(terminal_spec) is dict:
            terminal = terminal_spec
        else:
            return _refuse("evidence-invalid")

        if type(terminal) is not dict or frozenset(terminal) != _TERMINAL_KEYS:
            return _refuse("evidence-invalid")
        tty_file = terminal["tty"]
        acquire_ctty = terminal["acquireCtty"]
        close_after_spawn = terminal["closeAfterSpawn"]
        release = terminal["release"]
        if type(acquire_ctty) is not bool or type(close_after_spawn) is not bool:
            return _refuse("evidence-invalid")
        if release is not None and not callable(release):
            return _refuse("evidence-invalid")

        terminal_fd = _validate_terminal_tty(
            tty_file,
            acquire_ctty=acquire_ctty,
            excluded_roots=excluded_roots,
        )
        if terminal_fd is None:
            return _refuse("evidence-invalid")

        def acquire_gate():
            read_fd = None
            write_fd = None
            flush_fd = None
            read_file = None
            write_file = None
            flush_file = None
            try:
                read_fd, write_fd = os.pipe()
                read_file = os.fdopen(read_fd, "rb", buffering=0)
                read_fd = None
                write_file = os.fdopen(write_fd, "wb", buffering=0)
                write_fd = None
                flush_fd = os.dup(terminal_fd)
                flush_file = os.fdopen(flush_fd, "r+b", buffering=0)
                flush_fd = None
                return {"read": read_file, "write": write_file, "flush": flush_file, "used": False}
            except OSError as err:
                for stream in (flush_file, write_file, read_file):
                    if stream is not None:
                        try:
                            stream.close()
                        except OSError:
                            pass
                for fd in (flush_fd, write_fd, read_fd):
                    if fd is not None:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                raise context.NotAcquired("gate-unavailable") from err

        def release_gate(gate_state):
            gate_state["used"] = True
            ok_closed = True
            for key in ("read", "write", "flush"):
                stream = gate_state[key]
                try:
                    if not stream.closed:
                        stream.close()
                except OSError:
                    ok_closed = False
            return ok_closed

        try:
            gate = context.own(acquire_gate, release_gate)
        except context.NotAcquired:
            return _refuse("prerequisite-unavailable")

        spawned = False
        spawned_proc = None
        pdeathsig = _make_pdeathsig_preexec()

        def preexec():
            pdeathsig()
            if acquire_ctty:
                fcntl.ioctl(terminal_fd, termios.TIOCSCTTY, 0)

        def launch_console(console_fds):
            nonlocal spawned, spawned_proc
            gate_read_fd = gate["read"].fileno()
            if not _validate_console_fds(console_fds, terminal_fd, gate_read_fd):
                raise _EvidenceInvalid("invalid console descriptors")
            proc = _own_pinned_child(
                context,
                node_path,
                node_sha256,
                [worker, *map(str, (*console_fds, terminal_fd, gate_read_fd))],
                excluded_roots=excluded_roots,
                allow_self_owned=allow_self_owned,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                pass_fds=(*console_fds, terminal_fd, gate_read_fd),
                cwd="/",
                preexec_fn=preexec,
                lasting=True,
            )
            spawned = True
            spawned_proc = proc
            return proc

        try:
            generation = stage_fn(stage, launch_console, refresh=True, launch_check=True)
        except _EvidenceInvalid:
            return _refuse("evidence-invalid")
        except _PinnedExecError as err:
            return _refuse(err.code if err.code in _REFUSAL_CODES else "evidence-invalid")
        except context.NotAcquired as err:
            code = str(err)
            if code in _REFUSAL_CODES:
                return _refuse(code)
            return _refuse("prerequisite-unavailable" if _node_missing(node_path) else "step-failed")
        except TimeoutError:
            return _refuse("deadline-exceeded")
        except RuntimeError:
            return _refuse("step-failed" if spawned else "evidence-invalid")
        finally:
            if not gate["read"].closed:
                try:
                    gate["read"].close()
                except OSError:
                    pass
            if close_after_spawn and spawned:
                try:
                    tty_file.close()
                except OSError:
                    pass

        if callable(getattr(generation, "close_reports", None)):
            context.own(lambda: generation, _close_reports)
        else:
            return _refuse("evidence-invalid")

        if not _validate_generation(generation, stage, spawned_proc):
            return _refuse("evidence-invalid")
        if _child_exited_non_destructive(stage.authority):
            return _refuse("step-failed")
        if _child_exited_non_destructive(spawned_proc):
            return _refuse("step-failed")

        # Single-use readiness-side admission gate (#75 comment 7878656616).
        # Attached before publish() so readiness can flush queued PTY bytes and
        # emit exact 0x01 + EOF only after validating both reports.
        def accept_input():
            if gate["used"] or gate["write"].closed or gate["flush"].closed:
                return False
            gate["used"] = True
            try:
                if _child_exited_non_destructive(stage.authority) or _child_exited_non_destructive(spawned_proc):
                    return False
                termios.tcflush(gate["flush"].fileno(), termios.TCIFLUSH)
                written = gate["write"].write(b"\x01")
                if written != 1:
                    return False
                gate["write"].close()
                gate["flush"].close()
                return True
            except (OSError, ValueError, termios.error):
                return False
            finally:
                for key in ("write", "flush"):
                    stream = gate[key]
                    if not stream.closed:
                        try:
                            stream.close()
                        except OSError:
                            pass

        generation.accept_input = accept_input
        context.publish(generation)
        return {"phase": "console", "ok": True}

    return adapter


# Default unconfigured slot: always refuses at console with prerequisite-unavailable.
console = make_console()
