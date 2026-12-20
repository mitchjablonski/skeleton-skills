// #75: one enrolled session with real ext4 stores, and a launcher seam that reaches
// them. Only the operator's mount policy and the mount table are synthetic.
import { storeTest, storeRoot } from "../ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { enrollProject, useStandIn } from "./strict-launcher-enrollment.mjs";
import { mockOperatorMetadata } from "./strict-operator-metadata.mjs";
import { humanRecordInstanceId } from "../../lib/strict-anchor-head.mjs";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { createCaptureStore } from "../../lib/strict-capture-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../../lib/strict-human-authority.mjs";
import { createHumanAuthorityStore } from "../../lib/strict-human-authority-store.mjs";
import { deriveHumanCode } from "../../lib/strict-human-command.mjs";
import { withProtectedHistory } from "../../lib/strict-protected-history.mjs";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const url = name => pathToFileURL(path.join(ROOT, name)).href;
const skip = process.platform !== "linux" ? "the launcher is Linux only" : !process.geteuid?.() && "needs a non-root operator";
export const test = (name, fn) => storeTest(name, { skip }, fn);
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const approve = text => /Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1];
export const key = Buffer.alloc(32, 7);

export function temporary(t, name) {
  const dir = fs.mkdtempSync(path.join(storeRoot(), `strict-history-${name}-`));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One enrolled session under its own store parent, and the host's pins for it.
export function enroll(plan, sessionId, { approved = true } = {}) {
  const source = path.join(plan.project, "plan.js");
  const observe = () => {
    const fd = fs.openSync(plan.project, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]); } finally { fs.closeSync(fd); }
  };
  fs.writeFileSync(source, "// SKEL[1] body\ninitial\n// /SKEL[1]\n");
  const capture = observe();
  const pin = { projectId: "project", sessionId, reviewRoundId: "round", phase: "skeleton", revision: 0,
    reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion };
  const state = { ...pin, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null };
  let captures, authority, record;
  assert.equal(withProtectedHistory(plan, { operation: "enroll", prompt: approve, use(layout) {
    captures = createCaptureStore(layout.captures);
    captures.put(capture);
    authority = createHumanAuthorityStore(layout.authority, { state, policy: { policyVersion: HUMAN_AUTHORITY_POLICY,
      roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } },
    { captureStore: captures, observeUnderLock: observe, keyBytes: () => key });
    record = path.join(layout.authority, "human-authority.json");
    return true;
  } }), "history-checked");
  if (approved) {
    assert.equal(authority.verifyAndCommit({ action: "approve", requestId: "approve",
      code: deriveHumanCode(state, "approve", key) }).kind, "committed");
    Object.assign(pin, { phase: "fill", revision: 1 });
  }
  pin.authorityInstanceId = humanRecordInstanceId(JSON.parse(fs.readFileSync(record)));
  return { pin, capture, captures, authority, record, root: path.join(plan.storeParent, "history-v1") };
}

const PRELUDE = String.raw`
import json, os, runpy, subprocess, sys, time
m = runpy.run_path("lib/strict-launcher.py")
h = runpy.run_path("lib/strict-launcher-history.py")
D = json.loads(sys.stdin.read())
got, proofs, pids = [], [], []
# A busy disk can hold the syncs of a release for longer than the launcher's 2 s.
m["rehearse_launcher"].__globals__["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
h["make_history"].__globals__["_RELEASE_SECONDS"] = 7.5
def record():
    """The project's enrollment record, as it is on disk."""
    with open(D["record"]) as file:
        return json.load(file)
def settle():
    """Stands in for the operator: put the record back as it was enrolled."""
    with open(D["record"], "w") as file:
        file.write(D["enrolled"])
def ok(c):
    return {"phase": c.phase, "ok": True}
def preflight(c):
    c.publish({"node": D["node"]})
    return ok(c)
def directories(c):
    plan = {**D["plan"], "writableBinds": tuple(D["plan"]["writableBinds"])}
    root = os.path.join(plan["storeParent"], "history-v1")
    c.publish({"storePlan": plan, "privatePath": D["privatePath"], "projectIdentity": D["identity"],
               "history": {"root": root, "captures": os.path.join(root, "captures-v1"),
                           "firstEnrollment": D.get("firstEnrollment", False), **D.get("history", {})}})
    return ok(c)
def authority(c):
    got.append({name: "callable" if callable(value) else value for name, value in c.published("history").items()})
    proofs.append(c.reopen_proof())
    return ok(c)
def agent(c):
    def start():
        child = subprocess.Popen(["/bin/true"], stdin=subprocess.DEVNULL)
        pids.append(child.pid)
        return child
    c.own_child(start, lambda p: p.kill(), lambda p: p.poll() is not None)
    return ok(c)
def restart(c):
    c.publish("stopped")
    return ok(c)
# The command that fits the enrolled session: an approval if it is still a skeleton.
adapter = h["make_history"](lambda c: D["pins"], opens=D["opens"], helper=D["helper"])
def run(history=adapter, deadlines=None, restarts=0, first=directories):
    got.clear(); proofs.clear()
    result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "preflight": preflight, "directories": first,
        "history": history, "authority": authority, "agent": agent, "restart": restart}, deadlines, restarts=restarts)
    return "opened" if result is None and got else result and (result["phase"], result["code"])
def refused(code):
    return ("history", code)
UNKNOWN = refused("store-outcome-unknown")
`;

// `python` leaves its answer in `result`. "opened" means every phase ran.
export function fixture(t, options = {}) {
  const places = Object.fromEntries(["store", "project", "scratch", "private", "tools", "index"].map(name => [name, temporary(t, name)]));
  const plan = { storeParent: places.store, project: places.project, scratch: places.scratch,
    agentHome: "fresh-tmpfs", writableBinds: [places.scratch] };
  const operator = mockOperatorMetadata(t.mock, places.store);
  t.after(operator.check);
  const node = path.join(places.tools, "node"), helper = path.join(places.tools, "helper.mjs");
  fs.copyFileSync(fs.realpathSync(process.execPath), node);
  fs.chmodSync(node, 0o755);
  // The real helper, after the same synthetic operator metadata and at most one fault.
  function shim(fault = "") {
    fs.writeFileSync(helper, `${useStandIn}import fs from "node:fs";
import { mock } from "node:test";
import { mockOperatorMetadata } from ${JSON.stringify(url("test/fixtures/strict-operator-metadata.mjs"))};
const { state } = mockOperatorMetadata(mock, ${JSON.stringify(places.store)});
const input = fs.readFileSync(0, "utf8"), { step } = JSON.parse(input), read = fs.readFileSync;
mock.method(fs, "readFileSync", (name, ...args) => name === 0 ? input : read(name, ...args));
${fault}
await import(${JSON.stringify(url("lib/strict-launcher-history-helper.mjs"))});
`);
  }
  shim();
  const f = { ...enroll(plan, "session", options), plan, prelude: PRELUDE, places, shim, operator: operator.state, helper };
  const { dev, ino } = fs.statSync(places.project);
  const enrolled = { path: places.project, dev, ino };
  // A new index, its record file, and that file as enrolled.
  const enrollAgain = earlier => {
    for (const name of fs.readdirSync(places.index)) fs.rmSync(path.join(places.index, name), { recursive: true });
    f.index = enrollProject(places.index, { selection: f.pin, projectIdentity: enrolled, storeParent: places.store }, earlier);
    const [name, ...more] = fs.readdirSync(places.index);
    assert.ok(name.endsWith(".json") && more.length === 0);
    const record = path.join(places.index, name);
    return { record, enrolled: fs.readFileSync(record, "utf8") };
  };
  const data = { ...enrollAgain(), opens: f.pin.phase, plan, privatePath: places.private, helper, identity: { dev, ino },
    node: { path: node, sha256: sha256(fs.readFileSync(node)), allowSelfOwned: true },
    pins: { selection: f.pin, projectIdentity: enrolled, enrollmentIndex: places.index } };
  f.python = (code, changes = {}) => {
    const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint(json.dumps(result))`],
      { cwd: ROOT, input: JSON.stringify({ ...data, ...changes }), encoding: "utf8", env: {}, timeout: 60_000, killSignal: "SIGKILL" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  f.run = changes => { const result = f.python("result = run()", changes); return result === "opened" ? result : result.join(" "); };
  f.pins = changes => ({ pins: { ...data.pins, ...changes } });
  f.reenroll = earlier => Object.assign(data, enrollAgain(earlier));
  f.settle = () => fs.writeFileSync(data.record, data.enrolled);
  return Object.assign(f, { data });
}
