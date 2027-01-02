// Offline tests for #231 slice 3: borrowed control terminal helper
// (lib/strict-borrowed-terminal.py) and integration with make_console().
// Uses disposable test PTYs (os.openpty), a real /bin/sh on a throwaway PTY,
// and synthetic /proc trees only. Strict status remains unverified.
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

test("generate_discriminating_phrase matches browser _PHRASE and rejects bad lengths", linux, () => {
  const out = runPy(String.raw`
import runpy
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
browser_mod = runpy.run_path("lib/strict-launcher-browser.py")
gen = mod["generate_discriminating_phrase"]
browser_re = browser_mod["_PHRASE"]
for count in (3, 4, 5):
    seen = set()
    for _ in range(16):
        p = gen(count)
        assert browser_re.fullmatch(p), (count, p)
        parts = p.split(" ")
        assert len(parts) == count and len(set(parts)) == count, (count, p)
        assert "-" not in p, p
        seen.add(p)
    assert len(seen) >= 12, (count, len(seen))
for bad in (0, 1, 2, 6, True, "4", 99):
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

test("check_clean_terminal_session enforces own tty_nr, allows only session-leader parent, and refuses others", linux, () => {
  const out = runPy(String.raw`
import os, runpy, shutil, tempfile
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
check = mod["check_clean_terminal_session"]

mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
tmp = tempfile.mkdtemp(prefix="bt-proc-")
try:
    my_pid = os.getpid()
    my_ppid = max(os.getppid(), 2)
    my_sid = os.getsid(my_pid)
    rdev = os.fstat(sfd).st_rdev

    def add_stat(pid, *, state="S", ppid=1, sid=999999, tty_nr=0, comm=b"sleep"):
        p = os.path.join(tmp, str(pid))
        os.makedirs(p, exist_ok=True)
        with open(os.path.join(p, "stat"), "wb") as f:
            f.write(f"{pid} (".encode() + comm + f") {state} {ppid} 1 {sid} {tty_nr} 0 0 0 0\n".encode())

    # tcgetsid and allowed_pids are removed; require_foreground defaults to True.
    assert "allowed_pids" not in check.__kwdefaults__
    assert check.__kwdefaults__["require_foreground"] is True
    assert mod["BorrowedTerminal"].open.__kwdefaults__["require_foreground"] is True
    assert mod["prepare_borrowed_terminal"].__kwdefaults__["require_foreground"] is True

    # Missing own stat fails closed.
    assert check(sfd, proc_root=tmp, require_foreground=False)["reason"] == "self-stat-unreadable"

    # Own tty_nr must match tty_rdev.
    add_stat(my_pid, ppid=my_ppid, sid=my_sid, tty_nr=0)
    assert check(sfd, proc_root=tmp, require_foreground=False)["reason"] == "not-controlling-tty"
    add_stat(my_pid, ppid=my_ppid, sid=my_sid, tty_nr=rdev + 1)
    assert check(sfd, proc_root=tmp, require_foreground=False)["reason"] == "not-controlling-tty"

    # Clean session with unrelated process, zombie in our session, and direct parent == session leader.
    add_stat(my_pid, ppid=my_ppid, sid=my_ppid, tty_nr=rdev)
    add_stat(my_ppid, ppid=1, sid=my_ppid, tty_nr=rdev, comm=b"sh")
    add_stat(2001, sid=999998, comm=b"\xff\xfe")
    add_stat(2002, state="Z", sid=my_ppid, tty_nr=rdev)
    res = check(sfd, proc_root=tmp, require_foreground=False)
    assert res["ok"] is True and res["sessionId"] == my_ppid, res

    # With default require_foreground=True, a non-controlling/non-foreground PTY refuses.
    res_fg = check(sfd, proc_root=tmp)
    assert res_fg["ok"] is False and res_fg["code"] == "terminal-session-not-clean" and res_fg["reason"] in ("foreground-check-failed", "not-foreground"), res_fg

    # If direct parent is NOT the session leader, parent is refused.
    add_stat(my_pid, ppid=my_ppid, sid=777777, tty_nr=rdev)
    add_stat(my_ppid, ppid=1, sid=777777, tty_nr=rdev, comm=b"sh")
    res_nonleader = check(sfd, proc_root=tmp, require_foreground=False)
    assert res_nonleader["ok"] is False and res_nonleader["reason"] == "other-session-process", res_nonleader

    # Restore leader parent; extra live process sharing session refuses.
    add_stat(my_pid, ppid=my_ppid, sid=my_ppid, tty_nr=rdev)
    add_stat(my_ppid, ppid=1, sid=my_ppid, tty_nr=rdev, comm=b"sh")
    add_stat(2003, sid=my_ppid, tty_nr=0)
    assert check(sfd, proc_root=tmp, require_foreground=False)["reason"] == "other-session-process"
    os.unlink(os.path.join(tmp, "2003", "stat"))

    # Another live process holding the same tty_nr refuses even with different sid.
    add_stat(2004, sid=888888, tty_nr=rdev)
    assert check(sfd, proc_root=tmp, require_foreground=False)["reason"] == "other-session-process"
    os.unlink(os.path.join(tmp, "2004", "stat"))

    # Unreadable same-UID stat fails closed (non-root only).
    if os.geteuid() != 0:
        add_stat(2005, sid=999997)
        sp = os.path.join(tmp, "2005", "stat")
        os.chmod(sp, 0o000)
        try:
            assert check(sfd, proc_root=tmp, require_foreground=False)["code"] == "evidence-unreadable"
        finally:
            os.chmod(sp, 0o600)

    # World-accessible PTY fails closed.
    os.fchmod(sfd, 0o606)
    assert check(sfd, proc_root=tmp, require_foreground=False)["code"] == "real-desktop-invocation-invalid"
finally:
    os.close(sfd)
    os.close(mfd)
    shutil.rmtree(tmp, ignore_errors=True)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("check_clean_terminal_session passes under a real shell session leader and refuses a background job", linux, () => {
  const out = runPy(String.raw`
import fcntl, json, os, select, shlex, subprocess, termios

CHILD_PY = (
    "import json, os, runpy\n"
    "mod = runpy.run_path('lib/strict-borrowed-terminal.py')\n"
    "fd = os.open(os.ttyname(0), os.O_RDWR | os.O_NOCTTY | os.O_CLOEXEC)\n"
    "try:\n"
    "    print(json.dumps(mod['check_clean_terminal_session'](fd)), flush=True)\n"
    "finally:\n"
    "    os.close(fd)\n"
)

def run_in_shell(script):
    mfd, sfd = os.openpty()
    os.fchmod(sfd, 0o600)
    def setup():
        os.setsid()
        fcntl.ioctl(sfd, termios.TIOCSCTTY, 0)
        os.dup2(sfd, 0)
        os.dup2(sfd, 1)
        os.dup2(sfd, 2)
        if sfd > 2:
            os.close(sfd)
        os.close(mfd)
    p = subprocess.Popen(["/bin/sh", "-c", script], preexec_fn=setup, close_fds=True)
    os.close(sfd)
    buf = bytearray()
    try:
        while True:
            r, _, _ = select.select([mfd], [], [], 5.0)
            if not r:
                break
            try:
                chunk = os.read(mfd, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf.extend(chunk)
        p.wait(timeout=5)
    finally:
        if p.poll() is None:
            p.kill()
            p.wait(timeout=5)
        os.close(mfd)
    text = buf.decode("utf-8", errors="replace").strip()
    return json.loads(text.splitlines()[-1])

clean_res = run_in_shell(f"/usr/bin/python3 -I -S -B -c {shlex.quote(CHILD_PY)}")
assert clean_res["ok"] is True, clean_res

bg_res = run_in_shell(
    f"sleep 30 >/dev/null 2>&1 & spid=$!; "
    f"/usr/bin/python3 -I -S -B -c {shlex.quote(CHILD_PY)}; "
    f"kill $spid 2>/dev/null || true; wait $spid 2>/dev/null || true"
)
assert bg_res["ok"] is False and bg_res["reason"] == "other-session-process", bg_res

CHILD_PY_NONFG = (
    "import json, os, runpy\n"
    "os.setpgrp()\n"
    "mod = runpy.run_path('lib/strict-borrowed-terminal.py')\n"
    "fd = os.open(os.ttyname(0), os.O_RDWR | os.O_NOCTTY | os.O_CLOEXEC)\n"
    "try:\n"
    "    print(json.dumps(mod['check_clean_terminal_session'](fd)), flush=True)\n"
    "finally:\n"
    "    os.close(fd)\n"
)
nonfg_res = run_in_shell(f"/usr/bin/python3 -I -S -B -c {shlex.quote(CHILD_PY_NONFG)}")
assert nonfg_res["ok"] is False and nonfg_res["reason"] == "not-foreground", nonfg_res
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("run_preconsole_prompts requires exact space-separated phrase, exact yes, and flushes type-ahead", linux, () => {
  const out = runPy(String.raw`
import os, runpy, select, threading
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
run_prompts = mod["run_preconsole_prompts"]
ATTESTATIONS = mod["ATTESTATIONS"]
PHRASE = "amber cedar harbor quartz"

def exercise(answers, *, pretype=b"", **kwargs):
    mfd, sfd = os.openpty()
    os.fchmod(sfd, 0o600)
    if pretype:
        os.write(mfd, pretype)
    transcript = bytearray()
    def feeder():
        try:
            pending = b""
            for ans in answers:
                while b"Type yes to continue." not in pending:
                    chunk = os.read(mfd, 4096)
                    if not chunk:
                        return
                    transcript.extend(chunk)
                    pending += chunk
                _, pending = pending.split(b"Type yes to continue.", 1)
                if ans is not None:
                    os.write(mfd, ans)
            while select.select([mfd], [], [], 0.05)[0]:
                transcript.extend(os.read(mfd, 4096))
        except OSError:
            pass
    t = threading.Thread(target=feeder, daemon=True)
    t.start()
    try:
        res = run_prompts(
            sfd,
            phrase=kwargs.get("phrase", PHRASE),
            capture_prefix=kwargs.get("capture_prefix", "deadbeef"),
            window_title=kwargs.get("window_title", "Skeleton decision"),
            timeout_s=kwargs.get("timeout_s", 1.0),
        )
        t.join(timeout=2)
        return res, transcript.decode("utf-8", errors="replace")
    finally:
        os.close(sfd)
        os.close(mfd)

# Happy path with mixed yes\n and yes\r.
ok_answers = [b"yes\n" if i % 2 == 0 else b"yes\r" for i in range(len(ATTESTATIONS))]
res, text = exercise(ok_answers)
assert res == {"ok": True, "phrase": PHRASE}, res
assert "Window title: Skeleton decision" in text
assert "Capture prefix: deadbeef" in text
assert f"Discriminating phrase: {PHRASE}" in text

# Type-ahead written before prompts start is flushed and cannot satisfy question 1.
r_pre, _ = exercise([None], pretype=b"yes\n" * len(ATTESTATIONS), timeout_s=0.2)
assert r_pre == {"ok": False, "code": ATTESTATIONS[0][1]}, r_pre

# Rejections: hyphenated phrase, bad answers, timeout, control chars.
for bad_phrase in ("amber-cedar-harbor-quartz", "two words", "a b c", "bad\nphrase"):
    r_bp, _ = exercise([], phrase=bad_phrase)
    assert r_bp == {"ok": False, "code": "evidence-invalid"}, (bad_phrase, r_bp)
assert exercise([b"no\n"])[0] == {"ok": False, "code": ATTESTATIONS[0][1]}
assert exercise([b"yes \n"])[0] == {"ok": False, "code": ATTESTATIONS[0][1]}
assert exercise([b"yes\n", b"nope\n"])[0] == {"ok": False, "code": ATTESTATIONS[1][1]}
assert exercise([None], timeout_s=0.15)[0] == {"ok": False, "code": ATTESTATIONS[0][1]}
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("BorrowedTerminal flushes raw input, verifies full termios attrs, wraps termios.error, and restores on BaseException", linux, () => {
  const out = runPy(String.raw`
import os, runpy, select, termios, tty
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
before = held_fds()
try:
    # preconsole is removed from open().
    try:
        BT.open(pts, clean_session=False, preconsole={})
    except TypeError:
        pass
    else:
        raise AssertionError("open() must not accept preconsole")

    # Normal open -> write secret in raw mode -> close tty -> release flushes input & restores all attrs.
    bt = BT.open(pts, clean_session=False)
    desc = bt.descriptor()
    assert desc["acquireCtty"] is False and desc["closeAfterSpawn"] is True
    assert (termios.tcgetattr(sfd)[3] & RAW_MASK) == 0
    os.write(mfd, b"SECRETCODE\n")
    select.select([sfd], [], [], 0.1)
    desc["tty"].close()
    assert bt.release() is True
    assert bt.release() is True
    assert termios.tcgetattr(sfd) == orig
    assert select.select([sfd], [], [], 0.05)[0] == [], "unread raw input leaked to shell"
    assert held_fds() == before, held_fds() ^ before

    # Bad path & world-accessible PTY refuse cleanly.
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

    # termios.error in open() is converted to BorrowedTerminalError (OSError subclass).
    real_getattr = termios.tcgetattr
    def boom_getattr(_fd):
        raise termios.error("boom")
    termios.tcgetattr = boom_getattr
    try:
        try:
            BT.open(pts, clean_session=False)
        except Err as err:
            assert isinstance(err, OSError) and err.code == "step-failed"
        else:
            raise AssertionError("expected BorrowedTerminalError on termios.error")
    finally:
        termios.tcgetattr = real_getattr

    # Error after entering raw mode flushes unread input and restores all attributes.
    calls = [0]
    def bad_getattr(fd):
        calls[0] += 1
        attrs = real_getattr(fd)
        if calls[0] >= 2:
            os.write(mfd, b"SECRET2\n")
            select.select([sfd], [], [], 0.1)
            return [attrs[0], attrs[1], attrs[2], attrs[3] | termios.ECHO, attrs[4], attrs[5], attrs[6]]
        return attrs
    termios.tcgetattr = bad_getattr
    try:
        try:
            BT.open(pts, clean_session=False)
        except Err as err:
            assert err.code == "step-failed"
        else:
            raise AssertionError("expected raw-mode-not-entered")
    finally:
        termios.tcgetattr = real_getattr
    assert termios.tcgetattr(sfd) == orig
    assert select.select([sfd], [], [], 0.05)[0] == [], "unread input leaked on open() error"
    assert held_fds() == before, held_fds() ^ before

    # Interruption (BaseException) inside tty.setraw after switching mode still restores termios.
    real_setraw = tty.setraw
    def interrupted_setraw(fd, when=termios.TCSAFLUSH):
        real_setraw(fd, when)
        raise KeyboardInterrupt("interrupted during setraw")
    tty.setraw = interrupted_setraw
    try:
        try:
            BT.open(pts, clean_session=False)
        except KeyboardInterrupt:
            pass
        else:
            raise AssertionError("expected KeyboardInterrupt to propagate")
    finally:
        tty.setraw = real_setraw
    assert termios.tcgetattr(sfd) == orig
    assert held_fds() == before, held_fds() ^ before

    # release() compares ALL termios attributes, not only ECHO/ICANON/ISIG.
    bt2 = BT.open(pts, clean_session=False)
    def altered_oflag(fd):
        attrs = real_getattr(fd)
        return [attrs[0], attrs[1] ^ termios.OPOST, attrs[2], attrs[3], attrs[4], attrs[5], attrs[6]]
    termios.tcgetattr = altered_oflag
    try:
        assert bt2.release() is False
    finally:
        termios.tcgetattr = real_getattr
    assert held_fds() == before, held_fds() ^ before
finally:
    os.close(sfd)
    os.close(mfd)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("prepare_borrowed_terminal flushes queued cooked input on refusal, timeout, and interruption", linux, () => {
  const out = runPy(String.raw`
import os, runpy, select, threading, time
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
prepare = mod["prepare_borrowed_terminal"]
Err = mod["BorrowedTerminalError"]
ATTESTATIONS = mod["ATTESTATIONS"]
PRE = {"phrase": "amber cedar harbor quartz", "capture_prefix": "deadbeef", "window_title": "Skeleton decision", "timeout_s": 1.0}

class PollContext:
    def wait_for_human(self, poll, seconds=1.0):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            res = poll()
            if res is not None:
                return res
            time.sleep(0.01)
        return False

# 1. Refusal after two cooked lines: "no\nqueued-marker\n" leaves nothing readable.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
def feeder_two_lines():
    try:
        pending = b""
        while b"Type yes to continue." not in pending:
            chunk = os.read(mfd, 4096)
            if not chunk:
                return
            pending += chunk
        os.write(mfd, b"no\nqueued-marker\n")
    except OSError:
        pass
t = threading.Thread(target=feeder_two_lines, daemon=True)
t.start()
try:
    try:
        prepare(pts, context=PollContext(), clean_session=False, preconsole=PRE)
    except Err as err:
        assert err.code == ATTESTATIONS[0][1], err.code
    else:
        raise AssertionError("expected BorrowedTerminalError on refusal")
    t.join(timeout=2)
    assert select.select([sfd], [], [], 0.05)[0] == [], "queued cooked line leaked after refusal"
finally:
    t.join(timeout=2)
    os.close(sfd)
    os.close(mfd)

# 2. Timeout with queued cooked input leaves nothing readable.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
class TimeoutContext:
    def wait_for_human(self, _poll, seconds=1.0):
        os.write(mfd, b"queued-timeout\n")
        assert select.select([sfd], [], [], 0.2)[0], "expected queued bytes before timeout"
        return False
try:
    try:
        prepare(pts, context=TimeoutContext(), clean_session=False, preconsole=PRE)
    except Err as err:
        assert err.code == ATTESTATIONS[0][1], err.code
    else:
        raise AssertionError("expected BorrowedTerminalError on timeout")
    assert select.select([sfd], [], [], 0.05)[0] == [], "queued cooked line leaked after timeout"
finally:
    os.close(sfd)
    os.close(mfd)

# 3. Interruption (KeyboardInterrupt) propagates untouched and leaves nothing readable.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
class InterruptContext:
    def wait_for_human(self, _poll, seconds=1.0):
        os.write(mfd, b"queued-after-interrupt\n")
        assert select.select([sfd], [], [], 0.2)[0], "expected queued bytes before interrupt"
        raise KeyboardInterrupt("interrupted")
try:
    try:
        prepare(pts, context=InterruptContext(), clean_session=False, preconsole=PRE)
    except KeyboardInterrupt as exc:
        assert str(exc) == "interrupted", exc
    else:
        raise AssertionError("expected KeyboardInterrupt to propagate")
    assert select.select([sfd], [], [], 0.05)[0] == [], "queued cooked line leaked after interruption"
finally:
    os.close(sfd)
    os.close(mfd)

# 4. A PTY refused by clean-session validation keeps its queued input untouched.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
try:
    os.write(mfd, b"unrelated-line\n")
    assert select.select([sfd], [], [], 0.2)[0], "expected queued line on unrelated PTY"
    try:
        prepare(pts, context=PollContext(), preconsole=PRE)
    except Err as err:
        assert err.code == "terminal-session-not-clean", err.code
    else:
        raise AssertionError("expected clean-session refusal on unrelated PTY")
    assert select.select([sfd], [], [], 0.05)[0], "queued input on refused PTY was flushed"
    assert os.read(sfd, 64) == b"unrelated-line\n"
finally:
    os.close(sfd)
    os.close(mfd)

print("OK")
`);
  assert.equal(out.trim(), "OK");
});

storeTest("prepare_borrowed_terminal runs prompts via wait_for_human off console deadline, handles SIGINT, and integrates with make_console()", linux, (t) => {
  const node = resolveTestNode();
  const base = fs.mkdtempSync(path.join(storeRoot(), "bt-int-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sp = path.join(base, "sp");
  const pj = path.join(base, "pj");
  const sc = path.join(base, "sc");
  const pr = path.join(base, "pr");
  for (const d of [sp, pj, sc, pr]) fs.mkdirSync(d, { mode: 0o700 });

  const out = runPy(String.raw`
import json, os, runpy, signal, subprocess, sys, termios, threading, time
DATA = json.loads(sys.stdin.read())
launcher = runpy.run_path("lib/strict-launcher.py")
console_mod = runpy.run_path("lib/strict-launcher-console.py")
gen_mod = runpy.run_path("lib/strict-protected-generation.py")
bt_mod = runpy.run_path("lib/strict-borrowed-terminal.py")
prepare = bt_mod["prepare_borrowed_terminal"]
ATTESTATIONS = bt_mod["ATTESTATIONS"]
RAW_MASK = termios.ECHO | termios.ICANON | termios.ISIG
AUTH_JS = "import net from 'node:net'; const s = new net.Socket({fd:Number(process.argv[1]),readable:true,writable:true}); s.on('end',()=>process.exit(0));"
PHRASE = "amber cedar harbor quartz"

for scenario in ("clean-stop", "readiness-refuse", "sigint-during-prompt"):
    mfd, sfd = os.openpty()
    os.fchmod(sfd, 0o600)
    pts = os.ttyname(sfd)
    orig = termios.tcgetattr(sfd)
    stop_feeder = threading.Event()
    def feeder(mode=scenario):
        try:
            pending = b""
            for _ in range(len(ATTESTATIONS)):
                while b"Type yes to continue." not in pending:
                    if stop_feeder.is_set():
                        return
                    chunk = os.read(mfd, 4096)
                    if not chunk:
                        return
                    pending += chunk
                _, pending = pending.split(b"Type yes to continue.", 1)
                if mode == "sigint-during-prompt":
                    os.kill(os.getpid(), signal.SIGINT)
                    return
                # Spread answers over ~2.24s total, longer than the 2s console phase deadline.
                time.sleep(0.32)
                os.write(mfd, b"yes\n")
        except OSError:
            pass
    feeder_thread = threading.Thread(target=feeder, daemon=True)
    held_auth = []
    try:
        enr = object()
        def ok(c): return {"phase": c.phase, "ok": True}
        def preflight(c):
            c.publish({"schema": "strict-launcher-preflight/v1", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
            return ok(c)
        def dirs(c):
            c.own(lambda: "scratch", lambda _: True)
            c.publish({"schema": "strict-launcher-directories/v1", "storePlan": {"storeParent": DATA["sp"], "project": DATA["pj"], "scratch": DATA["sc"]}, "privatePath": DATA["pr"]})
            return ok(c)
        def auth(c):
            s = gen_mod["stage_authority"](enr, lambda fd: subprocess.Popen([DATA["nodeBin"], "--input-type=module", "-e", AUTH_JS, str(fd)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), env={}, start_new_session=True), reconcile_history=lambda e: e is enr)
            held_auth.append(s.authority)
            c.publish({"schema": "strict-launcher-authority/v1", "process": s.authority, "stage": s})
            return ok(c)
        def select_console(c):
            feeder_thread.start()
            factory = prepare(
                pts,
                context=c,
                clean_session=False,
                preconsole={"phrase": PHRASE, "capture_prefix": "deadbeef", "window_title": "Skeleton decision", "timeout_s": 5.0},
            )
            return {"stage": c.published("authority")["stage"], "terminal": factory}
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
        ad["console"] = console_mod["make_console"](select_console, stage_console=gen_mod["stage_console"])
        ad["readiness"] = ready
        ad["agent"] = agent
        # Console phase deadline is 2s; answers take ~2.24s via wait_for_human.
        res = launcher["rehearse_launcher"](ad, deadlines={"console": 2})
        if scenario == "readiness-refuse":
            assert res == {"version": 1, "strictState": "unverified", "phase": "readiness", "code": "step-failed", "cleanup": "stopped"}, res
        elif scenario == "sigint-during-prompt":
            assert res is not None and res["phase"] == "console" and res["cleanup"] == "stopped", res
        else:
            assert res is None, res
        assert termios.tcgetattr(sfd) == orig, (scenario, termios.tcgetattr(sfd), orig)
    finally:
        stop_feeder.set()
        feeder_thread.join(timeout=2)
        for proc in held_auth:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
        os.close(sfd)
        os.close(mfd)
print("OK")
`, { nodeBin: node.bin, nodeSha: node.sha, sp, pj, sc, pr });
  assert.equal(out.trim(), "OK");
});

test("BorrowedTerminal.release treats closed tabs (POLLHUP/EIO) as released while refusing other errors", linux, () => {
  const out = runPy(String.raw`
import errno, os, runpy, select, termios
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
BT = mod["BorrowedTerminal"]

def held_fds():
    return {fd for fd in os.listdir("/proc/self/fd")}

before = held_fds()

# 1. Closing master PTY (POLLHUP) counts as released, idempotent, no leaked FDs.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
bt = BT.open(pts, clean_session=False)
os.close(mfd)
try:
    assert bt.release() is True
    assert bt.release() is True
finally:
    os.close(sfd)
assert held_fds() == before, held_fds() ^ before

# 2. EIO raised during restore on a live PTY counts as released.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
bt = BT.open(pts, clean_session=False)
real_setattr = termios.tcsetattr
def eio_setattr(_fd, _when, _attrs):
    raise termios.error(errno.EIO, "Input/output error")
termios.tcsetattr = eio_setattr
try:
    assert bt.release() is True
finally:
    termios.tcsetattr = real_setattr
    os.close(sfd)
    os.close(mfd)
assert held_fds() == before, held_fds() ^ before

# 3. Non-EIO termios error on a live PTY still returns False.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
bt = BT.open(pts, clean_session=False)
def enotty_setattr(_fd, _when, _attrs):
    raise termios.error(errno.ENOTTY, "Inappropriate ioctl")
termios.tcsetattr = enotty_setattr
try:
    assert bt.release() is False
finally:
    termios.tcsetattr = real_setattr
    os.close(sfd)
    os.close(mfd)
assert held_fds() == before, held_fds() ^ before

# 4. POLLHUP short-circuits restore (so ENOTTY from tcsetattr is never hit).
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
bt = BT.open(pts, clean_session=False)
g = BT.open.__globals__
orig_gone = g["_is_pty_gone"]
setattr_called = [False]
def spy_enotty(_fd, _when, _attrs):
    setattr_called[0] = True
    raise termios.error(errno.ENOTTY, "Inappropriate ioctl")
g["_is_pty_gone"] = lambda _fd: True
termios.tcsetattr = spy_enotty
try:
    assert bt.release() is True
    assert setattr_called[0] is False, "release() called tcsetattr despite POLLHUP"
finally:
    g["_is_pty_gone"] = orig_gone
    termios.tcsetattr = real_setattr
    os.close(sfd)
    os.close(mfd)
assert held_fds() == before, held_fds() ^ before
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

test("BorrowedTerminal.release blocks SIGTTOU when invoked from a background process group", linux, () => {
  const out = runPy(String.raw`
import fcntl, os, select, shlex, subprocess, termios

CHILD = r"""
import os, runpy, signal, subprocess, termios
mod = runpy.run_path("lib/strict-borrowed-terminal.py")
BT = mod["BorrowedTerminal"]
pts = os.ttyname(0)
orig = termios.tcgetattr(0)
bt = BT.open(pts, clean_session=False)
sleeper = subprocess.Popen(["/bin/sleep", "5"], start_new_session=False, preexec_fn=os.setpgrp)
try:
    # Hand foreground to sleeper so we are in a background process group with SIGTTOU unblocked.
    prev = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTTOU})
    try:
        os.tcsetpgrp(0, sleeper.pid)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, prev)
    assert signal.SIGTTOU not in signal.pthread_sigmask(signal.SIG_BLOCK, ())
    assert bt.release() is True
    assert signal.SIGTTOU not in signal.pthread_sigmask(signal.SIG_BLOCK, ())
    assert termios.tcgetattr(0) == orig
finally:
    sleeper.kill()
    sleeper.wait(timeout=2)
print("BG_OK", flush=True)
"""

mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
def setup():
    os.setsid()
    fcntl.ioctl(sfd, termios.TIOCSCTTY, 0)
    os.dup2(sfd, 0)
    os.dup2(sfd, 1)
    os.dup2(sfd, 2)
    if sfd > 2:
        os.close(sfd)
    os.close(mfd)
proc = subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "-c", CHILD], preexec_fn=setup, close_fds=True)
os.close(sfd)
buf = bytearray()
try:
    import time
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        left = deadline - time.monotonic()
        r, _, _ = select.select([mfd], [], [], max(0.05, left))
        if not r:
            if proc.poll() is not None:
                break
            continue
        try:
            chunk = os.read(mfd, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf.extend(chunk)
    rc = proc.wait(timeout=2)
    text = buf.decode("utf-8", errors="replace")
    assert rc == 0 and "BG_OK" in text, (rc, text)
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=2)
    os.close(mfd)
print("OK")
`);
  assert.equal(out.trim(), "OK");
});

storeTest("context.restores_terminal registers before setraw, ignores released/reused FDs, and restores on unproven teardown", linux, (t) => {
  const node = resolveTestNode();
  const base = fs.mkdtempSync(path.join(storeRoot(), "bt-rst-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sp = path.join(base, "sp");
  const pj = path.join(base, "pj");
  const sc = path.join(base, "sc");
  const pr = path.join(base, "pr");
  for (const d of [sp, pj, sc, pr]) fs.mkdirSync(d, { mode: 0o700 });

  const out = runPy(String.raw`
import json, os, runpy, select, subprocess, sys, termios, threading, time, tty
DATA = json.loads(sys.stdin.read())
bt_mod = runpy.run_path("lib/strict-borrowed-terminal.py")
launcher = runpy.run_path("lib/strict-launcher.py")
console_mod = runpy.run_path("lib/strict-launcher-console.py")
gen_mod = runpy.run_path("lib/strict-protected-generation.py")
BT = bt_mod["BorrowedTerminal"]
Err = bt_mod["BorrowedTerminalError"]
RAW_MASK = termios.ECHO | termios.ICANON | termios.ISIG

# 1. Context without restores_terminal refuses with evidence-invalid.
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
try:
    try:
        BT.open(pts, clean_session=False, context=object())
    except Err as err:
        assert err.code == "evidence-invalid", err.code
    else:
        raise AssertionError("expected evidence-invalid for context without restores_terminal")
finally:
    os.close(sfd)
    os.close(mfd)

# 2. Registered BEFORE tty.setraw; no-op after release() even when the FD number is reused.
mfd1, sfd1 = os.openpty()
os.fchmod(sfd1, 0o600)
pts1 = os.ttyname(sfd1)
mfd2, sfd2 = os.openpty()
os.fchmod(sfd2, 0o600)
tty.setraw(sfd2, termios.TCSAFLUSH)
raw2 = termios.tcgetattr(sfd2)
order = []
registered = []
class Ctx:
    def restores_terminal(self, fn):
        order.append("register")
        registered.append(fn)
real_setraw = tty.setraw
def spy_setraw(fd, when=termios.TCSAFLUSH):
    assert order == ["register"], f"setraw ran before restores_terminal: {order}"
    order.append("setraw")
    return real_setraw(fd, when)
tty.setraw = spy_setraw
reused = False
try:
    bt = BT.open(pts1, clean_session=False, context=Ctx())
    old_rfd = bt._restore_fd
    assert order == ["register", "setraw"], order
    assert bt.release() is True
    # Reuse old_rfd onto raw PTY 2; calling registered restore must be a complete no-op.
    os.dup2(sfd2, old_rfd)
    reused = True
    registered[0]()
    assert termios.tcgetattr(sfd2) == raw2, "restore modified a reused FD after release"
    assert termios.tcgetattr(old_rfd) == raw2
finally:
    tty.setraw = real_setraw
    if reused:
        os.close(old_rfd)
    os.close(sfd2); os.close(mfd2)
    os.close(sfd1); os.close(mfd1)

# 3. Registered restore is also a no-op after KeyboardInterrupt inside tty.setraw (with FD reuse).
mfd1, sfd1 = os.openpty()
os.fchmod(sfd1, 0o600)
pts1 = os.ttyname(sfd1)
mfd2, sfd2 = os.openpty()
os.fchmod(sfd2, 0o600)
tty.setraw(sfd2, termios.TCSAFLUSH)
raw2 = termios.tcgetattr(sfd2)
reg2 = []
duped = []
class Ctx2:
    def restores_terminal(self, fn):
        reg2.append(fn)
real_dup = os.dup
def spy_dup(fd):
    new_fd = real_dup(fd)
    duped.append(new_fd)
    return new_fd
def intr_setraw(fd, when=termios.TCSAFLUSH):
    real_setraw(fd, when)
    raise KeyboardInterrupt("boom")
os.dup = spy_dup
tty.setraw = intr_setraw
reused2 = False
try:
    try:
        BT.open(pts1, clean_session=False, context=Ctx2())
    except KeyboardInterrupt:
        pass
    else:
        raise AssertionError("expected KeyboardInterrupt")
    assert len(reg2) == 1 and len(duped) == 1
    os.dup2(sfd2, duped[0])
    reused2 = True
    reg2[0]()
    assert termios.tcgetattr(sfd2) == raw2, "restore modified a reused FD after open error"
    assert termios.tcgetattr(duped[0]) == raw2
finally:
    os.dup = real_dup
    tty.setraw = real_setraw
    if reused2:
        os.close(duped[0])
    os.close(sfd2); os.close(mfd2)
    os.close(sfd1); os.close(mfd1)

# 4. End-to-end unproven teardown: release() is NOT called, yet launcher restores mode & flushes input.
AUTH_JS = "import net from 'node:net'; const s = new net.Socket({fd:Number(process.argv[1]),readable:true,writable:true}); s.on('end',()=>process.exit(0));"
PHRASE = "amber cedar harbor quartz"
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
orig = termios.tcgetattr(sfd)
release_called = [False]
stop_feeder = threading.Event()
def feeder():
    try:
        pending = b""
        for _ in range(len(bt_mod["ATTESTATIONS"])):
            while b"Type yes to continue." not in pending:
                if stop_feeder.is_set(): return
                chunk = os.read(mfd, 4096)
                if not chunk: return
                pending += chunk
            _, pending = pending.split(b"Type yes to continue.", 1)
            os.write(mfd, b"yes\n")
    except OSError:
        pass
ft = threading.Thread(target=feeder, daemon=True)
held_auth = []
try:
    enr = object()
    def ok(c): return {"phase": c.phase, "ok": True}
    def preflight(c):
        c.publish({"schema": "strict-launcher-preflight/v1", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
        return ok(c)
    def dirs(c):
        c.own(lambda: "scratch", lambda _: True)
        c.publish({"schema": "strict-launcher-directories/v1", "storePlan": {"storeParent": DATA["sp"], "project": DATA["pj"], "scratch": DATA["sc"]}, "privatePath": DATA["pr"]})
        return ok(c)
    def auth(c):
        s = gen_mod["stage_authority"](enr, lambda fd: subprocess.Popen([DATA["nodeBin"], "--input-type=module", "-e", AUTH_JS, str(fd)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), env={}, start_new_session=True), reconcile_history=lambda e: e is enr)
        held_auth.append(s.authority)
        c.publish({"schema": "strict-launcher-authority/v1", "process": s.authority, "stage": s})
        return ok(c)
    def select_console(c):
        ft.start()
        inner_factory = bt_mod["prepare_borrowed_terminal"](
            pts, context=c, clean_session=False,
            preconsole={"phrase": PHRASE, "capture_prefix": "deadbeef", "window_title": "Skeleton decision", "timeout_s": 5.0},
        )
        def tracked_factory():
            d = inner_factory()
            orig_rel = d["release"]
            def spy_rel():
                release_called[0] = True
                return orig_rel()
            d["release"] = spy_rel
            return d
        return {"stage": c.published("authority")["stage"], "terminal": tracked_factory}
    def ready(c):
        assert (termios.tcgetattr(sfd)[3] & RAW_MASK) == 0
        os.write(mfd, b"SECRET-UNPROVEN\n")
        select.select([sfd], [], [], 0.1)
        return ok(c)
    def agent(c):
        c.own_child(lambda: subprocess.Popen(["/bin/true"]), lambda _p: None, lambda _p: False)
        return {"phase": "agent", "ok": False, "code": "step-failed"}
    ad = {p: ok for p in launcher["PHASES"]}
    ad["preflight"] = preflight
    ad["directories"] = dirs
    ad["authority"] = auth
    ad["console"] = console_mod["make_console"](select_console, stage_console=gen_mod["stage_console"])
    ad["readiness"] = ready
    ad["agent"] = agent
    rep = launcher["rehearse_launcher"](ad, deadlines={"console": 5}, exit_seconds=0.3)
    assert rep is not None and rep["cleanup"] == "unproven", rep
    assert release_called[0] is False, "release() must not run on unproven teardown"
    assert termios.tcgetattr(sfd) == orig, "terminal stayed raw after unproven teardown"
    assert select.select([sfd], [], [], 0.05)[0] == [], "unread input leaked after unproven teardown"
finally:
    stop_feeder.set()
    ft.join(timeout=2)
    for proc in held_auth:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
    os.close(sfd); os.close(mfd)
print("OK")
`, { nodeBin: node.bin, nodeSha: node.sha, sp, pj, sc, pr });
  assert.equal(out.trim(), "OK");
});

storeTest("make_borrowed_terminal builds terminal(context, phrase, capture) compatible with make_approval_table", linux, (t) => {
  const node = resolveTestNode();
  const base = fs.mkdtempSync(path.join(storeRoot(), "bt-tbl-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sp = path.join(base, "sp");
  const pj = path.join(base, "pj");
  const sc = path.join(base, "sc");
  const pr = path.join(base, "pr");
  for (const d of [sp, pj, sc, pr]) fs.mkdirSync(d, { mode: 0o700 });

  const out = runPy(String.raw`
from collections import namedtuple
import json, os, runpy, subprocess, sys, termios, threading, time
DATA = json.loads(sys.stdin.read())
bt_mod = runpy.run_path("lib/strict-borrowed-terminal.py")
table_mod = runpy.run_path("lib/strict-launcher-approval-table.py")
launcher = runpy.run_path("lib/strict-launcher.py")
console_mod = runpy.run_path("lib/strict-launcher-console.py")
gen_mod = runpy.run_path("lib/strict-protected-generation.py")

# 1. Default export is callable and rejects non-PTY stdin / bad args / bad context by returning None.
default_term = bt_mod["terminal"]
assert callable(default_term)
class DummyCtx:
    def wait_for_human(self, poll, seconds=1.0): return False
    def restores_terminal(self, _fn): pass
assert default_term(object(), "amber cedar harbor quartz", "deadbeef0123") is None
assert default_term(DummyCtx(), "bad-phrase", "deadbeef0123") is None
assert default_term(DummyCtx(), "amber cedar harbor quartz", "bad\ncapture") is None

# Bad factory config raises ValueError.
for kw in ({"tty_path": "/dev/null"}, {"window_title": "bad\ntitle"}, {"timeout_s": 0}, {"clean_session": "yes"}):
    try:
        bt_mod["make_borrowed_terminal"](**kw)
    except ValueError:
        pass
    else:
        raise AssertionError(f"expected ValueError for {kw!r}")

# 2. Compatible with make_approval_table(host=..., terminal=...).
Host = namedtuple("Host", "preflight directories pins")
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
try:
    term_fn = bt_mod["make_borrowed_terminal"](tty_path=pts, clean_session=False, timeout_s=5.0)
    tbl = table_mod["make_approval_table"](host=Host(lambda c: None, lambda c: None, lambda c: None), terminal=term_fn)
    assert isinstance(tbl, dict) and set(tbl) == {"preflight", "directories", "history", "authority", "console", "readiness", "listener", "browser", "stop"}, tbl

    # 3. Refusal inside terminal() returns None cleanly (never leaks BorrowedTerminalError).
    def refuse_feeder():
        try:
            buf = b""
            while b"Type yes to continue." not in buf:
                chunk = os.read(mfd, 4096)
                if not chunk: return
                buf += chunk
            os.write(mfd, b"no\n")
        except OSError:
            pass
    rt = threading.Thread(target=refuse_feeder, daemon=True)
    rt.start()
    class RefCtx:
        def wait_for_human(self, poll, seconds=1.0):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                ans = poll()
                if ans is not None: return ans
                time.sleep(0.01)
            return False
        def restores_terminal(self, _fn): pass
    assert term_fn(RefCtx(), "amber cedar harbor quartz", "deadbeef0123") is None
    rt.join(timeout=2)
finally:
    os.close(sfd); os.close(mfd)

# 4. Full happy path: prints phrase/capture/title, leaves zero extra FDs, returns factory for make_console.
AUTH_JS = "import net from 'node:net'; const s = new net.Socket({fd:Number(process.argv[1]),readable:true,writable:true}); s.on('end',()=>process.exit(0));"
PHRASE = "amber cedar harbor quartz"
CAPTURE = "deadbeef0123"
mfd, sfd = os.openpty()
os.fchmod(sfd, 0o600)
pts = os.ttyname(sfd)
orig = termios.tcgetattr(sfd)
transcript = bytearray()
stop_feeder = threading.Event()
def ok_feeder():
    try:
        pending = b""
        for _ in range(len(bt_mod["ATTESTATIONS"])):
            while b"Type yes to continue." not in pending:
                if stop_feeder.is_set(): return
                chunk = os.read(mfd, 4096)
                if not chunk: return
                transcript.extend(chunk)
                pending += chunk
            _, pending = pending.split(b"Type yes to continue.", 1)
            os.write(mfd, b"yes\n")
        import select as _sel
        while _sel.select([mfd], [], [], 0.05)[0]:
            transcript.extend(os.read(mfd, 4096))
    except OSError:
        pass
ft = threading.Thread(target=ok_feeder, daemon=True)
held_auth = []
try:
    term_fn = bt_mod["make_borrowed_terminal"](tty_path=pts, clean_session=False, timeout_s=5.0)
    enr = object()
    def ok(c): return {"phase": c.phase, "ok": True}
    def preflight(c):
        c.publish({"schema": "strict-launcher-preflight/v1", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
        return ok(c)
    def dirs(c):
        c.own(lambda: "scratch", lambda _: True)
        c.publish({"schema": "strict-launcher-directories/v1", "storePlan": {"storeParent": DATA["sp"], "project": DATA["pj"], "scratch": DATA["sc"]}, "privatePath": DATA["pr"]})
        return ok(c)
    def auth(c):
        s = gen_mod["stage_authority"](enr, lambda fd: subprocess.Popen([DATA["nodeBin"], "--input-type=module", "-e", AUTH_JS, str(fd)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), env={}, start_new_session=True), reconcile_history=lambda e: e is enr)
        held_auth.append(s.authority)
        c.publish({"schema": "strict-launcher-authority/v1", "process": s.authority, "stage": s})
        return ok(c)
    def select_console(c):
        before_fds = set(os.listdir("/proc/self/fd"))
        ft.start()
        factory = term_fn(c, PHRASE, CAPTURE)
        assert callable(factory), "expected factory"
        after_fds = set(os.listdir("/proc/self/fd"))
        assert after_fds == before_fds, ("terminal() left FD open", after_fds ^ before_fds)
        return {"stage": c.published("authority")["stage"], "terminal": factory}
    def agent(c):
        c.own_child(lambda: subprocess.Popen(["/bin/true"]), subprocess.Popen.kill, lambda p: p.poll() is not None)
        return ok(c)
    ad = {p: ok for p in launcher["PHASES"]}
    ad["preflight"] = preflight
    ad["directories"] = dirs
    ad["authority"] = auth
    ad["console"] = console_mod["make_console"](select_console, stage_console=gen_mod["stage_console"])
    ad["agent"] = agent
    res = launcher["rehearse_launcher"](ad, deadlines={"console": 5})
    assert res is None, res
    text = transcript.decode("utf-8", errors="replace")
    assert PHRASE in text and CAPTURE in text and bt_mod["DEFAULT_WINDOW_TITLE"] in text, text
    assert termios.tcgetattr(sfd) == orig
finally:
    stop_feeder.set()
    ft.join(timeout=2)
    for proc in held_auth:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
    os.close(sfd); os.close(mfd)
print("OK")
`, { nodeBin: node.bin, nodeSha: node.sha, sp, pj, sc, pr });
  assert.equal(out.trim(), "OK");
});
