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
import selectors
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


def writable_parent(path, allow_self_owned):
    """Whether others can write to a folder above `path`, sticky or not. With
    allow_self_owned, for tests, only the file's own folder has to be safe. A folder
    that can't be read isn't reported here: open_pinned_executable() says why."""
    own = folder = os.path.dirname(path)
    while True:
        try:
            if os.lstat(folder).st_mode & 0o022 and (folder == own or allow_self_owned is not True):
                return True
        except OSError:
            return False
        if folder == "/":
            return False
        folder = os.path.dirname(folder)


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


def digest_now(path):
    """The file's SHA-256 as it is now. Judges nothing: a file that can't be read gets
    a digest that matches nothing, and the open that follows says why."""
    digest = hashlib.sha256()
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return "0" * 64
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return "0" * 64
        while chunk := os.read(fd, _HASH_CHUNK):
            digest.update(chunk)
    finally:
        os.close(fd)
    return digest.hexdigest()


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


def open_pinned_browser(path, expected_sha256, *, excluded_roots=(), allow_self_owned=False):
    """open_pinned_executable(), with two more rules. A browser loads files from its own
    folder, so no folder above it may be writable by others, sticky or not. With
    allow_self_owned, for tests, only its own folder has to be. A missing folder counts
    as a missing browser."""
    if is_canonical_abs(path) and not path.startswith("/mnt/"):
        try:
            os.lstat(path)
        except FileNotFoundError:
            raise PinnedExecError("prerequisite-unavailable", "browser missing")
        except OSError:
            pass  # The check below says why.
        if writable_parent(path, allow_self_owned):
            raise PinnedExecError("evidence-invalid", "others can write to a folder above the browser")
    return open_pinned_executable(path, expected_sha256, excluded_roots=excluded_roots, allow_self_owned=allow_self_owned)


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
    for fd in pass_fds:
        try:
            os.fstat(fd)
        except (OSError, ValueError, OverflowError):
            raise PinnedExecError("evidence-invalid", "closed or invalid pass_fds descriptor")
    if cwd != "/" and not is_canonical_abs(cwd):
        raise PinnedExecError("evidence-invalid", "invalid cwd")
    if type(start_new_session) is not bool:
        raise PinnedExecError("evidence-invalid", "invalid start_new_session")
    if preexec_fn is not None and not callable(preexec_fn):
        raise PinnedExecError("evidence-invalid", "invalid preexec_fn")


def spawn_open_pinned(
    exe_fd,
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
    env=None,
):
    """Start the program open on `exe_fd`, which the caller has checked and closes."""
    all_pass_fds = tuple(dict.fromkeys((exe_fd, *pass_fds)))
    child_preexec = None
    if cloexec_exe or preexec_fn is not None:
        def child_preexec():
            if cloexec_exe:
                fcntl.fcntl(exe_fd, fcntl.F_SETFD, fcntl.FD_CLOEXEC)
            if preexec_fn is not None:
                preexec_fn()
    return subprocess.Popen(
        [f"/proc/self/fd/{exe_fd}", *args],
        stdin=stdin,
        stdout=stdout,
        stderr=stderr,
        pass_fds=all_pass_fds,
        close_fds=True,
        cwd=cwd,
        env=env or {},
        start_new_session=start_new_session,
        preexec_fn=child_preexec,
    )


def _other_pgid_members_exist(pgid, leader_pid):
    """Return True if any non-leader process still belongs to `pgid` or session `pgid`.

    Checks both PGID (`fields[2]`) and SID (`fields[3]`) so a descendant that
    called `setpgid()` cannot trigger a false proven exit. Fails closed
    (returns True) if `/proc` cannot be listed or a `/proc/<pid>/stat` entry is
    unreadable; ignores transiently vanishing PIDs.
    """
    try:
        entries = os.listdir("/proc")
    except OSError:
        return True
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid == leader_pid:
            continue
        try:
            with open(f"/proc/{pid}/stat", "rb") as fh:
                raw = fh.read()
        except (FileNotFoundError, ProcessLookupError):
            continue
        except OSError:
            return True
        try:
            end = raw.rfind(b")")
            if end < 0:
                continue
            fields = raw[end + 2 :].split()
            if len(fields) >= 4 and (int(fields[2]) == pgid or int(fields[3]) == pgid):
                return True
        except ValueError:
            continue
    return False


def _io_without_reap(proc, stdin_bytes, timeout):
    """Transfer stdin/stdout/stderr without reaping `proc` via poll()/wait()."""
    deadline = time.monotonic() + timeout
    out_chunks = []
    err_chunks = []
    sel = selectors.DefaultSelector()
    in_buf = memoryview(stdin_bytes)
    in_pos = 0
    try:
        if proc.stdin is not None:
            if len(in_buf) == 0:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
            else:
                os.set_blocking(proc.stdin.fileno(), False)
                sel.register(proc.stdin, selectors.EVENT_WRITE, "stdin")
        if proc.stdout is not None:
            os.set_blocking(proc.stdout.fileno(), False)
            sel.register(proc.stdout, selectors.EVENT_READ, "stdout")
        if proc.stderr is not None:
            os.set_blocking(proc.stderr.fileno(), False)
            sel.register(proc.stderr, selectors.EVENT_READ, "stderr")

        while sel.get_map():
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise subprocess.TimeoutExpired(proc.args, timeout)
            events = sel.select(timeout=min(rem, 0.05))
            for key, _mask in events:
                tag = key.data
                fobj = key.fileobj
                if tag == "stdin":
                    try:
                        written = os.write(fobj.fileno(), in_buf[in_pos:])
                        in_pos += written
                        if in_pos >= len(in_buf):
                            sel.unregister(fobj)
                            fobj.close()
                    except BlockingIOError:
                        continue
                    except (BrokenPipeError, OSError):
                        sel.unregister(fobj)
                        try:
                            fobj.close()
                        except OSError:
                            pass
                else:
                    try:
                        chunk = os.read(fobj.fileno(), 65536)
                    except BlockingIOError:
                        continue
                    except OSError:
                        chunk = b""
                    if not chunk:
                        sel.unregister(fobj)
                        try:
                            fobj.close()
                        except OSError:
                            pass
                    elif tag == "stdout":
                        out_chunks.append(chunk)
                    else:
                        err_chunks.append(chunk)

        while True:
            try:
                wi = os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except (ChildProcessError, OSError):
                break
            if wi is not None:
                break
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired(proc.args, timeout)
            time.sleep(0.01)
    finally:
        sel.close()
        for fobj in (proc.stdin, proc.stdout, proc.stderr):
            if fobj is not None:
                try:
                    fobj.close()
                except OSError:
                    pass
    return (b"".join(out_chunks), b"".join(err_chunks))


def _make_group_controls():
    """Return `(stop, exited)` callbacks with latched proven-exit tracking.

    Uses `os.waitid(..., WEXITED | WNOHANG | WNOWAIT)` so the leader stays
    unreaped (reserving its PID/PGID in the kernel) until no other process
    belongs to the group or session. Before reaping the leader, `SIGKILL` is
    sent to the group and `/proc` is rescanned so a forking descendant cannot
    slip between scan and reap. Once proven empty and reaped, the handle is
    latched in `proven` so a later `exited()` returns `True` and a later
    `stop()` does nothing instead of signaling a reused PGID.

    `exited()` returns `False` only while the leader runs. Once it is dead, and
    until every other member is gone too, it returns `None`, so `lost_child()`
    sees the loss before the next phase. `stop()` can still clear the rest and
    prove the exit.

    If other code calls `poll()` or `wait()` on the handle first, `exited()`
    also returns `None` (so `lost_child()` treats the child as lost and stops before
    the next phase), `stop()` skips signaling (never touching a potentially
    reused PGID), and launcher teardown reports `unproven`.

    Limits: `setpgid()` descendants remain visible via session ID so `exited()`
    doesn't claim exit, but `os.killpg()` only signals members still in the
    leader's process group. One that also keeps forking can be missed: its next
    child may start behind the scan. Where `/proc` is mounted with `hidepid`,
    other users' entries can't be read and count as members, so no exit is ever
    proven and every helper refuses. Descendants that call
    `setsid()` escape both group and session tracking, so callers must only
    run fixed helpers/workers that never start a new session.
    """
    proven = set()

    def _confirm_pgid_gone(proc, deadline):
        while True:
            try:
                os.killpg(proc.pid, 0)
            except ProcessLookupError:
                if proc.returncode is not None:
                    proven.add(proc)
                    return True
                return False
            except OSError:
                return False
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.005)

    def stop(proc):
        if proc in proven:
            return
        if proc.returncode is not None:
            return
        try:
            os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        except (ChildProcessError, OSError):
            return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError:
            pass
        try:
            os.kill(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError:
            pass
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            try:
                wi = os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except (ChildProcessError, OSError):
                break
            others = _other_pgid_members_exist(proc.pid, proc.pid)
            if wi is not None and not others:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, OSError):
                    pass
                if _other_pgid_members_exist(proc.pid, proc.pid):
                    time.sleep(0.01)
                    continue
                try:
                    proc.wait(timeout=0.5)
                except (subprocess.TimeoutExpired, OSError):
                    break
                _confirm_pgid_gone(proc, max(deadline, time.monotonic() + 0.5))
                break
            if others:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, OSError):
                    pass
            time.sleep(0.01)

    def exited(proc):
        if proc in proven:
            return True
        if proc.returncode is not None:
            return None
        try:
            wi = os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        except (ChildProcessError, OSError):
            return None
        if wi is None:
            return False
        # The leader is dead, so from here the answer is never False: a lasting child
        # that died is lost, whether or not a descendant lives. stop() can still prove it.
        if _other_pgid_members_exist(proc.pid, proc.pid):
            return None
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, OSError):
            pass
        if _other_pgid_members_exist(proc.pid, proc.pid):
            return None
        try:
            proc.wait(timeout=0.5)
        except (subprocess.TimeoutExpired, OSError):
            return None
        return _confirm_pgid_gone(proc, time.monotonic() + 0.25) or None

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
        return spawn_open_pinned(
            pinned.fd,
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
    preexec_fn=None,
    lasting=True,
    wrap=None,
):
    """Spawn a long-lived pinned ELF executable owned via `context.own_child`.

    Always starts the child in a new session (`start_new_session=True`). Uses
    `waitid(WEXITED | WNOHANG | WNOWAIT)` to keep the leader unreaped until the
    process group and session are proven empty (sending `SIGKILL` and rescanning
    before reaping), and latches proven exits so a later `stop()` never signals
    a reused PGID.

    If other code calls `poll()` or `wait()` on the returned `Popen` handle
    first, `exited()` returns `None` (so `lost_child()` detects the dead child
    and stops before the next phase), `stop()` skips signaling, and teardown
    reports `unproven`. `setpgid()` descendants stay visible via session ID
    (`exited()` never returns `True`), while `os.killpg()` only signals the leader's
    process group. Does not track `setsid()` descendants.

    `wrap(process, stop, exited)`, if given, returns the handle to own instead,
    with its own `stop()` and `exited()`. It's for a child with a cleaner way to
    end, or that knows of processes the group doesn't. It runs before the child
    is owned, and it gets the two callbacks above because only they may reap the
    process. If it raises, the process is stopped here and cleanup is `unproven`,
    even for `NotAcquired`: that would say nothing was created.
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
            start_new_session=True,
            preexec_fn=preexec_fn,
            not_acquired=context.NotAcquired,
        )

    def wrapped():
        process = start()
        try:
            try:
                return wrap(process, stop, exited)
            except BaseException:
                stop(process)
                raise
        except context.NotAcquired as error:
            raise RuntimeError("wrap failed after the process started") from error

    if wrap is not None:
        return context.own_child(wrapped, lambda handle: handle.stop(),
                                 lambda handle: handle.exited(), lasting=lasting)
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
                return spawn_open_pinned(
                    pinned.fd,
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
        stdout, stderr = _io_without_reap(
            proc,
            stdin_bytes,
            max(0.05, min(budget, context.remaining())),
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
