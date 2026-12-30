"""Linux host-only runtime selection from a pinned private directory.

The supervisor supplies the directory descriptor and approved fingerprint
independently of the runtime being measured. Never derive either from agent
input or a newly observed receipt. The host must exclude concurrent writers.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import runpy
import stat


_policy = runpy.run_path(str(Path(__file__).with_name('strict-runtime-policy.py')))
_NAME = 'runtime-receipt.json'
_LIMIT = _policy['MAX_RECEIPT_BYTES']


class _CloseFailed(OSError):
    pass


def _identity(info, *, directory=False):
    if info.st_uid != os.geteuid():
        raise ValueError()
    if directory:
        if not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700 or not info.st_nlink:
            raise ValueError()
    elif (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
          or info.st_nlink != 1 or not 0 < info.st_size <= _LIMIT):
        raise ValueError()
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


def _mount(fd):
    rows = [line.split() for line in Path(f'/proc/self/fdinfo/{fd}').read_bytes().splitlines()
            if line.startswith(b'mnt_id:')]
    if len(rows) != 1 or len(rows[0]) != 2 or not rows[0][1].isdigit():
        raise ValueError()
    return rows[0][1]


@contextmanager
def private_file(directory_fd, name):
    """Read one bounded file relative to a trusted open directory. The caller
    must recheck unchanged() before accepting a result derived from the bytes.
    """
    if (type(directory_fd) is not int or directory_fd < 3 or type(name) is not str
            or name not in (_NAME, 'launcher-config.json')):
        raise ValueError()
    parent = _identity(os.fstat(directory_fd), directory=True)
    named = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
    expected = _identity(named)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=directory_fd)
    try:
        def unchanged():
            return (_identity(os.fstat(fd)) == expected and _mount(fd) == _mount(directory_fd)
                    and _identity(os.stat(name, dir_fd=directory_fd, follow_symlinks=False)) == expected
                    and _identity(os.fstat(directory_fd), directory=True) == parent)

        if not unchanged():
            raise ValueError()
        data = os.read(fd, named.st_size + 1)
        if len(data) != named.st_size or not unchanged():
            raise ValueError()
        yield data, unchanged
    finally:
        try:
            os.close(fd)
        except OSError as error:
            raise _CloseFailed() from error


def select_private_runtime(directory_fd, fingerprint, observe, *, required_role):
    """Read the fixed receipt anew for each launch and reopen. No writes.

    The host owns directory_fd for the whole synchronous call. The observer
    must follow select_runtime's pin and cleanup contract. Only the exact
    runtime-selected result permits the next preflight check.
    """
    refused = {'kind': 'refused', 'code': 'runtime-selection-invalid'}
    if type(fingerprint) is not str:
        return refused
    try:
        with private_file(directory_fd, _NAME) as (data, unchanged):
            selected = _policy['parse_runtime_selection'](data, required_role=required_role)
            if selected is None or selected['fingerprint_sha256'] != fingerprint:
                return refused
            result = _policy['select_runtime'](selected, observe, required_role=required_role)
            # Preserve cleanup uncertainty even if the receipt also changed.
            if result['kind'] != 'runtime-selected':
                return result
            return result if unchanged() else refused
    except _CloseFailed:
        return {'kind': 'refused', 'code': 'runtime-observation-cleanup-unproven'}
    except (OSError, ValueError, OverflowError):
        return refused
