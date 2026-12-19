"""Shared pinned executable verification and descriptor-based helper runner.

Used by `strict-launcher-preflight.py`, `strict-launcher-directories.py`, and
downstream launcher phases (#75, sts-eezz). Runs under `/usr/bin/python3 -I -S`
with stdlib only. Never catches `BaseException`. Strict remains unverified.
"""
import ctypes
import errno
import fcntl
import hashlib
import os
import signal
import stat
import subprocess
import time

_HASH_CHUNK = 1024 * 1024
_LIBC = ctypes.CDLL(None, use_errno=True)  # Loaded here, never between fork and exec.
_PR_SET_PDEATHSIG = 1


class PinnedExecError(Exception):
    """Typed refusal from pinned executable validation or helper execution."""

    def __init__(self, code, message=""):
        super().__init__(message or code)
        self.code = code


def is_digest(value):
    return type(value) is str and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def is_canonical_abs(value):
    """True only for non-empty canonical single-slash absolute POSIX paths.

    Rejects leading `//` (which `os.path.normpath` preserves per POSIX).
    """
    return (
        type(value) is str
        and bool(value)
        and value.startswith("/")
        and not value.startswith("//")
        and value != "/"
        and "\x00" not in value
        and ".." not in value.split("/")
        and os.path.normpath(value) == value
    )


def overlaps(a, b):
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def safe_ancestors(directory, *, require_root=False):
    """Verify every ancestor up to `/` is a real non-symlink safe directory."""
    if not is_canonical_abs(directory):
        return False
    if type(require_root) is not bool:
        return False
    allowed_uids = (0,) if require_root else (0, os.geteuid())
    current = directory
    while True:
        try:
            st = os.lstat(current)
        except OSError:
            return False
        if (
            not stat.S_ISDIR(st.st_mode)
            or stat.S_ISLNK(st.st_mode)
            or st.st_uid not in allowed_uids
            or ((st.st_mode & 0o022) and not (st.st_mode & 0o1000))
        ):
            return False
        parent = os.path.dirname(current)
        if parent == current:
            return True
        current = parent


def _stat_tuple(info):
    return (
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_mode,
        info.st_uid,
        info.st_mtime_ns,
        info.st_ctime_ns,
    )


class PinnedExecutable:
    """An open, hash-verified executable descriptor ready for `/proc/self/fd`."""

    def __init__(self, path, sha256, fd, dev, ino, *, is_elf=False):
        self.path = path
        self.sha256 = sha256
        self.fd = fd
        self.dev = dev
        self.ino = ino
        self.is_elf = bool(is_elf)

    def close(self):
        if self.fd is not None:
            fd, self.fd = self.fd, None
            try:
                os.close(fd)
            except OSError:
                pass


def open_pinned_executable(exe_path, expected_sha256, *, excluded_roots=(), allow_self_owned=False):
    """Open, verify, and keep open a pinned executable descriptor.

    By default requires a root-owned binary under root-owned ancestors.
    `allow_self_owned=True` permits files/ancestors owned by `os.geteuid()`
    for offline test environments only.
    """
    if not is_canonical_abs(exe_path) or not is_digest(expected_sha256):
        raise PinnedExecError("evidence-invalid", "invalid executable path or digest")
    if exe_path == "/mnt" or exe_path.startswith("/mnt/"):
        raise PinnedExecError("evidence-invalid", "executable under /mnt refused")
    if type(excluded_roots) not in (tuple, list):
        raise PinnedExecError("evidence-invalid", "invalid excluded_roots")
    for root in excluded_roots:
        if not is_canonical_abs(root):
            raise PinnedExecError("evidence-invalid", "invalid excluded root")
        if overlaps(exe_path, root):
            raise PinnedExecError("evidence-invalid", "executable overlaps excluded tree")
    if type(allow_self_owned) is not bool:
        raise PinnedExecError("evidence-invalid", "invalid allow_self_owned")
    allow_self = allow_self_owned is True
    if not safe_ancestors(os.path.dirname(exe_path), require_root=not allow_self):
        raise PinnedExecError("evidence-invalid", "unsafe executable ancestor")

    allowed_uids = (0, os.geteuid()) if allow_self else (0,)
    fd = None
    try:
        fd = os.open(exe_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        before = os.fstat(fd)
        if (
            not stat.S_ISREG(before.st_mode)
            or before.st_uid not in allowed_uids
            or (before.st_mode & 0o022) != 0
            or (before.st_mode & 0o111) == 0
            or before.st_size <= 0
        ):
            raise PinnedExecError("evidence-invalid", "unsafe executable metadata")
        digest = hashlib.sha256()
        magic = b""
        while True:
            chunk = os.read(fd, _HASH_CHUNK)
            if not chunk:
                break
            if len(magic) < 4:
                magic += chunk[: 4 - len(magic)]
            digest.update(chunk)
        if digest.hexdigest() != expected_sha256:
            raise PinnedExecError("evidence-invalid", "executable digest mismatch")
        after = os.fstat(fd)
        if _stat_tuple(after) != _stat_tuple(before):
            raise PinnedExecError("evidence-invalid", "executable changed during verification")
        result = PinnedExecutable(
            exe_path,
            expected_sha256,
            fd,
            before.st_dev,
            before.st_ino,
            is_elf=(magic == b"\x7fELF"),
        )
        fd = None
        return result
    except PinnedExecError:
        raise
    except FileNotFoundError:
        raise PinnedExecError("prerequisite-unavailable", "executable missing")
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            raise PinnedExecError("evidence-invalid", "invalid executable path")
        raise PinnedExecError("prerequisite-unavailable", "executable unreadable")
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def make_pdeathsig_preexec(sig=signal.SIGKILL):
    """Return a `preexec_fn` that kills the child when the launcher dies.

    Covers a stopped or busy child that cannot notice a closed link; the parent
    PID check covers a launcher that died before `prctl` completed.
    """
    launcher = os.getpid()
    sig_num = int(sig)

    def die_with_launcher():
        if _LIBC.prctl(_PR_SET_PDEATHSIG, sig_num, 0, 0, 0) != 0 or os.getppid() != launcher:
            os._exit(127)

    return die_with_launcher


def _validate_spawn_args(args, pass_fds, cwd, start_new_session, preexec_fn):
    if type(args) not in (tuple, list) or any(type(a) is not str or "\x00" in a for a in args):
        raise PinnedExecError("evidence-invalid", "invalid executable args")
    if type(pass_fds) not in (tuple, list) or any(type(fd) is not int or fd <= 2 for fd in pass_fds):
        raise PinnedExecError("evidence-invalid", "invalid pass_fds")
    if cwd != "/" and not is_canonical_abs(cwd):
        raise PinnedExecError("evidence-invalid", "invalid cwd")
    if type(start_new_session) is not bool:
        raise PinnedExecError("evidence-invalid", "invalid start_new_session")
    if preexec_fn is not None and not callable(preexec_fn):
        raise PinnedExecError("evidence-invalid", "invalid preexec_fn")


def _spawn_open_pinned(
    pinned,
    args,
    *,
    stdin,
    stdout,
    stderr,
    pass_fds,
    cwd,
    start_new_session,
    preexec_fn,
    cloexec_exe,
):
    all_pass_fds = tuple(dict.fromkeys((pinned.fd, *pass_fds)))
    exe_fd = pinned.fd
    child_preexec = None
    if cloexec_exe or preexec_fn is not None:
        def child_preexec():
            if cloexec_exe:
                fcntl.fcntl(exe_fd, fcntl.F_SETFD, fcntl.FD_CLOEXEC)
            if preexec_fn is not None:
                preexec_fn()
    return subprocess.Popen(
        [f"/proc/self/fd/{pinned.fd}", *args],
        stdin=stdin,
        stdout=stdout,
        stderr=stderr,
        pass_fds=all_pass_fds,
        close_fds=True,
        cwd=cwd,
        env={},
        start_new_session=start_new_session,
        preexec_fn=child_preexec,
    )


def _make_group_controls():
    """Return `(stop, exited)` callbacks with latched proven-exit tracking.

    Once `exited(proc)` proves the leader and its process group are gone, the
    handle is latched in `proven` so a later `exited()` returns `True` and a
    later `stop()` does nothing instead of signaling a reused PGID.

    Limit: process-group exit proof covers members of the child's session and
    process group only. A descendant that calls `setsid()` escapes group
    tracking, so callers must only run fixed helpers/workers that never start
    a new session.
    """
    proven = set()

    def stop(proc):
        if proc in proven:
            return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError:
            pass
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        except OSError:
            pass
        try:
            proc.wait(timeout=0.5)
        except (subprocess.TimeoutExpired, OSError):
            pass
        deadline = time.monotonic() + 0.5
        while time.monotonic() < deadline:
            try:
                os.killpg(proc.pid, 0)
            except ProcessLookupError:
                if proc.poll() is not None:
                    proven.add(proc)
                break
            except OSError:
                break
            time.sleep(0.01)

    def exited(proc):
        if proc in proven:
            return True
        if proc.poll() is None:
            return False
        try:
            os.killpg(proc.pid, 0)
        except ProcessLookupError:
            proven.add(proc)
            return True
        except OSError:
            return False
        return False

    return (stop, exited)


def spawn_pinned_executable(
    exe_path,
    expected_sha256,
    args=(),
    *,
    excluded_roots=(),
    allow_self_owned=False,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    pass_fds=(),
    cwd="/",
    start_new_session=True,
    preexec_fn=None,
    not_acquired=None,
):
    """Verify and spawn a long-lived ELF executable from one open descriptor.

    Sets `FD_CLOEXEC` on the executable descriptor before `execve` so the child
    never inherits its own binary descriptor, while keeping explicit `pass_fds`
    inherited. Always closes the parent's descriptor in `finally`. When
    `not_acquired` is provided, pin and spawn refusals raise that exception so
    callers can pass `context.NotAcquired`.
    """
    if not_acquired is not None and not (isinstance(not_acquired, type) and issubclass(not_acquired, Exception)):
        raise PinnedExecError("evidence-invalid", "invalid not_acquired")

    pinned = None
    try:
        _validate_spawn_args(args, pass_fds, cwd, start_new_session, preexec_fn)
        pinned = open_pinned_executable(
            exe_path,
            expected_sha256,
            excluded_roots=excluded_roots,
            allow_self_owned=allow_self_owned,
        )
        if not pinned.is_elf:
            raise PinnedExecError("evidence-invalid", "long-lived pinned executable must be ELF")
    except PinnedExecError as err:
        if pinned is not None:
            pinned.close()
        if not_acquired is not None:
            raise not_acquired(err.code) from err
        raise

    try:
        return _spawn_open_pinned(
            pinned,
            args,
            stdin=stdin,
            stdout=stdout,
            stderr=stderr,
            pass_fds=pass_fds,
            cwd=cwd,
            start_new_session=start_new_session,
            preexec_fn=preexec_fn,
            cloexec_exe=True,
        )
    except (OSError, subprocess.SubprocessError) as err:
        if not_acquired is not None:
            raise not_acquired("spawn-failed") from err
        raise PinnedExecError("prerequisite-unavailable", "spawn failed") from err
    finally:
        pinned.close()


def own_pinned_child(
    context,
    exe_path,
    expected_sha256,
    args=(),
    *,
    excluded_roots=(),
    allow_self_owned=False,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    pass_fds=(),
    cwd="/",
    start_new_session=True,
    preexec_fn=None,
    lasting=True,
):
    """Spawn a long-lived pinned ELF executable owned via `context.own_child`.

    Uses latched process-group stop/exit callbacks so teardown never signals a
    reused PGID after exit is proven. Does not track `setsid()` descendants.
    """
    if type(lasting) is not bool:
        raise PinnedExecError("evidence-invalid", "invalid lasting")
    stop, exited = _make_group_controls()

    def start():
        return spawn_pinned_executable(
            exe_path,
            expected_sha256,
            args,
            excluded_roots=excluded_roots,
            allow_self_owned=allow_self_owned,
            stdin=stdin,
            stdout=stdout,
            stderr=stderr,
            pass_fds=pass_fds,
            cwd=cwd,
            start_new_session=start_new_session,
            preexec_fn=preexec_fn,
            not_acquired=context.NotAcquired,
        )

    return context.own_child(start, stop, exited, lasting=lasting)


def run_pinned_helper(
    context,
    exe_path,
    expected_sha256,
    args,
    *,
    stdin_bytes=b"",
    excluded_roots=(),
    allow_self_owned=False,
    timeout_s=None,
):
    """Verify `exe_path`, execute that exact descriptor via `context.own_child`,
    and prove the leader and all process-group descendants exited.

    Sets `FD_CLOEXEC` on ELF executable descriptors before `execve`. Exit proof
    is latched per handle and covers only members of the helper's process group
    (not `setsid()` descendants).
    """
    _validate_spawn_args(args, (), "/", True, None)
    pinned = open_pinned_executable(
        exe_path,
        expected_sha256,
        excluded_roots=excluded_roots,
        allow_self_owned=allow_self_owned,
    )
    stop, exited = _make_group_controls()
    try:
        rem = context.remaining()
        budget = rem if timeout_s is None else min(rem, timeout_s)
        if budget <= 0:
            raise PinnedExecError("deadline-exceeded", "no remaining deadline")

        def start():
            try:
                return _spawn_open_pinned(
                    pinned,
                    args,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    pass_fds=(),
                    cwd="/",
                    start_new_session=True,
                    preexec_fn=None,
                    cloexec_exe=pinned.is_elf,
                )
            except (OSError, subprocess.SubprocessError):
                raise context.NotAcquired("spawn-failed")

        try:
            proc = context.own_child(start, stop, exited, lasting=False)
        except context.NotAcquired:
            raise PinnedExecError("prerequisite-unavailable", "helper failed to start")
    finally:
        pinned.close()

    try:
        stdout, stderr = proc.communicate(
            input=stdin_bytes,
            timeout=max(0.05, min(budget, context.remaining())),
        )
    except subprocess.TimeoutExpired:
        stop(proc)
        raise PinnedExecError("deadline-exceeded", "helper timed out")

    # Wait briefly if a descendant is still draining, otherwise force-stop group.
    if not exited(proc):
        deadline = time.monotonic() + 0.25
        while not exited(proc) and time.monotonic() < deadline:
            time.sleep(0.02)
        if not exited(proc):
            stop(proc)
            if not exited(proc):
                raise PinnedExecError("step-failed", "helper descendants still active")

    return (proc.returncode, stdout, stderr)
