import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../lib/strict-completion-content.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY as policy } from "../lib/strict-enumeration.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createStrictOutputManifest } from "../lib/strict-output-manifest.mjs";
import { createStrictOutputStore } from "../lib/strict-output-store.mjs";
import { enrollStrictProtectedPublicationStore } from "../lib/strict-protected-publication.mjs";
import { strictPublishRequestId } from "../lib/strict-publish-request.mjs";
import { createStrictStopReceiptStore, STOP_RECEIPT_FORMAT } from "../lib/strict-stop-receipt-store.mjs";

const HELPER = fileURLToPath(new URL("../lib/strict-launcher-publish-helper.mjs", import.meta.url));
const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const BASE = { projectId: "publish-example", sessionId: "session-1", reviewRoundId: "round-1" };
const context = BASE;
// Test-only preload: SIGKILL the helper at its Nth rename, before or after it lands.
const KILL = `import fs from "node:fs"; const rename = fs.renameSync; let n = 0;
const at = Number(process.env.KILL_AT), after = process.env.KILL_AFTER === "1";
fs.renameSync = (...args) => { n++; if (n === at && !after) process.kill(process.pid, "SIGKILL");
  rename(...args); if (n === at && after) process.kill(process.pid, "SIGKILL"); };
process.on("exit", () => { if (process.env.COUNT) fs.writeFileSync(process.env.COUNT, String(n)); });`;

function run(request, env = {}) {
  const args = env.KILL_AT || env.COUNT ? ["--import", `data:text/javascript,${encodeURIComponent(KILL)}`, HELPER] : [HELPER];
  const result = spawnSync(process.execPath, args, {
    input: typeof request === "string" ? request : JSON.stringify(request), encoding: "utf8", env, timeout: 30_000,
  });
  return { ...result, reply: result.status === 0 ? JSON.parse(result.stdout) : null };
}

/** The request with these changes, under its own correct id. */
const named = (request, changes = {}) => {
  const changed = { ...request, ...changes };
  return { ...changed, requestId: strictPublishRequestId(changed) };
};

/** One approved round, filled once (or twice, for an intermediate capture), admissions revoked, and a finalization receipt for generation 1. */
function fixture(t, { finalize = true, sessionId = BASE.sessionId, result = 2, twice = false } = {}) {
  const context = { ...BASE, sessionId };
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-publish-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = name => path.join(root, name);
  const stage = dir("stage");
  fs.mkdirSync(stage);
  const file = path.join(stage, "file.js");
  const capture = () => {
    const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { return captureStrictManifest(fd, [{ path: "file.js", mode: "fenced" }]); } finally { fs.closeSync(fd); }
  };
  const todo = "throw Error('SKEL_TODO');";
  const body = (work, second = "return 1;") => `// SKEL[1] body\n${work}\n// /SKEL[1]\n`
    + (twice ? `// SKEL[2] more\n${second}\n// /SKEL[2]\n` : "");
  fs.writeFileSync(file, body(todo, todo));
  const captures = createCaptureStore(dir("captures"));
  const approved = captures.put(capture());
  const state = { ...context, protocolVersion: 2, phase: "skeleton", revision: 0, reviewVersion: approved.shapeVersion,
    captureVersion: approved.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const writer = createHumanAuthorityStore(dir("authority"), { state, policy: {
    policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10,
  } }, { captureStore: captures, observeUnderLock: capture, keyBytes: () => Buffer.alloc(32, 7) });
  const key = JSON.parse(fs.readFileSync(path.join(dir("authority"), "human-authority.json"), "utf8")).epochs.at(-1).keyHex;
  assert.equal(writer.verifyAndCommit({ requestId: "approve", action: "approve",
    code: deriveHumanCode(state, "approve", Buffer.from(key, "hex")) }).kind, "committed");
  // Two possible captures after the first fill. Only the first is in the chain.
  const [middle, otherMiddle] = !twice ? [] : [result, 7].map(value => {
    fs.writeFileSync(file, body(`return ${value};`, todo));
    return captures.put(capture()).captureVersion;
  });
  fs.writeFileSync(file, body(`return ${result};`));
  const final = captures.put(validateStrictCaptureWithoutPlaceholders(capture()));
  if (finalize) assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const stops = createStrictStopReceiptStore(dir("stop"), context);
  stops.registerGeneration(1);
  if (finalize) {
  const init = { pid: 1002, startTime: "12346" };
  stops.recordStopReceipt({ format: STOP_RECEIPT_FORMAT, ...context, generationSequence: 1,
    finalCaptureVersion: final.captureVersion, bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[4026531836]",
    sinceTicks: 100, outer: { pid: 1001, startTime: "12345" }, init, members: [{ role: "init", ...init }, { role: "worker", pid: 1003, startTime: "12347" }],
    wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"], namespaceScanEmpty: true,
    provedAtBootNs: 987654322, stopKind: "finalization-graceful" });
  }
  createStrictOutputStore(dir("output"));
  enrollStrictProtectedPublicationStore(dir("publication"), { projectId: context.projectId, outputDirectory: dir("output"),
    lookupEnrollment: () => ({ authorityDirectory: dir("authority"), captureDirectory: dir("captures") }) });
  const request = named({ step: "publish", authorityDirectory: dir("authority"), captureDirectory: dir("captures"),
    stopDirectory: dir("stop"), outputDirectory: dir("output"), publicationDirectory: dir("publication"),
    context: { ...context }, generationSequence: 1, captureChain: [approved.captureVersion, ...(twice ? [middle] : []), final.captureVersion],
    fills: [{ path: "file.js", fenceId: "1" }, ...(twice ? [{ path: "file.js", fenceId: "2" }] : [])],
    coveragePolicyVersion: policy, publicationId: "pub-1" });
  const outputVersion = createStrictOutputManifest(final, policy).outputVersion;
  const published = { published: { projectId: context.projectId, publicationId: "pub-1", sequence: 1, outputVersion }, previous: null };
  const snapshot = () => ["authority/human-authority.json", "publication/publication-journal", "publication/current.json"]
    .map(name => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name)).toString("hex") : null);
  // Another final capture of the same session, as a later fill would leave.
  const finalWith = result => {
    fs.writeFileSync(file, body(`return ${result};`));
    return captures.put(validateStrictCaptureWithoutPlaceholders(capture())).captureVersion;
  };
  return { root, dir, request, published, outputVersion, snapshot, file, finalWith, otherMiddle };
}

linux("publishes once, and an exact retry after completion returns the same result without writing", t => {
  const f = fixture(t);
  assert.deepEqual(run(f.request).reply, f.published);
  const after = f.snapshot();
  assert.equal(fs.readFileSync(path.join(f.dir("output"), f.outputVersion, "file.js"), "utf8"), fs.readFileSync(f.file, "utf8"));
  const current = () => JSON.parse(fs.readFileSync(path.join(f.dir("publication"), "current.json"), "utf8"));
  assert.equal(current().sequence, 1);
  // The stop store is no longer needed: the authority and journal answer the exact retry.
  fs.rmSync(f.dir("stop"), { recursive: true });
  assert.deepEqual(run(f.request).reply, f.published);
  assert.deepEqual(f.snapshot(), after);
  assert.equal(current().sequence, 1, "a retry after completion never advances twice");
});

linux("after a publication, a changed input is refused under the old id and under its own", t => {
  const f = fixture(t, { twice: true });
  assert.deepEqual(run(f.request).reply, f.published);
  /** Every file of every store that is still there. */
  const stores = () => ["authority", "captures", "stop", "output", "publication"].filter(name => fs.existsSync(f.dir(name)))
    .flatMap(name => fs.readdirSync(f.dir(name), { recursive: true, withFileTypes: true }).map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(f.root, file), entry.isFile() ? fs.readFileSync(file, "hex") : null];
    })).sort(([a], [b]) => a < b ? -1 : 1);
  const [approved, middle, final] = f.request.captureChain, [one, two] = f.request.fills;
  assert.notEqual(f.otherMiddle, middle);
  const changes = {
    generation: { generationSequence: 2 },
    "another fill": { fills: [{ path: "another.js", fenceId: "999" }, two] },
    "fill order": { fills: [two, one] },
    "intermediate capture": { captureChain: [approved, f.otherMiddle, final] },
    publication: { publicationId: "pub-2" },
  };
  for (const receipt of ["with the stop receipt", "without it"]) {
    if (receipt === "without it") fs.rmSync(f.dir("stop"), { recursive: true });
    const before = stores();
    for (const [name, change] of Object.entries(changes)) {
      assert.equal(run({ ...f.request, ...change }).reply, "request-mismatch", `${name}, old id, ${receipt}`);
      assert.equal(run(named(f.request, change)).reply, "authority-refused", `${name}, own id, ${receipt}`);
      assert.deepEqual(stores(), before, `${name}, ${receipt}`);
    }
    assert.deepEqual(run(f.request).reply, f.published, `exact retry, ${receipt}`);
    assert.deepEqual(stores(), before, receipt);
  }
});

linux("a later publication takes its predecessor from the settled current, and keeps it on retry", t => {
  const first = fixture(t);
  const { published: previous } = run(first.request).reply;
  const second = fixture(t, { sessionId: "session-2", result: 3 });
  const request = named(second.request, { outputDirectory: first.dir("output"), publicationDirectory: first.dir("publication"),
    publicationId: "pub-2" });
  const reply = run(request).reply;
  assert.deepEqual(reply, { published: { projectId: BASE.projectId, publicationId: "pub-2", sequence: 2,
    outputVersion: second.outputVersion }, previous });
  const after = first.snapshot();
  // `current` has moved on, but each session's retry still reads its own recorded predecessor.
  assert.deepEqual(run(request).reply, reply);
  assert.deepEqual(run(first.request).reply, first.published);
  assert.deepEqual(first.snapshot(), after);
});

linux("an ordinary stop, with admissions live and no finalization receipt, never publishes", t => {
  const f = fixture(t, { finalize: false });
  const before = f.snapshot();
  assert.equal(run(f.request).reply, "not-final");
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(fs.readdirSync(f.dir("output")).filter(name => !name.startsWith(".")), []);
});

/** A copy of a prepared fixture, so each kill case needn't rebuild the stores. */
function clone(t, f) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-publish-clone-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(f.root, root, { recursive: true });
  // Node 22.23.5's cpSync makes every folder 0755, and the stores refuse one that isn't private.
  for (const entry of fs.readdirSync(f.root, { recursive: true, withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const from = path.join(entry.parentPath, entry.name);
    fs.chmodSync(path.join(root, path.relative(f.root, from)), fs.statSync(from).mode & 0o777);
  }
  const swap = value => typeof value === "string" && value.startsWith(f.root + "/") ? root + value.slice(f.root.length) : value;
  const request = Object.fromEntries(Object.entries(f.request).map(([key, value]) => [key, swap(value)]));
  const snapshot = () => ["authority/human-authority.json", "publication/publication-journal", "publication/current.json"]
    .map(name => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name)).toString("hex") : null);
  const clearLocks = () => ["authority", "captures", "stop", "output", "publication"].flatMap(dir =>
    fs.readdirSync(path.join(root, dir)).filter(name => /^\.[a-z]+-lock$/.test(name)).map(name => path.join(root, dir, name)))
    .map(lock => fs.rmSync(lock, { recursive: true })).length;
  return { root, request, snapshot, clearLocks };
}

linux("a kill before or after every rename settles to the same publication on the identical retry", t => {
  const base = fixture(t);
  const probe = clone(t, base);
  const counted = path.join(probe.root, "count");
  assert.deepEqual(run(probe.request, { COUNT: counted }).reply, base.published);
  // Version install, authority record, intent, pointer replacement, completion.
  assert.equal(Number(fs.readFileSync(counted, "utf8")), 5);
  const settled = probe.snapshot();
  for (let at = 1; at <= 5; at++) {
    for (const after of ["0", "1"]) {
      const c = clone(t, base), label = `rename ${at}, after ${after}`;
      assert.equal(run(c.request, { KILL_AT: String(at), KILL_AFTER: after }).signal, "SIGKILL", label);
      // Every rename happens under a store lock, which only an operator may clear.
      assert.equal(run(c.request).reply, "locked", label);
      assert.equal(c.clearLocks() > 0, true, label);
      if (at === 1 && after === "1") {
        // Died after the install, before the authority or journal changed: the retry rebuilds the same intent.
        assert.deepEqual(c.snapshot(), clone(t, base).snapshot(), label);
      }
      assert.deepEqual(run(c.request).reply, base.published, label);
      assert.deepEqual(c.snapshot(), settled, label);
      assert.deepEqual(run(c.request).reply, base.published, label);
    }
  }
});

linux("an unexpected current, a corrupt version or another request's final output refuse before publication", t => {
  const f = fixture(t);
  const before = f.snapshot();
  fs.writeFileSync(path.join(f.dir("publication"), "current.json"), "{}");
  assert.equal(run(f.request).reply, "publication-refused");
  fs.unlinkSync(path.join(f.dir("publication"), "current.json"));
  assert.deepEqual(f.snapshot(), before, "nothing is written when the store needs recovery");

  const g = fixture(t);
  fs.mkdirSync(path.join(g.dir("output"), g.outputVersion), { mode: 0o700 });
  fs.writeFileSync(path.join(g.dir("output"), g.outputVersion, "file.js"), "other\n", { mode: 0o600 });
  assert.equal(run(g.request).reply, "output-refused");
  assert.equal(g.snapshot()[2], null);

  // A final output recorded for another request refuses first: nothing new is installed.
  const h = fixture(t);
  assert.deepEqual(run(h.request).reply, h.published);
  const untouched = h.snapshot(), versions = fs.readdirSync(h.dir("output")).sort();
  const later = [h.request.captureChain[0], h.finalWith(9)];
  assert.equal(run(named(h.request, { publicationId: "pub-2", captureChain: later })).reply, "authority-refused");
  assert.deepEqual(h.snapshot(), untouched);
  assert.deepEqual(fs.readdirSync(h.dir("output")).sort(), versions);
});

linux("strict request shapes: integers are not booleans, and replies never carry a path", t => {
  const f = fixture(t);
  const bad = [
    { generationSequence: true }, { generationSequence: 1.5 }, { generationSequence: "1" }, { generationSequence: 0 },
    { previous: null }, { step: "open" }, { outputDirectory: "relative" }, { outputDirectory: f.dir("output") + "/" },
    { publicationDirectory: f.dir("output") }, { captureChain: [f.request.captureChain[0]] }, { fills: [] },
    { coveragePolicyVersion: "A".repeat(64) }, { context: { ...context, extra: "x" } }, { extra: 1 },
  ];
  for (const change of bad) assert.equal(run({ ...f.request, ...change }).reply, "invalid", JSON.stringify(change));
  for (const raw of ["", "nope", "[]", "null", "\xff", JSON.stringify(f.request) + " ".repeat(64 * 1024)]) assert.equal(run(raw).reply, "invalid");
  // The wrong generation has no receipt: refused before the authority records anything.
  const before = f.snapshot();
  assert.equal(run(named(f.request, { generationSequence: 2 })).reply, "not-final");
  assert.deepEqual(f.snapshot(), before);
  fs.rmSync(f.dir("captures"), { recursive: true });
  const failed = run(f.request);
  assert.equal(failed.reply, "storage-error");
  assert.equal(failed.stdout.includes(f.root) || failed.stderr.includes(f.root), false);
});
