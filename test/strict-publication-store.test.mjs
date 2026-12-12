import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { publicationJournalFile } from "../lib/strict-authority-file.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../lib/strict-completion-content.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { createMockFinalOutputEvidenceReader, createStrictCompletionRecord, finalOutputEvidence }
  from "../lib/strict-completion-record.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { createHumanAuthorityStore, openHumanFinalOutputAuthority } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY, parseHumanAuthorityRecord } from "../lib/strict-human-authority.mjs";
import { deriveRoundHistoryFromAuthority } from "../lib/strict-round-history.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createStrictOutputStore } from "../lib/strict-output-store.mjs";
import { enrollStrictProtectedPublicationStore, openStrictProtectedPublicationStore } from "../lib/strict-protected-publication.mjs";
import { createStrictPublicationJournal } from "../lib/strict-publication-journal.mjs";
import { createStrictPublicationStore, enrollStrictPublicationHostStore, openStrictPublicationHostStore,
  openStrictPublicationStore } from "../lib/strict-publication-store.mjs";
import { createStrictStopReceiptStore, openStrictStopReceiptStore, STOP_RECEIPT_FORMAT } from "../lib/strict-stop-receipt-store.mjs";

const linux = { skip: process.platform !== "linux" };
const projectId = "publication-example";
const digest = digit => digit.repeat(64);
const next = { projectId, publicationId: "pub-1", sequence: 1, outputVersion: digest("a") };
const intent = {
  requestId: "request-1", sessionId: "session", reviewRoundId: "round", approvedVersion: digest("1"),
  approvedCaptureVersion: digest("2"), finalCaptureVersion: digest("3"),
  coveragePolicyVersion: digest("4"), completionEvidenceVersion: digest("5"),
  previous: null, next,
};
const unavailable = { kind: "unavailable" };
const pending = { kind: "pending", next };
const selected = { kind: "selection", current: next };

const hostOptions = {
  projectId,
  verifyVersion: value => value.outputVersion === next.outputVersion,
  verifyIntent: value => value.finalCaptureVersion === intent.finalCaptureVersion,
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-managed-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "publication");
  const options = { ...hostOptions, projectKey: Buffer.alloc(32, 7) };
  const open = (operations, overrides) => openStrictPublicationStore(directory, { ...options, ...overrides }, operations);
  return { root, directory, open, create: operations => createStrictPublicationStore(directory, options, operations) };
}

function protectedFixture(t, { withPrevious = false, differentOutput = false, differentPolicy = false, completionRecord = false } = {}) {
  const { root, directory } = fixture(t);
  const context = { projectId, sessionId: intent.sessionId };
  const authorityDirectory = path.join(root, "authority");
  const captureDirectory = path.join(root, "captures");
  const stage = path.join(root, "stage");
  const file = path.join(stage, "file.js");
  const outputDirectory = path.join(root, "versions");
  fs.mkdirSync(stage);
  const capture = () => {
    const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { return captureStrictManifest(fd, [{ path: "file.js", mode: "fenced" }]); }
    finally { fs.closeSync(fd); }
  };
  const body = work => `// SKEL[1] body\n${work}\n// /SKEL[1]\n`;
  fs.writeFileSync(file, body(completionRecord ? "throw Error('SKEL_TODO');" : "return 1;"));
  const captures = createCaptureStore(captureDirectory);
  const approved = captures.put(capture());
  const state = { ...context, protocolVersion: 2, reviewRoundId: intent.reviewRoundId, phase: "skeleton", revision: 0,
    reviewVersion: approved.shapeVersion, captureVersion: approved.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const key = Buffer.alloc(32, 7);
  const writer = createHumanAuthorityStore(authorityDirectory, { state, policy: {
    policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10,
  } }, { captureStore: captures, observeUnderLock: capture, keyBytes: () => key });
  const code = deriveHumanCode(state, "approve", key);
  assert.equal(writer.verifyAndCommit({ requestId: "approve", action: "approve", code }).kind, "committed");
  const approvedBody = fs.readFileSync(file);
  // A fresh history for the same session and approved pair, approved under
  // another request ID (a rewritten history); returns its record text.
  const reenroll = requestId => {
    const finalBody = fs.readFileSync(file);
    fs.writeFileSync(file, approvedBody);
    try {
      const otherDirectory = path.join(root, `authority-${requestId}`);
      const other = createHumanAuthorityStore(otherDirectory, { state, policy: {
        policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10,
      } }, { captureStore: captures, observeUnderLock: capture, keyBytes: () => key });
      assert.equal(other.verifyAndCommit({ requestId, action: "approve", code }).kind, "committed");
      assert.equal(other.endSession({ requestId: "end" }).kind, "admissions-revoked");
      return fs.readFileSync(path.join(otherDirectory, "human-authority.json"), "utf8");
    } finally { fs.writeFileSync(file, finalBody); }
  };
  fs.writeFileSync(file, body("return 2;"));
  const final = captures.put(validateStrictCaptureWithoutPlaceholders(capture()));
  const outputs = createStrictOutputStore(outputDirectory);
  const policy = STRICT_ENUMERATION_POLICY_IDENTITY;
  const finalOutput = outputs.put(final, policy);
  const earlierOutput = withPrevious || differentOutput ? outputs.put(approved, policy) : null;
  const previous = withPrevious ? { ...next, publicationId: "previous", outputVersion: earlierOutput.outputVersion } : null;
  const outputVersion = differentOutput ? earlierOutput.outputVersion : finalOutput.outputVersion;
  const authorityRecord = parseHumanAuthorityRecord(JSON.parse(fs.readFileSync(path.join(authorityDirectory, "human-authority.json"), "utf8")));
  const { roundHistoryVersion } = deriveRoundHistoryFromAuthority(authorityRecord.authority, authorityRecord.context);
  const request = { ...intent, approvedVersion: approved.shapeVersion, approvedCaptureVersion: approved.captureVersion,
    finalCaptureVersion: final.captureVersion, coveragePolicyVersion: differentPolicy ? digest("9") : policy, roundHistoryVersion, previous,
    next: { ...next, sequence: (previous?.sequence ?? 0) + 1, outputVersion } };
  // Mock host completion record, re-derived from the retained private captures.
  const completionFrom = (readStopEvidence, requestId = request.requestId) => createStrictCompletionRecord({
    requestId, context: { projectId, sessionId: intent.sessionId, reviewRoundId: intent.reviewRoundId },
    captures: [captures.get(approved.captureVersion), captures.get(final.captureVersion)],
    fills: [{ path: "file.js", fenceId: "1" }], coveragePolicyVersion: policy, readStopEvidence,
  });
  const completionFor = (stopEvidenceVersion, requestId) =>
    completionFrom(finalCaptureVersion => ({ finalCaptureVersion, stopEvidenceVersion }), requestId);
  if (completionRecord) request.completionEvidenceVersion = completionFor(digest("c")).completionEvidenceVersion;
  const evidenceFor = value => ({ requestId: value.requestId, ...context, reviewRoundId: value.reviewRoundId, approvedVersion: value.approvedVersion,
    approvedCaptureVersion: value.approvedCaptureVersion, finalCaptureVersion: value.finalCaptureVersion,
    outputVersion: value.next.outputVersion, coveragePolicyVersion: value.coveragePolicyVersion,
    completionEvidenceVersion: value.completionEvidenceVersion });
  const evidence = { value: evidenceFor(request) };
  const authorityFile = path.join(authorityDirectory, "human-authority.json");
  const lock = path.join(authorityDirectory, ".authority-lock");
  const writeTrace = [];
  const fsync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, "fsyncSync", fd => {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (path.dirname(target) === authorityDirectory && /^\.authority-.*\.tmp$/.test(path.basename(target))) {
      assert.equal(fs.existsSync(lock), true);
      writeTrace.push("temp sync");
    }
    fsync(fd);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === authorityFile) {
      assert.equal(fs.existsSync(lock), true);
      writeTrace.push("install");
    }
    rename(from, to);
  });
  const finalization = openHumanFinalOutputAuthority(authorityDirectory, context, {
    captureDirectory,
    readFinalOutputEvidence(id) {
      assert.equal(id, request.requestId);
      assert.equal(fs.existsSync(lock), true);
      return evidence.value;
    },
  });
  const options = { projectId, outputDirectory, lookupEnrollment: value => value.sessionId === context.sessionId
    ? { authorityDirectory, captureDirectory } : null };
  return { directory, captureDirectory, authorityFile, writeTrace, writer, finalization, request, evidence, evidenceFor, reenroll,
    completionFor, completionFrom,
    options, file, output: path.join(outputDirectory, outputVersion, "file.js"), outputs,
    journal: path.join(directory, "publication-journal") };
}

test("protected publication requires the authority's own round-history digest", linux, t => {
  const { directory, authorityFile, writer, finalization, request, options, journal } = protectedFixture(t);
  const publication = enrollStrictProtectedPublicationStore(directory, options);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const before = fs.readFileSync(authorityFile), empty = fs.readFileSync(journal);
  // A legacy intent (no digest) and a wrong digest both refuse first issuance.
  const { roundHistoryVersion, ...legacy } = request;
  for (const value of [legacy, { ...request, roundHistoryVersion: digest("6") }]) {
    assert.equal(finalization.record(value), false);
    assert.deepEqual(fs.readFileSync(authorityFile), before);
    assert.deepEqual(publication.begin(value), unavailable);
    assert.deepEqual(fs.readFileSync(journal), empty);
  }
  // The exact digest records a v3 final output and publishes into a format-2 journal.
  assert.equal(finalization.record(request), true);
  assert.equal(JSON.parse(fs.readFileSync(authorityFile, "utf8")).format, "skel-private-human-record-v3");
  assert.equal(publication.begin(request).kind, "pending");
  const sealed = JSON.parse(fs.readFileSync(journal).subarray(65).toString("utf8"));
  assert.equal(sealed.format, 2);
  assert.equal(sealed.pending.roundHistoryVersion, roundHistoryVersion);
  // Once recorded, the legacy shape of the same request still refuses.
  assert.equal(finalization.record(legacy), false);
});

test("round history vector 12: a rewritten history refuses pending publication, not a completed retry", linux, t => {
  const { directory, authorityFile, writer, finalization, request, options, journal, reenroll } = protectedFixture(t);
  const publication = enrollStrictProtectedPublicationStore(directory, options);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(finalization.record(request), true);
  const finalized = fs.readFileSync(authorityFile);
  const { finalOutput } = JSON.parse(finalized);
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  const sealed = fs.readFileSync(journal);
  // Same session, round and approved pair, but a different history (approved
  // under another request ID), carrying the original final output. Only the
  // round-history digest tells the two apart.
  const rewritten = { ...JSON.parse(reenroll("approve-rewritten")), format: "skel-private-human-record-v3", finalOutput };
  assert.equal(parseHumanAuthorityRecord(rewritten), null);
  const { roundHistoryVersion: _, ...withoutHistory } = finalOutput;
  assert.ok(parseHumanAuthorityRecord({ ...rewritten, format: "skel-private-human-record-v2", finalOutput: withoutHistory }),
    "the rewrite is otherwise coherent");
  fs.writeFileSync(authorityFile, JSON.stringify(rewritten));
  // Pending: begin and recovery re-check the authority, so the rewrite refuses both.
  const reopened = openStrictProtectedPublicationStore(directory, options);
  assert.deepEqual(reopened.begin(request), unavailable);
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), sealed);
  assert.equal(fs.existsSync(path.join(directory, "current.json")), false);
  // Completed: the sealed outcome is returned unchanged after the rewrite (the documented gap).
  fs.writeFileSync(authorityFile, finalized);
  assert.deepEqual(reopened.recover(), { kind: "selection", current: request.next });
  fs.writeFileSync(authorityFile, JSON.stringify(rewritten));
  assert.deepEqual(reopened.begin(request), { kind: "completed", next: request.next });
});

test("round history vector 13: a pending format-1 legacy intent backed by a v2 record still recovers", linux, t => {
  const { directory, authorityFile, writer, finalization, request, options, journal } = protectedFixture(t);
  enrollStrictProtectedPublicationStore(directory, options);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(finalization.record(request), true);
  // Rewrite as an older deployment left it: a v2 human record with a legacy final
  // output, and a format-1 journal (v1 domain) holding that intent as pending.
  const { roundHistoryVersion, ...legacy } = request;
  const v3 = JSON.parse(fs.readFileSync(authorityFile, "utf8"));
  const { roundHistoryVersion: _, ...legacyOutput } = v3.finalOutput;
  fs.writeFileSync(authorityFile, JSON.stringify({ ...v3, format: "skel-private-human-record-v2", finalOutput: legacyOutput }));
  const key = fs.readFileSync(path.join(directory, "publication-key"));
  const canonical = createStrictPublicationJournal(projectId, key);
  const staged = canonical.begin(canonical.createEmpty(), legacy).bytes;
  const payload = JSON.stringify({ ...JSON.parse(staged.subarray(65).toString("utf8")), format: 1 });
  const mac = createHmac("sha256", key).update("skel/strict-publication-journal/v1\0").update(payload).digest("hex");
  fs.writeFileSync(journal, mac + "\n" + payload);
  key.fill(0);
  const reopened = openStrictProtectedPublicationStore(directory, options);
  // The digest-carrying form of the request: the v2 authority refuses it, and
  // the journal refuses it as a reuse of the pending legacy request ID.
  assert.equal(finalization.matches(request), false);
  assert.deepEqual(reopened.begin(request), unavailable);
  assert.deepEqual(reopened.recover(), { kind: "selection", current: legacy.next });
  assert.deepEqual(reopened.begin(legacy), { kind: "completed", next: legacy.next });
  assert.equal(JSON.parse(fs.readFileSync(journal).subarray(65).toString("utf8")).format, 2, "recovery reseals as format 2");
});

test("protected publication binds durable approval and final output through restart", linux, t => {
  const { directory, authorityFile, captureDirectory, writeTrace, writer, finalization, request, evidence, evidenceFor,
    options, file, output, journal } = protectedFixture(t);
  assert.throws(() => enrollStrictProtectedPublicationStore(directory, { ...options, verifyVersion: () => true }), /owns.*version verification/);
  const publication = enrollStrictProtectedPublicationStore(directory, options);
  const empty = fs.readFileSync(journal);
  assert.equal(finalization.record(request), false, "live decision admission must remain ineligible");
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const beforeFinalization = fs.readFileSync(authorityFile);
  for (const mismatched of [{ ...request, reviewRoundId: "other-round" },
    { ...request, finalCaptureVersion: request.approvedCaptureVersion }]) {
    evidence.value = evidenceFor(mismatched);
    assert.equal(finalization.record(mismatched), false);
  }
  for (const field of ["completionEvidenceVersion", "coveragePolicyVersion"]) {
    evidence.value = { ...evidenceFor(request), [field]: digest("9") };
    assert.equal(finalization.record(request), false, `${field} must match protected evidence`);
  }
  assert.deepEqual(fs.readFileSync(authorityFile), beforeFinalization);
  assert.deepEqual(publication.begin(request), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);

  evidence.value = evidenceFor(request);
  assert.deepEqual(writeTrace, []);
  assert.equal(finalization.record(request), true);
  assert.deepEqual(writeTrace, ["temp sync", "install"]);
  evidence.value = null;
  assert.equal(finalization.record(request), true, "exact retries use the durable authority receipt");
  const altered = { ...request, next: { ...request.next, publicationId: "other-publication" } };
  assert.equal(finalization.record(altered), false);
  assert.deepEqual(publication.begin(altered), unavailable);
  const versionDirectory = path.dirname(output);
  const held = versionDirectory + ".held";
  fs.renameSync(versionDirectory, held);
  assert.deepEqual(publication.begin(request), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);
  fs.renameSync(held, versionDirectory);
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  const recorded = fs.readFileSync(journal);
  assert.equal(writer.endSession({ requestId: "end-again" }).kind, "admissions-revoked");
  // Vector 9: after only a core-free command, the exact retry still binds the same digest.
  assert.equal(finalization.record(request), true);
  const retained = fs.readFileSync(authorityFile);
  assert.equal(JSON.parse(retained).finalOutput.next.publicationId, request.next.publicationId);
  assert.equal(writer.state().admissions, "revoked", "the normal authority handle can replay the extended record");
  fs.unlinkSync(authorityFile);
  const reopened = openStrictProtectedPublicationStore(directory, options);
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), recorded);
  assert.equal(fs.existsSync(path.join(directory, "current.json")), false);

  const invalid = JSON.parse(retained);
  invalid.finalOutput.reviewRoundId = "other-round";
  fs.writeFileSync(authorityFile, JSON.stringify(invalid), { mode: 0o600 });
  evidence.value = evidenceFor(request);
  assert.equal(finalization.record(request), false, "corrupt final authority must not be replaced");
  assert.deepEqual(JSON.parse(fs.readFileSync(authorityFile)), invalid);
  assert.deepEqual(reopened.recover(), unavailable);

  fs.writeFileSync(authorityFile, retained);
  const finalCaptureFile = path.join(captureDirectory, `${request.finalCaptureVersion}.json`);
  const finalCaptureBytes = fs.readFileSync(finalCaptureFile);
  fs.unlinkSync(finalCaptureFile);
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), recorded);
  fs.writeFileSync(finalCaptureFile, finalCaptureBytes, { mode: 0o600 });
  fs.renameSync(versionDirectory, held);
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), recorded);
  assert.equal(fs.existsSync(path.join(directory, "current.json")), false);
  fs.renameSync(held, versionDirectory);

  fs.writeFileSync(output, "wrong bytes");
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), recorded);
  assert.equal(fs.existsSync(path.join(directory, "current.json")), false);
  fs.copyFileSync(file, output);
  assert.deepEqual(reopened.recover(), { kind: "selection", current: request.next });
  assert.deepEqual(reopened.begin(request), { kind: "completed", next: request.next });
  fs.writeFileSync(output, "wrong bytes\n");
  assert.deepEqual(reopened.resolve(), unavailable);
  assert.deepEqual(reopened.begin(request), unavailable);
});

for (const [field, fixtureOptions] of [["output", { differentOutput: true }], ["policy", { differentPolicy: true }]]) {
  test(`a matching protected receipt cannot select under a different ${field}`, linux, t => {
    const { directory, writer, finalization, request, options, outputs, journal } = protectedFixture(t, fixtureOptions);
    assert.equal(outputs.get(request.next.outputVersion).outputVersion, request.next.outputVersion);
    assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
    assert.equal(finalization.record(request), true);
    const publication = enrollStrictProtectedPublicationStore(directory, options);
    const empty = fs.readFileSync(journal);
    assert.deepEqual(publication.begin(request), unavailable);
    assert.deepEqual(fs.readFileSync(journal), empty);
    assert.equal(fs.existsSync(path.join(directory, "current.json")), false);
  });
}

test("a host completion record supplies the exact protected final-output evidence", linux, t => {
  const { directory, authorityFile, writer, finalization, request, evidence, completionFor, options, output } =
    protectedFixture(t, { completionRecord: true });
  const record = completionFor(digest("c"));
  assert.equal(record.requestId, request.requestId);
  assert.equal(record.outputVersion, request.next.outputVersion);
  assert.equal(record.finalCaptureVersion, request.finalCaptureVersion);
  const publication = enrollStrictProtectedPublicationStore(directory, options);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const before = fs.readFileSync(authorityFile);

  // A record over different stop evidence is a different completion: refused.
  evidence.value = finalOutputEvidence(completionFor(digest("d")));
  assert.equal(finalization.record(request), false);
  // A record produced for another request, returned for this one: refused even
  // though every capture and output field matches.
  const elsewhere = completionFor(digest("c"), "other-request");
  evidence.value = { ...finalOutputEvidence(elsewhere), completionEvidenceVersion: request.completionEvidenceVersion };
  assert.equal(finalization.record(request), false);
  evidence.value = finalOutputEvidence(elsewhere);
  assert.equal(finalization.record(request), false);
  // No record for this request: refused.
  const read = createMockFinalOutputEvidenceReader([record, elsewhere]);
  evidence.value = read("unknown-request");
  assert.equal(finalization.record(request), false);
  assert.deepEqual(fs.readFileSync(authorityFile), before, "refusals leave the authority unchanged");
  assert.deepEqual(publication.begin(request), unavailable);

  evidence.value = read(request.requestId);
  assert.equal(finalization.record(request), true);
  evidence.value = null;
  assert.equal(finalization.record(request), true, "an exact retry uses the durable receipt, not the evidence source");
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  assert.deepEqual(publication.recover(), { kind: "selection", current: request.next });
  assert.equal(fs.readFileSync(output, "utf8"), "// SKEL[1] body\nreturn 2;\n// /SKEL[1]\n");
});

test("reopened stop evidence binds protected publication to the exact generation", linux, t => {
  const { directory, authorityFile, captureDirectory, writer, finalization, request, evidence, completionFrom, options, journal } =
    protectedFixture(t, { completionRecord: true });
  const publication = enrollStrictProtectedPublicationStore(directory, options);
  const context = { projectId, sessionId: request.sessionId, reviewRoundId: request.reviewRoundId };
  const stopDirectory = path.join(path.dirname(directory), "stop-evidence");
  const stops = createStrictStopReceiptStore(stopDirectory, context);
  let reopened = openStrictStopReceiptStore(stopDirectory, context);
  const readStopEvidence = generationSequence => finalCaptureVersion => {
    const stopped = reopened.readFinalizationReceipt({ generationSequence, finalCaptureVersion });
    return stopped && { finalCaptureVersion: stopped.finalCaptureVersion, stopEvidenceVersion: stopped.stopEvidenceVersion };
  };
  // Deterministic offline facts stand in for a supervisor observation.
  function recordStop(generationSequence) {
    const init = { pid: 1002, startTime: "12346" };
    return stops.recordStopReceipt({
      format: STOP_RECEIPT_FORMAT, ...context, generationSequence, finalCaptureVersion: request.finalCaptureVersion,
      bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[4026531836]", sinceTicks: 100,
      outer: { pid: 1001, startTime: "12345" }, init,
      members: [{ role: "init", ...init }, { role: "worker", pid: 1003, startTime: "12347" }],
      wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"],
      namespaceScanEmpty: true, provedAtBootNs: 987654321 + generationSequence, stopKind: "finalization-graceful",
    });
  }

  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const authorityBefore = fs.readFileSync(authorityFile);
  const journalBefore = fs.readFileSync(journal);
  stops.registerGeneration(1);
  const first = recordStop(1);
  assert.equal(completionFrom(readStopEvidence(1)).stopEvidenceVersion, first.stopEvidenceVersion);
  stops.registerGeneration(2);
  reopened = openStrictStopReceiptStore(stopDirectory, context);
  assert.throws(() => completionFrom(readStopEvidence(1)), { code: "COMPLETION_STOP" });
  assert.throws(() => completionFrom(readStopEvidence(2)), { code: "COMPLETION_STOP" });
  evidence.value = null;
  assert.equal(finalization.record(request), false);
  assert.deepEqual(publication.begin(request), unavailable);
  assert.deepEqual(fs.readFileSync(authorityFile), authorityBefore);
  assert.deepEqual(fs.readFileSync(journal), journalBefore);
  assert.equal(fs.existsSync(path.join(directory, "current.json")), false);

  const second = recordStop(2);
  reopened = openStrictStopReceiptStore(stopDirectory, context);
  assert.throws(() => completionFrom(readStopEvidence(1)), { code: "COMPLETION_STOP" });
  const completion = completionFrom(readStopEvidence(2));
  assert.equal(completion.finalCaptureVersion, request.finalCaptureVersion);
  assert.equal(completion.stopEvidenceVersion, second.stopEvidenceVersion);
  assert.notEqual(completion.stopEvidenceVersion, first.stopEvidenceVersion);
  request.completionEvidenceVersion = completion.completionEvidenceVersion;
  evidence.value = finalOutputEvidence(completion);
  assert.equal(finalization.record(request), true);
  evidence.value = null;
  const resumed = openHumanFinalOutputAuthority(path.dirname(authorityFile), { projectId, sessionId: request.sessionId },
    { captureDirectory });
  assert.equal(resumed.record(request), true);
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  assert.deepEqual(openStrictProtectedPublicationStore(directory, options).recover(), { kind: "selection", current: request.next });
});

test("protected begin and recovery require the installed predecessor", linux, t => {
  const { directory, writer, finalization, request, options, journal } = protectedFixture(t, { withPrevious: true });
  const { previous } = request;
  const seeded = enrollStrictPublicationHostStore(directory, { projectId, verifyIntent: () => true,
    verifyVersion: value => value.outputVersion === previous.outputVersion });
  assert.deepEqual(seeded.begin({ ...intent, requestId: "previous", next: previous }), { kind: "pending", next: previous });
  assert.deepEqual(seeded.recover(), { kind: "selection", current: previous });
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(finalization.record(request), true);

  const publication = openStrictProtectedPublicationStore(directory, options);
  const installed = path.join(options.outputDirectory, previous.outputVersion);
  const held = installed + ".held";
  const settled = fs.readFileSync(journal);
  fs.renameSync(installed, held);
  assert.deepEqual(publication.begin(request), unavailable);
  assert.deepEqual(fs.readFileSync(journal), settled);
  fs.renameSync(held, installed);
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  const recorded = fs.readFileSync(journal);
  fs.renameSync(installed, held);
  assert.deepEqual(publication.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(journal), recorded);
  fs.renameSync(held, installed);
  assert.deepEqual(publication.recover(), { kind: "selection", current: request.next });
});

test("protected recovery rechecks authority when the pending pointer is already visible", linux, t => {
  const moveFixtureFile = fs.renameSync;
  const { directory, authorityFile, writer, finalization, request, options, journal } = protectedFixture(t);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(finalization.record(request), true);

  const current = path.join(directory, "current.json");
  const heldAuthority = authorityFile + ".held";
  const renames = [];
  const rename = fs.renameSync;
  let interrupt = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === current || to === journal) renames.push(to);
    if (to === current && interrupt) throw Error("injected interruption after pointer replacement");
  });
  let currentSyncs = 0;
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", fd => {
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === current) currentSyncs++;
    sync(fd);
  });

  const publication = enrollStrictProtectedPublicationStore(directory, options);
  assert.deepEqual(publication.begin(request), { kind: "pending", next: request.next });
  const pendingBytes = fs.readFileSync(journal);
  renames.length = 0;
  assert.deepEqual(publication.recover(), unavailable);
  assert.deepEqual(renames, [current]);
  const pointerBytes = fs.readFileSync(current);
  assert.deepEqual(JSON.parse(pointerBytes), request.next);
  assert.deepEqual(fs.readFileSync(journal), pendingBytes);

  interrupt = false;
  renames.length = 0;
  moveFixtureFile(authorityFile, heldAuthority);
  assert.deepEqual(publication.recover(), unavailable);
  const reopened = openStrictProtectedPublicationStore(directory, options);
  assert.deepEqual(reopened.resolve(), unavailable);
  assert.deepEqual(reopened.recover(), unavailable);
  assert.deepEqual(renames, []);
  assert.equal(currentSyncs, 0);
  assert.deepEqual(fs.readFileSync(journal), pendingBytes);
  assert.deepEqual(fs.readFileSync(current), pointerBytes);

  moveFixtureFile(heldAuthority, authorityFile);
  const selection = { kind: "selection", current: request.next };
  assert.deepEqual(reopened.recover(), selection);
  assert.equal(currentSyncs, 1);
  assert.deepEqual(renames, [journal]);
  assert.deepEqual(fs.readFileSync(current), pointerBytes);
  const settled = openStrictProtectedPublicationStore(directory, options);
  assert.deepEqual(settled.resolve(), selection);
  assert.deepEqual(settled.begin(request), { kind: "completed", next: request.next });
  assert.deepEqual(renames, [journal]);
});

test("protected publication refuses a missing host enrollment on begin and recovery", linux, t => {
  const { directory, writer, finalization, request, options, journal } = protectedFixture(t);
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  assert.equal(finalization.record(request), true);
  const current = path.join(directory, "current.json");
  const renames = [];
  const rename = fs.renameSync;
  let interrupt = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === current || to === journal) renames.push(to);
    if (to === current && interrupt) throw Error("injected interruption after pointer replacement");
  });
  let currentSyncs = 0;
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", fd => {
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === current) currentSyncs++;
    sync(fd);
  });
  const enrolled = enrollStrictProtectedPublicationStore(directory, options);
  const lookups = [];
  const missing = openStrictProtectedPublicationStore(directory, {
    ...options,
    lookupEnrollment(context) {
      lookups.push(context);
      return null;
    },
  });
  const snapshot = file => ({ bytes: fs.readFileSync(file), inode: fs.statSync(file).ino });

  renames.length = 0;
  const empty = snapshot(journal);
  assert.deepEqual(missing.begin(request), unavailable);
  assert.deepEqual(snapshot(journal), empty);
  assert.deepEqual(renames, []);
  assert.equal(fs.existsSync(current), false);

  assert.deepEqual(enrolled.begin(request), { kind: "pending", next: request.next });
  assert.deepEqual(renames, [journal]);
  renames.length = 0;
  const pendingJournal = snapshot(journal);
  assert.deepEqual(missing.recover(), unavailable);
  assert.deepEqual(snapshot(journal), pendingJournal);
  assert.deepEqual(renames, []);
  assert.equal(fs.existsSync(current), false);

  interrupt = true;
  assert.deepEqual(enrolled.recover(), unavailable);
  assert.deepEqual(renames, [current]);
  assert.deepEqual(snapshot(journal), pendingJournal);
  const pendingPointer = snapshot(current);
  assert.deepEqual(JSON.parse(pendingPointer.bytes), request.next);

  interrupt = false;
  renames.length = 0;
  assert.deepEqual(missing.recover(), unavailable);
  assert.deepEqual(renames, []);
  assert.equal(currentSyncs, 0);
  assert.deepEqual(snapshot(journal), pendingJournal);
  assert.deepEqual(snapshot(current), pendingPointer);
  const context = { projectId, sessionId: request.sessionId };
  assert.deepEqual(lookups, [context, context, context]);

  assert.deepEqual(enrolled.recover(), { kind: "selection", current: request.next });
  assert.deepEqual(renames, [journal]);
  assert.equal(currentSyncs, 1);
  assert.deepEqual(snapshot(current), pendingPointer);
});

test("host enrollment provisions a durable private key and reopens the same journal", linux, t => {
  const { directory } = fixture(t);
  assert.throws(() => enrollStrictPublicationHostStore(directory, { ...hostOptions, projectKey: null }), /supplied key/);
  assert.equal(fs.existsSync(directory), false);
  const store = enrollStrictPublicationHostStore(directory, hostOptions);
  const key = path.join(directory, "publication-key");
  const metadata = fs.statSync(key);
  assert.equal(metadata.size, 32);
  assert.equal(metadata.mode & 0o777, 0o600);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(store.begin(intent), pending);
  assert.throws(() => enrollStrictPublicationHostStore(directory, hostOptions), { code: "EEXIST" });
  assert.throws(() => openStrictPublicationHostStore(directory, { ...hostOptions, projectId: "other" }));
  const reopened = openStrictPublicationHostStore(directory, hostOptions);
  assert.deepEqual(reopened.resolve(), unavailable);
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
  assert.equal(fs.statSync(key).ino, metadata.ino);
});

test("host enrollment syncs the exclusive key and its directory before installing the journal", linux, t => {
  const { directory, root } = fixture(t);
  const keyPath = path.join(directory, "publication-key");
  const journalPath = path.join(directory, "publication-journal");
  const events = [];
  const file = publicationJournalFile(directory, {
    fsyncSync(fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      fs.fsyncSync(fd);
      if (target === keyPath) events.push("key file");
      if (events.length && target === directory) events.push("project directory");
      if (events.length && target === root) events.push("parent directory");
    },
    renameSync(from, to) {
      assert.equal(to, journalPath);
      assert.deepEqual(events, ["key file", "project directory", "parent directory"]);
      fs.renameSync(from, to);
    },
  });
  file.initialize(key => createStrictPublicationJournal(projectId, key).createEmpty(), true);
  assert.deepEqual(openStrictPublicationHostStore(directory, hostOptions).resolve(), { kind: "selection", current: null });
});

test("host key custody refuses missing keys, incomplete enrollment and unsafe permissions", linux, t => {
  const { directory, root } = fixture(t);
  const store = enrollStrictPublicationHostStore(directory, hostOptions);
  const key = path.join(directory, "publication-key");
  fs.chmodSync(key, 0o640);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /invalid publication key file/);
  assert.deepEqual(store.begin(intent), unavailable);
  fs.chmodSync(key, 0o600);
  fs.chmodSync(directory, 0o750);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /unsafe publication key directory/);
  fs.chmodSync(directory, 0o700);
  assert.deepEqual(store.resolve(), { kind: "selection", current: null });
  const wrongKey = fs.readFileSync(key);
  wrongKey[0] ^= 1;
  fs.writeFileSync(key, wrongKey);
  wrongKey.fill(0);
  assert.deepEqual(store.resolve(), unavailable);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /authentication/);
  fs.unlinkSync(key);
  assert.deepEqual(store.resolve(), unavailable);
  assert.throws(() => openStrictPublicationHostStore(directory, hostOptions), /publication key is missing/);
  assert.equal(fs.existsSync(key), false);
  const incomplete = path.join(root, "incomplete");
  enrollStrictPublicationHostStore(incomplete, hostOptions);
  const journal = path.join(incomplete, "publication-journal");
  fs.unlinkSync(journal);
  assert.throws(() => openStrictPublicationHostStore(incomplete, hostOptions), /publication journal is missing/);
  assert.equal(fs.existsSync(journal), false);
});

test("durable journal and pointer share one lock until completion and survive reopen", linux, t => {
  const f = fixture(t);
  const operations = [], during = [];
  const store = f.create({
    renameSync(from, to) {
      operations.push(path.basename(to));
      fs.renameSync(from, to);
      during.push(f.open().resolve());
    },
  });
  assert.deepEqual(store.resolve(), { kind: "selection", current: null });
  assert.deepEqual(store.begin(intent), pending);
  assert.deepEqual(f.open().resolve(), unavailable);
  assert.equal(fs.existsSync(path.join(f.directory, "current.json")), false);
  assert.deepEqual(store.recover(), selected);
  assert.deepEqual(operations, ["publication-journal", "publication-journal", "current.json", "publication-journal"]);
  assert.deepEqual(during, Array(4).fill(unavailable));
  const reopened = f.open();
  assert.deepEqual(reopened.resolve(), selected);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
  assert.deepEqual(reopened.begin({ ...intent, finalCaptureVersion: digest("9") }), unavailable);
  assert.deepEqual(operations, ["publication-journal", "publication-journal", "current.json", "publication-journal"]);
});

test("an intent rename failure creates no pending intent or current pointer", linux, t => {
  const f = fixture(t);
  f.create();
  const broken = f.open({ renameSync() { throw Error("injected intent rename failure"); } });
  assert.deepEqual(broken.begin(intent), unavailable);
  assert.deepEqual(f.open().recover(), { kind: "selection", current: null });
  assert.deepEqual(fs.readdirSync(f.directory), ["publication-journal"]);
  assert.deepEqual(f.open().begin(intent), pending);
});

test("after interruption following pointer replacement, reopen finishes the exact pending intent once", linux, t => {
  const f = fixture(t);
  assert.deepEqual(f.create().begin(intent), pending);
  let failAfterPointer = false, interrupted = false;
  const broken = f.open({
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (path.basename(to) === "current.json") failAfterPointer = true;
    },
    fsyncSync(fd) {
      if (failAfterPointer && fs.fstatSync(fd).isDirectory()) {
        failAfterPointer = false;
        interrupted = true;
        throw Error("injected interruption after pointer rename");
      }
      fs.fsyncSync(fd);
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.equal(interrupted, true);
  const renames = [];
  const reopened = f.open({ renameSync(from, to) { renames.push(path.basename(to)); fs.renameSync(from, to); } });
  assert.deepEqual(reopened.resolve(), unavailable);
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(renames, ["publication-journal"]);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
});

test("a pointer file sync failure prevents durable completion", linux, t => {
  const f = fixture(t);
  assert.deepEqual(f.create().begin(intent), pending);
  const journal = path.join(f.directory, "publication-journal");
  const current = path.join(f.directory, "current.json");
  const before = fs.readFileSync(journal);
  let failed = false;
  const broken = f.open({
    fsyncSync(fd) {
      if (fs.readlinkSync(`/proc/self/fd/${fd}`) === current) {
        failed = true;
        throw Error("injected current file fsync failure");
      }
      fs.fsyncSync(fd);
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.equal(failed, true);
  assert.deepEqual(fs.readFileSync(journal), before);
  assert.deepEqual(f.open().resolve(), unavailable);
  const reopened = f.open({
    renameSync(from, to) {
      assert.notEqual(to, current, "the installed pointer needs sync, not a second replacement");
      fs.renameSync(from, to);
    },
  });
  assert.deepEqual(reopened.recover(), selected);
});

test("recovery refuses an installed pending pointer when its parent sync fails", linux, t => {
  const f = fixture(t);
  const journal = path.join(f.directory, "publication-journal");
  const current = path.join(f.directory, "current.json");
  assert.deepEqual(f.create().begin(intent), pending);
  const interrupted = f.open({
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (to === current) throw Error("injected interruption after pointer replacement");
    },
  });
  assert.deepEqual(interrupted.recover(), unavailable);
  const pendingBytes = fs.readFileSync(journal);
  const pointerBytes = fs.readFileSync(current);
  const syncs = [];
  let syncingPointer = false;
  const broken = f.open({
    fsyncSync(fd) {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (target === current) syncingPointer = true;
      if (syncingPointer) syncs.push(target);
      if (syncingPointer && target === f.root) {
        syncingPointer = false;
        throw Error("injected pointer parent sync failure");
      }
      fs.fsyncSync(fd);
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.deepEqual(syncs, [current, f.directory, f.root]);
  assert.deepEqual(fs.readFileSync(journal), pendingBytes);
  assert.deepEqual(fs.readFileSync(current), pointerBytes);
  assert.deepEqual(f.open().resolve(), unavailable);

  const renamed = [];
  const reopened = f.open({ renameSync(from, to) { renamed.push(to); fs.renameSync(from, to); } });
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(renamed, [journal]);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
});

test("a lost acknowledgement after completion sync is resolved from the durable journal", linux, t => {
  const f = fixture(t);
  assert.deepEqual(f.create().begin(intent), pending);
  const parent = fs.statSync(f.root);
  let completionRenamed = false, lost = false;
  const broken = f.open({
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (path.basename(to) === "publication-journal") completionRenamed = true;
    },
    fsyncSync(fd) {
      fs.fsyncSync(fd);
      const opened = fs.fstatSync(fd);
      if (completionRenamed && opened.dev === parent.dev && opened.ino === parent.ino) {
        completionRenamed = false;
        lost = true;
        throw Error("injected lost completion acknowledgement");
      }
    },
  });
  assert.deepEqual(broken.recover(), unavailable);
  assert.equal(lost, true);
  const reopened = f.open({ renameSync() { assert.fail("retry must not write"); } });
  assert.deepEqual(reopened.recover(), selected);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next });
});

test("unverified facts, corrupt or missing journal and abandoned lock refuse without repair", linux, t => {
  const f = fixture(t);
  const store = f.create();
  const journal = path.join(f.directory, "publication-journal");
  const empty = fs.readFileSync(journal);
  const unverified = f.open(undefined, { verifyIntent: () => false });
  assert.deepEqual(unverified.begin(intent), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);
  assert.deepEqual(store.begin(intent), pending);
  assert.deepEqual(unverified.begin(intent), unavailable, "a pending retry rechecks host authority");
  assert.deepEqual(unverified.recover(), unavailable);
  assert.deepEqual(f.open(undefined, { verifyVersion: () => false }).recover(), unavailable);
  const lock = path.join(f.directory, ".publication-lock");
  fs.mkdirSync(lock);
  assert.deepEqual(store.recover(), unavailable);
  assert.ok(fs.existsSync(lock), "the store does not remove an abandoned lock");
  fs.rmdirSync(lock);
  fs.writeFileSync(journal, "unreadable snapshot");
  assert.deepEqual(store.resolve(), unavailable);
  assert.deepEqual(store.begin(intent), unavailable);
  assert.equal(fs.readFileSync(journal, "utf8"), "unreadable snapshot");
  fs.rmSync(journal);
  assert.deepEqual(store.resolve(), unavailable);
  assert.deepEqual(store.recover(), unavailable);
  assert.equal(fs.existsSync(journal), false);
});

test("begin and recovery require exact boolean verification from both host checks", linux, t => {
  const f = fixture(t);
  const store = f.create();
  const journal = path.join(f.directory, "publication-journal");
  const nonBoolean = [
    f.open(undefined, { verifyVersion: () => 1 }),
    f.open(undefined, { verifyIntent: () => "true" }),
  ];
  const empty = fs.readFileSync(journal);
  for (const invalid of nonBoolean) assert.deepEqual(invalid.begin(intent), unavailable);
  assert.deepEqual(fs.readFileSync(journal), empty);
  assert.deepEqual(store.begin(intent), pending);
  const withPending = fs.readFileSync(journal);
  for (const invalid of nonBoolean) {
    assert.deepEqual(invalid.begin(intent), unavailable);
    assert.deepEqual(invalid.recover(), unavailable);
  }
  assert.deepEqual(fs.readFileSync(journal), withPending);
  assert.equal(fs.existsSync(path.join(f.directory, "current.json")), false);
  assert.deepEqual(store.recover(), selected);
});
