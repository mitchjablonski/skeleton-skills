"""Preflight launcher phase adapter (#75, sts-eezz, X13).

Runs under `/usr/bin/python3 -I -S` with stdlib only. Default export
`preflight` has no host configuration bound, so it refuses at `preflight`
with `prerequisite-unavailable` and `cleanup: "not-started"`.

Publishes `strict-launcher-preflight/v1` only after X13 seccomp evaluation,
all required desktop-isolation checks (`interop`, `mnt`, `session_bus`,
`browser_opener`, `display`), display-isolation preflight evaluation,
runtime receipt selection against a fresh observation, pinned-descriptor
verification of the Node binary, and the ownership check of the browser
binary all succeed. Strict remains unverified.
"""
from pathlib import Path
import runpy

_LIB = Path(__file__).resolve().parent
_SECCOMP = runpy.run_path(str(_LIB / "strict-desktop-seccomp.py"))
_DISPLAY = runpy.run_path(str(_LIB / "strict-desktop-display.py"))
_RUNTIME = runpy.run_path(str(_LIB / "strict-runtime-policy.py"))
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))

_evaluate_x13 = _SECCOMP["evaluate_x13_preflight"]
_PROGRAM_SHA256 = _SECCOMP["EXPECTED_PROGRAM_SHA256"]
_evaluate_display = _DISPLAY["evaluate_display_preflight"]
_parse_runtime_selection = _RUNTIME["parse_runtime_selection"]
_select_runtime = _RUNTIME["select_runtime"]
_canonical_receipt = _RUNTIME["canonical_receipt"]
_is_canonical_abs = _EXEC["is_canonical_abs"]
_open_pinned_executable = _EXEC["open_pinned_executable"]
_writable_parent = _EXEC["writable_parent"]
_open_pinned_browser = _EXEC["open_pinned_browser"]
_digest_now = _EXEC["digest_now"]
_PinnedExecError = _EXEC["PinnedExecError"]

_REFUSAL_CODES = ("prerequisite-unavailable", "evidence-invalid", "step-failed", "deadline-exceeded")
HOST_ISOLATION_CHECKS = ("interop", "mnt", "session_bus", "browser_opener")
DESKTOP_ISOLATION_CHECKS = ("interop", "mnt", "session_bus", "browser_opener", "display")
SCHEMA = "strict-launcher-preflight/v1"


def _refuse(code):
    return {"phase": "preflight", "ok": False, "code": code}


def _fail_unproven():
    raise RuntimeError("runtime observation cleanup unproven")


def _evaluate_isolation(observation):
    """Validate the four required host desktop-isolation checks."""
    if type(observation) is not dict or set(observation) != set(HOST_ISOLATION_CHECKS):
        return "evidence-invalid"
    for key in HOST_ISOLATION_CHECKS:
        entry = observation[key]
        if type(entry) is not dict or any(type(k) is not str for k in entry):
            return "evidence-invalid"
        if entry.get("ok") is True and len(entry) == 1:
            continue
        code = entry.get("code")
        if entry.get("ok") is False and len(entry) == 2 and type(code) is str and code in _REFUSAL_CODES:
            return code
        return "evidence-invalid"
    return None


def _check_browser(path, excluded_roots, allow_self_owned):
    """Return the browser record, or raise PinnedExecError. Trust comes from ownership:
    a root-owned file that only root can write, with such directories above it. The
    digest isn't compared with an approved one. It ties later phases to this file."""
    if not _is_canonical_abs(path):
        raise _PinnedExecError("evidence-invalid", "invalid browser path")
    sha256 = _digest_now(path)
    pinned = _open_pinned_browser(path, sha256, excluded_roots=excluded_roots, allow_self_owned=allow_self_owned)
    pinned.close()
    if not pinned.is_elf:  # A wrapper script runs a shell and chooses the real program itself.
        raise _PinnedExecError("evidence-invalid", "the browser must be ELF")
    return {"path": path, "sha256": sha256, "allowSelfOwned": allow_self_owned}


def _check_node(path, sha256, excluded_roots, allow_self_owned):
    """Return None if `path` is the pinned Node file, or a refusal code. Every folder
    above it must be safe, and its open descriptor must have this digest."""
    if _is_canonical_abs(path) and _writable_parent(path, allow_self_owned):
        return "evidence-invalid"
    pinned = None
    try:
        pinned = _open_pinned_executable(
            path,
            sha256,
            excluded_roots=excluded_roots,
            allow_self_owned=allow_self_owned is True,
        )
    except _PinnedExecError as err:
        return err.code if err.code in _REFUSAL_CODES else "evidence-invalid"
    finally:
        if pinned is not None:
            pinned.close()
    return None


def make_preflight(
    *,
    expected_receipt=None,
    required_role="pinned-cli",
    observe_runtime=None,
    observe_seccomp=None,
    observe_isolation=None,
    observe_display=None,
    node_path=None,
    excluded_roots=(),
    allow_self_owned_node=False,
    browser_path=None,
    allow_self_owned_browser=False,
):
    """Build a preflight phase adapter from host-owned configuration and observers."""

    def adapter(context):
        if (
            expected_receipt is None
            or node_path is None
            or browser_path is None
            or not callable(observe_runtime)
            or not callable(observe_seccomp)
            or not callable(observe_isolation)
            or not callable(observe_display)
        ):
            return _refuse("prerequisite-unavailable")
        if type(excluded_roots) not in (tuple, list) or any(not _is_canonical_abs(r) for r in excluded_roots):
            return _refuse("evidence-invalid")
        if type(allow_self_owned_node) is not bool or type(allow_self_owned_browser) is not bool:
            return _refuse("evidence-invalid")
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

        # 2. Required desktop-isolation checks (interop, /mnt, session_bus, browser_opener).
        try:
            isolation_obs = observe_isolation(context)
        except TimeoutError:
            return _refuse("deadline-exceeded")
        except Exception:
            return _refuse("step-failed")
        iso_err = _evaluate_isolation(isolation_obs)
        if iso_err is not None:
            return _refuse(iso_err)
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # 2b. N4 display-isolation check (#231 slice 4; stat-only, never connects to live sockets).
        try:
            display_obs = observe_display(context)
        except TimeoutError:
            return _refuse("deadline-exceeded")
        except Exception:
            return _refuse("step-failed")
        if type(display_obs) is dict and display_obs.get("cleanup") == "unproven":
            # Poison teardown cleanup state to "unproven" without catching BaseException.
            context.own_child(_fail_unproven, lambda _h: None, lambda _h: False, lasting=False)
            return _refuse("step-failed")
        disp = _evaluate_display(display_obs)
        if type(disp) is not dict or disp.get("ok") is not True:
            code = disp.get("code") if type(disp) is dict else None
            return _refuse(code if code in _REFUSAL_CODES else "evidence-invalid")
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # 3. Runtime receipt selection against a fresh observation.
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

        # 4. Verify the pinned Node binary descriptor before publishing.
        # Downstream phases re-verify and execute from one open descriptor via strict-pinned-exec.py.
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")
        code = _check_node(node_path, desc["node_sha256"], excluded_roots, allow_self_owned_node)
        if code is not None:
            return _refuse(code)

        # 5. Check the browser binary, and tie it to this launch.
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")
        try:
            browser = _check_browser(browser_path, excluded_roots, allow_self_owned_browser)
        except _PinnedExecError as err:
            return _refuse(err.code if err.code in _REFUSAL_CODES else "evidence-invalid")

        context.publish({
            "schema": SCHEMA,
            "runtimeFingerprintSha256": receipt["fingerprint_sha256"],
            "runtimeReceipt": receipt,
            "node": {
                "path": node_path,
                "sha256": desc["node_sha256"],
                "version": desc["node_version"],
                "allowSelfOwned": allow_self_owned_node is True,
            },
            "browser": browser,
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
            "display": {
                "check": disp["check"],
            },
            "isolation": {key: True for key in DESKTOP_ISOLATION_CHECKS},
        })
        return {"phase": "preflight", "ok": True}

    return adapter


# Default unconfigured slot: always refuses at preflight with prerequisite-unavailable.
preflight = make_preflight()
