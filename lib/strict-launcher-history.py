"""#75 history phase: take the project's lease, reopen the enrolled history and publish
what it was checked against. Once every process of the launch is proven gone, close the lease.

Provisional: not attached. `lib/strict-launcher.py` still has None in its history
slot, and make_history() needs a pins(context) from the host. The open questions are in
docs/strict-protected-bootstrap.md, "History phase".

It only reopens. It never enrolls, clears a lock, or takes an expected value from
the store it is checking. Strict stays unverified.
"""
import json
import os
from pathlib import Path
import re
import runpy
import signal
import sys
import time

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
_LAUNCHER_SECONDS = 10  # How long the release asks the launcher to wait: the most it allows.
_RELEASE_SECONDS = 8.5  # The helper's own limit. The rest is for stopping it and proving its exit.
_CHECK_SECONDS = 5
_INTERRUPTS = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)  # What the launcher handles.
# Refusals known before anything is written. Any other word is an unknown outcome.
_INSPECTED = {
    "no-mount-policy": "prerequisite-unavailable",
    "wrong-mount": "evidence-invalid",
    "unreadable": "evidence-invalid",
    "other-enrollment": "evidence-invalid",
    "other-selection": "evidence-invalid",
    "not-enrolled": "prerequisite-unavailable",
    "not-closed": "evidence-invalid",
    "not-approved": "prerequisite-unavailable",
    "already-approved": "prerequisite-unavailable",
    "codes-used-up": "prerequisite-unavailable",
}
# The refusal's code can't say what to do next, so this phase does.
_ADVICE = {
    "not-approved": b"This project's skeleton is not approved yet. Approve it with the approval-only command first.\n",
    "already-approved": b"This project's skeleton is already approved. Start an ordinary launch.\n",
    "codes-used-up": b"The approval codes for this session are used up. Only a new session can be approved.\n",
}
# Refusals by "open" that hold no lease and leave nothing in doubt.
_NOT_TAKEN = {
    "approval-change-required": "evidence-invalid",  # Someone changed the mount since it was approved.
    "lease-busy": "prerequisite-unavailable",  # Another launcher's lock, or one a crash left. Never retried.
    "lease-evidence-invalid": "evidence-invalid",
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
    """None is the index saying that this is the project's first session."""
    if value is None:
        return True
    if not _exact(value, ("storeParent", "pins")) or not _is_canonical_abs(value["storeParent"]):
        return False
    pins = value["pins"]
    return (_exact(pins, (*_IDS, "generationSequence", "instanceId", "requestSha256")) and _ids(pins)
            and _integer(pins["generationSequence"], 1, 1_000_000)
            and _is_digest(pins["instanceId"]) and _is_digest(pins["requestSha256"])
            and not any(_overlaps(value["storeParent"], place) for place in private))


class _OwnTime:
    """What run_pinned_helper needs of a context, outside the history phase: in a later phase
    or in a release. The launcher doesn't own this child, so it is stopped and proven gone here."""

    class NotAcquired(Exception):
        pass

    def __init__(self, seconds):
        self._until, self._child, self._lost = time.monotonic() + seconds, None, False
        self.gone = False  # Set by finish() while signals are blocked, so nothing can skip it.

    def remaining(self):
        return max(0, self._until - time.monotonic())

    def own_child(self, start, stop, exited, *, lasting):
        # Nothing may interrupt this between the fork and the assignment, or nobody would own
        # the helper. It inherits the blocked signals, but is only ever stopped with SIGKILL.
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            self._lost = True  # Until we can name it. Any other error may have left one running.
            self._child = (start(), stop, exited)
            self._lost = False
        except self.NotAcquired:
            self._lost = False
            raise
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)  # A waiting signal arrives now.
        return self._child[0]

    def finish(self):
        """True only if no helper started or its exit is proven. The answer is also kept in
        `gone` before the mask is restored: a signal that waited may raise as it is."""
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            self.gone = self._proven()
            self._child = None  # The launch keeps this record to the end, but not the helper's pipes.
            return self.gone
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)

    def _proven(self):
        try:
            if not self._child:
                return not self._lost
            process, stop, exited = self._child
            if exited(process) is True:
                return True
            stop(process)
            return exited(process) is True
        except Exception:
            return False


def _advise(text):
    """One write with nothing buffered, so a closed terminal can't change the exit code."""
    if sys.stderr is not None:  # Otherwise 2 may be another file.
        try:
            os.write(2, text)
        except OSError:
            pass


def make_history(pins=None, *, opens="fill", helper=_HELPER):
    """pins(context) returns exactly `selection`, the eight fields reopenSelectedHistory
    takes; `projectIdentity`, the enrolled project directory's path, dev and ino; and
    `enrollmentIndex`, the host's one directory of project enrollment records. The lease is
    taken only if the project's record holds the same selection, identity and store.
    `opens` is the only phase a closed record may be in, fixed by each command's table.
    The release closes the record at the selection it opened. With "skeleton", for the
    approval command, the stop phase replaces that through closeAt(). `helper` is for tests."""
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
        if (not _exact(given, ("selection", "projectIdentity", "enrollmentIndex"))
                or not _valid_selection(given["selection"]) or not _valid_identity(given["projectIdentity"])
                or not _is_canonical_abs(given["enrollmentIndex"])
                or any(_overlaps(given["enrollmentIndex"], place) for place in private)):
            return refuse("evidence-invalid")
        if given["projectIdentity"] != {**directories["projectIdentity"], "path": plan["project"]}:
            return refuse("evidence-invalid")  # Not the directory that was enrolled.
        selection, identity = dict(given["selection"]), dict(given["projectIdentity"])
        index = given["enrollmentIndex"]

        def ask(step, context=context, **more):
            returncode, stdout, _stderr = _run_pinned_helper(
                context, node["path"], node["sha256"], [helper],
                stdin_bytes=json.dumps({"step": step, "plan": plan, "selection": selection,
                                        "projectIdentity": identity, "directory": index, "opens": opens, **more}).encode("utf-8"),
                excluded_roots=(*private, index), allow_self_owned=node.get("allowSelfOwned", False))
            reply = json.loads(stdout) if returncode == 0 else None
            if type(reply) not in (str, dict):
                raise RuntimeError("the history helper failed")
            return reply

        def valid_lease(value):
            return (_exact(value, ("launchId", "selection", "projectIdentity", "storeParent", "savedStop"))
                    and _is_digest(value["launchId"])
                    # Checked for types first: False equals 0 in Python.
                    and _valid_selection(value["selection"]) and value["selection"] == selection
                    and _valid_identity(value["projectIdentity"]) and value["projectIdentity"] == identity
                    and value["storeParent"] == plan["storeParent"]
                    and _valid_stop(value["savedStop"], (*private, index)))

        doubted = []
        # What the release closes at: the last one. The launcher runs no release after a refusal
        # once input has opened, nor after a failed stop. So while only the first one is here,
        # no command can have reached the authority, or stop gave no other state.
        final = [selection]

        def close_at(settled):
            """The approval command's stop phase calls this once, with what the authority proved."""
            if len(final) > 1 or not _valid_selection(settled):
                raise RuntimeError("final selection refused")
            final.append(dict(settled))

        helpers = []  # Every later helper of this launch, kept before it starts.

        def ask_later(step, seconds, lease, **more):
            own_time = _OwnTime(seconds)
            helpers.append(own_time)
            try:
                return ask(step, own_time, lease=lease, **more)
            finally:
                own_time.finish()

        def holds_lease():
            """True only if the project's record holds this launch's lease right now. After any
            other answer, or none, it is never asked again, and the lease is never closed."""
            if doubted:
                return False
            doubted.append(True)  # Also if a deadline interrupts this.
            try:
                held = ask_later("check", _CHECK_SECONDS, opened["lease"]) == "held"
            except Exception:
                return False
            if held:
                doubted.clear()
            return held

        def give_back(lease):
            """The launcher calls this only if every exit is proven and no write is uncertain.
            Any answer but `closed` leaves the record open, or unknown. It is never retried."""
            closed = False
            if not doubted:
                try:
                    closed = ask_later("close", _RELEASE_SECONDS, lease, final=final[-1]) == "closed"
                except Exception:
                    pass
            # False tells the launcher that no helper of this launch is left. Any other answer
            # that isn't True keeps everything older too, and the cleanup is unproven.
            return closed if all(own_time.gone for own_time in helpers) else "unproven"

        try:
            found = ask("inspect")  # Reads only, so a failed run leaves nothing in doubt.
        except _PinnedExecError as error:
            return refuse(error.code)
        if type(found) is str and found in _INSPECTED:
            if found in _ADVICE:
                _advise(_ADVICE[found])
            return refuse(_INSPECTED[found])
        _UNSETTLED.add(root)
        if not _exact(found, ("earlier",)):
            return refuse("store-outcome-unknown")
        if found["earlier"] is not None and _overlaps(node["path"], found["earlier"]):
            _UNSETTLED.discard(root)
            return refuse("evidence-invalid")  # Node must not come from the earlier session's store either.
        try:
            with context.mutation():
                opened = ask("open")
                taken = type(opened) is dict
                if taken:
                    if not _exact(opened, ("lease",)) or not valid_lease(opened["lease"]):
                        raise _Unknown("lease")
                    # Owned before the write counts as done, so it can't be lost in between.
                    context.own(lambda: opened["lease"], give_back, release_seconds=_LAUNCHER_SECONDS)
                elif opened not in _NOT_TAKEN:
                    raise _Unknown(opened)
        except Exception:
            return refuse("store-outcome-unknown")
        _UNSETTLED.discard(root)
        if not taken:
            return refuse(_NOT_TAKEN[opened])

        context.publish({
            "schema": SCHEMA,
            # Later phases must pass on this same object: readiness compares it by identity.
            "enrollment": {
                "authorityInstanceId": selection["authorityInstanceId"],
                "authorityDirectory": os.path.join(root, "authority-v1"),
                "captureDirectory": history["captures"],
                "expectedContext": {name: selection[name] for name in ("projectId", "sessionId")},
            },
            # Copies: the release closes with its own, whatever a later phase does to these.
            "selection": dict(selection),
            "projectIdentity": dict(identity),
            "captures": history["captures"],
            "lease": json.loads(json.dumps(opened["lease"])),
            "enrollmentIndex": index,
            "holdsLease": holds_lease,
            **({} if opens == "fill" else {"closeAt": close_at}),
        })
        return {"phase": "history", "ok": True}

    return adapter


# Default slot: always refuses, because the host gives no pins.
history = make_history()
approval_history = make_history(opens="skeleton")
