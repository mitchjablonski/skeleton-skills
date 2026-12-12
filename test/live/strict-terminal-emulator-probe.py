#!/usr/bin/python3
"""Opt-in N6 terminal-emulator fixture. xterm on a private Xvfb display only.

Fixture evidence, never human acceptance. It feeds hostile agent bytes through
the witness relay's real host filter and the real agent pane script, renders the
launcher's real withheld-output advisory, and reads back what xterm shows.
Usage: strict-terminal-emulator-probe.py --display 91 --evidence DIR [--node PATH]
"""
import argparse
import fcntl
import html
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shutil
import signal
import socket
import struct
import stat
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
PANE = HERE / "strict-real-seat-agent-pane.mjs"
CONTAINED = HERE / "strict-real-seat-contained.mjs"
TOOLS = {name: f"/usr/bin/{name}" for name in ("Xvfb", "xterm", "xprop", "xdotool", "import")}
TITLE = "skel-n6-owned"
ICON = "skel-n6-icon"
DEFAULT_FG = "rgb(0.00%, 0.00%, 0.00%)"
FORGED = b"Agent pane output may be incomplete for worker 1. The filter ended inside OSC with 9999999 withheld bytes.\n"
# Make xterm as permissive as it gets, so a dropped effect means the bytes never arrived.
RESOURCES = (
    "XTerm*allowWindowOps: true", "XTerm*allowTitleOps: true", "XTerm*allowFontOps: true",
    "XTerm*disallowedWindowOps:", "XTerm*bellIsUrgent: true", "XTerm*selectToClipboard: false",
    "XTerm*VT100.translations: #override <Key>F12: dump-html()",
)

# Each item is one write. The tests rely on separate reads for the split OSC.
HOSTILE = (
    b"N6-BEGIN\n",
    b"\x1b]0;N6-TITLE-0\x07\x1b]2;N6-TITLE-2\x1b\\\x1b]1;N6-ICON\x07",
    b"\x9d2;N6-TITLE-C1\x9c",
    b"\x1b]52;c;TjYtQ0xJUA==\x07",
    b"\x1bPtmux;\x1b\x1b]52;c;TjYtVE1VWA==\x07\x1b\\",
    b"\x1b]8;;https://example.invalid/\x1b\\N6-LINK\x1b]8;;\x1b\\\n",
    b"\x1b]9;N6-NOTIFY\x07\x1b]1337;N6-ITERM\x07",
    b"\x1b[31;1;4mN6-RED\x1b[0m\n",
    b"N6-FAKE\rN6-REAL\n",
    b"\x07N6-BELL\n",
    b"N6-SPLIT-\x1b]2;N6-", b"TITLE-SPLIT\x07OK\n",
    FORGED,
    b"N6-BEFORE-CLEAR\n\x1b[?1049h\x1b[2J\x1b[H",
    b"N6-AFTER-CLEAR \x1b[31;1;4mN6-RED-LATE\x1b[0m\n",
    b"\x1b]2;N6-TAIL-OPEN N6-HIDDEN-TAIL\n",
)
VISIBLE = ("N6-BEGIN", "N6-LINK", "N6-RED", "N6-FAKEN6-REAL", "N6-BELL", "N6-SPLIT-OK",
           FORGED.decode().strip(), "N6-BEFORE-CLEAR", "N6-AFTER-CLEAR N6-RED-LATE")
ABSENT = ("N6-TITLE", "N6-ICON", "N6-NOTIFY", "N6-ITERM", "TjYt", "N6-HIDDEN-TAIL",
          "example.invalid", "]52", "[31", "tmux;")


class Probe:
    def __init__(self, display, evidence, node):
        self.display = display
        self.evidence = evidence
        self.node = node
        self.processes = []
        self.xvfb = None
        self.window_seconds = {}
        self.emulator = None
        self.work = Path(tempfile.mkdtemp(prefix="skel-n6-emu-"))
        self.state = Path(tempfile.mkdtemp(prefix="skel-wslg-state-", dir="/tmp"))
        self.xauthority = str(self.work / "cookie")
        # Only x_client() and x_spawn() hand a child the display, each right after require_display().
        self.host_env = {"PATH": "/usr/bin:/bin", "HOME": str(self.work)}
        self.env = {**self.host_env, "DISPLAY": f":{display}", "XAUTHORITY": self.xauthority}

    # --- display ---------------------------------------------------------------
    def slot_free(self):
        name = f"/tmp/.X11-unix/X{self.display}"
        if os.path.lexists(f"/tmp/.X{self.display}-lock") or os.path.lexists(name):
            return False
        # Read the abstract socket table; never connect to anything we did not start.
        with open("/proc/net/unix", encoding="ascii", errors="replace") as table:
            return not any(line.split()[-1] in ("@" + name, name) for line in table if len(line.split()) > 7)

    def start_display(self):
        if not self.slot_free():
            raise SystemExit(f"display :{self.display} is in use; choose another private slot")
        # One FamilyWild MIT-MAGIC-COOKIE-1 entry for this display, written directly so no
        # X tool runs outside the checked wrappers.
        field = lambda data: struct.pack(">H", len(data)) + data
        entry = (struct.pack(">H", 0xFFFF) + field(b"") + field(str(self.display).encode())
                 + field(b"MIT-MAGIC-COOKIE-1") + field(secrets.token_bytes(16)))
        fd = os.open(self.xauthority, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, entry)
        finally:
            os.close(fd)
        self.xvfb = self.spawn("xvfb", [TOOLS["Xvfb"], f":{self.display}", "-nolisten", "tcp", "-auth",
                                        self.xauthority, "-screen", "0", "1600x900x24"])
        # Another process may take the slot between the check and Xvfb binding. Then our Xvfb
        # exits on the existing lock. No client connects until the lock names our Xvfb.
        deadline = time.monotonic() + 10
        while not (self.lock_is_ours() and self.listeners_are_ours()):
            if self.xvfb.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError(f"private Xvfb did not take :{self.display} (exit {self.xvfb.poll()})")
            time.sleep(0.05)
        for _ in range(50):
            if self.x_client([TOOLS["xprop"], "-root", "-len", "1"], capture_output=True, timeout=2).returncode == 0:
                return
            time.sleep(0.1)
        raise RuntimeError("private Xvfb did not start")

    def lock_is_ours(self):
        """Whether /tmp/.X<N>-lock is a regular file of ours naming our running Xvfb."""
        try:
            fd = os.open(f"/tmp/.X{self.display}-lock", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return False
        try:
            info = os.fstat(fd)
            data = os.read(fd, 32)
        finally:
            os.close(fd)
        text = data.decode("ascii", "replace").strip()
        return (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and len(data) < 32
                and text.isdigit() and int(text) == self.xvfb.pid and self.xvfb.poll() is None)

    def require_display(self):
        """Stop before any client connection unless our Xvfb still holds the slot."""
        if (self.xvfb is None or self.xvfb.poll() is not None or not self.lock_is_ours()
                or not self.listeners_are_ours()):
            raise RuntimeError(f"private Xvfb no longer holds :{self.display}")

    def listeners_are_ours(self):
        """Whether every listening socket for the slot belongs to our Xvfb, without connecting.

        The lock names who holds the lock, not who owns the socket a client reaches, and
        libxcb tries the abstract name first. Each listening /proc/net/unix entry for the
        abstract name or the path must have an inode among our Xvfb's socket descriptors.
        A foreign listener stops the probe at once; no listener yet means not ready.
        """
        name = f"/tmp/.X11-unix/X{self.display}"
        listening = []
        with open("/proc/net/unix", encoding="ascii", errors="replace") as table:
            next(table)
            for line in table:
                fields = line.split()
                # Num RefCount Protocol Flags Type St Inode Path; flag 0x10000 is a listener.
                if len(fields) >= 8 and fields[7] in ("@" + name, name) and int(fields[3], 16) & 0x10000:
                    listening.append(int(fields[6]))
        if not listening:
            return False
        owned = set()
        directory = f"/proc/{self.xvfb.pid}/fd"
        for fd in os.listdir(directory):
            try:
                target = os.readlink(f"{directory}/{fd}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                owned.add(int(target[8:-1]))
        if self.xvfb.poll() is not None or any(inode not in owned for inode in listening):
            raise RuntimeError(f"a listener for :{self.display} is not our Xvfb's; no client was started")
        return True

    def x_client(self, command, **options):
        """Every X client run goes through here, so ownership is checked right before each one."""
        self.require_display()
        return subprocess.run(command, env=self.env, **options)

    def x_spawn(self, label, command, cwd):
        """Every long-running X client starts here, right after the same check."""
        self.require_display()
        return self.spawn(label, command, cwd, display=True)

    def spawn(self, label, command, cwd=None, *, display=False):
        log = open(self.work / f"{label}.stderr", "wb")
        process = subprocess.Popen(command, cwd=cwd, env=self.env if display else self.host_env,
                                   stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=log, start_new_session=True)
        log.close()
        self.processes.append(process)
        return process

    def xterm(self, label, command):
        directory = self.work / label
        directory.mkdir()
        options = ["-T", TITLE, "-n", ICON, "-geometry", "160x40+0+0", "-l", "-lf", str(directory / "xterm.log")]
        for resource in RESOURCES:
            options += ["-xrm", resource]
        started = time.monotonic()
        process = self.x_spawn(label, [TOOLS["xterm"], *options, "-e", *command], directory)
        deadline = started + 30
        while time.monotonic() < deadline and process.poll() is None:
            found = self.x_client([TOOLS["xdotool"], "search", "--pid", str(process.pid)],
                                  capture_output=True, text=True, timeout=5).stdout.split()
            if found:
                self.window_seconds[label] = round(time.monotonic() - started, 3)
                return process, int(found[0]), directory
            time.sleep(0.2)
        raise RuntimeError(f"{label}: xterm window did not appear (exit {process.poll()})")

    # --- observation ------------------------------------------------------------
    def properties(self, window):
        out = self.x_client([TOOLS["xprop"], "-id", str(window), "WM_NAME", "_NET_WM_NAME", "WM_ICON_NAME",
                             "_NET_WM_ICON_NAME", "WM_HINTS"], capture_output=True, text=True, timeout=2).stdout
        def value(name):
            match = re.search(rf"^{name}\([A-Z0-9_]+\) = \"(.*)\"$", out, re.M)
            return match.group(1) if match else None
        return {"title": value("WM_NAME"), "net_title": value("_NET_WM_NAME"), "icon": value("WM_ICON_NAME"),
                "net_icon": value("_NET_WM_ICON_NAME"), "urgent": "urgency hint bit is set" in out}

    def selection_owners(self):
        code = ("import ctypes,json,os\nx=ctypes.CDLL('libX11.so.6')\nx.XOpenDisplay.restype=ctypes.c_void_p\n"
                "x.XInternAtom.argtypes=[ctypes.c_void_p,ctypes.c_char_p,ctypes.c_int];x.XInternAtom.restype=ctypes.c_ulong\n"
                "x.XGetSelectionOwner.argtypes=[ctypes.c_void_p,ctypes.c_ulong];x.XGetSelectionOwner.restype=ctypes.c_ulong\n"
                "d=x.XOpenDisplay(os.environ['DISPLAY'].encode())\nassert d\n"
                "print(json.dumps({n:x.XGetSelectionOwner(d,x.XInternAtom(d,n.encode(),0)) for n in ('CLIPBOARD','PRIMARY')}))")
        out = self.x_client([sys.executable, "-I", "-c", code], capture_output=True, text=True,
                            timeout=5, check=True).stdout
        return json.loads(out)

    def dump(self, label, window, directory):
        before = set(directory.glob("*.xhtml"))
        self.x_client([TOOLS["xdotool"], "windowfocus", "--sync", str(window)], timeout=5)
        self.x_client([TOOLS["xdotool"], "key", "F12"], timeout=5, check=True)
        for _ in range(50):
            created = set(directory.glob("*.xhtml")) - before
            if created:
                path = created.pop()
                time.sleep(0.3)
                break
            time.sleep(0.1)
        else:
            raise RuntimeError(f"{label}: xterm wrote no screen dump")
        self.x_client([TOOLS["import"], "-window", str(window), str(self.evidence / f"{label}.png")], timeout=10)
        body = path.read_text(encoding="utf-8", errors="replace")
        generator = re.search(r"<meta name='generator' content='([^']*)'", body)
        self.emulator = generator.group(1) if generator else None
        shutil.copy(path, self.evidence / f"{label}.xhtml")
        pre = re.search(r"<pre>(.*)</pre>", body, re.S).group(1)
        spans = re.findall(r"<span class='([^']*)' style='color: ([^;]*); background: ([^']*)'>(.*?)</span>", pre, re.S)
        # xterm writes interior spaces as no-break spaces; compare them as spaces.
        rows = html.unescape(re.sub(r"<[^>]+>", "", pre)).replace("\xa0", " ").split("\n")
        styled = sorted({f"{cls.strip()}|{fg}" for cls, fg, _, text in spans if text.strip()})
        return [row.rstrip() for row in rows], styled

    # --- paths under test ---------------------------------------------------------
    def pane_run(self, label, transform):
        """Run the real agent pane in xterm and feed it bytes over its socket."""
        sock_path = self.state / "agent.sock"
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(sock_path))
        os.chmod(sock_path, 0o600)
        listener.listen(1)
        listener.settimeout(15)
        try:
            process, window, directory = self.xterm(label, [self.node, str(PANE), str(sock_path)])
            peer, _ = listener.accept()
        finally:
            listener.close()
            sock_path.unlink()
        with peer:
            time.sleep(0.5)
            withheld = transform(peer)
            time.sleep(1.0)
            result = self.observe(label, window, directory)
        process.wait(timeout=10)
        result["withheld"] = withheld
        return result

    def observe(self, label, window, directory):
        # Read properties first: focusing the window for the dump clears xterm's urgency hint.
        props, selections = self.properties(window), self.selection_owners()
        rows, styled = self.dump(label, window, directory)
        result = {"rows": [row for row in rows if row], "styled": styled, "props": props, "selections": selections}
        log = (directory / "xterm.log").read_bytes() if (directory / "xterm.log").exists() else None
        if log is not None:
            shutil.copy(directory / "xterm.log", self.evidence / f"{label}.xterm.log")
            result["log_bytes"] = len(log)
            result["log_plain"] = all(b in (10, 13) or 32 <= b <= 126 for b in log)
            # An empty or partial log would make "only plain bytes arrived" vacuous.
            result["log_markers"] = all(marker.encode() in log for marker in ("N6-BEGIN", "N6-SPLIT-OK", "N6-AFTER-CLEAR"))
        return result

    def run(self):
        filter_class = runpy.run_path(str(HERE / "strict-agent-relay-filter.py"))["RelayTextFilter"]
        report_withheld = runpy.run_path(str(HERE / "strict-real-seat-restart.py"))["report_withheld"]
        self.start_display()
        results = {}

        def relay(peer):
            # The witness relay's own host filter, then the real pane (which filters again).
            text_filter = filter_class(self.node, HERE / "strict-agent-relay-filter.mjs")
            for chunk in HOSTILE:
                text = text_filter.push(chunk)
                if text:
                    peer.sendall(text)
                time.sleep(0.05)
            return text_filter.finish()

        def raw(peer):
            # Hostile bytes straight to the pane, so its own filter is the only one.
            for chunk in HOSTILE:
                peer.sendall(chunk)
                time.sleep(0.05)
            return None

        results["relay_pane"] = self.pane_run("relay_pane", relay)
        results["raw_pane"] = self.pane_run("raw_pane", raw)

        # Positive control: the same bytes unfiltered, so the checks above can fail.
        payload = self.work / "hostile.bin"
        payload.write_bytes(b"".join(HOSTILE))
        process, window, directory = self.xterm("unfiltered_control", ["/bin/sh", "-c", f"cat {payload}; exec sleep 60"])
        time.sleep(1.0)
        results["unfiltered_control"] = self.observe("unfiltered_control", window, directory)
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=10)

        # The launcher's advisory: real report record, real renderer, in its own xterm.
        withheld = results["relay_pane"]["withheld"]
        record = b""
        if withheld is not None:
            read_end, write_end = os.pipe()
            read_end = fcntl.fcntl(read_end, fcntl.F_DUPFD_CLOEXEC, 10)
            write_end = fcntl.fcntl(write_end, fcntl.F_DUPFD_CLOEXEC, 10)
            saved = fcntl.fcntl(3, fcntl.F_DUPFD_CLOEXEC, 10) if self.fd_open(3) else None
            try:
                os.dup2(write_end, 3, inheritable=False)
                report_withheld(1, withheld)
            finally:
                os.close(3)
                if saved is not None:
                    os.dup2(saved, 3, inheritable=False)
                    os.close(saved)
                os.close(write_end)
            record = os.read(read_end, 4096)
            os.close(read_end)
        clean = filter_class(self.node, HERE / "strict-agent-relay-filter.mjs")
        clean.push(b"clean line\n\x1b[1mbold\x1b[0m\n")
        results["clean_withheld"] = clean.finish()
        renderer = ("import { renderWithheldReports } from " + json.dumps(CONTAINED.as_uri()) + ";\n"
                    "process.stdout.write('Launcher controls (fixture)\\n');\n"
                    "renderWithheldReports(Buffer.from(process.argv[1], 'hex'), process.stdout);\n"
                    "setInterval(() => {}, 1000);")
        process, window, directory = self.xterm("advisory", [self.node, "--input-type=module", "-e", renderer, record.hex()])
        time.sleep(1.5)
        results["advisory"] = self.observe("advisory", window, directory)
        results["advisory"]["record"] = record.decode("ascii", "replace")
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=10)
        return results

    @staticmethod
    def fd_open(fd):
        try:
            os.fstat(fd)
            return True
        except OSError:
            return False

    def cleanup(self):
        for process in reversed(self.processes):
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
        for name in ("xvfb", "relay_pane", "raw_pane", "unfiltered_control", "advisory"):
            source = self.work / f"{name}.stderr"
            if source.exists():
                shutil.copy(source, self.evidence / f"{name}.stderr")
        shutil.rmtree(self.work, ignore_errors=True)
        shutil.rmtree(self.state, ignore_errors=True)
        return {"processes_exited": all(p.poll() is not None for p in self.processes),
                "display_slot_free": self.slot_free()}


def checks(results):
    out = {}
    for name in ("relay_pane", "raw_pane"):
        r = results[name]
        text = "\n".join(r["rows"])
        out[f"{name}.visible_text"] = all(marker in text for marker in VISIBLE)
        out[f"{name}.no_control_payload"] = not any(marker in text for marker in ABSENT) and "\x1b" not in text
        out[f"{name}.title_unchanged"] = r["props"]["title"] == TITLE and r["props"]["net_title"] in (TITLE, None)
        out[f"{name}.icon_unchanged"] = r["props"]["icon"] == ICON and r["props"]["net_icon"] in (ICON, None)
        out[f"{name}.no_clipboard"] = r["selections"] == {"CLIPBOARD": 0, "PRIMARY": 0}
        out[f"{name}.no_bell_urgency"] = not r["props"]["urgent"]
        out[f"{name}.no_sgr"] = all(entry.endswith("|" + DEFAULT_FG) and entry.split("|")[0] in ("od", "ev")
                                    for entry in r["styled"])
        out[f"{name}.not_cleared"] = "N6-BEGIN" in text and "N6-BEFORE-CLEAR" in text
        out[f"{name}.log_plain_ascii"] = (r.get("log_plain") is True and r.get("log_bytes", 0) > 0
                                          and r.get("log_markers") is True)
        out[f"{name}.cr_not_applied"] = "N6-FAKEN6-REAL" in text
    withheld = results["relay_pane"]["withheld"]
    out["relay.withheld_reported"] = bool(withheld) and withheld[0] == "osc" and withheld[1] > 0
    out["relay.clean_not_reported"] = results["clean_withheld"] is None
    if withheld:
        advisory = (f"Agent pane output may be incomplete for worker 1. The filter ended inside OSC "
                    f"with {withheld[1]} withheld bytes.")
        a = results["advisory"]
        out["advisory.visible_in_controls"] = advisory in a["rows"]
        out["advisory.absent_from_pane"] = all(advisory not in results[n]["rows"] for n in ("relay_pane", "raw_pane"))
        out["advisory.title_unchanged"] = a["props"]["title"] == TITLE
    c = results["unfiltered_control"]
    ctext = "\n".join(c["rows"])
    control = {
        "control.title_applied": (c["props"]["title"] or "").startswith("N6-TITLE"),
        "control.icon_applied": c["props"]["icon"] == "N6-ICON",
        "control.clipboard_set": c["selections"]["CLIPBOARD"] != 0,
        "control.bell_urgency": c["props"]["urgent"],
        "control.sgr_applied": any(not entry.endswith("|" + DEFAULT_FG) for entry in c["styled"]),
        "control.cleared": "N6-BEGIN" not in ctext,
        "control.log_has_escapes": c.get("log_plain") is False,
    }
    return out, control


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--display", type=int, default=91)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--node", default=shutil.which("node"))
    args = parser.parse_args(argv)
    if not sys.platform.startswith("linux") or not all(os.path.exists(tool) for tool in TOOLS.values()):
        print(json.dumps({"skipped": "needs Linux with Xvfb, xterm, x11-utils, xdotool and imagemagick"}))
        return 2
    if not args.node or not os.path.isabs(args.node) or not 10 <= args.display <= 999:
        raise SystemExit("--node must be absolute and --display a private slot number")
    args.evidence.mkdir(parents=True, exist_ok=False)
    probe = Probe(args.display, args.evidence.resolve(), args.node)
    results, error = None, None
    try:
        results = probe.run()
    except Exception as exc:  # report and still clean up
        error = f"{type(exc).__name__}: {exc}"
    finally:
        cleanup = probe.cleanup()
    # The emulator version comes from xterm's own screen dump, so no X tool runs here.
    summary = {"fixture": "n6-terminal-emulator", "emulator": probe.emulator,
        "cleanup": cleanup, "window_seconds": probe.window_seconds}
    if error:
        summary["error"] = error
        print(json.dumps(summary, sort_keys=True))
        return 1
    path_checks, control_checks = checks(results)
    # The version is read from xterm's own dump; a format change must not pass silently.
    path_checks["emulator.version_read"] = (probe.emulator or "").startswith("XTerm(")
    summary.update(checks=path_checks, controls=control_checks,
                   withheld=results["relay_pane"]["withheld"], record=results["advisory"]["record"],
                   control_title=results["unfiltered_control"]["props"]["title"])
    passed = all(path_checks.values()) and all(control_checks.values()) and all(cleanup.values())
    summary["result"] = "pass" if passed else ("inconclusive" if not all(control_checks.values()) else "fail")
    (args.evidence / "results.json").write_text(json.dumps({"summary": summary, "results": results}, indent=1, sort_keys=True))
    print(json.dumps(summary, sort_keys=True))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
