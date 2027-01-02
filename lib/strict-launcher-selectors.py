"""#75 production selectors for the console, readiness and listener phases. Not attached.

`make_selected(opens)` wraps the three phase adapters. Each one's select reads only what
the earlier phases published. `opens` is the command's fixed phase, the same value its
host passes to make_host (#651): "fill" for the launcher, "skeleton" for the approval
command. Never take it from argv, the environment, a project or a published value.

Readiness is always interactive. Only the approval command gives the listener an
opening, and it always declares that no notes are pending, because no agent runs.
A launcher selection never carries one. Each command takes its own preflight's record
and refuses the other's: the approval command's lighter preflight, which checks no agent
sandbox, never stands before an agent. A missing published value refuses with
prerequisite-unavailable. An extra, absent or wrong-typed field refuses with
evidence-invalid, before the phase starts anything. Strict stays unverified.
"""
from collections import namedtuple
import io
from pathlib import Path
import re
import runpy
import subprocess

_LIB = Path(__file__).resolve().parent
_load = lambda name: runpy.run_path(str(_LIB / f"strict-launcher-{name}.py"))
_CONSOLE, _HISTORY = _load("console"), _load("history")
_make_readiness, _make_listener = _load("readiness")["make_adapter"], _load("listener")["make_adapter"]
_canonical = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))["is_canonical_abs"]
_DIGEST = re.compile(r"[0-9a-f]{64}")
_CAPTURE_PREFIX = 12  # What the page shows: CAPTURE_PREFIX_LENGTH in strict-decision-codes.mjs.

# Exactly what the preflight publishes. The tests take that record from the adapter itself.
_PREFLIGHT = {"schema", "runtimeFingerprintSha256", "runtimeReceipt", "node", "browser", "pins", "seccomp",
              "display", "isolation"}
_NODE = {"path", "sha256", "version", "allowSelfOwned"}
# The approval command's preflight: no receipt, so no version.
_APPROVAL_PREFLIGHT, _APPROVAL_NODE = {"schema", "node", "browser"}, {"path", "sha256", "allowSelfOwned"}
_HISTORY_KEYS = {"schema", "enrollment", "selection", "projectIdentity", "captures",
                 "lease", "enrollmentIndex", "holdsLease"}
_ENROLLMENT = {"authorityInstanceId", "authorityDirectory", "captureDirectory", "expectedContext"}
_AUTHORITY = {"schema", "process", "stage", "binding", "updates", "retire"}
_SELECTED = ("projectId", "sessionId", "reviewRoundId", "phase", "reviewVersion", "captureVersion", "revision")
Selected = namedtuple("Selected", "console readiness listener")


class _Refused(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _require(ok):
    if not ok:
        raise _Refused("evidence-invalid")


def _published(context, phase, keys, schema):
    try:
        value = context.published(phase)
    except KeyError:
        raise _Refused("prerequisite-unavailable") from None
    if value is None:
        raise _Refused("prerequisite-unavailable")
    _require(type(value) is dict and set(value) == keys and value["schema"] == schema)
    return value


def _preflight(context, opens):
    if opens == "fill":
        node = _published(context, "preflight", _PREFLIGHT, "strict-launcher-preflight/v1")["node"]
        _require(type(node) is dict and set(node) == _NODE and type(node["version"]) is str)
    else:
        node = _published(context, "preflight", _APPROVAL_PREFLIGHT, "strict-launcher-approval-preflight/v1")["node"]
        _require(type(node) is dict and set(node) == _APPROVAL_NODE)
    _require(_canonical(node["path"]) and type(node["sha256"]) is str and _DIGEST.fullmatch(node["sha256"]) is not None
             and type(node["allowSelfOwned"]) is bool)
    return node


def _history(context, opens):
    # Only the approval command's history takes the final selection from its stop.
    keys = _HISTORY_KEYS | {"closeAt"} if opens == "skeleton" else _HISTORY_KEYS
    history = _published(context, "history", keys, "strict-launcher-history/v1")
    selection, enrollment = history["selection"], history["enrollment"]
    _require(_HISTORY["_valid_selection"](selection) and selection["phase"] == opens
             and (opens == "fill" or callable(history["closeAt"]))
             and _HISTORY["_valid_identity"](history["projectIdentity"])
             and type(enrollment) is dict and set(enrollment) == _ENROLLMENT
             and enrollment["authorityInstanceId"] == selection["authorityInstanceId"]
             and _canonical(history["captures"]) and enrollment["captureDirectory"] == history["captures"])
    return history


def _reader(value):
    return type(value) is io.FileIO and value.mode == "rb" and not value.closed


def _bound(binding, opens, selection):
    """Whether this is exactly the state that the selection opens. False equals 0 in
    Python, so the two numbers need their own type checks."""
    approved = (None, None) if opens == "skeleton" else (selection["reviewVersion"], selection["captureVersion"])
    return (type(binding) is dict and binding == {
                **{name: selection[name] for name in _SELECTED}, "protocolVersion": 2,
                "approvedVersion": approved[0], "approvedCaptureVersion": approved[1]}
            and type(binding["protocolVersion"]) is int and type(binding["revision"]) is int)


def _authority(context, opens, selection):
    # Only the approval command's authority may publish an opening, and there it must.
    keys = _AUTHORITY | {"approvalPipe"} if opens == "skeleton" else _AUTHORITY
    try:
        value = context.published("authority")
    except KeyError:
        raise _Refused("prerequisite-unavailable") from None
    if opens == "skeleton" and type(value) is dict and set(value) == _AUTHORITY:
        raise _Refused("prerequisite-unavailable")  # No opening was authorized.
    authority = _published(context, "authority", keys, "strict-launcher-authority/v1")
    binding = authority["binding"]
    _require(isinstance(authority["process"], subprocess.Popen) and authority["stage"] is not None
             and callable(authority["retire"]) and _reader(authority["updates"])
             and _bound(binding, opens, selection))
    _require(opens == "fill" or (_reader(authority["approvalPipe"]) and authority["approvalPipe"] is not authority["updates"]))
    return authority


def _generation(context, history, authority):
    try:
        generation = context.published("console")
    except KeyError:
        raise _Refused("prerequisite-unavailable") from None
    if generation is None:
        raise _Refused("prerequisite-unavailable")
    # Each module loads its own copy of the generation class, so compare by name and parts.
    _require(type(generation).__name__ == "Generation" and generation.enrollment is history["enrollment"]
             and generation.authority is authority["process"] and callable(getattr(generation, "accept_input", None)))
    return generation


def _console(opens, terminal=None):
    def choose(context):
        _preflight(context, opens)  # A host made for the other command must refuse before input opens.
        selection = _history(context, opens)["selection"]
        authority = _authority(context, opens, selection)
        factory = _CONSOLE["PrivateTerminal"].open if terminal is None else terminal(
            context, selection["captureVersion"][:_CAPTURE_PREFIX])
        return {"stage": authority["stage"], "terminal": factory}
    return choose


def _readiness(opens):
    def choose(context):
        history = _history(context, opens)
        authority = _authority(context, opens, history["selection"])
        return {"enrollment": history["enrollment"], "selection": history["selection"],
                "authority": authority["process"], "state": authority["binding"],
                "generation": _generation(context, history, authority)}
    return choose


def _listener(opens):
    def choose(context):
        node, history = _preflight(context, opens), _history(context, opens)
        authority = _authority(context, opens, history["selection"])
        chosen = {"node": node, "captures": history["captures"], "state": authority["binding"],
                  "generation": _generation(context, history, authority), "updates": authority["updates"]}
        if opens == "skeleton":
            chosen["approval"] = {"pipe": authority["approvalPipe"], "state": authority["binding"],
                                  "pendingNotes": False, "uncertain": False}
        return chosen
    return choose


def _wrap(make, choose):
    def adapter(context):
        try:
            chosen = choose(context)
        except _Refused as refusal:
            return {"phase": context.phase, "ok": False, "code": refusal.code}
        return make(lambda _context: chosen)(context)
    return adapter


def make_selected(opens, terminal=None):
    """The console, readiness and listener adapters for one command, or None.
    terminal(context, capture) may wait for the person, then returns the factory for their
    own terminal, or None to refuse. Without it the console gets one that nobody can see."""
    if type(opens) is not str or opens not in ("fill", "skeleton") or not (terminal is None or callable(terminal)):
        return None
    return Selected(_wrap(lambda select: _CONSOLE["make_console"](select), _console(opens, terminal)),
                    _wrap(_make_readiness, _readiness(opens)),
                    _wrap(_make_listener, _listener(opens)))
