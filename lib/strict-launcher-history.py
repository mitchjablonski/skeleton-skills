"""#75 history phase: reopen the enrolled history and publish what it was checked against.

Provisional: not attached. `lib/strict-launcher.py` still has None in its history
slot. make_history() needs a pins(context) from the host, because the enrollment
pin and the enrolled project's identity have no storage yet. The open questions
are in docs/strict-protected-bootstrap.md, "History phase".

It only reopens. It never enrolls, clears a lock, or takes an expected value from
the store it is checking. Strict stays unverified.
"""
import json
import os
from pathlib import Path
import re
import runpy

_LIB = Path(__file__).resolve().parent
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))
_run_pinned_helper = _EXEC["run_pinned_helper"]
_PinnedExecError = _EXEC["PinnedExecError"]
_is_canonical_abs = _EXEC["is_canonical_abs"]
_is_digest = _EXEC["is_digest"]
_overlaps = _EXEC["overlaps"]

SCHEMA = "strict-launcher-history/v1"
_HELPER = str(_LIB / "strict-launcher-history-helper.mjs")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,255}")
_IDS = ("projectId", "sessionId", "reviewRoundId")
_DIGESTS = ("reviewVersion", "captureVersion", "authorityInstanceId")
_MAX_INT = 2 ** 53 - 1
# Refusals known before anything is written. Any other word is an unknown outcome.
_INSPECTED = {
    "no-mount-policy": "prerequisite-unavailable",
    "wrong-mount": "evidence-invalid",
    "unreadable": "evidence-invalid",
    "other-enrollment": "evidence-invalid",
    "other-selection": "evidence-invalid",
}
# History roots with an unknown outcome in this process. Nothing removes one except
# the same call finishing. A later good read can't show that an earlier write landed.
_UNSETTLED = set()


class _Unknown(Exception):
    """The store may have been written, or storage failed."""


def _exact(value, keys):
    return type(value) is dict and set(value) == set(keys)


def _integer(value, low, high=_MAX_INT):
    return type(value) is int and low <= value <= high


def _ids(value):
    return all(type(value[name]) is str and _ID.fullmatch(value[name]) for name in _IDS)


def _valid_selection(value):
    return (_exact(value, (*_IDS, *_DIGESTS, "revision", "phase")) and _ids(value)
            and all(_is_digest(value[name]) for name in _DIGESTS)
            and _integer(value["revision"], 0) and value["phase"] in ("skeleton", "fill"))


def _valid_identity(value):
    return (_exact(value, ("path", "dev", "ino")) and _is_canonical_abs(value["path"])
            and _integer(value["dev"], 0, 2 ** 64) and _integer(value["ino"], 1, 2 ** 64))


def _valid_stop(value, private):
    """None is the host saying that no earlier session has a saved stop request."""
    if value is None:
        return True
    if not _exact(value, ("storeParent", "pins")) or not _is_canonical_abs(value["storeParent"]):
        return False
    pins = value["pins"]
    return (_exact(pins, (*_IDS, "generationSequence", "instanceId", "requestSha256")) and _ids(pins)
            and _integer(pins["generationSequence"], 1, 1_000_000)
            and _is_digest(pins["instanceId"]) and _is_digest(pins["requestSha256"])
            and not any(_overlaps(value["storeParent"], place) for place in private))


def make_history(pins=None, *, helper=_HELPER):
    """pins(context) returns exactly `selection`, the eight fields reopenSelectedHistory
    takes; `projectIdentity`, the enrolled project directory's path, dev and ino; and
    `savedStop`, None or an earlier session's storeParent and stop pins. The host
    keeps all three outside the stores. `helper` is for tests."""
    def adapter(context):
        def refuse(code):
            return {"phase": "history", "ok": False, "code": code}

        try:
            node = context.published("preflight")["node"]
            directories = context.published("directories")
        except KeyError:
            return refuse("prerequisite-unavailable")
        plan, history = directories["storePlan"], directories["history"]
        if history["firstEnrollment"]:
            # Nothing enrolls yet, and a restart may only ever reopen.
            return refuse("prerequisite-unavailable" if context.reopen_proof() is None else "evidence-invalid")
        root = os.path.join(plan["storeParent"], "history-v1")
        if history["root"] != root or history["captures"] != os.path.join(root, "captures-v1"):
            return refuse("evidence-invalid")
        if root in _UNSETTLED:
            return refuse("store-outcome-unknown")

        if pins is None:
            return refuse("prerequisite-unavailable")
        given = pins(context)
        private = (plan["storeParent"], plan["project"], plan["scratch"], directories["privatePath"])
        if (not _exact(given, ("selection", "projectIdentity", "savedStop"))
                or not _valid_selection(given["selection"]) or not _valid_identity(given["projectIdentity"])
                or not _valid_stop(given["savedStop"], private)):
            return refuse("evidence-invalid")
        if given["projectIdentity"] != {**directories["projectIdentity"], "path": plan["project"]}:
            return refuse("evidence-invalid")  # Not the directory that was enrolled.
        selection, stop = dict(given["selection"]), given["savedStop"]

        def ask(step):
            returncode, stdout, _stderr = _run_pinned_helper(
                context, node["path"], node["sha256"], [helper],
                stdin_bytes=json.dumps({"step": step, "plan": plan, "selection": selection,
                                        "savedStop": stop}).encode("utf-8"),
                excluded_roots=(*private, *([stop["storeParent"]] if stop else [])),
                allow_self_owned=node.get("allowSelfOwned", False))
            word = json.loads(stdout) if returncode == 0 else None
            if type(word) is not str:
                raise RuntimeError("the history helper failed")
            return word

        try:
            found = ask("inspect")  # Reads only, so a failed run leaves nothing in doubt.
        except _PinnedExecError as error:
            return refuse(error.code)
        if found in _INSPECTED:
            return refuse(_INSPECTED[found])
        _UNSETTLED.add(root)
        if found != "ready":
            return refuse("store-outcome-unknown")
        try:
            with context.mutation():
                opened = ask("open")
                if opened not in ("history-checked", "approval-change-required"):
                    raise _Unknown(opened)
        except Exception:
            return refuse("store-outcome-unknown")
        _UNSETTLED.discard(root)
        if opened != "history-checked":
            return refuse("evidence-invalid")  # Someone changed the mount since it was approved.

        context.publish({
            "schema": SCHEMA,
            # Later phases must pass on this same object: readiness compares it by identity.
            "enrollment": {
                "authorityInstanceId": selection["authorityInstanceId"],
                "authorityDirectory": os.path.join(root, "authority-v1"),
                "captureDirectory": history["captures"],
                "expectedContext": {name: selection[name] for name in ("projectId", "sessionId")},
            },
            "selection": selection,
            "projectIdentity": dict(given["projectIdentity"]),
            "captures": history["captures"],
        })
        return {"phase": "history", "ok": True}

    return adapter


# Default slot: always refuses, because the host gives no pins.
history = make_history()
