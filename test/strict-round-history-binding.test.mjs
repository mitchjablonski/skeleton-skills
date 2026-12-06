import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../lib/strict-completion-content.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { createHumanAuthorityStore, openHumanFinalOutputAuthority } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY, parseHumanAuthorityRecord } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createStrictOutputStore, openStrictOutputStore } from "../lib/strict-output-store.mjs";
import { enrollStrictProtectedPublicationStore, openStrictProtectedPublicationStore } from "../lib/strict-protected-publication.mjs";
import { createStrictPublicationJournal } from "../lib/strict-publication-journal.mjs";
import { deriveRoundHistoryFromAuthority } from "../lib/strict-round-history.mjs";

// docs/strict-publication.md, "Review-round history": the v3 final-output bind.
const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const digest = digit => digit.repeat(64);
const projectId = "p", sessionId = "s";

/** Two approved rounds (approve, reshape, approve), a filled final capture, admissions revoked. */
function fixture(t, { rounds = 2 } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "round-history-binding-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, "work");
  fs.mkdirSync(work);
  const file = path.join(work, "file");
  const write = (body, extra = "") => fs.writeFileSync(file, `${extra}// SKEL[1] body\n${body}\n// /SKEL[1]\n`);
  write("throw Error('SKEL_TODO');");
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  t.after(() => fs.closeSync(fd));
  const observe = () => captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]);
  const captureDirectory = path.join(base, "captures");
  const captures = createCaptureStore(captureDirectory);
  const first = captures.put(observe());
  const state = { protocolVersion: 2, projectId, sessionId, reviewRoundId: "r1", phase: "skeleton", revision: 0,
    reviewVersion: first.shapeVersion, captureVersion: first.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  let n = 0;
  const dir = path.join(base, "authority");
  const store = createHumanAuthorityStore(dir, { state, policy: { policyVersion: HUMAN_AUTHORITY_POLICY,
    roundMismatchCap: 4, sessionMismatchCap: 8, commandCap: 40, authorityCap: 30 } }, {
    captureStore: captures, observeUnderLock() { const c = observe(); captures.put(c); return c; },
    clock: () => "2026-12-05T12:00:00.000Z", keyBytes: () => Buffer.alloc(32, ++n),
    epochId: () => `e${n}`, roundId: () => `r${1 + n}`,
  });
  const authorityFile = path.join(dir, "human-authority.json");
  const raw = () => JSON.parse(fs.readFileSync(authorityFile, "utf8"));
  const commit = (requestId, action) => {
    const r = raw(), key = Buffer.from(r.epochs.at(-1).keyHex, "hex");
    const result = store.verifyAndCommit({ requestId, action, code: deriveHumanCode(r.authority.state, action, key) });
    assert.equal(result.kind, "committed", requestId);
  };
  const approvedCaptures = [first];
  commit("approve-1", "approve");
  for (let round = 2; round <= rounds; round++) {
    write("throw Error('SKEL_TODO');", `// round ${round}\n`);
    commit(`reshape-${round - 1}`, "reshape");
    approvedCaptures.push(observe());
    commit(`approve-${round}`, "approve");
  }
  write("return 2;", rounds > 1 ? `// round ${rounds}\n` : "");
  const last = approvedCaptures.at(-1);
  const final = captures.put(validateStrictCaptureWithoutPlaceholders(observe()));
  assert.equal(store.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const record = parseHumanAuthorityRecord(raw());
  const history = deriveRoundHistoryFromAuthority(record.authority, record.context);
  const intent = (overrides = {}) => ({
    requestId: "publish-1", sessionId, reviewRoundId: record.authority.state.reviewRoundId,
    approvedVersion: last.shapeVersion, approvedCaptureVersion: last.captureVersion, finalCaptureVersion: final.captureVersion,
    coveragePolicyVersion: digest("4"), completionEvidenceVersion: digest("5"), roundHistoryVersion: history.roundHistoryVersion,
    previous: null, next: { projectId, publicationId: "pub-1", sequence: 1, outputVersion: digest("a") }, ...overrides,
  });
  let readerCalls = 0;
  const open = (options = {}) => openHumanFinalOutputAuthority(dir, { projectId, sessionId }, {
    captureDirectory,
    readFinalOutputEvidence(requestId) {
      readerCalls++;
      const v = intent();
      return { requestId, projectId, sessionId, reviewRoundId: v.reviewRoundId, approvedVersion: v.approvedVersion,
        approvedCaptureVersion: v.approvedCaptureVersion, finalCaptureVersion: v.finalCaptureVersion,
        outputVersion: v.next.outputVersion, coveragePolicyVersion: v.coveragePolicyVersion,
        completionEvidenceVersion: v.completionEvidenceVersion };
    },
    ...options,
  });
  const captureFile = version => path.join(captureDirectory, `${version}.json`);
  return { authorityFile, raw, history, intent, open, approvedCaptures, captureFile, readerCalls: () => readerCalls };
}

linux("two rounds bind the authority's own history digest into a v3 final output", t => {
  const f = fixture(t);
  assert.deepEqual(f.history.roundHistory.map(entry => [entry.reviewRoundId, entry.closedBy]), [["r1", "reshape-1"], ["r2", null]]);
  const authority = f.open();
  const before = fs.readFileSync(f.authorityFile);
  // A digest that is not this record's own history, or none at all, refuses.
  for (const value of [f.intent({ roundHistoryVersion: digest("6") }), (({ roundHistoryVersion, ...rest }) => rest)(f.intent())]) {
    assert.equal(authority.record(value), false);
    assert.deepEqual(fs.readFileSync(f.authorityFile), before);
  }
  assert.equal(authority.record(f.intent()), true);
  const stored = f.raw();
  assert.equal(stored.format, "skel-private-human-record-v3");
  assert.equal(stored.finalOutput.roundHistoryVersion, f.history.roundHistoryVersion);
  assert.ok(parseHumanAuthorityRecord(stored), "the v3 record replays");
  // Exact retry and the publication check answer from the record.
  const calls = f.readerCalls();
  assert.equal(authority.record(f.intent()), true);
  assert.equal(authority.matches(f.intent()), true);
  assert.equal(f.readerCalls(), calls, "retry does not re-read evidence");
  assert.equal(authority.matches(f.intent({ roundHistoryVersion: digest("6") })), false);
});

linux("earlier rounds' captures resolve at first issuance only, within the budget", t => {
  // A missing earlier capture refuses first issuance before the evidence reader runs.
  const missing = fixture(t);
  const earlier = missing.captureFile(missing.approvedCaptures[0].captureVersion);
  const held = fs.readFileSync(earlier);
  fs.rmSync(earlier);
  assert.equal(missing.open().record(missing.intent()), false);
  assert.equal(missing.readerCalls(), 0);
  // Restored, it succeeds; deleting it again leaves retry and the publication check working.
  fs.writeFileSync(earlier, held);
  assert.equal(missing.open().record(missing.intent()), true);
  fs.rmSync(earlier);
  assert.equal(missing.open().record(missing.intent()), true);
  assert.ok(missing.open().readFinalCapture(missing.intent()));

  // Budget: three rounds, so two earlier approved captures are summed oldest first.
  const big = fixture(t, { rounds: 3 });
  const [one, two] = big.approvedCaptures;
  const size = capture => capture.files.reduce((total, file) => total + file.byteLength, 0);
  const lines = capture => capture.files.reduce((total, file) => total + file.display.length, 0);
  const opened = [];
  const openSync = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...rest) => { opened.push(String(file)); return openSync(file, ...rest); });
  const attempt = historyLimits => { opened.length = 0; return big.open({ historyLimits }).record(big.intent()); };
  const maxLines = 524288, maxBytes = 1 << 20;
  // One byte or line short of the sum refuses before the evidence reader runs.
  assert.equal(attempt({ maxBytes: size(one) + size(two) - 1, maxLines }), false);
  assert.equal(attempt({ maxBytes, maxLines: lines(one) + lines(two) - 1 }), false);
  // Over budget after the first capture: the second is never opened.
  assert.equal(attempt({ maxBytes: size(one) - 1, maxLines }), false);
  assert.ok(opened.includes(big.captureFile(one.captureVersion)));
  assert.ok(!opened.includes(big.captureFile(two.captureVersion)), "refuses before opening the next capture");
  assert.equal(big.readerCalls(), 0);
  // Exactly the sum is within budget.
  assert.equal(attempt({ maxBytes: size(one) + size(two), maxLines: lines(one) + lines(two) }), true);
  t.mock.restoreAll();
  // Limits only tighten.
  for (const historyLimits of [{ maxBytes: 32 * 1024 * 1024 + 1, maxLines: 1 }, { maxBytes: 1 }, { maxBytes: 0, maxLines: 1 }]) {
    assert.throws(() => big.open({ historyLimits }));
  }
});

linux("legacy v2 records keep their outcome, refuse a digest and refuse new outputs", t => {
  const f = fixture(t, { rounds: 1 });
  assert.equal(f.open().record(f.intent()), true);
  // Rewrite as the legacy form: a v2 record whose final output has no digest.
  const v3 = f.raw();
  const { roundHistoryVersion, ...legacyIntent } = v3.finalOutput;
  const v2 = { ...v3, format: "skel-private-human-record-v2", finalOutput: legacyIntent };
  assert.ok(parseHumanAuthorityRecord(v2), "a legacy record still replays");
  fs.writeFileSync(f.authorityFile, JSON.stringify(v2));
  const authority = f.open();
  // Exact legacy retry returns the recorded outcome, with no history claim.
  assert.equal(authority.record(f.intent({ roundHistoryVersion: undefined })), false, "undefined is not absent");
  const legacy = (({ roundHistoryVersion: _, ...rest }) => rest)(f.intent());
  assert.equal(authority.record(legacy), true);
  assert.ok(authority.readFinalCapture(legacy));
  // Downgrade: the same request carrying the digest refuses against a v2 record.
  assert.equal(authority.matches(f.intent()), false);
  // A new output from the v2 record refuses.
  assert.equal(authority.record({ ...legacy, requestId: "publish-2" }), false);
  // A v2 record whose final output carries a digest does not replay, nor does a
  // v3 record whose digest differs from its own history.
  assert.equal(parseHumanAuthorityRecord({ ...v3, format: "skel-private-human-record-v2" }), null);
  assert.equal(parseHumanAuthorityRecord({ ...v3, finalOutput: { ...v3.finalOutput, roundHistoryVersion: digest("6") } }), null);
  assert.equal(parseHumanAuthorityRecord({ ...v3, finalOutput: legacyIntent }), null);
});

const unavailable = { kind: "unavailable" };

function publicationFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "round-history-binding-pub-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const captureDirectory = path.join(base, "captures");
  const outputDirectory = path.join(base, "outputs");
  const publicationDirectory = path.join(base, "publication");
  const captures = createCaptureStore(captureDirectory);
  const outputs = createStrictOutputStore(outputDirectory);
  const enrollments = new Map();
  const publicationOptions = {
    projectId,
    outputDirectory,
    lookupEnrollment: ({ projectId: pid, sessionId: sid }) => (pid === projectId ? (enrollments.get(sid) ?? null) : null),
  };

  function addSession({
    sessionId: sid = sessionId,
    rounds = 2,
    initialReviewRoundId = "r1",
    initialExtra = "",
    finalBody = "return 2;",
    finalExtra,
    publicationId = "pub-1",
    sequence = 1,
    previous = null,
    requestId = `publish-${sequence}`,
    directoryName = `authority-${sid}`,
    register = true,
  } = {}) {
    const work = fs.mkdtempSync(path.join(base, `work-${sid}-`));
    const file = path.join(work, "file");
    const write = (body, extra = "") => fs.writeFileSync(file, `${extra}// SKEL[1] body\n${body}\n// /SKEL[1]\n`);
    write("throw Error('SKEL_TODO');", initialExtra);
    const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const observe = () => captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]);
    const authorityDirectory = path.join(base, directoryName);
    const authorityFile = path.join(authorityDirectory, "human-authority.json");
    const raw = () => JSON.parse(fs.readFileSync(authorityFile, "utf8"));
    let approvedCaptures, final, store;
    try {
      const first = captures.put(observe());
      const state = {
        protocolVersion: 2, projectId, sessionId: sid, reviewRoundId: initialReviewRoundId, phase: "skeleton", revision: 0,
        reviewVersion: first.shapeVersion, captureVersion: first.captureVersion, approvedVersion: null, approvedCaptureVersion: null,
      };
      let n = 0;
      store = createHumanAuthorityStore(authorityDirectory, {
        state,
        policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 4, sessionMismatchCap: 8, commandCap: 40, authorityCap: 30 },
      }, {
        captureStore: captures,
        observeUnderLock() { const c = observe(); captures.put(c); return c; },
        clock: () => "2026-12-05T12:00:00.000Z",
        keyBytes: () => Buffer.alloc(32, ++n),
        epochId: () => `e${n}`,
        roundId: () => `r${1 + n}`,
      });
      const commit = (cmdId, action) => {
        const r = raw(), key = Buffer.from(r.epochs.at(-1).keyHex, "hex");
        const result = store.verifyAndCommit({ requestId: cmdId, action, code: deriveHumanCode(r.authority.state, action, key) });
        assert.equal(result.kind, "committed", cmdId);
      };
      approvedCaptures = [first];
      commit("approve-1", "approve");
      for (let round = 2; round <= rounds; round++) {
        write("throw Error('SKEL_TODO');", `// round ${round}\n`);
        commit(`reshape-${round - 1}`, "reshape");
        approvedCaptures.push(observe());
        commit(`approve-${round}`, "approve");
      }
      write(finalBody, finalExtra ?? (rounds > 1 ? `// round ${rounds}\n` : ""));
      final = captures.put(validateStrictCaptureWithoutPlaceholders(observe()));
    } finally {
      fs.closeSync(fd);
    }
    const last = approvedCaptures.at(-1);
    const finalOutput = outputs.put(final, STRICT_ENUMERATION_POLICY_IDENTITY);
    assert.equal(openStrictOutputStore(outputDirectory).get(finalOutput.outputVersion).outputVersion, finalOutput.outputVersion);
    assert.equal(store.endSession({ requestId: "end" }).kind, "admissions-revoked");
    const record = parseHumanAuthorityRecord(raw());
    const history = deriveRoundHistoryFromAuthority(record.authority, record.context);
    if (register) enrollments.set(sid, { authorityDirectory, captureDirectory });
    const intent = (overrides = {}) => ({
      requestId, sessionId: sid, reviewRoundId: record.authority.state.reviewRoundId,
      approvedVersion: last.shapeVersion, approvedCaptureVersion: last.captureVersion, finalCaptureVersion: final.captureVersion,
      coveragePolicyVersion: STRICT_ENUMERATION_POLICY_IDENTITY, completionEvidenceVersion: digest("5"),
      roundHistoryVersion: history.roundHistoryVersion, previous,
      next: { projectId, publicationId, sequence, outputVersion: finalOutput.outputVersion }, ...overrides,
    });
    const finalization = openHumanFinalOutputAuthority(authorityDirectory, { projectId, sessionId: sid }, {
      captureDirectory,
      readFinalOutputEvidence(id) {
        const v = intent();
        return {
          requestId: id, projectId, sessionId: sid, reviewRoundId: v.reviewRoundId, approvedVersion: v.approvedVersion,
          approvedCaptureVersion: v.approvedCaptureVersion, finalCaptureVersion: v.finalCaptureVersion,
          outputVersion: v.next.outputVersion, coveragePolicyVersion: v.coveragePolicyVersion,
          completionEvidenceVersion: v.completionEvidenceVersion,
        };
      },
    });
    return { authorityDirectory, authorityFile, raw, history, intent, finalization, approvedCaptures };
  }

  return {
    base,
    captureDirectory,
    outputDirectory,
    publicationDirectory,
    journalFile: path.join(publicationDirectory, "publication-journal"),
    pointerFile: path.join(publicationDirectory, "current.json"),
    captureFile: version => path.join(captureDirectory, `${version}.json`),
    publicationOptions,
    addSession,
  };
}

linux("vector 8: pending publication recovery succeeds after deleting an earlier round's capture", t => {
  const f = publicationFixture(t);
  const s = f.addSession({ rounds: 2 });
  assert.equal(s.finalization.record(s.intent()), true);
  const publication = enrollStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  const intent = s.intent();
  assert.deepEqual(publication.begin(intent), { kind: "pending", next: intent.next });

  const earlierCapture = f.captureFile(s.approvedCaptures[0].captureVersion);
  fs.rmSync(earlierCapture);
  assert.equal(fs.existsSync(earlierCapture), false);

  const reopened = openStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(reopened.recover(), { kind: "selection", current: intent.next });
  assert.deepEqual(reopened.resolve(), { kind: "selection", current: intent.next });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pointerFile, "utf8")), intent.next);

  const journal = JSON.parse(fs.readFileSync(f.journalFile).subarray(65).toString("utf8"));
  assert.equal(journal.format, 2);
  assert.equal(journal.pending, null);
  assert.deepEqual(journal.entries, [intent]);
  assert.deepEqual(reopened.begin(intent), { kind: "completed", next: intent.next });
});

linux("vector 12: truncating the authority refuses pending begin and recovery, not a completed retry", t => {
  const f = publicationFixture(t);
  const twoRound = f.addSession({ rounds: 2 });
  const h2 = twoRound.history.roundHistoryVersion;
  const intent = twoRound.intent();
  assert.equal(twoRound.finalization.record(intent), true);
  const finalizedH2 = fs.readFileSync(twoRound.authorityFile);

  const publication = enrollStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(publication.begin(intent), { kind: "pending", next: intent.next });
  const pendingJournalBytes = fs.readFileSync(f.journalFile);
  assert.equal(fs.existsSync(f.pointerFile), false);

  // Overwrite the authority with a fresh 1-round authority (H1 !== H2) matching round 2's captures.
  const truncated = f.addSession({
    rounds: 1,
    initialReviewRoundId: twoRound.raw().authority.state.reviewRoundId,
    initialExtra: "// round 2\n",
    finalExtra: "// round 2\n",
    directoryName: "authority-truncated",
    register: false,
  });
  const h1 = truncated.history.roundHistoryVersion;
  assert.notEqual(h1, h2);
  assert.equal(truncated.finalization.record(truncated.intent()), true);
  const truncatedH1 = fs.readFileSync(truncated.authorityFile);

  // Pending half: both begin and recovery refuse and leave journal and pointer untouched.
  fs.writeFileSync(twoRound.authorityFile, truncatedH1, { mode: 0o600 });
  const pendingReopened = openStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(pendingReopened.begin(intent), unavailable);
  assert.deepEqual(pendingReopened.recover(), unavailable);
  assert.deepEqual(fs.readFileSync(f.journalFile), pendingJournalBytes);
  assert.equal(fs.existsSync(f.pointerFile), false);

  // Completed half: restore H2 to complete publication, then truncate to H1 again.
  fs.writeFileSync(twoRound.authorityFile, finalizedH2, { mode: 0o600 });
  assert.deepEqual(pendingReopened.recover(), { kind: "selection", current: intent.next });
  const completedJournalBytes = fs.readFileSync(f.journalFile);
  const completedPointerBytes = fs.readFileSync(f.pointerFile);

  fs.writeFileSync(twoRound.authorityFile, truncatedH1, { mode: 0o600 });
  const completedReopened = openStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(completedReopened.begin(intent), { kind: "completed", next: intent.next });
  assert.deepEqual(completedReopened.resolve(), { kind: "selection", current: intent.next });
  assert.deepEqual(completedReopened.recover(), { kind: "selection", current: intent.next });
  assert.deepEqual(fs.readFileSync(f.journalFile), completedJournalBytes);
  assert.deepEqual(fs.readFileSync(f.pointerFile), completedPointerBytes);
});

linux("vector 13: pending format-1 intent backed by v2 recovers cleanly, then a v3 session reseals into format-2", t => {
  const f = publicationFixture(t);
  const s1 = f.addSession({ sessionId: "s1", rounds: 1, publicationId: "pub-1", sequence: 1, previous: null });
  const intent1 = s1.intent();
  assert.equal(s1.finalization.record(intent1), true);

  // Rewrite s1's authority to a valid v2 record without roundHistoryVersion.
  const v3 = s1.raw();
  const { roundHistoryVersion: _v3Digest, ...legacyFinalOutput } = v3.finalOutput;
  const v2 = { ...v3, format: "skel-private-human-record-v2", finalOutput: legacyFinalOutput };
  assert.ok(parseHumanAuthorityRecord(v2), "legacy v2 record replays");
  fs.writeFileSync(s1.authorityFile, JSON.stringify(v2), { mode: 0o600 });
  const { roundHistoryVersion: _intentDigest, ...legacyIntent } = intent1;

  // Enroll the publication directory: before any legacy journal entry exists, a
  // digest-carrying intent targeting s1's v2 record reaches verifyIntent and refuses.
  const emptyPub = enrollStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  const emptyJournalBytes = fs.readFileSync(f.journalFile);
  assert.deepEqual(emptyPub.begin(intent1), unavailable);
  assert.deepEqual(fs.readFileSync(f.journalFile), emptyJournalBytes);
  assert.equal(fs.existsSync(f.pointerFile), false);

  // Write a real HMAC-authenticated format-1 journal with legacyIntent pending.
  const keyFile = path.join(f.publicationDirectory, "publication-key");
  const key = fs.readFileSync(keyFile);
  const canonical = createStrictPublicationJournal(projectId, key);
  const staged = canonical.begin(canonical.createEmpty(), legacyIntent).bytes;
  const format1Payload = JSON.stringify({ ...JSON.parse(staged.subarray(65).toString("utf8")), format: 1 });
  const format1Mac = createHmac("sha256", key).update("skel/strict-publication-journal/v1\0").update(format1Payload).digest("hex");
  fs.writeFileSync(f.journalFile, `${format1Mac}\n${format1Payload}`, { mode: 0o600 });
  key.fill(0);
  assert.equal(fs.existsSync(f.pointerFile), false);

  // Reopen against the v2 authority: while legacyIntent is pending, a differing shape
  // for the same requestId is refused as reused, and pending format-1 recovery succeeds.
  const reopened1 = openStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(reopened1.begin(intent1), unavailable);
  assert.deepEqual(reopened1.recover(), { kind: "selection", current: legacyIntent.next });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pointerFile, "utf8")), legacyIntent.next);

  const upgradedJournalBytes = fs.readFileSync(f.journalFile);
  const upgradedPointerBytes = fs.readFileSync(f.pointerFile);
  const upgradedJournal = JSON.parse(upgradedJournalBytes.subarray(65).toString("utf8"));
  assert.equal(upgradedJournal.format, 2);
  assert.equal(upgradedJournal.pending, null);
  assert.equal(upgradedJournal.entries.length, 1);
  assert.equal(Object.hasOwn(upgradedJournal.entries[0], "roundHistoryVersion"), false);
  assert.deepEqual(upgradedJournal.entries[0], legacyIntent);

  // After recovery, both the digest-carrying retry and a fresh digest-carrying intent
  // against s1's v2 authority refuse without mutating journal or pointer.
  assert.deepEqual(reopened1.begin(intent1), unavailable);
  assert.deepEqual(reopened1.begin({
    ...intent1,
    requestId: "publish-1b",
    previous: legacyIntent.next,
    next: { ...intent1.next, publicationId: "pub-1b", sequence: 2 },
  }), unavailable);
  assert.deepEqual(fs.readFileSync(f.journalFile), upgradedJournalBytes);
  assert.deepEqual(fs.readFileSync(f.pointerFile), upgradedPointerBytes);
  assert.deepEqual(reopened1.begin(legacyIntent), { kind: "completed", next: legacyIntent.next });

  // Enroll and finalize a second session (2-round v3 record) against the same journal and pointer.
  const s2 = f.addSession({
    sessionId: "s2",
    rounds: 2,
    finalBody: "return 3;",
    publicationId: "pub-2",
    sequence: 2,
    previous: legacyIntent.next,
    requestId: "publish-2",
  });
  const intent2 = s2.intent();
  assert.equal(s2.finalization.record(intent2), true);
  assert.equal(s2.raw().format, "skel-private-human-record-v3");
  assert.equal(s2.raw().finalOutput.roundHistoryVersion, s2.history.roundHistoryVersion);

  const publication2 = openStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(publication2.begin(intent2), { kind: "pending", next: intent2.next });
  assert.deepEqual(publication2.recover(), { kind: "selection", current: intent2.next });

  const reopened2 = openStrictProtectedPublicationStore(f.publicationDirectory, f.publicationOptions);
  assert.deepEqual(reopened2.resolve(), { kind: "selection", current: intent2.next });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pointerFile, "utf8")), intent2.next);
  assert.deepEqual(reopened2.begin(legacyIntent), { kind: "completed", next: legacyIntent.next });
  assert.deepEqual(reopened2.begin(intent2), { kind: "completed", next: intent2.next });

  const finalJournalBytes = fs.readFileSync(f.journalFile);
  const verifyKey = fs.readFileSync(keyFile);
  const inspected = createStrictPublicationJournal(projectId, verifyKey).inspect(finalJournalBytes);
  verifyKey.fill(0);
  assert.deepEqual(inspected, { completed: intent2.next, pending: null });
  const finalJournal = JSON.parse(finalJournalBytes.subarray(65).toString("utf8"));
  assert.equal(finalJournal.format, 2);
  assert.equal(finalJournal.pending, null);
  assert.equal(finalJournal.entries.length, 2);
  assert.equal(Object.hasOwn(finalJournal.entries[0], "roundHistoryVersion"), false);
  assert.deepEqual(finalJournal.entries[0], legacyIntent);
  assert.equal(finalJournal.entries[1].roundHistoryVersion, s2.history.roundHistoryVersion);
  assert.deepEqual(finalJournal.entries[1], intent2);
});
