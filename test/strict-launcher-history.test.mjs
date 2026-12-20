// #75: the unattached history phase adapter, run by the launcher's test seam with
// stand-ins for every other phase. The stores are real and on ext4. Only the
// operator's mount policy and the mount table are synthetic, in this process and
// in the helper. Strict stays unverified.
import { storeTest, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mockOperatorMetadata } from "./fixtures/strict-operator-metadata.mjs";
import { humanRecordInstanceId } from "../lib/strict-anchor-head.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { retainProtectedStopRequest, withProtectedHistory } from "../lib/strict-protected-history.mjs";
import { createStrictStopReceiptStore } from "../lib/strict-stop-receipt-store.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const url = name => pathToFileURL(path.join(ROOT, name)).href;
const skip = process.platform !== "linux" ? "the launcher is Linux only" : !process.geteuid?.() && "needs a non-root operator";
const test = (name, fn) => storeTest(name, { skip }, fn);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const approve = text => /Type (approve [a-f0-9]{12}) to confirm/.exec(text)[1];
const key = Buffer.alloc(32, 7);

function temporary(t, name) {
  const dir = fs.mkdtempSync(path.join(storeRoot(), `strict-history-${name}-`));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// One enrolled session under its own store parent, and the host's pins for it.
function enroll(plan, sessionId, { approved = false } = {}) {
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
    got.append(c.published("history"))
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
adapter = h["make_history"](lambda c: D["pins"], helper=D["helper"])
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
function fixture(t, options = {}) {
  const places = Object.fromEntries(["store", "project", "scratch", "private", "tools"].map(name => [name, temporary(t, name)]));
  const plan = { storeParent: places.store, project: places.project, scratch: places.scratch,
    agentHome: "fresh-tmpfs", writableBinds: [places.scratch] };
  const operator = mockOperatorMetadata(t.mock, places.store);
  t.after(operator.check);
  const node = path.join(places.tools, "node"), helper = path.join(places.tools, "helper.mjs");
  fs.copyFileSync(fs.realpathSync(process.execPath), node);
  fs.chmodSync(node, 0o755);
  // The real helper, after the same synthetic operator metadata and at most one fault.
  function shim(fault = "") {
    fs.writeFileSync(helper, `import fs from "node:fs";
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
  const f = { ...enroll(plan, "session", options), plan, places, shim, operator: operator.state, helper };
  const { dev, ino } = fs.statSync(places.project);
  const enrolled = { path: places.project, dev, ino };
  const data = { plan, privatePath: places.private, helper, identity: { dev, ino },
    node: { path: node, sha256: sha256(fs.readFileSync(node)), allowSelfOwned: true },
    pins: { selection: f.pin, projectIdentity: enrolled, savedStop: null } };
  f.python = (code, changes = {}) => {
    const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint(json.dumps(result))`],
      { cwd: ROOT, input: JSON.stringify({ ...data, ...changes }), encoding: "utf8", env: {}, timeout: 60_000, killSignal: "SIGKILL" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  f.run = changes => { const result = f.python("result = run()", changes); return result === "opened" ? result : result.join(" "); };
  f.pins = changes => ({ pins: { ...data.pins, ...changes } });
  return Object.assign(f, { data });
}

const EVIDENCE = "history evidence-invalid", UNAVAILABLE = "history prerequisite-unavailable";
const UNKNOWN = "history store-outcome-unknown";

for (const approved of [false, true]) test(`history reopens an enrolled ${approved ? "approved fill" : "skeleton"} and publishes exactly what was checked`, t => {
  const f = fixture(t, { approved });
  const { root, pin } = f;
  const before = fs.readFileSync(f.record);
  const result = f.python(`run(restarts=1); result = {"got": got, "proofs": proofs, "same": got[0]["selection"] is not D["pins"]["selection"]}`);
  const captures = path.join(root, "captures-v1");
  const published = { schema: "strict-launcher-history/v1", enrollment: { authorityInstanceId: pin.authorityInstanceId,
    authorityDirectory: path.join(root, "authority-v1"), captureDirectory: captures,
    expectedContext: { projectId: "project", sessionId: "session" } }, selection: pin, projectIdentity: f.data.pins.projectIdentity, captures };
  assert.deepEqual(result, { got: [published, published], proofs: [null, "stopped"], same: true });
  assert.deepEqual(fs.readFileSync(f.record), before);
  assert.deepEqual(fs.readdirSync(path.join(root, "authority-v1")), ["human-authority.json"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "mount-policy-v1")), ["approval.json"]);
});

test("history refuses host pins that don't match the enrolled session, and the same host with the right pins opens", t => {
  const f = fixture(t);
  const zero = "0".repeat(64), selection = changes => f.pins({ selection: { ...f.pin, ...changes } });
  const { authorityInstanceId, ...unpinned } = f.pin;
  for (const [name, changes] of Object.entries({
    "another enrollment pin": selection({ authorityInstanceId: zero }),
    "no enrollment pin": f.pins({ selection: unpinned }),
    "another project": selection({ projectId: "other" }),
    "another session": selection({ sessionId: "other" }),
    "another round": selection({ reviewRoundId: "other" }),
    "another revision": selection({ revision: 1 }),
    "another phase": selection({ phase: "fill" }),
    "another review": selection({ reviewVersion: zero }),
    "another capture": selection({ captureVersion: zero }),
    "a boolean revision": selection({ revision: false }),
    "a text revision": selection({ revision: "0" }),
    "an extra field": selection({ authorityDirectory: f.root }),
    "a missing project identity": f.pins({ projectIdentity: null }),
    "a project identity without its path": f.pins({ projectIdentity: f.data.identity }),
    "an unstated saved stop": { pins: { selection: f.pin, projectIdentity: f.data.pins.projectIdentity } },
    "another history root": { history: { root: f.places.project } },
    "another captures path": { history: { captures: f.places.project } },
  })) assert.equal(f.run(changes), EVIDENCE, name);
  assert.equal(f.run(), "opened");
  assert.deepEqual(f.python(`result = [run(h["history"]), run(h["make_history"](None, helper=D["helper"])),
    run(h["make_history"](lambda c: 1 / 0, helper=D["helper"])), run()]`),
  [["history", "prerequisite-unavailable"], ["history", "prerequisite-unavailable"], ["history", "step-failed"], "opened"]);
});

test("the pin catches a new enrollment with the same public state", t => {
  const f = fixture(t), first = fs.readFileSync(f.record);
  const other = path.join(f.places.store, "other-authority");
  const { authorityInstanceId, ...state } = f.pin;
  createHumanAuthorityStore(other, { state: { ...state, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null },
    policy: JSON.parse(first).policy }, { captureStore: f.captures, observeUnderLock: () => f.capture, keyBytes: () => key });
  fs.writeFileSync(f.record, fs.readFileSync(path.join(other, "human-authority.json")));
  assert.equal(f.run(), EVIDENCE);
  fs.writeFileSync(f.record, first);
  assert.equal(f.run(), "opened");
});

test("a renamed or replaced project refuses, and the enrolled one opens again once it is back", t => {
  const f = fixture(t), { project } = f.places, aside = `${project}-aside`;
  const identity = () => { const { dev, ino } = fs.statSync(project); return { identity: { dev, ino } }; };
  fs.renameSync(project, aside);
  try {
    assert.equal(f.run({ plan: { ...f.plan, project: aside } }), EVIDENCE, "the same directory, renamed");
    fs.cpSync(aside, project, { recursive: true });
    assert.equal(f.run(identity()), EVIDENCE, "a copy in its place");
    fs.rmSync(project, { recursive: true });
  } finally { fs.renameSync(aside, project); }
  assert.equal(f.run(identity()), "opened");
  const { dev, ino } = f.data.identity;
  assert.equal(f.run({ identity: { dev: dev + 1, ino } }), EVIDENCE, "another device");
});

test("a first enrollment refuses, with its own code after a restart, where a reopen goes through", t => {
  const f = fixture(t);
  assert.equal(f.run({ firstEnrollment: true }), UNAVAILABLE);
  // The same restarted launch, with only firstEnrollment different.
  const second = first => f.python(`
launches = []
def changing(c):
    launches.append(1)
    D["firstEnrollment"] = len(launches) > 1 and ${first}
    return directories(c)
result = [run(restarts=1, first=changing), len(got)]`);
  assert.deepEqual(second("True"), [["history", "evidence-invalid"], 1]);
  assert.deepEqual(second("False"), ["opened", 2]);
});

test("a leftover lock, a saved stop request and a store that can't be read each refuse, and only those", t => {
  const f = fixture(t), authority = path.join(f.root, "authority-v1"), requests = path.join(f.places.store, "stop-requests-v1");
  const blob = path.join(f.root, "captures-v1", `${f.pin.captureVersion}.json`);
  for (const lock of [path.join(authority, ".authority-lock"), path.join(f.root, "mount-policy-v1", ".approval-lock")]) {
    fs.mkdirSync(lock, { mode: 0o700 });
    assert.equal(f.run(), UNKNOWN, lock);
    assert.ok(fs.existsSync(lock), "never cleared");
    fs.rmdirSync(lock);
    assert.equal(f.run(), "opened");
  }
  fs.mkdirSync(requests, { mode: 0o700 });
  assert.equal(f.run(), "opened", "an empty request directory is fine");
  for (const name of ["request", "pending"]) {
    const file = path.join(requests, `${"a".repeat(64)}.${name}`);
    fs.writeFileSync(file, "partial");
    assert.equal(f.run(), UNKNOWN, name);
    fs.unlinkSync(file);
    assert.equal(f.run(), "opened");
  }
  for (const [file, bytes, code] of [[f.record, "{}", EVIDENCE], [f.record, Buffer.from([0xff]), EVIDENCE], [blob, "{}", UNKNOWN]]) {
    const saved = fs.readFileSync(file);
    fs.writeFileSync(file, bytes);
    assert.equal(f.run(), code, file);
    fs.writeFileSync(file, saved);
    assert.equal(f.run(), "opened");
  }
  fs.chmodSync(f.record, 0);
  assert.equal(f.run(), EVIDENCE, "no permission");
  fs.chmodSync(f.record, 0o600);
  fs.renameSync(authority, `${f.places.store}/gone`);
  assert.equal(f.run(), EVIDENCE, "missing");
  fs.renameSync(`${f.places.store}/gone`, authority);
  assert.equal(f.run(), "opened");
  assert.equal(f.authority.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(f.run(), EVIDENCE, "an ended session");
});

test("the mount must be the operator's approved one", t => {
  const f = fixture(t);
  f.shim(`state.observed = "/dev/other";`);
  assert.equal(f.run(), EVIDENCE, "the store isn't on the policy's mount");
  f.shim(`state.source = state.observed = "/dev/other";`);
  assert.equal(f.run(), EVIDENCE, "the policy changed since it was approved");
  f.shim();
  assert.equal(f.run({ plan: { ...f.plan, agentHome: f.places.scratch } }), UNAVAILABLE, "no policy for this plan");
  assert.equal(f.run(), "opened");
});

test("an earlier session's saved stop request must be confirmed by its receipt", t => {
  const f = fixture(t), storeParent = temporary(t, "earlier"), plan = { ...f.plan, storeParent };
  const old = enroll(plan, "earlier", { approved: true });
  const context = { projectId: "project", sessionId: "earlier", reviewRoundId: "round" };
  for (const name of ["stop-v1", "stop-requests-v1"]) fs.mkdirSync(path.join(storeParent, name), { mode: 0o700 });
  const name = sha256(JSON.stringify(context, Object.keys(context).sort()));
  const receipts = createStrictStopReceiptStore(path.join(storeParent, "stop-v1", name), context);
  receipts.registerGeneration(1);
  assert.equal(old.authority.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const receipt = { ...context, format: 1, generationSequence: 1, finalCaptureVersion: old.pin.captureVersion,
    bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[123]", sinceTicks: 100,
    outer: { pid: 40, startTime: "101" }, init: { pid: 41, startTime: "102" },
    members: [{ role: "init", pid: 41, startTime: "102" }, { role: "worker", pid: 42, startTime: "103" }],
    wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"],
    namespaceScanEmpty: true, provedAtBootNs: 987654321, stopKind: "finalization-graceful" };
  const bytes = Buffer.from(JSON.stringify({ format: 1, operation: "recordStopReceipt", receipt }));
  const pins = { ...context, generationSequence: 1, instanceId: receipts.readInstanceIdentity().instanceId, requestSha256: sha256(bytes) };
  const saved = changes => f.pins({ savedStop: { storeParent, pins: { ...pins, ...changes } } });
  assert.equal(retainProtectedStopRequest(plan, pins, bytes), "history-checked");
  assert.equal(f.run(saved()), UNKNOWN, "no receipt yet");
  receipts.recordStopReceipt(receipt);
  assert.equal(f.run(saved()), "opened");
  assert.equal(f.run(saved({ requestSha256: "0".repeat(64) })), UNKNOWN);
  assert.equal(f.run(saved({ generationSequence: 0 })), EVIDENCE);
  assert.equal(f.run(f.pins({ savedStop: { storeParent: f.places.store, pins } })), EVIDENCE, "not this session's own store");
  assert.equal(f.run(saved()), "opened");
});

test("a storage error or a lost answer is unknown, and a later good read doesn't clear it", t => {
  const f = fixture(t), good = fs.readFileSync(f.helper, "utf8");
  // Three runs in one launcher process: the faulty helper, the good one, and the
  // good one through a new adapter.
  const thrice = (fault, deadlines = "None") => {
    f.shim(fault);
    const answer = f.python(`
first = run(deadlines=${deadlines})
with open(D["helper"], "w") as file:
    file.write(${JSON.stringify(good)})
again = h["make_history"](lambda c: D["pins"], helper=D["helper"])
result = [first, run(), run(again)]`);
    assert.equal(f.run(), "opened", "a new process can't know, which is an open question");
    return answer.map(one => one === "opened" ? one : one.join(" "));
  };
  const syncFails = on => `const sync = fs.fsyncSync;
mock.method(fs, "fsyncSync", fd => {
  if (fs.readlinkSync("/proc/self/fd/" + fd) === ${JSON.stringify(on)}) throw Object.assign(Error("EIO"), { code: "EIO" });
  return sync(fd);
});`;
  const listFails = code => `const list = fs.readdirSync;
mock.method(fs, "readdirSync", (name, ...args) => {
  if (name.endsWith("authority-v1")) throw Object.assign(Error(), { code: "${code}" });
  return list(name, ...args);
});`;
  const sticky = [UNKNOWN, UNKNOWN, UNKNOWN];
  assert.deepEqual(thrice(syncFails(f.record)), sticky, "a failed sync of the record");
  assert.deepEqual(thrice(listFails("EIO")), sticky, "a failed read");
  assert.deepEqual(thrice(`if (step === "open") process.exit(1);`), sticky, "a crash once the store may be open");
  assert.deepEqual(thrice(`if (step === "open") process.stdout.write('"history-checked" ');`), sticky, "a malformed answer");
  assert.deepEqual(thrice(`if (step === "open") process.exitCode = 1;`), sticky, "a good answer from a failed process");
  assert.deepEqual(thrice(`if (step === "open") { setInterval(() => {}, 1000); await new Promise(() => {}); }`, `{"history": 6}`), sticky, "no answer in time");
  // The same faults before anything is written, or with a definite reason, leave nothing in doubt.
  assert.deepEqual(thrice(listFails("EACCES")), [EVIDENCE, "opened", "opened"]);
  assert.deepEqual(thrice(`if (step === "inspect") process.exit(1);`), ["history step-failed", "opened", "opened"]);
  assert.deepEqual(thrice(`state.source = state.observed = "/dev/other";`), [EVIDENCE, "opened", "opened"]);
  assert.deepEqual(thrice(""), ["opened", "opened", "opened"]);
});

test("Node runs only as the pinned file", t => {
  const f = fixture(t);
  assert.equal(f.run({ node: { ...f.data.node, sha256: "0".repeat(64) } }), EVIDENCE);
  assert.equal(f.run({ node: { ...f.data.node, allowSelfOwned: false } }), EVIDENCE);
  // The same file, with the same digest, where it must not be trusted.
  const earlier = temporary(t, "earlier"), context = { projectId: "project", sessionId: "earlier", reviewRoundId: "round" };
  const savedStop = { storeParent: earlier, pins: { ...context, generationSequence: 1, instanceId: "0".repeat(64), requestSha256: "0".repeat(64) } };
  for (const [dir, changes] of [...["store", "project", "scratch", "private"].map(name => [f.places[name], {}]), [earlier, f.pins({ savedStop })]]) {
    const copy = path.join(dir, "node");
    fs.copyFileSync(f.data.node.path, copy);
    fs.chmodSync(copy, 0o755);
    assert.equal(f.run({ ...changes, node: { ...f.data.node, path: copy } }), EVIDENCE, dir);
    fs.unlinkSync(copy);
  }
  assert.equal(f.run(f.pins({ savedStop })), UNKNOWN, "with the pinned Node, this one fails only on its missing receipt");
  assert.equal(f.run(), "opened");
  const source = fs.readFileSync(path.join(ROOT, "lib/strict-launcher-history.py"), "utf8");
  assert.doesNotMatch(source, /subprocess|own_pinned_child|environ|except BaseException/);
});

test("the real directories adapter feeds history, and history feeds the real readiness adapter", t => {
  const f = fixture(t), scratch = f.places.scratch, home = fs.mkdtempSync("/tmp/skh-"); // Their parents. A private path can be 50 bytes.
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // The console stand-in answers over the pipes of a real stage_generation.
  const answer = f.python(String.raw`
r = runpy.run_path("lib/strict-launcher-readiness.py")
stage = runpy.run_path("lib/strict-protected-generation.py")["stage_generation"]
make_directories = runpy.run_path("lib/strict-launcher-directories.py")["make_directories"]
PEER = """
import json, os, sys
role, shown, first, ask, answer = sys.argv[1], json.loads(sys.argv[2]), *map(int, sys.argv[4:7])
os.write(first, json.dumps(shown).encode()); os.close(first)
challenge = b""
while (part := os.read(ask, 64)):
    challenge += part
os.write(answer, json.dumps({"challenge": challenge.hex(), "state": shown}).encode()); os.close(answer)
sys.stdin.read()
"""
def real_preflight(c):
    c.publish({"schema": "strict-launcher-preflight/v1", "node": D["node"]})
    return ok(c)
def attempt(changes={}, copied=False):
    made = {}
    def console(c):
        selected = c.published("history")["selection"]
        state = {**{k: v for k, v in selected.items() if k != "authorityInstanceId"},
                 "protocolVersion": 2, "approvedVersion": None, "approvedCaptureVersion": None, **changes}
        shown = {**{k: state[k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live"}
        def start(*args):
            def launch(fds):
                fds = (fds,) if type(fds) is int else tuple(fds)
                def spawn():
                    child = subprocess.Popen([*args, *(map(str, fds) if len(args) > 2 else ())], stdin=subprocess.PIPE, pass_fds=fds, env={})
                    pids.append(child.pid)
                    return child
                return c.own_child(spawn, subprocess.Popen.kill, lambda p: p.poll() is not None)
            return launch
        enrollment = c.published("history")["enrollment"]
        generation = c.own(lambda: stage(enrollment, start("/bin/sleep", "30"), start("/usr/bin/python3", "-I", "-S", "-c", PEER, "console", json.dumps(shown)),
            reconcile_history=lambda e: e is enrollment, refresh=True, launch_check=True), lambda g: g.close_reports() is None)
        made.update(state=state, generation=generation, authority=generation.authority)
        return ok(c)
    def select(c):
        history = c.published("history")
        return {"enrollment": dict(history["enrollment"]) if copied else history["enrollment"], "selection": history["selection"], **made}
    def listener(c):
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    real = make_directories(store_parent=D["plan"]["storeParent"], project=D["plan"]["project"],
                            scratch_parent=${JSON.stringify(scratch)}, private_parent=${JSON.stringify(home)})
    result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "preflight": real_preflight, "directories": real,
        "history": adapter, "console": console, "readiness": r["make_adapter"](select, noninteractive=True), "listener": listener})
    return [result[k] for k in ("phase", "code", "cleanup")]
result = [attempt(), attempt({"revision": 1}), attempt(copied=True), attempt()]
`);
  const accepted = ["listener", "prerequisite-unavailable", "stopped"], refused = ["readiness", "evidence-invalid", "stopped"];
  assert.deepEqual(answer, [accepted, refused, refused, accepted]);
});
