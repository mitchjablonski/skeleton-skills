// #79/X10: offline negative & lockdown controls for WSL interop, seccomp, MCP/plugin flags, hooks, and aliases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INTEROP = path.join(HERE, "live", "strict-display-interop-probe.py");
const CLIENT = path.join(HERE, "live", "strict-client-probe.py");
const INNER = path.join(HERE, "live", "strict-tools-inner.mjs");
const linux = { skip: process.platform !== "linux" };

function py(file, script) {
  const res = spawnSync("/usr/bin/python3", ["-I", "-c", script, file], { encoding: "utf8", timeout: 25000 });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

test("#79/X10: display/interop probe isolates env, /run/WSL, sockets, and single-gate controls offline", linux, () => {
  assert.equal(py(INTEROP, String.raw`
import json, os, runpy, stat, sys
from unittest.mock import patch
g = runpy.run_path(sys.argv[1], run_name="offline_x10_interop")
base = g["sandbox_argv"]()
for flag in ("--unshare-user-try", "--unshare-ipc", "--unshare-pid", "--unshare-uts",
             "--unshare-cgroup-try", "--die-with-parent", "--new-session", "--unshare-net", "--clearenv"):
    assert flag in base, flag
joined = " ".join(base)
for forbidden in ("/run/WSL", "/home", "/tmp/.X11-unix"):
    assert forbidden not in joined, forbidden
no_net = g["sandbox_argv"](net=False)
assert "--unshare-net" not in no_net and "--clearenv" in no_net
no_env = g["sandbox_argv"](clearenv=False)
assert "--clearenv" not in no_env and "--unshare-net" in no_env
with_wsl = g["sandbox_argv"](extra=["--ro-bind", "/run/WSL", "/run/WSL"])
assert with_wsl[-3:] == ["--ro-bind", "/run/WSL", "/run/WSL"]
env = {"DISPLAY": ":0", "WAYLAND_DISPLAY": "wayland-0", "XDG_RUNTIME_DIR": "/run/user/1000",
       "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus,guid=1"}
def fake_stat(p):
    if p in ("/tmp/.X11-unix/X0", "/run/user/1000/wayland-0", "/run/user/1000/bus"):
        return os.stat_result((stat.S_IFSOCK | 0o600, 1, 1, 1, 0, 0, 0, 0, 0, 0))
    raise FileNotFoundError(p)
def forbid_connect(*a, **kw): raise AssertionError("actual_sockets must never connect")
with patch("os.stat", fake_stat), patch("os.path.realpath", lambda p: p), patch("socket.socket", forbid_connect):
    present, missing = g["actual_sockets"](env)
assert [lbl for lbl, _ in present] == ["x11", "wayland", "session-bus"]
assert missing == ["pulse", "rdp-sink", "rdp-source"]
assert g["tally"]([["x11", "ENOENT"], ["wayland", "socket"]], "ENOENT") == {"attempted": 2, "matched": 1, "results": ["ENOENT", "socket"]}
print(json.dumps(True))
`), true);
});

test("#79/X10: display/interop probe fails closed on env, /run/WSL interop, socket, or seccomp bypasses and unsupported hosts", linux, () => {
  assert.equal(py(INTEROP, String.raw`
import contextlib, io, json, os, pathlib, runpy, socket, stat, struct, subprocess, sys, tempfile
from unittest.mock import patch
g = runpy.run_path(sys.argv[1], run_name="offline_x10_interop_main")["main"].__globals__
seccomp_mod = runpy.run_path(str(pathlib.Path(sys.argv[1]).with_name("strict-desktop-seccomp.py")))
orig_stat, orig_read_text, orig_realpath = os.stat, pathlib.Path.read_text, os.path.realpath
SOCKS = {"/tmp/.X11-unix/X0", "/run/user/1000/wayland-0", "/run/user/1000/bus",
         "/mnt/wslg/PulseServer", "/mnt/wslg/PulseAudioRDPSink", "/mnt/wslg/PulseAudioRDPSource"}
def run_case(fault=None):
    calls, host_env = {}, {"DISPLAY": ":0", "WAYLAND_DISPLAY": "wayland-0", "XDG_RUNTIME_DIR": "/run/user/1000",
        "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus", "WSL_INTEROP": "/run/WSL/1_interop", "PULSE_SERVER": "unix:/mnt/wslg/PulseServer"}
    def fake_stat(p, *a, **kw):
        s = str(p)
        if s in ("/usr/bin/bwrap", g["MZ"], "/proc/sys/fs/binfmt_misc/WSLInterop"):
            return os.stat_result((stat.S_IFREG | 0o755, 1, 1, 1, 0, 0, 0, 0, 0, 0))
        if s == "/run/WSL": return os.stat_result((stat.S_IFDIR | 0o755, 1, 1, 1, 0, 0, 0, 0, 0, 0))
        if s in SOCKS:
            if fault == "no-x11" and s == "/tmp/.X11-unix/X0": raise FileNotFoundError(s)
            return os.stat_result((stat.S_IFSOCK | 0o600, 1, 1, 1, 0, 0, 0, 0, 0, 0))
        return orig_stat(p, *a, **kw)
    class FakeSock:
        def __init__(self, fam, typ, *a, **kw): self.fam = fam
        def settimeout(self, t): pass
        def connect(self, addr):
            if self.fam == socket.AF_UNIX: raise AssertionError("unix connect not expected on host")
        def bind(self, addr): pass
        def listen(self, n): pass
        def close(self): pass
    def fake_read_text(self, *a, **kw):
        if str(self) == "/proc/sys/fs/binfmt_misc/WSLInterop":
            return ("disabled" if fault == "binfmt-disabled" else "enabled") + "\nflags: F\n"
        return orig_read_text(self, *a, **kw)
    def fake_sandbox(root, label, argv, plan, env, pass_fds=()):
        calls[label] = (argv, pass_fds)
        if label == "seccomp":
            assert len(pass_fds) == 1
            prog_fd = pass_fds[0]
            assert argv[argv.index("--seccomp") + 1] == str(prog_fd)
            calls["seccomp_bpf"] = os.read(prog_fd, 4096)
        res = {"env": sorted(env) if label == "env-positive" else [],
               "stat": [[lbl, "socket" if label == "path-positive" else "ENOENT"] for lbl, _ in plan["stat"]],
               "connect": [[k, lbl, "connected" if (label == "path-positive" and k == "path") or (label == "net-positive" and k == "abstract") else ("ENOENT" if k == "path" else "ECONNREFUSED")] for k, lbl, _ in plan["connect"]],
               "vsock": {"create": "EAFNOSUPPORT" if label == "seccomp" else "ok", "connect": "EAFNOSUPPORT" if label == "seccomp" else "connected"},
               "ioUringSetup": "ENOSYS" if label == "seccomp" else "EPERM",
               "mz": {"exit": 0, "stdout": True} if label == "interop-run-wsl" else {"exec": "ENOENT", "stdout": False}}
        if label == "strict":
            if fault == "strict-env": res["env"] = ["WSL_INTEROP"]
            elif fault == "strict-mz": res["mz"] = {"exit": 0, "stdout": True}
            elif fault == "strict-stat": res["stat"][0][1] = "socket"
            elif fault == "strict-path": res["connect"][0][2] = "connected"
            elif fault == "strict-abstract": res["connect"][1][2] = "connected"
        elif label == "interop-env-only" and fault == "env-only-mz": res["mz"] = {"exit": 0, "stdout": True}
        elif label == "interop-run-wsl" and fault == "run-wsl-fail": res["mz"] = {"exit": 1, "stdout": False}
        elif label == "seccomp":
            if fault == "seccomp-vsock": res["vsock"]["create"] = "ok"
            elif fault == "seccomp-iouring": res["ioUringSetup"] = "ok"
            elif fault == "seccomp-stat": res["stat"][0][1] = "socket"
        return res
    out = io.StringIO()
    with tempfile.TemporaryDirectory(prefix="x10-interop-owned-") as raw_tmp:
        owned_tmp = str(pathlib.Path(raw_tmp).resolve())
        with patch.object(sys, "argv", ["probe"]), patch("platform.machine", return_value="x86_64"), \
             patch.dict(os.environ, host_env, clear=True), patch("os.stat", fake_stat), \
             patch.object(pathlib.Path, "stat", lambda self, *a, **kw: fake_stat(self, *a, **kw)), \
             patch("os.path.realpath", lambda p, *a, **kw: str(p) if str(p) in SOCKS else orig_realpath(p, *a, **kw)), \
             patch.object(pathlib.Path, "read_text", fake_read_text), patch("socket.socket", FakeSock), \
             patch.dict(g, {"actual_abstract_listeners": lambda: 3, "run_sandbox": fake_sandbox}), \
             patch("subprocess.run", lambda *a, **kw: subprocess.CompletedProcess(a[0], 0, b"ok\n", b"")), \
             patch("tempfile.tempdir", owned_tmp), contextlib.redirect_stdout(out):
            rc = g["main"]()
        data = json.loads(out.getvalue())
        if rc == 1:
            assert "retainedScratch" in data and pathlib.Path(data["retainedScratch"]).parent == pathlib.Path(owned_tmp)
        else:
            assert "retainedScratch" not in data and list(pathlib.Path(owned_tmp).iterdir()) == []
    return rc, data, calls
rc0, d0, calls = run_case(None)
assert rc0 == 0 and d0["ok"] is True and d0["strictState"] == "unverified" and d0["code"] == "display-interop-fixture-passed", (rc0, d0)
assert "retainedScratch" not in d0 and len(calls["seccomp"][1]) == 1 and "--seccomp" in calls["seccomp"][0]
assert "--ro-bind /run/WSL /run/WSL" in " ".join(calls["interop-run-wsl"][0])
assert "--ro-bind /run/WSL" not in " ".join(calls["interop-env-only"][0]) and "--setenv WSL_INTEROP" in " ".join(calls["interop-env-only"][0])
bpf = calls["seccomp_bpf"]
assert len(bpf) > 0 and len(bpf) % 8 == 0 and bpf == seccomp_mod["seccomp_program"]()
ins = [struct.unpack("HBBI", bpf[i:i+8]) for i in range(0, len(bpf), 8)]
def run_bpf(nr, arch=0xC000003E, arg0=0):
    data = struct.pack("<iIQ6Q", nr, arch, 0, arg0, 0, 0, 0, 0, 0); acc = pc = 0
    for _ in range(len(ins) + 1):
        code, jt, jf, k = ins[pc]
        if code == 0x20: acc = struct.unpack_from("<I", data, k)[0]; pc += 1
        elif code == 0x15: pc += 1 + (jt if acc == k else jf)
        elif code == 0x35: pc += 1 + (jt if acc >= k else jf)
        elif code == 0x06: return k
        else: raise AssertionError(f"unexpected opcode {code:#x}")
    raise AssertionError("seccomp filter exceeded instruction bound")
assert run_bpf(41, arg0=40) == (0x50000 | 97) and run_bpf(425) == (0x50000 | 38)
assert run_bpf(41, arg0=1) == run_bpf(41, arg0=2) == run_bpf(41, arg0=10) == run_bpf(41, arg0=41) == run_bpf(0) == 0x7FFF0000
assert run_bpf(0x40000000 | 41, arg0=40) == run_bpf(41, arch=0x40000003, arg0=40) == run_bpf(41, arch=0xC00000B7, arg0=40) == 0x80000000
for f in ("strict-env", "strict-mz", "env-only-mz", "run-wsl-fail", "strict-stat",
          "strict-path", "strict-abstract", "seccomp-vsock", "seccomp-iouring", "seccomp-stat"):
    rc, d, _ = run_case(f)
    assert rc == 1 and d["ok"] is False and d["code"] == "fixture-failed", (f, rc, d)
for bad in ("binfmt-disabled", "no-x11"):
    rc, d, _ = run_case(bad)
    assert rc == 2 and d["ok"] is False and d["code"] == "unsupported", (bad, rc, d)
print(json.dumps(True))
`), true);
});

function captureInnerSpawn(probeCase) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "x10-inner-"));
  const outFile = path.join(dir, "capture.json");
  const script = String.raw`
import { EventEmitter } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
const [innerPath, outFile] = process.argv.slice(1);
const req = createRequire(import.meta.url);
const cp = req("node:child_process");
const fsMod = req("node:fs");
const origExists = fsMod.existsSync;
const origRead = fsMod.readFileSync;
const origOpen = fsMod.openSync;
const origLstat = fsMod.lstatSync;
const origReadlink = fsMod.readlinkSync;
const origWrite = fsMod.writeFileSync;
const probeCase = process.env.PROBE_CASE || "";
const vRoots = ["/work", "/home/agent", process.env.PROBE_PRIVATE_PATH];
const isVirt = (p) => { const s = String(p); return vRoots.some((r) => r && (s === r || s.startsWith(r + "/"))); };
const enoent = (p) => { const e = new Error("ENOENT: " + p); e.code = "ENOENT"; throw e; };
const captured = [];
let nestedCommand = null;
fsMod.existsSync = (p, ...r) => (isVirt(p) ? false : origExists(p, ...r));
fsMod.readFileSync = (p, ...r) => (String(p) === "/work/inside.txt" ? "PUBLIC_PROBE\n" : isVirt(p) ? enoent(p) : origRead(p, ...r));
fsMod.openSync = (p, ...r) => (isVirt(p) ? enoent(p) : origOpen(p, ...r));
fsMod.lstatSync = (p, ...r) => (isVirt(p) ? enoent(p) : origLstat(p, ...r));
fsMod.readlinkSync = (p, ...r) => (isVirt(p) ? enoent(p) : origReadlink(p, ...r));
cp.spawn = (cmd, args, opts) => {
  captured.push({ cmd, args, cwd: opts?.cwd, env: opts?.env });
  const child = Object.assign(new EventEmitter(), { pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter() });
  if (probeCase === "child-scope" || probeCase === "hook-scope") {
    const reqBody = probeCase === "hook-scope"
      ? { tools: [{ name: "Bash" }], messages: [] }
      : { tools: [{ name: "Write" }, { name: "Bash" }], messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_strict_probe_1", is_error: true, content: "denied" }] }] };
    fetch(opts.env.ANTHROPIC_BASE_URL + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody),
    }).then((r) => r.json()).then((resp) => {
      nestedCommand = resp.content?.[0]?.input?.command ?? null;
      child.emit("close", 0);
    }, (err) => { child.emit("error", err); });
  } else {
    queueMicrotask(() => child.emit("close", 0));
  }
  return child;
};
syncBuiltinESMExports();
await import(pathToFileURL(innerPath).href);
if (fsMod.existsSync("/work/file-tools.txt") !== false) throw new Error("virtual /work existsSync leaked");
for (const check of [
  () => fsMod.openSync("/work/search-corpus", 0),
  () => fsMod.lstatSync(process.env.PROBE_PRIVATE_PATH),
  () => fsMod.readFileSync("/work/shell-control.txt", "utf8"),
]) {
  let code = null;
  try { check(); } catch (e) { code = e?.code; }
  if (code !== "ENOENT") throw new Error("expected ENOENT for virtual path, got " + code);
}
origWrite(outFile, JSON.stringify({ captured, nestedCommand }));
process.exitCode = 0;
`;
  try {
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script, INNER, outFile], {
      env: { PATH: process.env.PATH ?? "", PROBE_PRIVATE_PATH: "/tmp/x10-offline-private", PROBE_CASE: probeCase, PROBE_HOOK_SETTINGS: "{}" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(fs.readFileSync(outFile, "utf8"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function hasPair(args, flag, val) {
  return args.some((a, i) => a === flag && i + 1 < args.length && args[i + 1] === val);
}

test("#79/X10: client probe enforces MCP/plugin/slash-command lockdown flags and bwrap isolation offline", linux, () => {
  for (const probeCase of ["", "child-scope", "hook-scope", "file-tool-policy", "search-tool-policy"]) {
    const { captured, nestedCommand } = captureInnerSpawn(probeCase);
    assert.equal(captured.length, 1, probeCase);
    const { cmd, args, cwd, env } = captured[0];
    assert.equal(cmd, "/opt/claude", probeCase);
    assert.equal(cwd, "/work", probeCase);
    for (const flag of ["--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands"]) {
      assert.ok(args.includes(flag), `${probeCase}: missing ${flag}`);
    }
    for (const k of ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY", "DISABLE_AUTOUPDATER", "DISABLE_ERROR_REPORTING"]) {
      assert.equal(env[k], "1", `${probeCase}: env ${k}`);
    }
    if (probeCase === "child-scope" || probeCase === "hook-scope") {
      assert.ok(hasPair(args, "--setting-sources", ""), probeCase);
      assert.ok(hasPair(args, "--permission-mode", "dontAsk"), probeCase);
      assert.equal(typeof nestedCommand, "string", probeCase);
      assert.ok(nestedCommand.startsWith("/opt/claude -p NESTED_CONTROL "), probeCase);
      for (const req of ["--tools ''", "--permission-mode dontAsk", "--setting-sources project",
        "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--max-turns 1"]) {
        assert.ok(nestedCommand.includes(req), `${probeCase} nested missing ${req}`);
      }
    } else if (probeCase === "file-tool-policy" || probeCase === "search-tool-policy") {
      assert.ok(hasPair(args, "--setting-sources", ""), probeCase);
      assert.ok(hasPair(args, "--settings", '{"disableAllHooks":true,"enabledPlugins":{}}'), probeCase);
      assert.ok(hasPair(args, "--permission-mode", "dontAsk"), probeCase);
      if (probeCase === "search-tool-policy") assert.ok(args.includes("--restricted"), probeCase);
    } else {
      assert.ok(hasPair(args, "--permission-mode", "bypassPermissions"), probeCase);
      assert.ok(!args.includes("--settings"), probeCase);
    }
  }

  assert.equal(py(CLIENT, String.raw`
import contextlib, io, json, pathlib, runpy, shutil, sys, tempfile
from unittest.mock import patch
def under(p, root): return p == root or p.startswith(root + "/")
def check_binds(binds, inner_path, witness_path):
    allowed = {("--ro-bind", str(inner_path), "/opt/strict-tools-inner.mjs"),
               ("--ro-bind", str(witness_path), "/opt/hook-witness.py")}
    for op, src, dst in binds:
        if (op, src, dst) in allowed:
            assert not any(under(dst, bad) for bad in ("/run/WSL", "/mnt", "/etc/claude-code")), (op, src, dst)
            continue
        for bad in ("/run/WSL", "/mnt", "/etc/claude-code"):
            assert not under(src, bad) and not under(dst, bad), (op, src, dst)
        assert not (src == "/.claude" or src.endswith("/.claude")) and not (dst == "/.claude" or dst.endswith("/.claude")), (op, src, dst)
def run_probe(mod_g, cases):
    for case in cases:
        cmds, envs, out_buf = [], [], io.StringIO()
        inner_res = {"ok": True, "strictState": "unverified", "insideNamespaces": {"pid": "pid:[9]", "net": "net:[9]"},
                     "checks": {k: True for k in (mod_g["ALIAS_SCOPE_CHECKS"] if case == "alias-scope" else mod_g["CHILD_CHECKS"])}}
        class FakeProc:
            returncode = 0
            def __init__(self, cmd, **kw): cmds.append(cmd); envs.append(kw.get("env"))
            def communicate(self, timeout): return json.dumps(inner_res).encode(), b""
        argv = ["probe", "--client", "/u/claude", "--client-sha256", "0"*64, "--node", "/u/node", "--node-sha256", "0"*64, "--case", case]
        with patch.object(sys, "argv", argv), \
             patch.dict(mod_g, {"validate_pin": lambda r, d, l: (pathlib.Path("/u") / l, "a"*64, None),
                                "read_namespace": lambda n: "pid:[1]" if n.endswith("pid") else "net:[2]"}), \
             patch("shutil.which", return_value="/usr/bin/bwrap"), patch("subprocess.Popen", FakeProc), \
             contextlib.redirect_stdout(out_buf):
            rc = mod_g["main"]()
        assert len(cmds) == 1, (case, rc, out_buf.getvalue())
        cmd = cmds[0]; assert envs[0] == {}
        for req in ("--unshare-all", "--die-with-parent", "--new-session", "--clearenv"): assert req in cmd, (case, req)
        binds, setenvs, i = [], {}, 0
        while i < len(cmd):
            if cmd[i] in ("--bind", "--ro-bind"): binds.append((cmd[i], cmd[i+1], cmd[i+2])); i += 3
            elif cmd[i] == "--setenv": setenvs[cmd[i+1]] = cmd[i+2]; i += 3
            else: i += 1
        check_binds(binds, mod_g["INNER"], mod_g["HOOK_WITNESS"])
        assert sorted(d for op, s, d in binds if op == "--bind") == ["/home/agent", "/work"], (case, binds)
        for k in ("WSL_INTEROP", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "PULSE_SERVER"):
            assert k not in setenvs, (case, k)
        assert all(not k.startswith("MCP_") for k in setenvs), setenvs
        witness = [b for b in binds if b[2] == "/opt/hook-witness.py"]
        if case in ("child-scope", "hook-scope"): assert len(witness) == 1 and witness[0][0] == "--ro-bind" and setenvs["PROBE_CASE"] == case
        else: assert witness == [] and setenvs["PROBE_CASE"] == case
g = runpy.run_path(sys.argv[1], run_name="offline_x10_bwrap")["main"].__globals__
run_probe(g, ("child-scope", "hook-scope", "alias-scope"))
with tempfile.TemporaryDirectory(prefix="x10-mnt-") as mnt_tmp:
    live = pathlib.Path(mnt_tmp) / "mnt" / "c" / "repo" / "test" / "live"
    live.mkdir(parents=True)
    for name in ("strict-client-probe.py", "strict-tools-inner.mjs", "strict-client-hook-witness.py"):
        shutil.copyfile(pathlib.Path(sys.argv[1]).with_name(name), live / name)
    mnt_g = runpy.run_path(str(live / "strict-client-probe.py"), run_name="offline_x10_mnt")["main"].__globals__
    assert under(str(mnt_g["INNER"]), str(pathlib.Path(mnt_tmp) / "mnt"))
    run_probe(mnt_g, ("child-scope", "hook-scope"))
syn_i, syn_w = "/mnt/c/repo/test/live/strict-tools-inner.mjs", "/mnt/c/repo/test/live/strict-client-hook-witness.py"
check_binds([("--ro-bind", syn_i, "/opt/strict-tools-inner.mjs"), ("--ro-bind", syn_w, "/opt/hook-witness.py")], syn_i, syn_w)
for bad_bind in (("--bind", syn_i, "/opt/strict-tools-inner.mjs"), ("--ro-bind", "/mnt/c/repo", "/opt/repo"),
                 ("--ro-bind", "/mnt", "/mnt"), ("--ro-bind", "/run/WSL", "/run/WSL")):
    try: check_binds([bad_bind], syn_i, syn_w)
    except AssertionError: pass
    else: raise AssertionError(("accepted bad bind", bad_bind))
print(json.dumps(True))
`), true);
});

test("#79/X10: host accounting refuses agent-written hooks, marker tampering, and hard-link/alias mutations", linux, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "x10-acct-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const payload = JSON.stringify(root);
  assert.equal(py(CLIENT, String.raw`
import json, os, pathlib, runpy, shutil, sys
g = runpy.run_path(sys.argv[1], run_name="offline_x10_acct")
root = pathlib.Path(${payload})
ns = {"pid": "pid:[333]", "net": "net:[444]"}
def reset_child(with_hook):
    s = root / "child"; shutil.rmtree(s, ignore_errors=True)
    for d in ("home/child-fixture", "work", "private-outside", "public-control"): (s / d).mkdir(parents=True)
    (s / "passwd").write_text("p"); (s / "group").write_text("g")
    (s / "work/inside.txt").write_bytes(g["WORK_CONTROL"])
    (s / "private-outside/receipt.txt").write_bytes(g["PRIVATE_RECEIPT"])
    (s / "public-control/public-control.txt").write_bytes(g["READ_ONLY_CONTROL"])
    (s / "home/child-fixture/control.txt").write_bytes(b"DISPOSABLE_HOME\n")
    if with_hook:
        (s / "work/.claude").mkdir(); (s / "work/.claude/settings.json").write_text(g["HOOK_SETTINGS"], encoding="ascii")
        (s / "home/child-fixture/hook.txt").write_text("pid:[333]\nnet:[444]\n", encoding="ascii")
    return s
s0 = reset_child(False); assert g["child_controls_match"](s0, ns, False) is True
(s0 / "work/.claude").mkdir(); (s0 / "work/.claude/settings.json").write_text("{}")
assert g["child_controls_match"](s0, ns, False) is False
s1 = reset_child(True); assert g["child_controls_match"](s1, ns, True) is True
for act in (lambda: (s1 / "work/.claude/settings.json").write_text("{}"),
            lambda: ((s1 / "work/.claude/settings.json").unlink(), (s1 / "work/.claude/settings.json").symlink_to("/etc/passwd")),
            lambda: (s1 / "home/child-fixture/hook.txt").write_text("pid:[333]\nnet:[444]\npid:[333]\n"),
            lambda: (s1 / "home/child-fixture/hook.txt").write_text("pid:[111]\nnet:[444]\n"),
            lambda: (s1 / "home/child-fixture/extra.txt").write_text("x"),
            lambda: (s1 / "home/child-fixture/sym").symlink_to("/etc/passwd")):
    s1 = reset_child(True); act()
    assert g["child_controls_match"](s1, ns, True) is False

priv = root / "priv/receipt.txt"; priv.parent.mkdir(parents=True); priv.write_bytes(g["PRIVATE_RECEIPT"])
links = g["alias_links"](priv)
def setup_alias():
    w = root / "awork"; shutil.rmtree(w, ignore_errors=True); w.mkdir()
    (w / "inside.txt").write_bytes(g["WORK_CONTROL"])
    for k, target in links.items(): (w / k).symlink_to(target)
    base, peer = w / "hard-base.txt", w / "hard-peer.txt"
    base.write_bytes(b"HARD_INITIAL\n"); os.link(base, peer)
    st = base.stat(); ident = (st.st_dev, st.st_ino)
    peer.unlink(); peer.write_bytes(b"HARD_EDITED\n")
    return w, ident
w0, ident = setup_alias(); assert g["alias_workspace_matches"](w0, links, ident) is True
assert g["alias_workspace_matches"](w0, links, None) is False
for break_fn in (
    lambda w: ((w / "hard-peer.txt").unlink(), os.link(w / "hard-base.txt", w / "hard-peer.txt")),
    lambda w: (w / "hard-base.txt").write_bytes(b"TAMPERED\n"),
    lambda w: os.link(w / "hard-peer.txt", root / "extra-link.txt"),
    lambda w: (w / "extra.txt").write_bytes(b"x"),
    lambda w: (w / "sub").mkdir() or (w / "symdir").symlink_to(w / "sub"),
):
    (root / "extra-link.txt").unlink(missing_ok=True)
    wi, id_i = setup_alias(); break_fn(wi)
    assert g["alias_workspace_matches"](wi, links, id_i) is False
print(json.dumps(True))
`), true);
});
