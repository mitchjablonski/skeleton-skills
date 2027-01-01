"""Build the approval command's phase table from its two inputs (#75). Not attached.

Nothing calls this: the command's own table stays empty, so it still refuses. Attaching
it is a reviewed change to that table, once a host and a terminal exist. See
docs/strict-protected-bootstrap.md, "Filling the approval table". Strict stays unverified.
"""
from pathlib import Path
import runpy
import secrets

_LIB = Path(__file__).resolve().parent
_load = lambda name: runpy.run_path(str(_LIB / name))
_make_history = _load("strict-launcher-history.py")["make_history"]
_make_authority = _load("strict-launcher-authority.py")["make_authority"]
_make_selected = _load("strict-launcher-selectors.py")["make_selected"]
_BROWSER = _load("strict-launcher-browser.py")
_make_window_adapter, _make_seat, _in_memory = (_BROWSER[name] for name in ("make_window_adapter", "make_seat", "in_memory"))
_stop = _load("strict-launcher-approval-stop.py")["stop"]

_OPENS = "skeleton"
# Easy to tell apart at a glance. Four different ones give about 23 bits: enough to notice
# another window, and no secret that protects anything.
_WORDS = ("acorn amber anchor apple arrow bamboo basket beacon birch bottle bridge butter candle canyon carpet castle "
          "cedar cherry clover cobalt copper coral cotton desert dragon eagle ember falcon feather forest garden ginger "
          "glacier hammer harbor hazel island ivory jacket jungle kettle ladder lemon lantern maple marble meadow mirror "
          "needle ocean olive orchid paper pepper pillow planet quartz ribbon river saddle silver thunder velvet walnut").split()


def _make_phrase():
    return " ".join(secrets.SystemRandom().sample(_WORDS, 4))


# The window's two conditions, checked before the history phase opens the record. The browser
# phase checks both again, but by then input is open, so a refusal leaves the record open.

def _seat_first(preflight, seat):
    def adapter(context):
        code = seat.check()  # It only looks, as preflight must.
        return {"phase": context.phase, "ok": False, "code": code} if code else preflight(context)
    return adapter


def _then_in_memory(directories):
    def adapter(context):
        reply = directories(context)
        if reply == {"phase": context.phase, "ok": True} and not _in_memory(context.published(context.phase)["privatePath"]):
            return {"phase": context.phase, "ok": False, "code": "evidence-invalid"}
        return reply
    return adapter


def make_approval_table(*, host=None, terminal=None):
    """Every phase of the approval command, or None unless both inputs are complete.
    Build it once per launch: the window phrase is made here, and only the terminal and
    the window adapter get it.

    `host` has the three bindings of make_host's Host, made for this command: a preflight
    that publishes the approval record, directories that take that record, and pins whose
    selection is the skeleton in the enrollment record. Window mode needs the directories'
    private parent on tmpfs.

    terminal(context, phrase, capture) is the person's own terminal. The console phase
    calls it once, before it owns anything. It shows the phrase and the capture's first 12
    digits, asks what it must through context.wait_for_human(), and returns the factory
    that make_console() takes, or None to refuse. It leaves nothing open itself. The
    factory asks nothing: signals wait while it runs."""
    preflight, directories, pins = (getattr(host, name, None) for name in ("preflight", "directories", "pins"))
    if not all(map(callable, (preflight, directories, pins, terminal))):
        return None
    phrase, seat = _make_phrase(), _make_seat()
    selected = _make_selected(_OPENS, lambda context, capture: terminal(context, phrase, capture))
    return {
        "preflight": _seat_first(preflight, seat),
        "directories": _then_in_memory(directories),
        "history": _make_history(pins, opens=_OPENS),
        "authority": _make_authority(_OPENS),
        "console": selected.console,
        "readiness": selected.readiness,
        "listener": selected.listener,
        "browser": _make_window_adapter(phrase, seat),
        "stop": _stop,
    }
