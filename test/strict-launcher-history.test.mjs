// #75: the unattached history phase adapter, run by the launcher's test seam with
// stand-ins for every other phase. The stores are real and on ext4. Only the
// operator's mount policy and the mount table are synthetic, in this process and
// in the helper. Strict stays unverified.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHumanAuthorityStore, openHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { retainProtectedStopRequest } from "../lib/strict-protected-history.mjs";
import { createStrictStopReceiptStore } from "../lib/strict-stop-receipt-store.mjs";
import { openLauncherEnrollment } from "../lib/strict-launcher-enrollment.mjs";
import { lockName } from "./fixtures/strict-launcher-enrollment.mjs";
import { ROOT, enroll, fixture, key, sha256, temporary, test } from "./fixtures/strict-launcher-history.mjs";

const EVIDENCE = "history evidence-invalid", UNAVAILABLE = "history prerequisite-unavailable";
const UNKNOWN = "history store-outcome-unknown";

test("history reopens an enrolled approved fill and publishes exactly what was checked", t => {
  const f = fixture(t);
  const { root, pin } = f;
  const before = fs.readFileSync(f.record);
  const result = f.python(`run(restarts=1); result = {"got": got, "proofs": proofs, "same": got[0]["selection"] is not D["pins"]["selection"]}`);
  const leases = result.got.map(one => { const { launchId, ...lease } = one.lease; one.lease = lease; return launchId; });
  assert.ok(leases.every(id => /^[a-f0-9]{64}$/.test(id)) && leases[0] !== leases[1], "a restart takes a new lease");
  const captures = path.join(root, "captures-v1");
  const published = { schema: "strict-launcher-history/v1", enrollment: { authorityInstanceId: pin.authorityInstanceId,
    authorityDirectory: path.join(root, "authority-v1"), captureDirectory: captures,
    expectedContext: { projectId: "project", sessionId: "session" } }, selection: pin, projectIdentity: f.data.pins.projectIdentity, captures,
    enrollmentIndex: f.places.index, holdsLease: "callable", lease: { selection: pin, projectIdentity: f.data.pins.projectIdentity, storeParent: f.places.store, savedStop: null } };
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
    "another revision": selection({ revision: 2 }),
    "another phase": selection({ phase: "skeleton" }),
    "another review": selection({ reviewVersion: zero }),
    "another capture": selection({ captureVersion: zero }),
    "a boolean revision": selection({ revision: false }),
    "a text revision": selection({ revision: "0" }),
    "an extra field": selection({ authorityDirectory: f.root }),
    "a missing project identity": f.pins({ projectIdentity: null }),
    "a project identity without its path": f.pins({ projectIdentity: f.data.identity }),
    "no enrollment index": { pins: { selection: f.pin, projectIdentity: f.data.pins.projectIdentity } },
    "a caller's saved stop": f.pins({ savedStop: null }),
    "an index inside the store": f.pins({ enrollmentIndex: path.join(f.places.store, "index") }),
    "a relative index": f.pins({ enrollmentIndex: "index" }),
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
  const { authorityInstanceId, ...pin } = f.pin;
  const state = { ...pin, phase: "skeleton", revision: 0, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null };
  const again = createHumanAuthorityStore(other, { state, policy: JSON.parse(first).policy },
    { captureStore: f.captures, observeUnderLock: () => f.capture, keyBytes: () => key });
  assert.equal(again.verifyAndCommit({ action: "approve", requestId: "approve", code: deriveHumanCode(state, "approve", key) }).kind, "committed");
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
    // The first is found by reading. The second only once the lease is taken, so that one stays open.
    assert.equal(f.index.read().status, lock.startsWith(authority) ? "closed" : "open");
    f.settle();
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
    f.settle();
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

test("a session whose codes are used up refuses an approval by reading alone, whichever cap it reached", t => {
  const miss = f => assert.equal(f.authority.verifyAndCommit({ action: "approve", requestId: "last", code: "00000000" }).kind, "mismatch");
  const again = f => assert.equal(f.authority.recapture({ requestId: "last" }).changed, false);
  for (const [cap, last] of [["roundMismatchCap", miss], ["sessionMismatchCap", miss], ["commandCap", again], ["authorityCap", again]]) {
    const f = fixture(t, { approved: false, caps: { [cap]: 1 } }), steps = path.join(f.places.tools, "steps");
    assert.equal(f.run(), "opened", `${cap}: one is left`);
    last(f);
    f.shim(`fs.appendFileSync(${JSON.stringify(steps)}, step + " ");`);
    const before = [f.data.record, f.record].map(file => fs.readFileSync(file, "utf8"));
    assert.equal(f.run(), UNAVAILABLE, cap);
    assert.equal(fs.readFileSync(steps, "utf8"), "inspect ", "refused before it takes the lease");
    assert.deepEqual([f.data.record, f.record].map(file => fs.readFileSync(file, "utf8")), before);
  }
});

test("used-up codes hide no doubt, and nothing else is called used up", t => {
  const f = fixture(t, { approved: false, caps: { roundMismatchCap: 1 } }), authority = path.join(f.root, "authority-v1");
  f.authority.verifyAndCommit({ action: "approve", requestId: "last", code: "00000000" });
  const lock = path.join(authority, ".authority-lock"), requests = path.join(f.places.store, "stop-requests-v1");
  for (const [dir, inside] of [[lock], [requests, "a.request"]]) {
    fs.mkdirSync(dir, { mode: 0o700 });
    if (inside) fs.writeFileSync(path.join(dir, inside), "partial");
    assert.equal(f.run(), UNKNOWN, dir);
    fs.rmSync(dir, { recursive: true });
  }
  f.shim(`const list = fs.readdirSync;
mock.method(fs, "readdirSync", (name, ...args) => {
  if (name.endsWith("authority-v1")) throw Object.assign(Error(), { code: "EIO" });
  return list(name, ...args);
});`);
  assert.equal(f.run(), UNKNOWN, "a failed read");
  f.shim();
  assert.equal(f.run(f.pins({ selection: { ...f.pin, revision: 1 } })), EVIDENCE, "another selection");
  const saved = fs.readFileSync(f.record, "utf8"), changed = JSON.parse(saved);
  changed.current.roundMismatchCount = 0;
  fs.writeFileSync(f.record, JSON.stringify(changed) + "\n");
  assert.equal(f.run(), EVIDENCE, "a count that its own commands contradict");
  fs.writeFileSync(f.record, saved);
  const lease = f.index.take({ selection: f.pin, projectIdentity: f.data.pins.projectIdentity, storeParent: f.places.store });
  assert.equal(f.run(), EVIDENCE, "an open record");
  assert.equal(f.index.close(lease, f.pin), true);
  assert.equal(f.run(), UNAVAILABLE, "the control");
  // An approved history whose record still says skeleton.
  const moved = fixture(t, { approved: false }), { authorityInstanceId, ...state } = moved.pin;
  const code = deriveHumanCode({ ...state, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null }, "approve", key);
  assert.equal(moved.authority.verifyAndCommit({ action: "approve", requestId: "approve", code }).kind, "committed");
  assert.equal(moved.run(moved.pins({ selection: { ...moved.pin, phase: "fill", revision: 1 } })), EVIDENCE);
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
  const ended = changes => f.reenroll({ selection: old.pin, storeParent, stopPins: { ...pins, ...changes } });
  assert.equal(retainProtectedStopRequest(plan, pins, bytes), "history-checked");
  ended();
  assert.equal(f.run(), UNKNOWN, "no receipt yet");
  assert.equal(f.run(), EVIDENCE, "and the record stays open");
  receipts.recordStopReceipt(receipt);
  ended();
  assert.equal(f.run(), "opened");
  ended({ requestSha256: "0".repeat(64) });
  assert.equal(f.run(), UNKNOWN);
  ended();
  assert.equal(f.run(), "opened");
});

test("a storage error or a lost answer is unknown, and stays so for the next launch once the lease was taken", t => {
  const f = fixture(t), good = fs.readFileSync(f.helper, "utf8");
  // Three runs in one launcher process: the faulty helper, the good one, and the
  // good one through a new adapter.
  const thrice = (fault, deadlines = "None", undo = () => {}) => {
    f.shim(fault);
    const answer = f.python(`
first = run(deadlines=${deadlines})
with open(D["helper"], "w") as file:
    file.write(${JSON.stringify(good)})
again = h["make_history"](lambda c: D["pins"], helper=D["helper"])
result = [first, run(), run(again)]`);
    undo();
    // A new process knows only what the record says.
    const { status } = f.index.read();
    assert.equal(f.run(), status === "open" ? EVIDENCE : "opened");
    f.settle();
    assert.equal(f.run(), "opened");
    return [...answer.map(one => one === "opened" ? one : one.join(" ")), status];
  };
  const syncFails = (on, once = false) => `const sync = fs.fsyncSync; let failed = 0;
mock.method(fs, "fsyncSync", fd => {
  if (!(${once} && failed) && fs.readlinkSync("/proc/self/fd/" + fd) === ${JSON.stringify(on)} && ++failed) throw Object.assign(Error("EIO"), { code: "EIO" });
  return sync(fd);
});`;
  const listFails = code => `const list = fs.readdirSync;
mock.method(fs, "readdirSync", (name, ...args) => {
  if (name.endsWith("authority-v1")) throw Object.assign(Error(), { code: "${code}" });
  return list(name, ...args);
});`;
  const sticky = [UNKNOWN, UNKNOWN, UNKNOWN, "open"], untaken = [UNKNOWN, UNKNOWN, UNKNOWN, "closed"];
  assert.deepEqual(thrice(syncFails(f.record)), sticky, "a failed sync of the record");
  assert.deepEqual(thrice(syncFails(f.record, true)), sticky, "one that only fails the first time");
  const approvalLock = path.join(f.root, "mount-policy-v1", ".approval-lock");
  assert.deepEqual(thrice(`const rename = fs.renameSync;
mock.method(fs, "renameSync", (from, to) => { rename(from, to); if (to.startsWith(${JSON.stringify(f.places.index)})) fs.mkdirSync(${JSON.stringify(approvalLock)}); });`,
    "None", () => fs.rmdirSync(approvalLock)), sticky, "a history that changes once the lease is taken");
  assert.deepEqual(thrice(listFails("EIO")), untaken, "a failed read");
  assert.deepEqual(thrice(`if (step === "open") process.exit(1);`), untaken, "a crash before the lease");
  assert.deepEqual(thrice(`if (step === "open") process.stdout.write('"history-checked" ');`), sticky, "a malformed answer");
  assert.deepEqual(thrice(`if (step === "open") process.exitCode = 1;`), sticky, "a good answer from a failed process");
  assert.ok([0, 1].includes(f.pin.revision), "Python calls only these two equal to a boolean");
  assert.deepEqual(thrice(`if (step === "open") {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (text, ...rest) => write(String(text).replace(/"revision":[01](?=[,}])/, '"revision":${f.pin.revision === 1}'), ...rest);
}`), sticky, "a lease whose revision is a boolean");
  assert.deepEqual(thrice(`if (step === "open") { setInterval(() => {}, 1000); await new Promise(() => {}); }`, `{"history": 6}`), untaken, "no answer in time");
  // The mount's approval has to change, so "open" gives the lease back. Here that fails.
  const approvalChanged = `state.source = state.observed = "/dev/other";`;
  const closeFails = thrown => `${approvalChanged}
const rename = fs.renameSync; let writes = 0;
mock.method(fs, "renameSync", (from, to) => {
  if (to.startsWith(${JSON.stringify(f.places.index)}) && ++writes === 2) throw ${thrown};
  return rename(from, to);
});`;
  const unlock = () => fs.rmSync(path.join(f.places.index, lockName("project")), { recursive: true, force: true });
  for (const thrown of [`Object.assign(Error(), { code: "EIO" })`, `Error("approval-change-required")`]) {
    assert.deepEqual(thrice(closeFails(thrown), "None", unlock), sticky, thrown);
  }
  // The same faults before anything is written, or with a definite reason, leave nothing in doubt.
  assert.deepEqual(thrice(listFails("EACCES")), [EVIDENCE, "opened", "opened", "closed"]);
  assert.deepEqual(thrice(`if (step === "inspect") process.exit(1);`), ["history step-failed", "opened", "opened", "closed"]);
  assert.deepEqual(thrice(approvalChanged), [EVIDENCE, "opened", "opened", "closed"]);
  assert.deepEqual(thrice(""), ["opened", "opened", "opened", "closed"]);
});

test("Node runs only as the pinned file", t => {
  const f = fixture(t);
  assert.equal(f.run({ node: { ...f.data.node, sha256: "0".repeat(64) } }), EVIDENCE);
  assert.equal(f.run({ node: { ...f.data.node, allowSelfOwned: false } }), EVIDENCE);
  // The same file, with the same digest, where it must not be trusted.
  const earlier = temporary(t, "earlier"), context = { projectId: "project", sessionId: "earlier", reviewRoundId: "round" };
  const stopPins = { ...context, generationSequence: 1, instanceId: "0".repeat(64), requestSha256: "0".repeat(64) };
  f.reenroll({ selection: { ...f.pin, sessionId: "earlier" }, storeParent: earlier, stopPins });
  for (const dir of [...["store", "project", "scratch", "private", "index"].map(name => f.places[name]), earlier]) {
    const copy = path.join(dir, "node");
    fs.copyFileSync(f.data.node.path, copy);
    fs.chmodSync(copy, 0o755);
    assert.equal(f.run({ node: { ...f.data.node, path: copy } }), EVIDENCE, dir);
    fs.unlinkSync(copy);
  }
  assert.equal(f.run(), UNKNOWN, "with the pinned Node, this one fails only on its missing receipt");
  f.reenroll();
  assert.equal(f.run(), "opened");
  const source = fs.readFileSync(path.join(ROOT, "lib/strict-launcher-history.py"), "utf8");
  assert.doesNotMatch(source, /subprocess|own_pinned_child|environ|except BaseException/);
});

test("the project's record is open while a launch may write, and a second launcher refuses", t => {
  const f = fixture(t);
  const other = JSON.stringify(`${f.prelude}\nprint(json.dumps(run()))`);
  assert.deepEqual(f.python(String.raw`
seen = []
def authority(c):
    held = c.published("history")["lease"]
    child = subprocess.run(["/usr/bin/python3", "-I", "-S", "-B", "-c", ${other}], input=json.dumps(D), capture_output=True, text=True, env={}, timeout=30)
    now = record()
    seen.append([now["status"], now["launchId"] == held["launchId"], json.loads(child.stdout)])
    got.append(1)
    return ok(c)
result = [run(), list(seen), record()["status"], run()]`), ["opened", [["open", true, ["history", "evidence-invalid"]]], "closed", "opened"]);
});

test("of two launchers at once, exactly one opens, and the record ends closed", t => {
  const f = fixture(t), { tools } = f.places;
  // Both helpers have passed "inspect" before either may go on with "open".
  f.shim(`if (step === "open") {
  fs.writeFileSync(${JSON.stringify(tools)} + "/ready-" + process.pid, "");
  const until = Date.now() + 10_000;
  while (fs.readdirSync(${JSON.stringify(tools)}).filter(name => name.startsWith("ready-")).length < 2 && Date.now() < until);
}`);
  const one = JSON.stringify(`${f.prelude}
def authority(c):
    got.append(1)
    until = time.monotonic() + 20
    while not os.path.exists(D["done"]) and time.monotonic() < until:
        time.sleep(0.02)
    return ok(c)
print(json.dumps(run()))`);
  for (let round = 0; round < 3; round++) {
    const [answers, status] = f.python(String.raw`
D["done"] = os.path.join(${JSON.stringify(tools)}, "done")
children = [subprocess.Popen(["/usr/bin/python3", "-I", "-S", "-B", "-c", ${one}], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={}) for _ in range(2)]
for child in children:
    child.stdin.write(json.dumps(D)); child.stdin.close()
until = time.monotonic() + 15
while all(child.poll() is None for child in children) and time.monotonic() < until:
    time.sleep(0.02)
open(D["done"], "w").close()  # The winner holds the lease until the other has refused.
result = [[json.loads(child.stdout.read()) for child in children], record()["status"]]
for child in children:
    child.wait()`);
    const loser = answers.filter(answer => answer !== "opened");
    assert.equal(loser.length, 1, JSON.stringify(answers));
    assert.ok([EVIDENCE, UNAVAILABLE].includes(loser[0].join(" ")), loser[0].join(" "));
    assert.equal(status, "closed");
    for (const name of fs.readdirSync(tools)) if (name === "done" || name.startsWith("ready-")) fs.unlinkSync(path.join(tools, name));
  }
});

test("the lease is closed only after a proven and certain end", t => {
  const f = fixture(t), { authorityInstanceId, ...state } = f.pin;
  const reshape = deriveHumanCode({ ...state, protocolVersion: 2, approvedVersion: state.reviewVersion,
    approvedCaptureVersion: state.captureVersion }, "reshape", key);
  const ends = body => {
    const found = f.python(String.raw`
def authority(c):
    ${body}
result = run()
result = [result, record()["status"], subprocess.run(["/usr/bin/pgrep", "-P", str(os.getpid())], capture_output=True, text=True).stdout]`);
    const next = f.run();
    f.settle();
    assert.equal(next, found[1] === "open" ? EVIDENCE : "opened");
    return found;
  };
  const refuse = code => `return {"phase": c.phase, "ok": False, "code": "${code}"}`;
  assert.deepEqual(ends(refuse("evidence-invalid")), [["authority", "evidence-invalid"], "closed", ""], "a failed startup");
  assert.deepEqual(ends(`c.published("history")["selection"]["revision"] = 7
    c.published("history")["lease"]["selection"]["revision"] = 7
    ${refuse("evidence-invalid")}`), [["authority", "evidence-invalid"], "closed", ""], "a later phase that changes what it was given");
  assert.deepEqual(ends(refuse("store-outcome-unknown")), [["authority", "store-outcome-unknown"], "open", ""], "an uncertain write");
  assert.deepEqual(ends(`c.own_child(lambda: subprocess.Popen(["/bin/true"]), lambda p: None, lambda p: None if p.poll() is not None else False)
    ${refuse("evidence-invalid")}`), [["authority", "evidence-invalid"], "open", ""], "an unproven exit");
  const good = fs.readFileSync(f.helper, "utf8"), hangs = `if (step === "close") { setInterval(() => {}, 1000); await new Promise(() => {}); }`;
  for (const [name, fault] of [["a crash", `if (step === "close") process.exit(1);`],
    ["a false answer", `if (step === "close") { process.stdout.write('"history-refused"'); process.exit(0); }`],
    ["no answer", hangs], ["no answer within the launcher's own limit", hangs]]) {
    f.shim(fault);
    assert.deepEqual(ends(`h["make_history"].__globals__["${name.endsWith("limit") ? "_LAUNCHER_SECONDS" : "_RELEASE_SECONDS"}"] = ${hangs === fault ? 1 : 8.5}
    ${refuse("evidence-invalid")}`), [["authority", "evidence-invalid"], "open", ""], name);
  }
  fs.writeFileSync(f.helper, good);
  // The history moved on and nobody told this phase, so it can't vouch for the new state.
  assert.equal(f.authority.verifyAndCommit({ action: "reshape", requestId: "reshape", code: "00000000" }).kind, "mismatch");
  assert.equal(f.run(), "opened", "a counted wrong code is no other selection");
  const advance = JSON.stringify(path.join(f.places.tools, "advance")), record = JSON.stringify(f.record);
  const before = fs.readFileSync(f.record);
  const later = openHumanAuthorityStore(path.dirname(f.record), { projectId: "project", sessionId: "session" },  // Each round needs a new key.
    { captureStore: f.captures, observeUnderLock: () => f.capture, keyBytes: () => Buffer.alloc(32, 8) });
  assert.equal(later.verifyAndCommit({ action: "reshape", requestId: "reshape-2", code: reshape }).kind, "committed");
  fs.writeFileSync(path.join(f.places.tools, "advance"), fs.readFileSync(f.record));
  fs.writeFileSync(f.record, before);
  const moved = f.python(String.raw`
def authority(c):
    with open(${advance}, "rb") as source, open(${record}, "wb") as file:
        file.write(source.read())
    ${refuse("evidence-invalid")}
result = [run(), record()["status"]]`);
  assert.deepEqual(moved, [["authority", "evidence-invalid"], "open"]);
});

test("the close's helper is owned before any signal, and without proof of its exit nothing older is released", t => {
  const f = fixture(t);
  const found = f.python(String.raw`
import signal
E = h["_run_pinned_helper"].__globals__
spawn, controls = E["spawn_open_pinned"], E["_make_group_controls"]
older, helpers = [], []
def first(c):
    c.own(lambda: "older", lambda _: older.append("released") or True)
    return directories(c)
def alarm():
    os.kill(os.getpid(), signal.SIGALRM)  # The launcher's own deadline for the release.
def spawning(before):
    def spawned(*args, **options):
        if before:
            alarm()
        helpers.append(spawn(*args, **options))
        if not before:
            alarm()
        return helpers[-1]
    return spawned
def nameless(*args, **options):
    helpers.append(spawn(*args, **options))
    raise RuntimeError("after the spawn")  # So its caller never gets the handle.
def false_exit():
    stop, exited = controls()
    return stop, lambda process: False
def alarmed_exit(proven):
    """The launcher's deadline comes while finish() has signals blocked, and waits there."""
    def made():
        stop, exited = controls()
        def checked(process):
            if signal.SIGALRM in signal.pthread_sigmask(signal.SIG_BLOCK, []):  # Only in finish().
                alarm()
            return exited(process) if proven else False
        return stop, checked
    return made
def check_with(made):
    def change(c):
        E.update(_make_group_controls=made)
        c.published("history")["holdsLease"]()
    return change
def case(name, change):
    """What the launcher says, whether the older resource went, the record, and live helpers."""
    global authority
    settle(); older.clear(); helpers.clear()
    def authority(c):  # The history phase is done, so only the later helpers see the change.
        change(c)
        return {"phase": c.phase, "ok": False, "code": "evidence-invalid"}
    try:
        result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "preflight": preflight, "directories": first,
            "history": adapter, "authority": authority})
    finally:
        E["spawn_open_pinned"], E["_make_group_controls"] = spawn, controls
    def running(process):
        try:
            return os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None
        except ChildProcessError:
            return False  # Reaped, so it was proven gone.
    live = [p.pid for p in helpers if running(p)]
    for pid in live:  # Only so the test leaves nothing behind.
        os.kill(pid, signal.SIGKILL)
    return [result["cleanup"], list(older), record()["status"], live]
result = {
    "an alarm just before the spawn": case("before", lambda c: E.update(spawn_open_pinned=spawning(True))),
    "an alarm just after the spawn": case("after", lambda c: E.update(spawn_open_pinned=spawning(False))),
    "a stop that leaves exited false": case("false", lambda c: E.update(_make_group_controls=false_exit)),
    "a lease check whose helper isn't proven gone": case("check", lambda c: (E.update(_make_group_controls=false_exit),
        c.published("history")["holdsLease"](), E.update(_make_group_controls=controls))),
    "a start that fails after the spawn": case("nameless", lambda c: E.update(spawn_open_pinned=nameless)),
    "an alarm during a check whose helper isn't proven gone": case("alarm-false", check_with(alarmed_exit(False))),
    "an alarm during a check whose helper is proven gone": case("alarm-proven", check_with(alarmed_exit(True))),
    "the control": case("control", lambda c: None),
}`);
  const nameless = found["a start that fails after the spawn"].pop();
  assert.equal(nameless.length, 1, "this helper was still alive, and the launcher couldn't know");
  const unproven = ["unproven", [], "open", []];
  assert.deepEqual(found, { "an alarm just before the spawn": unproven, "an alarm just after the spawn": unproven,
    "a stop that leaves exited false": ["unproven", [], found["a stop that leaves exited false"][2], []],
    "a lease check whose helper isn't proven gone": unproven,
    "a start that fails after the spawn": ["unproven", [], "open"],
    "an alarm during a check whose helper isn't proven gone": unproven,
    // The record stays open, because the check was interrupted. But nothing of it is left.
    "an alarm during a check whose helper is proven gone": ["retained", ["released"], "open", []],
    "the control": ["stopped", ["released"], "closed", []] });
});

test("only a closed record gives a lease, and a busy or leftover lock refuses without touching it", t => {
  const f = fixture(t), { index } = f.places, lock = path.join(index, lockName("project"));
  fs.mkdirSync(lock, { mode: 0o700 });
  assert.equal(f.run(), UNAVAILABLE, "a lock");
  assert.equal(f.run(), UNAVAILABLE, "still there, and never cleared");
  fs.rmdirSync(lock);
  assert.equal(f.run(), "opened", "nothing was written");
  fs.writeFileSync(f.data.record, "{}");
  assert.equal(f.run(), EVIDENCE, "unreadable");
  fs.unlinkSync(f.data.record);
  assert.equal(f.run(), UNAVAILABLE, "not enrolled");
  openLauncherEnrollment(index, "project").beginEnrollment({ sessionId: "session", projectIdentity: f.data.pins.projectIdentity,
    storeParent: f.places.store, predecessor: null });
  assert.equal(f.run(), EVIDENCE, "enrolling");
  f.reenroll();
  const lease = f.index.take({ selection: f.pin, projectIdentity: f.data.pins.projectIdentity, storeParent: f.places.store });
  const marker = path.join(f.places.tools, "open-ran");
  f.shim(`if (step === "open") fs.writeFileSync(${JSON.stringify(marker)}, "");`);
  assert.equal(f.run(), EVIDENCE, "open");
  const locked = path.join(f.root, "authority-v1", ".authority-lock");
  fs.mkdirSync(locked, { mode: 0o700 });
  assert.equal(f.run(), EVIDENCE, "open, while its launcher is using the history");
  fs.rmdirSync(locked);
  assert.ok(!fs.existsSync(marker), "found by reading alone");
  assert.equal(f.index.close(lease, f.pin), true);
  assert.equal(f.run(), "opened");
  assert.ok(fs.existsSync(marker));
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
                 "protocolVersion": 2, "approvedVersion": selected["reviewVersion"], "approvedCaptureVersion": selected["captureVersion"], **changes}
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
        # The production selectors must accept what this phase really publishes.
        selectors = runpy.run_path("lib/strict-launcher-selectors.py")
        assert selectors["_history"](c, history["selection"]["phase"]) is history
        return {"enrollment": dict(history["enrollment"]) if copied else history["enrollment"], "selection": history["selection"], **made}
    def listener(c):
        return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
    real = make_directories(store_parent=D["plan"]["storeParent"], project=D["plan"]["project"],
                            scratch_parent=${JSON.stringify(scratch)}, private_parent=${JSON.stringify(home)})
    result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "preflight": real_preflight, "directories": real,
        "history": adapter, "console": console, "readiness": r["make_adapter"](select, noninteractive=True), "listener": listener})
    return [result[k] for k in ("phase", "code", "cleanup")]
result = [attempt(), attempt({"revision": 2}), attempt(copied=True), attempt()]
`);
  const accepted = ["listener", "prerequisite-unavailable", "stopped"], refused = ["readiness", "evidence-invalid", "stopped"];
  assert.deepEqual(answer, [accepted, refused, refused, accepted]);
});
