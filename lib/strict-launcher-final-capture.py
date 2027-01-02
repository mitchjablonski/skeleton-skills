"""The agent host's `retain_capture` for #75. Disabled: no launcher slot uses it.

`make_final_capture(node)` returns `capture(context, exit_proven, stage_fd,
captures, approved, helpers=...)`. `helpers` is the list the launcher already owns: it
holds the worker from its start until its exit is proven. `exit_proven` must be the stop owner's literal True from
`exited(namespace)`: without it nothing runs. The stage is passed only as the
directory descriptor pinned before the agent started.

The result is one of:
- {"outcome": "not-started", "code": ...}: nothing ran.
- {"outcome": "refused", "code": FINAL_...}: the worker refused before the store.
- {"outcome": "failed"}: the worker ended before the store write began.
- {"outcome": "unknown"}: the store write may have begun, or the worker outlasted its kill
  and may still be running. It then stays in `helpers`. Never says nothing was saved.
- {"outcome": "captured", "captureVersion": V}: stored and read back.
For record_finalization, pass on only a captured version; anything else
leaves its retain-capture callback unacknowledged. A signal that arrives meanwhile
is held, and its handler may raise instead of a result. Strict stays unverified.
"""
import json
import math
import os
from pathlib import Path
import runpy
import signal
import stat
import subprocess

_LIB = Path(__file__).resolve().parent
_COPY = runpy.run_path(str(_LIB / "strict-launcher-capture-copy.py"))
_WORKER = str(_LIB / "strict-launcher-final-capture.mjs")
_INTERRUPTS = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)  # What the launcher handles.
_CODES = frozenset(("FINAL_INPUT", "FINAL_APPROVED", "FINAL_MEMBERS", "FINAL_SHAPE", "FINAL_LINK", "FINAL_MODE",
                    "FINAL_CHANGED", "FINAL_LIMIT", "FINAL_CONTENT", "FINAL_UNAVAILABLE"))
_MAX_REPLY = 4096
_canonical, _version, _end, _REAP_SECONDS = (_COPY[name] for name in ("_canonical", "_version", "_end", "_REAP_SECONDS"))


def _line(data):
    """One strict JSON object line, or None."""
    try:
        value = json.loads(data.decode("ascii", "strict"), object_pairs_hook=_COPY["_unique"],
                           parse_constant=_COPY["_no_constant"])
    except ValueError:
        return None
    return value if type(value) is dict else None


def _outcome(data, status):
    if type(data) is not bytes or len(data) > _MAX_REPLY:
        return {"outcome": "unknown"}
    if data.startswith(b"P\n"):
        reply = _line(data[2:]) if data.endswith(b"\n") and data.count(b"\n") == 2 else None
        if (status == 0 and reply is not None and set(reply) == {"captureVersion"}
                and _version(reply["captureVersion"])):
            return {"outcome": "captured", "captureVersion": reply["captureVersion"]}
        return {"outcome": "unknown"}
    if data == b"":
        return {"outcome": "failed"}  # It never reached the store write.
    reply = _line(data) if data.endswith(b"\n") and data.count(b"\n") == 1 else None
    if (status == 23 and reply is not None and set(reply) == {"refused"} and type(reply["refused"]) is str
            and reply["refused"] in _CODES):
        return {"outcome": "refused", "code": reply["refused"]}
    return {"outcome": "failed"}  # No P line, so the store was never written.


def make_final_capture(node, *, worker=_WORKER):
    """`worker` is for tests. None for an invalid node path."""
    if not _canonical(node) or not _canonical(worker):
        return None

    def capture(context, exit_proven, stage_fd, captures, approved, *, helpers):
        if exit_proven is not True:
            return {"outcome": "not-started", "code": "stop-unproven"}
        seconds = context.remaining()
        if (type(stage_fd) is not int or stage_fd < 3 or not _canonical(captures) or not _version(approved)
                or type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds <= 0):
            return {"outcome": "not-started", "code": "evidence-invalid"}
        try:
            if not stat.S_ISDIR(os.fstat(stage_fd).st_mode):
                return {"outcome": "not-started", "code": "evidence-invalid"}
        except OSError:
            return {"outcome": "not-started", "code": "evidence-invalid"}
        # Owned from fork to reap. Interruptions wait: for the start, the phase's time, and
        # after a kill up to _REAP_SECONDS each for the worker's end and for its last words.
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            try:
                child = subprocess.Popen([node, worker, captures, approved, str(stage_fd)],
                                         stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, env={}, cwd="/", pass_fds=(stage_fd,))
            except OSError:
                return {"outcome": "not-started", "code": "step-failed"}
            helpers.append(child)
            data, outlasted = None, False  # Without data the outcome is unknown.
            try:
                data, _ = child.communicate(timeout=seconds)
            except subprocess.TimeoutExpired:
                outlasted = not _end(child)  # Then what it wrote so far proves nothing.
                if not outlasted:
                    try:  # Whatever it wrote before the kill, including P.
                        data, _ = child.communicate(timeout=_REAP_SECONDS)
                    except subprocess.TimeoutExpired:
                        pass  # Something else holds its pipe open.
            finally:
                if child.returncode is None and not outlasted:
                    _end(child)
                child.stdout.close()
                if child.returncode is not None:
                    helpers.remove(child)
            return _outcome(data, child.returncode)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)  # A waiting signal arrives now.

    return capture
