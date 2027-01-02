#!/usr/bin/python3
"""Opt-in #231 probe: real Chrome opens exactly one review window, on a private Xvfb.

    env -u DISPLAY -u WAYLAND_DISPLAY /usr/bin/python3 -I -S -B \
        test/live/strict-review-window-probe.py <absolute node path>

Only on a Linux that isn't WSL, normally the CI job "review window (live)" in
.github/workflows/live.yml; never on the owner's desktop. It refuses on WSL, and unless it
has started its own Xvfb on a free display numbered 100 to 999. It never uses `:0` or any socket it didn't see its own
Xvfb listen on, and it talks only to that server, after checking the peer's pid.
It runs the real listener and browser phase in window mode, with stand-ins for every
other phase, and watches the display through the X protocol: the window that opens,
and what happens when a person closes it, Chrome crashes, a second window appears or
the display goes away. Strict stays unverified after a pass.
Exit 0: passed. 1: a check failed, or a launch had begun when something refused, or it was
interrupted. 2: it can't run here (decided before the first launch).

Not password-protected for this user: Chrome gets XAUTHORITY=/dev/null from the browser
phase, as on WSLg, so the probe lets every local client of this user onto its display
without the cookie (`localuser`). The cookie only keeps other users out.
The product's seat check (lib/strict-launcher-seat.py) isn't exercised: it checks WSLg's
`:0`, so the probe gives the phase a stand-in (OwnSeat) for its own display.
Its output holds no window title, only whether each title starts with the page's: a
loading or untitled window can be titled with its URL, and the review URL holds a secret.
An unexpected error is reported by its type and frames (file:line), not its message.
SIGTERM, SIGHUP and SIGINT stop it after the current launch, which the launcher tears
down, and it then removes its display and folder. A SIGKILL can't be handled: its Xvfb
and Chrome die with it (parent-death signal), but `/tmp/.X<n>-lock`,
`/tmp/.X11-unix/X<n>` and its two `skel-window-*` folders stay: one on tmpfs (cookie
file, Xvfb log, profiles), one in /var/tmp or /tmp (the stores, which must be on ext4).
An Xvfb that is killed before the probe saw it listening can leave `/tmp/.X11-unix/X<n>`,
and one killed while it creates its lock can leave `/tmp/.tX<n>-lock`. Neither can be
proven to be the probe's, so it leaves them, and the operator may remove them.
"""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import random
import runpy
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import types

ROOT = Path(__file__).resolve().parents[2]
_EXEC = runpy.run_path(str(ROOT / "lib/strict-pinned-exec.py"))
XVFB = "/usr/bin/Xvfb"
PHRASE = "amber river stone"
TITLE = "Skeleton decision (prototype)"
# Present only on WSL. stat only: nothing here is ever opened or connected to.
WSL_MARKERS = ("/mnt/wslg", "/run/WSL", "/proc/sys/fs/binfmt_misc/WSLInterop")
TMPFS_BASES = ("/dev/shm", f"/run/user/{os.getuid()}")
DISK_BASES = ("/var/tmp", "/tmp")  # The stores refuse anything but ext4 (lib/strict-storage-filesystem.mjs).
_EXT4_MAGIC = 0xEF53
FIRST, LAST = 100, 999  # Never :0, and away from any display a desktop would use.
SECONDS = 15
LAUNCHES = 5  # Launch n gets <disk>/<n> for its stores and <base>/<n>/private for its profile.
_HEADER = b"Num RefCount Protocol Flags Type St Inode Path".split()


class Refused(Exception):
    """The probe can't run, or its own display isn't proven to be its own."""


class Interrupted(Exception):
    """A stop signal arrived."""


class blocked:
    """Hold the stop signals from here to the end of the block. A child started inside
    gets them unblocked again (`unblock_in_child`). One that came meanwhile is handled as
    the block ends, once what was started has been recorded."""

    def __enter__(self):
        self.mask = signal.pthread_sigmask(signal.SIG_BLOCK, Signals.STOP)

    def __exit__(self, *_):
        signal.pthread_sigmask(signal.SIG_SETMASK, self.mask)


def unblock_in_child(then=None):
    """A preexec_fn: the child must not inherit the blocked stop signals."""
    def preexec():
        signal.pthread_sigmask(signal.SIG_UNBLOCK, Signals.STOP)
        if then:
            then()
    return preexec


class Signals:
    """SIGTERM, SIGHUP and SIGINT raise Interrupted, except while `deferred`, when they are
    only remembered. During a launch the launcher handles them itself and tears the launch
    down; the wakeup fd still records them, so `check()` stops the probe after it."""
    STOP = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)

    def __init__(self):
        self.arrived, self.deferred, self.previous = False, False, {}

    def __enter__(self):
        # Blocked while installing, so a signal can't leave half of it in place. One that
        # came meanwhile raises once all is installed, and then everything is undone.
        try:
            with blocked():
                self.read, write = os.pipe()
                for fd in (self.read, write):
                    os.set_blocking(fd, False)
                self.write = write
                self.wakeup = signal.set_wakeup_fd(write)
                self.previous = {number: signal.signal(number, self._handle) for number in self.STOP}
                self.installed = True
        except Interrupted:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        if not getattr(self, "installed", False):
            return
        self.installed = False
        for number, handler in self.previous.items():
            signal.signal(number, handler)
        signal.set_wakeup_fd(self.wakeup)
        os.close(self.read)
        os.close(self.write)

    def _handle(self, *_):
        self.arrived = True
        if not self.deferred:
            self.deferred = True  # The first one starts the cleanup. Later ones mustn't stop it.
            raise Interrupted()

    def check(self):
        """Raise if a stop signal arrived, also one the launcher handled."""
        try:
            while data := os.read(self.read, 64):
                self.arrived = self.arrived or any(number in self.STOP for number in data)
        except BlockingIOError:
            pass
        if self.arrived:
            self.deferred = True
            raise Interrupted()


class XError(Exception):
    """The server answered a request with an error. `code` is X's error number."""

    def __init__(self, code):
        super().__init__(f"X error {code}")
        self.code = code


def _wait(condition, seconds=SECONDS):
    """Poll condition() until it is true or the time is up. Monotonic clock."""
    until = time.monotonic() + seconds
    while not (found := condition()) and time.monotonic() < until:
        time.sleep(0.05)
    return found


# --- Where it may run ---

def refusal(environ, *, platform=sys.platform, markers=WSL_MARKERS, release="/proc/sys/kernel/osrelease",
            xvfb=XVFB, chrome=None):
    """None if the probe may run, else why not. Only stats and reads files."""
    if platform != "linux":
        return "not Linux"
    if {"DISPLAY", "WAYLAND_DISPLAY"} & set(environ):
        return "unset DISPLAY and WAYLAND_DISPLAY"
    for marker in markers:
        try:
            os.lstat(marker)
            return "WSL: run this in the live CI job"
        except FileNotFoundError:
            pass
        except OSError:
            return "WSL: run this in the live CI job"  # Can't tell, so refuse.
    try:
        if b"microsoft" in Path(release).read_bytes().lower():
            return "WSL: run this in the live CI job"
    except OSError:
        return "kernel release unreadable"
    if not os.path.isfile(xvfb):
        return f"no {xvfb}"
    if chrome is None:
        return "no Chrome"
    return None


def unix_rows(text):
    """(inode, path) for each row of /proc/net/unix. An abstract path starts with "@".
    Raises ValueError for a table that doesn't look like one."""
    header, *rows = text.split(b"\n")
    if header.split() != _HEADER:
        raise ValueError("not a socket table")
    found = []
    for row in rows:
        fields = row.split(None, 7)
        if not fields:
            continue
        if len(fields) < 7 or not fields[6].isdigit():
            raise ValueError("malformed socket row")
        found.append((int(fields[6]), fields[7] if len(fields) == 8 else b""))
    return found


def slot_free(number, tmp, table):
    """Proven free: no lock file, no socket file and no abstract socket for the number."""
    if not FIRST <= number <= LAST:
        return False
    for path in (f"{tmp}/.X{number}-lock", f"{tmp}/.X11-unix/X{number}"):
        try:
            os.lstat(path)
            return False
        except FileNotFoundError:
            pass
    names = {f"@{tmp}/.X11-unix/X{number}".encode(), f"{tmp}/.X11-unix/X{number}".encode()}
    return not {path for _, path in unix_rows(table)} & names


def authority_entry(number, cookie):
    """One Xauthority record, the format Xvfb's -auth reads: FamilyLocal, host, display, name, data."""
    field = lambda data: struct.pack(">H", len(data)) + data
    return (struct.pack(">H", 256) + field(socket.gethostname().encode()) + field(str(number).encode())
            + field(b"MIT-MAGIC-COOKIE-1") + field(cookie))


# --- The X protocol, only what this probe needs ---

def _pad(data):
    return data + b"\0" * (-len(data) % 4)


class XClient:
    """One connection to the probe's own server, in the client's byte order (little-endian)."""

    def __init__(self, sock, cookie):
        self.sock, self.sequence, self.atoms, self._next = sock, 0, {}, 0
        name = b"MIT-MAGIC-COOKIE-1"
        sock.sendall(struct.pack("<BxHHHHxx", ord("l"), 11, 0, len(name), len(cookie)) + _pad(name) + _pad(cookie))
        head = self._read(8)
        extra = self._read(struct.unpack_from("<H", head, 6)[0] * 4)
        if head[0] != 1:
            raise Refused("the display refused the probe's cookie")
        self.base, self.mask = struct.unpack_from("<II", extra, 4)
        vendor, formats = struct.unpack_from("<H", extra, 16)[0], extra[21]
        self.root = struct.unpack_from("<I", extra, 32 + len(_pad(b"\0" * vendor)) + 8 * formats)[0]

    def _read(self, size):
        data = b""
        while len(data) < size:
            if not (chunk := self.sock.recv(size - len(data))):
                raise Refused("the display hung up")
            data += chunk
        return data

    def _request(self, opcode, data, detail=0, reply=True):
        """Send one request. With reply, return its 32 bytes and extra data. An error raises."""
        body = _pad(data)
        self.sock.sendall(struct.pack("<BBH", opcode, detail, 1 + len(body) // 4) + body)
        self.sequence = (self.sequence + 1) & 0xFFFF
        if not reply:
            return None
        while True:
            head = self._read(32)
            number = struct.unpack_from("<H", head, 2)[0]
            if head[0] == 0 and number == self.sequence:
                raise XError(head[1])
            if head[0] == 1 and number == self.sequence:
                return head, self._read(struct.unpack_from("<I", head, 4)[0] * 4)
            # An event, or an answer to an earlier request that had none: skip it.

    def sync(self):
        """GetInputFocus: once it answers, every request before it has been handled."""
        self._request(43, b"")

    def atom(self, name):
        if name not in self.atoms:
            data = name.encode()
            head, _ = self._request(16, struct.pack("<Hxx", len(data)) + data)
            self.atoms[name] = struct.unpack_from("<I", head, 8)[0]
        return self.atoms[name]

    def children(self, window):
        head, extra = self._request(15, struct.pack("<I", window))
        return list(struct.unpack_from(f"<{struct.unpack_from('<H', head, 16)[0]}I", extra))

    def attributes(self, window):
        """(map state, override-redirect). Map state 2 is viewable."""
        head, _ = self._request(3, struct.pack("<I", window))
        return head[26], bool(head[27])

    def property(self, window, name, kind=0):
        """The value's bytes, or None if the window has no such property."""
        head, extra = self._request(20, struct.pack("<IIIII", window, self.atom(name), kind, 0, 1024))
        if struct.unpack_from("<I", head, 8)[0] == 0:
            return None
        return extra[:struct.unpack_from("<I", head, 16)[0] * (head[1] // 8)]

    def extension(self, name):
        """The major opcode of an extension, or None."""
        data = name.encode()
        head, _ = self._request(98, struct.pack("<Hxx", len(data)) + data)
        return head[9] if head[8] else None

    def resource_version(self, opcode):
        """X-Resource's QueryVersion, asking for 1.2: (major, minor)."""
        head, _ = self._request(opcode, struct.pack("<BBxx", 1, 2), detail=0)
        return struct.unpack_from("<HH", head, 8)

    def client_pid(self, window, opcode):
        """The pid the server itself recorded for the client that made the window: X-Resource's
        QueryClientIds, LocalClientPID. No client can set this."""
        head, extra = self._request(opcode, struct.pack("<III", 1, window, 2), detail=4)
        offset = 0
        for _ in range(struct.unpack_from("<I", head, 8)[0]):
            _, mask, length = struct.unpack_from("<III", extra, offset)
            value = extra[offset + 12:offset + 12 + length]
            offset += 12 + length
            if mask == 2 and length == 4:
                return struct.unpack("<I", value)[0]
        return None

    def allow_local_user(self, name):
        """ChangeHosts: let local clients of this user in without a cookie. The browser phase
        gives Chrome XAUTHORITY=/dev/null, as WSLg needs. Still only this user's programs."""
        address = b"localuser\0" + name.encode()
        self._request(109, struct.pack("<BxH", 5, len(address)) + address, detail=0, reply=False)
        self.sync()

    def close_window(self, window):
        """What a window manager sends when a person clicks close: WM_DELETE_WINDOW."""
        protocols, delete = self.atom("WM_PROTOCOLS"), self.atom("WM_DELETE_WINDOW")
        event = struct.pack("<BBHII5I", 33, 32, 0, window, protocols, delete, 0, 0, 0, 0)
        self._request(25, struct.pack("<II", window, 0) + event, reply=False)
        self.sync()

    def look_alike(self, title, claimed_pid):
        """A mapped top-level window from this connection, with the review page's title, that
        claims to belong to `claimed_pid`. Any program of the user could make one."""
        window = self.base | (self._next & self.mask)
        self._next += 1
        self._request(1, struct.pack("<IIhhHHHHII", window, self.root, 10, 10, 400, 300, 0, 1, 0, 0), reply=False)
        for name, kind, fmt, value in (("WM_NAME", "STRING", 8, title.encode()),
                                       ("_NET_WM_NAME", "UTF8_STRING", 8, title.encode()),
                                       ("_NET_WM_PID", "CARDINAL", 32, struct.pack("<I", claimed_pid))):
            count = len(value) // (fmt // 8)
            self._request(18, struct.pack("<IIIBxxxI", window, self.atom(name), self.atom(kind), fmt, count) + value,
                          reply=False)
        self._request(8, struct.pack("<I", window), reply=False)
        self.sync()
        return window

    def destroy(self, window):
        self._request(4, struct.pack("<I", window), reply=False)
        self.sync()


def inventory(x, resource):
    """Every top-level window on the display: shown or not, the pid it claims, the pid the
    server recorded for its client, and its title. A window that vanished meanwhile is left out."""
    found = []
    for window in x.children(x.root):
        try:
            state, override = x.attributes(window)
            claimed = x.property(window, "_NET_WM_PID", x.atom("CARDINAL"))
            title = x.property(window, "_NET_WM_NAME") or x.property(window, "WM_NAME") or b""
            owner = x.client_pid(window, resource) if resource else None
        except XError as error:
            if error.code == 3:  # BadWindow: gone between the list and the question.
                continue
            raise
        found.append({"id": window, "shown": state == 2, "override": override, "owner": owner,
                      "claims": struct.unpack("<I", claimed)[0] if claimed and len(claimed) == 4 else None,
                      "title": title.decode("utf-8", "replace")})
    return found


def public(windows):
    """What may be printed about the windows: never a title, which could hold the URL."""
    return [{**{k: v for k, v in w.items() if k != "title"}, "titleMatches": w["title"].startswith(TITLE)}
            for w in windows]


def review_window(windows, family):
    """The one-window rule: exactly one shown window on the display, made by a process of the
    browser, with the page's title. ("one", window), or the refusal and None."""
    shown = [w for w in windows if w["shown"]]
    if not shown:
        return "no-window", None
    if len(shown) > 1:
        return "more-than-one-window", None
    (window,) = shown
    if window["owner"] not in family:
        return "not-the-browser", None
    if not window["title"].startswith(TITLE):
        return "other-title", None
    return "one", window


# --- The probe's own display ---

class PrivateX:
    """An Xvfb this probe starts and alone stops. `tmp` names where X keeps its lock and
    socket: /tmp for real, a test folder offline."""

    def __init__(self, base, *, xvfb=XVFB, tmp="/tmp", table="/proc/self/net/unix", numbers=None):
        self.base, self.xvfb, self.tmp, self.table = base, xvfb, tmp, table
        self.numbers = numbers or (lambda: random.SystemRandom().randint(FIRST, LAST))
        self.server = self.number = self.x = None
        self.created = {}  # path -> (dev, ino) of what the server made, for removal after a kill.

    def start(self):
        for _ in range(50):
            number = self.numbers()
            if slot_free(number, self.tmp, Path(self.table).read_bytes()):
                break
        else:
            raise Refused("no free display number")
        cookie = os.urandom(16)
        self.authority = authority = f"{self.base}/xauth-{number}"
        with os.fdopen(os.open(authority, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
            file.write(authority_entry(number, cookie))
        log = open(f"{self.base}/xvfb-{number}.log", "wb")
        try:
            # A stop signal inside Popen, after the fork, would leave a server nobody owns.
            with blocked():
                self.server = subprocess.Popen(
                    [self.xvfb, f":{number}", "-nolisten", "tcp", "-noreset", "-auth", authority, "-screen", "0", "1280x800x24"],
                    stdin=subprocess.DEVNULL, stdout=log, stderr=log, env={"PATH": "/usr/bin:/bin"}, cwd="/",
                    start_new_session=True,  # Ends with the probe.
                    preexec_fn=unblock_in_child(_EXEC["make_pdeathsig_preexec"]()))
                self.number = number
        finally:
            log.close()
        sock = _wait(self._listening, 10)
        if not sock:
            raise Refused("the probe's Xvfb did not start")
        self.x = XClient(sock, cookie)
        self.x.allow_local_user(_user())
        self.resource = self.x.extension("X-Resource")
        if self.resource is None or self.x.resource_version(self.resource) < (1, 2):
            raise Refused("Xvfb has no X-Resource 1.2, so a window's maker can't be told")
        return f":{number}"

    def alive(self):
        return self.server is not None and self.server.poll() is None

    def _listening(self):
        """A connected socket once this server's lock names it and it listens on the display's
        name, with the connection's peer proven to be it. Else None: try again."""
        if not self.alive():
            raise Refused("the probe's Xvfb exited")
        pid, lock = self.server.pid, f"{self.tmp}/.X{self.number}-lock"
        try:
            info = os.lstat(lock)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or Path(lock).read_bytes().strip() != str(pid).encode():
                return None
            held = {os.readlink(f"/proc/{pid}/fd/{fd}") for fd in os.listdir(f"/proc/{pid}/fd")}
            rows = unix_rows(Path(f"/proc/{pid}/net/unix").read_bytes())
        except (OSError, ValueError):
            return None
        self.created[lock] = _identity(info)
        names = {f"@{self.tmp}/.X11-unix/X{self.number}".encode(): "\0", f"{self.tmp}/.X11-unix/X{self.number}".encode(): ""}
        for inode, path in rows:
            if path in names and f"socket:[{inode}]" in held:
                if not names[path]:  # A file: remember it, to remove only that one after a kill.
                    try:
                        self.created[os.fsdecode(path)] = _identity(os.lstat(path))
                    except OSError:
                        return None
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    sock.settimeout(SECONDS)
                    sock.connect(names[path] + os.fsdecode(path).lstrip("@"))
                    peer = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0]
                except OSError:
                    sock.close()
                    return None
                if peer != pid:
                    sock.close()
                    raise Refused("another process answered on the probe's display")
                return sock
        return None

    def kill(self):
        """Only this server: SIGKILL its pid while it is still unreaped, then reap it."""
        if self.alive():
            self.server.kill()
        if self.server is not None:
            self.server.wait()

    def stop(self):
        """End the server, then remove the lock and socket file it made, if a kill left them."""
        if self.x is not None:
            self.x.sock.close()
        if self.alive():
            self.server.terminate()
            try:
                self.server.wait(3)
            except subprocess.TimeoutExpired:
                pass
        pid = self.server.pid if self.server is not None else None
        self.kill()
        if pid is not None and self.number is not None:
            # Stopped before the lock was recorded: it is ours if it names the server just reaped.
            lock = f"{self.tmp}/.X{self.number}-lock"
            try:
                info = os.lstat(lock)
                if (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and lock not in self.created
                        and Path(lock).read_bytes().strip() == str(pid).encode()):
                    self.created[lock] = _identity(info)
            except OSError:
                pass
        for path, identity in self.created.items():
            try:
                if _identity(os.lstat(path)) == identity:
                    os.unlink(path)
            except OSError:
                pass  # Already gone, or not ours any more.


def _identity(info):
    """A file, as made: an inode number alone can be reused by the next file."""
    return info.st_dev, info.st_ino, info.st_ctime_ns, stat.S_IFMT(info.st_mode)


def _user():
    """This user's login name, from the password file. The environment isn't asked."""
    for line in Path("/etc/passwd").read_text().splitlines():
        fields = line.split(":")
        if len(fields) > 2 and fields[2] == str(os.getuid()):
            return fields[0]
    raise Refused("this user has no name in /etc/passwd")


class OwnSeat:
    """Stands in for lib/strict-launcher-seat.py on the private display: the same server,
    with the same lock, as at the first check. Fails for good once it fails."""

    def __init__(self, display):
        self.display, self.failed = display, None

    def check(self):
        if self.failed is None:
            try:
                same = all(_identity(os.lstat(p)) == i for p, i in self.display.created.items())
            except OSError:
                same = False
            if not (self.display.alive() and same):
                self.failed = "evidence-invalid"
        return self.failed


# --- The scenarios ---

def scenarios(node, chrome, base, browser_probe, *, disk, browser_phase=None, make_display=PrivateX,
              signals=None, progress=None):
    """Each runs one launch with the real listener and browser phase in window mode.
    Offline tests pass stand-ins for the browser probe, the phase and the display.
    progress["launched"] turns true when the first launch begins."""
    BP = browser_probe
    B = browser_phase or runpy.run_path(str(ROOT / "lib/strict-launcher-browser.py"))
    out, checks = {}, {}
    progress = {} if progress is None else progress
    signals = signals or types.SimpleNamespace(check=lambda: None, deferred=False)
    display = make_display(base)
    try:
        return _scenarios(node, chrome, base, disk, BP, B, display, out, checks, make_display, signals, progress)
    finally:
        signals.deferred = True
        display.stop()  # Also if it never started.


def _scenarios(node, chrome, base, disk, BP, B, display, out, checks, make_display, signals, progress):
    name = display.start()
    x = display.x
    shown = lambda: [w for w in inventory(x, display.resource) if w["shown"]]
    checks["nothing is shown before the launch"] = shown() == []

    launches = []

    def launch(label, during, server=display):
        """Run one launch. during(scope pid, family, the review window) runs in the agent slot."""
        signals.check()
        progress["launched"] = True
        launches.append(label)
        if len(launches) > LAUNCHES:
            raise ValueError("more launches than LAUNCHES")  # Their paths were checked for that many.
        # The browser probe's Probe keeps its stores and profile in one folder. Here the
        # stores go on disk, which they require, and the profile on tmpfs, which the window
        # mode requires: Probe's own private/ stays unused.
        folder, private = f"{disk}/{len(launches)}", f"{base}/{len(launches)}"  # Short: see tmpfs_base.
        os.mkdir(folder, 0o700)
        os.mkdir(private, 0o700)
        probe, seen = BP["Probe"](folder, node, chrome), {}
        probe.private = private + "/private"
        os.mkdir(probe.private, 0o700)
        adapter = B["_adapter"](f":{server.number}", PHRASE, OwnSeat(server))

        def agent(context):
            scope = context.published("browser").process.pid
            last = {}

            def look():  # Asked again each time: helpers may still be starting.
                family, windows = BP["family"](scope), inventory(server.x, server.resource)
                last.update(family=family, windows=windows)
                last["rule"], last["window"] = review_window(windows, family)
                return last["rule"] == "one"
            found = _wait(look, 5)  # What is reported and used is the observation that answered.
            seen.update(windows=public(last["windows"]), rule=last["rule"], family=sorted(last["family"]))
            if found:
                seen.update(during(scope, last["family"], last["window"]) or {})
            return {"phase": context.phase, "ok": False, "code": "prerequisite-unavailable"}
        seen["result"] = probe.run(adapter, agent)
        signals.check()  # The launcher may have handled a stop signal: end here, cleaned up.
        seen["gone"] = _wait(lambda: not set(seen.get("family", ())) & set(BP["processes"]()), 5)
        seen["profileEmpty"] = os.listdir(probe.private) == []
        if server.alive():
            seen["shownAfter"] = _wait(lambda: not shown(), 5) is True and shown() == []
        out[label] = seen
        return seen

    def executable(pid):
        """Only the program's name: a command line can hold the review URL."""
        try:
            return os.path.basename(os.readlink(f"/proc/{pid}/exe"))
        except OSError:
            return None

    def ended(scope):
        """The scope ended by itself: a zombie its owner hasn't reaped yet, or gone."""
        return _wait(lambda: BP["processes"]().get(scope, (0, "Z"))[1] == "Z")

    def clean(seen):
        return (seen["result"].get("cleanup") == "stopped" and seen["gone"] and seen["profileEmpty"]
                and seen.get("shownAfter", True))

    # 1. The window opens once, made by the browser, and is gone after a normal stop.
    seen = launch("opens", lambda scope, family, window: {"ownerInFamily": window["owner"] in family,
                                                          "claimInFamily": window["claims"] in family})
    checks["one window, made by the browser, with the page's title"] = seen["rule"] == "one" and seen.get("ownerInFamily")
    checks["normal stop: no window, process or profile left"] = clean(seen)

    # 2. A person closes it, as a window manager asks: Chrome exits and the scope clears up.
    def close(scope, family, window):
        x.close_window(window["id"])
        return {"scopeEnded": bool(ended(scope)), "windowGone": bool(_wait(lambda: not shown()))}
    seen = launch("closed", close)
    checks["closing the window ends the browser and its scope"] = seen.get("scopeEnded") and seen.get("windowGone")
    checks["after a close: no process or profile left"] = clean(seen)

    # 3. Chrome itself is killed: its window goes with its connection, and the scope clears up.
    def crash(scope, family, window):
        # The browser is the window's maker as the X server recorded it, not a guess from
        # command lines: Chrome has other direct children without --type= (its crash handler).
        table, owner = BP["processes"](), window["owner"]
        if not (owner in family and table.get(owner, (0,))[0] == scope and window["claims"] == owner):
            return {"browserFound": False, "ownerIsMember": owner in family,
                    "members": sorted([table.get(p, (0,))[0], executable(p)] for p in family)}
        os.kill(owner, signal.SIGKILL)
        return {"browserFound": True, "scopeEnded": bool(ended(scope)), "windowGone": bool(_wait(lambda: not shown()))}
    seen = launch("crashed", crash)
    checks["a crashed browser ends its scope and its window"] = seen.get("browserFound") and seen.get("scopeEnded") and seen.get("windowGone")
    checks["after a crash: no process or profile left"] = clean(seen)

    # 4. A second window with the page's title, claiming the browser's pid. The rule sees it,
    # and sees that the server recorded another maker. The control: without it, one window again.
    def second(scope, family, window):
        fake = x.look_alike(TITLE, window["owner"])
        both = inventory(x, display.resource)
        rule = review_window(both, family)[0]
        extra = [w for w in both if w["id"] == fake]
        x.destroy(fake)
        return {"withSecond": rule, "browser": window["owner"], "secondClaims": [w["claims"] for w in extra],
                "secondOwner": [w["owner"] for w in extra],
                "afterRemoval": review_window(inventory(x, display.resource), family)[0]}
    seen = launch("second", second)
    checks["a second window with the same title is refused"] = (
        seen.get("withSecond") == "more-than-one-window" and seen.get("secondOwner") == [os.getpid()]
        and seen.get("secondClaims") == [seen.get("browser")])
    checks["the rule accepts one window again once it is gone"] = seen.get("afterRemoval") == "one"
    checks["after a second window: no process or profile left"] = clean(seen)

    # 5. The display goes away. Chrome is expected to exit with it (not known yet).
    lost = make_display(base)
    try:
        lost.start()

        def lose(scope, family, window):
            lost.kill()
            return {"scopeEnded": bool(ended(scope))}
        seen = launch("displayLost", lose, lost)
        checks["a lost display ends the browser and its scope"] = seen.get("scopeEnded")
        checks["after a lost display: no process or profile left"] = (
            seen["result"].get("cleanup") == "stopped" and seen["gone"] and seen["profileEmpty"])
    finally:
        deferred, signals.deferred = signals.deferred, True
        lost.stop()
        signals.deferred = deferred
    signals.check()
    checks["nothing is shown at the end"] = shown() == []
    out["display"] = name
    return out, checks


def tmpfs_base(bases=TMPFS_BASES, on_tmpfs=None, limit=None):
    """A new 0700 folder on the first base that is tmpfs and short enough: the window mode
    requires tmpfs, and refuses a profile folder longer than _MAX_PRIVATE bytes."""
    if on_tmpfs is None or limit is None:
        B = runpy.run_path(str(ROOT / "lib/strict-launcher-browser.py"))
        on_tmpfs, limit = on_tmpfs or B["_on_tmpfs"], limit or B["_MAX_PRIVATE"]
    check = on_tmpfs
    for parent in bases:
        try:
            folder = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        except OSError:
            continue
        try:
            if check(folder):
                made = tempfile.mkdtemp(prefix="skel-window-", dir=parent)
                if len(os.fsencode(f"{made}/{LAUNCHES}/private")) <= limit:
                    return made
                os.rmdir(made)  # Too long for a profile: try the next base.
        finally:
            os.close(folder)
    raise Refused("no tmpfs for the profile, or its path is too long")


def _on_ext4(folder):
    """Whether the open directory is on ext4, the only file system the stores accept."""
    info = ctypes.create_string_buffer(256)  # struct statfs, which starts with a long f_type.
    return (ctypes.CDLL(None, use_errno=True).fstatfs(folder, info) == 0
            and ctypes.c_long.from_buffer(info).value == _EXT4_MAGIC)


def disk_base(bases=DISK_BASES, on_ext4=_on_ext4):
    """A new 0700 folder for the stores, on the first base that is ext4."""
    for parent in bases:
        try:
            folder = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        except OSError:
            continue
        try:
            if on_ext4(folder):
                return tempfile.mkdtemp(prefix="skel-window-", dir=parent)
        finally:
            os.close(folder)
    raise Refused("no ext4 folder for the stores")


def main(node):
    """Stop signals are handled from the start, before anything is made."""
    try:
        with Signals() as signals:
            return _main(node, signals)
    except Interrupted:
        print(json.dumps({"result": "interrupted"}))
        return 1


def _main(node, signals):
    BP = runpy.run_path(str(ROOT / "test/live/strict-launcher-browser-probe.py"))
    chrome = next((c for c in BP["CHROMES"] if os.path.isfile(c)), None)
    if why := refusal(os.environ, chrome=chrome):
        print(json.dumps({"result": "unsupported", "reason": why}))
        return 2
    before = BP["leftovers"]()
    record = {"chromeSha256": hashlib.sha256(Path(chrome).read_bytes()).hexdigest()}
    for label, binary in (("chrome", chrome),):  # Xvfb has no version option.
        try:
            with blocked():  # So it can't be left running: run() reaps it before the block ends.
                run = subprocess.run([binary, "--version"], capture_output=True,
                                     env={"PATH": "/usr/bin:/bin"}, stdin=subprocess.DEVNULL, timeout=10,
                                     preexec_fn=unblock_in_child())
            record[label + "Version"] = (run.stdout + run.stderr).decode(errors="replace").strip().splitlines()[:2]
        except (OSError, subprocess.SubprocessError):
            record[label + "Version"] = None
    base = disk = None
    try:
        with blocked():  # The folders are recorded before a signal can end the run.
            base = tmpfs_base()
            disk = disk_base()
    except Refused as error:
        if base is not None:
            shutil.rmtree(base, ignore_errors=True)
        print(json.dumps({"result": "unsupported", "reason": str(error)}))
        return 2
    finally:
        if signals.arrived:
            for made in (base, disk):
                if made is not None:
                    shutil.rmtree(made, ignore_errors=True)
    return run_probe(lambda signals, progress: scenarios(node, chrome, base, BP, disk=disk, signals=signals,
                                                         progress=progress),
                     (base, disk), record, lambda: sorted(BP["leftovers"]() - before), signals)


def run_probe(run, base, record, new_in_tmp=lambda: [], signals=None):
    """Run the scenarios with stop signals handled, remove `base` (a folder or a tuple of
    them), print one JSON report and return the exit code. A refusal is exit 2 only before
    the first launch."""
    folders = (base,) if isinstance(base, str) else tuple(base)
    if signals is None:
        try:
            with Signals() as own:
                return run_probe(run, base, record, new_in_tmp, own)
        except Interrupted:
            for folder in folders:
                shutil.rmtree(folder, ignore_errors=True)
            print(json.dumps({"result": "interrupted", **record}))
            return 1
    progress = {}
    try:
        try:
            out, checks = run(signals, progress)
        finally:
            signals.deferred = True
            for folder in folders:
                shutil.rmtree(folder, ignore_errors=True)
    except Interrupted:
        print(json.dumps({"result": "interrupted", **record}))
        return 1
    except Refused as error:
        launched = progress.get("launched", False)
        print(json.dumps({"result": "failed" if launched else "unsupported", "reason": str(error), **record}))
        return 1 if launched else 2
    except Exception as error:  # A bug in the probe: the display and folder are gone already.
        # Its type and where, not its message: a message could hold a review URL.
        where = [f"{Path(f.filename).name}:{f.lineno}" for f in traceback.extract_tb(error.__traceback__)]
        print(json.dumps({"result": "failed", "error": type(error).__name__, "where": where, **record}))
        return 1
    if signals.arrived:  # It came during cleanup, which finished first.
        print(json.dumps({"result": "interrupted", **record}))
        return 1
    out["newInTmp"] = new_in_tmp()  # Not a check: any other browser adds names too.
    passed = all(checks.values())
    print(json.dumps({"result": "passed" if passed else "failed", "checks": checks, **record, **out}, indent=1, default=str))
    return 0 if passed else 1


if __name__ == "__main__":
    if len(sys.argv) != 2 or not sys.argv[1].startswith("/"):
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1]))
