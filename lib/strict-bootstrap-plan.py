"""Offline #75 sequencing contract. No process launch, I/O or authority grant.

The stand-in harness owns all adapters, resource tracking and final teardown.
Only a real supervisor can establish provenance, impose wall-clock deadlines
or prove shutdown. An observed step here is never evidence for that supervisor.
"""

PHASES = ("preflight", "directories", "history", "authority", "console", "readiness",
          "listener", "browser", "agent", "stop", "restart")
_CODES = ("prerequisite-unavailable", "evidence-invalid", "step-failed", "deadline-exceeded")
_STORE_OUTCOME_PHASES = ("history", "authority", "readiness", "listener", "browser", "agent", "stop", "restart")
_STORE_PHASES = ("history", "authority", "agent", "stop", "restart")


def render_host_fallback(phase):
    """Text for the supervisor's private terminal when Node cannot report.

    Use only the supervisor's local phase. A failed renderer can supply
    neither a trustworthy cleanup claim nor a durable write outcome.
    """
    known = type(phase) is str and phase in PHASES
    where = f" during {phase}" if known else ""
    lines = [
        f"Launcher status unavailable{where}. Strict status remains unverified.",
        "A process may still be running. Treat files it could reach as untrusted.",
        "Use host controls outside the session to stop its processes and verify shutdown before proceeding.",
    ]
    if not known or phase in _STORE_OUTCOME_PHASES:
        lines.append("A write may have completed. Only after shutdown is verified, reconcile "
                     "private history on the host. Do not edit records or remove locks by hand.")
    return "\n".join(lines)


def _outcome(phase, result):
    """Map only exact, phase-matched replies to a refusal code or completion."""
    if (type(result) is not dict or any(type(key) is not str for key in result)
            or type(result.get("phase")) is not str or result["phase"] != phase):
        return "evidence-invalid"
    if result.get("ok") is True and len(result) == 2:
        return None
    code = result.get("code")
    if result.get("ok") is False and len(result) == 3 and type(code) is str:
        if code in _CODES or (code == "store-outcome-unknown" and phase in _STORE_PHASES):
            return code
    return "evidence-invalid"


def _cleanup(probe, phase, code):
    try:
        state = probe(phase)
    except Exception:
        return "unproven"
    if type(state) is not str:
        return "unproven"
    if state == "not-started" and phase in ("preflight", "directories"):
        return state
    if code == "store-outcome-unknown" and phase in ("readiness", "listener", "browser", "agent") and state == "stopped":
        return "unproven"
    if phase == "stop" and not (code == "store-outcome-unknown" and state == "retained"):
        return "unproven"
    if phase != "preflight" and state in ("stopped", "retained"):
        return state
    return "unproven"


def rehearse_bootstrap(steps, cleanup):
    """Stop at the first refusal. None means the stand-in trace completed."""
    for phase in PHASES:
        try:
            step = steps.get(phase) if type(steps) is dict else None
            code = _outcome(phase, step()) if callable(step) else "evidence-invalid"
        except TimeoutError:
            code = "deadline-exceeded"
        except Exception:
            code = "step-failed"
        if code is not None:
            return {"version": 1, "strictState": "unverified", "phase": phase,
                    "code": code, "cleanup": _cleanup(cleanup, phase, code)}
    return None
