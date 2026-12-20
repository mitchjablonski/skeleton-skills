#!/usr/bin/python3
"""Opt-in #75 probe: real headless Chrome through the launcher's browser phase.

    env -u DISPLAY -u WAYLAND_DISPLAY /usr/bin/python3 -I -S -B \
        test/live/strict-launcher-browser-probe.py <absolute node path>

Everything is disposable and on loopback. It uses the real listener and browser
adapters with stand-ins for every other phase. A wrapper around the listener's
worker records request headers. Strict stays unverified after a pass.
Exit 0: passed. 1: a check failed. 2: no Chrome, or not Linux.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
CHROMES = ("/opt/google/chrome/chrome", "/usr/lib/chromium/chromium", "/usr/lib/chromium-browser/chromium-browser")
LEFTOVER = re.compile(r"chrom|skel-browser", re.I)
CAPTURE = """
import fs from "node:fs";
const [lib, base] = process.argv.slice(1);
const { captureStrictManifest } = await import(`${lib}/strict-capture.mjs`);
const { createCaptureStore } = await import(`${lib}/strict-capture-store.mjs`);
fs.mkdirSync(`${base}/project`, { mode: 0o700 });
fs.writeFileSync(`${base}/project/a.js`, "const a = 1;\\n");
const fd = fs.openSync(`${base}/project`, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
const c = createCaptureStore(`${base}/captures`).put(captureStrictManifest(fd, [{ path: "a.js", mode: "whole" }]));
console.log(JSON.stringify({ protocolVersion: 2, projectId: "probe", sessionId: "probe", reviewRoundId: "probe", phase: "skeleton",
  reviewVersion: c.shapeVersion, captureVersion: c.captureVersion, approvedVersion: null, approvedCaptureVersion: null, revision: 0 }));
"""
# The unchanged worker, with its requests logged. The URL's token is a fragment, so it is never in a request line.
WORKER = """
import http from "node:http"; import fs from "node:fs";
const create = http.createServer;
http.createServer = (options, handle) => create(options, (req, res) => {
  const h = req.headers;
  res.on("finish", () => fs.appendFileSync(%s, JSON.stringify({ method: req.method, url: req.url, status: res.statusCode,
    site: h["sec-fetch-site"], mode: h["sec-fetch-mode"], dest: h["sec-fetch-dest"], user: h["sec-fetch-user"] }) + "\\n"));
  handle(req, res);
});
await import(%s);
"""
REFERRER = """
import http.server, sys
page = sys.stdin.buffer.readline()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(page)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_port, flush=True)
s.serve_forever()
"""


def read(path):
    try:
        return Path(path).read_bytes()
    except OSError:
        return None


def processes():
    """pid -> (parent, state) for every process."""
    found = {}
    for name in os.listdir("/proc"):
        data = read(f"/proc/{name}/stat") if name.isdigit() else None
        if data:
            fields = data.rpartition(b")")[2].split()
            found[int(name)] = int(fields[1]), fields[0].decode()
    return found


def family(root):
    table, found = processes(), {root}
    while more := {pid for pid, (parent, _) in table.items() if parent in found} - found:
        found |= more
    return found


def holders(needle):
    """(pid, file) for every command line or environment that holds the bytes."""
    return [(pid, name) for pid in processes() for name in ("cmdline", "environ")
            if needle in (read(f"/proc/{pid}/{name}") or b"")]


def scanner_works():
    """The control: a process with the bytes in its arguments, and one with them in its environment."""
    token, found = os.urandom(16).hex(), []
    for extra, env in (([token], {}), ([], {"X": token})):
        child = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", "print(flush=True); input()", *extra],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        child.stdout.readline()
        found.append([name for pid, name in holders(token.encode()) if pid == child.pid])
        child.kill()
        child.wait()
    return found == [["cmdline"], ["environ"]]


def files_with(directory, needle):
    """(files holding the bytes, files and directories that couldn't be read), by path in the directory."""
    held, unread = [], []
    name = lambda path: os.path.relpath(path, directory)
    for folder, _, files in os.walk(directory, onerror=lambda error: unread.append(name(error.filename))):
        for path in (Path(folder, file) for file in sorted(files)):
            if path.is_file() and not path.is_symlink():
                data = read(path)
                if data is None:
                    unread.append(name(path))
                elif needle in data:
                    held.append(name(path))
    return held, unread


def leftovers():
    return {"/tmp/" + n for n in os.listdir("/tmp") if LEFTOVER.search(n)}


class Probe:
    def __init__(self, base, node, chrome):
        self.base, self.node, self.chrome, self.private = base, node, chrome, base + "/private"
        for name in ("private", "scratch"):
            os.mkdir(f"{base}/{name}", 0o700)
        self.log = base + "/requests"
        Path(self.log).touch()
        Path(base + "/worker.mjs").write_text(WORKER % (json.dumps(self.log),
                                              json.dumps((ROOT / "lib/strict-launcher-listener-worker.mjs").as_uri())))
        made = subprocess.run([node, "--input-type=module", "-e", CAPTURE, (ROOT / "lib").as_uri(), base],
                              capture_output=True, env={}, check=True, timeout=30)
        self.state = json.loads(made.stdout)
        load = lambda name: runpy.run_path(str(ROOT / "lib" / name))
        self.launcher, self.browser = load("strict-launcher.py"), load("strict-launcher-browser.py")
        self.checked = load("strict-launcher-preflight.py")["_check_browser"]
        pinning = load("strict-pinned-exec.py")
        listener, report = load("strict-launcher-listener.py"), load("strict-protected-generation.py")["Report"]
        listener["_start"].__globals__["_WORKER"] = base + "/worker.mjs"
        generation = object()
        read, self.commits = os.pipe()  # The listener phase closes the read end, so a probe runs once.
        updates = os.fdopen(read, "rb", buffering=0)
        seen = {k: self.state[k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}
        self.listen = listener["make_adapter"](lambda c: {
            "node": {"path": node, "sha256": pinning["digest_now"](node), "allowSelfOwned": True}, "captures": base + "/captures", "state": self.state, "generation": generation, "updates": updates})
        self.report = report(generation, {**seen, "admissions": "live"}, -1, 1)
        self.plan = {"scratch": base + "/scratch", "project": base + "/project", "storeParent": base + "/captures",
                     "writableBinds": (base + "/scratch",)}
        self.nonce, self.scans = None, {"samples": 0, "processes": 0, "exposed": [], "display": [], "outside": [], "loopback": 0, "ownFiles": 0, "strayFiles": [],
                                  "unreadableArgv": 0, "unreadableEnviron": [], "unreadableMaps": [], "unreadableSockets": []}

    def requests(self, start=0):
        return [json.loads(line) for line in Path(self.log).read_text().splitlines()][start:]

    def scan(self, scope):
        """Token in any readable command line or environment, and where the browser's sockets go."""
        self.scans["samples"] += 1
        self.scans["exposed"] += holders(self.nonce)
        ours = family(scope) - {scope}
        self.scans["processes"] = max(self.scans["processes"], len(ours))
        inodes = set()
        for pid in ours:
            argv, environ = read(f"/proc/{pid}/cmdline"), read(f"/proc/{pid}/environ")
            kind = (re.search(rb"--type=([a-z-]+)", argv or b"") or [b"", b"no type"])[1].decode()
            if not argv:
                kind = "no arguments, state " + processes().get(pid, (0, "gone"))[1]
            self.scans["unreadableArgv"] += argv is None and os.path.exists(f"/proc/{pid}")
            if environ is None:
                self.unreadable(pid, "unreadableEnviron", kind)
            elif re.search(rb"(^|\0)(WAYLAND_)?DISPLAY=", environ):
                self.scans["display"].append(pid)
            maps = read(f"/proc/{pid}/maps")
            if maps is None:
                self.unreadable(pid, "unreadableMaps", kind)
            else:
                self.files(re.findall(rb" (/.*)", maps))
            try:
                for fd in os.listdir(f"/proc/{pid}/fd"):
                    inodes.add(link := os.readlink(f"/proc/{pid}/fd/{fd}"))
                    self.files([os.fsencode(link)])
            except OSError:
                self.unreadable(pid, "unreadableSockets", kind)
        for kind in ("tcp", "tcp6"):
            for row in Path(f"/proc/net/{kind}").read_text().splitlines()[1:]:
                fields = row.split()
                if f"socket:[{fields[9]}]" not in inodes:
                    continue
                if fields[2].startswith("0100007F:"):
                    self.scans["loopback"] += 1
                elif not fields[2].startswith(("00000000:", "0" * 32)):
                    self.scans["outside"].append(fields[2])

    def files(self, paths):
        """Temporary files the browser has open or mapped: in its profile, or stray."""
        for path in map(os.fsdecode, paths):
            if path.startswith(self.private + "/"):
                self.scans["ownFiles"] += 1
            elif path.startswith(("/tmp/", "/dev/shm/")):
                self.scans["strayFiles"].append(path)

    def unreadable(self, pid, where, kind):
        """Processes the same user can't inspect, by Chrome's process type."""
        if os.path.exists(f"/proc/{pid}") and kind not in self.scans[where]:
            self.scans[where].append(kind)

    def run(self, browser, agent=None):
        ok = lambda c: {"phase": c.phase, "ok": True}
        refuse = lambda c: {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}

        def listener(context):
            reply = self.listen(context)
            published = context.published("listener")
            self.own = len(self.requests())  # The adapter's check of its own listener.
            mint, viewed = published.mint, published.viewed

            def watched(seconds):
                scopes = [p for p, (parent, _) in processes().items() if parent == os.getpid()
                          and b"strict-launcher-browser.py" in (read(f"/proc/{p}/cmdline") or b"")]
                for scope in scopes:
                    self.scan(scope)
                return viewed(seconds)

            def minted(seconds, phrase):
                url = mint(seconds, phrase)
                self.nonce = url.partition("#n=")[2].encode()
                return url
            published.mint, published.viewed = minted, watched
            return reply

        def preflight(context):
            context.publish({"browser": self.checked(self.chrome, (), False)})  # The real check, as root's file.
            return ok(context)

        def directories(context):
            context.publish({"privatePath": self.private, "storePlan": self.plan})
            return ok(context)

        def readiness(context):
            context.publish(self.report)
            return ok(context)
        steps = {**{p: ok for p in self.launcher["PHASES"]}, "preflight": preflight, "directories": directories, "readiness": readiness, "listener": listener, "browser": browser, "agent": agent or refuse}
        return self.launcher["rehearse_launcher"](steps, {"browser": 60, "agent": 60})

    def phase(self):
        return self.browser["make_adapter"]()

    def visit(self, context, url, done):
        """One browser through the same scope, until done(new requests) or 15 seconds."""
        start = len(self.requests())
        profile = self.browser["_Profile"](tempfile.mkdtemp(prefix="b-", dir=self.private))
        browser = self.browser["_own_browser"](context, self.checked(self.chrome, (), False), ())
        scope = self.browser["_own_scope"](context, browser, profile, lasting=False)
        scope.open(url, None)
        until = time.monotonic() + 15
        while not done(self.requests(start)) and time.monotonic() < until:
            self.scan(scope.process.pid)
            time.sleep(0.05)
        time.sleep(1)  # Anything that would follow has time to arrive.
        scope.stop()
        assert scope.exited() is True and os.listdir(self.private) == []
        return self.requests(start)


def document(requests):
    return [r for r in requests if r["url"] == "/"]


def api(requests):
    return [f"{r['method']} {r['url']} {r['status']}" for r in requests if r["url"].startswith("/api/")]


def child(probe):
    def agent(context):
        scope = context.published("browser").process.pid
        print(json.dumps(sorted(family(scope))), flush=True)
        time.sleep(60)
    probe.run(probe.phase(), agent)


def main(node, *rest):
    chrome = next((c for c in CHROMES if os.path.isfile(c)), None)
    if sys.platform != "linux" or chrome is None:
        print(json.dumps({"result": "unsupported"}))
        return 2
    if {"DISPLAY", "WAYLAND_DISPLAY"} & set(os.environ):
        print(json.dumps({"result": "unset DISPLAY and WAYLAND_DISPLAY"}))
        return 2
    if rest:
        child(Probe(rest[0], node, chrome))
        return 1
    before, out, checks = leftovers(), {"chromeSha256": hashlib.sha256(Path(chrome).read_bytes()).hexdigest()}, {}
    base = tempfile.mkdtemp(prefix="skel-browser-")  # Short: see _MAX_PRIVATE.
    try:
        for name in ("a", "b", "c", "d"):
            os.mkdir(f"{base}/{name}", 0o700)
        # 1. The phase itself.
        probe, pids = Probe(base + "/a", node, chrome), []

        def agent(context):
            scope = context.published("browser").process.pid
            probe.scan(scope)
            pids.extend(family(scope))
            return {"phase": context.phase, "ok": False, "code": "prerequisite-unavailable"}
        out["phase"] = probe.run(probe.phase(), agent)
        seen = probe.requests(probe.own)
        out["document"], out["api"] = document(seen), api(seen)
        checks["document is none/navigate"] = [(r["status"], r["site"], r["mode"], r["dest"]) for r in out["document"]] == [
            (200, "none", "navigate", "document")]
        checks["ready published after connecting"] = bool(pids) and out["phase"]["phase"] == "agent"
        checks["normal stop clean"] = (out["phase"]["cleanup"] == "stopped" and os.listdir(probe.private) == []
                                       and not set(pids) & set(processes()))
        out["scans"] = [probe.scans]

        # 2. The same URL from another page, then directly, then spent.
        probe = Probe(base + "/b", node, chrome)
        bound = lambda status: lambda seen: any(r["url"] == "/api/bind" and r["status"] == status for r in seen)

        def controls(context):
            listener = context.published("listener")
            url = listener.mint(5)
            page = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-c", REFERRER], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, env={}, bufsize=0)
            try:
                page.stdin.write(b"<!doctype html><script>location.href=" + json.dumps(url).encode() + b"</script>\n")
                port = int(page.stdout.readline())
                other = probe.visit(context, f"http://127.0.0.1:{port}/", document)
            finally:
                page.kill()
                page.wait()
            checks["not viewed from another page"] = listener.viewed(5) is False
            direct = probe.visit(context, url, lambda s: any(r["url"] == "/api/view" for r in s))
            checks["same URL works directly"] = listener.viewed(5) is True
            spent = probe.visit(context, url, bound(403))
            checks["not viewed when spent"] = listener.viewed(5) is False
            for name, seen in {"fromAnotherPage": other, "sameUrlDirect": direct, "spent": spent}.items():
                out[name] = {"document": document(seen), "api": api(seen)}
            checks["another page refused"] = bool(document(other)) and not api(other) and all(
                r["status"] == 403 and r["site"] != "none" for r in document(other))
            checks["spent URL refused"] = api(spent) == ["POST /api/bind 403"]
            return {"phase": context.phase, "ok": True}
        out["controls"] = probe.run(controls)
        out["scans"].append(probe.scans)
        checks["controls ran"] = out["controls"]["phase"] == "agent" and out["controls"]["cleanup"] == "stopped"

        # 3. The scope killed first. Nothing may run on, and the result can't be "stopped".
        probe, forced = Probe(base + "/d", node, chrome), []

        def lose_scope(context):
            scope = context.published("browser").process
            time.sleep(30)  # Chrome copies the URL into its history after several seconds.
            forced.extend(family(scope.pid) - {scope.pid})
            scope.kill()
            scope.wait()
            time.sleep(0.5)  # For the browser itself to end.
            # The control: the cleanup this had before, on a copy. It removed two names.
            old = base + "/old"
            subprocess.run(["/bin/cp", "-a", probe.private, old], check=True, stderr=subprocess.DEVNULL)
            (name,) = os.listdir(old)
            shutil.rmtree(f"{old}/{name}/data/Default/Sessions", ignore_errors=True)
            os.unlink(f"{old}/{name}/data/Default/Preferences")
            out["oldCleanupLeft"] = files_with(old, probe.nonce)[0]
            return {"phase": context.phase, "ok": False, "code": "prerequisite-unavailable"}
        out["scopeKilled"] = {**probe.run(probe.phase(), lose_scope), "processes": len(forced)}
        until = time.monotonic() + 5
        while (running := set(forced) & set(processes())) and time.monotonic() < until:
            time.sleep(0.05)
        checks["the old cleanup left the token"] = bool(out.get("oldCleanupLeft"))
        held, unread = files_with(probe.private, probe.nonce)
        (profile,) = os.listdir(probe.private)  # Kept, so the launch can be seen to have kept it.
        empty = os.listdir(Path(probe.private, profile)) == []
        out["scopeKilled"].update(filesWithToken=held, unreadableFiles=unread)
        checks["lost scope: no file left holds the token"] = bool(probe.nonce) and held == unread == []
        # The control: the same search finds the token once it is planted there.
        os.chmod(Path(probe.private, profile), 0o700)
        os.makedirs(Path(probe.private, profile, "data/Default"), exist_ok=True)
        planted = f"{profile}/data/Default/planted"
        Path(probe.private, planted).write_bytes(b"before" + probe.nonce + b"after")
        checks["the file search finds a planted token"] = files_with(probe.private, probe.nonce) == ([planted], [])
        hidden = f"{profile}/data/hidden"
        os.mkdir(Path(probe.private, hidden), 0)
        checks["the file search reports an unreadable directory"] = files_with(probe.private, probe.nonce) == ([planted], [hidden])
        os.rmdir(Path(probe.private, hidden))
        checks["lost scope: unproven, nothing runs on, profile empty"] = (
            out["scopeKilled"]["cleanup"] == "unproven" and len(forced) > 2 and not running and empty
            and "reviewUrl" not in out["scopeKilled"])
        out["scans"].append(probe.scans)

        # 4. A killed launcher.
        killed = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", __file__, node, base + "/c"], stdout=subprocess.PIPE, env={})
        ready = select.select([killed.stdout], [], [], 60)[0]
        started = json.loads(killed.stdout.readline() or b"[]") if ready else []
        killed.send_signal(signal.SIGKILL)
        killed.wait()
        until = time.monotonic() + 15
        remains = lambda: [p for p in started if p in processes()] + os.listdir(base + "/c/private")
        while remains() and time.monotonic() < until:
            time.sleep(0.05)
        out["killed"] = {"processes": len(started), "remains": remains()}
        checks["killed launcher clean"] = len(started) > 2 and not remains()

        checks["the scans can see a token and the browser's sockets"] = scanner_works() and all(
            scans["samples"] and scans["processes"] > 1 and scans["loopback"] for scans in out["scans"])
        checks["no token, display or outside socket"] = not any(
            scans[key] for scans in out["scans"] for key in ("exposed", "display", "outside", "unreadableArgv"))
        # Not a check: any other browser on this machine adds names here too.
        out["newInTmp"] = sorted(n for n in leftovers() - before if not n.startswith(base))
        checks["no temporary file outside the profile"] = all(
            scans["ownFiles"] and not scans["strayFiles"] for scans in out["scans"])
    finally:
        shutil.rmtree(base, ignore_errors=True)
    passed = all(checks.values())
    print(json.dumps({"result": "passed" if passed else "failed", "checks": checks, **out}, indent=1))
    return 0 if passed else 1


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3) or not sys.argv[1].startswith("/"):
        sys.exit(__doc__)
    sys.exit(main(*sys.argv[1:]))
