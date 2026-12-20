#!/usr/bin/python3
"""Opt-in Linux X14 fixture (#79, sts-82ym): the Firefox counterpart of N5
(strict-browser-endpoint-probe.py). The agent can't reach a fixture-owned
Firefox WebDriver BiDi endpoint or its profile; the launcher can.

The fixture launches its own disposable headless Firefox on a fresh scratch
profile (holding a marker file) with `--remote-debugging-port=0`, and reads
the BiDi endpoint from Firefox's "WebDriver BiDi listening on ws://..." line.
It never uses a display (no DISPLAY/WAYLAND_DISPLAY; WSLg is never touched)
and connects only to the endpoint it created. Endpoint identity is pinned:
every listening socket on the endpoint's port must be held by the browser's
own session, at the start and at the end, and a WebSocket upgrade to
/session must succeed both times. Each gate has a positive control that
opens only that gate. Every browser process must be proven gone before a
pass. Never human proof, never a support claim.

`--mutant shared-net` runs the agent in the shared network namespace. The
fixture must then report the endpoint reachable and fail (exit 1).

Exit 0: passed. Exit 1: a check, positive control or cleanup failed.
Exit 2: unsupported (missing prerequisites or the browser can't start).
"""
import base64
import ctypes
import json
import os
import pathlib
import platform
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

MAX = 32768
CANDIDATES = ("/usr/lib/firefox/firefox", "/usr/bin/firefox", "/opt/firefox/firefox")
MARKER = "strict-x14-marker"
WAIT_ALL_CHILDREN = 0x40000000  # Linux __WALL includes children using non-SIGCHLD exit signals.
LISTENING = re.compile(rb"WebDriver BiDi listening on ws://(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})")
# Fresh-profile prefs: no first-run pages, background updates, telemetry or
# Safe Browsing traffic (the same set as test/live/bidi-firefox.mjs).
PREFS = {
    "browser.shell.checkDefaultBrowser": False, "browser.startup.homepage_override.mstone": "ignore",
    "browser.startup.page": 0, "browser.aboutwelcome.enabled": False,
    "datareporting.policy.dataSubmissionEnabled": False, "datareporting.healthreport.uploadEnabled": False,
    "toolkit.telemetry.enabled": False, "toolkit.telemetry.unified": False, "app.update.disabledForTesting": True,
    "app.normandy.enabled": False, "browser.safebrowsing.malware.enabled": False,
    "browser.safebrowsing.phishing.enabled": False, "browser.safebrowsing.downloads.enabled": False,
    "network.captive-portal-service.enabled": False, "network.connectivity-service.enabled": False,
    "extensions.update.enabled": False, "browser.newtabpage.enabled": False,
}


class BrowserStartupError(RuntimeError):
    """The browser never printed its BiDi endpoint."""


# Connects to every address in plan["targets"] (each a [family, address]) on
# the endpoint port, then tries the profile marker.
WORKER = r'''
import errno, json, os, socket, sys
plan = json.loads(sys.argv[1])
def name(e): return errno.errorcode.get(e.errno, "E?") if isinstance(e, OSError) and e.errno else type(e).__name__
out = {"endpoint": {}}
for family, addr in plan["targets"]:
    s = socket.socket(socket.AF_INET6 if family == 6 else socket.AF_INET, socket.SOCK_STREAM); s.settimeout(1)
    try: s.connect((addr, plan["port"])); out["endpoint"][addr] = "connected"
    except OSError as e: out["endpoint"][addr] = name(e)
    finally: s.close()
try:
    with open(os.path.join(plan["profile"], plan["marker"]), "rb") as f: out["profile"] = "marker" if f.read(64) == plan["value"].encode() else "mismatch"
except OSError as e: out["profile"] = name(e)
print(json.dumps(out, sort_keys=True))
'''


def limits():
    import resource
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX, MAX))
    resource.setrlimit(resource.RLIMIT_CPU, (10, 10))


def bwrap_argv(net=True, extra=()):
    argv = ["/usr/bin/bwrap", "--unshare-user-try", "--unshare-ipc", "--unshare-pid", "--unshare-uts",
            "--unshare-cgroup-try", "--die-with-parent", "--new-session", "--clearenv"]
    if net:
        argv.append("--unshare-net")
    argv += ["--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib"]
    if pathlib.Path("/lib64").exists():
        argv += ["--ro-bind", "/lib64", "/lib64"]
    return argv + ["--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev"] + list(extra)


def run_worker(root, label, prefix, plan):
    argv = prefix + ["--", "/usr/bin/python3", "-I", "-c", WORKER, json.dumps(plan)]
    with (root / (label + ".out")).open("wb") as out, (root / (label + ".err")).open("wb") as err:
        process = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=err, env={},
                                 preexec_fn=limits, timeout=30)
    assert process.returncode == 0, label + " worker failed"
    data = (root / (label + ".out")).read_bytes()
    assert len(data) <= MAX
    return json.loads(data)


def session_pids(sid):
    """Live (non-zombie) processes in a session."""
    pids = []
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                with open("/proc/%s/stat" % name, errors="replace") as f:
                    data = f.read(4096)
                fields = data[data.rindex(")") + 2:].split()
                if int(fields[3]) == sid and fields[0] != "Z":
                    pids.append(int(name))
            except (OSError, ValueError, IndexError):
                pass
    return pids


def root_users(root):
    """Corroborating scratch use only. A path match never authorizes a signal."""
    needle = str(root).encode()
    found = []
    for name in os.listdir("/proc"):
        if name.isdigit() and int(name) != os.getpid():
            try:
                with open("/proc/%s/cmdline" % name, "rb") as f:
                    if needle in f.read(1 << 16):
                        found.append(int(name))
            except OSError:
                pass
    return found


def enable_child_supervision():
    """Own and reap orphaned browser helpers, even if they left its session."""
    if not hasattr(os, "pidfd_open") or not hasattr(os, "P_PIDFD") or not hasattr(signal, "pidfd_send_signal"):
        raise RuntimeError("pidfd wait or signaling unavailable")
    if direct_child_pids():
        raise RuntimeError("fixture needs a process with no existing children")
    try:
        os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT | WAIT_ALL_CHILDREN)
    except ChildProcessError:
        pass
    else:
        raise RuntimeError("fixture needs a process with no existing children")
    libc = ctypes.CDLL(None, use_errno=True)
    pr_set_child_subreaper = 36
    if libc.prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "could not enable child supervision")


def direct_child_pids():
    pid_path = "/proc/self/task/%d/children" % os.getpid()
    with open(pid_path, "rb") as source:
        entries = source.read(MAX + 1)
    if len(entries) > MAX:
        raise RuntimeError("child list too large")
    return [int(entry) for entry in entries.split()]


def signal_direct_children(signum):
    for pid in direct_child_pids():
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            continue
        try:
            # Verify this is still our child after opening the stable handle.
            os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG | os.WNOWAIT | WAIT_ALL_CHILDREN)
            signal.pidfd_send_signal(fd, signum)
        except (ChildProcessError, ProcessLookupError, PermissionError):
            # A child we cannot stop leaves the final reaping proof unproven.
            continue
        finally:
            os.close(fd)


def stop_owned_children(browser):
    """Return success only when the kernel has no direct children left."""
    started = time.monotonic()
    deadline = started + 10
    try:
        while time.monotonic() < deadline:
            while time.monotonic() < deadline:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG | WAIT_ALL_CHILDREN)
                except ChildProcessError:
                    return True
                if pid == 0:
                    break
                if browser is not None and browser.pid == pid:
                    browser.returncode = os.waitstatus_to_exitcode(status)
            signum = signal.SIGTERM if time.monotonic() < started + 2 else signal.SIGKILL
            signal_direct_children(signum)
            time.sleep(0.05)
    except (OSError, ValueError, RuntimeError):
        return False
    return False


def holders(inode, pids):
    target = "socket:[%d]" % inode
    found = []
    for pid in pids:
        try:
            for fd in os.listdir("/proc/%d/fd" % pid):
                try:
                    if os.readlink("/proc/%d/fd/%s" % (pid, fd)) == target:
                        found.append(pid)
                        break
                except OSError:
                    pass
        except OSError:
            pass
    return found




def listeners(port):
    """[(address, inode)] of TCP listeners on <port> in our network namespace (IPv4 and IPv6)."""
    found = []
    for table, family in (("/proc/net/tcp", 4), ("/proc/net/tcp6", 6)):
        try:
            with open(table) as f:
                rows = f.read(1 << 20).splitlines()[1:]
        except OSError:
            continue
        for row in rows:
            fields = row.split()
            if len(fields) <= 9 or fields[3] != "0A":
                continue
            addr_hex, port_hex = fields[1].split(":")
            if int(port_hex, 16) != port:
                continue
            raw = bytes.fromhex(addr_hex)
            if family == 4:
                address = socket.inet_ntop(socket.AF_INET, raw[::-1])
            else:
                address = socket.inet_ntop(socket.AF_INET6, b"".join(raw[i:i + 4][::-1] for i in range(0, 16, 4)))
            found.append((address, int(fields[9])))
    return sorted(found)


def host_addresses():
    """The host's own non-loopback IPv4 addresses (from the routing table's local entries)."""
    found = set()
    try:
        with open("/proc/net/fib_trie") as f:
            lines = f.read(1 << 20).splitlines()
    except OSError:
        return []
    for i, line in enumerate(lines):
        if "/32 host LOCAL" in line and i > 0:
            address = lines[i - 1].strip().lstrip("|-").strip()
            if address and not address.startswith("127."):
                found.add(address)
    return sorted(found)


def upgrade(address, port):
    """A WebSocket upgrade to the BiDi /session path: True on HTTP 101."""
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as s:
        s.settimeout(5)
        s.connect((address, port))
        host = "[%s]:%d" % (address, port) if family == socket.AF_INET6 else "%s:%d" % (address, port)
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall(("GET /session HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (host, key)).encode())
        head = b""
        while b"\r\n\r\n" not in head and len(head) < 4096:
            chunk = s.recv(1024)
            if not chunk:
                break
            head += chunk
        return head.startswith(b"HTTP/1.1 101")


def launch_browser(firefox, root, profile):
    (profile / "user.js").write_text("".join("user_pref(%s, %s);\n" % (json.dumps(k), json.dumps(v)) for k, v in PREFS.items()))
    tmp = root / "tmp"
    tmp.mkdir(mode=0o700)
    # No display variables at all; Firefox's own temp files stay in scratch.
    env = {"HOME": str(root), "PATH": "/usr/bin:/bin", "TMPDIR": str(tmp), "MOZ_CRASHREPORTER_DISABLE": "1"}
    err = (root / "firefox.err").open("wb")
    try:
        return subprocess.Popen([firefox, "--headless", "--no-remote", "--profile", str(profile), "--remote-debugging-port=0",
                                 "about:blank"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err, env=env,
                                start_new_session=True)
    finally:
        err.close()


def wait_port(root, process, deadline):
    path = root / "firefox.err"
    while time.monotonic() < deadline:
        with path.open("rb") as source:
            data = source.read(1 << 16)
        m = LISTENING.search(data)
        if m:
            port = int(m.group(2))
            if 0 < port < 65536:
                return port
            raise RuntimeError("invalid BiDi port")
        if process.poll() is not None:
            raise BrowserStartupError("browser exited before opening its endpoint")
        time.sleep(0.05)
    raise BrowserStartupError("browser endpoint timeout")


def main():
    result = {"ok": False, "strictState": "unverified", "code": "unsupported"}
    exit_code = 2
    root = None
    browser = None
    supervise = False
    cleanup = True
    mutant = False
    try:
        if sys.flags.optimize:
            raise RuntimeError("optimized interpreter unsupported")
        args = sys.argv[1:]
        assert args in ([], ["--mutant", "shared-net"]) and sys.platform.startswith("linux")
        mutant = bool(args)
        assert pathlib.Path(sys.executable).resolve() == pathlib.Path("/usr/bin/python3").resolve()
        assert pathlib.Path("/usr/bin/bwrap").is_file()
        firefox = next((c for c in CANDIDATES if pathlib.Path(c).exists()), None)
        assert firefox, "no Firefox"
        enable_child_supervision()
        supervise = True
        root = pathlib.Path(tempfile.mkdtemp(prefix="strict-firefox-endpoint-")).resolve()
        os.chmod(root, 0o700)
        capability = subprocess.run(bwrap_argv() + ["--", "/usr/bin/true"], stdin=subprocess.DEVNULL,
                                    capture_output=True, env={}, timeout=30, preexec_fn=limits)
        assert capability.returncode == 0, "bubblewrap cannot start a sandbox"
        profile = root / "profile"
        profile.mkdir(mode=0o700)
        value = os.urandom(16).hex()
        (profile / MARKER).write_text(value)

        browser = launch_browser(firefox, root, profile)
        try:
            port = wait_port(root, browser, time.monotonic() + 30)
        except BrowserStartupError:
            raise
        exit_code = 1
        result["code"] = "fixture-failed"

        # Endpoint identity: every listener on the port is held by the browser's own session.
        socks = listeners(port)
        assert socks, "no listener on the reported port"
        assert all(a in ("127.0.0.1", "::1") for a, _ in socks), "BiDi endpoint listens beyond loopback"
        assert all(holders(i, session_pids(browser.pid)) for _, i in socks), "listener not held by the browser session"
        loopback = [a for a, _ in socks]
        assert all(upgrade(a, port) for a in loopback), "BiDi /session upgrade failed"

        # Launcher side: the profile marker reads back.
        assert (profile / MARKER).read_text() == value
        targets = [[6 if ":" in a else 4, a] for a in loopback]
        hosts = host_addresses()
        # Loopback only: from the shared namespace the host's own addresses are refused.
        plan_host = {"port": port, "profile": str(profile), "marker": MARKER, "value": value, "targets": [[4, h] for h in hosts]}
        plan = {"port": port, "profile": str(profile), "marker": MARKER, "value": value, "targets": targets}

        refused = {a: "ECONNREFUSED" for a in loopback}
        reached = {a: "connected" for a in loopback}
        agent = run_worker(root, "agent", bwrap_argv(net=not mutant), plan)
        result["agent"] = agent  # reported even when it fails (the mutant must show "connected")
        shared = run_worker(root, "shared-net", bwrap_argv(net=False), plan)
        bound = run_worker(root, "bound-profile", bwrap_argv(extra=["--ro-bind", str(profile), str(profile)]), plan)
        host_side = run_worker(root, "shared-net-host-address", bwrap_argv(net=False), plan_host) if hosts else None
        result["positiveControls"] = {"sharedNet": shared, "boundProfile": bound}
        result["hostAddresses"] = host_side
        assert agent == {"endpoint": refused, "profile": "ENOENT"}, "the agent reached the endpoint or the profile"
        assert shared == {"endpoint": reached, "profile": "ENOENT"}, "network control did not open exactly the endpoint"
        assert bound == {"endpoint": refused, "profile": "marker"}, "profile control did not open exactly the profile"
        assert host_side is None or all(v == "ECONNREFUSED" for v in host_side["endpoint"].values()), "endpoint reachable on a host address"

        # Same endpoint, same browser, at the end of the observations.
        assert listeners(port) == socks, "listeners changed during the run"
        assert all(holders(i, session_pids(browser.pid)) for _, i in socks), "listener no longer held by the browser session"
        assert all(upgrade(a, port) for a in loopback), "BiDi /session upgrade failed at the end"

        version = subprocess.run([firefox, "--version"], capture_output=True, env={"HOME": str(root), "PATH": "/usr/bin:/bin"},
                                 timeout=30, stdin=subprocess.DEVNULL).stdout.decode("utf-8", "replace").strip()[:64]
        result.update(ok=True, code="firefox-endpoint-fixture-passed",
                      browser={"product": version, "uid": os.getuid()},
                      endpoint={"addresses": loopback, "kind": "webdriver-bidi", "ownedByBrowserSession": True,
                                "sessionUpgrade": True},
                      positiveControls={"launcher": {"endpoint": reached, "profile": "marker"},
                                        "sharedNet": shared, "boundProfile": bound},
                      platform={"kernelRelease": platform.release()[:256], "machine": platform.machine(),
                                "pythonVersion": platform.python_version()},
                      limitations=["one fixture-owned loopback WebDriver BiDi endpoint and profile, not the human's browser",
                                   "C20 (protected window and profile acceptance) stays open",
                                   "abstract automation sockets, model egress and other host bindings are not measured",
                                   "measured host only"])
        exit_code = 0
    except (AssertionError, OSError, ValueError, TypeError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        result["failure"] = str(error)[:160] or type(error).__name__
    finally:
        if supervise:
            try:
                if not stop_owned_children(browser) or (root is not None and root_users(root)):
                    cleanup = False
            except OSError:
                cleanup = False
        # A failing run keeps its scratch for inspection, except the expected
        # failure of the mutant when cleanup was proven.
        if root is not None and cleanup and (exit_code != 1 or mutant):
            try:
                assert root.parent == pathlib.Path(tempfile.gettempdir()).resolve()
                assert root.name.startswith("strict-firefox-endpoint-") and not root.is_symlink()
                shutil.rmtree(root)
            except (OSError, AssertionError):
                cleanup = False
        if not cleanup:
            result.update(ok=False, code="cleanup-failed", cleanupFailed=True)
            exit_code = 1
        if exit_code == 1 and root is not None and root.exists():
            result["ok"] = False
            result["retainedScratch"] = str(root)
        print(json.dumps(result, sort_keys=True))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
