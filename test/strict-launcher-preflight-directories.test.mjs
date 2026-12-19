// #75 (sts-eezz): offline refusal and cleanup tests for the preflight and
// directories launcher phase adapters. No namespaces created. Strict stays unverified.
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
  const st = fs.statSync(NODE_BIN_RAW);
  if (st.uid === 0 || (process.geteuid && st.uid === process.geteuid())) {
    cachedNode = {
      bin: NODE_BIN_RAW,
      sha: createHash("sha256").update(fs.readFileSync(NODE_BIN_RAW)).digest("hex"),
      cleanup: null,
    };
    return cachedNode;
  }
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
import hashlib, json, os, runpy, stat, subprocess, tempfile
launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
dirs_mod = runpy.run_path("lib/strict-launcher-directories.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
runtime_mod = runpy.run_path("lib/strict-runtime-policy.py")
PHASES, rehearse = launcher["PHASES"], launcher["rehearse_launcher"]
make_preflight = preflight_mod["make_preflight"]
make_directories = dirs_mod["make_directories"]
EXPECTED_BPF = seccomp_mod["seccomp_program"]()
EXPECTED_BPF_SHA = seccomp_mod["EXPECTED_PROGRAM_SHA256"]
receipt_from_obs = runtime_mod["receipt_from_observations"]
DATA = json.loads(os.environ.get("CASE_DATA", "{}")) if False else json.loads(input())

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

def refusal(phase, code, cleanup):
    return {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}

def run_with(adapters):
    return rehearse({**{p: ok for p in PHASES}, **adapters})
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

plainTest("preflight default slot and all X13 / runtime / pinned-node refusals return exact codes and cleanup states", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-pf-test-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const writableNode = path.join(tmp, "node-writable");
    fs.writeFileSync(writableNode, "fake-node", { mode: 0o664 });
    fs.chmodSync(writableNode, 0o664);
    const writableSha = createHash("sha256").update("fake-node").digest("hex");
    const symNode = path.join(tmp, "node-sym");
    fs.symlinkSync(resolveTestNode().bin, symNode);
    const missingNode = path.join(tmp, "node-missing");

    runPy(String.raw`
# Default unconfigured slot refuses cleanly.
assert run_with({"preflight": preflight_mod["preflight"]}) == refusal("preflight", "prerequisite-unavailable", "not-started")

# X13 seccomp refusals and observer exceptions.
for bad_obs, expected_code in [
    ({**valid_seccomp(), "seccomp_supported": False}, "prerequisite-unavailable"),
    ({**valid_seccomp(), "filter_bytes": b"bad"}, "evidence-invalid"),
    ({**valid_seccomp(), "probe": {**valid_seccomp()["probe"], "vsock_errno": 1}}, "step-failed"),
    ({**valid_seccomp(), "probe": {**valid_seccomp()["probe"], "status": "timeout"}}, "deadline-exceeded"),
]:
    pf = make_preflight(
        expected_receipt=valid_receipt(),
        observe_runtime=lambda pins, c: valid_receipt(),
        observe_seccomp=lambda c, o=bad_obs: o,
        node_path=DATA["nodeBin"],
    )
    assert run_with({"preflight": pf}) == refusal("preflight", expected_code, "not-started"), bad_obs

for exc, expected_code in [(TimeoutError("t"), "deadline-exceeded"), (RuntimeError("boom"), "step-failed")]:
    def raiser(c, e=exc): raise e
    pf = make_preflight(expected_receipt=valid_receipt(), observe_runtime=lambda p, c: valid_receipt(), observe_seccomp=raiser, node_path=DATA["nodeBin"])
    assert run_with({"preflight": pf}) == refusal("preflight", expected_code, "not-started")

# Short X13 helper failing exit proof yields unproven cleanup.
def obs_unproven_helper(c):
    c.own_child(lambda: "helper", lambda h: None, lambda h: False, lasting=False)
    return {**valid_seccomp(), "probe": {**valid_seccomp()["probe"], "cleanup": "unproven"}}
pf_unproven = make_preflight(expected_receipt=valid_receipt(), observe_runtime=lambda p, c: valid_receipt(), observe_seccomp=obs_unproven_helper, node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_unproven}) == refusal("preflight", "step-failed", "unproven")

# Runtime receipt refusals.
pf_bad_bytes = make_preflight(expected_receipt=b"{not-json", observe_runtime=lambda p, c: valid_receipt(), observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_bad_bytes}) == refusal("preflight", "evidence-invalid", "not-started")

wrong_role = receipt_from_obs({**base_obs(), "client_role": "node-channel-control"})
pf_wrong_role = make_preflight(expected_receipt=wrong_role, observe_runtime=lambda p, c: wrong_role, observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_wrong_role}) == refusal("preflight", "evidence-invalid", "not-started")

def rt_unavailable(p, c): raise RuntimeError("no-proc")
pf_rt_unavail = make_preflight(expected_receipt=valid_receipt(), observe_runtime=rt_unavailable, observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_rt_unavail}) == refusal("preflight", "prerequisite-unavailable", "not-started")

pf_rt_invalid = make_preflight(expected_receipt=valid_receipt(), observe_runtime=lambda p, c: {"bad": True}, observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_rt_invalid}) == refusal("preflight", "evidence-invalid", "not-started")

mismatch_obs = receipt_from_obs({**base_obs(), "kernel_release": "6.6.1-changed"})
pf_rt_mismatch = make_preflight(expected_receipt=valid_receipt(), observe_runtime=lambda p, c: mismatch_obs, observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_rt_mismatch}) == refusal("preflight", "evidence-invalid", "not-started")

def rt_timeout(p, c): raise TimeoutError("slow")
pf_rt_timeout = make_preflight(expected_receipt=valid_receipt(), observe_runtime=rt_timeout, observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_rt_timeout}) == refusal("preflight", "deadline-exceeded", "not-started")

pf_rt_unproven = make_preflight(expected_receipt=valid_receipt(), observe_runtime=lambda p, c: {"kind": "cleanup-unproven"}, observe_seccomp=lambda c: valid_seccomp(), node_path=DATA["nodeBin"])
assert run_with({"preflight": pf_rt_unproven}) == refusal("preflight", "step-failed", "unproven")

# Pinned Node binary refusals.
for label, npath, nsha, expected_code in [
    ("missing", DATA["missingNode"], DATA["nodeSha"], "prerequisite-unavailable"),
    ("symlink", DATA["symNode"], DATA["nodeSha"], "evidence-invalid"),
    ("writable", DATA["writableNode"], DATA["writableSha"], "evidence-invalid"),
    ("hash-mismatch", DATA["nodeBin"], "f" * 64, "evidence-invalid"),
    ("mnt-path", "/mnt/c/node", DATA["nodeSha"], "evidence-invalid"),
]:
    r = valid_receipt(nsha)
    pf = make_preflight(expected_receipt=r, observe_runtime=lambda p, c, obs=r: obs, observe_seccomp=lambda c: valid_seccomp(), node_path=npath)
    assert run_with({"preflight": pf}) == refusal("preflight", expected_code, "not-started"), label

# Happy path publishes exact strict-launcher-preflight/v1 record.
seen = {}
expected_r = valid_receipt()
expected_bytes = json.dumps(expected_r, sort_keys=True, separators=(",", ":")).encode("utf-8")
def check_pub(c):
    seen["pf"] = c.published("preflight")
    return {"phase": "directories", "ok": False, "code": "prerequisite-unavailable"}
pf_ok = make_preflight(
    expected_receipt=expected_bytes,
    observe_runtime=lambda p, c: expected_r,
    observe_seccomp=lambda c: valid_seccomp(),
    node_path=DATA["nodeBin"],
)
pf_res = run_with({"preflight": pf_ok, "directories": check_pub})
assert pf_res == refusal("directories", "prerequisite-unavailable", "not-started"), pf_res
pub = seen["pf"]
assert pub["schema"] == "strict-launcher-preflight/v1"
assert pub["runtimeFingerprintSha256"] == expected_r["fingerprint_sha256"]
assert pub["runtimeReceipt"] == expected_r
assert pub["node"] == {"path": DATA["nodeBin"], "sha256": DATA["nodeSha"], "version": DATA["nodeVersion"]}
assert pub["pins"] == {
    "clientSha256": "2" * 64,
    "clientEntrypointSha256": "1" * 64,
    "nodeSha256": DATA["nodeSha"],
    "bwrapSha256": "3" * 64,
}
assert pub["seccomp"] == {"check": "x13-seccomp", "arch": "x86_64", "programSha256": EXPECTED_BPF_SHA}
`, { writableNode, writableSha, symNode, missingNode });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

plainTest("directories default slot, path/preflight validation, scratch collisions, and F3 last gate refuse cleanly", linux, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-dirs-adapter-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const storeParent = path.join(tmp, "store");
    const project = path.join(tmp, "project");
    const scratch = path.join(tmp, "scratch");
    const existingDir = path.join(tmp, "existing-dir");
    const existingFile = path.join(tmp, "existing-file");
    const danglingLink = path.join(tmp, "dangling-link");
    const symProject = path.join(tmp, "project-sym");
    for (const d of [storeParent, project, existingDir]) fs.mkdirSync(d, { mode: 0o700 });
    fs.writeFileSync(existingFile, "keep");
    fs.symlinkSync(path.join(tmp, "nope"), danglingLink);
    fs.symlinkSync(project, symProject);

    runPy(String.raw`
pf_ok = make_preflight(
    expected_receipt=valid_receipt(),
    observe_runtime=lambda p, c: valid_receipt(),
    observe_seccomp=lambda c: valid_seccomp(),
    node_path=DATA["nodeBin"],
)
# Default unconfigured slot.
res_def = run_with({"preflight": pf_ok, "directories": dirs_mod["directories"]})
assert res_def == refusal("directories", "prerequisite-unavailable", "not-started"), res_def

# Missing/malformed preflight published state.
d_good = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], check_history=lambda *a: None)
assert run_with({"preflight": ok, "directories": d_good}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["scratch"])

# Overlapping, non-canonical, bad stage_name, /mnt scratch, missing/symlink project.
for label, kwargs, expected_code in [
    ("overlap", {"store_parent": DATA["project"], "project": DATA["project"], "scratch_path": DATA["scratch"]}, "evidence-invalid"),
    ("non-canonical", {"store_parent": DATA["storeParent"] + "/", "project": DATA["project"], "scratch_path": DATA["scratch"]}, "evidence-invalid"),
    ("bad-stage", {"store_parent": DATA["storeParent"], "project": DATA["project"], "scratch_path": DATA["scratch"], "stage_name": "a/b"}, "evidence-invalid"),
    ("mnt-scratch", {"store_parent": DATA["storeParent"], "project": DATA["project"], "scratch_path": "/mnt/c/scratch"}, "prerequisite-unavailable"),
    ("missing-project", {"store_parent": DATA["storeParent"], "project": os.path.dirname(DATA["storeParent"]) + "/missing", "scratch_path": DATA["scratch"]}, "prerequisite-unavailable"),
    ("symlink-project", {"store_parent": DATA["storeParent"], "project": DATA["symProject"], "scratch_path": DATA["scratch"]}, "evidence-invalid"),
]:
    d = make_directories(**kwargs, check_history=lambda *a: None)
    assert run_with({"preflight": pf_ok, "directories": d}) == refusal("directories", expected_code, "not-started"), label
    assert not os.path.exists(DATA["scratch"])

# Scratch collisions leave existing entries untouched.
for label, target in [("dir", DATA["existingDir"]), ("file", DATA["existingFile"]), ("dangling", DATA["danglingLink"])]:
    d = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=target, check_history=lambda *a: None)
    assert run_with({"preflight": pf_ok, "directories": d}) == refusal("directories", "evidence-invalid", "not-started"), label
    assert os.path.lexists(target), label

# WorkspaceStage F3 last gate failure removes freshly created scratch before history runs.
history_called = []
def fail_history_marker(c):
    history_called.append(True)
    return {"phase": "history", "ok": True}
class RefuseStage:
    def __init__(self, scratch, stage): self.closed = False
    def prepare(self): return False
    def close(self): self.closed = True
d_f3_refuse = make_directories(
    store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"],
    check_history=lambda *a: None, stage_factory=RefuseStage,
)
assert run_with({"preflight": pf_ok, "directories": d_f3_refuse, "history": fail_history_marker}) == refusal("directories", "prerequisite-unavailable", "stopped")
assert not history_called
assert not os.path.exists(DATA["scratch"])

# F3 refusal with swapped scratch returns retained and leaves replacement untouched.
moved = DATA["scratch"] + "-moved"
replacement_marker = DATA["scratch"] + "/keep"
class SwapAndRefuseStage:
    def __init__(self, scratch, stage): self.scratch = scratch
    def prepare(self):
        os.rename(self.scratch, moved)
        os.mkdir(self.scratch, 0o700)
        with open(replacement_marker, "w") as fh: fh.write("new")
        return False
    def close(self): pass
d_f3_swap = make_directories(
    store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"],
    check_history=lambda *a: None, stage_factory=SwapAndRefuseStage,
)
assert run_with({"preflight": pf_ok, "directories": d_f3_swap, "history": fail_history_marker}) == refusal("directories", "prerequisite-unavailable", "retained")
assert os.path.exists(replacement_marker)
assert not history_called
`, { storeParent, project, scratch, existingDir, existingFile, danglingLink, symProject });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

plainTest("directories durable history on /dev/shm tmpfs refuses before creating scratch", linux, () => {
  const tmp = fs.mkdtempSync(path.join("/dev/shm", "strict-dirs-shm-"));
  fs.chmodSync(tmp, 0o700);
  try {
    const storeParent = path.join(tmp, "store");
    const project = path.join(tmp, "project");
    const scratch = path.join(tmp, "scratch");
    fs.mkdirSync(storeParent, { mode: 0o700 });
    fs.mkdirSync(project, { mode: 0o700 });
    runPy(String.raw`
pf_ok = make_preflight(
    expected_receipt=valid_receipt(),
    observe_runtime=lambda p, c: valid_receipt(),
    observe_seccomp=lambda c: valid_seccomp(),
    node_path=DATA["nodeBin"],
)
d = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], first_enrollment=True)
res_shm = run_with({"preflight": pf_ok, "directories": d})
assert res_shm == refusal("directories", "prerequisite-unavailable", "not-started"), res_shm
assert not os.path.exists(DATA["scratch"])
`, { storeParent, project, scratch });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

storeTest("directories verifies real ext4 durable history, F3 WorkspaceStage, and tears down scratch cleanly", linux, (t) => {
  const tmp = fs.mkdtempSync(path.join(storeRoot(), "strict-dirs-ext4-"));
  fs.chmodSync(tmp, 0o700);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const storeParent = path.join(tmp, "store");
  const project = path.join(tmp, "project");
  const scratch = path.join(tmp, "scratch");
  const historyRoot = path.join(storeParent, "history-v1");
  fs.mkdirSync(storeParent, { mode: 0o700 });
  fs.mkdirSync(project, { mode: 0o700 });

  runPy(String.raw`
pf_ok = make_preflight(
    expected_receipt=valid_receipt(),
    observe_runtime=lambda p, c: valid_receipt(),
    observe_seccomp=lambda c: valid_seccomp(),
    node_path=DATA["nodeBin"],
)
# Reopen missing history-v1 refuses before creating scratch.
d_reopen_missing = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], first_enrollment=False)
res_missing = run_with({"preflight": pf_ok, "directories": d_reopen_missing})
assert res_missing == refusal("directories", "prerequisite-unavailable", "not-started"), res_missing
assert not os.path.exists(DATA["scratch"])

# First enrollment check succeeds without creating history-v1, then cleans up scratch.
seen_enroll = {}
def check_enroll(c):
    seen_enroll["dirs"] = c.published("directories")
    return {"phase": "history", "ok": False, "code": "step-failed"}
d_enroll = make_directories(store_parent=DATA["storeParent"], project=DATA["project"], scratch_path=DATA["scratch"], first_enrollment=True)
assert run_with({"preflight": pf_ok, "directories": d_enroll, "history": check_enroll}) == refusal("history", "step-failed", "stopped")
assert not os.path.exists(DATA["historyRoot"]), "directories must never create history-v1"
assert not os.path.exists(DATA["scratch"]), "scratch must be removed on refusal"
assert seen_enroll["dirs"]["history"]["firstEnrollment"] is True

# Create complete private v1 layout; first_enrollment must now refuse.
os.mkdir(DATA["historyRoot"], 0o700)
for sub in ("authority-v1", "captures-v1", "mount-policy-v1"):
    os.mkdir(os.path.join(DATA["historyRoot"], sub), 0o700)
assert run_with({"preflight": pf_ok, "directories": d_enroll}) == refusal("directories", "evidence-invalid", "not-started")
assert not os.path.exists(DATA["scratch"])

# Reopen with 0o750 mode refuses.
os.chmod(DATA["historyRoot"], 0o750)
assert run_with({"preflight": pf_ok, "directories": d_reopen_missing}) == refusal("directories", "evidence-invalid", "not-started")
os.chmod(DATA["historyRoot"], 0o700)

# Reopen happy path: publishes exact strict-launcher-directories/v1, pins WorkspaceStage, tears down scratch.
seen = {}
def inspect_dirs(c):
    d = c.published("directories")
    seen["schema"] = d["schema"]
    seen["storePlan"] = d["storePlan"]
    seen["history"] = d["history"]
    seen["stagePath"] = d["stagePath"]
    seen["stageReady"] = d["workspaceStage"].ready()
    return {"phase": "history", "ok": False, "code": "step-failed"}
assert run_with({"preflight": pf_ok, "directories": d_reopen_missing, "history": inspect_dirs}) == refusal("history", "step-failed", "stopped")
assert seen["schema"] == "strict-launcher-directories/v1"
assert seen["storePlan"] == {
    "storeParent": DATA["storeParent"],
    "project": DATA["project"],
    "scratch": DATA["scratch"],
    "agentHome": "fresh-tmpfs",
    "writableBinds": (DATA["scratch"],),
}
assert seen["history"] == {
    "root": DATA["historyRoot"],
    "authority": os.path.join(DATA["historyRoot"], "authority-v1"),
    "captures": os.path.join(DATA["historyRoot"], "captures-v1"),
    "policy": os.path.join(DATA["historyRoot"], "mount-policy-v1"),
    "firstEnrollment": False,
}
assert seen["stagePath"] == os.path.join(DATA["scratch"], "stage")
assert seen["stageReady"] is False, "stagePath is absent until materialized"
assert not os.path.exists(DATA["scratch"])
assert os.path.isdir(DATA["historyRoot"]), "durable history untouched by teardown"
`, { storeParent, project, scratch, historyRoot });
});
