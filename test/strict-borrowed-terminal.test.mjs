// Offline tests for #231 slice 3: borrowed control terminal helper
// (lib/strict-borrowed-terminal.py) and integration with make_console().
// Uses disposable test PTYs (os.openpty) and synthetic /proc trees only.
// Strict status remains unverified.
import { storeTest, storeRoot } from "./ext4-store-root.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "Linux PTY and /proc only" };

let cachedNode = null;
function resolveTestNode() {
  if (cachedNode) return cachedNode;
  const base = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "bt-node-"));
  fs.chmodSync(dir, 0o700);
  const copy = path.join(dir, "node");
  fs.copyFileSync(fs.realpathSync(process.execPath), copy);
  fs.chmodSync(copy, 0o755);
  cachedNode = {
    bin: copy,
    sha: createHash("sha256").update(fs.readFileSync(copy)).digest("hex"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  process.once("exit", cachedNode.cleanup);
  return cachedNode;
}

function runPy(code, data = {}) {
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", code], {
    cwd: ROOT,
    input: JSON.stringify(data),
    encoding: "utf8",
    env: {},
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr + "\n" + res.stdout);
  return res.stdout;
}

test("generate_discriminating_phrase returns distinct lowercase word tokens", linux, () => {
  const out = runPy(String.raw`
import re, runpy
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
gen = mod["generate_discriminating_phrase"]
seen = set()
for _ in range(16):
    p = gen()
    assert re.fullmatch(r"[a-z]+-[a-z]+-[a-z]+-[a-z]+", p), p
    parts = p.split("-")
    assert len(set(parts)) == 4, p
    seen.add(p)
assert len(seen) >= 12, len(seen)
for bad in (1, 0, True, "4", 99):
    try:
        gen(bad)
    except ValueError:
        pass
    else:
        raise AssertionError(f"expected ValueError for {bad!r}")
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("check_clean_terminal_session inspects synthetic /proc trees strictly", linux, () => {
  const out = runPy(String.raw`
import os, runpy, shutil, tempfile
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
check = mod["check_clean_terminal_session"]

mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
tmp = tempfile.mkdtemp(prefix="bt-proc-")
try:
    my_sid = os.getsid(os.getpid())
    rdev = os.fstat(sfd).st_rdev

    def add_stat(pid, *, state="S", sid=999999, tty_nr=0, comm=b"sleep"):
        p = os.path.join(tmp, str(pid))
        os.makedirs(p, exist_ok=True)
        with open(os.path.join(p, "stat"), "wb") as f:
            # pid (comm) state ppid pgrp session tty_nr ...
            f.write(f"{pid} (".encode() + comm + f") {state} 1 1 {sid} {tty_nr} 0 0 0 0\n".encode())

    # Clean session with unrelated process and zombie in our session + non-UTF-8 comm.
    add_stat(2001, sid=999998, comm=b"\xff\xfe")
    add_stat(2002, state="Z", sid=my_sid, tty_nr=rdev)
    res = check(sfd, proc_root=tmp)
    assert res["ok"] is True and res["sessionId"] == my_sid, res

    # Another live process sharing session fails closed.
    add_stat(2003, sid=my_sid, tty_nr=0)
    res_sid = check(sfd, proc_root=tmp)
    assert res_sid["ok"] is False and res_sid["code"] == "terminal-session-not-clean", res_sid
    # Explicitly allowing that PID clears it.
    assert check(sfd, allowed_pids={2003}, proc_root=tmp)["ok"] is True
    os.unlink(os.path.join(tmp, "2003", "stat"))

    # Another live process holding the same tty_nr fails closed even with different sid.
    add_stat(2004, sid=888888, tty_nr=rdev)
    res_tty = check(sfd, proc_root=tmp)
    assert res_tty["ok"] is False and res_tty["code"] == "terminal-session-not-clean", res_tty
    os.unlink(os.path.join(tmp, "2004", "stat"))

    # Unreadable same-UID stat fails closed (non-root only).
    if os.geteuid() != 0:
        add_stat(2005, sid=999997)
        sp = os.path.join(tmp, "2005", "stat")
        os.chmod(sp, 0o000)
        try:
            res_unr = check(sfd, proc_root=tmp)
            assert res_unr["ok"] is False and res_unr["code"] == "evidence-unreadable", res_unr
        finally:
            os.chmod(sp, 0o600)

    # World-accessible PTY fails closed.
    os.fchmod(sfd, 0o606)
    assert check(sfd, proc_root=tmp)["code"] == "real-desktop-invocation-invalid"
finally:
    os.close(sfd)
    os.close(mfd)
    shutil.rmtree(tmp, ignore_errors=True)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("run_preconsole_prompts requires exact yes for all attestations and prints comparison block", linux, () => {
  const out = runPy(String.raw`
import os, runpy, threading
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
run_prompts = mod["run_preconsole_prompts"]
ATTESTATIONS = mod["ATTESTATIONS"]

def exercise(answers, **kwargs):
    mfd, sfd = os.openpty()
    os.fchmod(sfd, 0o600)
    transcript = bytearray()
    def feeder():
        try:
            for ans in answers:
                data = os.read(mfd, 4096)
                transcript.extend(data)
                if ans is not None:
                    os.write(mfd, ans)
            # Drain banner if printed.
            import select
            while select.select([mfd], [], [], 0.05)[0]:
                transcript.extend(os.read(mfd, 4096))
        except OSError:
            pass
    t = threading.Thread(target=feeder, daemon=True)
    t.start()
    try:
        res = run_prompts(
            sfd,
            phrase=kwargs.get("phrase", "amber-cedar-harbor-quartz"),
            capture_prefix=kwargs.get("capture_prefix", "deadbeef"),
            window_title=kwargs.get("window_title", "Skeleton decision"),
            timeout_s=kwargs.get("timeout_s", 1.0),
        )
        t.join(timeout=2)
        return res, transcript.decode("utf-8", errors="replace")
    finally:
        os.close(sfd)
        os.close(mfd)

# Happy path with mixed yes\n and yes\r (cooked PTY ICRNL maps CR -> LF).
ok_answers = [b"yes\n" if i % 2 == 0 else b"yes\r" for i in range(len(ATTESTATIONS))]
res, text = exercise(ok_answers)
assert res == {"ok": True, "phrase": "amber-cedar-harbor-quartz"}, res
assert "Window title: Skeleton decision" in text
assert "Capture prefix: deadbeef" in text
assert "Discriminating phrase: amber-cedar-harbor-quartz" in text

# Rejections: no, extra whitespace, overflow, timeout, and control characters.
r_no, _ = exercise([b"no\n"])
assert r_no == {"ok": False, "code": ATTESTATIONS[0][1]}, r_no
r_space, _ = exercise([b"yes \n"])
assert r_space == {"ok": False, "code": ATTESTATIONS[0][1]}, r_space
r_second, _ = exercise([b"yes\n", b"nope\n"])
assert r_second == {"ok": False, "code": ATTESTATIONS[1][1]}, r_second
r_timeout, _ = exercise([None], timeout_s=0.15)
assert r_timeout == {"ok": False, "code": ATTESTATIONS[0][1]}, r_timeout
r_inj, _ = exercise([], phrase="bad\nphrase")
assert r_inj == {"ok": False, "code": "evidence-invalid"}, r_inj
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("BorrowedTerminal enters raw mode, restores exact termios after tty close, and cleans up on error", linux, () => {
  const out = runPy(String.raw`
import os, runpy, termios
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
BT = mod["BorrowedTerminal"]
Err = mod["BorrowedTerminalError"]
RAW_MASK = termios.ECHO | termios.ICANON | termios.ISIG

def held_fds():
    return {fd for fd in os.listdir("/proc/self/fd")}

mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
orig = termios.tcgetattr(sfd)
assert (orig[3] & RAW_MASK) != 0, "expected default cooked mode"
before = held_fds()
try:
    # Normal open -> raw mode -> simulate closeAfterSpawn -> release restores exact termios.
    bt = BT.open(pts, clean_session=False)
    desc = bt.descriptor()
    assert desc["acquireCtty"] is False and desc["closeAfterSpawn"] is True
    raw_attrs = termios.tcgetattr(sfd)
    assert (raw_attrs[3] & RAW_MASK) == 0, raw_attrs
    desc["tty"].close()
    assert bt.release() is True
    assert bt.release() is True  # idempotent
    after_attrs = termios.tcgetattr(sfd)
    assert (after_attrs[3] & RAW_MASK) == (orig[3] & RAW_MASK), (after_attrs, orig)
    assert held_fds() == before, held_fds() ^ before

    # Bad path and world-accessible PTY refuse with zero leaked fds.
    for bad_path in ("/tmp/not-a-pts", "/dev/null", "/dev/pts/abc"):
        try:
            BT.open(bad_path, clean_session=False)
        except Err:
            pass
        else:
            raise AssertionError(f"expected BorrowedTerminalError for {bad_path}")
    os.fchmod(sfd, 0o606)
    try:
        BT.open(pts, clean_session=False)
    except Err as err:
        assert err.code == "real-desktop-invocation-invalid", err.code
    else:
        raise AssertionError("expected refusal for 0606 PTY")
    os.fchmod(sfd, 0o600)
    assert held_fds() == before, held_fds() ^ before

    # Error inside tcsetattr after entering raw mode restores original termios and leaks zero fds.
    real_tcgetattr = termios.tcgetattr
    calls = [0]
    def bad_getattr(fd):
        calls[0] += 1
        attrs = real_tcgetattr(fd)
        if calls[0] >= 2:
            # Pretend raw mode failed to clear ECHO.
            return [attrs[0], attrs[1], attrs[2], attrs[3] | termios.ECHO, attrs[4], attrs[5], attrs[6]]
        return attrs
    termios.tcgetattr = bad_getattr
    try:
        try:
            BT.open(pts, clean_session=False)
        except Err as err:
            assert err.code == "step-failed", err.code
        else:
            raise AssertionError("expected raw-mode-not-entered failure")
    finally:
        termios.tcgetattr = real_tcgetattr
    restored_after_err = termios.tcgetattr(sfd)
    assert (restored_after_err[3] & RAW_MASK) == (orig[3] & RAW_MASK)
    assert held_fds() == before, held_fds() ^ before
finally:
    os.close(sfd)
    os.close(mfd)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

storeTest("BorrowedTerminal integrates with make_console() and restores termios on clean stop and refusal", linux, (t) => {
  const node = resolveTestNode();
  const base = fs.mkdtempSync(path.join(storeRoot(), "bt-int-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sp = path.join(base, "sp");
  const pj = path.join(base, "pj");
  const sc = path.join(base, "sc");
  const pr = path.join(base, "pr");
  for (const d of [sp, pj, sc, pr]) fs.mkdirSync(d, { mode: 0o700 });

  const out = runPy(String.raw`
import json, os, runpy, subprocess, sys, termios
DATA = json.loads(sys.stdin.read())
launcher = runpy.run_path("lib/strict-launcher.py")
console_mod = runpy.run_path("lib/strict-launcher-console.py")
gen_mod = runpy.run_path("lib/strict-protected-generation.py")
bt_mod = runpy.run_path("lib/strict-borrowed-terminal.py")
BT = bt_mod["BorrowedTerminal"]
RAW_MASK = termios.ECHO | termios.ICANON | termios.ISIG
AUTH_JS = "import net from 'node:net'; const s = new net.Socket({fd:Number(process.argv[1]),readable:true,writable:true}); s.on('end',()=>process.exit(0));"

for scenario in ("clean-stop", "readiness-refuse"):
    mfd, sfd = os.openpty()
    os.fchmod(sfd, 0o600)
    pts = os.ttyname(sfd)
    orig = termios.tcgetattr(sfd)
    try:
        enr = object()
        def ok(c): return {"phase": c.phase, "ok": True}
        def preflight(c):
            c.publish({"schema": "strict-launcher-preflight/v1", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
            return ok(c)
        def dirs(c):
            c.publish({"schema": "strict-launcher-directories/v1", "storePlan": {"storeParent": DATA["sp"], "project": DATA["pj"], "scratch": DATA["sc"]}, "privatePath": DATA["pr"]})
            return ok(c)
        def auth(c):
            s = gen_mod["stage_authority"](enr, lambda fd: subprocess.Popen([DATA["nodeBin"], "--input-type=module", "-e", AUTH_JS, str(fd)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), env={}, start_new_session=True), reconcile_history=lambda e: e is enr)
            c.publish({"schema": "strict-launcher-authority/v1", "process": s.authority, "stage": s})
            return ok(c)
        factory = BT.make_factory(pts, clean_session=False)
        def ready(c):
            assert (termios.tcgetattr(sfd)[3] & RAW_MASK) == 0, "expected raw mode while console runs"
            if scenario == "readiness-refuse":
                return {"phase": "readiness", "ok": False, "code": "step-failed"}
            return ok(c)
        def agent(c):
            c.own_child(lambda: subprocess.Popen(["/bin/true"]), subprocess.Popen.kill, lambda p: p.poll() is not None)
            return ok(c)
        ad = {p: ok for p in launcher["PHASES"]}
        ad["preflight"] = preflight
        ad["directories"] = dirs
        ad["authority"] = auth
        ad["console"] = console_mod["make_console"](lambda c: {"stage": c.published("authority")["stage"], "terminal": factory}, stage_console=gen_mod["stage_console"])
        ad["readiness"] = ready
        ad["agent"] = agent
        res = launcher["rehearse_launcher"](ad)
        if scenario == "readiness-refuse":
            assert res == {"version": 1, "strictState": "unverified", "phase": "readiness", "code": "step-failed", "cleanup": "stopped"}, res
        else:
            assert res is None, res
        restored = termios.tcgetattr(sfd)
        assert (restored[3] & RAW_MASK) == (orig[3] & RAW_MASK), (scenario, restored, orig)
    finally:
        os.close(sfd)
        os.close(mfd)
print("OK")
`, { nodeBin: node.bin, nodeSha: node.sha, sp, pj, sc, pr });
  assert.equal(out.trim(), "OK");
});
