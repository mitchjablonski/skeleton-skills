"""Shared pinned executable verification and descriptor-based helper runner.

Used by `strict-launcher-preflight.py`, `strict-launcher-directories.py`, and
downstream launcher phases (#75, sts-eezz). Runs under `/usr/bin/python3 -I -S`
with stdlib only. Never catches `BaseException`. Strict remains unverified.
"""
import errno
import hashlib
import os
import signal
import stat
import subprocess
import time

_HASH_CHUNK = 1024 * 1024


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

    def __init__(self, path, sha256, fd, dev, ino):
        self.path = path
        self.sha256 = sha256
        self.fd = fd
        self.dev = dev
        self.ino = ino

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
        while True:
            chunk = os.read(fd, _HASH_CHUNK)
            if not chunk:
                break
            digest.update(chunk)
        if digest.hexdigest() != expected_sha256:
            raise PinnedExecError("evidence-invalid", "executable digest mismatch")
        after = os.fstat(fd)
        if _stat_tuple(after) != _stat_tuple(before):
            raise PinnedExecError("evidence-invalid", "executable changed during verification")
        result = PinnedExecutable(exe_path, expected_sha256, fd, before.st_dev, before.st_ino)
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
    """
    pinned = open_pinned_executable(
        exe_path,
        expected_sha256,
        excluded_roots=excluded_roots,
        allow_self_owned=allow_self_owned,
    )
    try:
        rem = context.remaining()
        budget = rem if timeout_s is None else min(rem, timeout_s)
        if budget <= 0:
            raise PinnedExecError("deadline-exceeded", "no remaining deadline")

        def start():
            try:
                return subprocess.Popen(
                    [f"/proc/self/fd/{pinned.fd}", *args],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    pass_fds=(pinned.fd,),
                    cwd="/",
                    env={},
                    start_new_session=True,
                )
            except OSError:
                raise context.NotAcquired("spawn-failed")

        def stop(proc):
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
                    break
                except OSError:
                    break
                time.sleep(0.01)

        def exited(proc):
            if proc.poll() is None:
                return False
            try:
                os.killpg(proc.pid, 0)
            except ProcessLookupError:
                return True
            except OSError:
                return False
            return False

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
