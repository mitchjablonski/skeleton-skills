"""#75 readiness phase: check the console and authority before the listener. Not attached.

`lib/strict-launcher.py` still has None in its readiness slot. make_adapter()
needs a select(context) that reads what the earlier phases publish. Those phases
aren't attached yet (docs/strict-enrollment-binding.md, "Readiness phase adapter").

It starts nothing. Only after both reports match may an interactive generation
open terminal input. This says nothing about who is at the terminal.
"""
import json
import os
from pathlib import Path
import runpy
import secrets
import select as _select
import time

_LIB = Path(__file__).resolve().parent
_GENERATION = runpy.run_path(str(_LIB / "strict-protected-generation.py"))
_live_state = runpy.run_path(str(_LIB / "strict-launch-admission.py"))["_live_state"]
_MAX_REPORT = _GENERATION["MAX_REPORT"]
_POLL_SECONDS = 0.05  # How soon a peer's exit is noticed while waiting.
_SEEN_KEYS = ("phase", "revision", "reviewVersion", "captureVersion")
_ENROLLED_KEYS = ("projectId", "sessionId", "reviewRoundId", *_SEEN_KEYS)
_STATE_KEYS = {*_ENROLLED_KEYS, "protocolVersion", "approvedVersion", "approvedCaptureVersion"}
# LaunchAdmission takes sequence 0, then counts up. This report must never admit an agent.
_NOT_FOR_ADMISSION = -1
_NONINTERACTIVE = object()


def _require_peers(generation):
    # Only the owner may reap a worker and complete its group-exit proof.
    for peer in (generation.authority, generation.console):
        if (peer.returncode is not None
                or os.waitid(os.P_PID, peer.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None):
            raise RuntimeError("the authority or console exited")


def _read(reader, generation, context):
    """One JSON object through EOF. Generation's own readers can wait longer than
    this phase has, and don't notice a peer that exits."""
    data = b""
    while True:
        _require_peers(generation)
        left = context.remaining()
        if left <= 0:
            raise TimeoutError("readiness report late")
        if not _select.select([reader], [], [], min(left, _POLL_SECONDS))[0]:
            continue
        chunk = os.read(reader.fileno(), _MAX_REPORT + 1 - len(data))
        data += chunk
        if len(data) > _MAX_REPORT:
            raise ValueError("oversize report")
        if not chunk:
            break
    if not data:
        raise RuntimeError("the console gave no report")
    return json.loads(data.decode("utf-8"), object_pairs_hook=_GENERATION["_unique_object"],
                      parse_constant=_GENERATION["_invalid_constant"])


def _require_state(state, expected):
    if type(state) is dict and state.get("kind") == "rejected":
        raise RuntimeError("the authority gave the console no state")
    if _live_state(state) != expected:
        raise ValueError("unexpected state")


def _observe(generation, expected, context):
    """The initial report, then the answer to a challenge made after it. Both pipes
    are used up, whatever happens."""
    with generation.reader, generation.restart.request as request, generation.restart.reader as reader:
        _require_state(_read(generation.reader, generation, context), expected)
        challenge, requested_at = secrets.token_bytes(32), time.monotonic_ns()
        if request.write(challenge) != len(challenge):
            raise RuntimeError("incomplete readiness request")
        request.close()  # The console answers at end of file.
        reply = _read(reader, generation, context)
        if type(reply) is not dict or set(reply) != {"challenge", "state"} or reply["challenge"] != challenge.hex():
            raise ValueError("not an answer to this challenge")
        _require_state(reply["state"], expected)
        return _GENERATION["Report"](generation, reply["state"], _NOT_FOR_ADMISSION, requested_at)


def make_adapter(select, *, noninteractive=False):
    """select(context) returns exactly enrollment, selection, authority, state and
    generation: the host's enrollment object and the history pin it selected, the
    authority's process and the binding its attachment returned, and the console's
    Generation, staged with both refresh and launch_check. Interactive consoles
    must attach their single-use accept_input() before publishing the generation.
    Only explicit noninteractive rehearsals may omit the gate."""
    def adapter(context):
        def refuse(code):
            return {"phase": context.phase, "ok": False, "code": code}

        chosen = select(context)
        if type(chosen) is not dict or set(chosen) != {"enrollment", "selection", "authority", "state", "generation"}:
            return refuse("evidence-invalid")
        enrollment, selection, state, generation = (
            chosen[name] for name in ("enrollment", "selection", "state", "generation"))
        if (enrollment is None or getattr(generation, "enrollment", None) is not enrollment
                or generation.authority is not chosen["authority"]
                or generation.restart is None or generation.launch is None  # launch is the agent phase's.
                or type(selection) is not dict or type(state) is not dict or set(state) != _STATE_KEYS
                or any(name not in selection or selection[name] != state[name] for name in _ENROLLED_KEYS)):
            return refuse("evidence-invalid")
        # The binding has no admissions. Only a report can show they are live.
        expected = _live_state({**{name: state[name] for name in _SEEN_KEYS}, "admissions": "live"})
        if expected is None:
            return refuse("evidence-invalid")
        accept = getattr(generation, "accept_input", _NONINTERACTIVE)
        if not callable(accept) and not (noninteractive is True and accept is _NONINTERACTIVE):
            return refuse("evidence-invalid")
        try:
            report = _observe(generation, expected, context)
        except (ValueError, RecursionError):
            return refuse("evidence-invalid")
        _require_peers(generation)
        if accept is not _NONINTERACTIVE:
            if context.remaining() <= 0:
                return refuse("deadline-exceeded")
            if context.accept_input(accept) is not True:
                return refuse("step-failed")
            _require_peers(generation)
            if context.remaining() <= 0:
                return refuse("deadline-exceeded")
        context.publish(report)
        return {"phase": context.phase, "ok": True}
    return adapter
