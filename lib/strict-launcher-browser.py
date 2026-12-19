"""#75 browser phase: open the review page in a browser this launch owns. Not attached.

`lib/strict-launcher.py` still has None in its browser slot. Headless only, so a
person can't see the page yet. There is no fallback: no other profile, no other
browser, and the URL is never printed. See docs/strict-protected-bootstrap.md,
"Browser phase".

The launcher runs this file again as a scope: a small process that receives the
URL on its stdin, starts the browser, and adopts every helper it leaves behind.
When its stdin closes, or the browser exits, it kills and reaps them all and then
removes the profile. A launcher that dies closes its stdin too.
"""
import ctypes
import json
import os
from pathlib import Path
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

_PYTHON = "/usr/bin/python3"  # Runs the launcher too.
_PR_SET_PDEATHSIG, _PR_SET_CHILD_SUBREAPER = 1, 36
_WALL = 0x40000000  # Wait for every kind of child, or "no children left" could be wrong.
_CLEAR_SECONDS = 5
_MAX_URL = 256
# Chrome crashes if its socket's path passes 107 bytes. Under the private directory it is
# "/b-XXXXXXXX" (this launch), then at most "/.org.chromium.Chromium.XXXXXX/SingletonSocket".
_MAX_PRIVATE = 107 - 11 - 46
_POLL_SECONDS = 0.05


# --- The scope process ---

def _start_browser(browser, root, libc):
    """The only place the browser starts. It must take the pinned descriptor from
    lib/strict-pinned-exec.py instead of a path before the slot is filled."""
    scope = os.getpid()

    def die_with_scope():
        if libc.prctl(_PR_SET_PDEATHSIG, int(signal.SIGKILL), 0, 0, 0) != 0 or os.getppid() != scope:
            os._exit(127)

    # No debugging switch, no --no-sandbox and no URL: Chrome opens the one in its
    # Preferences. The resolver rule keeps it from looking up any outside host. TMPDIR
    # keeps its socket directory inside the profile, so a forced stop leaves none behind.
    command = [browser, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
               "--disable-extensions", "--disable-background-networking",
               "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", f"--user-data-dir={root}/data"]
    return subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            cwd="/", start_new_session=True, env={"HOME": root, "TMPDIR": root,
                                "PATH": "/usr/bin:/bin", "DBUS_SESSION_BUS_ADDRESS": "disabled:"},
                            preexec_fn=die_with_scope)


def _clear():
    """Kill and reap until the kernel says no child is left. Orphans come to this
    process, and only it reaps them, so a listed pid can't be someone else's."""
    until = time.monotonic() + _CLEAR_SECONDS
    while time.monotonic() < until:
        try:
            while os.waitpid(-1, os.WNOHANG | _WALL)[0]:
                pass
        except ChildProcessError:
            return True
        for pid in Path(f"/proc/self/task/{os.getpid()}/children").read_text().split():
            os.kill(int(pid), signal.SIGKILL)
        time.sleep(0.01)
    return False


def _write_profile(root, url):
    """Give Chrome its startup page in a private file. A command line can be read
    by every user on the machine."""
    for name in ("data", "data/Default"):
        os.mkdir(os.path.join(root, name), 0o700)
    preferences = {"session": {"restore_on_startup": 4, "startup_urls": [url]}}
    path = os.path.join(root, "data", "Default", "Preferences")
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        json.dump(preferences, file)


def _remove(root, made):
    """Whether the profile is gone. Never removes a directory this launch didn't make."""
    if os.path.lexists(root) and os.path.samestat(made, os.lstat(root)):
        shutil.rmtree(root)
    return not os.path.lexists(root)


def _scope(browser, root):
    """Exit status 0 only if no process the browser started is left."""
    made = os.lstat(root)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(_PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        return 0  # Nothing started.
    try:
        url = sys.stdin.buffer.readline(_MAX_URL)
        if url.endswith(b"\n"):
            _write_profile(root, url[:-1].decode("ascii"))
            child = _start_browser(browser, root, libc)
            poller = select.poll()
            poller.register(0, 0)  # Hang-up only. Nothing else is ever sent.
            poller.register(os.pidfd_open(child.pid), select.POLLIN)
            poller.poll()
    except (OSError, ValueError, subprocess.SubprocessError):
        pass  # It didn't start, or can't be watched. Either way, clear and report that.
    finally:
        cleared = _clear()
    if not cleared:
        return 1  # Something may still use the profile, so it stays.
    try:
        _remove(root, made)
    except OSError:
        pass  # The launcher tries again, and reports what is left.
    return 0


# --- The launcher side ---

class Window:
    """What the phase publishes, once the page has loaded the selected capture."""

    def __init__(self, process):
        self.process = process  # The scope. It exits when the browser does.


class _Profile:
    """A new directory for this launch. The scope normally removes it; this is for a
    scope that never started or failed to."""

    def __init__(self, private):
        self.root = tempfile.mkdtemp(prefix="b-", dir=private)  # New, mode 0700.
        self.made = os.lstat(self.root)

    def remove(self):
        return _remove(self.root, self.made)


def _overlaps(a, b):
    return a == b or a.startswith(b.rstrip("/") + "/") or b.startswith(a.rstrip("/") + "/")


def _private(directory, plan):
    """Whether only this user can reach the directory, and it is apart from every
    path that the agent gets or that holds protected history."""
    try:
        others = [plan["scratch"], plan["project"], plan["storeParent"], *plan["writableBinds"]]
        info = os.lstat(directory)
        if (len(os.fsencode(directory)) > _MAX_PRIVATE or os.path.realpath(directory) != directory or not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            return False
        return not any(not path.startswith("/") or _overlaps(directory, os.path.realpath(path)) for path in others)
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        return False


def _start_scope(browser, root):
    return subprocess.Popen([_PYTHON, "-I", "-S", "-B", str(Path(__file__).resolve()), browser, root],
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            bufsize=0, cwd="/", env={}, start_new_session=True)


def _exited(scope):
    """True only if the scope reported that nothing is left. Any other end is unknown."""
    status = scope.poll()
    return False if status is None else True if status == 0 else None


def make_adapter(select_inputs):
    """select_inputs(context) returns exactly browser, private and plan: the verified
    absolute path of the Chrome binary, an absolute directory of mode 0700 that is
    never mounted into the agent, and the storePlan that `directories` publishes.
    The URL is stored in private until cleanup. The plan's scratch won't do: the
    agent can write there."""
    def adapter(context):
        def refuse(code):
            return {"phase": context.phase, "ok": False, "code": code}

        chosen = select_inputs(context)
        if type(chosen) is not dict or set(chosen) != {"browser", "private", "plan"}:
            return refuse("evidence-invalid")
        browser, private = chosen["browser"], chosen["private"]
        if browser is None:
            return refuse("prerequisite-unavailable")
        if (any(type(path) is not str or not path.startswith("/") for path in (browser, private))
                or not _private(private, chosen["plan"])):
            return refuse("evidence-invalid")
        listener = context.published("listener")

        def acquire(call):
            try:
                return call()
            except OSError as error:
                raise context.NotAcquired() from error  # mkdtemp and Popen leave nothing behind.

        profile = context.own(lambda: acquire(lambda: _Profile(private)), _Profile.remove)
        scope = context.own_child(lambda: acquire(lambda: _start_scope(browser, profile.root)),
                                  lambda scope: scope.stdin.close(), _exited)
        scope.stdin.write(listener.mint(context.remaining()).encode() + b"\n")
        # Only the scope and this profile ever held the URL, so the tab that used it is this browser's.
        while not listener.viewed(context.remaining()):
            if scope.poll() is not None:
                return refuse("step-failed")
            time.sleep(_POLL_SECONDS)
        context.publish(Window(scope))
        return {"phase": context.phase, "ok": True}
    return adapter


if __name__ == "__main__":
    sys.exit(_scope(*sys.argv[1:]))
