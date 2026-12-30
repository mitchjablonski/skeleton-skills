"""Preflight for the approval command (#75). Not attached.

Runs under `/usr/bin/python3 -I -S` with stdlib only. The approval command starts no
agent, so it has no agent sandbox to check: no X13, isolation or display checks and no
client receipt. An unsandboxed agent outside is the attestation's and the seat check's
concern, not this phase's. What it checks is what its later phases run: the pinned Node
file and the browser file, with the preflight's own checks, loaded from that module.

It publishes `strict-launcher-approval-preflight/v1`, exactly `schema`, `node` and
`browser`. The selectors take this record for the approval command only, and the full
preflight's record for a fill only, so the lighter check never stands before an agent.
The default `approval_preflight` has no host configuration and refuses. Strict stays
unverified.
"""
from pathlib import Path
import runpy

_LIB = Path(__file__).resolve().parent
_PREFLIGHT = runpy.run_path(str(_LIB / "strict-launcher-preflight.py"))

_check_browser = _PREFLIGHT["_check_browser"]
_is_canonical_abs = _PREFLIGHT["_is_canonical_abs"]
_writable_parent = _PREFLIGHT["_writable_parent"]
_open_pinned_executable = _PREFLIGHT["_open_pinned_executable"]
_PinnedExecError = _PREFLIGHT["_PinnedExecError"]
_REFUSAL_CODES = _PREFLIGHT["_REFUSAL_CODES"]
_refuse = _PREFLIGHT["_refuse"]

SCHEMA = "strict-launcher-approval-preflight/v1"


def _pinned_code(err):
    return err.code if err.code in _REFUSAL_CODES else "evidence-invalid"


def _check_node(path, sha256, excluded_roots, allow_self_owned):
    """The full preflight's Node check, in its order, with its helpers. Returns a code or None."""
    if _is_canonical_abs(path) and _writable_parent(path, allow_self_owned):
        return "evidence-invalid"
    pinned = None
    try:
        pinned = _open_pinned_executable(path, sha256, excluded_roots=excluded_roots,
                                         allow_self_owned=allow_self_owned is True)
    except _PinnedExecError as err:
        return _pinned_code(err)
    finally:
        if pinned is not None:
            pinned.close()
    return None


def make_approval_preflight(*, node_path=None, node_sha256=None, browser_path=None, excluded_roots=(),
                            allow_self_owned_node=False, allow_self_owned_browser=False):
    """Build the approval command's preflight adapter from host-owned configuration."""

    def adapter(context):
        if node_path is None or node_sha256 is None or browser_path is None:
            return _refuse("prerequisite-unavailable")
        if type(excluded_roots) not in (tuple, list) or any(not _is_canonical_abs(r) for r in excluded_roots):
            return _refuse("evidence-invalid")
        if type(allow_self_owned_node) is not bool or type(allow_self_owned_browser) is not bool:
            return _refuse("evidence-invalid")
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")
        code = _check_node(node_path, node_sha256, excluded_roots, allow_self_owned_node)
        if code is not None:
            return _refuse(code)
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")
        try:
            browser = _check_browser(browser_path, excluded_roots, allow_self_owned_browser)
        except _PinnedExecError as err:
            return _refuse(_pinned_code(err))
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")
        context.publish({"schema": SCHEMA,
                         "node": {"path": node_path, "sha256": node_sha256, "allowSelfOwned": allow_self_owned_node},
                         "browser": browser})
        return {"phase": "preflight", "ok": True}

    return adapter


# Default unconfigured slot: always refuses at preflight with prerequisite-unavailable.
approval_preflight = make_approval_preflight()
