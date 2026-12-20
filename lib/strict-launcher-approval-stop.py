"""#75 stop phase of the approval-only command: settle the authority, with no agent to stop.

Not attached. It retires the authority and publishes the state the history lease may be
closed with. It proves no other exit: the launcher's teardown does that next. See
docs/strict-protected-bootstrap.md, "Stopping an approval".
"""
from pathlib import Path
import runpy

_LIB = Path(__file__).resolve().parent
_valid_selection = runpy.run_path(str(_LIB / "strict-launcher-history.py"))["_valid_selection"]

SCHEMA, _RETIREMENT = "strict-launcher-approval-stop/v1", "strict-launcher-authority-retirement/v1"
_FIXED = ("projectId", "sessionId", "reviewRoundId", "authorityInstanceId")


def _state(binding, instance):
    """The selection that a binding names, or None unless all ten fields agree with it."""
    if type(binding) is not dict:
        return None
    approved = {name: binding.get(name) for name in ("approvedVersion", "approvedCaptureVersion")}
    selection = {name: value for name, value in binding.items() if name not in (*approved, "protocolVersion")}
    selection["authorityInstanceId"] = instance
    if (set(binding) != {*selection, *approved, "protocolVersion"} - {"authorityInstanceId"}
            or type(binding["protocolVersion"]) is not int or binding["protocolVersion"] != 2
            or not _valid_selection(selection)):
        return None
    fill = selection["phase"] == "fill"
    expected = (selection["reviewVersion"], selection["captureVersion"]) if fill else (None, None)
    return selection if tuple(approved.values()) == expected else None


def _follows(final, first):
    """Only an approval or a recapture can lie between them, and both raise the revision."""
    return final == first or (final["revision"] > first["revision"]
                              and all(final[name] == first[name] for name in _FIXED))


def stop(context):
    try:
        history, authority = context.published("history"), context.published("authority")
        first, close_at = history["selection"], history["closeAt"]
    except KeyError:
        return {"phase": "stop", "ok": False, "code": "prerequisite-unavailable"}
    if (not _valid_selection(first) or first["phase"] != "skeleton"
            or _state(authority["binding"], first["authorityInstanceId"]) != first):
        return {"phase": "stop", "ok": False, "code": "evidence-invalid"}
    # A command may still be committing. Until the authority proves what landed, any way
    # out of here leaves the outcome unknown.
    with context.mutation():
        proof = authority["retire"](context.remaining())
        returncode = authority["process"].returncode  # Read only. Its owner reaps it.
        if (type(proof) is not dict or set(proof) != {"schema", "settled", "binding", "code"}
                or proof["schema"] != _RETIREMENT or proof["settled"] is not True or proof["code"] is not None
                or type(returncode) is not int or returncode != 0):
            raise RuntimeError("unsettled history")
        final = _state(proof["binding"], first["authorityInstanceId"])
        if final is None or not _follows(final, first):
            raise RuntimeError("another history")
    context.publish({"schema": SCHEMA, "selection": final})
    close_at(final)  # The release does it, and only once every exit is proven.
    return {"phase": "stop", "ok": True}
