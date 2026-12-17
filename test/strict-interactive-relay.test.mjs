// #270: non-live tests for the interactive relay's frame parser, pane input
// gate and client pin. No client, sandbox, display or network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RELAY = fileURLToPath(new URL("./live/strict-interactive-claude-relay.py", import.meta.url));
const linux = { skip: process.platform !== "linux" };

function python(body, ...args) {
  const script = `
import json, os, runpy, socket, sys
m = runpy.run_path(sys.argv[1])
Relay, Refused = m["AgentRelay"], m["RelayRefused"]
class Filter:
    def __init__(self): self.pushes = []
    def push(self, data):
        self.pushes.append(bytes(data))
        return bytes(data)
def fresh():
    r = object.__new__(Relay)
    r.text_filter = Filter()
    r.pending, r.output, r.input, r.send = bytearray(), bytearray(), bytearray(), bytearray()
    r.ready = r.prompted = r.turn = False
    r.prompt_sent = r.reply_delivered = False
    r.pre_prompt_output = 0
    r.reply_tail = b""
    return r
def frame(kind, payload): return kind + len(payload).to_bytes(2, "big") + payload
def outcome(fn):
    try:
        fn()
        return "ok"
    except Refused as e:
        return "refused:%d" % e.status
    except RuntimeError as e:
        return str(e)
${body}
`;
  const child = spawnSync("/usr/bin/python3", ["-I", "-c", script, RELAY, ...args], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test("#270: relay frames are bounded, typed and reassembled across reads", linux, () => {
  const got = python(`
out = {}
r = fresh()
data = frame(b"O", b"hello\\n")
r.receive(data[:2]); a = bytes(r.output)
r.receive(data[2:5]); b = bytes(r.output)
r.receive(data[5:]); c = bytes(r.output)
out["split"] = [a.decode(), b.decode(), c.decode()]
r = fresh(); r.receive(b"".join(frame(b"O", b"x") for _ in range(50)))
out["batched"] = [len(r.text_filter.pushes), bytes(r.output).decode()]
for label, block in [("empty", b""), ("oversize-read", b"O" * 8193),
                     ("unknown-kind", frame(b"X", b"a")), ("zero-length", b"O\\x00\\x00"),
                     ("long-status", b"S" + (513).to_bytes(2, "big")),
                     ("bad-status", frame(b"S", b'{"event":"other"}'))]:
    r = fresh(); out[label] = outcome(lambda: r.receive(block))
r = fresh(); out["long-output"] = outcome(lambda: r.receive(b"O" + (8193).to_bytes(2, "big")))
ready, turn = frame(b"S", b'{"event":"ready"}'), frame(b"S", b'{"event":"turn"}')
r = fresh(); r.receive(ready); out["ready"] = r.ready
out["second-ready"] = outcome(lambda: r.receive(ready))
r = fresh(); r.receive(ready); out["turn-unprompted"] = outcome(lambda: r.receive(turn))
r = fresh(); r.receive(ready); r.prompted = True; r.receive(turn); out["turn"] = r.turn
out["second-turn"] = outcome(lambda: r.receive(turn))
MAX, CHUNK = m["MAX_BUFFER"], m["PTY_CHUNK"]
r = fresh(); r.output.extend(b"y" * (MAX - 2))
out["output-limit"] = outcome(lambda: r.receive(frame(b"O", b"abc")))
r = fresh(); r.output.extend(b"y" * (MAX - 3)); r.receive(frame(b"O", b"abc"))
out["output-at-limit"] = len(r.output) == MAX
# Acceptance exactly at each bound.
r = fresh(); big = frame(b"O", b"z" * CHUNK)
r.receive(big[:CHUNK]); r.receive(big[CHUNK:])
out["frame-at-chunk"] = [len(r.output), [len(p) for p in r.text_filter.pushes]]
r = fresh(); out["read-at-chunk"] = outcome(lambda: r.receive(b"O" + CHUNK.to_bytes(2, "big") + b"z" * (CHUNK - 3)))
r = fresh(); out["status-at-512"] = outcome(lambda: r.receive(b"S" + (512).to_bytes(2, "big") + b"x" * 509))
r = fresh(); full = frame(b"S", b"x" * 512)
out["status-512-complete"] = outcome(lambda: (r.receive(full[:CHUNK]), r.receive(full[CHUNK:]) if len(full) > CHUNK else None))
# One read that completes a split full-size frame and carries a second frame.
r = fresh(); big = frame(b"O", b"z" * CHUNK); tail = frame(b"O", b"tail")
r.receive(big[:CHUNK - 7]); r.receive(big[CHUNK - 7:] + tail)
out["filter-chunks"] = [len(p) for p in r.text_filter.pushes]
# A frame one byte short stays pending.
r = fresh(); data = frame(b"O", b"hello")
r.receive(data[:len(data) - 1]); out["one-short"] = bytes(r.output).decode()
# A turn is never accepted before ready, even when prompted.
r = fresh(); r.prompted = True
out["turn-before-ready"] = outcome(lambda: r.receive(turn))
print(json.dumps(out))
`);
  assert.deepEqual(got, {
    split: ["", "", "hello\n"],
    batched: [1, "x".repeat(50)],
    empty: "interactive-agent-exited",
    "oversize-read": "interactive-agent-frame-refused",
    "unknown-kind": "interactive-agent-frame-refused",
    "zero-length": "interactive-agent-frame-refused",
    "long-status": "interactive-agent-frame-refused",
    "bad-status": "interactive-agent-status-refused",
    "long-output": "interactive-agent-frame-refused",
    ready: true, "second-ready": "interactive-agent-status-refused",
    "turn-unprompted": "interactive-agent-status-refused",
    turn: true, "second-turn": "interactive-agent-status-refused",
    "output-limit": "interactive-agent-output-limit",
    "output-at-limit": true,
    "frame-at-chunk": [8192, [8192]],
    "read-at-chunk": "ok",
    "status-at-512": "ok",
    "status-512-complete": "interactive-agent-status-refused",
    "filter-chunks": [8192, 4],
    "one-short": "",
    "turn-before-ready": "interactive-agent-status-refused",
  });
});

test("#270: the pane may only type witness, once, after the client is ready", linux, () => {
  const got = python(`
def gate(chunks, ready):
    r = fresh(); r.ready = ready
    r.listener, lp = socket.socketpair(); r.channel, cp = socket.socketpair(); r.pane, pane = socket.socketpair()
    try:
        for chunk in chunks:
            pane.sendall(chunk)
            stdin_ready = r.poll(0.2)
        return ["ok", r.prompted, bytes(r.send).decode(), stdin_ready]
    except Refused as e:
        return ["refused:%d" % e.status, r.prompted, bytes(r.send).decode()]
    finally:
        for s in (r.listener, lp, r.channel, cp, r.pane, pane): s.close()
P = m["PROMPT"].decode()
print(json.dumps({
    "exact": gate([b"witness\\n"], True),
    "typed": gate([b"wit", b"ness", b"\\n"], True),
    "wrong": gate([b"witnesx"], True),
    "not-ready": gate([b"witness\\n"], False),
    "again": gate([b"witness\\n", b"w"], True),
    "PROMPT": P,
}))
`);
  const P = got.PROMPT;
  // stdin is /dev/null here, so poll() reports fd 0 readable.
  assert.deepEqual(got.exact, ["ok", true, P, true]);
  assert.deepEqual(got.typed, ["ok", true, P, true]);
  assert.deepEqual(got.wrong, ["refused:41", false, ""]);
  assert.deepEqual(got["not-ready"], ["refused:42", false, ""]);
  // The second poll drains PROMPT to the channel before refusing the extra byte.
  assert.deepEqual(got.again, ["refused:41", true, ""]);
});

test("#270: completion evidence comes from the current pane delivery", linux, () => {
  const got = python(`
r = fresh()
r.listener, listener = socket.socketpair()
r.channel, channel = socket.socketpair()
r.pane, pane = socket.socketpair()
reply = m["FIXTURE_REPLY"]
try:
    r.ready = r.prompted = True
    r.receive(frame(b"O", reply))
    r.send.extend(m["PROMPT"])
    r.poll(0.2)
    assert channel.recv(512) == m["PROMPT"]
    assert pane.recv(512) == reply
    old = r.witnessed_reply()

    r.receive(frame(b"O", reply[:8]))
    r.poll(0.2)
    assert pane.recv(512) == reply[:8]
    partial = r.witnessed_reply()
    r.receive(frame(b"O", reply[8:]))
    queued = r.witnessed_reply()
    r.poll(0.2)
    assert pane.recv(512) == reply[8:]
    delivered = r.witnessed_reply()

    status_only = fresh()
    status_only.pane = r.pane
    status_only.ready = status_only.prompted = status_only.prompt_sent = True
    status_only.receive(frame(b"S", b'{"event":"turn"}'))
    print(json.dumps([old, partial, queued, delivered, status_only.witnessed_reply()]))
finally:
    for endpoint in (r.listener, listener, r.channel, channel, r.pane, pane): endpoint.close()
`);
  assert.deepEqual(got, [false, false, false, true, false]);
});

test("#270: pin_client copies exactly the pinned ELF bytes and refuses anything else", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skel-pin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("pinned client bytes")]);
  const pin = createHash("sha256").update(elf).digest("hex");
  const write = (name, bytes, mode) => fs.writeFileSync(path.join(dir, name), bytes, { mode });
  write("good", elf, 0o755);
  write("plain", elf, 0o644);
  write("script", Buffer.from("#!/bin/sh\n"), 0o755);
  write("tiny", Buffer.from([0x7f, 0x45]), 0o755);
  fs.symlinkSync(path.join(dir, "good"), path.join(dir, "link"));
  const got = python(`
from pathlib import Path
import hashlib, stat as st_mod
src, pin = sys.argv[2], sys.argv[3]
def own(name):
    # Each file's own digest, so only the check under test can refuse it.
    with open(os.path.join(src, name), "rb") as f: return hashlib.sha256(f.read()).hexdigest()
os.mkfifo(os.path.join(src, "fifo")); os.chmod(os.path.join(src, "fifo"), 0o755)
with open(os.path.join(src, "huge"), "wb") as f:
    f.write(b"\x7fELF"); f.truncate(512 * 1024 * 1024 + 1)
os.chmod(os.path.join(src, "huge"), 0o755)
out = {}
for label, name, digest in [("good", "good", pin), ("wrong-pin", "good", "0" * 64), ("not-executable", "plain", own("plain")),
                            ("not-elf", "script", own("script")), ("too-small", "tiny", own("tiny")), ("symlink", "link", pin),
                            ("fifo", "fifo", "0" * 64), ("oversize", "huge", "0" * 64)]:
    root = Path(src) / ("root-" + label); root.mkdir()
    try:
        target = m["pin_client"](os.path.join(src, name), digest, root)
        st = os.stat(target)
        out[label] = ["ok", oct(st.st_mode & 0o777), open(target, "rb").read() == open(os.path.join(src, "good"), "rb").read()]
    except RuntimeError as e:
        out[label] = [str(e)]
    except OSError as e:
        out[label] = ["oserror"]
# A writable pre-existing target is refused by the exclusive create itself.
root = Path(src) / "root-existing"; root.mkdir()
(root / "pinned-client").write_bytes(b"old"); os.chmod(root / "pinned-client", 0o644)
try:
    m["pin_client"](os.path.join(src, "good"), pin, root)
    out["existing-target"] = ["ok"]
except FileExistsError:
    out["existing-target"] = ["exists"]
except OSError:
    out["existing-target"] = ["oserror"]
print(json.dumps(out))
`, dir, pin);
  const refused = ["interactive-client-pin-refused"];
  assert.deepEqual(got, {
    good: ["ok", "0o500", true],
    "wrong-pin": refused, "not-executable": refused, "not-elf": refused, "too-small": refused,
    fifo: refused, oversize: refused, symlink: ["oserror"], "existing-target": ["exists"],
  });
});

test("#270: attach accepts only the pinned pane script, foreground on its own terminal", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skel-attach-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pane = path.join(dir, "pane.mjs");
  const other = path.join(dir, "other.mjs");
  // TARGET lets one case connect to the relay while naming another socket in argv.
  const source = 'import net from "node:net"; net.connect(process.env.TARGET ?? process.argv[2]); setTimeout(() => {}, 30000);\n';
  fs.writeFileSync(pane, source);
  fs.writeFileSync(other, source);
  const got = python(`
import pathlib, select, signal, time
node, pane, other, root = sys.argv[2], sys.argv[3], sys.argv[4], pathlib.Path(sys.argv[5])
identity = m["terminal_identity"]
spare_master, spare = os.openpty()
relay = Relay(root, identity(os.fstat(spare)), node, pane)
sock = str(relay.path)
children = []

def spawn(setup, argv, on_slave=None, env=None):
    """Fork a child that arranges its terminal with setup(), then execs argv."""
    master, slave = os.openpty()
    if on_slave is not None:
        on_slave(slave)
    pid = os.fork()
    if pid == 0:
        try:
            setup(slave)
            os.execve(argv[0], argv, env if env is not None else {})
        finally:
            os._exit(127)
    os.close(slave)
    children.append((pid, master))
    return pid

def foreground(slave):
    os.login_tty(slave)

def background(slave):
    os.login_tty(slave)
    mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
    child = os.fork()
    if child:
        def stop(_signal, _frame):
            try: os.kill(child, signal.SIGKILL)
            except ProcessLookupError: pass
        signal.signal(signal.SIGTERM, stop)
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        os.waitpid(child, 0)
        os._exit(0)
    signal.pthread_sigmask(signal.SIG_SETMASK, mask)
    os.setpgid(0, 0)

def null_stdio(slave):
    os.login_tty(slave)
    null = os.open("/dev/null", os.O_RDWR)
    os.dup2(null, 0); os.dup2(null, 1)

def split(slave):
    os.login_tty(slave)
    os.dup2(spare, 1)

def no_terminal(slave):
    os.setsid()
    null = os.open("/dev/null", os.O_RDWR)
    os.dup2(null, 0); os.dup2(null, 1)

def attached(setup, argv, keep=False, on_slave=None, env=None):
    spawn(setup, argv, on_slave, env)
    if not select.select([relay.listener], [], [], 10)[0]:
        raise AssertionError("pane fixture did not connect")
    before = relay.pane
    relay.attach()
    result = relay.pane is not before
    if result and not keep:
        relay.pane.close()
        relay.pane = None
    return result

PANE = [node, pane, sock]
out = {}
try:
    out["foreground"] = attached(foreground, PANE)
    out["background"] = attached(background, PANE)
    out["nullStdio"] = attached(null_stdio, PANE)
    out["splitStdio"] = attached(split, PANE)
    out["noTerminal"] = attached(no_terminal, PANE)
    out["otherScript"] = attached(foreground, [node, other, sock])
    # A mismatched pin exercises the executable identity check without running code from tmpdir.
    dev, inode = relay.node_identity
    relay.node_identity = dev, inode + 1
    try:
        out["notPinnedNode"] = attached(foreground, PANE)
    finally:
        relay.node_identity = dev, inode
    out["nodeOptions"] = attached(foreground, PANE, env={"NODE_OPTIONS": "--no-warnings"})
    # Harmless values: the loader skips a missing preload or library path, so the pane still connects.
    # Any environment at all is refused; the operator command starts the pane under env -i.
    out["ldPreload"] = attached(foreground, PANE, env={"LD_PRELOAD": str(root / "absent.so")})
    out["ldLibraryPath"] = attached(foreground, PANE, env={"LD_LIBRARY_PATH": str(root / "absent")})
    out["anyEnv"] = attached(foreground, PANE, env={"LANG": "C.UTF-8"})
    out["opensslConf"] = attached(foreground, PANE, env={"OPENSSL_CONF": str(root / "absent.cnf")})
    # The printed operator command: env -i clears what the shell exports, then execs the pane.
    out["printedCommand"] = attached(foreground, ["/usr/bin/env", "-i", *PANE],
                                     env={"LD_PRELOAD": str(root / "absent.so"), "NODE_OPTIONS": "--no-warnings"})
    out["otherSocket"] = attached(foreground, [node, pane, str(root / "elsewhere.sock")], env={"TARGET": sock})
    # The pane's own terminal is the operator's control terminal.
    def as_control(slave):
        relay.control_identity = identity(os.fstat(slave))
    out["controlTerminal"] = attached(foreground, PANE, on_slave=as_control)
    relay.control_identity = identity(os.fstat(spare))
    first = attached(foreground, PANE, keep=True)
    out["secondWhileAttached"] = [first, attached(foreground, PANE), relay.pane is not None]
finally:
    # The background supervisor terminates and reaps the child it forked.
    for pid, _ in children:
        try: os.kill(pid, signal.SIGTERM)
        except ProcessLookupError: pass
    for pid, master in children:
        try: os.waitpid(pid, 0)
        except ChildProcessError: pass
        os.close(master)
    relay.close()
    os.close(spare); os.close(spare_master)
print(json.dumps(out))
`, process.execPath, pane, other, dir);
  assert.deepEqual(got, {
    foreground: true,
    background: false,
    nullStdio: false,
    splitStdio: false,
    noTerminal: false,
    otherScript: false,
    notPinnedNode: false,
    nodeOptions: false,
    ldPreload: false,
    ldLibraryPath: false,
    anyEnv: false,
    opensslConf: false,
    printedCommand: true,
    otherSocket: false,
    controlTerminal: false,
    secondWhileAttached: [true, false, true],
  });
});

test("#78/N6: AgentRelay idle timer emits one exact withheld notice per generation and clears when completed", linux, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skel-relay-idle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pane = path.join(dir, "pane.mjs");
  const badFilter = path.join(dir, "bad-filter.mjs");
  const spyFilter = path.join(dir, "spy-filter.mjs");
  const spyLog = path.join(dir, "spy-headers.json");
  fs.writeFileSync(pane, "// placeholder");
  fs.writeFileSync(
    badFilter,
    'let buf = Buffer.alloc(0);\n' +
      'process.stdin.on("data", (d) => {\n' +
      '  buf = Buffer.concat([buf, d]);\n' +
      '  while (buf.length >= 2) {\n' +
      '    const h = buf.readUInt16BE(0);\n' +
      '    if (buf.length < 2 + h) break;\n' +
      '    buf = buf.subarray(2 + h);\n' +
      '    process.stdout.write(Buffer.from([0, 0, 99, 0, 0, 0, 0, 0, 0, 0, 0]));\n' +
      '  }\n' +
      '});\n',
  );
  const realFilterUrl = new URL("./live/strict-agent-relay-filter.mjs", import.meta.url);
  const realFilterSrc = fs.readFileSync(realFilterUrl, "utf8");
  const ptyModUrl = new URL("../lib/strict-pty-output.mjs", import.meta.url).href;
  fs.writeFileSync(
    spyFilter,
    'import fs from "node:fs";\n' +
      'import { once } from "node:events";\n' +
      `import { createStrictPtyOutput } from ${JSON.stringify(ptyModUrl)};\n` +
      `const logPath = ${JSON.stringify(spyLog)};\n` +
      'const headers = [];\n' +
      'const filter = createStrictPtyOutput();\n' +
      'const kinds = [null, "osc", "dcs", "apc", "pm", "sos", "csi", "escape"];\n' +
      'const statusBuf = () => { const p = filter.withheld(); const b = Buffer.alloc(9); b[0] = kinds.indexOf(p?.kind ?? null); b.writeBigUInt64BE(BigInt(p?.bytes ?? 0), 1); return b; };\n' +
      'let buf = Buffer.alloc(0);\n' +
      'for await (const d of process.stdin) {\n' +
      '  buf = Buffer.concat([buf, d]);\n' +
      '  while (buf.length >= 2) {\n' +
      '    const h = buf.readUInt16BE(0);\n' +
      '    headers.push(h);\n' +
      '    if (h === 0xffff) { await new Promise((r) => setTimeout(r, 1150)); buf = buf.subarray(2); continue; }\n' +
      '    if (h === 0) { buf = buf.subarray(2); fs.writeFileSync(logPath, JSON.stringify(headers)); const s = statusBuf(); if (!process.stdout.write(s)) await once(process.stdout, "drain"); break; }\n' +
      '    if (buf.length < 2 + h) break;\n' +
      '    const inp = buf.subarray(2, 2 + h); buf = buf.subarray(2 + h);\n' +
      '    const res = Buffer.from(filter.push(new Uint8Array(inp)), "ascii");\n' +
      '    const s = statusBuf();\n' +
      '    const out = Buffer.alloc(2 + res.length + 9); out.writeUInt16BE(res.length, 0); res.copy(out, 2); s.copy(out, 2 + res.length);\n' +
      '    if (!process.stdout.write(out)) await once(process.stdout, "drain");\n' +
      '  }\n' +
      '}\n',
  );
  assert.ok(realFilterSrc.includes("encodeStatus"));
  const got = python(`
import os, pathlib, signal
from contextlib import ExitStack
node, pane, bad_filter, spy_filter, spy_log, root = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], pathlib.Path(sys.argv[7])
identity = m["terminal_identity"]

def idle_relay(now_ref, window=2.0, with_end=True):
    idle_events, end_events = [], []
    r = Relay(
        root / f"run-{len(idle_events)}-{id(now_ref)}",
        (1, 1, 1), node, pane,
        (lambda gen, w: end_events.append([gen, list(w)])) if with_end else None,
        report_idle=lambda gen, w: idle_events.append([gen, list(w)]),
        idle_window=window,
        clock=lambda: now_ref[0],
    )
    return r, idle_events, end_events

# Invalid idle_window values fail fast.
invalid = []
for bad in (0, -1, float("nan"), float("inf"), True):
    try:
        Relay(root / "bad", (1, 1, 1), node, pane, idle_window=bad)
        invalid.append("ok")
    except ValueError as e:
        invalid.append(str(e))

# Redirect fd 0 to an idle pipe so poll() tests wait clamping instead of returning on /dev/null.
stdin_r, stdin_w = os.pipe()
saved_stdin = os.dup(0)
os.dup2(stdin_r, 0)
os.close(stdin_r)
try:
    # 1. Split CSI completed before idle_window emits plain text and zero idle notices.
    split_root = root / "split"
    split_root.mkdir()
    now = [10.0]
    r = Relay(split_root, (1, 1, 1), node, pane, report_idle=lambda g, w: split_events.append([g, list(w)]), idle_window=2.0, clock=lambda: now[0])
    split_events = []
    inner1 = r.prepare()
    r.receive(frame(b"O", b"\\x1b[3"))
    assert r.pending_withheld == ("csi", 2)
    assert bytes(r.output) == b""
    now[0] = 11.5
    r.poll(0.01)
    assert split_events == []
    r.receive(frame(b"O", b"1mhi"))
    assert r.pending_withheld is None and r.idle_since is None
    assert bytes(r.output) == b"hi"
    now[0] = 20.0
    r.poll(0.01)
    assert split_events == []
    r.close()

    # 2. Unfinished OSC resets countdown on new PTY bytes, fires once past idle_window, keeps end_generation report.
    osc_root = root / "osc"
    osc_root.mkdir()
    now = [10.0]
    idle_events, end_events = [], []
    r = Relay(osc_root, (1, 1, 1), node, pane,
              lambda g, w: end_events.append([g, list(w)]),
              report_idle=lambda g, w: idle_events.append([g, list(w)]),
              idle_window=2.0, clock=lambda: now[0])
    inner_g1 = r.prepare()
    r.receive(frame(b"O", b"\\x1b]0;abc"))  # 6 withheld bytes (], 0, ;, a, b, c)
    assert r.pending_withheld == ("osc", 6)
    now[0] = 11.9
    r.poll(0.01)
    assert idle_events == []
    r.receive(frame(b"O", b"def"))  # status resets timer to 11.9, count -> 9
    now[0] = 12.1
    r.receive(frame(b"S", b'{"event":"ready"}'))  # status frames must not advance/reset timer
    now[0] = 12.2  # past 10.0 + 2.0, but only 0.3s since last PTY chunk
    r.poll(0.01)
    assert idle_events == []
    now[0] = 13.9
    r.poll(0.01)
    assert idle_events == [[1, ["osc", 9]]]
    # Additional withheld bytes + another idle period must not emit a second gen-1 idle notice.
    r.receive(frame(b"O", b"gh"))
    now[0] = 25.0
    r.poll(0.01)
    assert idle_events == [[1, ["osc", 9]]]
    # Gen 2 resets latch independently; end_generation reports gen 1 first and cancels gen 2 pending if unelapsed.
    inner_g2 = r.prepare()
    assert end_events == [[1, ["osc", 11]]]
    assert r.idle_notified is False
    r.receive(frame(b"O", b"\\x1bPxy"))  # DCS, 3 withheld bytes (P, x, y)
    now[0] = 27.0
    r.poll(0.01)
    assert idle_events == [[1, ["osc", 9]], [2, ["dcs", 3]]]
    r.close()
    assert end_events == [[1, ["osc", 11]], [2, ["dcs", 3]]]

    # 3. end_generation cancels any unfired pending idle notice.
    cancel_root = root / "cancel"
    cancel_root.mkdir()
    now = [1.0]
    cancel_idle, cancel_end = [], []
    r = Relay(cancel_root, (1, 1, 1), node, pane,
              lambda g, w: cancel_end.append([g, list(w)]),
              report_idle=lambda g, w: cancel_idle.append([g, list(w)]),
              idle_window=2.0, clock=lambda: now[0])
    inner_c = r.prepare()
    r.receive(frame(b"O", b"\\x1b[1"))
    r.end_generation()
    now[0] = 10.0
    assert r.check_idle() is False
    assert cancel_idle == [] and cancel_end == [[1, ["csi", 2]]]
    r.close()

    # 4. poll() clamps select wait to remaining idle_window on real monotonic clock.
    clamp_root = root / "clamp"
    clamp_root.mkdir()
    clamp_idle = []
    r = Relay(clamp_root, (1, 1, 1), node, pane,
              report_idle=lambda g, w: clamp_idle.append([g, list(w)]),
              idle_window=0.04)
    inner_clamp = r.prepare()
    r.receive(frame(b"O", b"\\x1b]2;a"))
    import time as _t
    t0 = _t.monotonic()
    while not clamp_idle and _t.monotonic() - t0 < 0.5:
        r.poll(5.0)
    elapsed = _t.monotonic() - t0
    r.close()

    # 5. Corrupt piggybacked status trailer on push() yields no idle notice and poisons future push().
    corrupt_root = root / "corrupt"
    corrupt_root.mkdir()
    corrupt_idle = []
    r = Relay(corrupt_root, (1, 1, 1), node, pane,
              report_idle=lambda g, w: corrupt_idle.append([g, list(w)]),
              idle_window=0.01)
    r.generation = 1
    r.pending, r.output, r.input, r.send = bytearray(), bytearray(), bytearray(), bytearray()
    r.ready = r.prompted = r.turn = r.prompt_sent = r.reply_delivered = False
    r.pre_prompt_output = 0; r.reply_tail = b""
    r.text_filter = m["RelayTextFilter"](node, bad_filter)
    first_push_err = outcome(lambda: r.receive(frame(b"O", b"hi")))
    failed_after_corrupt = r.text_filter._failed
    next_push_err = outcome(lambda: r.receive(frame(b"O", b"again")))
    r.text_filter.close()
    r.listener.close()

    # 6. Data already queued at deadline is received before check_idle() evaluates.
    race_root = root / "race"
    race_root.mkdir()
    now = [10.0]
    race_events = []
    r = Relay(race_root, (1, 1, 1), node, pane,
              report_idle=lambda g, w: race_events.append([g, list(w)]),
              idle_window=2.0, clock=lambda: now[0])
    inner_race = r.prepare()
    r.receive(frame(b"O", b"\\x1b[3"))
    assert r.pending_withheld == ("csi", 2)
    inner_race.sendall(frame(b"O", b"1mhi"))
    now[0] = 15.0
    r.poll(0.01)
    race_output = bytes(r.output).decode()
    race_cleared = r.pending_withheld is None and r.idle_since is None
    r.close()

    # 7. poll() honors shorter caller timeout and clamps negative waits to zero.
    short_root = root / "short"
    short_root.mkdir()
    short_events = []
    r = Relay(short_root, (1, 1, 1), node, pane,
              report_idle=lambda g, w: short_events.append([g, list(w)]),
              idle_window=5.0)
    r.prepare()
    r.send.clear()  # Drain initial writable byte so select() actually waits on the timeout.
    r.receive(frame(b"O", b"\\x1b]0;abc"))
    t1 = _t.monotonic()
    r.poll(0.02)
    short_elapsed = _t.monotonic() - t1
    r.close()

    neg_root = root / "neg"
    neg_root.mkdir()
    now = [10.0]
    neg_events = []
    r = Relay(neg_root, (1, 1, 1), node, pane,
              report_idle=lambda g, w: neg_events.append([g, list(w)]),
              idle_window=2.0, clock=lambda: now[0])
    r.prepare()
    r.receive(frame(b"O", b"\\x1b]0;abc"))
    now[0] = 20.0
    r.poll(1.0)
    r.close()

    # 8. Zero standalone 0xffff status queries during push() / idle notice / release / end_generation.
    spy_root = root / "spy"
    spy_root.mkdir()
    now = [1.0]
    spy_idle, spy_end = [], []
    r = Relay(spy_root, (1, 1, 1), node, pane,
              lambda g, w: spy_end.append([g, list(w)]),
              report_idle=lambda g, w: spy_idle.append([g, list(w)]),
              idle_window=2.0, clock=lambda: now[0])
    r.generation = 1
    r.pending, r.output, r.input, r.send = bytearray(), bytearray(), bytearray(), bytearray()
    r.ready = r.prompted = r.turn = r.prompt_sent = r.reply_delivered = False
    r.pre_prompt_output = 0; r.reply_tail = b""
    r.text_filter = m["RelayTextFilter"](node, spy_filter)
    r.receive(frame(b"O", b"hello "))
    r.receive(frame(b"O", b"\\x1b]0;abc"))
    r.receive(frame(b"O", b"def"))
    now[0] = 3.5
    r.check_idle()
    r.receive(frame(b"O", b"\\x07world"))
    spy_cleared = r.pending_withheld is None and r.idle_since is None
    r.receive(frame(b"O", b"\\x1b[31"))
    spy_out = bytes(r.output).decode()
    r.end_generation()
    r.listener.close()
    spy_headers = json.loads(pathlib.Path(spy_log).read_text())
finally:
    os.dup2(saved_stdin, 0)
    os.close(saved_stdin)
    os.close(stdin_w)

print(json.dumps({
    "invalid": invalid,
    "split_events": split_events,
    "idle_events": idle_events,
    "end_events": end_events,
    "cancel_idle": cancel_idle,
    "cancel_end": cancel_end,
    "clamp_idle": clamp_idle,
    "elapsed_lt_half_sec": elapsed < 0.5,
    "corrupt_idle": corrupt_idle,
    "first_push_err": first_push_err,
    "failed_after_corrupt": failed_after_corrupt,
    "next_push_err": next_push_err,
    "race_events": race_events,
    "race_output": race_output,
    "race_cleared": race_cleared,
    "short_events": short_events,
    "short_elapsed_lt_half_sec": short_elapsed < 0.5,
    "neg_events": neg_events,
    "spy_idle": spy_idle,
    "spy_cleared": spy_cleared,
    "spy_out": spy_out,
    "spy_end": spy_end,
    "spy_status_queries": spy_headers.count(0xffff),
    "spy_push_frames": sum(1 for h in spy_headers if h not in (0, 0xffff)),
}))
`, process.execPath, pane, badFilter, spyFilter, spyLog, dir);
  assert.deepEqual(got, {
    invalid: Array(5).fill("invalid-idle-window"),
    split_events: [],
    idle_events: [[1, ["osc", 9]], [2, ["dcs", 3]]],
    end_events: [[1, ["osc", 11]], [2, ["dcs", 3]]],
    cancel_idle: [],
    cancel_end: [[1, ["csi", 2]]],
    clamp_idle: [[1, ["osc", 4]]],
    elapsed_lt_half_sec: true,
    corrupt_idle: [],
    first_push_err: "relay-filter-failed",
    failed_after_corrupt: true,
    next_push_err: "relay-filter-closed",
    race_events: [],
    race_output: "hi",
    race_cleared: true,
    short_events: [],
    short_elapsed_lt_half_sec: true,
    neg_events: [[1, ["osc", 6]]],
    spy_idle: [[1, ["osc", 9]]],
    spy_cleared: true,
    spy_out: "hello world",
    spy_end: [[1, ["csi", 3]]],
    spy_status_queries: 0,
    spy_push_frames: 5,
  });
});
