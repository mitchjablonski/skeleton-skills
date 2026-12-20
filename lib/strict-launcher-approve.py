"""Opt-in #75 command to approve a skeleton with no agent. It only refuses: every slot is empty.

Run it as `/usr/bin/python3 -I -S lib/strict-launcher-approve.py`. Nothing in skel does.
It uses the supervisor in lib/strict-launcher.py with its own phases and adapters. See
docs/strict-protected-bootstrap.md, "Approval-only command". Strict stays unverified.
"""
from pathlib import Path
import runpy
import sys

_launch = runpy.run_path(str(Path(__file__).resolve().with_name("strict-launcher.py")))["launch"]

# All this command can ever run. Never add `agent` or `restart`: a fill is a separate
# launch. `listener` and `browser` show the approval code; without them, drop both here
# and in the table.
PHASES = ("preflight", "directories", "history", "authority", "console", "readiness",
          "listener", "browser", "stop")
# The only place an adapter of this command can come from. Same rules as the launcher's table.
_ADAPTERS = {
    "preflight": None,
    "directories": None,
    "history": None,
    "authority": None,
    "console": None,
    "readiness": None,
    "listener": None,
    "browser": None,
    "stop": None,
}
_USAGE = ("usage: /usr/bin/python3 -I -S lib/strict-launcher-approve.py (no arguments)\n"
          "Nothing was started. Strict status remains unverified.")
# Exit codes after a proven stop. 0 only ever means approved: 1 is a refusal, 2 is usage.
_RESULTS = {
    "fill": (0, "The skeleton is approved."),
    "skeleton": (3, "The skeleton is not approved. Run this command again to approve it."),
}
_UNKNOWN = (1, "The result could not be read. Do not assume that the skeleton is approved.")


def report(stopped):
    """Say what the final history holds, never what was typed or answered on the way."""
    try:
        code, text = _RESULTS[stopped["selection"]["phase"]]
    except (KeyError, TypeError):
        code, text = _UNKNOWN
    try:
        print(text + " No agent was started. Strict status remains unverified.", flush=True)
    except Exception:
        pass  # The exit code still says it.
    return code


def main(argv):
    return _launch(argv, _USAGE, _ADAPTERS, PHASES, report)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
