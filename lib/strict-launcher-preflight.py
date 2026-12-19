"""Preflight launcher phase adapter (#75, sts-eezz, X13).

Runs under `/usr/bin/python3 -I -S` with stdlib only. Default export
`preflight` has no host configuration bound, so it refuses at `preflight`
with `prerequisite-unavailable` and `cleanup: "not-started"`.

Publishes `strict-launcher-preflight/v1` only after X13 seccomp evaluation,
runtime receipt selection against a fresh observation, and SHA-256 pinning
of the Node binary all succeed. Strict remains unverified.
"""
import errno
import hashlib
import os
from pathlib import Path
import runpy
import stat

_LIB = Path(__file__).resolve().parent
_SECCOMP = runpy.run_path(str(_LIB / "strict-desktop-seccomp.py"))
_RUNTIME = runpy.run_path(str(_LIB / "strict-runtime-policy.py"))
_evaluate_x13 = _SECCOMP["evaluate_x13_preflight"]
_PROGRAM_SHA256 = _SECCOMP["EXPECTED_PROGRAM_SHA256"]
_parse_runtime_selection = _RUNTIME["parse_runtime_selection"]
_select_runtime = _RUNTIME["select_runtime"]
_canonical_receipt = _RUNTIME["canonical_receipt"]
_PIN_FIELDS = _RUNTIME["PIN_FIELDS"]

_REFUSAL_CODES = ("prerequisite-unavailable", "evidence-invalid", "step-failed", "deadline-exceeded")
SCHEMA = "strict-launcher-preflight/v1"
_HASH_CHUNK = 1024 * 1024


def _refuse(code):
    return {"phase": "preflight", "ok": False, "code": code}


def _is_digest(value):
    return type(value) is str and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def _is_canonical_abs(value):
    return (
        type(value) is str
        and bool(value)
        and value.startswith("/")
        and value != "/"
        and "\x00" not in value
        and ".." not in value.split("/")
        and os.path.normpath(value) == value
    )


def _verify_pinned_node(node_path, expected_sha256):
    if not _is_canonical_abs(node_path) or not _is_digest(expected_sha256):
        return "evidence-invalid"
    if node_path == "/mnt" or node_path.startswith("/mnt/"):
        return "evidence-invalid"
    fd = None
    try:
        fd = os.open(node_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid not in (0, os.geteuid())
            or (info.st_mode & 0o022) != 0
            or info.st_size <= 0
        ):
            return "evidence-invalid"
        digest = hashlib.sha256()
        while True:
            chunk = os.read(fd, _HASH_CHUNK)
            if not chunk:
                break
            digest.update(chunk)
        if digest.hexdigest() != expected_sha256:
            return "evidence-invalid"
        return None
    except FileNotFoundError:
        return "prerequisite-unavailable"
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            return "evidence-invalid"
        return "prerequisite-unavailable"
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def _fail_unproven():
    raise RuntimeError("runtime observation cleanup unproven")


def make_preflight(
    *,
    expected_receipt=None,
    required_role="pinned-cli",
    observe_runtime=None,
    observe_seccomp=None,
    node_path=None,
):
    """Build a preflight phase adapter from host-owned configuration and observers."""

    def adapter(context):
        if (
            expected_receipt is None
            or node_path is None
            or not callable(observe_runtime)
            or not callable(observe_seccomp)
        ):
            return _refuse("prerequisite-unavailable")
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # 1. X13 seccomp observation and fail-closed decision.
        try:
            seccomp_obs = observe_seccomp(context)
        except TimeoutError:
            return _refuse("deadline-exceeded")
        except Exception:
            return _refuse("step-failed")
        x13 = _evaluate_x13(seccomp_obs)
        if type(x13) is not dict or x13.get("ok") is not True:
            code = x13.get("code") if type(x13) is dict else None
            return _refuse(code if code in _REFUSAL_CODES else "evidence-invalid")
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # 2. Runtime receipt selection against a fresh observation.
        if type(expected_receipt) is bytes:
            selected_input = _parse_runtime_selection(expected_receipt, required_role=required_role)
            if selected_input is None:
                return _refuse("evidence-invalid")
        else:
            selected_input = expected_receipt

        timed_out = False

        def wrapped_observe(pins):
            nonlocal timed_out
            try:
                return observe_runtime(pins, context)
            except TimeoutError:
                timed_out = True
                raise

        rt = _select_runtime(selected_input, wrapped_observe, required_role=required_role)
        if timed_out:
            return _refuse("deadline-exceeded")
        if type(rt) is not dict or rt.get("kind") != "runtime-selected":
            code = rt.get("code") if type(rt) is dict else None
            if code == "runtime-observation-cleanup-unproven":
                # Poison teardown cleanup state to "unproven" without catching BaseException.
                context.own_child(_fail_unproven, lambda _h: None, lambda _h: False, lasting=False)
                return _refuse("step-failed")
            if code == "runtime-observation-unavailable":
                return _refuse("prerequisite-unavailable")
            return _refuse("evidence-invalid")

        receipt = _canonical_receipt(selected_input)
        if receipt is None:
            return _refuse("evidence-invalid")
        desc = receipt["descriptor"]

        # 3. Verify the pinned Node binary before any downstream phase runs it.
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")
        node_err = _verify_pinned_node(node_path, desc["node_sha256"])
        if node_err is not None:
            return _refuse(node_err)

        context.publish({
            "schema": SCHEMA,
            "runtimeFingerprintSha256": receipt["fingerprint_sha256"],
            "runtimeReceipt": receipt,
            "node": {
                "path": node_path,
                "sha256": desc["node_sha256"],
                "version": desc["node_version"],
            },
            "pins": {
                "clientSha256": desc["client_sha256"],
                "clientEntrypointSha256": desc["client_entrypoint_sha256"],
                "nodeSha256": desc["node_sha256"],
                "bwrapSha256": desc["bwrap_sha256"],
            },
            "seccomp": {
                "check": x13["check"],
                "arch": seccomp_obs["arch"],
                "programSha256": _PROGRAM_SHA256,
            },
        })
        return {"phase": "preflight", "ok": True}

    return adapter


# Default unconfigured slot: always refuses at preflight with prerequisite-unavailable.
preflight = make_preflight()
