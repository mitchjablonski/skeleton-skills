"""Bind the fixed operator file to an unattached launcher host (#75)."""
import json
import os
from pathlib import Path
import runpy

_LIB = Path(__file__).resolve().parent
_HOST = runpy.run_path(str(_LIB / "strict-launcher-host.py"))
_private_file = runpy.run_path(str(_LIB / "strict-private-runtime.py"))["private_file"]
_safe = _HOST["_EXEC"]["safe_ancestors"]


def _unique(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError()
    return value


def _reject_number(_token):
    # Only integers occur in the host schema. Reject nonstandard constants
    # and exponent overflow before any values reach the factory.
    raise ValueError()


def _location(fd):
    path = os.readlink(f"/proc/self/fd/{fd}")
    if (not _safe(path) or not os.path.samestat(os.stat(path), os.fstat(fd))):
        raise ValueError()
    return path


def make_private_host(directory_fd, **policy):
    """Caller pins the directory and supplies make_host's trusted keywords.
    Return None on refusal. Never discover a path or retry another selection.
    """
    try:
        with _private_file(directory_fd, "launcher-config.json") as (data, unchanged):
            path = _location(directory_fd)
            config = json.loads(data.decode("utf-8"), object_pairs_hook=_unique,
                                parse_constant=_reject_number, parse_float=_reject_number)
            host = _HOST["make_host"](config, **policy)
            if host is None:
                return None
            roots = (config["projectIdentity"]["path"], *(config[key] for key in _HOST["_ROOTS"]))
            if (any(_HOST["_overlaps"](path, root) for root in roots)
                    or _location(directory_fd) != path or not unchanged()):
                return None
            return host
    except (OSError, ValueError, OverflowError, RecursionError, TypeError):
        return None
