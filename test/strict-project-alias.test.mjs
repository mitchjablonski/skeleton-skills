// #76 (sts-85kv): fail-closed tests for project alias changes across launcher
// directories, operator mount policy, capture, authority/human-authority/
// publication stores, and runtime evidence verification. Strict stays unverified.
import { storeRoot, storeTest } from "./ext4-store-root.mjs";
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { createAuthorityStore, openAuthorityStore } from "../lib/strict-authority-store.mjs";
import { createHumanAuthorityStore, openHumanAuthorityStore, openHumanAuthorityHistory } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { createStrictPublicationJournal } from "../lib/strict-publication-journal.mjs";
import { createStrictPublicationStore, openStrictPublicationStore } from "../lib/strict-publication-store.mjs";
import { prepareProtectedHistoryV1 } from "../lib/strict-directories.mjs";
import { readOperatorMountPolicy } from "../lib/strict-operator-mount.mjs";
import { verifyRuntimeEvidence } from "../lib/strict-evidence-verifier.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "Linux only" };
const NODE_BIN_RAW = fs.realpathSync(process.execPath);
let cachedNode = null;
function resolveTestNode() {
  if (cachedNode) return cachedNode;
  const base = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "strict-alias-node-"));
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
import json, os, runpy, sys
launcher = runpy.run_path("lib/strict-launcher.py")
preflight_mod = runpy.run_path("lib/strict-launcher-preflight.py")
dirs_mod = runpy.run_path("lib/strict-launcher-directories.py")
seccomp_mod = runpy.run_path("lib/strict-desktop-seccomp.py")
runtime_mod = runpy.run_path("lib/strict-runtime-policy.py")
PHASES, rehearse = launcher["PHASES"], launcher["rehearse_launcher"]
make_preflight = preflight_mod["make_preflight"]
make_directories = dirs_mod["make_directories"]
EXPECTED_BPF = seccomp_mod["seccomp_program"]()
receipt_from_obs = runtime_mod["receipt_from_observations"]
DATA = json.loads(sys.stdin.read())

def ok(c):
    return {"phase": c.phase, "ok": True}

def base_obs():
    return {
        "platform": "Linux", "kernel_release": "6.6.0-test", "machine": "x86_64",
        "uid": str(os.geteuid()), "gid": str(os.getegid()), "client_role": "pinned-cli",
        "client_entrypoint_sha256": "1" * 64, "client_sha256": "2" * 64, "client_version": "1.0.0",
        "node_sha256": DATA["nodeSha"], "node_version": DATA["nodeVersion"],
        "bwrap_sha256": "3" * 64, "bwrap_version": "0.9.0",
        "filesystem_type": "ext4", "filesystem_source_sha256": "4" * 64, "mount_options_sha256": "5" * 64,
        "namespace_types": "user,mnt,pid,net,ipc,uts", "userns_max": "1000", "unprivileged_userns_clone": "1",
    }

def valid_receipt():
    return receipt_from_obs(base_obs())

def valid_seccomp():
    return {
        "platform": "Linux", "arch": "x86_64", "filter_bytes": EXPECTED_BPF, "seccomp_supported": True,
        "probe": {"status": "ok", "seccomp_mode": 2, "parent_filters": 0, "probe_filters": 1,
                  "vsock_errno": seccomp_mod["EAFNOSUPPORT"], "io_uring_errno": seccomp_mod["ENOSYS"], "cleanup": "stopped"},
    }

def valid_isolation():
    return {k: {"ok": True} for k in ("interop", "mnt", "session_bus", "browser_opener")}

def valid_display():
    return {
        "platform": "Linux",
        "display_vars": {"sandbox": [], "control": {"injected": ["DISPLAY", "WAYLAND_DISPLAY"], "observed": ["DISPLAY", "WAYLAND_DISPLAY"]}},
        "display_paths": {"checked": ["/tmp/.X11-unix", "/mnt/wslg"], "sandbox_errnos": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2}, "control_present": True},
        "abstract_probe": {"status": "ok", "sandbox_errno": 111, "control_result": "connected"},
        "cleanup": "stopped",
    }

def make_dirs(store_parent, project, scratch_path, private_path=None):
    paths = {"s": scratch_path, "p": private_path or DATA["privateDir"]}
    return make_directories(store_parent=store_parent, project=project, scratch_parent=os.path.dirname(paths["s"]),
        private_parent=os.path.dirname(paths["p"]), fresh_name=lambda kind: os.path.basename(paths[kind]), check_history=lambda *a: None)

def pf_ok():
    r = valid_receipt()
    return make_preflight(
        expected_receipt=r, observe_runtime=lambda p, c: r, observe_seccomp=lambda c: valid_seccomp(),
        observe_isolation=lambda c: valid_isolation(), observe_display=lambda c: valid_display(),
        node_path=DATA["nodeBin"], allow_self_owned_node=True,
        browser_path=DATA["nodeBin"], allow_self_owned_browser=True,
    )

def refusal(phase, code, cleanup):
    return {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}

def run_with(adapters):
    return rehearse({**{p: ok for p in PHASES}, **adapters})
`;

function runPy(code, data = {}) {
  const node = resolveTestNode();
  const payload = JSON.stringify({ nodeBin: node.bin, nodeSha: node.sha, nodeVersion: process.version, ...data });
  const res = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint("OK")`], {
    cwd: ROOT, input: payload, encoding: "utf8", env: {}, timeout: 60_000, killSignal: "SIGKILL",
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr + "\n" + res.stdout);
  assert.ok(res.stdout.endsWith("OK\n"), res.stdout);
}

// Note: directories currently accepts a renamed project at its new path or a
// replacement directory at the old path because nothing compares projectIdentity
// yet (tracked separately in sts-0qxk for the history phase).
plainTest("launcher directories refuses a project path that no longer exists, symlinked, ancestor-linked, and non-canonical project paths", linux, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-proj-alias-"));
  fs.chmodSync(tmp, 0o700);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const realParent = path.join(tmp, "real-parent");
  const project = path.join(realParent, "project");
  const renamed = path.join(realParent, "project-renamed");
  const parentLink = path.join(tmp, "parent-link");
  const projLink = path.join(tmp, "project-link");
  const storeParent = path.join(tmp, "store");
  const scratch = path.join(tmp, "scratch");
  const privateDir = path.join(tmp, "private");
  for (const d of [realParent, project, storeParent]) fs.mkdirSync(d, { mode: 0o700 });
  fs.symlinkSync(realParent, parentLink);
  fs.symlinkSync(project, projLink);

  runPy(String.raw`
pf = pf_ok()
# Capture baseline projectIdentity for the original directory.
seen = {}
def capture_id(c):
    seen["id"] = c.published("directories")["projectIdentity"]
    return {"phase": "history", "ok": False, "code": "step-failed"}
assert run_with({"preflight": pf, "directories": make_dirs(DATA["storeParent"], DATA["project"], DATA["scratch"]), "history": capture_id}) == refusal("history", "step-failed", "stopped")
orig_id = seen["id"]
assert not os.path.exists(DATA["scratch"])

# Symlinked project, symlinked ancestor, and second non-canonical paths to the same project all refuse.
for label, bad_proj, code in [
    ("symlink-project", DATA["projLink"], "evidence-invalid"),
    ("symlink-ancestor", os.path.join(DATA["parentLink"], "project"), "evidence-invalid"),
    ("dot-alias", os.path.join(DATA["realParent"], ".", "project"), "evidence-invalid"),
    ("dotdot-alias", os.path.join(DATA["realParent"], "sub", "..", "project"), "evidence-invalid"),
    ("double-slash-alias", "/" + DATA["project"], "evidence-invalid"),
    ("trailing-slash-alias", DATA["project"] + "/", "evidence-invalid"),
]:
    res = run_with({"preflight": pf, "directories": make_dirs(DATA["storeParent"], bad_proj, DATA["scratch"])})
    assert res == refusal("directories", code, "not-started"), (label, res)
    assert not os.path.exists(DATA["scratch"]), label

# Moving/renaming the project away refuses prerequisite-unavailable.
os.rename(DATA["project"], DATA["renamed"])
assert run_with({"preflight": pf, "directories": make_dirs(DATA["storeParent"], DATA["project"], DATA["scratch"])}) == refusal("directories", "prerequisite-unavailable", "not-started")
# Replacing the original pathname with a brand-new directory exposes a different inode identity.
os.mkdir(DATA["project"], 0o700)
seen2 = {}
def capture_id2(c):
    seen2["id"] = c.published("directories")["projectIdentity"]
    return {"phase": "history", "ok": False, "code": "step-failed"}
assert run_with({"preflight": pf, "directories": make_dirs(DATA["storeParent"], DATA["project"], DATA["scratch"]), "history": capture_id2}) == refusal("history", "step-failed", "stopped")
assert seen2["id"]["ino"] != orig_id["ino"], "replacement directory must yield a new inode identity"
`, { realParent, project, renamed, parentLink, projLink, storeParent, scratch, privateDir });
});

plainTest("operator mount policy refuses a project path that no longer exists, symlinked, ancestor-linked, and non-canonical project aliases", linux, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "strict-mount-alias-"));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realParent = path.join(base, "real");
  const project = path.join(realParent, "project");
  const storeParent = path.join(base, "store");
  const scratch = path.join(base, "scratch");
  const parentLink = path.join(base, "parent-link");
  const projLink = path.join(base, "project-link");
  for (const d of [realParent, project, storeParent, scratch]) fs.mkdirSync(d, { mode: 0o700 });
  fs.symlinkSync(realParent, parentLink);
  fs.symlinkSync(project, projLink);

  // Inject a valid synthetic /etc/skeleton-skills/1234/store-mount.json policy
  // (matching test/strict-storage-filesystem.test.mjs) while delegating realpathSync
  // and lstatSync to the real filesystem for paths outside /etc and /proc.
  const expected = { mountPoint: "/", type: "ext4", source: "/dev/test" };
  const canonical = JSON.stringify(expected) + "\n";
  const location = "/etc/skeleton-skills/1234/store-mount.json";
  const rootMount = "7 1 8:32 / / rw - ext4 /dev/test rw\n";
  const realRealpathSync = fs.realpathSync;
  const realLstatSync = fs.lstatSync;
  const realOpenSync = fs.openSync;
  const realCloseSync = fs.closeSync;
  const realFstatSync = fs.fstatSync;
  const realReadlinkSync = fs.readlinkSync;
  const realReadFileSync = fs.readFileSync;
  const realReadSync = fs.readSync;
  const mockPaths = new Map();
  const opened = [];
  const isMockPath = (p) => typeof p === "string" && (p === "/" || p === "/etc" || p.startsWith("/etc/") || p.startsWith("/proc/"));
  const stat = (name) => {
    const file = name === location;
    return {
      uid: 0n, gid: 5678n, dev: 0x820n, ino: 9n, nlink: 1n,
      mode: file ? 0o640n : 0o755n, size: BigInt(Buffer.byteLength(canonical)),
      isDirectory: () => !file, isFile: () => file,
    };
  };
  t.mock.method(process, "geteuid", () => 1234);
  t.mock.method(process, "getegid", () => 5678);
  t.mock.method(fs, "realpathSync", (name, ...rest) => isMockPath(name) ? name : realRealpathSync(name, ...rest));
  t.mock.method(fs, "lstatSync", (name, ...rest) => isMockPath(name) ? stat(name) : realLstatSync(name, ...rest));
  t.mock.method(fs, "openSync", (name, flags, ...rest) => {
    if (!isMockPath(name)) return realOpenSync(name, flags, ...rest);
    const match = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(name);
    if (match && !mockPaths.has(Number(match[1]))) return realOpenSync(name, flags, ...rest);
    const resolved = match ? mockPaths.get(Number(match[1])).replace(/\/$/, "") + "/" + match[2] : name;
    opened.push({ name: resolved, flags });
    const fd = opened.length + 10000;
    mockPaths.set(fd, resolved);
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => mockPaths.has(fd) ? void mockPaths.delete(fd) : realCloseSync(fd));
  t.mock.method(fs, "fstatSync", (fd, ...rest) => mockPaths.has(fd) ? stat(mockPaths.get(fd)) : realFstatSync(fd, ...rest));
  t.mock.method(fs, "readlinkSync", (link, ...rest) => {
    const match = /^\/proc\/self\/fd\/(\d+)$/.exec(String(link));
    return match && mockPaths.has(Number(match[1])) ? mockPaths.get(Number(match[1])) : realReadlinkSync(link, ...rest);
  });
  t.mock.method(fs, "readFileSync", (name, ...rest) => {
    const fdMatch = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(String(name));
    if (fdMatch && mockPaths.has(Number(fdMatch[1]))) return "mnt_id: 7\n";
    if (name === "/proc/self/mountinfo") return rootMount;
    return realReadFileSync(name, ...rest);
  });
  t.mock.method(fs, "readSync", (fd, buffer, ...rest) => {
    if (!mockPaths.has(fd)) return realReadSync(fd, buffer, ...rest);
    if (mockPaths.get(fd) !== location) throw Error("wrong descriptor");
    return Buffer.from(canonical).copy(buffer);
  });
  t.after(() => assert.equal(mockPaths.size, 0, "no mock descriptors retained"));

  const plan = (proj) => ({ storeParent, project: proj, scratch, agentHome: "fresh-tmpfs", writableBinds: [scratch] });
  const good = readOperatorMountPolicy(plan(project));
  assert.ok(good, "positive control must succeed with injected valid operator policy");
  assert.deepEqual(good.expected, expected);
  assert.match(good.sha256, /^[a-f0-9]{64}$/);
  assert.ok(opened.length > 0, "positive control must open policy file");

  opened.length = 0;
  for (const bad of [
    path.join(base, "missing-project"),
    projLink,
    path.join(parentLink, "project"),
    `${realParent}/./project`,
    `${realParent}/x/../project`,
    `/${project}`,
    `${project}/`,
  ]) {
    assert.equal(readOperatorMountPolicy(plan(bad)), null, bad);
    assert.equal(opened.length, 0, `alias ${bad} must be rejected before opening policy file`);
  }
});

plainTest("captureStrictManifest refuses symlinked and hardlinked source aliases independently", linux, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "strict-cap-alias-"));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, "project");
  fs.mkdirSync(project, { mode: 0o700 });
  const filePath = path.join(project, "a.js");
  const symFile = path.join(project, "sym.js");
  const hardFile = path.join(project, "hard.js");
  fs.writeFileSync(filePath, "// SKEL[1] s\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  fs.symlinkSync(filePath, symFile);
  const fd = fs.openSync(project, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    // Positive control and symlink test BEFORE creating hardFile (so a.js still has nlink === 1).
    assert.ok(captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }]).captureVersion);
    assert.throws(
      () => captureStrictManifest(fd, [{ path: "sym.js", mode: "fenced" }]),
      (e) => e?.code === "CAPTURE_LINK" && e?.reason === "ELOOP",
    );
    // Hardlink test AFTER symlink check.
    fs.linkSync(filePath, hardFile);
    assert.throws(
      () => captureStrictManifest(fd, [{ path: "hard.js", mode: "fenced" }]),
      (e) => e?.code === "CAPTURE_LINK" && e?.reason === undefined,
    );
    assert.throws(
      () => captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }]),
      (e) => e?.code === "CAPTURE_LINK" && e?.reason === undefined,
    );
  } finally {
    fs.closeSync(fd);
  }
});

plainTest("runtime evidence verification refuses renamed and aliased projectIds", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const DOMAIN = "skel/strict-runtime-evidence/v1\0";
  const gen = "a1".repeat(32), challenge = "c3".repeat(32);
  const now = Date.parse("2026-12-16T12:00:00.000Z");
  const payload = {
    challenge, enforcementProfile: "fixture-profile", expiresAt: new Date(now + 30_000).toISOString(),
    format: "skel/strict-runtime-evidence/v1", kind: "active", launchGeneration: gen,
    observedAt: new Date(now - 1_000).toISOString(), projectId: "example-project",
    revision: 0, sequence: 1, sessionId: "session-1",
  };
  const bytes = Buffer.from(`{${Object.keys(payload).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(payload[k])}`).join(",")}}`);
  const env = {
    payload: bytes.toString("base64"),
    signature: sign(null, Buffer.concat([Buffer.from(DOMAIN), bytes]), privateKey).toString("base64"),
  };
  const baseWant = { publicKey, projectId: "example-project", sessionId: "session-1", launchGeneration: gen, challenge, floor: 0 };
  assert.equal(verifyRuntimeEvidence(env, baseWant).projectId, "example-project");
  for (const alias of ["example-project-renamed", "example-project-alias", "EXAMPLE-PROJECT"]) {
    let err;
    try { verifyRuntimeEvidence(env, { ...baseWant, projectId: alias }); } catch (e) { err = e; }
    assert.equal(err?.code, "project-mismatch", alias);
  }
});

storeTest("authority, human-authority, publication stores, and history refuse renamed projectIds and symlink/ancestor aliases", linux, (t) => {
  const base = fs.mkdtempSync(path.join(storeRoot(), "strict-store-alias-"));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  // 1. Authority store: alias projectIds rejected without mutating stored record.
  const authDir = path.join(base, "auth");
  const initState = { projectId: "example-project", sessionId: "s", reviewRoundId: "r1", phase: "skeleton", reviewVersion: "v1", approvedVersion: null, revision: 0 };
  createAuthorityStore(authDir, initState);
  const authBytesBefore = fs.readFileSync(path.join(authDir, "authority.json"), "utf8");
  for (const alias of ["example-project-renamed", "example-project-alias", "EXAMPLE-PROJECT"]) {
    const res = openAuthorityStore(authDir).submit({
      protocolVersion: 1, requestId: `req-${alias.length}-${Math.random().toString(16).slice(2, 6)}`,
      action: "approve", projectId: alias, sessionId: "s", reviewRoundId: "r1", reviewVersion: "v1", expectedRevision: 0,
    }, { contentVersion: "v1", nextReviewRoundId: null, completionVerified: false });
    assert.equal(res.kind, "rejected", alias);
    assert.equal(res.code, "unauthorized-channel", alias);
  }
  for (const malformed of ["./example-project", "example-project "]) {
    const res = openAuthorityStore(authDir).submit({
      protocolVersion: 1, requestId: `req-bad-${malformed.length}-${Math.random().toString(16).slice(2, 6)}`,
      action: "approve", projectId: malformed, sessionId: "s", reviewRoundId: "r1", reviewVersion: "v1", expectedRevision: 0,
    }, { contentVersion: "v1", nextReviewRoundId: null, completionVerified: false });
    assert.equal(res.kind, "rejected", malformed);
    assert.equal(res.code, "invalid-transition", malformed);
  }
  assert.equal(fs.readFileSync(path.join(authDir, "authority.json"), "utf8"), authBytesBefore);

  // Move authority store behind a symlink and under a symlinked ancestor -> both refuse.
  const authMoved = path.join(base, "auth-moved");
  const baseLink = path.join(base, "base-link");
  fs.symlinkSync(base, baseLink);
  fs.renameSync(authDir, authMoved);
  fs.symlinkSync(authMoved, authDir);
  assert.throws(() => openAuthorityStore(authDir).readInstanceIdentity(), /unsafe authority/);
  assert.throws(() => openAuthorityStore(path.join(baseLink, "auth-moved")).readInstanceIdentity(), /unsafe authority/);
  assert.equal(fs.readFileSync(path.join(authMoved, "authority.json"), "utf8"), authBytesBefore);
  assert.ok(openAuthorityStore(authMoved).readInstanceIdentity());
  // Positive control: the exact projectId commits on the canonical store path.
  const committed = openAuthorityStore(authMoved).submit({
    protocolVersion: 1, requestId: "req-good-project",
    action: "approve", projectId: "example-project", sessionId: "s", reviewRoundId: "r1", reviewVersion: "v1", expectedRevision: 0,
  }, { contentVersion: "v1", nextReviewRoundId: null, completionVerified: false });
  assert.equal(committed.kind, "committed");
  assert.equal(committed.revision, 1);

  // 2. Human-authority store: renamed and alias projectIds + moved/symlinked paths refuse.
  const work = path.join(base, "work");
  fs.mkdirSync(work, { mode: 0o700 });
  fs.writeFileSync(path.join(work, "file.js"), "// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n");
  const wfd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  t.after(() => fs.closeSync(wfd));
  const capture = captureStrictManifest(wfd, [{ path: "file.js", mode: "fenced" }]);
  const captures = createCaptureStore(path.join(base, "captures"));
  captures.put(capture);
  const hDir = path.join(base, "human-auth");
  const hState = {
    protocolVersion: 2, projectId: "example-project", sessionId: "s", reviewRoundId: "r1", phase: "skeleton",
    revision: 0, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
    approvedVersion: null, approvedCaptureVersion: null,
  };
  const hDeps = {
    captureStore: captures, observeUnderLock: () => capture, clock: () => "2026-12-19T00:00:00.000Z",
    keyBytes: () => Buffer.alloc(32, 7), epochId: () => "e1", roundId: () => "r2",
  };
  createHumanAuthorityStore(hDir, {
    state: hState, policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 },
  }, hDeps);
  const hBytesBefore = fs.readFileSync(path.join(hDir, "human-authority.json"), "utf8");
  for (const alias of ["example-project-renamed", "example-project-alias", "EXAMPLE-PROJECT", "./example-project", "example-project "]) {
    assert.throws(() => openHumanAuthorityStore(hDir, { projectId: alias, sessionId: "s" }, hDeps), /context mismatch/, alias);
    assert.throws(() => openHumanAuthorityHistory(hDir, { projectId: alias, sessionId: "s" }, { captureStore: captures }), /context mismatch/, alias);
  }
  const hMoved = path.join(base, "human-auth-moved");
  fs.renameSync(hDir, hMoved);
  fs.symlinkSync(hMoved, hDir);
  assert.throws(() => openHumanAuthorityStore(hDir, { projectId: "example-project", sessionId: "s" }, hDeps), /unsafe authority/);
  assert.throws(() => openHumanAuthorityStore(path.join(baseLink, "human-auth-moved"), { projectId: "example-project", sessionId: "s" }, hDeps), /unsafe authority/);
  assert.throws(() => openHumanAuthorityHistory(hDir, { projectId: "example-project", sessionId: "s" }, { captureStore: captures }), /unsafe authority/);
  assert.throws(() => openHumanAuthorityHistory(path.join(baseLink, "human-auth-moved"), { projectId: "example-project", sessionId: "s" }, { captureStore: captures }), /unsafe authority/);
  assert.equal(fs.readFileSync(path.join(hMoved, "human-authority.json"), "utf8"), hBytesBefore);
  assert.equal(openHumanAuthorityStore(hMoved, { projectId: "example-project", sessionId: "s" }, hDeps).state().revision, 0);
  assert.equal(typeof openHumanAuthorityHistory(hMoved, { projectId: "example-project", sessionId: "s" }, { captureStore: captures }).lookup, "function");

  // 3. Publication store & journal: alias projectIds + moved/symlinked paths refuse.
  const pubDir = path.join(base, "pub");
  const pubKey = Buffer.alloc(32, 42);
  const pubOpts = (projectId) => ({ projectId, projectKey: pubKey, verifyVersion: () => true, verifyIntent: () => true });
  createStrictPublicationStore(pubDir, pubOpts("example-project"));
  const pubBytes = fs.readFileSync(path.join(pubDir, "publication-journal"));
  const pubIntent = {
    requestId: "req-1", sessionId: "s", reviewRoundId: "r1",
    approvedVersion: "1".repeat(64), approvedCaptureVersion: "2".repeat(64), finalCaptureVersion: "3".repeat(64),
    coveragePolicyVersion: "4".repeat(64), completionEvidenceVersion: "5".repeat(64),
    previous: null, next: { projectId: "example-project", publicationId: "pub-1", sequence: 1, outputVersion: "a".repeat(64) },
  };
  for (const alias of ["example-project-renamed", "example-project-alias", "EXAMPLE-PROJECT"]) {
    assert.throws(() => createStrictPublicationJournal(alias, pubKey).inspect(pubBytes), /invalid publication journal history/, alias);
    const aliasStore = openStrictPublicationStore(pubDir, pubOpts(alias));
    assert.deepEqual(aliasStore.resolve(), { kind: "unavailable" }, alias);
    assert.deepEqual(aliasStore.recover(), { kind: "unavailable" }, alias);
    assert.deepEqual(aliasStore.begin(pubIntent), { kind: "unavailable" }, alias);
  }
  const pubMoved = path.join(base, "pub-moved");
  fs.renameSync(pubDir, pubMoved);
  fs.symlinkSync(pubMoved, pubDir);
  assert.throws(() => openStrictPublicationStore(pubDir, pubOpts("example-project")), /unsafe authority/);
  assert.throws(() => openStrictPublicationStore(path.join(baseLink, "pub-moved"), pubOpts("example-project")), /unsafe authority/);
  assert.deepEqual(openStrictPublicationStore(pubMoved, pubOpts("example-project")).resolve(), { kind: "selection", current: null });

  // 4. Protected history V1 rejects symlinked root, symlinked ancestor, and non-canonical second paths.
  const histParent = path.join(base, "hist-parent");
  fs.mkdirSync(histParent, { mode: 0o700 });
  const histRoot = path.join(histParent, "history-v1");
  prepareProtectedHistoryV1(histRoot, { firstEnrollment: true });
  for (const sub of ["authority-v1", "captures-v1", "mount-policy-v1"]) fs.mkdirSync(path.join(histRoot, sub), { mode: 0o700 });
  const histParentLink = path.join(base, "hist-parent-link");
  const histMoved = path.join(histParent, "history-v1-moved");
  fs.symlinkSync(histParent, histParentLink);
  assert.throws(() => prepareProtectedHistoryV1(path.join(histParentLink, "history-v1")), /unsafe-ancestor/);
  assert.throws(() => prepareProtectedHistoryV1(`${histParent}/./history-v1`), /non-canonical-path/);
  assert.throws(() => prepareProtectedHistoryV1(`${histParent}/sub/../history-v1`), /non-canonical-path/);
  assert.throws(() => prepareProtectedHistoryV1(`/${histRoot}`), /non-canonical-path/);
  fs.renameSync(histRoot, histMoved);
  fs.symlinkSync(histMoved, histRoot);
  assert.throws(() => prepareProtectedHistoryV1(histRoot), /not-a-directory/);
  assert.equal(prepareProtectedHistoryV1(histMoved).root, histMoved);
});
