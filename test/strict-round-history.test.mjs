import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { createAuthorityRecord, planAuthorityTransaction, parseAuthorityRecord } from "../lib/strict-authority.mjs";
import { createHumanAuthorityStore, openHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY, bindHumanFinalOutput, createHumanAuthorityRecord, parseHumanAuthorityRecord,
  planHumanAuthorityCommand } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode, humanCommandIdentity, parseHumanCommand } from "../lib/strict-human-command.mjs";
import { deriveRoundHistoryFromAuthority, ROUND_HISTORY_DOMAIN } from "../lib/strict-round-history.mjs";

/** The slice-2 call shape: derive from a parsed human record's own core and context. */
function deriveStrictRoundHistory(value) {
  const record = parseHumanAuthorityRecord(value);
  return record ? deriveRoundHistoryFromAuthority(record.authority, record.context) : null;
}

const linux = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const DIGEST = /^[0-9a-f]{64}$/;

/** A human authority store over one fenced file whose body the test rewrites. */
function fixture(t, { sessionId = "s" } = {}) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "round-history-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, "work");
  fs.mkdirSync(work);
  const file = path.join(work, "file");
  const write = (body, extra = "") => fs.writeFileSync(file, `${extra}// SKEL[1] body\n${body}\n// /SKEL[1]\n`);
  write("return 1;");
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  t.after(() => fs.closeSync(fd));
  const observe = () => captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]);
  const first = observe();
  const captures = createCaptureStore(path.join(base, "captures"));
  captures.put(first);
  const state = { protocolVersion: 2, projectId: "p", sessionId, reviewRoundId: "r1", phase: "skeleton", revision: 0,
    reviewVersion: first.shapeVersion, captureVersion: first.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const enrollment = { state, policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 4, sessionMismatchCap: 8,
    commandCap: 40, authorityCap: 30 } };
  const count = { key: 0, epoch: 0, round: 0 };
  const deps = {
    captureStore: captures,
    observeUnderLock() { const capture = observe(); captures.put(capture); return capture; },
    clock: () => "2026-12-05T12:00:00.000Z",
    keyBytes: () => Buffer.alloc(32, ++count.key),
    epochId: () => `e${++count.epoch}`,
    roundId: () => `r${1 + (++count.round)}`,
  };
  const dir = path.join(base, "authority");
  const store = createHumanAuthorityStore(dir, enrollment, deps);
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, "human-authority.json"), "utf8"));
  const command = (requestId, action = "approve") => {
    const r = record(), key = Buffer.from(r.epochs.at(-1).keyHex, "hex");
    return { requestId, action, code: deriveHumanCode(r.authority.state, action, key) };
  };
  const commit = (requestId, action = "approve") => {
    const result = store.verifyAndCommit(command(requestId, action));
    assert.equal(result.kind, "committed", `${requestId}: ${JSON.stringify(result)}`);
    return result;
  };
  return { dir, deps, store, record, command, commit, write, observe, first, context: { projectId: "p", sessionId } };
}

const history = record => {
  const derived = deriveStrictRoundHistory(record);
  assert.ok(derived, "history derives");
  assert.match(derived.roundHistoryVersion, DIGEST);
  return derived;
};

linux("one approved round derives one open entry, deterministically", t => {
  const f = fixture(t);
  assert.equal(deriveStrictRoundHistory(f.record()), null, "a skeleton-phase record is not finalizable");
  f.commit("approve-1");
  const { roundHistory, roundHistoryVersion } = history(f.record());
  assert.deepEqual(roundHistory, [{ reviewRoundId: "r1", closedBy: null,
    approved: { approvedVersion: f.first.shapeVersion, approvedCaptureVersion: f.first.captureVersion, requestId: "approve-1" } }]);
  assert.ok(Object.isFrozen(roundHistory) && Object.isFrozen(roundHistory[0]) && Object.isFrozen(roundHistory[0].approved));
  // Core-free commands (endSession) do not change the history.
  f.store.endSession({ requestId: "end" });
  assert.equal(history(f.record()).roundHistoryVersion, roundHistoryVersion);
  assert.equal(history(f.record()).roundHistoryVersion, roundHistoryVersion, "two replays agree");
  assert.equal(ROUND_HISTORY_DOMAIN, "skel/strict-round-history/v1\0");
  // Known answer: the digest is the domain-separated canonical JSON of the context and history.
  const canonical = JSON.stringify({ projectId: "p", sessionId: "s", roundHistory: [{ reviewRoundId: "r1",
    approved: { approvedVersion: f.first.shapeVersion, approvedCaptureVersion: f.first.captureVersion, requestId: "approve-1" },
    closedBy: null }] });
  assert.equal(roundHistoryVersion,
    createHash("sha256").update("skel/strict-round-history/v1\0" + canonical, "utf8").digest("hex"));
});

linux("a reshape closes the approved round and the next approval opens the last", t => {
  const f = fixture(t);
  f.commit("approve-1");
  const one = history(f.record());
  f.write("return 1;", "// reshaped\n");
  f.commit("reshape-1", "reshape");
  assert.equal(deriveStrictRoundHistory(f.record()), null, "the reshaped round is not approved yet");
  const second = f.observe();
  f.commit("approve-2");
  const { roundHistory, roundHistoryVersion } = history(f.record());
  assert.deepEqual(roundHistory, [
    { reviewRoundId: "r1", closedBy: "reshape-1",
      approved: { approvedVersion: f.first.shapeVersion, approvedCaptureVersion: f.first.captureVersion, requestId: "approve-1" } },
    { reviewRoundId: "r2", closedBy: null,
      approved: { approvedVersion: second.shapeVersion, approvedCaptureVersion: second.captureVersion, requestId: "approve-2" } },
  ]);
  assert.notEqual(roundHistoryVersion, one.roundHistoryVersion);
});

linux("rejected, recaptured and mismatched commands are excluded", t => {
  const steps = (f, noise) => {
    if (noise) {
      // A well-formed wrong code is a recorded mismatch rejection with no core entry.
      const real = f.command("bad-code");
      const wrong = (real.code[0] === "2" ? "3" : "2") + real.code.slice(1);
      const mismatch = f.store.verifyAndCommit({ ...real, code: wrong });
      assert.equal(mismatch.kind, "mismatch");
      assert.ok(f.record().commands.some(entry => entry.command.requestId === "bad-code"), "the mismatch is recorded");
      // An unchanged recapture journals a core `recaptured` entry.
      assert.equal(f.store.recapture({ requestId: "recapture-noise" }).kind, "recaptured");
    }
    f.commit("approve-1");
    if (noise) {
      // A reshape naming a used round journals a core rejection.
      const reused = openHumanAuthorityStore(f.dir, f.context, { ...f.deps, roundId: () => "r1" });
      assert.notEqual(reused.verifyAndCommit(f.command("reshape-reused", "reshape")).kind, "committed");
    }
    f.write("return 1;", "// reshaped\n");
    f.commit("reshape-1", "reshape");
    f.commit("approve-2");
    return f.record();
  };
  const quiet = steps(fixture(t), false), noisy = steps(fixture(t), true);
  const kinds = noisy.authority.journal.map(entry => entry.result.kind);
  assert.ok(kinds.includes("rejected") && kinds.includes("recaptured"), "the noisy core journal holds a rejection and a recapture");
  assert.equal(noisy.commands.length, quiet.commands.length + 3);
  assert.deepEqual(history(noisy), history(quiet));
});

linux("recapture before approval records the pair that was approved", t => {
  const f = fixture(t);
  f.write("return 1;", "// recaptured\n");
  assert.equal(f.store.recapture({ requestId: "recapture-1" }).kind, "recaptured");
  const recaptured = f.observe();
  assert.notEqual(recaptured.captureVersion, f.first.captureVersion);
  f.commit("approve-1");
  assert.deepEqual(history(f.record()).roundHistory[0].approved,
    { approvedVersion: recaptured.shapeVersion, approvedCaptureVersion: recaptured.captureVersion, requestId: "approve-1" });
});

linux("forged or tampered records derive nothing", t => {
  const f = fixture(t);
  f.commit("approve-1");
  f.write("return 1;", "// reshaped\n");
  f.commit("reshape-1", "reshape");
  f.commit("approve-2");
  const good = f.record();
  history(good);
  const forged = [
    r => { r.commands.splice(1, 1); },                                    // drop the reshape command
    r => { r.epochs.reverse(); },                                         // reorder epochs
    r => { r.authority.journal[1].stateAfter.reviewRoundId = "r1"; },     // reuse a round ID
    r => { r.authority.journal.splice(1, 1); },                           // drop the core reshape
    r => { r.context.sessionId = "other"; },
  ];
  for (const forge of forged) {
    const r = structuredClone(good);
    forge(r);
    assert.equal(deriveStrictRoundHistory(r), null, forge.toString());
  }
  assert.equal(deriveStrictRoundHistory(null), null);
  assert.equal(deriveStrictRoundHistory({}), null);
});

linux("the same rounds in another session derive a different digest", t => {
  const run = sessionId => { const f = fixture(t, { sessionId }); f.commit("approve-1"); return history(f.record()); };
  const a = run("session-a"), b = run("session-b");
  assert.deepEqual(a.roundHistory, b.roundHistory);
  assert.notEqual(a.roundHistoryVersion, b.roundHistoryVersion);
});

plainTest("512 rounds at the core cap derive deterministically; a second approval is refused", () => {
  const digest = n => n.toString(16).padStart(64, "0");
  const base = { protocolVersion: 2, projectId: "p", sessionId: "s" };
  const initialState = createAuthorityRecord({ ...base, reviewRoundId: "r0", phase: "skeleton", revision: 0,
    reviewVersion: digest(1), captureVersion: digest(2), approvedVersion: null, approvedCaptureVersion: null }).state;
  // Build the journal directly (planning each step re-parses the whole record),
  // then validate it once with parseAuthorityRecord.
  const journal = [];
  let state = initialState;
  const step = (action, facts) => {
    const selected = action === "approve";
    const intent = { ...base, requestId: `${action}-${journal.length}`, action, reviewRoundId: state.reviewRoundId,
      reviewVersion: selected ? state.reviewVersion : state.approvedVersion, expectedRevision: state.revision,
      captureVersion: selected ? state.captureVersion : state.approvedCaptureVersion };
    const stateAfter = { ...state, revision: state.revision + 1, ...(selected
      ? { phase: "fill", approvedVersion: state.reviewVersion, approvedCaptureVersion: state.captureVersion }
      : { phase: "skeleton", approvedVersion: null, approvedCaptureVersion: null, reviewRoundId: facts.nextReviewRoundId,
        reviewVersion: facts.contentVersion, captureVersion: facts.captureVersion }) };
    const result = { kind: "committed", requestId: intent.requestId, action, reviewVersion: intent.reviewVersion,
      revision: stateAfter.revision, protocolVersion: 2, captureVersion: intent.captureVersion };
    journal.push({ intent, facts: { completionVerified: false, ...facts }, result, stateAfter });
    state = stateAfter;
  };
  for (let round = 0; round < 512; round++) {
    step("approve", { contentVersion: state.reviewVersion, captureVersion: state.captureVersion, nextReviewRoundId: null });
    if (round < 511) step("reshape", { contentVersion: digest(3 + 2 * round), captureVersion: digest(4 + 2 * round),
      nextReviewRoundId: `r${round + 1}` });
  }
  const raw = { protocolVersion: 2, initialState, state, journal };
  const parsed = parseAuthorityRecord(raw);
  assert.ok(parsed, "the built journal is a valid core record");
  assert.equal(parsed.journal.length, 1023);
  const context = { projectId: "p", sessionId: "s" };
  const a = deriveRoundHistoryFromAuthority(parsed, context);
  assert.equal(a.roundHistory.length, 512);
  assert.equal(a.roundHistory[0].closedBy, "reshape-1");
  assert.equal(a.roundHistory.at(-1).closedBy, null);
  assert.equal(deriveRoundHistoryFromAuthority(parseAuthorityRecord(raw), context).roundHistoryVersion, a.roundHistoryVersion);

  // A second approval in the last round is refused by the core and leaves the history unchanged.
  const again = planAuthorityTransaction(parsed, { ...base, requestId: "approve-again", action: "approve",
    reviewRoundId: state.reviewRoundId, reviewVersion: state.reviewVersion, expectedRevision: state.revision,
    captureVersion: state.captureVersion },
  { contentVersion: state.reviewVersion, captureVersion: state.captureVersion, nextReviewRoundId: null, completionVerified: false });
  assert.equal(again.result.kind, "rejected");
  assert.equal(again.record.journal.length, 1024);
  assert.equal(deriveRoundHistoryFromAuthority(again.record, context).roundHistoryVersion, a.roundHistoryVersion);

  // A finalized core record (the core finalize action, which the human path
  // never commits) does not derive.
  const finalized = planAuthorityTransaction(parsed, { ...base, requestId: "finalize", action: "finalize",
    reviewRoundId: state.reviewRoundId, reviewVersion: state.approvedVersion, expectedRevision: state.revision,
    captureVersion: state.approvedCaptureVersion },
  { contentVersion: state.approvedVersion, captureVersion: digest(9999), nextReviewRoundId: null, completionVerified: true });
  assert.equal(finalized.result.kind, "committed");
  assert.equal(finalized.record.state.phase, "finalized");
  assert.equal(deriveRoundHistoryFromAuthority(finalized.record, context), null);
  // The context must be the record's own, and only v2 fill-phase records derive.
  assert.equal(deriveRoundHistoryFromAuthority(parsed, {}), null);
  assert.equal(deriveRoundHistoryFromAuthority(parsed, { projectId: "p", sessionId: "other" }), null);
  assert.equal(deriveRoundHistoryFromAuthority(parsed, { projectId: "other", sessionId: "s" }), null);
  const v1 = createAuthorityRecord({ projectId: "p", sessionId: "s", reviewRoundId: "v1-round", phase: "skeleton",
    revision: 0, reviewVersion: "shape-1", approvedVersion: null });
  const v1Approved = planAuthorityTransaction(v1, { protocolVersion: 1, requestId: "approve-v1", action: "approve",
    projectId: "p", sessionId: "s", reviewRoundId: "v1-round", reviewVersion: "shape-1", expectedRevision: 0 },
  { contentVersion: "shape-1", nextReviewRoundId: null, completionVerified: false });
  assert.equal(v1Approved.result.kind, "committed");
  assert.equal(v1Approved.record.state.phase, "fill");
  assert.equal(deriveRoundHistoryFromAuthority(v1Approved.record, context), null, "a v1 fill record does not derive");
  assert.equal(deriveRoundHistoryFromAuthority(null, context), null);
});

// Vector 11, binding half: a command log that endSession fills to the cap still
// binds (binding appends no command); one that fills before endSession never can.
// Built with the pure planner; the repeated core-free endSession entries are
// cloned (they differ only in request ID and identity) and validated by one parse.
plainTest("vector 11 binding: a log filled by endSession binds; a log full before endSession cannot", () => {
  const at = "2026-12-06T12:00:00.000Z", hex = n => n.toString(16).padStart(64, "0");
  const enrollment = commandCap => ({
    state: { protocolVersion: 2, projectId: "p", sessionId: "s", reviewRoundId: "r1", phase: "skeleton", revision: 0,
      reviewVersion: hex(1), captureVersion: hex(2), approvedVersion: null, approvedCaptureVersion: null },
    policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 3, sessionMismatchCap: 5, commandCap, authorityCap: commandCap },
    epoch: { epochId: "e1", reviewRoundId: "r1", keyHex: "00".repeat(32) },
  });
  const step = (r, command, effect) => {
    const planned = planHumanAuthorityCommand(r, command, effect);
    assert.equal(planned.persist, true, JSON.stringify(planned.result));
    return planned.record;
  };
  const verify = (r, requestId, action) => parseHumanCommand("verifyAndCommit", { requestId, action,
    code: deriveHumanCode(r.authority.state, action, Buffer.from(r.epochs.at(-1).keyHex, "hex")) });
  const core = (r, c, facts = {}, nextEpoch) => {
    const s = r.authority.state, selected = c.action !== "reshape", action = c.action;
    return { at, evidence: { kind: nextEpoch ? "reshape" : "core",
      intent: { protocolVersion: 2, requestId: c.requestId, action, projectId: "p", sessionId: "s", reviewRoundId: s.reviewRoundId,
        reviewVersion: selected ? s.reviewVersion : s.approvedVersion, captureVersion: selected ? s.captureVersion : s.approvedCaptureVersion,
        expectedRevision: s.revision },
      facts: { contentVersion: s.reviewVersion, captureVersion: s.captureVersion, nextReviewRoundId: null, completionVerified: false, ...facts },
      ...(nextEpoch ? { nextEpoch } : {}) } };
  };
  const noCore = { at, evidence: { kind: "no-core" } };
  const end = requestId => parseHumanCommand("endSession", { requestId });
  /** Three approved rounds through the planner. */
  const rounds = commandCap => {
    let r = createHumanAuthorityRecord(enrollment(commandCap));
    for (let k = 1; k <= 3; k++) {
      let c = verify(r, `approve-${k}`, "approve");
      r = step(r, c, core(r, c));
      if (k === 3) break;
      c = verify(r, `reshape-${k}`, "reshape");
      r = step(r, c, core(r, c, { contentVersion: hex(100 + k), captureVersion: hex(200 + k), nextReviewRoundId: `r${k + 1}` },
        { epochId: `e${k + 1}`, reviewRoundId: `r${k + 1}`, keyHex: hex(k + 1) }));
    }
    return r;
  };
  const intentFor = (record, roundHistoryVersion) => ({
    requestId: "publish-1", sessionId: "s", reviewRoundId: record.authority.state.reviewRoundId,
    approvedVersion: record.authority.state.approvedVersion, approvedCaptureVersion: record.authority.state.approvedCaptureVersion,
    finalCaptureVersion: hex(9), coveragePolicyVersion: hex(4), completionEvidenceVersion: hex(5), roundHistoryVersion,
    previous: null, next: { projectId: "p", publicationId: "pub-1", sequence: 1, outputVersion: hex(10) },
  });

  // Filled by endSession: 5 core commands, then endSession up to exactly 1024 commands.
  let r = rounds(1024);
  r = step(r, end("end-1"), noCore);
  r = step(r, end("end-2"), noCore);
  const raw = JSON.parse(JSON.stringify(r));
  const template = raw.commands.at(-1);
  for (let k = 3; raw.commands.length < 1024; k++) {
    const command = { ...template.command, requestId: `end-${k}` };
    raw.commands.push({ ...template, command, identityHex: Buffer.from(humanCommandIdentity("endSession", { requestId: `end-${k}` })).toString("hex"),
      result: { ...template.result, requestId: `end-${k}` } });
  }
  const full = parseHumanAuthorityRecord(raw);
  assert.ok(full, "the cloned endSession entries replay");
  assert.equal(full.commands.length, 1024);
  assert.equal(full.current.admissions, "revoked");
  assert.equal(planHumanAuthorityCommand(full, end("one-more"), noCore).result.kind, "journal-full");
  const history = deriveRoundHistoryFromAuthority(full.authority, full.context);
  assert.equal(history.roundHistory.length, 3);
  const bound = bindHumanFinalOutput(full, intentFor(full, history.roundHistoryVersion));
  assert.ok(bound, "binding a full log appends no command");
  assert.equal(bound.commands.length, 1024);
  assert.equal(bound.format, "skel-private-human-record-v3");
  assert.ok(parseHumanAuthorityRecord(JSON.parse(JSON.stringify(bound))), "the bound full record replays");
  assert.equal(bindHumanFinalOutput(full, intentFor(full, hex(6))), null);

  // Full before endSession: refused fill-phase recaptures (recorded, core-free)
  // fill a small cap while admissions are live.
  let early = rounds(8);
  for (let k = 1; early.commands.length < 8; k++) {
    early = step(early, parseHumanCommand("recapture", { requestId: `recapture-${k}` }), noCore);
  }
  assert.equal(early.current.admissions, "live");
  assert.equal(planHumanAuthorityCommand(early, end("end"), noCore).result.kind, "journal-full");
  const earlyHistory = deriveRoundHistoryFromAuthority(early.authority, early.context);
  assert.equal(bindHumanFinalOutput(early, intentFor(early, earlyHistory.roundHistoryVersion)), null,
    "a record whose log filled before endSession can never be bound");
});
