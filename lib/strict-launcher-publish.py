"""#75 publish adapter (sts-rvsyl R2). Not attached: no launcher phase calls it yet.

`make_publish()` returns `publish(context, finalization, output_directory,
publication_directory)`. It runs strict-launcher-publish-helper.mjs once through the
pinned Node from preflight, with one JSON request on stdin, an empty environment,
cwd=/ and the phase's remaining time. The durable call sits inside context.mutation(),
so it belongs in a store phase. R4 decides which one.

Everything in the request comes from what preflight and history published, the
finalizing stop's receipt and the two host directories. Where the finished work goes,
and whether or when it is published, is the host's decision: nothing here picks a
directory. Without a finalizing stop's receipt it refuses, so an ordinary stop never
publishes. The publication id is derived from pinned state, and the request id from the
request itself, so a retry after a crash sends the identical request and saves no file of
its own. The caller can't choose either id.

The result is one of:
- {"outcome": "not-started", "code": ...}: nothing ran. Nothing was written.
- {"outcome": "refused", "word": "invalid", "request-mismatch" or "not-final"}: the helper
  refused before its first write.
- {"outcome": "published", "published": pointer, "previous": pointer or None}: this
  request completed and the pointer is its publication. An exact retry gets the same answer
  even after a later publication, so it doesn't say what `current` names now. Resolve that
  separately.
Anything else leaves context.mutation() by raising Unsettled, so the launcher reports
store-outcome-unknown. Its `outcome` is {"outcome": "refused", "word": ...} for any other
helper word, where files may remain, or {"outcome": "unknown"} for a timeout, a kill or a
reply that isn't exactly the helper's. Either way, settle it by sending the identical
request again. Neither says that nothing was saved.
Linux only. Strict stays unverified.
"""
import hashlib
import json
from pathlib import Path
import runpy
import signal

_LIB = Path(__file__).resolve().parent
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))
_HISTORY = runpy.run_path(str(_LIB / "strict-launcher-history.py"))
_HELPER = str(_LIB / "strict-launcher-publish-helper.mjs")
_INTERRUPTS = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)  # What the launcher handles.
_WORDS = frozenset(("invalid", "request-mismatch", "publication-refused", "not-final", "authority-refused",
                    "output-refused", "unsettled", "locked", "storage-error"))
_BEFORE_WRITE = frozenset(("invalid", "request-mismatch", "not-final"))  # The helper returns these before its first write.
_RECEIPT = {"stopDirectory", "generationSequence", "captureChain", "fills", "coveragePolicyVersion"}
_POINTER = {"projectId", "publicationId", "sequence", "outputVersion"}
_CONTEXT = ("projectId", "sessionId", "reviewRoundId")
_MAX_REPLY = 64 * 1024
_canonical = _EXEC["is_canonical_abs"]
_digest = _EXEC["is_digest"]


def _count(value):
    return type(value) is int and value >= 1


def _id(value):
    return (type(value) is str and 0 < len(value) <= 256 and value[0].isascii() and value[0].isalnum()
            and all(c.isascii() and (c.isalnum() or c in "._:-") for c in value))


def publication_id(selection, generation):
    """The publication id for one generation of one pinned selection."""
    pinned = {**{name: selection[name] for name in (*_CONTEXT, "authorityInstanceId")}, "generationSequence": generation}
    text = json.dumps({"purpose": "skeleton/publication/v1", **pinned}, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return "publication:" + hashlib.sha256(text.encode("ascii")).hexdigest()


def request_id(request):
    """The id the helper requires: a digest of the request except its directories.

    The encoding is described in strict-publish-request.mjs. Both must match the vector in
    test/fixtures/strict-publish-request-vector.json.
    """
    chain, fills = request["captureChain"], request["fills"]
    fields = [
        "skel/strict-publish-request/v1",
        request["context"]["projectId"],
        request["context"]["sessionId"],
        request["context"]["reviewRoundId"],
        str(request["generationSequence"]),
        str(len(chain)), *chain,
        str(len(fills)), *(text for fill in fills for text in (fill["path"], fill["fenceId"])),
        request["coveragePolicyVersion"],
        request["publicationId"],
    ]
    digest = hashlib.sha256()
    for field in fields:
        data = field.encode("utf-8", "strict")  # A lone surrogate raises.
        digest.update(len(data).to_bytes(4, "big") + data)
    return "publish-request:" + digest.hexdigest()


def _text(value):
    """Non-empty text that has a UTF-8 form."""
    if type(value) is not str or not value:
        return False
    try:
        value.encode("utf-8", "strict")
    except UnicodeEncodeError:
        return False
    return True


def _receipt(value, selection):
    """The finalizing stop's evidence for the request, or None."""
    if type(value) is not dict or set(value) != _RECEIPT:
        return None
    chain, fills = value["captureChain"], value["fills"]
    if (not _canonical(value["stopDirectory"]) or not _count(value["generationSequence"])
            or not _digest(value["coveragePolicyVersion"]) or type(chain) is not list or not 2 <= len(chain) <= 65
            or not all(_digest(version) for version in chain) or chain[0] != selection["captureVersion"]
            or type(fills) is not list or len(fills) != len(chain) - 1):
        return None
    for fill in fills:
        if (type(fill) is not dict or set(fill) != {"path", "fenceId"}
                or not _text(fill["path"]) or not _text(fill["fenceId"])):
            return None
    return value


class Unsettled(Exception):
    """The store may have changed. `outcome` says what the helper showed, if anything."""

    def __init__(self, outcome):
        super().__init__(outcome.get("word", "unknown"))
        self.outcome = outcome


def _unique(pairs):
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError("duplicate key")
    return dict(pairs)


def _no_constant(name):
    raise ValueError(name)


def _pointer(value, project):
    return (type(value) is dict and set(value) == _POINTER and value["projectId"] == project
            and _id(value["publicationId"]) and _count(value["sequence"]) and _digest(value["outputVersion"]))


def _reply(data, request):
    """The outcome a reply proves. Only an exact one proves anything."""
    if type(data) is not bytes or not 0 < len(data) <= _MAX_REPLY:
        return {"outcome": "unknown"}
    try:
        reply = json.loads(data.decode("utf-8", "strict"), object_pairs_hook=_unique, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        return {"outcome": "unknown"}
    if type(reply) is str and reply in _WORDS:
        return {"outcome": "refused", "word": reply}
    if type(reply) is not dict or set(reply) != {"published", "previous"}:
        return {"outcome": "unknown"}
    pointer, previous = reply["published"], reply["previous"]
    project = request["context"]["projectId"]
    if (not _pointer(pointer, project) or pointer["publicationId"] != request["publicationId"]
            or not (previous is None or (_pointer(previous, project) and previous["publicationId"] != pointer["publicationId"]))
            or pointer["sequence"] != (1 if previous is None else previous["sequence"] + 1)):
        return {"outcome": "unknown"}
    return {"outcome": "published", "published": pointer, "previous": previous}


def make_publish(*, helper=_HELPER):
    """`helper` is for tests."""
    def publish(context, finalization, output_directory, publication_directory):
        def refuse(code):
            return {"outcome": "not-started", "code": code}
        try:
            node, history = context.published("preflight")["node"], context.published("history")
        except KeyError:
            return refuse("prerequisite-unavailable")
        if finalization is None:
            return refuse("prerequisite-unavailable")  # Only a finalizing stop leaves a receipt.
        selection, enrollment = history["selection"], history["enrollment"]
        if not _HISTORY["_valid_selection"](selection) or selection["phase"] != "fill":
            return refuse("evidence-invalid")  # A skeleton approval never publishes.
        receipt = _receipt(finalization, selection)
        if receipt is None:
            return refuse("evidence-invalid")
        roots = (enrollment["authorityDirectory"], enrollment["captureDirectory"], receipt["stopDirectory"],
                 output_directory, publication_directory)
        if not all(_canonical(root) for root in roots) or len(set(roots)) != len(roots):
            return refuse("evidence-invalid")
        request = {"step": "publish", "authorityDirectory": roots[0], "captureDirectory": roots[1],
                   "stopDirectory": roots[2], "outputDirectory": roots[3], "publicationDirectory": roots[4],
                   "context": {name: selection[name] for name in _CONTEXT},
                   "generationSequence": receipt["generationSequence"], "captureChain": list(receipt["captureChain"]),
                   "fills": [dict(fill) for fill in receipt["fills"]],
                   "coveragePolicyVersion": receipt["coveragePolicyVersion"],
                   "publicationId": publication_id(selection, receipt["generationSequence"])}
        request["requestId"] = request_id(request)
        allow = node.get("allowSelfOwned", False)
        try:  # Before anything runs: the same Node file preflight saw.
            _EXEC["open_pinned_executable"](node["path"], node["sha256"], excluded_roots=roots,
                                            allow_self_owned=allow).close()
        except _EXEC["PinnedExecError"] as error:
            return refuse(error.code if error.code in ("prerequisite-unavailable", "deadline-exceeded")
                          else "evidence-invalid")
        if context.remaining() <= 0:
            return refuse("deadline-exceeded")

        data = None
        with context.mutation():
            # Interruptions wait until the helper is reaped, bounded by the phase's time.
            before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
            try:
                signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
                returncode, data, _stderr = _EXEC["run_pinned_helper"](
                    context, node["path"], node["sha256"], [helper], stdin_bytes=json.dumps(request).encode("utf-8"),
                    excluded_roots=roots, allow_self_owned=allow)
                if returncode != 0:
                    data = None
            except Exception:
                data = None  # Started or not, its outcome is unknown.
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, before)  # A waiting signal arrives now.
            outcome = _reply(data, request)
            if outcome["outcome"] != "published" and outcome.get("word") not in _BEFORE_WRITE:
                raise Unsettled(outcome)  # Never leave a possible write as if it were settled.
        return outcome

    return publish
