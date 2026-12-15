"""One bounded, passive digest pass over trusted host-selected runtime paths.

The launcher supplies absolute paths from its trusted installation. No path
is executed. This checks bytes, not path provenance or later use.
"""
import hashlib
import os
import stat
import subprocess
import sys
import time
from contextlib import ExitStack

MAX_FILES = 4
MAX_BYTES = 512 * 1024 * 1024
_WORKER = os.path.abspath(__file__)


class DigestUnavailable(RuntimeError):
    pass


class DigestCleanupFailed(DigestUnavailable):
    pass


def _identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _hash(fd, size):
    digest = hashlib.sha256()
    remaining = size
    while remaining:
        chunk = os.read(fd, min(remaining, 1024 * 1024))
        if not chunk:
            raise ValueError()
        remaining -= len(chunk)
        digest.update(chunk)
    if os.read(fd, 1):
        raise ValueError()
    return digest.digest()


def _measure(paths):
    # Keep all identities pinned until the final check, including paths
    # shared by multiple roles (e.g. Node as both client and runtime).
    with ExitStack() as stack:
        opened = {}
        for path in dict.fromkeys(paths):
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_NOCTTY)
            stack.callback(os.close, fd)
            before = os.fstat(fd)
            if not stat.S_ISREG(before.st_mode) or not 0 <= before.st_size <= MAX_BYTES:
                raise ValueError()
            opened[path] = fd, before
        hashes = {path: _hash(fd, info.st_size) for path, (fd, info) in opened.items()}
        for path, (fd, before) in opened.items():
            if not _identity(before) == _identity(os.fstat(fd)) == _identity(os.lstat(path)):
                raise ValueError()
        return b''.join(hashes[path] for path in paths)


def _valid(paths):
    return (type(paths) in (list, tuple) and 1 <= len(paths) <= MAX_FILES
            and all(type(p) is str and os.path.isabs(p) and '\0' not in p for p in paths))


def _stop(child):
    # The isolated worker performs only file reads and never spawns children.
    try:
        child.kill()
    except OSError:
        pass
    try:
        child.wait(timeout=2)
    except (OSError, subprocess.SubprocessError):
        raise DigestCleanupFailed('runtime digest cleanup unproven') from None


def runtime_digests(paths):
    """Return ordered SHA-256 hex strings. Never cache a previous observation."""
    if not _valid(paths):
        raise DigestUnavailable('invalid runtime digest inputs')
    deadline = time.monotonic() + 5
    try:
        child = subprocess.Popen(
            [sys.executable, '-I', '-S', '-B', _WORKER, *paths],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            close_fds=True, env={}, cwd='/', start_new_session=True, bufsize=0)
        with child.stdout as stream:
            try:
                result = child.wait(timeout=max(0, deadline - time.monotonic()))
            except BaseException:
                _stop(child)
                raise
            # At most 128 bytes, well below pipe capacity. Wait before reading
            # so excess output cannot force unbounded allocation or a hang.
            os.set_blocking(stream.fileno(), False)
            size = len(paths) * 32
            data = os.read(stream.fileno(), size + 1)
            if result or len(data) != size or os.read(stream.fileno(), 1) or time.monotonic() > deadline:
                raise DigestUnavailable('invalid runtime digest result')
            return tuple(data[i:i + 32].hex() for i in range(0, size, 32))
    except (OSError, ValueError, subprocess.SubprocessError):
        raise DigestUnavailable('runtime digest unavailable') from None


if __name__ == '__main__':
    try:
        if not _valid(sys.argv[1:]):
            raise ValueError()
        sys.stdout.buffer.write(_measure(sys.argv[1:]))
    except (OSError, ValueError):
        sys.exit(1)
