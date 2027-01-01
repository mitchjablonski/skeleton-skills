// #75 (sts-eezz): offline refusal, cleanup, and pinned-exec tests for the
// preflight and directories launcher phase adapters. No namespaces created.
// Strict remains unverified.
import { storeTest, storeRoot } from "./ext4-store-root.mjs";
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "launcher adapters are Linux only" };
const NODE_BIN_RAW = fs.realpathSync(process.execPath);
let cachedNode = null;
function resolveTestNode() {
  if (cachedNode) return cachedNode;
  const base = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "strict-node-pin-"));
  fs.chmodSync(dir, 0o700);
  const copy = path.join(dir, "node");
  fs.copyFileSync(NODE_BIN_RAW, copy);
  fs.chmodSync(copy, 0o755);
  cachedNode = {
    bin: copy,
    sha: createHash("sha256").update(fs.readFileSync(copy)).digest("hex"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
  process.once("exit", cachedNode.cleanup);
  return cachedNode;
}

const PRELUDE = String.raw`
import hashlib, json, os, runpy, signal, stat, subprocess, sys, tempfile, time
launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
dirs_mod = runpy.run_path("lib/strict-launcher-directories.py")
exec_mod = runpy.run_path("lib/strict-pinned-exec.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
runtime_mod = runpy.run_path("lib/strict-runtime-policy.py")
PHASES, rehearse = launcher["PHASES"], launcher["rehearse_launcher"]
make_preflight = preflight_mod["make_preflight"]
def make_directories(*, scratch_path=None, private_path=None, **options):
    """The real factory, with the random names fixed so that a test can name the paths."""
    paths = {"s": scratch_path, "p": private_path}
    parents = {key: path and os.path.dirname(path) for key, path in (("scratch_parent", scratch_path), ("private_parent", private_path))}
    return dirs_mod["make_directories"](**parents, fresh_name=lambda kind: os.path.basename(paths[kind]), **options)
EXPECTED_BPF = seccomp_mod["seccomp_program"]()
EXPECTED_BPF_SHA = seccomp_mod["EXPECTED_PROGRAM_SHA256"]
receipt_from_obs = runtime_mod["receipt_from_observations"]
DATA = json.loads(sys.stdin.read())

def ok(c):
    return {"phase": c.phase, "ok": True}

def base_obs(node_sha=None):
    return {
        "platform": "Linux",
        "kernel_release": "6.6.0-test",
        "machine": "x86_64",
        "uid": str(os.geteuid()),
        "gid": str(os.getegid()),
        "client_role": "pinned-cli",
        "client_entrypoint_sha256": "1" * 64,
        "client_sha256": "2" * 64,
        "client_version": "1.0.0",
        "node_sha256": node_sha or DATA["nodeSha"],
        "node_version": DATA["nodeVersion"],
        "bwrap_sha256": "3" * 64,
        "bwrap_version": "0.9.0",
        "filesystem_type": "ext4",
        "filesystem_source_sha256": "4" * 64,
        "mount_options_sha256": "5" * 64,
        "namespace_types": "user,mnt,pid,net,ipc,uts",
        "userns_max": "1000",
        "unprivileged_userns_clone": "1",
    }

def valid_receipt(node_sha=None):
    return receipt_from_obs(base_obs(node_sha))

def valid_seccomp():
    return {
        "platform": "Linux",
        "arch": "x86_64",
        "filter_bytes": EXPECTED_BPF,
        "seccomp_supported": True,
        "probe": {
            "status": "ok",
            "seccomp_mode": 2,
            "parent_filters": 0,
            "probe_filters": 1,
            "vsock_errno": seccomp_mod["EAFNOSUPPORT"],
            "io_uring_errno": seccomp_mod["ENOSYS"],
            "cleanup": "stopped",
        },
    }

def valid_isolation():
    return {
        "interop": {"ok": True},
        "mnt": {"ok": True},
        "session_bus": {"ok": True},
        "browser_opener": {"ok": True},
    }

def valid_display():
    return {
        "platform": "Linux",
        "display_vars": {
            "sandbox": [],
            "control": {"injected": ["DISPLAY", "WAYLAND_DISPLAY"], "observed": ["DISPLAY", "WAYLAND_DISPLAY"]},
        },
        "display_paths": {
            "checked": ["/tmp/.X11-unix", "/mnt/wslg"],
            "sandbox_errnos": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2},
            "control_present": True,
        },
        "abstract_probe": {
            "status": "ok",
            "sandbox_errno": 111,
            "control_result": "connected",
        },
        "cleanup": "stopped",
    }

def make_ok_preflight(**overrides):
    kwargs = {
        "expected_receipt": valid_receipt(),
        "observe_runtime": lambda p, c: valid_receipt(),
        "observe_seccomp": lambda c: valid_seccomp(),
        "observe_isolation": lambda c: valid_isolation(),
        "observe_display": lambda c: valid_display(),
        "node_path": DATA["nodeBin"],
        "allow_self_owned_node": True,
        "browser_path": DATA["nodeBin"],  # Any ELF file will do.
        "allow_self_owned_browser": True,
    }
    kwargs.update(overrides)
    return make_preflight(**kwargs)

def refusal(phase, code, cleanup):
    return {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}

def run_with(adapters, *, deadlines=None, restarts=0):
    return rehearse({**{p: ok for p in PHASES}, **adapters}, deadlines=deadlines, restarts=restarts)
`;

function runPy(code, data = {}) {
  const node = resolveTestNode();
  const payload = JSON.stringify({ nodeBin: node.bin, nodeSha: node.sha, nodeVersion: process.version, ...data });
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint("OK")`], {
    cwd: ROOT,
    input: payload,
    encoding: "utf8",
    env: {},
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr + "\n" + res.stdout);
  assert.ok(res.stdout.endsWith("OK\n"), res.stdout);
  return res.stdout;
}

plainTest("one trusted host binds paths, receipt and exact enrollment pins without accepting policy overrides", linux, () => {
  runPy(String.raw`
bind = runpy.run_path("lib/strict-launcher-host.py")["make_host"]
calls = []
def observe(pins, context):
    calls.append(pins)
    return valid_receipt()

with tempfile.TemporaryDirectory() as root:
    project, store, scratch, index = [root + "/" + name for name in ("project", "store", "tmp", "index")]
    for p in (project, store, scratch, index):
        os.mkdir(p, 0o700)
    st = os.stat(project)
    identity = {"path": project, "dev": st.st_dev, "ino": st.st_ino}
    selection = dict(projectId="p", sessionId="s", reviewRoundId="r", authorityInstanceId="d"*64,
                     reviewVersion="a"*64, captureVersion="b"*64, phase="skeleton", revision=0)
    # Use the resolved system interpreter like the pinned-executable tests below.
    # A utility such as /usr/bin/true can be a symlink or a wrapper on CI.
    elf = os.path.realpath(sys.executable)
    config = dict(projectIdentity=dict(identity), selection=dict(selection), enrollmentIndex=index,
                  storeParent=store, scratchParent=scratch, privateParent=scratch,
                  nodePath=DATA["nodeBin"], browserPath=elf, runtimeReceipt=valid_receipt())
    options = dict(fingerprint=valid_receipt()["fingerprint_sha256"], opens="skeleton",
                   observe_runtime=observe, observe_seccomp=lambda c: valid_seccomp(),
                   observe_isolation=lambda c: valid_isolation(), observe_display=lambda c: valid_display())
    assert bind(config, **dict(options, observe_display=None)) is None
    invalid_display = bind(config, **dict(options, observe_display=lambda c: {}))
    assert run_with({"preflight":invalid_display.preflight}) == refusal("preflight", "evidence-invalid", "not-started")
    assert not calls
    for bad in (None, [], "{}", {}):
        assert bind(bad, **options) is None
    for key in config:
        assert bind({k:v for k,v in config.items() if k != key}, **options) is None, key
    for delta in (dict(savedStop=None), dict(allowSelfOwned=True), dict(firstEnrollment=True),
                  dict(storeParent="relative"), dict(privateParent="/tmp/../work"), dict(scratchParent=None),
                  dict(enrollmentIndex="/etc/\nindex"), dict(nodePath="/node\ud800"),
                  dict(scratchParent=store), dict(enrollmentIndex=project+"/child"),
                  dict(privateParent=index), dict(nodePath=scratch+"/node"), dict(browserPath=project),
                  dict(selection=dict(selection, revision=False)), dict(projectIdentity=dict(identity, ino=True)),
                  dict(runtimeReceipt={**valid_receipt(), "extra":False})):
        assert bind({**config, **delta}, **options) is None, delta
    for delta in (dict(fingerprint="0"*64), dict(opens="fill"), dict(observe_runtime=None)):
        assert bind(config, **{**options, **delta}) is None
    other = receipt_from_obs({**base_obs(), "client_role":"node-channel-control"})
    assert bind(dict(config, runtimeReceipt=other), **dict(options, fingerprint=other["fingerprint_sha256"])) is None
    assert bind(dict(config, selection=dict(selection, phase="fill")), **dict(options, opens="fill"))
    runpy.run_path("test/fixtures/strict-launcher-operator-check.py")["check"](config, options)
    assert not calls
    # Descriptor verification only. Neither stand-in executable is run.
    with open(elf, "rb") as binary:
        approved = valid_receipt(hashlib.sha256(binary.read()).hexdigest())
    observed = [approved, valid_receipt()]
    ready = bind(dict(config, nodePath=elf, runtimeReceipt=approved),
                 **dict(options, fingerprint=approved["fingerprint_sha256"],
                        observe_runtime=lambda p,c: observed.pop(0)))
    def next_phase(c):
        pf = c.published("preflight")
        assert pf["node"]["allowSelfOwned"] is False and pf["browser"]["allowSelfOwned"] is False
        assert pf["runtimeFingerprintSha256"] == approved["fingerprint_sha256"]
        return {"phase":"directories", "ok":False, "code":"prerequisite-unavailable"}
    adapters = {"preflight":ready.preflight, "directories":next_phase}
    first = run_with(adapters)
    assert first == refusal("directories", "prerequisite-unavailable", "not-started"), first
    second = run_with(adapters)
    assert second == refusal("preflight", "evidence-invalid", "not-started"), second
    host = bind(config, **options)
    # Recheck every host state path at preflight, including a distinct private parent.
    # Only the ancestor changes. Each directory and its pinned identity survive.
    for key in ("storeParent", "scratchParent", "privateParent", "enrollmentIndex"):
        parent = root + "/above-" + key
        leaf = parent + "/root"
        os.mkdir(parent, 0o700)
        os.mkdir(leaf, 0o700)
        changed = bind({**config, key:leaf}, **options)
        for mode in (0o777, 0o775):
            os.chmod(parent, mode)
            refused = run_with({"preflight":changed.preflight})
            assert refused == refusal("preflight", "evidence-invalid", "not-started"), (key, refused)
            assert not calls, key
        os.chmod(parent, 0o700)
    # A shared project, including a Windows checkout on WSL, need not have
    # private permissions. The enrolled device and inode must still match.
    parent = root + "/shared"
    shared = parent + "/checkout"
    os.makedirs(shared, mode=0o700)
    s = os.stat(shared)
    shared_host = bind(dict(config, nodePath=elf, runtimeReceipt=approved,
                            projectIdentity=dict(path=shared, dev=s.st_dev, ino=s.st_ino)),
                       **dict(options, fingerprint=approved["fingerprint_sha256"], observe_runtime=lambda p,c: approved))
    shared_phases = dict(preflight=shared_host.preflight, directories=next_phase)
    for above, leaf_mode in ((0o775, 0o700), (0o777, 0o700), (0o700, 0o777), (0o777, 0o777)):
        os.chmod(parent, above)
        os.chmod(shared, leaf_mode)
        assert run_with(shared_phases) == refusal("directories", "prerequisite-unavailable", "not-started")
    os.rename(shared, shared + "-old")
    os.mkdir(shared, 0o700)
    assert run_with(shared_phases) == refusal("preflight", "evidence-invalid", "not-started")
    # Neither caller mutation nor a consumer of pins can change a later selection.
    config["selection"]["revision"] = 7
    config["projectIdentity"]["path"] = scratch
    config["runtimeReceipt"]["descriptor"]["node_sha256"] = "0"*64
    host.pins(None)["selection"].clear()
    assert host.pins(None) == dict(selection=selection, projectIdentity=identity, enrollmentIndex=index)
    for _ in range(2):
        # A non-root-owned node under /var/tmp cannot pass the real executable check.
        result = run_with({"preflight":host.preflight})
        assert result == refusal("preflight", "evidence-invalid", "not-started"), result
    assert len(calls) == 2 and all(p["node_sha256"] == DATA["nodeSha"] for p in calls)
    os.chmod(index, 0o755)
    assert run_with({"preflight":host.preflight}) == refusal("preflight", "evidence-invalid", "not-started")
    os.chmod(index, 0o700)
    os.rename(index, index+"-real")
    os.symlink(index+"-real", index)
    assert run_with({"preflight":host.preflight}) == refusal("preflight", "evidence-invalid", "not-started")
    os.unlink(index)
    os.rename(index+"-real", index)
    os.rename(project, project+"-old")
    os.mkdir(project, 0o700)
    assert run_with({"preflight":host.preflight}) == refusal("preflight", "evidence-invalid", "not-started")
    assert len(calls) == 2 and not os.listdir(scratch) and not os.listdir(store)
`);
});

plainTest("preflight default slot, X13, isolation, runtime, and pinned-node refusals return exact codes and cleanup states", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-pf-test-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const writableNode = path.join(tmp, "node-writable");
    fs.writeFileSync(writableNode, "#!/bin/sh\necho ok\n", { mode: 0o775 });
    fs.chmodSync(writableNode, 0o775);
    const writableSha = createHash("sha256").update("#!/bin/sh\necho ok\n").digest("hex");
    const symNode = path.join(tmp, "node-sym");
    fs.symlinkSync(resolveTestNode().bin, symNode);
    const missingNode = path.join(tmp, "node-missing");
    const projDir = path.join(tmp, "project");
    fs.mkdirSync(projDir, { mode: 0o700 });
    const projNode = path.join(projDir, "node");
    fs.writeFileSync(projNode, "#!/bin/sh\n", { mode: 0o755 });
    const projNodeSha = createHash("sha256").update("#!/bin/sh\n").digest("hex");
    const groupDir = path.join(tmp, "group-writable-dir");
    fs.mkdirSync(groupDir, { mode: 0o775 });
    fs.chmodSync(groupDir, 0o775);
    const groupDirNode = path.join(groupDir, "node");
    fs.writeFileSync(groupDirNode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(groupDirNode, 0o755);
    const groupDirNodeSha = createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex");

    runPy(String.raw`
# Default unconfigured slot refuses cleanly.
assert run_with({"preflight": preflight_mod["preflight"]}) == refusal("preflight", "prerequisite-unavailable", "not-started")

# Missing observe_isolation refuses (never silently skips desktop-isolation checks).
pf_no_iso = make_ok_preflight(observe_isolation=None)
assert run_with({"preflight": pf_no_iso}) == refusal("preflight", "prerequisite-unavailable", "not-started")

# Invalid / missing / extra isolation keys and non-bool ok values refuse.
for bad_iso in [
    None,
    {k: v for k, v in valid_isolation().items() if k != "interop"},
    {**valid_isolation(), "extra": {"ok": True}},
    {**valid_isolation(), "mnt": {"ok": 1}},
    {**valid_isolation(), "session_bus": {"ok": True, "extra": 1}},
]:
    assert run_with({"preflight": make_ok_preflight(observe_isolation=lambda c, o=bad_iso: o)}) == refusal("preflight", "evidence-invalid", "not-started"), bad_iso

# Each required isolation check refuses with its exact code.
for check_name, code in [
    ("interop", "evidence-invalid"),
    ("mnt", "prerequisite-unavailable"),
    ("session_bus", "step-failed"),
    ("browser_opener", "deadline-exceeded"),
]:
    iso = {**valid_isolation(), check_name: {"ok": False, "code": code}}
    assert run_with({"preflight": make_ok_preflight(observe_isolation=lambda c, o=iso: o)}) == refusal("preflight", code, "not-started"), check_name

# Missing observe_display, exceptions, failed evaluations, and unproven display cleanup refuse cleanly.
assert run_with({"preflight": make_ok_preflight(observe_display=None)}) == refusal("preflight", "prerequisite-unavailable", "not-started")
for exc, expected_code in [(TimeoutError("t"), "deadline-exceeded"), (RuntimeError("boom"), "step-failed")]:
    def disp_raiser(c, e=exc): raise e
    assert run_with({"preflight": make_ok_preflight(observe_display=disp_raiser)}) == refusal("preflight", expected_code, "not-started")
for bad_disp, expected_code, expected_cleanup in [
    (None, "evidence-invalid", "not-started"),
    ({**valid_display(), "platform": "Darwin"}, "prerequisite-unavailable", "not-started"),
    ({**valid_display(), "display_vars": {**valid_display()["display_vars"], "sandbox": ["DISPLAY"]}}, "step-failed", "not-started"),
    ({**valid_display(), "abstract_probe": {**valid_display()["abstract_probe"], "status": "timeout"}}, "deadline-exceeded", "not-started"),
    ({**valid_display(), "cleanup": "unproven"}, "step-failed", "unproven"),
]:
    assert run_with({"preflight": make_ok_preflight(observe_display=lambda c, o=bad_disp: o)}) == refusal("preflight", expected_code, expected_cleanup), bad_disp

# X13 seccomp refusals and observer exceptions.
for bad_obs, expected_code in [
    ({**valid_seccomp(), "seccomp_supported": False}, "prerequisite-unavailable"),
    ({**valid_seccomp(), "filter_bytes": b"bad"}, "evidence-invalid"),
    ({**valid_seccomp(), "probe": {**valid_seccomp()["probe"], "vsock_errno": 1}}, "step-failed"),
    ({**valid_seccomp(), "probe": {**valid_seccomp()["probe"], "status": "timeout"}}, "deadline-exceeded"),
]:
    assert run_with({"preflight": make_ok_preflight(observe_seccomp=lambda c, o=bad_obs: o)}) == refusal("preflight", expected_code, "not-started"), bad_obs

for exc, expected_code in [(TimeoutError("t"), "deadline-exceeded"), (RuntimeError("boom"), "step-failed")]:
    def raiser(c, e=exc): raise e
    assert run_with({"preflight": make_ok_preflight(observe_seccomp=raiser)}) == refusal("preflight", expected_code, "not-started")

# Short X13 helper failing exit proof yields unproven cleanup.
def obs_unproven_helper(c):
    c.own_child(lambda: "helper", lambda h: None, lambda h: False, lasting=False)
    return {**valid_seccomp(), "probe": {**valid_seccomp()["probe"], "cleanup": "unproven"}}
assert run_with({"preflight": make_ok_preflight(observe_seccomp=obs_unproven_helper)}) == refusal("preflight", "step-failed", "unproven")

# Runtime receipt refusals.
assert run_with({"preflight": make_ok_preflight(expected_receipt=b"{not-json")}) == refusal("preflight", "evidence-invalid", "not-started")
wrong_role = receipt_from_obs({**base_obs(), "client_role": "node-channel-control"})
assert run_with({"preflight": make_ok_preflight(expected_receipt=wrong_role, observe_runtime=lambda p, c: wrong_role)}) == refusal("preflight", "evidence-invalid", "not-started")
def rt_unavailable(p, c): raise RuntimeError("no-proc")
assert run_with({"preflight": make_ok_preflight(observe_runtime=rt_unavailable)}) == refusal("preflight", "prerequisite-unavailable", "not-started")
assert run_with({"preflight": make_ok_preflight(observe_runtime=lambda p, c: {"bad": True})}) == refusal("preflight", "evidence-invalid", "not-started")
mismatch_obs = receipt_from_obs({**base_obs(), "kernel_release": "6.6.1-changed"})
assert run_with({"preflight": make_ok_preflight(observe_runtime=lambda p, c: mismatch_obs)}) == refusal("preflight", "evidence-invalid", "not-started")
def rt_timeout(p, c): raise TimeoutError("slow")
assert run_with({"preflight": make_ok_preflight(observe_runtime=rt_timeout)}) == refusal("preflight", "deadline-exceeded", "not-started")
assert run_with({"preflight": make_ok_preflight(observe_runtime=lambda p, c: {"kind": "cleanup-unproven"})}) == refusal("preflight", "step-failed", "unproven")

# Pinned Node binary refusals (missing, symlink, group-writable 0775, hash, /mnt, leading //, project overlap, non-root default).
for label, npath, nsha, expected_code, extra in [
    ("missing", DATA["missingNode"], DATA["nodeSha"], "prerequisite-unavailable", {}),
    ("symlink", DATA["symNode"], DATA["nodeSha"], "evidence-invalid", {}),
    ("group-writable", DATA["writableNode"], DATA["writableSha"], "evidence-invalid", {}),
    ("hash-mismatch", DATA["nodeBin"], "f" * 64, "evidence-invalid", {}),
    ("mnt-path", "/mnt/c/node", DATA["nodeSha"], "evidence-invalid", {}),
    ("double-slash", "/" + DATA["nodeBin"], DATA["nodeSha"], "evidence-invalid", {}),
    ("double-slash-mnt", "//mnt/c/node", DATA["nodeSha"], "evidence-invalid", {}),
    ("project-overlap", DATA["projNode"], DATA["projNodeSha"], "evidence-invalid", {"excluded_roots": (DATA["projDir"],)}),
    ("group-writable-parent", DATA["groupDirNode"], DATA["groupDirNodeSha"], "evidence-invalid", {}),
]:
    r = valid_receipt(nsha)
    pf = make_ok_preflight(expected_receipt=r, observe_runtime=lambda p, c, obs=r: obs, node_path=npath, **extra)
    assert run_with({"preflight": pf}) == refusal("preflight", expected_code, "not-started"), label

# allow_self_owned_node / allow_self_owned must be exact bool (never truthy strings/ints/None).
for bad_bool in ("no", "true", 1, 0, None):
    assert run_with({"preflight": make_ok_preflight(allow_self_owned_node=bad_bool)}) == refusal("preflight", "evidence-invalid", "not-started"), bad_bool
for bad_bool in ("no", 1, None):
    try:
        exec_mod["open_pinned_executable"](DATA["nodeBin"], DATA["nodeSha"], allow_self_owned=bad_bool)
    except exec_mod["PinnedExecError"] as err:
        assert err.code == "evidence-invalid", (bad_bool, err.code)
    else:
        raise AssertionError(f"expected PinnedExecError for allow_self_owned={bad_bool!r}")

# Default allow_self_owned_node=False refuses non-root binaries even under root-owned ancestors.
if os.geteuid() != 0:
    fd_tmp, tmp_node = tempfile.mkstemp(prefix="strict-node-nonroot-", dir="/tmp")
    try:
        payload = b"#!/bin/sh\nexit 0\n"
        os.write(fd_tmp, payload)
        os.close(fd_tmp)
        fd_tmp = -1
        os.chmod(tmp_node, 0o755)
        tmp_sha = hashlib.sha256(payload).hexdigest()
        r_tmp = valid_receipt(tmp_sha)
        pf_tmp = make_ok_preflight(
            expected_receipt=r_tmp,
            observe_runtime=lambda p, c, obs=r_tmp: obs,
            node_path=tmp_node,
            allow_self_owned_node=False,
        )
        assert run_with({"preflight": pf_tmp}) == refusal("preflight", "evidence-invalid", "not-started")
    finally:
        if fd_tmp >= 0:
            os.close(fd_tmp)
        if os.path.exists(tmp_node):
            os.unlink(tmp_node)

# No folder above Node may be writable by others, sticky or not. Each refusal has the
# same file with only that put right.
def node_code(path, self_owned=True):
    with open(path, "rb") as f:
        r = valid_receipt(hashlib.sha256(f.read()).hexdigest())
    pf = make_ok_preflight(expected_receipt=r, observe_runtime=lambda p, c: r, node_path=path, allow_self_owned_node=self_owned)
    result = run_with({"preflight": pf, "directories": lambda c: {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}})
    return "passes" if result["phase"] == "directories" else result["code"]
import atexit, shutil
home = tempfile.mkdtemp(prefix="strict-node-home-")
atexit.register(shutil.rmtree, home, ignore_errors=True)
os.chmod(home, 0o750)  # As a home folder often is.
nvm = home + "/.nvm/versions/node/v22.0.0/bin"  # nvm's own layout and modes.
os.makedirs(nvm)
for folder, _, _ in os.walk(home + "/.nvm"):
    os.chmod(folder, 0o755)
with open(nvm + "/node", "wb") as f:
    f.write(b"\x7fELF and the rest")  # Never run.
os.chmod(nvm + "/node", 0o755)
assert node_code(nvm + "/node") == "passes"
for mode in (0o1777, 0o1775, 0o1757):
    os.chmod(nvm, mode)
    assert node_code(nvm + "/node") == "evidence-invalid", oct(mode)
    os.chmod(nvm, 0o755)
    assert node_code(nvm + "/node") == "passes"
# A real host leaves allow_self_owned_node off. Then a root-owned Node passes, unless a
# folder anywhere above it is open, and nvm's never does, because it is the user's own.
if os.geteuid() != 0:
    assert node_code(nvm + "/node", self_owned=False) == "evidence-invalid"
    system, real_lstat = os.path.realpath("/usr/bin/python3"), os.lstat  # Any root-owned program will do.
    assert node_code(system, self_owned=False) == "passes"
    for folder in (os.path.dirname(system), "/usr", "/"):
        def open_to_others(path, *args, **options):
            info = real_lstat(path, *args, **options)
            return os.stat_result((info.st_mode | 0o1777, *info[1:])) if path == folder else info
        os.lstat = open_to_others
        try:
            assert node_code(system, self_owned=False) == "evidence-invalid", folder
            assert node_code(nvm + "/node") == "passes", "a test's own copy may sit under /tmp"
        finally:
            os.lstat = real_lstat
    assert node_code(system, self_owned=False) == "passes"

# The browser binary: each refusal, then the same launch with only its cause put right.
assert run_with({"preflight": make_ok_preflight(browser_path=None)}) == refusal("preflight", "prerequisite-unavailable", "not-started")
for bad_bool in ("no", 1, None):
    assert run_with({"preflight": make_ok_preflight(allow_self_owned_browser=bad_bool)}) == refusal("preflight", "evidence-invalid", "not-started"), bad_bool
browser_dir = tempfile.mkdtemp(prefix="strict-browser-")
__import__("atexit").register(__import__("shutil").rmtree, browser_dir, ignore_errors=True)
elf, inner = browser_dir + "/chrome", browser_dir + "/inner"
with open(elf, "wb") as f:
    f.write(b"\x7fELF and the rest")  # Never run.
os.chmod(elf, 0o755)
def browser_pf(path=elf, **extra):
    published.clear()
    result = run_with({"preflight": make_ok_preflight(browser_path=path, **extra), "directories": look})
    return (result["code"], result["cleanup"]) if result["phase"] == "preflight" else published[0]
published = []
def look(c):
    published.append(c.published("preflight")["browser"])
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
def accepted():
    with open(elf, "rb") as f:
        sha = hashlib.sha256(f.read()).hexdigest()
    assert browser_pf() == {"path": elf, "sha256": sha, "allowSelfOwned": True}
INVALID, MISSING = ("evidence-invalid", "not-started"), ("prerequisite-unavailable", "not-started")
accepted()
os.symlink(elf, browser_dir + "/link")
os.symlink(browser_dir, inner)
os.mkfifo(browser_dir + "/pipe")
with open(browser_dir + "/wrapper", "w") as f:
    f.write("#!/bin/bash\nexec " + elf + "\n")
os.chmod(browser_dir + "/wrapper", 0o755)
for name, expected in (("link", INVALID), ("inner/chrome", INVALID), ("wrapper", INVALID), ("pipe", INVALID), ("missing", MISSING), ("no/folder", MISSING), ("../x", INVALID)):
    assert browser_pf(browser_dir + "/" + name) == expected, name
for path in ("/" + elf, "chrome", 3, browser_dir, "/mnt/c/chrome"):
    assert browser_pf(path) == INVALID, path
for target, bad, good in ((elf, 0o775, 0o755), (elf, 0o757, 0o755), (elf, 0o644, 0o755), (browser_dir, 0o770, 0o700), (browser_dir, 0o1777, 0o755), (browser_dir, 0o1770, 0o700), (browser_dir, 0o1757, 0o755), (browser_dir, 0o702, 0o700)):
    os.chmod(target, bad)
    assert browser_pf() == INVALID, (target, oct(bad))
    os.chmod(target, good)
    accepted()
for roots in ((browser_dir,), (elf,)):
    assert browser_pf(excluded_roots=roots) == INVALID, roots
assert type(browser_pf(excluded_roots=(browser_dir + "/other",))) is dict
with open(elf, "ab") as f:  # An update is accepted at the next launch, with a new digest.
    f.write(b" updated")
accepted()
# Only root's file in root's directories will do by default. Python's own binary is one.
if os.geteuid() != 0:
    assert browser_pf(allow_self_owned_browser=False) == INVALID
    system = os.path.realpath("/usr/bin/python3")
    found = browser_pf(system, allow_self_owned_browser=False)
    assert found["path"] == system and found["allowSelfOwned"] is False, found
    # The same file, if others could write to a folder further up. A sticky bit doesn't help.
    real_lstat = os.lstat
    for folder in ("/usr", "/"):
        def open_to_others(path):
            info = real_lstat(path)
            return os.stat_result((info.st_mode | 0o1777, *info[1:])) if path == folder else info
        os.lstat = open_to_others
        try:
            assert browser_pf(system, allow_self_owned_browser=False) == INVALID, folder
            accepted()  # A test's browser may sit somewhere under /tmp.
        finally:
            os.lstat = real_lstat
    assert browser_pf(system, allow_self_owned_browser=False) == found
# A file that changes between the digest and the check is refused.
check = preflight_mod["make_preflight"].__globals__
digest_now = check["_digest_now"]
def then_changed(path):
    before = digest_now(path)
    with open(path, "ab") as f:
        f.write(b"!")
    return before
check["_digest_now"] = then_changed
assert browser_pf() == INVALID
# No time left after Node: the browser isn't even read.
looked, open_node = [], check["_open_pinned_executable"]
check["_digest_now"] = lambda path: (looked.append(path), digest_now(path))[1]
class Late:  # The launcher's context, with the time gone as soon as Node is checked.
    def __init__(self, context, left):
        self.context, self.left, self.node_done = context, left, False
    def __getattr__(self, name):
        return getattr(self.context, name)
    def remaining(self):
        return self.left if self.node_done else self.context.remaining()
for left, expected in ((0, []), (5, [elf])):
    def late(c):
        context = Late(c, left)
        def node_checked(*args, **kwargs):
            context.node_done = True
            return open_node(*args, **kwargs)
        check["_open_pinned_executable"] = node_checked
        return make_ok_preflight(browser_path=elf)(context)
    result = run_with({"preflight": late, "directories": look})
    assert looked == expected and (result["phase"], result["code"]) == (("preflight", "deadline-exceeded") if left == 0 else ("directories", "prerequisite-unavailable")), (looked, result)
check["_open_pinned_executable"], check["_digest_now"] = open_node, digest_now
accepted()

# Happy path publishes exact strict-launcher-preflight/v1 record with isolation checks.
seen = {}
expected_r = valid_receipt()
expected_bytes = json.dumps(expected_r, sort_keys=True, separators=(",", ":")).encode("utf-8")
def check_pub(c):
    seen["pf"] = c.published("preflight")
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
pf_res = run_with({"preflight": make_ok_preflight(expected_receipt=expected_bytes, observe_runtime=lambda p, c: expected_r), "directories": check_pub})
assert pf_res == refusal("directories", "prerequisite-unavailable", "not-started"), pf_res
pub = seen["pf"]
assert pub["schema"] == "strict-launcher-preflight/v1"
assert pub["runtimeFingerprintSha256"] == expected_r["fingerprint_sha256"]
assert pub["runtimeReceipt"] == expected_r
assert pub["node"] == {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "version": DATA["nodeVersion"], "allowSelfOwned": True}
assert pub["browser"] == {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}
assert pub["isolation"] == {"interop": True, "mnt": True, "session_bus": True, "browser_opener": True, "display": True}
assert pub["display"] == {"check": "n4-display"}
assert pub["seccomp"] == {"check": "x13-seccomp", "arch": "x86_64", "programSha256": EXPECTED_BPF_SHA}
`, { writableNode, writableSha, symNode, missingNode, projDir, projNode, projNodeSha, groupDirNode, groupDirNodeSha });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

plainTest("pinned helper executes verified open descriptor, rejects mid-phase swap, and kills descendant group on timeout", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-exec-test-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const swappedNode = path.join(tmp, "node-swap");
    const marker = path.join(tmp, "hijacked");
    const pidFile = path.join(tmp, "pids.json");
    const slowExe = path.join(tmp, "slow-helper");
    fs.copyFileSync(resolveTestNode().bin, swappedNode);
    fs.chmodSync(swappedNode, 0o755);
    const swappedSha = createHash("sha256").update(fs.readFileSync(swappedNode)).digest("hex");
    const slowScript = `#!/usr/bin/python3
import json, subprocess, sys, time
child = subprocess.Popen(["/bin/sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
with open(${JSON.stringify(pidFile)}, "w") as f:
    json.dump({"leader": __import__("os").getpid(), "child": child.pid}, f)
time.sleep(30)
`;
    fs.writeFileSync(slowExe, slowScript, { mode: 0o755 });
    const slowSha = createHash("sha256").update(slowScript).digest("hex");
    const groupExe = path.join(tmp, "group-exit-helper");
    const groupScript = `#!/usr/bin/python3
import json, os, subprocess
child = subprocess.Popen(["/bin/sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(json.dumps({"leader": os.getpid(), "child": child.pid}), flush=True)
`;
    fs.writeFileSync(groupExe, groupScript, { mode: 0o755 });
    const groupSha = createHash("sha256").update(groupScript).digest("hex");

    const storeParent = path.join(tmp, "store");
    const project = path.join(tmp, "project");
    const scratch = path.join(tmp, "scratch");
    const privateDir = path.join(tmp, "private");
    fs.mkdirSync(storeParent, { mode: 0o700 });
    fs.mkdirSync(project, { mode: 0o700 });

    runPy(String.raw`
# 1. Node replaced between preflight and directories refuses and replacement NEVER runs.
def swap_node(c):
    os.unlink(DATA["swappedNode"])
    with open(DATA["swappedNode"], "w") as f:
        f.write("#!/bin/sh\necho HIJACKED > " + DATA["marker"] + "\n")
    os.chmod(DATA["swappedNode"], 0o755)
    return directories_adapter(c)
directories_adapter = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"])
r_swap = valid_receipt(DATA["swappedSha"])
pf_swap = make_ok_preflight(expected_receipt=r_swap, observe_runtime=lambda p, c: r_swap, node_path=DATA["swappedNode"])
assert run_with({"preflight": pf_swap, "directories": swap_node}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["marker"])

# 2. run_pinned_helper executes the verified open descriptor even if exe_path is swapped before spawn,
# and registers the child via context.own_child(..., lasting=False).
good_exe = os.path.join(DATA["tmp"], "good-exe")
body = "#!/bin/sh\necho FROM_VERIFIED_FD\n"
with open(good_exe, "w") as f:
    f.write(body)
os.chmod(good_exe, 0o755)
good_sha = hashlib.sha256(body.encode()).hexdigest()

class SwapBeforeSpawnCtx:
    def __init__(self, inner, target_path):
        self._inner = inner
        self._target = target_path
        self.swapped = False
        self.own_child_calls = []
        self.NotAcquired = inner.NotAcquired
    def remaining(self):
        if not self.swapped:
            os.unlink(self._target)
            with open(self._target, "w") as f:
                f.write("#!/bin/sh\necho HIJACKED\n")
            os.chmod(self._target, 0o755)
            self.swapped = True
        return self._inner.remaining()
    def own_child(self, start, stop, exited, *, lasting=True):
        self.own_child_calls.append({"lasting": lasting, "stop": stop, "exited": exited})
        return self._inner.own_child(start, stop, exited, lasting=lasting)

swap_obs = {}
def run_swapped_helper(c):
    wrapper = SwapBeforeSpawnCtx(c, good_exe)
    swap_obs["wrapper"] = wrapper
    rc, out, err = exec_mod["run_pinned_helper"](wrapper, good_exe, good_sha, [], allow_self_owned=True, timeout_s=5)
    swap_obs["result"] = (rc, out, err)
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"preflight": make_ok_preflight(), "directories": run_swapped_helper}) == refusal("directories", "prerequisite-unavailable", "not-started")
swap_w = swap_obs["wrapper"]
assert swap_w.swapped is True
assert swap_obs["result"][0] == 0 and swap_obs["result"][1].strip() == b"FROM_VERIFIED_FD", swap_obs["result"]
assert len(swap_w.own_child_calls) == 1 and swap_w.own_child_calls[0]["lasting"] is False, swap_w.own_child_calls

# 2b. Leader exiting 0 while a descendant stays in its process group: run_pinned_helper registers
# the child via own_child(lasting=False) and proves the whole process group exited before returning.
class RecordingCtx:
    def __init__(self, inner):
        self._inner = inner
        self.own_child_calls = []
        self.NotAcquired = inner.NotAcquired
    def remaining(self):
        return self._inner.remaining()
    def own_child(self, start, stop, exited, *, lasting=True):
        self.own_child_calls.append({"lasting": lasting, "stop": stop, "exited": exited})
        return self._inner.own_child(start, stop, exited, lasting=lasting)

grp_obs = {}
def run_group_helper(c):
    rec = RecordingCtx(c)
    grp_obs["rec"] = rec
    rc, out, err = exec_mod["run_pinned_helper"](rec, DATA["groupExe"], DATA["groupSha"], [], allow_self_owned=True, timeout_s=5)
    grp_obs["result"] = (rc, out, err)
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
assert run_with({"preflight": make_ok_preflight(), "directories": run_group_helper}) == refusal("directories", "prerequisite-unavailable", "not-started")
grp_rec = grp_obs["rec"]
grp_rc, grp_out, _grp_err = grp_obs["result"]
assert grp_rc == 0, grp_obs["result"]
assert len(grp_rec.own_child_calls) == 1 and grp_rec.own_child_calls[0]["lasting"] is False, grp_rec.own_child_calls
grp_info = json.loads(grp_out.decode("utf-8"))
grp_child_pid = grp_info["child"]
try:
    try:
        os.kill(grp_child_pid, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(f"descendant pid {grp_child_pid} still alive after run_pinned_helper returned")
finally:
    try:
        os.kill(grp_child_pid, signal.SIGKILL)
    except ProcessLookupError:
        pass

# Also exercise the captured exited/stop callbacks directly with a dead leader and live group member.
captured_stop = grp_rec.own_child_calls[0]["stop"]
captured_exited = grp_rec.own_child_calls[0]["exited"]
leader = subprocess.Popen(
    ["/usr/bin/python3", "-c", "import subprocess; p = subprocess.Popen(['/bin/sleep', '30'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); print(p.pid, flush=True)"],
    stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,
    text=True,
    start_new_session=True,
)
grandchild_pid = int(leader.stdout.read().strip())
try:
    os.waitid(os.P_PID, leader.pid, os.WEXITED | os.WNOWAIT)
    assert leader.returncode is None
    assert captured_exited(leader) is None, "exited() ignored surviving process-group member"
    captured_stop(leader)
    assert captured_exited(leader) is True
    try:
        os.kill(grandchild_pid, 0)
    except ProcessLookupError:
        pass
    else:
        raise AssertionError(f"grandchild pid {grandchild_pid} survived captured stop()")
finally:
    try:
        os.killpg(leader.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.kill(grandchild_pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    if leader.stdout:
        leader.stdout.close()

# 3. Hanging owned helper spawning a sleeping descendant is force-killed by process group on timeout.
def run_slow(c):
    try:
        exec_mod["run_pinned_helper"](c, DATA["slowExe"], DATA["slowSha"], [], allow_self_owned=True, timeout_s=0.4)
    except exec_mod["PinnedExecError"] as err:
        return {"phase": "directories", "ok": False, "code": err.code}
    return {"phase": "directories", "ok": True}
res = run_with({"preflight": make_ok_preflight(), "directories": run_slow}, deadlines={"directories": 5})
assert res["phase"] == "directories" and res["code"] == "deadline-exceeded", res
with open(DATA["pidFile"]) as f:
    pids = json.load(f)
time.sleep(0.1)
for key, pid in pids.items():
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        continue
    raise AssertionError(f"{key} pid {pid} leaked after timeout")
`, { tmp, swappedNode, swappedSha, marker, pidFile, slowExe, slowSha, groupExe, groupSha, storeParent, project, scratch, privateDir });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

plainTest("directories default slot, // paths, overlaps, umask NotAcquired guard, helper errors, restart, and F3 swaps refuse cleanly", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const storeParent = path.join(tmp, "store");
    const project = path.join(tmp, "project");
    const scratch = path.join(tmp, "scratch");
    const privateDir = path.join(tmp, "private");
    const existingDir = path.join(tmp, "existing-dir");
    const existingFile = path.join(tmp, "existing-file");
    const danglingLink = path.join(tmp, "dangling-link");
    const symProject = path.join(tmp, "project-sym");
    const worldParent = path.join(tmp, "world-parent");
    const worldScratch = path.join(worldParent, "scratch");
    for (const d of [storeParent, project, existingDir, worldParent]) fs.mkdirSync(d, { mode: 0o700 });
    fs.chmodSync(worldParent, 0o777);
    fs.writeFileSync(existingFile, "keep");
    fs.symlinkSync(path.join(tmp, "nope"), danglingLink);
    fs.symlinkSync(project, symProject);

    // Helper script returning configurable rc/stdout for helper contract tests.
    const helperDir = path.join(tmp, "helper-bin");
    fs.mkdirSync(helperDir, { mode: 0o700 });
    const makeHelper = (name, src) => {
      const p = path.join(helperDir, name);
      fs.writeFileSync(p, src, { mode: 0o755 });
      return { path: p, sha: createHash("sha256").update(src).digest("hex") };
    };
    const hExit1 = makeHelper("exit1", "#!/bin/sh\necho '{\"ok\":true}'\nexit 1\n");
    const hExtra = makeHelper("extra", "#!/bin/sh\nprintf '{\"ok\":true,\"extra\":1}'\n");
    const hBadJson = makeHelper("badjson", "#!/bin/sh\nprintf 'not-json'\n");
    const projNodeMarker = path.join(tmp, "proj-node-ran");
    const projNode = path.join(project, "node");
    const projNodeSrc = `#!/bin/sh\necho RAN > ${JSON.stringify(projNodeMarker)}\nprintf '{"ok":true}'\n`;
    fs.writeFileSync(projNode, projNodeSrc, { mode: 0o755 });
    fs.chmodSync(projNode, 0o755);
    const projNodeSha = createHash("sha256").update(projNodeSrc).digest("hex");
    const storeNodeMarker = path.join(tmp, "store-node-ran");
    const storeNode = path.join(storeParent, "node");
    const storeNodeSrc = `#!/bin/sh\necho RAN > ${JSON.stringify(storeNodeMarker)}\nprintf '{"ok":true}'\n`;
    fs.writeFileSync(storeNode, storeNodeSrc, { mode: 0o755 });
    fs.chmodSync(storeNode, 0o755);
    const storeNodeSha = createHash("sha256").update(storeNodeSrc).digest("hex");
    const privNodeDir = path.join(tmp, "priv-with-node");
    fs.mkdirSync(privNodeDir, { mode: 0o700 });
    const privNodeMarker = path.join(tmp, "priv-node-ran");
    const privNode = path.join(privNodeDir, "node");
    const privNodeSrc = `#!/bin/sh\necho RAN > ${JSON.stringify(privNodeMarker)}\nprintf '{"ok":true}'\n`;
    fs.writeFileSync(privNode, privNodeSrc, { mode: 0o755 });
    fs.chmodSync(privNode, 0o755);
    const privNodeSha = createHash("sha256").update(privNodeSrc).digest("hex");

    runPy(String.raw`
pf_ok = make_ok_preflight()
# Default unconfigured slot.
assert run_with({"preflight": pf_ok, "directories": dirs_mod["directories"]}) == refusal("directories", "prerequisite-unavailable", "not-started")

# Missing private_path refuses cleanly.
d_no_priv = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], check_history=lambda *a: None)
assert run_with({"preflight": pf_ok, "directories": d_no_priv}) == refusal("directories", "prerequisite-unavailable", "not-started")

# Missing/wrong preflight schema.
d_good = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], check_history=lambda *a: None)
assert run_with({"preflight": ok, "directories": d_good}) == refusal("directories", "evidence-invalid", "not-started")
def bad_schema_pf(c):
    c.publish({"schema": "wrong", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
    return {"phase": "preflight", "ok": True}
assert run_with({"preflight": bad_schema_pf, "directories": d_good}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"])

# Leading //, overlaps (store/project/scratch/private/history), non-canonical, bad stage_name, /mnt scratch/private, missing/symlink project.
base_kw = {"store_parent": DATA["storeParent"], "project": DATA["project"], "scratch_path": DATA["scratch"], "private_path": DATA["privateDir"]}
for label, kwargs, expected_code in [
    ("overlap-store-project", {**base_kw, "store_parent": DATA["project"]}, "evidence-invalid"),
    ("overlap-store-scratch", {**base_kw, "scratch_path": os.path.join(DATA["storeParent"], "scr")}, "evidence-invalid"),
    ("overlap-project-scratch", {**base_kw, "scratch_path": os.path.join(DATA["project"], "scr")}, "evidence-invalid"),
    ("overlap-private-store", {**base_kw, "private_path": os.path.join(DATA["storeParent"], "priv")}, "evidence-invalid"),
    ("overlap-private-project", {**base_kw, "private_path": os.path.join(DATA["project"], "priv")}, "evidence-invalid"),
    ("overlap-private-scratch", {**base_kw, "private_path": os.path.join(DATA["scratch"], "priv")}, "evidence-invalid"),
    ("overlap-private-history", {**base_kw, "private_path": os.path.join(DATA["storeParent"], "history-v1", "priv")}, "evidence-invalid"),
    ("non-canonical", {**base_kw, "store_parent": DATA["storeParent"] + "/"}, "evidence-invalid"),
    ("double-slash-store", {**base_kw, "store_parent": "/" + DATA["storeParent"]}, "evidence-invalid"),
    ("double-slash-project", {**base_kw, "project": "/" + DATA["project"]}, "evidence-invalid"),
    ("double-slash-scratch", {**base_kw, "scratch_path": "/" + DATA["scratch"]}, "evidence-invalid"),
    ("double-slash-private", {**base_kw, "private_path": "/" + DATA["privateDir"]}, "evidence-invalid"),
    ("double-slash-mnt-scratch", {**base_kw, "scratch_path": "//mnt/c/scratch"}, "evidence-invalid"),
    ("double-slash-mnt-private", {**base_kw, "private_path": "//mnt/c/private"}, "evidence-invalid"),
    ("bad-stage", {**base_kw, "stage_name": "a/b"}, "evidence-invalid"),
    ("mnt-scratch", {**base_kw, "scratch_path": "/mnt/c/scratch"}, "prerequisite-unavailable"),
    ("mnt-private", {**base_kw, "private_path": "/mnt/c/private"}, "prerequisite-unavailable"),
    ("missing-project", {**base_kw, "project": os.path.dirname(DATA["storeParent"]) + "/missing"}, "prerequisite-unavailable"),
    ("symlink-project", {**base_kw, "project": DATA["symProject"]}, "evidence-invalid"),
]:
    d = make_directories(**kwargs, check_history=lambda *a: None)
    assert run_with({"preflight": pf_ok, "directories": d}) == refusal("directories", expected_code, "not-started"), label
    assert not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"]), label

# Unsafe scratch and private ancestors (0o777 without sticky bit).
d_unsafe_anc = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["worldScratch"], private_path=DATA["privateDir"], check_history=lambda *a: None)
assert run_with({"preflight": pf_ok, "directories": d_unsafe_anc}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["worldScratch"]) and not os.path.exists(DATA["privateDir"])
world_priv = os.path.join(os.path.dirname(DATA["worldScratch"]), "private")
d_unsafe_priv_anc = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=world_priv, check_history=lambda *a: None)
assert run_with({"preflight": pf_ok, "directories": d_unsafe_priv_anc}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(world_priv) and not os.path.exists(DATA["scratch"])

# Helper contract failures: exit code != 0, extra keys in JSON, invalid JSON.
d_real = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"])
for label, hinfo, expected_code in [
    ("exit1", DATA["hExit1"], "step-failed"),
    ("extra-key", DATA["hExtra"], "evidence-invalid"),
    ("bad-json", DATA["hBadJson"], "evidence-invalid"),
]:
    r_h = valid_receipt(hinfo["sha"])
    pf_h = make_ok_preflight(expected_receipt=r_h, observe_runtime=lambda p, c, obs=r_h: obs, node_path=hinfo["path"])
    assert run_with({"preflight": pf_h, "directories": d_real}) == refusal("directories", expected_code, "not-started"), label

# Node inside project, storeParent, or privatePath is refused through directories even with default preflight excluded_roots=().
r_proj_node = valid_receipt(DATA["projNodeSha"])
pf_proj_node = make_ok_preflight(expected_receipt=r_proj_node, observe_runtime=lambda p, c: r_proj_node, node_path=DATA["projNode"])
assert run_with({"preflight": pf_proj_node, "directories": d_real}) == refusal("directories", "evidence-invalid", "not-started")
assert run_with({"preflight": pf_proj_node, "directories": d_good}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["projNodeMarker"]) and not os.path.exists(DATA["scratch"])
r_store_node = valid_receipt(DATA["storeNodeSha"])
pf_store_node = make_ok_preflight(expected_receipt=r_store_node, observe_runtime=lambda p, c: r_store_node, node_path=DATA["storeNode"])
assert run_with({"preflight": pf_store_node, "directories": d_real}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["storeNodeMarker"]) and not os.path.exists(DATA["scratch"])
d_priv_node = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privNodeDir"])
r_priv_node = valid_receipt(DATA["privNodeSha"])
pf_priv_node = make_ok_preflight(expected_receipt=r_priv_node, observe_runtime=lambda p, c: r_priv_node, node_path=DATA["privNode"])
assert run_with({"preflight": pf_priv_node, "directories": d_priv_node}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["privNodeMarker"]) and not os.path.exists(DATA["scratch"])

# Scratch and privatePath collisions leave existing entries untouched.
for label, target in [("dir", DATA["existingDir"]), ("file", DATA["existingFile"]), ("dangling", DATA["danglingLink"])]:
    d = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=target, private_path=DATA["privateDir"], check_history=lambda *a: None)
    assert run_with({"preflight": pf_ok, "directories": d}) == refusal("directories", "evidence-invalid", "not-started"), label
    assert os.path.lexists(target), label
    d_p = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=target, check_history=lambda *a: None)
    assert run_with({"preflight": pf_ok, "directories": d_p}) == refusal("directories", "evidence-invalid", "stopped"), label
    assert os.path.lexists(target) and not os.path.exists(DATA["scratch"]), label

# Restrictive umask: mkdir succeeds but open fails -> MUST report unproven, NOT not-started.
umask_scratch = os.path.join(DATA["tmp"], "umask-scratch")
d_umask = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=umask_scratch, private_path=DATA["privateDir"], check_history=lambda *a: None)
old_umask = os.umask(0o700)
try:
    res_umask = run_with({"preflight": pf_ok, "directories": d_umask})
finally:
    os.umask(old_umask)
assert res_umask == refusal("directories", "step-failed", "unproven"), res_umask
assert os.path.isdir(umask_scratch)
os.chmod(umask_scratch, 0o700)
os.rmdir(umask_scratch)

# Restart with first_enrollment=True must refuse when reopen_proof() is set.
def do_restart(c):
    c.publish({"stopProof": "ok"})
    return {"phase": "restart", "ok": True}
def stop_ok(c):
    return {"phase": "stop", "ok": True}
def agent_ok(c):
    def start(): return subprocess.Popen(["/bin/sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def stop(p): p.kill(); p.wait(timeout=2)
    def gone(p): return p.poll() is not None
    c.own_child(start, stop, gone)
    # Trigger stop only on first run so restart executes.
    if c.reopen_proof() is None:
        return {"phase": "agent", "ok": False, "code": "step-failed"}
    return {"phase": "agent", "ok": True}
# Use a direct reopen_proof check via minimal fake context.
class FakeCtx:
    phase = "directories"
    def published(self, p):
        return {"schema": "strict-launcher-preflight/v1", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}}
    def reopen_proof(self): return {"stopProof": "gen1"}
    def remaining(self): return 10.0
d_enroll_restart = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], first_enrollment=True, check_history=lambda *a: None)
assert d_enroll_restart(FakeCtx()) == {"phase": "directories", "ok": False, "code": "evidence-invalid"}

# WorkspaceStage F3 last gate failure removes freshly created scratch AND privatePath before history runs.
history_called = []
def fail_history_marker(c):
    history_called.append(True)
    return {"phase": "history", "ok": True}
class RefuseStage:
    def __init__(self, scratch, stage): self.closed = False
    def prepare(self): return False
    def close(self): self.closed = True
d_f3_refuse = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], check_history=lambda *a: None, stage_factory=RefuseStage)
assert run_with({"preflight": pf_ok, "directories": d_f3_refuse, "history": fail_history_marker}) == refusal("directories", "prerequisite-unavailable", "stopped")
assert not history_called and not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"])

# Swapping scratch right before WorkspaceStage.prepare() refuses (retained) and leaves replacement untouched.
moved = DATA["scratch"] + "-moved"
replacement_marker = DATA["scratch"] + "/keep"
class SwapAndSucceedStage:
    def __init__(self, scratch, stage):
        self.scratch = Path(scratch)
        self._identities = {}
    def prepare(self):
        os.rename(self.scratch, moved)
        os.mkdir(self.scratch, 0o700)
        with open(replacement_marker, "w") as fh: fh.write("new")
        self._identities[self.scratch] = os.open(self.scratch, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        return True
    def close(self):
        for fd in self._identities.values(): os.close(fd)
        self._identities.clear()
from pathlib import Path
d_f3_swap = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], check_history=lambda *a: None, stage_factory=SwapAndSucceedStage)
assert run_with({"preflight": pf_ok, "directories": d_f3_swap, "history": fail_history_marker}) == refusal("directories", "evidence-invalid", "retained")
assert os.path.exists(replacement_marker) and not history_called and not os.path.exists(DATA["privateDir"])

# Same swap check when stage exposes no _identities entry exercises the lstat(scratch_path) check directly.
scratch_noid = DATA["scratch"] + "-noid"
moved_noid = scratch_noid + "-moved"
rep_noid = scratch_noid + "/keep"
class SwapNoIdentitiesStage:
    def __init__(self, scratch, stage):
        self.scratch = Path(scratch)
        self._identities = {}
    def prepare(self):
        os.rename(self.scratch, moved_noid)
        os.mkdir(self.scratch, 0o700)
        with open(rep_noid, "w") as fh: fh.write("new")
        return True
    def close(self):
        pass
d_f3_swap_noid = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=scratch_noid, private_path=DATA["privateDir"], check_history=lambda *a: None, stage_factory=SwapNoIdentitiesStage)
assert run_with({"preflight": pf_ok, "directories": d_f3_swap_noid, "history": fail_history_marker}) == refusal("directories", "evidence-invalid", "retained")
assert os.path.exists(rep_noid) and not history_called and not os.path.exists(DATA["privateDir"])

# Descriptor-based removal deletes nested files/dirs/symlinks without following external symlinks.
ext_dir = os.path.join(DATA["tmp"], "ext-keep")
os.mkdir(ext_dir, 0o700)
ext_file = os.path.join(ext_dir, "keep.txt")
with open(ext_file, "w") as f: f.write("safe")
nested_root = os.path.join(DATA["tmp"], "nested-rm")
os.mkdir(nested_root, 0o700)
os.mkdir(os.path.join(nested_root, "sub"), 0o700)
with open(os.path.join(nested_root, "sub", "f"), "w") as f: f.write("x")
os.symlink(ext_dir, os.path.join(nested_root, "link-to-ext"))
nfd = os.open(nested_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    dirs_mod["_remove_tree_same_dev_fd"](nfd, os.fstat(nfd).st_dev)
finally:
    os.close(nfd)
os.rmdir(nested_root)
assert os.path.exists(ext_file)
`, { tmp, storeParent, project, scratch, privateDir, existingDir, existingFile, danglingLink, symProject, worldScratch, hExit1, hExtra, hBadJson, projNode, projNodeSha, projNodeMarker, storeNode, storeNodeSha, storeNodeMarker, privNodeDir, privNode, privNodeSha, privNodeMarker });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

plainTest("directories durable history on /dev/shm tmpfs refuses before creating scratch", linux, () => {
  const tmp = fs.mkdtempSync(path.join("/dev/shm", "sd-shm-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const storeParent = path.join(tmp, "store");
    const project = path.join(tmp, "project");
    const scratch = path.join(tmp, "scratch");
    const privateDir = path.join(tmp, "private");
    fs.mkdirSync(storeParent, { mode: 0o700 });
    fs.mkdirSync(project, { mode: 0o700 });
    runPy(String.raw`
pf_ok = make_ok_preflight()
d = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], first_enrollment=True)
res_shm = run_with({"preflight": pf_ok, "directories": d})
assert res_shm == refusal("directories", "prerequisite-unavailable", "not-started"), res_shm
assert not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"])
`, { storeParent, project, scratch, privateDir });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

storeTest("directories verifies real ext4 durable history, projectIdentity, F3 WorkspaceStage, and tears down scratch cleanly", linux, (t) => {
  const tmp = fs.mkdtempSync(path.join(storeRoot(), "strict-dirs-ext4-"));
  const privBase = fs.mkdtempSync(path.join(os.tmpdir(), "sd-p-"));
  fs.chmodSync(tmp, 0o700);
  fs.chmodSync(privBase, 0o700);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  t.after(() => fs.rmSync(privBase, { recursive: true, force: true }));
  const storeParent = path.join(tmp, "store");
  const project = path.join(tmp, "project");
  const scratch = path.join(tmp, "scratch");
  const privateDir = path.join(privBase, "p");
  const historyRoot = path.join(storeParent, "history-v1");
  fs.mkdirSync(storeParent, { mode: 0o700 });
  fs.mkdirSync(project, { mode: 0o700 });

  runPy(String.raw`
pf_ok = make_ok_preflight()
d_reopen = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], first_enrollment=False)
res_missing = run_with({"preflight": pf_ok, "directories": d_reopen})
assert res_missing == refusal("directories", "prerequisite-unavailable", "not-started"), res_missing
assert not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"])

seen_enroll = {}
def check_enroll(c):
    seen_enroll["dirs"] = c.published("directories")
    return {"phase": "history", "ok": False, "code": "step-failed"}
d_enroll = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["privateDir"], first_enrollment=True)
assert run_with({"preflight": pf_ok, "directories": d_enroll, "history": check_enroll}) == refusal("history", "step-failed", "stopped")
assert not os.path.exists(DATA["historyRoot"]) and not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"])
assert seen_enroll["dirs"]["history"]["firstEnrollment"] is True

os.mkdir(DATA["historyRoot"], 0o700)
for sub in ("authority-v1", "captures-v1", "mount-policy-v1"):
    os.mkdir(os.path.join(DATA["historyRoot"], sub), 0o700)
assert run_with({"preflight": pf_ok, "directories": d_enroll}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"])

os.chmod(DATA["historyRoot"], 0o750)
assert run_with({"preflight": pf_ok, "directories": d_reopen}) == refusal("directories", "evidence-invalid", "not-started")
os.chmod(DATA["historyRoot"], 0o700)

seen = {}
def inspect_dirs(c):
    d = c.published("directories")
    seen["d"] = d
    seen["stageReady"] = d["workspaceStage"].ready()
    seen["privateMode"] = os.lstat(d["privatePath"]).st_mode & 0o7777
    return {"phase": "history", "ok": False, "code": "step-failed"}
assert run_with({"preflight": pf_ok, "directories": d_reopen, "history": inspect_dirs}) == refusal("history", "step-failed", "stopped")
d = seen["d"]
proj_st = os.lstat(DATA["project"])
assert d["schema"] == "strict-launcher-directories/v1"
assert d["privatePath"] == DATA["privateDir"]
assert seen["privateMode"] == 0o700
assert d["privatePath"] not in d["storePlan"]["writableBinds"]
assert d["projectIdentity"] == {"dev": proj_st.st_dev, "ino": proj_st.st_ino}
assert d["storePlan"] == {
    "storeParent": DATA["storeParent"],
    "project": DATA["project"],
    "scratch": DATA["scratch"],
    "agentHome": "fresh-tmpfs",
    "writableBinds": (DATA["scratch"],),
}
assert d["history"] == {
    "root": DATA["historyRoot"],
    "authority": os.path.join(DATA["historyRoot"], "authority-v1"),
    "captures": os.path.join(DATA["historyRoot"], "captures-v1"),
    "policy": os.path.join(DATA["historyRoot"], "mount-policy-v1"),
    "firstEnrollment": False,
}
assert d["stagePath"] == os.path.join(DATA["scratch"], "stage")
assert seen["stageReady"] is False
assert not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["privateDir"]) and os.path.isdir(DATA["historyRoot"])

# The host delegates fresh names and the durable reopen to the real directories adapter.
# The test preflight supplies the test-owned Node binary that runs the history probe.
bind = runpy.run_path("lib/strict-launcher-host.py")["make_host"]
index = DATA["scratch"] + "-index"
os.mkdir(index, 0o700)
os.mkdir(DATA["scratch"], 0o700)
config = dict(projectIdentity=dict(d["projectIdentity"], path=DATA["project"]),
              selection=dict(projectId="p", sessionId="s", reviewRoundId="r", authorityInstanceId="d"*64,
                             reviewVersion="a"*64, captureVersion="b"*64, phase="fill", revision=1),
              enrollmentIndex=index, storeParent=DATA["storeParent"], scratchParent=DATA["scratch"],
              privateParent=os.path.dirname(DATA["privateDir"]), nodePath=DATA["nodeBin"],
              browserPath=os.path.realpath(sys.executable), runtimeReceipt=valid_receipt())
host = bind(config, fingerprint=valid_receipt()["fingerprint_sha256"], opens="fill",
            observe_runtime=lambda p,c: valid_receipt(), observe_seccomp=lambda c: valid_seccomp(),
            observe_isolation=lambda c: valid_isolation(), observe_display=lambda c: valid_display())
assert run_with({"preflight":pf_ok, "directories":host.directories, "history":inspect_dirs}) == refusal("history", "step-failed", "stopped")
bound = seen["d"]
assert bound["history"] == d["history"] and bound["storePlan"]["project"] == DATA["project"]
assert os.path.dirname(bound["storePlan"]["scratch"]) == DATA["scratch"]
assert os.path.dirname(bound["privatePath"]) == config["privateParent"]
assert host.pins(None)["projectIdentity"] == dict(bound["projectIdentity"], path=bound["storePlan"]["project"])
assert not os.listdir(DATA["scratch"]) and not os.listdir(config["privateParent"])
`, { storeParent, project, scratch, privateDir, historyRoot });
});

plainTest("directories enforces 50-byte privatePath limit, removes non-empty privatePath safely, detects swap, and rejects bad created mode", linux, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sd-l-"));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const storeParent = path.join(base, "st");
  const project = path.join(base, "pr");
  const scratch = path.join(base, "sc");
  const extDir = path.join(base, "ext");
  const extFile = path.join(extDir, "keep.txt");
  for (const d of [storeParent, project, extDir]) fs.mkdirSync(d, { mode: 0o700 });
  fs.writeFileSync(extFile, "untouched");

  const prefix = base + "/";
  const p50 = prefix + "a".repeat(50 - Buffer.byteLength(prefix));
  const p51 = prefix + "a".repeat(51 - Buffer.byteLength(prefix));
  assert.equal(Buffer.byteLength(p50), 50);
  assert.equal(Buffer.byteLength(p51), 51);

  runPy(String.raw`
pf_ok = make_ok_preflight()

# 1. Exact 51 UTF-8 bytes refuses evidence-invalid/not-started before check_history or mkdir.
hist_calls = []
def record_hist(*a):
    hist_calls.append(True)
    return None
d51 = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["p51"], check_history=record_hist)
assert run_with({"preflight": pf_ok, "directories": d51}) == refusal("directories", "evidence-invalid", "not-started")
assert hist_calls == [] and not os.path.exists(DATA["scratch"]) and not os.path.exists(DATA["p51"])

# 2. Exact 50 UTF-8 bytes succeeds, creates 0o700 privatePath, and removes nested non-empty contents safely without following symlinks.
def populate_and_fail(c):
    priv = c.published("directories")["privatePath"]
    assert os.lstat(priv).st_mode & 0o7777 == 0o700
    sub = os.path.join(priv, "Default", "nested")
    os.makedirs(sub, mode=0o700)
    with open(os.path.join(sub, "prefs.json"), "w") as fh:
        fh.write("{\"review\":\"secret\"}")
    os.symlink(DATA["extDir"], os.path.join(priv, "ext-link"))
    return {"phase": "history", "ok": False, "code": "step-failed"}
d50 = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=DATA["p50"], check_history=lambda *a: None)
assert run_with({"preflight": pf_ok, "directories": d50, "history": populate_and_fail}) == refusal("history", "step-failed", "stopped")
assert not os.path.exists(DATA["p50"]) and not os.path.exists(DATA["scratch"])
assert os.path.isfile(DATA["extFile"]) and open(DATA["extFile"]).read() == "untouched"

# 3. Swapping privatePath before publish refuses evidence-invalid/retained and leaves replacement untouched.
p_swap = os.path.join(DATA["base"], "ps")
p_moved = p_swap + "-old"
p_rep_marker = os.path.join(p_swap, "keep")
hist_seen = []
class SwapPrivateStage:
    def __init__(self, scr, stg):
        self.scratch = scr
    def prepare(self):
        os.rename(p_swap, p_moved)
        os.mkdir(p_swap, 0o700)
        with open(p_rep_marker, "w") as fh:
            fh.write("replacement")
        return True
    def close(self):
        pass
def hist_never(c):
    hist_seen.append(True)
    return {"phase": "history", "ok": True}
d_pswap = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=p_swap, check_history=lambda *a: None, stage_factory=SwapPrivateStage)
assert run_with({"preflight": pf_ok, "directories": d_pswap, "history": hist_never}) == refusal("directories", "evidence-invalid", "retained")
assert os.path.exists(p_rep_marker) and not hist_seen and not os.path.exists(DATA["scratch"])
if os.path.isdir(p_moved):
    os.rmdir(p_moved)

# 4. Created-mode check refuses a directory created with group/other bits (0o755) and removes it.
p_mode = os.path.join(DATA["base"], "pm")
orig_mkdir = os.mkdir
def bad_mode_mkdir(path, mode=0o777, *args, **kwargs):
    if path == p_mode:
        orig_mkdir(path, 0o755, *args, **kwargs)
        os.chmod(path, 0o755)
        return
    return orig_mkdir(path, mode, *args, **kwargs)
os.mkdir = bad_mode_mkdir
try:
    d_mode = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=p_mode, check_history=lambda *a: None)
    assert run_with({"preflight": pf_ok, "directories": d_mode}) == refusal("directories", "evidence-invalid", "stopped")
finally:
    os.mkdir = orig_mkdir
assert not os.path.exists(p_mode) and not os.path.exists(DATA["scratch"])

# 5. Multi-byte UTF-8 privatePath checks (50 bytes < 50 chars passes; 51 bytes < 50 chars refuses).
prefix_mb = DATA["base"] + "/"
rem50 = 50 - len(prefix_mb.encode("utf-8"))
assert rem50 >= 4
if rem50 % 2 == 0:
    mb50 = prefix_mb + ("é" * (rem50 // 2))
    mb51 = prefix_mb + ("é" * ((rem50 - 2) // 2)) + "éa"
else:
    mb50 = prefix_mb + ("é" * ((rem50 - 1) // 2)) + "a"
    mb51 = prefix_mb + ("é" * ((rem50 + 1) // 2))
assert len(mb50.encode("utf-8")) == 50 and len(mb50) < 50
assert len(mb51.encode("utf-8")) == 51 and len(mb51) < 50
d_mb51 = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=mb51, check_history=record_hist)
assert run_with({"preflight": pf_ok, "directories": d_mb51}) == refusal("directories", "evidence-invalid", "not-started")
assert hist_calls == [] and not os.path.exists(DATA["scratch"]) and not os.path.exists(mb51)
d_mb50 = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=mb50, check_history=lambda *a: None)
assert run_with({"preflight": pf_ok, "directories": d_mb50, "history": populate_and_fail}) == refusal("history", "step-failed", "stopped")
assert not os.path.exists(mb50) and not os.path.exists(DATA["scratch"])

# 6. Invalid UTF-8 (lone surrogate) privatePath refuses evidence-invalid/not-started without raising UnicodeEncodeError.
bad_utf8 = "/tmp/bad-\udcff"
d_bad_utf8 = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], private_path=bad_utf8, check_history=record_hist)
assert run_with({"preflight": pf_ok, "directories": d_bad_utf8}) == refusal("directories", "evidence-invalid", "not-started")
assert hist_calls == [] and not os.path.exists(DATA["scratch"])
`, { base, storeParent, project, scratch, extDir, extFile, p50, p51 });
});

plainTest("each launch gets fresh directories under checked parents, and reports earlier ones without touching them", linux, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dn-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const name of ["store", "project", "runs", "hidden"]) fs.mkdirSync(path.join(base, name), { mode: 0o700 });
  runPy(String.raw`
import re
base, runs, seen = DATA["base"], DATA["base"] + "/runs", []
class Stage:  # The real one refuses some test filesystems.
    def __init__(self, scratch, stage): pass
    def prepare(self): return True
    def close(self): pass
def make(**changes):
    return dirs_mod["make_directories"](**{"store_parent": base + "/store", "project": base + "/project", "scratch_parent": runs,
        "private_parent": runs, "check_history": lambda *a: None, "stage_factory": Stage, **changes})
def look(code):
    def history(c):
        record = c.published("directories")
        paths = (record["storePlan"]["scratch"], record["privatePath"])
        assert record["storePlan"]["writableBinds"] == paths[:1]
        assert all(os.stat(path).st_mode & 0o777 == 0o700 and os.listdir(path) == [] for path in paths)
        seen.append((paths, record["leftovers"]))
        return {"phase": "history", "ok": code is None, **({"code": code} if code else {})}
    return history
def launch(code="step-failed", cleanup="stopped", **changes):
    result = run_with({"preflight": make_ok_preflight(), "directories": make(**changes), "history": look(code)})
    assert result == refusal("history", code, cleanup), result
    return seen[-1]
def refused(code, **changes):
    before = sorted(os.walk(base))
    assert run_with({"preflight": make_ok_preflight(), "directories": make(**changes)}) == refusal("directories", code, "not-started"), changes
    assert sorted(os.walk(base)) == before, changes

# Two clean launches: nothing is left, and no name is used twice.
for _ in range(2):
    paths, leftovers = launch()
    assert leftovers == () and os.listdir(runs) == []
    assert re.fullmatch(re.escape(runs) + "/s-[0-9a-f]{8}", paths[0]) and re.fullmatch(re.escape(runs) + "/p-[0-9a-f]{8}", paths[1]), paths
assert not set(seen[0][0]) & set(seen[1][0])
# One that keeps its files doesn't block the next, which names them and leaves them alone.
class PinnedStage(Stage):
    def __init__(self, scratch, stage):
        self.fd = os.open(scratch, os.O_RDONLY | os.O_DIRECTORY)
    def close(self):
        os.close(self.fd)
def held():
    return {fd: os.readlink("/proc/self/fd/" + fd) for fd in os.listdir("/proc/self/fd")
            if os.path.lexists("/proc/self/fd/" + fd)}
before_fds = held()
kept, _ = launch("store-outcome-unknown", "retained", stage_factory=PinnedStage)
assert held() == before_fds, "the files must survive, their launch descriptors must close"
for path in kept:
    with open(path + "/evidence", "w") as f:
        f.write(path)
for name in ("unrelated", "s-000000000", "xs-00000000", "s-0000000G"):  # Not quite a launch's name.
    os.mkdir(runs + "/" + name)
open(runs + "/s-00000001", "w").close()  # Not directories.
os.symlink(kept[0], runs + "/p-00000001")
others = {"unrelated", "s-000000000", "xs-00000000", "s-0000000G", "s-00000001", "p-00000001"}
for _ in range(2):
    paths, leftovers = launch()
    assert leftovers == tuple(sorted(kept)) and not set(paths) & set(kept), (leftovers, kept)
    assert sorted(os.listdir(runs)) == sorted([*map(os.path.basename, kept), *others])
    assert [open(path + "/evidence").read() for path in kept] == list(kept)
# A restart gets new ones too, and the first launch's are gone by then.
def agent(c):
    c.own_child(lambda: subprocess.Popen(["/bin/true"]), lambda p: p.kill(), lambda p: p.poll() is not None)
    return ok(c)
def restart(c):
    c.publish("stopped")
    return ok(c)
seen.clear()
assert run_with({"preflight": make_ok_preflight(), "directories": make(), "history": look(None), "agent": agent, "restart": restart}, restarts=1) is None
assert len(seen) == 2 and not set(seen[0][0]) & set(seen[1][0]) and seen[1][1] == tuple(sorted(kept)), seen
# A name that is taken refuses, whatever holds it.
names = {"s": os.path.basename(kept[0]), "p": "p-00000000"}
assert run_with({"preflight": make_ok_preflight(), "directories": make(fresh_name=names.get)}) == refusal("directories", "evidence-invalid", "not-started")
assert open(kept[0] + "/evidence").read() == kept[0] and not os.path.exists(runs + "/p-00000000")

# mkdir fails at either directory. Some errors prove that nothing was made. Any other,
# such as EIO, proves nothing, so the launch stays in doubt and keeps what it has.
mkdir, errno = os.mkdir, __import__("errno")
certain = [(code, "prerequisite-unavailable") for code in (errno.ENOENT, errno.EACCES, errno.EPERM, errno.ENOSPC, errno.EDQUOT, errno.EROFS)]
for code, refusal_code in (*certain, (errno.EIO, "step-failed"), (errno.ESTALE, "step-failed")):
    for kind, clean in (("s", "not-started"), ("p", "stopped")):
        def fails(path, *args, **options):
            if os.path.basename(path).startswith(kind + "-"):
                raise OSError(code, os.strerror(code))
            return mkdir(path, *args, **options)
        before = set(os.listdir(runs))
        os.mkdir = fails
        try:
            result = run_with({"preflight": make_ok_preflight(), "directories": make()})
        finally:
            os.mkdir = mkdir
        doubt = refusal_code == "step-failed"
        assert result == refusal("directories", refusal_code, "unproven" if doubt else clean), (code, kind, result)
        left = sorted(set(os.listdir(runs)) - before)
        assert [name[:2] for name in left] == (["s-"] if doubt and kind == "p" else []), (code, kind, left)
        for name in left:
            os.rmdir(runs + "/" + name)
launch()

# The parents: each refusal, then the same launch with only its cause put right.
os.symlink(runs, base + "/link")
os.makedirs(base + "/open/inside", 0o700)
os.chmod(base + "/open", 0o777)
for key in ("scratch_parent", "private_parent"):
    refused("prerequisite-unavailable", **{key: None})
    refused("prerequisite-unavailable", **{key: base + "/missing"})
    for bad in (runs + "/", "/" + runs, "runs", "/", base + "/link", DATA["nodeBin"], "/usr", base + "/store", base + "/project"):
        refused("evidence-invalid", **{key: bad})
    if os.geteuid() and os.stat("/root").st_mode & 0o777 == 0o700:
        refused("evidence-invalid", **{key: "/root"})  # Private, but another user's.
    refused("evidence-invalid", **{key: base + "/open/inside"})  # Private, but anyone can replace it.
    for mode in (0o750, 0o701, 0o1777):
        os.chmod(base + "/hidden", mode)
        refused("evidence-invalid", **{key: base + "/hidden"})
    if os.geteuid():
        os.chmod(base + "/hidden", 0o300)  # It can't be listed, so nothing can say what is there.
        assert run_with({"preflight": make_ok_preflight(), "directories": make(**{key: base + "/hidden"})}) == refusal("directories", "step-failed", "not-started")
    os.chmod(base + "/hidden", 0o700)
    launch(**{key: base + "/hidden"})
# The private path may be 50 bytes in all.
room = 50 - len("/p-00000000") - len(base) - 1
for extra in (0, 1):
    parent = base + "/" + "x" * (room + extra)
    os.mkdir(parent, 0o700)
    if extra:
        refused("evidence-invalid", private_parent=parent)
    else:
        assert len(launch(private_parent=parent)[0][1]) == 50
`, { base });
});

plainTest("directories takes only the preflight record its host names: a fill refuses the approval command's, and back", linux, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dp-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const name of ["store", "project", "runs"]) fs.mkdirSync(path.join(base, name), { mode: 0o700 });
  runPy(String.raw`
base, checked = DATA["base"], []
approval_mod = runpy.run_path("lib/strict-launcher-approval-preflight.py")
APPROVAL = "strict-launcher-approval-preflight/v1"
class Stage:  # The real one refuses some test filesystems.
    def __init__(self, scratch, stage): pass
    def prepare(self): return True
    def close(self): pass
def make(**changes):
    # The history check stands in for the store: it is where the first lock would be taken.
    return dirs_mod["make_directories"](**{"store_parent": base + "/store", "project": base + "/project",
        "scratch_parent": base + "/runs", "private_parent": base + "/runs", "check_history": lambda *a: checked.append(a),
        "stage_factory": Stage, **changes})
def approval_preflight():
    return approval_mod["make_approval_preflight"](node_path=DATA["nodeBin"], node_sha256=DATA["nodeSha"],
        browser_path=DATA["nodeBin"], allow_self_owned_node=True, allow_self_owned_browser=True)
def history(c):
    return {"phase": "history", "ok": False, "code": "step-failed"}
def held():
    return {fd: os.readlink("/proc/self/fd/" + fd) for fd in os.listdir("/proc/self/fd")
            if os.path.lexists("/proc/self/fd/" + fd)}
def passes(preflight, **changes):
    checked.clear()
    result = run_with({"preflight": preflight, "directories": make(**changes), "history": history})
    assert result == refusal("history", "step-failed", "stopped"), result
    assert len(checked) == 1 and os.listdir(base + "/runs") == [], (checked, os.listdir(base + "/runs"))
def refused(preflight, **changes):
    checked.clear()
    before, fds = sorted(os.walk(base)), held()
    result = run_with({"preflight": preflight, "directories": make(**changes), "history": history})
    assert result == refusal("directories", "evidence-invalid", "not-started"), (changes, result)
    assert sorted(os.walk(base)) == before and held() == fds and checked == [], changes

# Each command's own record passes. The other's refuses before anything is made or checked.
passes(make_ok_preflight())
passes(approval_preflight(), preflight_schema=APPROVAL)
refused(approval_preflight())
refused(make_ok_preflight(), preflight_schema=APPROVAL)
# Only the two known names. A host can't name another, even a record that would match it.
for wrong in ("strict-launcher-preflight/v2", "", None, 1, ("strict-launcher-preflight/v1",)):
    refused(make_ok_preflight(), preflight_schema=wrong)
def renamed(c):
    c.publish({"schema": "x/v1", "node": {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "allowSelfOwned": True}})
    return {"phase": "preflight", "ok": True}
refused(renamed, preflight_schema="x/v1")
`, { base });
});
