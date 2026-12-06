import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../lib/strict-completion-content.mjs";
import { createHumanAuthorityStore, openHumanFinalOutputAuthority } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY, parseHumanAuthorityRecord } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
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
  // A digest from another history (here: the first round alone) or none at all refuses.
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
