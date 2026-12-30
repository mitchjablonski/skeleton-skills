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

/** One approved round, filled once, admissions revoked, and a finalization receipt for generation 1. */
function fixture(t, { finalize = true, sessionId = BASE.sessionId, result = 2 } = {}) {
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
  const body = work => `// SKEL[1] body\n${work}\n// /SKEL[1]\n`;
  fs.writeFileSync(file, body("throw Error('SKEL_TODO');"));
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
  const request = { step: "publish", authorityDirectory: dir("authority"), captureDirectory: dir("captures"),
    stopDirectory: dir("stop"), outputDirectory: dir("output"), publicationDirectory: dir("publication"),
    context: { ...context }, generationSequence: 1, captureChain: [approved.captureVersion, final.captureVersion],
    fills: [{ path: "file.js", fenceId: "1" }], coveragePolicyVersion: policy, requestId: "publish-1",
    publicationId: "pub-1", previous: null };
  const outputVersion = createStrictOutputManifest(final, policy).outputVersion;
  const published = { published: { projectId: context.projectId, publicationId: "pub-1", sequence: 1, outputVersion } };
  const snapshot = () => ["authority/human-authority.json", "publication/publication-journal", "publication/current.json"]
    .map(name => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name)).toString("hex") : null);
  return { root, dir, request, published, outputVersion, snapshot, file };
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
  // A different request under the same id, or the same request under a new id, never rides on it.
  for (const changed of [{ publicationId: "pub-2" }, { requestId: "publish-2", publicationId: "pub-2" }]) {
    assert.notDeepEqual(run({ ...f.request, ...changed }).reply, f.published);
    assert.deepEqual(f.snapshot(), after);
  }
  assert.equal(current().sequence, 1, "a retry after completion never advances twice");
});

linux("a later publication names its predecessor in any key order, and its retry is the same intent", t => {
  const first = fixture(t);
  const { published: previous } = run(first.request).reply;
  const second = fixture(t, { sessionId: "session-2", result: 3 });
  const shared = { outputDirectory: first.dir("output"), publicationDirectory: first.dir("publication"),
    requestId: "publish-2", publicationId: "pub-2" };
  const reversed = Object.fromEntries(Object.entries(previous).reverse());
  const reply = run({ ...second.request, ...shared, previous: reversed }).reply;
  assert.deepEqual(reply, { published: { projectId: BASE.projectId, publicationId: "pub-2", sequence: 2,
    outputVersion: second.outputVersion } });
  const after = first.snapshot();
  assert.deepEqual(run({ ...second.request, ...shared, previous }).reply, reply);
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

linux("an unexpected current, a corrupt version or a different predecessor refuse before publication", t => {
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

  const h = fixture(t);
  const previous = { projectId: context.projectId, publicationId: "pub-0", sequence: 1, outputVersion: h.outputVersion };
  const untouched = h.snapshot();
  assert.equal(run({ ...h.request, previous }).reply, "publication-refused");
  assert.deepEqual(h.snapshot(), untouched, "a wrong predecessor never reaches the authority");
});

linux("strict request shapes: integers are not booleans, and replies never carry a path", t => {
  const f = fixture(t);
  const bad = [
    { generationSequence: true }, { generationSequence: 1.5 }, { generationSequence: "1" }, { generationSequence: 0 },
    { previous: { projectId: context.projectId, publicationId: "p", sequence: true, outputVersion: f.outputVersion } },
    { previous: false }, { step: "open" }, { outputDirectory: "relative" }, { outputDirectory: f.dir("output") + "/" },
    { publicationDirectory: f.dir("output") }, { captureChain: [f.request.captureChain[0]] }, { fills: [] },
    { coveragePolicyVersion: "A".repeat(64) }, { context: { ...context, extra: "x" } }, { extra: 1 },
  ];
  for (const change of bad) assert.equal(run({ ...f.request, ...change }).reply, "invalid", JSON.stringify(change));
  for (const raw of ["", "nope", "[]", "null", "\xff", JSON.stringify(f.request) + " ".repeat(64 * 1024)]) assert.equal(run(raw).reply, "invalid");
  // The wrong generation has no receipt: refused before the authority records anything.
  const before = f.snapshot();
  assert.equal(run({ ...f.request, generationSequence: 2 }).reply, "not-final");
  assert.deepEqual(f.snapshot(), before);
  fs.rmSync(f.dir("captures"), { recursive: true });
  const failed = run(f.request);
  assert.equal(failed.reply, "storage-error");
  assert.equal(failed.stdout.includes(f.root) || failed.stderr.includes(f.root), false);
});
