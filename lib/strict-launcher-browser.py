"""#75 browser phase: open the review page in a browser this launch owns. Not attached.

`lib/strict-launcher.py` still has None in its browser slot. Headless only, so a
person can't see the page yet. There is no fallback: no other profile, no other
browser, and the URL is never printed. See docs/strict-protected-bootstrap.md,
"Browser phase".

The launcher runs this file again as a scope: a small process that starts the
browser, adopts every helper the browser leaves behind, and kills and reaps them
all when its stdin closes. A launcher that dies closes it too.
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
import time

_PYTHON = "/usr/bin/python3"  # Runs the launcher too.
_PR_SET_PDEATHSIG, _PR_SET_CHILD_SUBREAPER = 1, 36
_WALL = 0x40000000  # Wait for every kind of child, or "no children left" could be wrong.
_CLEAR_SECONDS = 5
_POLL_SECONDS = 0.05


# --- The scope process ---

def _start_browser(browser, root, libc):
    """The only place the browser starts. It must take the pinned descriptor from
    lib/strict-pinned-exec.py instead of a path before the slot is filled."""
    scope = os.getpid()

    def die_with_scope():
        if libc.prctl(_PR_SET_PDEATHSIG, int(signal.SIGKILL), 0, 0, 0) != 0 or os.getppid() != scope:
            os._exit(127)

    # No debugging switch, no --no-sandbox and no URL: Chrome opens the one in its Preferences.
    command = [browser, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
               "--disable-extensions", "--disable-background-networking", f"--user-data-dir={root}/data"]
    return subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            cwd="/", env={"HOME": root, "PATH": "/usr/bin:/bin", "DBUS_SESSION_BUS_ADDRESS": "disabled:"},
                            start_new_session=True, preexec_fn=die_with_scope)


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


def _scope(browser, root):
    """Exit status 0 only if nothing the browser started is left."""
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(_PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        return 0  # Nothing started.
    try:
        child = _start_browser(browser, root, libc)
        poller = select.poll()
        poller.register(0, 0)  # Hang-up only. Nothing is ever sent.
        poller.register(os.pidfd_open(child.pid), select.POLLIN)
        poller.poll()
    except (OSError, subprocess.SubprocessError):
        pass  # It didn't start, or can't be watched. Either way, clear and report that.
    finally:
        cleared = _clear()
    return 0 if cleared else 1


# --- The launcher side ---

class Window:
    """What the phase publishes, once the page has loaded the selected capture."""

    def __init__(self, process):
        self.process = process  # The scope. It exits when the browser does.


class _Profile:
    """A directory that this launch creates, and removes after every exit is proven."""

    def __init__(self, private):
        self.root = os.path.join(private, "browser")
        os.mkdir(self.root, 0o700)  # An existing path is refused, whatever it is.
        self.made = os.lstat(self.root)

    def write(self, url):
        """Give Chrome its startup page in a private file. A command line can be
        read by every user on the machine."""
        for name in ("data", "data/Default"):
            os.mkdir(os.path.join(self.root, name), 0o700)
        preferences = {"session": {"restore_on_startup": 4, "startup_urls": [url]}}
        path = os.path.join(self.root, "data", "Default", "Preferences")
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
            json.dump(preferences, file)

    def remove(self):
        if not os.path.samestat(self.made, os.lstat(self.root)):
            return False  # Not what this launch made.
        shutil.rmtree(self.root)
        return not os.path.lexists(self.root)


def _private(directory):
    try:
        info = os.lstat(directory)
    except OSError:
        return False
    return stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077


def _start_scope(browser, root):
    return subprocess.Popen([_PYTHON, "-I", "-S", "-B", str(Path(__file__).resolve()), browser, root],
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            bufsize=0, cwd="/", env={}, start_new_session=True)


def _exited(scope):
    """True only if the scope reported that nothing is left. Any other end is unknown."""
    status = scope.poll()
    return False if status is None else True if status == 0 else None


def make_adapter(select_inputs):
    """select_inputs(context) returns exactly browser and private: the verified
    absolute path of the Chrome binary, and an absolute directory of mode 0700 that
    is never mounted into the agent. The URL is stored there until cleanup."""
    def adapter(context):
        def refuse(code):
            return {"phase": context.phase, "ok": False, "code": code}

        chosen = select_inputs(context)
        if type(chosen) is not dict or set(chosen) != {"browser", "private"}:
            return refuse("evidence-invalid")
        browser, private = chosen["browser"], chosen["private"]
        if browser is None:
            return refuse("prerequisite-unavailable")
        if (any(type(path) is not str or not path.startswith("/") for path in (browser, private))
                or not _private(private)):
            return refuse("evidence-invalid")
        listener = context.published("listener")

        def acquire(call):
            try:
                return call()
            except OSError as error:
                raise context.NotAcquired() from error  # mkdir and Popen leave nothing behind.

        profile = context.own(lambda: acquire(lambda: _Profile(private)), _Profile.remove)
        profile.write(listener.mint(context.remaining()))
        scope = context.own_child(lambda: acquire(lambda: _start_scope(browser, profile.root)),
                                  lambda scope: scope.stdin.close(), _exited)
        # Only this profile ever held the URL, so the tab that used it is this browser's.
        while not listener.viewed(context.remaining()):
            if scope.poll() is not None:
                return refuse("step-failed")
            time.sleep(_POLL_SECONDS)
        context.publish(Window(scope))
        return {"phase": context.phase, "ok": True}
    return adapter


if __name__ == "__main__":
    sys.exit(_scope(*sys.argv[1:]))
