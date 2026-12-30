"""Bind one operator selection to the #75 launcher factories. No slots are attached.

Trusted host code supplies the configuration, the independent receipt fingerprint,
the command's phase and the four observers. No discovery from argv, env, a project,
the history being checked or a previous observation. This does not enroll a project.
"""
from collections import namedtuple
from itertools import combinations
import os
from pathlib import Path
import runpy
import stat

_LIB = Path(__file__).resolve().parent
_HISTORY = runpy.run_path(str(_LIB / "strict-launcher-history.py"))
_make_preflight = runpy.run_path(str(_LIB / "strict-launcher-preflight.py"))["make_preflight"]
_make_directories = runpy.run_path(str(_LIB / "strict-launcher-directories.py"))["make_directories"]
_canonical_receipt = runpy.run_path(str(_LIB / "strict-runtime-policy.py"))["canonical_receipt"]
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))
_canonical = _EXEC["is_canonical_abs"]
_overlaps = _EXEC["overlaps"]
_safe_ancestors = _EXEC["safe_ancestors"]
_ROOTS = ("storeParent", "scratchParent", "privateParent", "enrollmentIndex")
_KEYS = {*_ROOTS, "nodePath", "browserPath", "runtimeReceipt", "selection", "projectIdentity"}
Host = namedtuple("Host", "preflight directories pins")


def _path(value):
    return _canonical(value) and not any(ord(c) < 32 or 0xd800 <= ord(c) <= 0xdfff for c in value)


def _current(roots, identity):
    """Early refusal only. Each phase still verifies the resources it actually uses."""
    try:
        for root in roots:
            info = os.lstat(root)
            if not stat.S_ISDIR(info.st_mode) or os.path.realpath(root, strict=True) != root:
                return False
            if root == identity["path"]:
                if (info.st_dev, info.st_ino) != (identity["dev"], identity["ino"]):
                    return False
            elif (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700
                  or not _safe_ancestors(root)):
                return False
    except OSError:
        return False
    return True


def make_host(config, *, fingerprint, opens, observe_runtime, observe_seccomp, observe_isolation, observe_display):
    """Return the three bindings, or None for invalid configuration. The caller must
    refuse a missing binding. Pass pins to the enrollment-index version of make_history.
    Build again from trusted inputs for each invocation, including a change of phase.
    """
    if (type(config) is not dict or set(config) != _KEYS
            or not all(callable(f) for f in (observe_runtime, observe_seccomp, observe_isolation, observe_display))
            or not _HISTORY["_valid_identity"](config["projectIdentity"])
            or not _HISTORY["_valid_selection"](config["selection"])
            or opens not in ("skeleton", "fill") or config["selection"]["phase"] != opens):
        return None
    identity, selection = dict(config["projectIdentity"]), dict(config["selection"])
    project = identity["path"]
    store, scratch, private, index = (config[key] for key in _ROOTS)
    node, browser = config["nodePath"], config["browserPath"]
    # The directories phase permits one common parent for both kinds of fresh child.
    roots = (project, store, scratch, index) + (() if private == scratch else (private,))
    if (not all(_path(p) for p in (*roots, node, browser))
            or any(_overlaps(a, b) for a, b in combinations(roots, 2))
            or any(_overlaps(p, root) for p in (node, browser) for root in roots)):
        return None

    receipt = _canonical_receipt(config["runtimeReceipt"])
    if (receipt is None or receipt["descriptor"]["client_role"] != "pinned-cli"
            or type(fingerprint) is not str or receipt["fingerprint_sha256"] != fingerprint):
        return None
    check = _make_preflight(
        expected_receipt=receipt, required_role="pinned-cli", observe_runtime=observe_runtime,
        observe_seccomp=observe_seccomp, observe_isolation=observe_isolation, observe_display=observe_display,
        node_path=node, browser_path=browser, excluded_roots=roots)
    directories = _make_directories(
        project=project, store_parent=store, scratch_parent=scratch, private_parent=private)

    def preflight(context):
        if not _current(roots, identity):
            return {"phase": "preflight", "ok": False, "code": "evidence-invalid"}
        return check(context)

    def pins(context):
        return {"selection": dict(selection), "projectIdentity": dict(identity), "enrollmentIndex": index}

    return Host(preflight, directories, pins)
