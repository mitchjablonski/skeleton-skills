"""The agent host's `materialize` for #75. Disabled: no launcher slot uses it.

Copies the approved stored capture into the fresh stage through the fixed
Node worker beside this file. Nothing comes from the project, argv or env.
strictState stays unverified.
"""
import json
import math
import os
from pathlib import Path, PosixPath
import signal
import subprocess

_WORKER = str(Path(__file__).resolve().parent / "strict-launcher-capture-copy.mjs")
_INTERRUPTS = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)  # What the launcher handles.
_REAP_SECONDS = 2.0  # After a SIGKILL. A worker stuck in the kernel, on a hung disk say, may outlast it.
_REFUSED = 23
_MAX_REPLY = 1024 * 1024


def _canonical(value):
    return (type(value) is str and value.startswith("/") and len(value) > 1 and not value.endswith("/")
            and not any(ord(c) < 32 or ord(c) == 127 or 0xd800 <= ord(c) <= 0xdfff for c in value)
            and os.path.normpath(value) == value)


def _version(value):
    return type(value) is str and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def _unique(pairs):
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError("duplicate key")
    return dict(pairs)


def _no_constant(name):
    raise ValueError(name)


def _manifest(data):
    """The worker's reply as tuples of path and mode, or None."""
    if type(data) is not bytes or not 0 < len(data) <= _MAX_REPLY or not data.endswith(b"\n"):
        return None
    try:
        reply = json.loads(data.decode("utf-8", "strict"), object_pairs_hook=_unique, parse_constant=_no_constant)
    except ValueError:
        return None
    if type(reply) is not dict or set(reply) != {"manifest"} or type(reply["manifest"]) is not list:
        return None
    entries = reply["manifest"]
    if not 1 <= len(entries) <= 256:
        return None
    manifest = []
    for entry in entries:
        if (type(entry) is not list or len(entry) != 2 or type(entry[0]) is not str
                or type(entry[1]) is not str or entry[1] not in ("whole", "fenced")):
            return None
        manifest.append((entry[0], entry[1]))
    if len({path for path, _ in manifest}) != len(manifest):
        return None
    return tuple(manifest)


def _end(child):
    """Kill and reap within a fixed time. False if it still hasn't ended."""
    child.kill()  # It inherited the blocked signals, so only SIGKILL.
    try:
        child.wait(_REAP_SECONDS)
    except subprocess.TimeoutExpired:
        return False
    return True


def make_materialize(node):
    """Return materialize(context, captures, review, capture, path, helpers=...), or None
    for an invalid node path. The result is the manifest, or None on any refusal. A
    refused stage keeps whatever was written. Never reuse it. `helpers` is the list the
    launcher already owns: it holds the worker from its start until its exit is proven.
    """
    if not _canonical(node):
        return None

    def materialize(context, captures, review, capture, path, *, helpers):
        stage = str(path) if type(path) is PosixPath else path
        seconds = context.remaining()
        if (not _canonical(captures) or not _canonical(stage) or not _version(review) or not _version(capture)
                or type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds <= 0):
            return None
        # The worker is owned from fork to reap. Interruptions wait until then: for the
        # start, the phase's remaining time and _REAP_SECONDS. A worker that outlasts a
        # SIGKILL may still write to the stage, so the answer is the same refusal, and it
        # stays in `helpers`.
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            try:
                child = subprocess.Popen(
                    [node, _WORKER, captures, stage, review, capture, f"{seconds:.3f}"],
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    env={}, cwd="/", close_fds=True)
            except OSError:
                return None
            helpers.append(child)
            try:
                data, _ = child.communicate(timeout=seconds)
            except subprocess.TimeoutExpired:
                return None
            finally:
                if child.returncode is None:
                    _end(child)
                if child.stdout is not None:
                    child.stdout.close()
                if child.returncode is not None:
                    helpers.remove(child)
            if type(child.returncode) is not int or child.returncode != 0:
                return None
            return _manifest(data)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)  # A waiting signal arrives now.

    return materialize
