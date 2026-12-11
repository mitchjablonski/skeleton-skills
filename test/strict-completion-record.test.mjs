import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { enumerateStrictManifest, STRICT_ENUMERATION_POLICY, STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { createStrictOutputManifest } from "../lib/strict-output-manifest.mjs";
import {
  FINAL_OUTPUT_EVIDENCE_FIELDS, createMockFinalOutputEvidenceReader, createStrictCompletionRecord,
  finalOutputEvidence, parseStrictCompletionRecord,
} from "../lib/strict-completion-record.mjs";

const linuxTest = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const policy = STRICT_ENUMERATION_POLICY_IDENTITY;
const context = { projectId: "example-project", sessionId: "session-1", reviewRoundId: "round-1" };
const stopDigest = "c".repeat(64);
const TODO = "throw Error('SKEL_TODO');";
const source = (one, two) => `export function a() {\n// SKEL[1] first\n${one}\n// /SKEL[1]\n}\n` +
  `export function b() {\n// SKEL[2] second\n${two}\n// /SKEL[2]\n}\n`;

function chain(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-completion-record-"));
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  t.after(() => { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, "README.txt"), "unchanged\n");
  const capture = (one, two, extra = []) => {
    fs.writeFileSync(path.join(root, "code.js"), source(one, two));
    return captureStrictManifest(fd, [{ path: "code.js", mode: "fenced" }, { path: "README.txt", mode: "whole" }, ...extra]);
  };
  const approved = capture(TODO, TODO);
  const middle = capture("return 1;", TODO);
  const final = capture("return 1;", "return 2;");
  const write = (rel, text) => fs.writeFileSync(path.join(root, rel), text);
  return { approved, middle, final, capture, write };
}

const stopFor = final => version => ({ finalCaptureVersion: final.captureVersion, stopEvidenceVersion: stopDigest });
const input = ({ approved, middle, final }, overrides = {}) => ({
  requestId: "request-1", context, captures: [approved, middle, final],
  fills: [{ path: "code.js", fenceId: "1" }, { path: "code.js", fenceId: "2" }],
  coveragePolicyVersion: policy, readStopEvidence: stopFor(final), ...overrides,
});
const refuses = (value, code) => assert.throws(() => createStrictCompletionRecord(value), { code });

linuxTest("a completed fill chain yields a record bound to exact captures, output and stop evidence", t => {
  const captures = chain(t);
  const { approved, middle, final } = captures;
  let asked = null;
  const record = createStrictCompletionRecord(input(captures, {
    readStopEvidence: version => { asked = version; return stopFor(final)(version); },
  }));
  assert.equal(asked, final.captureVersion);
  assert.equal(record.requestId, "request-1");
  assert.equal(record.approvedVersion, approved.shapeVersion);
  assert.equal(record.approvedCaptureVersion, approved.captureVersion);
  assert.equal(record.finalCaptureVersion, final.captureVersion);
  assert.equal(record.outputVersion, createStrictOutputManifest(final, policy).outputVersion);
  assert.equal(record.stopEvidenceVersion, stopDigest);
  assert.deepEqual(record.steps.map(step => [step.fenceId, step.previousCaptureVersion, step.nextCaptureVersion]),
    [["1", approved.captureVersion, middle.captureVersion], ["2", middle.captureVersion, final.captureVersion]]);
  assert.match(record.completionEvidenceVersion, /^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(record) && Object.isFrozen(record.steps) && record.steps.every(Object.isFrozen));

  // Deterministic, and it survives a JSON round trip through host storage.
  assert.deepEqual(createStrictCompletionRecord(input(captures)), record);
  assert.deepEqual(parseStrictCompletionRecord(JSON.parse(JSON.stringify(record))), record);

  // Different stop evidence is a different completion record.
  const other = createStrictCompletionRecord(input(captures, {
    readStopEvidence: () => ({ finalCaptureVersion: final.captureVersion, stopEvidenceVersion: "d".repeat(64) }),
  }));
  assert.notEqual(other.completionEvidenceVersion, record.completionEvidenceVersion);

  const evidence = finalOutputEvidence(record);
  assert.deepEqual(Object.keys(evidence), FINAL_OUTPUT_EVIDENCE_FIELDS);
  assert.deepEqual(evidence, { requestId: "request-1", ...context, approvedVersion: approved.shapeVersion,
    approvedCaptureVersion: approved.captureVersion, finalCaptureVersion: final.captureVersion,
    outputVersion: record.outputVersion, coveragePolicyVersion: policy,
    completionEvidenceVersion: record.completionEvidenceVersion });
});

linuxTest("an incomplete chain, an unselected change or a broken chain refuses", t => {
  const captures = chain(t);
  const { approved, middle, final, capture } = captures;
  // A fence still pending in the final capture.
  refuses(input(captures, { captures: [approved, middle], fills: [{ path: "code.js", fenceId: "1" }],
    readStopEvidence: stopFor(middle) }), "COMPLETION_PENDING");
  // SKEL_TODO anywhere in a body counts, not only a bare throw.
  const hidden = capture("return 1;", "return 2; // SKEL_TODO later");
  refuses(input(captures, { captures: [approved, middle, hidden], readStopEvidence: stopFor(hidden) }), "COMPLETION_PENDING");
  // One step filling both fences is not one host-selected change.
  refuses(input(captures, { captures: [approved, final], fills: [{ path: "code.js", fenceId: "1" }] }), "FILL_OTHER_FENCE");
  // The selection must name the fence that actually changed.
  refuses(input(captures, { fills: [{ path: "code.js", fenceId: "2" }, { path: "code.js", fenceId: "1" }] }), "FILL_OTHER_FENCE");
  // Steps and selections must line up one to one.
  refuses(input(captures, { fills: [{ path: "code.js", fenceId: "1" }] }), "COMPLETION_FILLS");
  refuses(input(captures, { captures: [final] }), "COMPLETION_FILLS");
  refuses(input(captures, { captures: [] }), "COMPLETION_CAPTURES");
  // A step that changes nothing is refused by the transition verifier.
  refuses(input(captures, { captures: [approved, middle, middle, final],
    fills: [{ path: "code.js", fenceId: "1" }, { path: "code.js", fenceId: "1" }, { path: "code.js", fenceId: "2" }] }),
  "FILL_SELECTED_UNCHANGED");
  // A capture that doesn't validate never becomes a step.
  assert.throws(() => createStrictCompletionRecord(input(captures, {
    captures: [approved, { ...middle, captureVersion: approved.captureVersion }, final] })), { code: "CAPTURE_VALIDATION" });
});

linuxTest("modes must follow the policy and only fences pending in the approved capture may be filled", t => {
  const captures = chain(t);
  const { approved, capture, write } = captures;
  // A whole-mode file holding a pending fence would hide it from the
  // body-only placeholder check; the policy would classify it as fenced.
  write("hidden.js", "// SKEL[9] hidden\nthrow Error('SKEL_TODO');\n// /SKEL[9]\n");
  const hidden = [{ path: "hidden.js", mode: "whole" }];
  const chainWithHidden = [capture(TODO, TODO, hidden), capture("return 1;", TODO, hidden), capture("return 1;", "return 2;", hidden)];
  // Stop evidence is read only after every capture check has passed.
  let asked = false;
  const watch = final => version => { asked = true; return stopFor(final)(version); };
  refuses(input(captures, { captures: chainWithHidden, readStopEvidence: watch(chainWithHidden[2]) }), "COMPLETION_MODE");
  // The same file captured as the policy says (fenced) is caught as pending.
  const fencedHidden = [{ path: "hidden.js", mode: "fenced" }];
  const honest = [capture(TODO, TODO, fencedHidden), capture("return 1;", TODO, fencedHidden),
    capture("return 1;", "return 2;", fencedHidden)];
  refuses(input(captures, { captures: honest, readStopEvidence: watch(honest[2]) }), "COMPLETION_PENDING");
  assert.equal(asked, false);
  // (A fenced-mode file without a marker is already refused by capture itself.)
  write("hidden.js", "plain text\n");
  assert.throws(() => capture(TODO, TODO, fencedHidden), { code: "CAPTURE_MARKERS" });

  // Rewriting a body the human approved as already written is refused.
  const partial = capture("return 0;", TODO);
  const rewritten = capture("return 9;", TODO);
  const done = capture("return 9;", "return 2;");
  refuses(input(captures, { captures: [partial, rewritten, done], readStopEvidence: stopFor(done) }), "COMPLETION_NOT_PENDING");
  // Filling it in two steps is fine while it was pending in the approved capture.
  const first = capture("return 1;", TODO);
  const refined = capture("return 1; // refined", TODO);
  const end = capture("return 1; // refined", "return 2;");
  const record = createStrictCompletionRecord(input(captures, { captures: [approved, first, refined, end],
    fills: [{ path: "code.js", fenceId: "1" }, { path: "code.js", fenceId: "1" }, { path: "code.js", fenceId: "2" }],
    readStopEvidence: stopFor(end) }));
  assert.equal(record.steps.length, 3);
});

linuxTest("stop evidence must be an exact record naming the final capture", t => {
  const captures = chain(t);
  const { middle, final } = captures;
  for (const stop of [
    true,
    { writersStopped: true },
    { finalCaptureVersion: middle.captureVersion, stopEvidenceVersion: stopDigest },
    { finalCaptureVersion: final.captureVersion, stopEvidenceVersion: "C".repeat(64) },
    { finalCaptureVersion: final.captureVersion, stopEvidenceVersion: stopDigest, extra: 1 },
    { finalCaptureVersion: final.captureVersion },
    Object.defineProperty({ finalCaptureVersion: final.captureVersion }, "stopEvidenceVersion",
      { enumerable: true, get: () => stopDigest }),
    null,
  ]) refuses(input(captures, { readStopEvidence: () => stop }), "COMPLETION_STOP");
  refuses(input(captures, { readStopEvidence: stopDigest }), "COMPLETION_STOP");
  assert.throws(() => createStrictCompletionRecord(input(captures, {
    readStopEvidence: () => { throw Error("observer unavailable"); } })), /observer unavailable/);
});

linuxTest("inputs are exact plain records under the fixed policy", t => {
  const captures = chain(t);
  refuses(input(captures, { coveragePolicyVersion: "9".repeat(64) }), "COMPLETION_POLICY");
  refuses(input(captures, { context: { ...context, sessionId: "bad id" } }), "COMPLETION_CONTEXT");
  refuses(input(captures, { context: { ...context, extra: "x" } }), "COMPLETION_CONTEXT");
  refuses({ ...input(captures), extra: 1 }, "COMPLETION_INPUT");
  refuses(input(captures, { requestId: "bad id" }), "COMPLETION_INPUT");
  refuses(new Proxy(input(captures), {}), "COMPLETION_INPUT");
  refuses(input(captures, { fills: new Proxy(input(captures).fills, {}) }), "COMPLETION_FILLS");
  // Budgets can only be tightened.
  for (const limits of [{ maxSteps: 65, maxBytes: 1, maxLines: 1 }, { maxSteps: 2 }, { maxSteps: 0, maxBytes: 1, maxLines: 1 }]) {
    assert.throws(() => createStrictCompletionRecord(input(captures), { limits }), { code: "COMPLETION_INPUT" });
  }
  refuses(input(captures, { fills: [{ path: "code.js", fenceId: "1", extra: 1 }, { path: "code.js", fenceId: "2" }] }),
    "COMPLETION_FILLS");
  const sneaky = input(captures);
  let reads = 0;
  Object.defineProperty(sneaky, "fills", { enumerable: true, get: () => { reads += 1; return input(captures).fills; } });
  refuses(sneaky, "COMPLETION_INPUT");
  assert.equal(reads, 0);
  refuses(Object.assign(Object.create({ inherited: true }), input(captures)), "COMPLETION_INPUT");
  refuses(input(captures, { context: Object.defineProperty({ projectId: "p", sessionId: "s" }, "reviewRoundId",
    { value: "r", enumerable: false }) }), "COMPLETION_CONTEXT");
  refuses(input(captures, { context: ["example-project", "session-1", "round-1"] }), "COMPLETION_CONTEXT");
  class Fills extends Array {}
  refuses(input(captures, { fills: Fills.from(input(captures).fills) }), "COMPLETION_FILLS");
  refuses(input(captures, { fills: Array.from({ length: 65 }, () => ({ path: "code.js", fenceId: "1" })) }), "COMPLETION_FILLS");
  const sparse = [{ path: "code.js", fenceId: "1" }];
  sparse.length = 2;
  refuses(input(captures, { fills: sparse }), "COMPLETION_FILLS");
  const tagged = input(captures).fills;
  tagged.extra = "not an index";
  refuses(input(captures, { fills: tagged }), "COMPLETION_FILLS");
});

linuxTest("an edited stored record no longer parses", t => {
  const captures = chain(t);
  const record = JSON.parse(JSON.stringify(createStrictCompletionRecord(input(captures))));
  const edits = [
    r => { r.stopEvidenceVersion = "d".repeat(64); },
    r => { r.outputVersion = "e".repeat(64); },
    r => { r.projectId = "other-project"; },
    r => { r.steps[1].nextBodySha256 = "f".repeat(64); },
    r => { r.steps.reverse(); },
    r => { r.steps.pop(); },
    r => { r.steps[0].previousCaptureVersion = r.steps[0].nextCaptureVersion; },
    r => { r.coveragePolicyVersion = "9".repeat(64); },
    r => { r.format = 2; },
    r => { r.extra = true; },
    r => { delete r.stopEvidenceVersion; },
    r => { r.completionEvidenceVersion = "a".repeat(64); },
  ];
  for (const edit of edits) {
    const copy = structuredClone(record);
    edit(copy);
    assert.throws(() => parseStrictCompletionRecord(copy), { code: "COMPLETION_RECORD" });
    assert.throws(() => finalOutputEvidence(copy), { code: "COMPLETION_RECORD" });
  }
});

linuxTest("a forged record with a recomputed digest still needs a continuous chain", t => {
  // The digest is unkeyed: anyone can recompute it, so it detects edits but
  // authenticates nothing. The chain checks must hold on their own.
  const record = JSON.parse(JSON.stringify(createStrictCompletionRecord(input(chain(t)))));
  const reseal = r => {
    const { completionEvidenceVersion, ...body } = r;
    return { ...body, completionEvidenceVersion: createHash("sha256")
      .update("skel/strict-completion-record/v1\0" + JSON.stringify(body), "utf8").digest("hex") };
  };
  assert.deepEqual(parseStrictCompletionRecord(reseal(structuredClone(record))), record);
  const forgeries = [
    r => { r.steps[0].previousCaptureVersion = "1".repeat(64); },
    r => { r.steps[1].nextCaptureVersion = "2".repeat(64); },
    r => { r.steps[1].nextBodySha256 = r.steps[1].previousBodySha256; },
    r => { r.steps = [r.steps[1]]; },
    r => { r.format = 2; },
    r => { r.coveragePolicyVersion = "9".repeat(64); },
    r => { r.requestId = "bad id"; },
    r => { r.projectId = ""; },
    r => { r.outputVersion = "E".repeat(64); },
    r => { r.steps[0].previousBodySha256 = "x"; },
    r => { r.steps[0].path = ""; },
    r => { r.steps[0].path = "../code.js"; },
    r => { r.steps[0].path = "/code.js"; },
    r => { r.steps[0].fenceId = "1\0"; },
    r => { r.steps[0].fenceId = 1; },
  ];
  for (const forge of forgeries) {
    const copy = structuredClone(record);
    forge(copy);
    assert.throws(() => parseStrictCompletionRecord(reseal(copy)), { code: "COMPLETION_RECORD" });
  }
});

linuxTest("the mock evidence reader answers only for the request bound in each record", t => {
  const captures = chain(t);
  const record = createStrictCompletionRecord(input(captures));
  const other = createStrictCompletionRecord(input(captures, { requestId: "request-2" }));
  assert.notEqual(other.completionEvidenceVersion, record.completionEvidenceVersion);
  const read = createMockFinalOutputEvidenceReader([record, other]);
  assert.deepEqual(read("request-1"), finalOutputEvidence(record));
  assert.equal(read("request-2").requestId, "request-2");
  for (const requestId of ["request-3", "", "Request-1", undefined]) assert.equal(read(requestId), null);
  assert.throws(() => createMockFinalOutputEvidenceReader([record, record]), { code: "COMPLETION_INPUT" });
  const edited = { ...JSON.parse(JSON.stringify(record)), requestId: "request-9" };
  assert.throws(() => createMockFinalOutputEvidenceReader([edited]), { code: "COMPLETION_RECORD" });
});

linuxTest("work is bounded: steps are counted first and captures rebuilt against a chain budget", t => {
  const captures = chain(t);
  let asked = false;
  const watched = overrides => input(captures, { readStopEvidence: v => { asked = true; return stopFor(captures.final)(v); }, ...overrides });
  // Too many steps refuses before any capture is rebuilt: the invalid captures are never examined.
  const junk = [{}, {}, {}];
  assert.throws(() => createStrictCompletionRecord(watched({ captures: junk }),
    { limits: { maxSteps: 1, maxBytes: 1 << 20, maxLines: 1 << 16 } }), { code: "COMPLETION_FILLS" });
  // A chain over the byte or line budget refuses before stop evidence is consulted.
  const bytes = captures.approved.files.reduce((n, file) => n + file.byteLength, 0);
  const lines = captures.approved.files.reduce((n, file) => n + file.display.length, 0);
  for (const limits of [{ maxSteps: 64, maxBytes: bytes * 2, maxLines: 524288 },
    { maxSteps: 64, maxBytes: 1 << 20, maxLines: lines * 2 }]) {
    assert.throws(() => createStrictCompletionRecord(watched(), { limits }), { code: "COMPLETION_BUDGET" });
  }
  assert.equal(asked, false);
  // Captures are checked against the budget one at a time: once the first is
  // over budget, the invalid capture after it is never rebuilt.
  assert.throws(() => createStrictCompletionRecord(watched({ captures: [captures.approved, {}, captures.final] }),
    { limits: { maxSteps: 64, maxBytes: bytes - 1, maxLines: 524288 } }), { code: "COMPLETION_BUDGET" });
  assert.equal(asked, false);
  // A budget covering the three captures (with a little slack) succeeds.
  const record = createStrictCompletionRecord(watched(), { limits: { maxSteps: 2, maxBytes: bytes * 3 + 64, maxLines: lines * 3 } });
  assert.equal(asked, true);
  assert.equal(record.steps.length, 2);
});

linuxTest("post-approval thinning mutations fail drift, capture or enumeration and cannot reach completion", t => {
  const setup = () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-post-approval-"));
    const root = path.join(base, "root");
    fs.mkdirSync(root);
    const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    t.after(() => { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true }); });
    fs.writeFileSync(path.join(root, "README.txt"), "unchanged\n");
    fs.writeFileSync(path.join(root, "code.js"), source(TODO, TODO));
    const manifest = enumerateStrictManifest(fd).manifest;
    const approved = captureStrictManifest(fd, manifest);
    return { base, root, fd, manifest, approved };
  };

  const assertCannotComplete = (approved, next) => {
    let stopAsked = false;
    assert.throws(() => createStrictCompletionRecord({
      requestId: "request-1",
      context,
      captures: [approved, next],
      fills: [{ path: "code.js", fenceId: "1" }],
      coveragePolicyVersion: policy,
      readStopEvidence: v => { stopAsked = true; return stopFor(next)(v); },
    }), { code: "FILL_MEMBERS" });
    assert.equal(stopAsked, false);
  };

  // 1. Grow past maxFileBytes (approved size + 1 byte excess)
  {
    const { root, fd, manifest, approved } = setup();
    const maxFileBytes = approved.files.find(f => f.path === "code.js").byteLength;
    fs.writeFileSync(path.join(root, "code.js"), source("x".repeat(TODO.length + 1), TODO));
    assert.throws(() => enumerateStrictManifest(fd, STRICT_ENUMERATION_POLICY, { maxFileBytes }), { code: "ENUM_LIMIT" });
    assert.throws(() => captureStrictManifest(fd, manifest, { maxFileBytes }), { code: "CAPTURE_LIMIT" });
  }
  // 2. Hard-link
  {
    const { root, fd, manifest } = setup();
    fs.linkSync(path.join(root, "code.js"), path.join(root, "code-alias.js"));
    assert.throws(() => enumerateStrictManifest(fd), { code: "ENUM_TYPE" });
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_LINK" });
  }
  // 3. Replace with symlink
  {
    const { base, root, fd, manifest } = setup();
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "code.js"), source("return 1;", "return 2;"));
    fs.unlinkSync(path.join(root, "code.js"));
    fs.symlinkSync(path.join(outside, "code.js"), path.join(root, "code.js"));
    assert.throws(() => enumerateStrictManifest(fd), { code: "ENUM_TYPE" });
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_LINK" });
  }
  // 4. Move under build/
  {
    const { root, fd, manifest, approved } = setup();
    fs.mkdirSync(path.join(root, "build"), { recursive: true });
    fs.renameSync(path.join(root, "code.js"), path.join(root, "build/code.js"));
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_MISSING" });
    const next = captureStrictManifest(fd, enumerateStrictManifest(fd).manifest);
    assertCannotComplete(approved, next);
  }
  // 5. Move under node_modules/
  {
    const { root, fd, manifest, approved } = setup();
    fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
    fs.renameSync(path.join(root, "code.js"), path.join(root, "node_modules/code.js"));
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_MISSING" });
    const next = captureStrictManifest(fd, enumerateStrictManifest(fd).manifest);
    assertCannotComplete(approved, next);
  }
  // 6. Add an unmatched marker
  {
    const { root, fd, manifest } = setup();
    fs.writeFileSync(path.join(root, "code.js"), source("return 1;", "return 2;") + "// SKEL[99] unmatched\n");
    assert.throws(() => enumerateStrictManifest(fd), { code: "ENUM_MARKERS" });
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_MARKERS" });
  }
  // 7. Add a NUL byte
  {
    const { root, fd, manifest } = setup();
    fs.writeFileSync(path.join(root, "code.js"), source("return 1;\0", TODO));
    assert.throws(() => enumerateStrictManifest(fd), { code: "ENUM_UNAVAILABLE" });
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_TEXT" });
  }
  // 8. Give it a binary extension .png
  {
    const { root, fd, manifest, approved } = setup();
    fs.renameSync(path.join(root, "code.js"), path.join(root, "code.png"));
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_MISSING" });
    const next = captureStrictManifest(fd, enumerateStrictManifest(fd).manifest);
    assertCannotComplete(approved, next);
  }
  // 9. Delete it
  {
    const { root, fd, manifest, approved } = setup();
    fs.unlinkSync(path.join(root, "code.js"));
    assert.throws(() => captureStrictManifest(fd, manifest), { code: "CAPTURE_MISSING" });
    const next = captureStrictManifest(fd, enumerateStrictManifest(fd).manifest);
    assertCannotComplete(approved, next);
  }
});
