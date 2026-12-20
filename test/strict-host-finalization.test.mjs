import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore, openCaptureStore } from "../lib/strict-capture-store.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../lib/strict-completion-content.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { openStrictHostFinalization, StrictHostFinalizationError } from "../lib/strict-host-finalization.mjs";
import { createHumanAuthorityStore, openHumanFinalOutputAuthority } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY, parseHumanAuthorityRecord } from "../lib/strict-human-authority.mjs";
import { deriveRoundHistoryFromAuthority } from "../lib/strict-round-history.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createStrictOutputManifest } from "../lib/strict-output-manifest.mjs";
import { Readable } from "node:stream";
import { parseStopReceiptChildReply, parseStopReceiptRequest, receiveStopReceiptChild, STOP_RECEIPT_REPLY_MAX_BYTES } from "../lib/strict-stop-receipt-child.mjs";
import {
  createStrictStopReceiptStore, openStrictStopReceiptStore, parseStrictStopReceipt, STOP_RECEIPT_FORMAT,
} from "../lib/strict-stop-receipt-store.mjs";

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const projectId = "host-finalize-example";
const context = { projectId, sessionId: "session-3", reviewRoundId: "round-7" };
const policy = STRICT_ENUMERATION_POLICY_IDENTITY;

function fixtureStopReceipt(generationSequence, finalCaptureVersion, stopContext) {
  const init = { pid: 1002, startTime: "12346" };
  return {
    format: STOP_RECEIPT_FORMAT, ...stopContext, generationSequence, finalCaptureVersion,
    bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[4026531836]", sinceTicks: 100,
    outer: { pid: 1001, startTime: "12345" }, init,
    members: [{ role: "init", ...init }, { role: "worker", pid: 1003, startTime: "12347" }],
    wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"],
    namespaceScanEmpty: true, provedAtBootNs: 987654321 + generationSequence, stopKind: "finalization-graceful",
  };
}

/** One or more approved rounds with a pending fence, filled once, and admissions revoked. */
function fixture(t, { fileName = "file.js", deferFinalCapture = false, rounds = 1 } = {}) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-host-finalize-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authorityDirectory = path.join(root, "authority");
  const captureDirectory = path.join(root, "captures");
  const stopDirectory = path.join(root, "stop-evidence");
  const stage = path.join(root, "stage");
  fs.mkdirSync(stage);
  const file = path.join(stage, fileName);
  const capture = () => {
    const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { return captureStrictManifest(fd, [{ path: fileName, mode: "fenced" }]); }
    finally { fs.closeSync(fd); }
  };
  const body = work => `// SKEL[1] body\n${work}\n// /SKEL[1]\n`;
  const writeBody = (work, prefix = "") => fs.writeFileSync(file, `${prefix}${body(work)}`);
  writeBody("throw Error('SKEL_TODO');");
  const captures = createCaptureStore(captureDirectory);
  const initialApproved = captures.put(capture());
  const authorityFile = path.join(authorityDirectory, "human-authority.json");
  const readRaw = () => JSON.parse(fs.readFileSync(authorityFile, "utf8"));
  const state = { projectId, sessionId: context.sessionId, protocolVersion: 2,
    reviewRoundId: rounds > 1 ? "round-1" : context.reviewRoundId,
    phase: "skeleton", revision: 0, reviewVersion: initialApproved.shapeVersion, captureVersion: initialApproved.captureVersion,
    approvedVersion: null, approvedCaptureVersion: null };
  let nextKeyByte = 7;
  let nextRound = 1;
  const writer = createHumanAuthorityStore(authorityDirectory, { state, policy: {
    policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10,
  } }, {
    captureStore: captures,
    observeUnderLock: capture,
    keyBytes: () => Buffer.alloc(32, nextKeyByte++),
    roundId: () => (++nextRound === rounds ? context.reviewRoundId : `round-${nextRound}`),
  });
  assert.equal(writer.verifyAndCommit({
    requestId: rounds > 1 ? "approve-1" : "approve",
    action: "approve",
    code: deriveHumanCode(state, "approve", Buffer.from(readRaw().epochs.at(-1).keyHex, "hex")),
  }).kind, "committed");
  let approved = initialApproved;
  const approvedCaptures = [approved];
  for (let round = 2; round <= rounds; round++) {
    writeBody("throw Error('SKEL_TODO');", `// round ${round}\n`);
    const beforeReshape = readRaw();
    const reshapeKey = Buffer.from(beforeReshape.epochs.at(-1).keyHex, "hex");
    assert.equal(writer.verifyAndCommit({
      requestId: `reshape-${round - 1}`,
      action: "reshape",
      code: deriveHumanCode(beforeReshape.authority.state, "reshape", reshapeKey),
    }).kind, "committed");
    const afterReshape = readRaw();
    const approveKey = Buffer.from(afterReshape.epochs.at(-1).keyHex, "hex");
    const nextApproved = captures.get(afterReshape.authority.state.captureVersion);
    assert.equal(writer.verifyAndCommit({
      requestId: `approve-${round}`,
      action: "approve",
      code: deriveHumanCode(afterReshape.authority.state, "approve", approveKey),
    }).kind, "committed");
    approved = nextApproved;
    approvedCaptures.push(nextApproved);
  }
  writeBody("return 2;", rounds > 1 ? `// round ${rounds}\n` : "");
  const checkedFinal = validateStrictCaptureWithoutPlaceholders(capture());
  const final = deferFinalCapture ? checkedFinal : captures.put(checkedFinal);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");

  const stops = createStrictStopReceiptStore(stopDirectory, context);
  const stopReceipt = (generationSequence, finalCaptureVersion = final.captureVersion, stopContext = context) =>
    fixtureStopReceipt(generationSequence, finalCaptureVersion, stopContext);
  function recordStop(generationSequence, finalCaptureVersion = final.captureVersion, store = stops, stopContext = context) {
    return store.recordStopReceipt(stopReceipt(generationSequence, finalCaptureVersion, stopContext));
  }
  const options = (overrides = {}) => ({
    authorityDirectory, captureDirectory, stopDirectory, context: { ...context }, generationSequence: 1,
    captureChain: [approved.captureVersion, final.captureVersion], fills: [{ path: fileName, fenceId: "1" }],
    coveragePolicyVersion: policy, ...overrides,
  });
  // The authority's own round-history digest.
  const record = parseHumanAuthorityRecord(readRaw());
  const history = deriveRoundHistoryFromAuthority(record.authority, record.context);
  const { roundHistoryVersion } = history;
  const intentFor = (completionEvidenceVersion, overrides = {}) => ({
    requestId: "request-1", sessionId: context.sessionId, reviewRoundId: context.reviewRoundId,
    approvedVersion: approved.shapeVersion, approvedCaptureVersion: approved.captureVersion,
    finalCaptureVersion: final.captureVersion, coveragePolicyVersion: policy, completionEvidenceVersion, roundHistoryVersion, previous: null,
    next: { projectId, publicationId: "pub-1", sequence: 1, outputVersion: createStrictOutputManifest(final, policy).outputVersion },
    ...overrides,
  });
  const captureBody = work => { fs.writeFileSync(file, body(work)); return captures.put(capture()); };
  return { root, stage, stops, recordStop, options, intentFor, authorityFile, stopDirectory, captureDirectory, authorityDirectory,
    approved, final, captureBody, stopReceipt, approvedCaptures, roundHistory: history.roundHistory, roundHistoryVersion,
    captureFile: version => path.join(captureDirectory, `${version}.json`) };
}

const refusesWith = (fn, code) => assert.throws(fn, error => error.code === code);

linux("first issuance binds the exact generation's receipt and an exact retry needs no current receipt", t => {
  const f = fixture(t);
  f.stops.registerGeneration(1);
  const receipt = f.recordStop(1);
  const host = openStrictHostFinalization(f.options());
  const completion = host.completion("request-1");
  assert.equal(completion.stopEvidenceVersion, receipt.stopEvidenceVersion);
  assert.equal(completion.finalCaptureVersion, f.final.captureVersion);
  const intent = f.intentFor(completion.completionEvidenceVersion);

  const before = fs.readFileSync(f.authorityFile);
  assert.equal(host.record(intent), true);
  assert.notDeepEqual(fs.readFileSync(f.authorityFile), before);
  const finalized = fs.readFileSync(f.authorityFile);
  // The authority now reads the final capture for this intent without any reader.
  const plain = openHumanFinalOutputAuthority(f.authorityDirectory, { projectId, sessionId: context.sessionId },
    { captureDirectory: f.captureDirectory });
  assert.equal(plain.readFinalCapture(intent).captureVersion, f.final.captureVersion);

  // A later generation becomes active: the receipt is no longer current, so a
  // fresh derivation refuses, but the exact retry is answered from the authority.
  f.stops.registerGeneration(2);
  refusesWith(() => host.completion("request-1"), "COMPLETION_STOP");
  assert.equal(host.record(intent), true);
  // Even with the stop store gone entirely.
  fs.rmSync(f.stopDirectory, { recursive: true });
  assert.equal(host.record(intent), true);
  assert.equal(openStrictHostFinalization(f.options()).record(intent), true);
  // A differing intent never rides on the recorded one.
  assert.equal(host.record({ ...intent, next: { ...intent.next, publicationId: "pub-2" } }), false);
  assert.equal(host.record(f.intentFor(intent.completionEvidenceVersion, { requestId: "request-2" })), false);
  assert.deepEqual(fs.readFileSync(f.authorityFile), finalized);
});

linux("missing, stale or mismatched first-issuance evidence refuses without changing authority", t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.authorityFile);
  const unchanged = () => assert.deepEqual(fs.readFileSync(f.authorityFile), before);
  // Derive the record a correct gen 1 receipt would give, to build a plausible intent.
  f.stops.registerGeneration(1);
  const host = openStrictHostFinalization(f.options());
  // No receipt yet: generation 1 is still active.
  refusesWith(() => host.completion("request-1"), "COMPLETION_STOP");
  assert.equal(host.record(f.intentFor("e".repeat(64))), false);
  unchanged();

  const first = f.recordStop(1);
  const gen1 = host.completion("request-1");
  assert.equal(gen1.stopEvidenceVersion, first.stopEvidenceVersion);
  const intent1 = f.intentFor(gen1.completionEvidenceVersion);

  // The trusted host names the wrong generation.
  assert.equal(openStrictHostFinalization(f.options({ generationSequence: 2 })).record(intent1), false);
  unchanged();
  // Another round, session or project in the trusted context.
  for (const other of [{ reviewRoundId: "other" }, { sessionId: "other" }, { projectId: "other-project" }]) {
    assert.equal(openStrictHostFinalization(f.options({ context: { ...context, ...other } })).record(intent1), false);
    unchanged();
  }
  // A stop store kept for another round, while the host context matches the
  // authority: only the stop store's context check can refuse here.
  // It holds a complete gen 1 receipt for the same project, session and final
  // capture, so without the round check it would feed a valid-looking record.
  const otherRound = path.join(f.root, "stop-other-round");
  const otherContext = { ...context, reviewRoundId: "other" };
  const otherStops = createStrictStopReceiptStore(otherRound, otherContext);
  otherStops.registerGeneration(1);
  f.recordStop(1, f.final.captureVersion, otherStops, otherContext);
  refusesWith(() => openStrictHostFinalization(f.options({ stopDirectory: otherRound })).completion("request-1"), "COMPLETION_STOP");
  assert.equal(openStrictHostFinalization(f.options({ stopDirectory: otherRound })).record(intent1), false);
  // A missing stop store refuses the same way.
  refusesWith(() => openStrictHostFinalization(f.options({ stopDirectory: path.join(f.root, "absent") })).completion("request-1"),
    "COMPLETION_STOP");
  unchanged();
  // The intent's completion digest doesn't match the derived record.
  assert.equal(host.record(f.intentFor("e".repeat(64))), false);
  // The intent is for another request than the record it carries.
  assert.equal(host.record(f.intentFor(gen1.completionEvidenceVersion, { requestId: "request-2" })), false);
  unchanged();

  // A newer generation stops on the same capture bytes. The stale gen 1 host
  // refuses, and the gen 1 intent doesn't match the gen 2 record.
  f.stops.registerGeneration(2);
  const second = f.recordStop(2);
  assert.notEqual(second.stopEvidenceVersion, first.stopEvidenceVersion);
  assert.equal(host.record(intent1), false);
  const host2 = openStrictHostFinalization(f.options({ generationSequence: 2 }));
  assert.equal(host2.record(intent1), false);
  unchanged();
  // The gen 2 record with its own intent finalizes.
  const intent2 = f.intentFor(host2.completion("request-1").completionEvidenceVersion);
  assert.equal(host2.record(intent2), true);
  assert.equal(host2.record(intent2), true);
  // The superseded gen 1 intent can't replace it.
  assert.equal(host.record(intent1), false);
});

linux("the record's approved and final captures must be the intent's", t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.authorityFile);
  // Another pending capture as the chain's start: a valid fill, but not the approved capture.
  const otherApproved = f.captureBody("throw Error('SKEL_TODO'); /* other */");
  // Another filled capture as the chain's end, with its own stop receipt.
  const otherFinal = f.captureBody("return 3;");
  f.stops.registerGeneration(1);
  f.recordStop(1, otherFinal.captureVersion);
  const wrongFinal = openStrictHostFinalization(f.options({ captureChain: [f.approved.captureVersion, otherFinal.captureVersion] }));
  const derived = wrongFinal.completion("request-1");
  assert.equal(derived.finalCaptureVersion, otherFinal.captureVersion);
  assert.equal(wrongFinal.record(f.intentFor(derived.completionEvidenceVersion)), false);
  assert.deepEqual(fs.readFileSync(f.authorityFile), before);

  f.stops.registerGeneration(2);
  f.recordStop(2);
  const wrongStart = openStrictHostFinalization(f.options({ generationSequence: 2,
    captureChain: [otherApproved.captureVersion, f.final.captureVersion] }));
  const startDerived = wrongStart.completion("request-1");
  assert.equal(startDerived.approvedCaptureVersion, otherApproved.captureVersion);
  assert.equal(wrongStart.record(f.intentFor(startDerived.completionEvidenceVersion)), false);
  assert.deepEqual(fs.readFileSync(f.authorityFile), before);
  // The true chain for generation 2 finalizes.
  const right = openStrictHostFinalization(f.options({ generationSequence: 2 }));
  assert.equal(right.record(f.intentFor(right.completion("request-1").completionEvidenceVersion)), true);
});

linux("the capture chain is loaded against the completion budget before the stop store is read", t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.authorityFile);
  const tiny = { maxSteps: 64, maxBytes: 1, maxLines: 524288 };
  // The middle capture is missing and the stop store doesn't exist: loading
  // either would refuse differently. The first capture already exceeds the budget.
  const overBudget = openStrictHostFinalization(f.options({
    stopDirectory: path.join(f.root, "absent"), limits: tiny,
    captureChain: [f.approved.captureVersion, "d".repeat(64), f.final.captureVersion],
    fills: [{ path: "file.js", fenceId: "1" }, { path: "file.js", fenceId: "1" }],
  }));
  refusesWith(() => overBudget.completion("request-1"), "COMPLETION_BUDGET");
  assert.equal(overBudget.record(f.intentFor("e".repeat(64))), false);
  assert.deepEqual(fs.readFileSync(f.authorityFile), before);
  // The same budget through the line limit.
  const fewLines = openStrictHostFinalization(f.options({ stopDirectory: path.join(f.root, "absent"),
    limits: { maxSteps: 64, maxBytes: 1 << 20, maxLines: 1 },
    captureChain: [f.approved.captureVersion, "d".repeat(64), f.final.captureVersion],
    fills: [{ path: "file.js", fenceId: "1" }, { path: "file.js", fenceId: "1" }] }));
  refusesWith(() => fewLines.completion("request-1"), "COMPLETION_BUDGET");
  // Without the budget, the missing capture is what refuses.
  assert.throws(() => openStrictHostFinalization(f.options({ stopDirectory: path.join(f.root, "absent"),
    captureChain: [f.approved.captureVersion, "d".repeat(64), f.final.captureVersion],
    fills: [{ path: "file.js", fenceId: "1" }, { path: "file.js", fenceId: "1" }] })).completion("request-1"),
  error => error.code !== "COMPLETION_BUDGET" && error.code !== "COMPLETION_STOP");
  // The budget accumulates across the chain: the first capture fits exactly,
  // the second pushes the total over, and the missing third never loads.
  const stored = openCaptureStore(f.captureDirectory);
  const totals = version => stored.get(version).files.reduce((t, file) =>
    ({ bytes: t.bytes + file.byteLength, lines: t.lines + file.display.length }), { bytes: 0, lines: 0 });
  const first = totals(f.approved.captureVersion), second = totals(f.final.captureVersion);
  const chain3 = { stopDirectory: path.join(f.root, "absent"),
    captureChain: [f.approved.captureVersion, f.final.captureVersion, "d".repeat(64)],
    fills: [{ path: "file.js", fenceId: "1" }, { path: "file.js", fenceId: "1" }] };
  for (const limits of [{ maxSteps: 64, maxBytes: first.bytes, maxLines: 524288 },
    { maxSteps: 64, maxBytes: 1 << 20, maxLines: first.lines }]) {
    refusesWith(() => openStrictHostFinalization(f.options({ ...chain3, limits })).completion("request-1"), "COMPLETION_BUDGET");
  }
  // maxSteps also bounds the chain length up front.
  assert.throws(() => openStrictHostFinalization(f.options({ limits: { maxSteps: 1, maxBytes: 1 << 20, maxLines: 524288 },
    captureChain: [f.approved.captureVersion, "d".repeat(64), f.final.captureVersion],
    fills: [{ path: "file.js", fenceId: "1" }, { path: "file.js", fenceId: "1" }] })), { code: "HOST_FINALIZE_INPUT" });

  // Finalize normally, then retry through a host whose budget can't load anything:
  // the exact retry is answered from the authority without loading the chain.
  f.stops.registerGeneration(1);
  f.recordStop(1);
  const host = openStrictHostFinalization(f.options());
  const intent = f.intentFor(host.completion("request-1").completionEvidenceVersion);
  assert.equal(host.record(intent), true);
  assert.equal(openStrictHostFinalization(f.options({ limits: tiny })).record(intent), true);
  // A chain exactly at the budget is accepted.
  const exact = { maxSteps: 1, maxBytes: first.bytes + second.bytes, maxLines: first.lines + second.lines };
  assert.equal(openStrictHostFinalization(f.options({ limits: exact })).completion("request-1").completionEvidenceVersion,
    intent.completionEvidenceVersion);
});

linux("host options are exact trusted data", t => {
  const f = fixture(t);
  const good = f.options();
  const bad = value => assert.throws(() => openStrictHostFinalization(value),
    error => error instanceof StrictHostFinalizationError && error.code === "HOST_FINALIZE_INPUT");
  bad(null);
  bad([]);
  bad(new Proxy(good, {}));
  bad(Object.create({ ...good }));
  bad(Object.assign(Object.create({ inherited: true }), good));
  bad(Object.defineProperty({ ...good }, "coveragePolicyVersion", { value: good.coveragePolicyVersion, enumerable: false }));
  class Chain extends Array {}
  bad({ ...good, captureChain: Chain.from(good.captureChain) });
  const hidden = [...good.captureChain];
  Object.defineProperty(hidden, "1", { value: good.captureChain[1], enumerable: false });
  bad({ ...good, captureChain: hidden });
  bad({ ...good, extra: 1 });
  const { fills: _f, ...missing } = good;
  bad(missing);
  bad(Object.defineProperty({ ...good }, "generationSequence", { get: () => 1, enumerable: true }));
  for (const generationSequence of [0, -1, 1.5, "1", 2 ** 53]) bad({ ...good, generationSequence });
  bad({ ...good, context: { ...context, extra: "x" } });
  bad({ ...good, context: { ...context, projectId: "" } });
  bad({ ...good, captureChain: [good.captureChain[0]] });
  bad({ ...good, captureChain: [good.captureChain[0], "not-a-digest"] });
  const sparse = [good.captureChain[0]];
  sparse[2] = good.captureChain[1];
  bad({ ...good, captureChain: sparse, fills: [good.fills[0], good.fills[0]] });
  bad({ ...good, captureChain: Object.assign([...good.captureChain], { tag: 1 }) });
  bad({ ...good, fills: [] });
  bad({ ...good, fills: [good.fills[0], good.fills[0]] });
  bad({ ...good, fills: [{ path: "file.js", fenceId: "1", extra: 1 }] });
  bad({ ...good, coveragePolicyVersion: "policy" });
  bad({ ...good, authorityDirectory: "" });
  for (const limits of [null, {}, { maxSteps: 64, maxBytes: 1 }, { maxSteps: 65, maxBytes: 1, maxLines: 1 },
    { maxSteps: 1, maxBytes: 0, maxLines: 1 }, { maxSteps: 1, maxBytes: 1, maxLines: 1, extra: 1 }]) bad({ ...good, limits });

  // The options are copied once: later caller mutation has no effect.
  f.stops.registerGeneration(1);
  f.recordStop(1);
  const options = f.options();
  const host = openStrictHostFinalization(options);
  options.generationSequence = 7;
  options.context.reviewRoundId = "other";
  options.captureChain.reverse();
  options.fills[0].fenceId = "9";
  const completion = host.completion("request-1");
  // A relative stop directory is resolved once, at open.
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(f.root);
  const relative = openStrictHostFinalization(f.options({ stopDirectory: path.basename(f.stopDirectory) }));
  process.chdir(storeRoot());
  assert.equal(relative.completion("request-1").stopEvidenceVersion, completion.stopEvidenceVersion);
  process.chdir(cwd);
  assert.equal(host.record(f.intentFor(completion.completionEvidenceVersion)), true);
});

linux("the evidence reader derives the record for the intent's own request", t => {
  const f = fixture(t);
  f.stops.registerGeneration(1);
  f.recordStop(1);
  const host = openStrictHostFinalization(f.options());
  const own = host.completion("request-7");
  assert.notEqual(own.completionEvidenceVersion, host.completion("request-1").completionEvidenceVersion);
  assert.equal(host.record(f.intentFor(own.completionEvidenceVersion, { requestId: "request-7" })), true);
});

linux("a receipt delivered through the stop-receipt child finalizes through the host caller", async t => {
  const f = fixture(t);
  f.stops.registerGeneration(1);
  const send = (receipt, enrollment) => receiveStopReceiptChild(
    Readable.from([Buffer.from(JSON.stringify({ format: STOP_RECEIPT_FORMAT, operation: "recordStopReceipt", receipt }))]),
    enrollment);
  const enrollment = { stopEvidenceDirectory: f.stopDirectory, expectedContext: { ...context },
    expectedGenerationSequence: 1, expectedFinalCaptureVersion: f.final.captureVersion };
  const unavailable = { kind: "rejected", code: "unavailable" };
  const host = openStrictHostFinalization(f.options());
  const before = fs.readFileSync(f.authorityFile);

  // A receipt for another capture is refused by the child's enrollment, and
  // first issuance still has no receipt to bind.
  const other = f.captureBody("return 3;");
  assert.deepEqual(await send(f.stopReceipt(1, other.captureVersion), enrollment), unavailable);
  refusesWith(() => host.completion("request-1"), "COMPLETION_STOP");

  // The enrolled receipt is recorded durably; an exact resend is idempotent.
  const reply = await send(f.stopReceipt(1), enrollment);
  assert.equal(reply.kind, "recorded");
  assert.deepEqual(await send(f.stopReceipt(1), enrollment), reply);

  // The host derives the completion record from exactly that receipt and finalizes.
  const completion = host.completion("request-1");
  assert.equal(completion.stopEvidenceVersion, reply.stopEvidenceVersion);
  const intent = f.intentFor(completion.completionEvidenceVersion);
  assert.deepEqual(fs.readFileSync(f.authorityFile), before);
  assert.equal(host.record(intent), true);

  // A differing receipt for the same generation conflicts and changes nothing.
  assert.deepEqual(await send({ ...f.stopReceipt(1), stopKind: "finalization-forced" }, enrollment), unavailable);
  assert.equal(host.completion("request-1").completionEvidenceVersion, completion.completionEvidenceVersion);

  // Once the next generation registers, gen 1 no longer finalizes freshly, but
  // the exact retry is still answered from the authority.
  f.stops.registerGeneration(2);
  refusesWith(() => host.completion("request-1"), "COMPLETION_STOP");
  assert.equal(host.record(intent), true);
});

linux("two approved rounds require earlier captures on first host finalization but not on exact retry", t => {
  const f = fixture(t, { rounds: 2 });
  assert.equal(f.approvedCaptures.length, 2);
  assert.notEqual(f.approvedCaptures[0].captureVersion, f.approvedCaptures[1].captureVersion);
  assert.deepEqual(f.roundHistory.map(entry => [entry.reviewRoundId, entry.closedBy]), [
    ["round-1", "reshape-1"],
    [context.reviewRoundId, null],
  ]);

  f.stops.registerGeneration(1);
  const receipt = f.recordStop(1);
  const host = openStrictHostFinalization(f.options());
  const completion = host.completion("request-1");
  assert.equal(completion.stopEvidenceVersion, receipt.stopEvidenceVersion);
  assert.equal(completion.finalCaptureVersion, f.final.captureVersion);
  const intent = f.intentFor(completion.completionEvidenceVersion);
  const before = fs.readFileSync(f.authorityFile);

  // Removing an earlier approved round's capture refuses first finalization without mutating the authority.
  const earlierFile = f.captureFile(f.approvedCaptures[0].captureVersion);
  const earlierBytes = fs.readFileSync(earlierFile);
  fs.rmSync(earlierFile);
  assert.equal(host.record(intent), false);
  assert.deepEqual(fs.readFileSync(f.authorityFile), before);

  // Restoring the exact retained capture allows first finalization to bind and record.
  fs.writeFileSync(earlierFile, earlierBytes);
  assert.equal(host.record(intent), true);
  const finalized = fs.readFileSync(f.authorityFile);
  assert.notDeepEqual(finalized, before);
  const plain = openHumanFinalOutputAuthority(f.authorityDirectory, { projectId, sessionId: context.sessionId },
    { captureDirectory: f.captureDirectory });
  assert.equal(plain.readFinalCapture(intent).captureVersion, f.final.captureVersion);

  // Deleting the earlier capture blob again still allows exact retry, while a fresh request refuses.
  fs.rmSync(earlierFile);
  assert.equal(host.record(intent), true);
  assert.equal(openStrictHostFinalization(f.options()).record(intent), true);
  assert.equal(host.record(f.intentFor(intent.completionEvidenceVersion, { requestId: "request-2" })), false);
  assert.deepEqual(fs.readFileSync(f.authorityFile), finalized);
});

// Opt in on Linux with Bubblewrap and pidfds. Only the fixture host may run this
// process: the stopped namespace has no access to the capture store or writer.
const runPythonProducer = process.platform === "linux" && process.env.SKEL_TEST_PYTHON_FINALIZATION === "1";
const producerProbe = fileURLToPath(new URL("./live/strict-python-finalization-probe.py", import.meta.url));
const writerProbe = fileURLToPath(new URL("../lib/strict-stop-receipt-writer.mjs", import.meta.url));
const retainStage = `
import fs from "node:fs";
import { captureStrictManifest } from ${JSON.stringify(new URL("../lib/strict-capture.mjs", import.meta.url).href)};
import { openCaptureStore } from ${JSON.stringify(new URL("../lib/strict-capture-store.mjs", import.meta.url).href)};
import { validateStrictCaptureWithoutPlaceholders } from ${JSON.stringify(new URL("../lib/strict-completion-content.mjs", import.meta.url).href)};
const [stage, captureDirectory] = process.argv.slice(1);
const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
try {
  const capture = validateStrictCaptureWithoutPlaceholders(captureStrictManifest(fd, [{ path: "plan.js", mode: "fenced" }]));
  process.stdout.write(openCaptureStore(captureDirectory).put(capture).captureVersion);
} finally {
  fs.closeSync(fd);
}
`;

function productionReply(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const reply = parseStopReceiptChildReply(JSON.parse(text));
  assert.ok(reply);
  assert.equal(JSON.stringify(reply), text);
  return reply;
}

const bindingWorker = fileURLToPath(new URL("./live/strict-launcher-binding-worker.mjs", import.meta.url));
// This ceiling catches a stuck fixture and leaves room for process startup under CPU contention.
const bindingWorkerTimeoutMs = 60_000;
const writerProbeTimeoutMs = 60_000;

function spawnFailureDetail(role, result) {
  const detail = result.error?.message ?? (result.signal ? `signal ${result.signal}` : result.stderr?.toString());
  return `${role}: ${detail}`;
}

function stageManagedFinalization(t) {
  const directory = fs.mkdtempSync(path.join(storeRoot(), "skel-protected-finalize-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const identity = "offline-finalization";
  const history = path.join(directory, "history");
  const runWorker = (role, args = [], descriptors = [], flags = []) => spawnSync(process.execPath,
    [...flags, bindingWorker, role, role === "prepare-finalization" ? directory : history, identity, ...args], {
      timeout: bindingWorkerTimeoutMs, maxBuffer: 16384, env: {}, stdio: ["ignore", "pipe", "pipe", ...descriptors],
    });
  const checkedWorker = (role, args, descriptors) => {
    const child = runWorker(role, args, descriptors);
    assert.equal(child.status, 0, `${role}: ${child.error?.message ?? child.stderr?.toString()}`);
    return child.stdout;
  };

  checkedWorker("prepare-finalization");
  const { reviewVersion, captureVersion } = JSON.parse(fs.readFileSync(path.join(directory, "expected.json"), "utf8"));
  const enrolled = JSON.parse(checkedWorker("enroll-finalization", [JSON.stringify({ reviewVersion, captureVersion }), "1"]));
  assert.deepEqual(JSON.parse(checkedWorker("revoke-finalization", [JSON.stringify({
    reviewRoundId: enrolled.context.reviewRoundId, captureVersion,
  }), "1"])), { kind: "admissions-revoked" });

  const stage = path.join(directory, "stage-offline");
  checkedWorker("materialize-approved", [stage, reviewVersion, captureVersion]);
  const plan = path.join(stage, "plan.js");
  const original = fs.readFileSync(plan, "utf8");
  const completed = original.replace('\nthrow Error("SKEL_TODO");\n', "\nreturn 2;\n");
  assert.notEqual(completed, original);
  fs.writeFileSync(plan, completed);
  const stageFd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  let finalCaptureVersion;
  try {
    ({ captureVersion: finalCaptureVersion } = JSON.parse(checkedWorker("retain-finalization-capture", ["3", "1"], [stageFd])));
  } finally {
    fs.closeSync(stageFd);
  }
  assert.notEqual(finalCaptureVersion, captureVersion);

  const { context: stopContext, generationSequence } = enrolled;
  const enrollment = { stopEvidenceDirectory: path.join(directory, "stop-evidence"), expectedContext: stopContext,
    expectedGenerationSequence: generationSequence, expectedFinalCaptureVersion: finalCaptureVersion };
  // The default suite supplies known fixture evidence. Kernel stop proof is covered by the opt-in run below.
  const fixtureReceipt = fixtureStopReceipt(generationSequence, finalCaptureVersion, stopContext);
  const request = Buffer.from(JSON.stringify({ format: STOP_RECEIPT_FORMAT, operation: "recordStopReceipt", receipt: fixtureReceipt }));
  const writer = spawnSync(process.execPath, [writerProbe, JSON.stringify(enrollment)], {
    // Allow Node ESM + fsync startup headroom on loaded CI.
    input: request, timeout: writerProbeTimeoutMs, maxBuffer: 16384, env: {},
  });
  assert.equal(writer.status, 0, spawnFailureDetail("stop-receipt-writer", writer));
  const receipt = productionReply(writer.stdout);
  assert.equal(receipt.kind, "recorded");
  const args = [JSON.stringify({ generationSequence, finalCaptureVersion, stopEvidenceVersion: receipt.stopEvidenceVersion }), "1"];
  return { directory, completed, receipt, args, runWorker, checkedWorker };
}

function checkManagedSelection(t, role) {
  const { directory, completed, receipt, args, runWorker } = stageManagedFinalization(t);
  const worker = runWorker(role, [...args, "3"], ["pipe"]);
  assert.equal(worker.status, 0, spawnFailureDetail(role, worker));
  const result = JSON.parse(worker.stdout);
  const stages = worker.output[3];
  assert.equal(stages.length, role === "check-finalization-retries" ? 0 : 40);
  let previous = 0;
  for (let offset = 0; offset < stages.length; offset += 5) {
    assert.equal(stages[offset], offset / 5 + 1);
    const entered = stages.readUInt32BE(offset + 1);
    assert.ok(entered >= previous);
    previous = entered;
  }
  const expected = { finalCaptureVersion: receipt.finalCaptureVersion, stopEvidenceVersion: receipt.stopEvidenceVersion };
  if (role === "check-finalization-retries") {
    expected.retries = {
      beforeRecord: { kind: "unavailable" }, beforeSelection: { kind: "selection", current: null },
      reopenedCapture: receipt.finalCaptureVersion, recordedAgain: true, repeatedBegin: "completed",
    };
  }
  assert.deepEqual(result, expected);
  const pointer = JSON.parse(fs.readFileSync(path.join(directory, "managed-publication", "current.json"), "utf8"));
  assert.equal(fs.readFileSync(path.join(directory, "managed-outputs", pointer.outputVersion, "plan.js"), "utf8"), completed);
}

linux("the protected finalization worker selects the managed version from retained stage bytes", t => {
  checkManagedSelection(t, "verify-finalization-receipt");
});

linux("managed finalization refuses early publication and accepts exact retries on disk", t => {
  checkManagedSelection(t, "check-finalization-retries");
});

linux("the protected finalization worker refuses a mismatched final read of the selected bytes", t => {
  const { directory, args, runWorker } = stageManagedFinalization(t);
  const outputs = path.join(directory, "managed-outputs");
  const mismatch = `skel-fixture-final-read-mismatch`;
  const preload = `import fs from 'node:fs';
    import path from 'node:path';
    const read = fs.readFileSync;
    fs.readFileSync = function (file, encoding) {
      const value = read.call(this, file, encoding);
      if (typeof file === 'string' && encoding === 'utf8' && path.basename(file) === 'plan.js'
          && path.dirname(path.dirname(file)) === ${JSON.stringify(outputs)}) return ${JSON.stringify(mismatch)};
      return value;
    };`;
  const result = runWorker("verify-finalization-receipt", args, [], ["--import", `data:text/javascript,${encodeURIComponent(preload)}`]);
  assert.equal(result.status, 1, spawnFailureDetail("verify-finalization-receipt (mismatch)", result));
  assert.match(result.stderr.toString(), /skel-fixture-final-read-mismatch/);
  assert.equal(result.stdout.length, 0);
});

for (const [mode, stopKind] of [["cooperative", "finalization-graceful"], ["stubborn", "finalization-forced"]]) {
  for (const supervisorOwnsWriter of [false, true]) {
    const hostPath = supervisorOwnsWriter ? "host supervisor" : "fixture writer";
    test(`Python ${mode} stop evidence finalizes through the ${hostPath}`, { skip: !runPythonProducer }, t => {
      const f = fixture(t, { fileName: "plan.js", deferFinalCapture: true });
      fs.writeFileSync(path.join(f.stage, "context.txt"), "Offline finalization fixture\n");
      const captureVersion = f.final.captureVersion;
      assert.throws(() => openCaptureStore(f.captureDirectory).get(captureVersion), { code: "ENOENT" });
      f.stops.registerGeneration(1);
      const authorityBefore = fs.readFileSync(f.authorityFile);
      const host = openStrictHostFinalization(f.options());
      const writerArgs = supervisorOwnsWriter ? [f.stopDirectory] : [];
      const produced = spawnSync("/usr/bin/python3", ["-I", producerProbe, process.execPath, retainStage,
        f.root, f.stage, f.captureDirectory, JSON.stringify(context), mode, ...writerArgs],
        { timeout: 60_000, maxBuffer: 65536, env: {} });
      assert.equal(produced.status, 0, spawnFailureDetail("python-finalization-probe", produced));
      assert.equal(openCaptureStore(f.captureDirectory).get(captureVersion).captureVersion, captureVersion);

      const enrollment = { stopEvidenceDirectory: f.stopDirectory, expectedContext: context,
        expectedGenerationSequence: 1, expectedFinalCaptureVersion: captureVersion };
      const send = expected => {
        const writer = spawnSync(process.execPath, [writerProbe, JSON.stringify(expected)], {
          // Allow Node ESM + fsync startup headroom on loaded CI.
          input: produced.stdout, timeout: writerProbeTimeoutMs, killSignal: "SIGKILL", maxBuffer: STOP_RECEIPT_REPLY_MAX_BYTES, env: {},
        });
        assert.equal(writer.status, 0, spawnFailureDetail("stop-receipt-writer", writer));
        return productionReply(writer.stdout);
      };
      assert.deepEqual(fs.readFileSync(f.authorityFile), authorityBefore);
      let reply;
      if (supervisorOwnsWriter) {
        reply = productionReply(produced.stdout);
      } else {
        assert.deepEqual(send({ ...enrollment, expectedGenerationSequence: 2 }), { kind: "rejected", code: "unavailable" });
        assert.deepEqual(send({ ...enrollment, expectedFinalCaptureVersion: f.approved.captureVersion }),
          { kind: "rejected", code: "unavailable" });
        refusesWith(() => host.completion("request-1"), "COMPLETION_STOP");
        reply = send(enrollment);
        const producedReceipt = parseStopReceiptRequest(produced.stdout);
        assert.ok(producedReceipt);
        assert.equal(reply.stopEvidenceVersion, producedReceipt.stopEvidenceVersion);
        assert.equal(producedReceipt.stopKind, stopKind);
        assert.deepEqual(producedReceipt.provedMembersExited, ["child", "escapee", "init", "worker"]);
        assert.deepEqual(send(enrollment), reply);
      }
      assert.equal(reply.kind, "recorded");
      const receiptKey = { generationSequence: 1, finalCaptureVersion: captureVersion };
      const reopened = openStrictStopReceiptStore(f.stopDirectory, context).readFinalizationReceipt(receiptKey);
      assert.equal(reopened.stopEvidenceVersion, reply.stopEvidenceVersion);

      const completion = host.completion("request-1");
      assert.equal(completion.stopEvidenceVersion, reply.stopEvidenceVersion);
      assert.equal(completion.finalCaptureVersion, captureVersion);
      const intent = f.intentFor(completion.completionEvidenceVersion);
      assert.deepEqual(fs.readFileSync(f.authorityFile), authorityBefore);
      assert.equal(host.record(intent), true);
      const finalized = fs.readFileSync(f.authorityFile);
      assert.notDeepEqual(finalized, authorityBefore);
      const reopenedAuthority = openHumanFinalOutputAuthority(f.authorityDirectory, { projectId, sessionId: context.sessionId },
        { captureDirectory: f.captureDirectory });
      assert.equal(reopenedAuthority.readFinalCapture(intent).captureVersion, captureVersion);
      f.stops.registerGeneration(2);
      refusesWith(() => host.completion("request-1"), "COMPLETION_STOP");
      assert.equal(openStrictHostFinalization(f.options()).record(intent), true);
      assert.deepEqual(fs.readFileSync(f.authorityFile), finalized);
    });
  }
}
