"""#75 browser phase: open the review page in a browser this launch owns. Not attached.

`lib/strict-launcher.py` still has None in its browser slot. Headless unless the code
that builds the phase asks for a window, and nothing does yet. There is no fallback:
no other profile, no other browser, and the URL is never printed. See
docs/strict-protected-bootstrap.md, "Browser phase".

The launcher runs this file again as a scope: a small process that receives the
URL on its stdin, starts the browser, and adopts every helper it leaves behind.
When its stdin closes, or the browser exits, it kills and reaps them all and then
removes the profile. A launcher that dies closes its stdin too. Meanwhile it sends
the launcher a pidfd for each process, so a scope that is stuck or gone can't
protect them. Forcing them never counts as proof that all are gone.
"""
import ctypes
import json
import os
from pathlib import Path
import re
import select
import runpy
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

_EXEC = runpy.run_path(str(Path(__file__).resolve().with_name("strict-pinned-exec.py")))
_SEAT = runpy.run_path(str(Path(__file__).resolve().with_name("strict-launcher-seat.py")))
_is_canonical_abs = _EXEC["is_canonical_abs"]
_PYTHON = "/usr/bin/python3"  # Runs the launcher too.
_PR_SET_CHILD_SUBREAPER = 36
_WALL = 0x40000000  # Wait for every kind of child, or "no children left" could be wrong.
_CLEAR_SECONDS = 5
_MAX_URL = 256
# Chrome crashes if its socket's path passes 107 bytes. Under the private directory it is
# "/b-XXXXXXXX" (this launch), then at most "/.org.chromium.Chromium.XXXXXX/SingletonSocket".
_MAX_PRIVATE = 107 - 11 - 46
_POLL_SECONDS = 0.05
_RECORD_SECONDS = 0.2
# The launcher stops waiting for a stop call after 2 seconds.
_ASK_SECONDS, _FORCE_SECONDS = 1.3, 0.3
_URL_FILE = "data/Default/Preferences"
_EMPTY_SECONDS = 0.3
_WINDOW_DISPLAY = ":0"  # WSLg's X display. Window mode only.
_HEADLESS = "headless"
_TMPFS_MAGIC = 0x01021994
_PHRASE = re.compile(r"[a-z]{3,12}(?: [a-z]{3,12}){2,4}")  # The page accepts the same phrases, in isWindowPhrase().
_PLAN_KEYS = {"storeParent", "project", "scratch", "agentHome", "writableBinds", "readOnlyBinds"}


# --- Both sides ---

def _open_root(root):
    """The profile itself. Cleanup works from this, so no path to it can be swapped for a link."""
    return os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)


def _forget(folder):
    """Empty the profile, and say whether nothing is left in it. Chrome copies the URL into
    its history, its saved tabs and other files that change with its version, so none are
    kept. A process that survived could write them again by path, so the directory is left
    read-only, and only a look after that counts. Links are removed and never followed."""
    until = time.monotonic() + _EMPTY_SECONDS
    while True:
        os.fchmod(folder, 0o700)
        for name in os.listdir(folder):
            try:
                if stat.S_ISDIR(os.lstat(name, dir_fd=folder).st_mode):
                    shutil.rmtree(name, ignore_errors=True, dir_fd=folder)
                else:
                    os.unlink(name, dir_fd=folder)
            except OSError:
                pass  # Still there, or it has just gone. The look below says which.
        os.fchmod(folder, 0o500)
        if not os.listdir(folder):
            return True
        if time.monotonic() >= until:
            return False
        time.sleep(0.01)


def _remove(root, folder):
    """Whether the profile is gone. Never removes a directory this launch didn't make."""
    if _forget(folder) and os.path.lexists(root) and os.path.samestat(os.fstat(folder), os.lstat(root)):
        os.rmdir(root)
    return not os.path.lexists(root)


def _ended(pidfd):
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    return bool(poller.poll(0))


def _parent(pid):
    try:
        return int(Path(f"/proc/{pid}/stat").read_text(errors="replace").rpartition(")")[2].split()[1])
    except (OSError, IndexError):
        return None


def _record(scope, held):
    """Add a pidfd to held (pid -> pidfd) for each new process under scope, and return
    the new ones. After opening one, check again that its parent is the scope or a held
    process that still runs. A reused pid fails that."""
    for pid in [pid for pid, pidfd in held.items() if _ended(pidfd)]:
        os.close(held.pop(pid))
    parents = {pid: _parent(pid) for pid in map(int, filter(str.isdigit, os.listdir("/proc")))}
    found, more = [], True
    while more:
        more = False
        for pid, parent in parents.items():
            if pid in held or (parent != scope and parent not in held):
                continue
            try:
                pidfd = os.pidfd_open(pid)
            except OSError:
                continue
            if _parent(pid) == parent and not _ended(pidfd) and (parent == scope or not _ended(held[parent])):
                held[pid], more = pidfd, True
                found.append(pidfd)
            else:
                os.close(pidfd)
    return found


# --- The scope process ---

def _start_browser(browser, root, display):
    """The only place the browser starts: from the descriptor that the launcher checked.
    With a display it opens a window there. Nothing else differs from headless."""
    # No debugging switch, no --no-sandbox and no URL: Chrome opens the one in its
    # Preferences. The resolver rule keeps it from looking up any outside host. TMPDIR
    # and --disable-dev-shm-usage keep its socket directory and shared memory inside the
    # profile, so a forced stop leaves nothing elsewhere.
    switches = ["--ozone-platform=x11" if display else "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                "--disable-extensions", "--disable-background-networking", "--disable-dev-shm-usage",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", f"--user-data-dir={root}/data"]
    try:
        return _EXEC["spawn_open_pinned"](
            browser, switches, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            pass_fds=(), cwd="/", start_new_session=True, preexec_fn=_EXEC["make_pdeathsig_preexec"](), cloexec_exe=True,
            env={"HOME": root, "TMPDIR": root, "PATH": "/usr/bin:/bin", "DBUS_SESSION_BUS_ADDRESS": "disabled:",
                 **({"DISPLAY": display, "XAUTHORITY": "/dev/null"} if display else {})})
    finally:
        os.close(browser)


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


def _write_profile(folder, url):
    """Give Chrome its startup page in a private file. A command line can be read
    by every user on the machine."""
    for name in ("data", "data/Default"):
        os.mkdir(name, 0o700, dir_fd=folder)
    preferences = {"session": {"restore_on_startup": 4, "startup_urls": [url]}}
    with os.fdopen(os.open(_URL_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=folder), "w") as file:
        json.dump(preferences, file)


def _watch(child):
    """Until the launcher hangs up or the browser exits, report each new process."""
    link = socket.socket(fileno=os.dup(0))
    poller, held, unsent = select.poll(), {}, []
    poller.register(0, 0)  # Hang-up only. Nothing else is ever sent.
    poller.register(os.pidfd_open(child.pid), select.POLLIN)
    while True:
        unsent = [pidfd for pidfd in unsent + _record(os.getpid(), held) if pidfd in held.values()]
        try:
            while unsent:
                socket.send_fds(link, [b"m"], unsent[:1], socket.MSG_DONTWAIT)
                unsent.pop(0)
        except OSError:
            pass  # Full: try again next time. Closed: the poll below says so.
        if poller.poll(_RECORD_SECONDS * 1000):
            return


def _scope(browser, folder, root):
    """Exit status 0 only if no process the browser started is left. `folder` is the profile
    that the launcher opened when it made it. `root`, its path, may lead elsewhere by now."""
    folder = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=int(folder))  # Its own position for listing.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(_PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        return 0  # Nothing started.
    try:
        line = sys.stdin.buffer.readline(_MAX_URL)
        # Chrome can only be given a path, so it isn't started on another directory.
        if line.endswith(b"\n") and os.path.samestat(os.fstat(folder), os.lstat(root)):
            # The display comes first, so nothing in the URL can be read as one.
            display, _, url = line[:-1].decode("ascii").partition(" ")
            if not url or not (display == _HEADLESS or display.startswith(":")):
                raise ValueError("invalid request")
            _write_profile(folder, url)
            _watch(_start_browser(int(browser), root, None if display == _HEADLESS else display))
    except (OSError, ValueError, subprocess.SubprocessError):
        pass  # It didn't start, or can't be watched. Either way, clear and report that.
    finally:
        cleared = _clear()
        _forget(folder)
    if not cleared:
        return 1  # Something may still use the profile, so its directory stays.
    try:
        _remove(root, folder)
    except OSError:
        pass  # The launcher tries again, and reports what is left.
    return 0


# --- The launcher side ---

class Window:
    """What the phase publishes, once the page has loaded the selected capture."""

    def __init__(self, process):
        self.process = process  # The scope. It exits when the browser does.


class _Profile:
    """This launch's new directory. The scope normally removes it; this is for a
    scope that never started or failed to."""

    def __init__(self, root):
        self.root = root
        self.folder = _open_root(root)  # Open until the launcher exits. Each launch makes one.

    def remove(self):
        return _remove(self.root, self.folder)

    def forget(self):
        return _forget(self.folder)


def _overlaps(a, b):
    return a == b or a.startswith(b.rstrip("/") + "/") or b.startswith(a.rstrip("/") + "/")


def _private(directory, plan):
    """Whether only this user can reach the directory, and it is apart from every path
    in the plan. A plan with a field this doesn't know could hide one, so it fails."""
    try:
        others = [plan["scratch"], plan["project"], plan["storeParent"], *plan["writableBinds"], *plan.get("readOnlyBinds", ())]
        info = os.lstat(directory)
        if (not set(plan) <= _PLAN_KEYS or len(os.fsencode(directory)) > _MAX_PRIVATE
                or os.path.realpath(directory) != directory or not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            return False
        return not any(not _is_canonical_abs(path) or _overlaps(directory, os.path.realpath(path)) for path in others)
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        return False


def _on_tmpfs(folder):
    """Whether the open directory is in memory. Asked of the descriptor, not of a path."""
    info = ctypes.create_string_buffer(256)  # struct statfs, which starts with a long f_type.
    return (ctypes.CDLL(None, use_errno=True).fstatfs(folder, info) == 0
            and ctypes.c_long.from_buffer(info).value == _TMPFS_MAGIC)


class _Scope:
    """The launcher's handle on one scope process and on what it reported."""

    def __init__(self, profile):
        self.profile, self.members = profile, []
        self.link, self.theirs = socket.socketpair()

    def started(self, process, _stop, exited):
        """own_pinned_child()'s wrap. Only its exited() may reap the process. Its stop()
        isn't used: it would give the scope no chance to clear up."""
        self.process, self._exited = process, exited
        return self

    def close(self):
        self.link.close()
        self.theirs.close()
        return True

    def open(self, url, display):
        self.theirs.close()  # Only now: before the scope is owned, nothing may fail.
        self.link.sendall(f"{display or _HEADLESS} {url}\n".encode())

    def receive(self):
        """Take the pidfds sent so far. They stay readable after the scope is gone."""
        try:
            while True:
                data, control, _, _ = self.link.recvmsg(1, socket.CMSG_SPACE(4), socket.MSG_DONTWAIT | socket.MSG_CMSG_CLOEXEC)
                if not data:
                    return
                self.members += [int.from_bytes(value, sys.byteorder) for _, _, value in control]
        except OSError:
            pass  # Nothing more for now, or the link is closed.
        finally:
            for pidfd in [pidfd for pidfd in self.members if _ended(pidfd)]:
                self.members.remove(pidfd)
                os.close(pidfd)

    def exited(self):
        """True only if the scope reported that nothing is left. Any other end is unknown."""
        gone = self._exited(self.process)
        self.receive()
        return None if gone and self.process.returncode != 0 else gone

    def stop(self):
        """Ask, then force. Whatever happens, try to empty the profile."""
        try:
            if self._exited(self.process) is False:  # Not reaped, so the pid is still its own.
                os.kill(self.process.pid, signal.SIGCONT)
            try:
                self.link.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            until = time.monotonic() + _ASK_SECONDS
            while self._exited(self.process) is False and time.monotonic() < until:
                time.sleep(0.01)
            if self.exited() is not True:
                self._force()
        finally:
            self.profile.forget()

    def _force(self):
        self.receive()
        if self._exited(self.process) is False:
            self.members += _record(self.process.pid, {})  # What a stuck scope hasn't reported.
            os.kill(self.process.pid, signal.SIGKILL)
        for pidfd in self.members:
            try:
                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
            except OSError:
                pass  # Already gone.
        until = time.monotonic() + _FORCE_SECONDS
        while time.monotonic() < until and (self._exited(self.process) is False or not all(map(_ended, self.members))):
            time.sleep(0.01)


def _own_browser(context, browser, places):
    """Open the binary that preflight checked, if it is still the same one, and own the
    descriptor. Raises NotAcquired with the refusal code."""
    def opened():
        try:
            pinned = _EXEC["open_pinned_browser"](browser["path"], browser["sha256"], excluded_roots=[*map(os.path.realpath, places)],
                                                  allow_self_owned=browser["allowSelfOwned"])
        except (KeyError, TypeError) as error:
            raise context.NotAcquired("evidence-invalid") from error
        except _EXEC["PinnedExecError"] as error:
            raise context.NotAcquired(error.code) from error
        if not pinned.is_elf:  # A script would need its path again to start.
            pinned.close()
            raise context.NotAcquired("evidence-invalid")
        return pinned
    return context.own_stream(opened, lambda pinned: pinned.close() is None)


def _own_scope(context, browser, profile, *, lasting=True):
    """Start the scope, with the open browser, from a Python that only root can change."""
    python = os.path.realpath(_PYTHON)
    scope = context.own_stream(lambda: _Scope(profile), _Scope.close)
    return _EXEC["own_pinned_child"](
        context, python, _EXEC["digest_now"](python), ["-I", "-S", "-B", str(Path(__file__).resolve()), str(browser.fd), str(profile.folder), profile.root],
        stdin=scope.theirs, pass_fds=(browser.fd, profile.folder), lasting=lasting, wrap=scope.started)


def make_adapter():
    """Headless: nobody can see the page."""
    return _adapter(None, None, None)


def make_seat():
    """For a caller that checks the seat before this phase, and passes the same one on."""
    return _SEAT["Seat"]()


def in_memory(directory):
    """Whether this real directory is on tmpfs, as a window's profile must be."""
    try:
        folder = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except (OSError, TypeError, ValueError):
        return False
    try:
        return _on_tmpfs(folder)
    finally:
        os.close(folder)


def make_window_adapter(phrase, seat=None):
    """Show the page in a window on the person's display. The page shows `phrase`, which the
    caller has printed in the person's terminal. It stays the same if the launcher restarts.
    Only code chooses this mode: there is no argument, variable or published value for it.
    `seat` is from make_seat(). Without one, the first look at the display is made here."""
    if type(phrase) is not str or not _PHRASE.fullmatch(phrase):
        raise ValueError("invalid window phrase")
    return _adapter(_WINDOW_DISPLAY, phrase, seat or make_seat())


def _adapter(display, phrase, seat):
    """Nothing is selected: the browser is the one `preflight` published, and the profile
    goes in the privatePath that `directories` published. Only tests call this directly,
    to name another display. `seat` says whether that display is still the same one."""
    def adapter(context):
        def refuse(code):
            return {"phase": context.phase, "ok": False, "code": code}

        preflight, directories = context.published("preflight"), context.published("directories")
        try:
            browser, private, plan = preflight["browser"], directories["privatePath"], directories["storePlan"]
        except (KeyError, TypeError):
            return refuse("evidence-invalid")
        if not _is_canonical_abs(private) or not _private(private, plan):
            return refuse("evidence-invalid")
        # Not readOnlyBinds: the agent may well see /usr or /opt, and can't write there.
        places = (private, plan["scratch"], plan["project"], plan["storeParent"], *plan["writableBinds"])
        try:
            browser = _own_browser(context, browser, places)
        except context.NotAcquired as error:
            return refuse(str(error))
        listener = context.published("listener")

        def acquire(call):
            try:
                return call()
            except OSError as error:
                raise context.NotAcquired() from error  # mkdtemp and Popen leave nothing behind.

        def make_profile():  # If it fails after mkdtemp, the directory is there and not owned.
            return _Profile(acquire(lambda: tempfile.mkdtemp(prefix="b-", dir=private)))  # Mode 0700.

        profile = context.own(make_profile, _Profile.remove)
        context.holds_review_url(profile.forget)
        # A window leaves more copies of the page and its URL in the profile, so keep them off the disk.
        if display and not _on_tmpfs(profile.folder):
            return refuse("evidence-invalid")
        if seat and (code := seat.check()):
            return refuse(code)
        scope = _own_scope(context, browser, profile)
        scope.open(listener.mint(context.remaining(), phrase), display)
        # Only the scope and this profile ever held the URL, so the tab that used it is this browser's.
        while not listener.viewed(context.remaining()):
            if scope.exited() is not False:
                return refuse("step-failed")
            time.sleep(_POLL_SECONDS)
        if seat and (code := seat.check()):  # It may have opened on another display.
            return refuse(code)
        context.publish(Window(scope.process))
        return {"phase": context.phase, "ok": True}
    return adapter


if __name__ == "__main__":
    sys.exit(_scope(*sys.argv[1:]))
