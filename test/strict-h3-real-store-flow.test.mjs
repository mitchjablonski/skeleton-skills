// #77/C7: the H3 decision flow against the REAL durable human authority store
// (lib/strict-human-authority-store.mjs), not the mock. Real workspace
// captures -> the listener's /api/view codes, issued from the durable record
// with the real codec -> page-side code check -> the code typed into the real
// console -> the real store verifies, observes under its lock and commits
// durably. Assertions read the record on disk (commands, journal, state).
//
// Fixture only: the store runs in-process (no command channel, so no reply
// cap or wall clock), with a fixed injected clock and fixed fixture entropy.
// The code issuer below is a test stand-in for the protected page's provider;
// no launcher, protected process, key custody or human input is involved.
// The mock flow (test/strict-h3-mock-flow.test.mjs) keeps the listener-only
// and fill-phase selection cases the real store has no counterpart for.
import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createDecisionListener, REQUEST_HEADER, TAB_HEADER } from "../lib/strict-decision-listener.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { parseStrictCaptureViewModel } from "../lib/strict-capture-view-dom.mjs";
import { parseDecisionCodes } from "../lib/strict-decision-codes.mjs";
import { createControlConsole, CONSOLE_COPY as C } from "../lib/strict-control-console.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createHumanAuthorityStore, openHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";

const lt = (name, fn) => test(name, { skip: process.platform !== "linux" && "the store needs Linux" }, fn);
const AT = "2026-11-14T00:00:00.000Z";
const PAGE_PHASE = { skeleton: "scaffold", fill: "fill", finalized: "done" };
const MANIFEST = [{ path: "a.js", mode: "fenced" }];
const SRC_A = "const a = 1;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n";
const CONTEXT = { projectId: "example-project", sessionId: "example-session" };
const wrongFor = (code) => (code.startsWith("0") ? "1111-1111" : "0000-0000");

const bindingOf = (s) => ({
  protocolVersion: 2, projectId: s.projectId, sessionId: s.sessionId, reviewRoundId: s.reviewRoundId,
  phase: PAGE_PHASE[s.phase], reviewVersion: s.reviewVersion, captureVersion: s.captureVersion,
  approvedVersion: s.approvedVersion, approvedCaptureVersion: s.approvedCaptureVersion, pendingNotes: false,
});

// Test stand-in for the protected issuer: codes for the durable state, keyed by
// the record's current epoch, offered under the same rules as the mock's.
function issueCodes(r) {
  const s = r.authority.state;
  const key = Buffer.from(r.epochs.find((e) => e.epochId === r.current.epochId).keyHex, "hex");
  if (s.phase === "skeleton")
    return { approve: { code: deriveHumanCode(s, "approve", key), revision: s.revision, reviewVersion: s.reviewVersion, captureVersion: s.captureVersion } };
  if (s.phase === "fill" && s.reviewVersion === s.approvedVersion && s.captureVersion === s.approvedCaptureVersion)
    return { reshape: { code: deriveHumanCode(s, "reshape", key), revision: s.revision, reviewVersion: s.approvedVersion, captureVersion: s.approvedCaptureVersion } };
  return {};
}

async function setup(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "skel-h3-real-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, "work"); fs.mkdirSync(work);
  const source = path.join(work, "a.js");
  const edit = (text) => fs.writeFileSync(source, text);
  edit(SRC_A);
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  t.after(() => fs.closeSync(fd));
  const observe = () => captureStrictManifest(fd, MANIFEST);
  const capA = observe();
  const captures = createCaptureStore(path.join(base, "captures")); captures.put(capA);

  // Protected callbacks, counted. Fixed clock and fixture entropy: no wall clock.
  const count = { observe: 0, clock: 0, key: 0, epoch: 0, round: 0 };
  const deps = {
    captureStore: captures,
    observeUnderLock() { count.observe++; return observe(); },
    clock() { count.clock++; return AT; },
    keyBytes() { count.key++; return Buffer.alloc(32, count.key); },
    epochId() { return `epoch-${++count.epoch}`; },
    roundId() { return `round-${1 + ++count.round}`; },
  };
  const state = { protocolVersion: 2, ...CONTEXT, reviewRoundId: "round-1", phase: "skeleton", revision: 0,
    reviewVersion: capA.shapeVersion, captureVersion: capA.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  // Per-round cap 5 as in the mock; the session cap is set above what these flows use.
  const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 5, sessionMismatchCap: 10, commandCap: 64, authorityCap: 32 };
  const dir = path.join(base, "authority");
  let store = createHumanAuthorityStore(dir, { state, policy }, deps);
  const file = path.join(dir, "human-authority.json");
  const record = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const bytes = () => fs.readFileSync(file);
  const reopen = () => { store = openHumanAuthorityStore(dir, CONTEXT, deps); };

  // The console's authority: the real store handle. loseNextReply() drops the
  // reply of the next call AFTER the store returned (the commit is durable).
  let dropNext = false;
  const sent = [];
  const call = (op, args) => {
    const result = store[op](args);
    if (dropNext) { dropNext = false; throw new Error("reply lost after commit"); }
    return result;
  };
  const authority = {
    verifyAndCommit: async (args) => { sent.push({ ...args }); return call("verifyAndCommit", args); },
    recapture: async (args) => call("recapture", args),
    endSession: async (args) => call("endSession", args),
    state: async () => store.state(),
  };

  let override = null;
  const listener = createDecisionListener({ provider: { read: () => {
    const r = record(), s = r.authority.state;
    return { binding: bindingOf(s), capture: captures.get(s.captureVersion), codes: override ? override(s) : issueCodes(r) };
  } } });
  const { origin } = await listener.start();
  t.after(() => listener.close());
  const host = new URL(origin).host;
  const req = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request(`${origin}${url}`, { method, headers: { host, ...headers }, agent: false }, (res) => {
      let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, text: b }));
    });
    r.on("error", reject); if (body !== undefined) r.write(body); r.end();
  });
  const nonce = new URL(listener.mintNavigation()).hash.slice(3);
  const bound = await req("POST", "/api/bind", { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, JSON.stringify({ nonce }));
  const tab = JSON.parse(bound.text).tab;
  // What the page does: fetch, validate the view, then check the codes against the rendered binding.
  const page = async () => {
    const r = await req("GET", "/api/view", { "sec-fetch-site": "same-origin", [TAB_HEADER]: tab, [REQUEST_HEADER]: "R".repeat(43) });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    const model = parseStrictCaptureViewModel(body.view);
    const codes = parseDecisionCodes(body.codes, model);
    assert.ok(codes, "page accepts the codes for the capture it renders");
    return { model, codes, dropped: body.codesDropped };
  };
  let n = 0;
  const con = createControlConsole({ authority, newRequestId: () => `req-${++n}` });
  return {
    con, page, record, bytes, reopen, edit, observe, capA, count, sent,
    store: () => store,
    loseNextReply: () => { dropNext = true; },
    overrideCodes: (fn) => { override = fn; },
  };
}

lt("approve: the page code goes through the console into the durable store", async (t) => {
  const f = await setup(t);
  const { codes, model } = await f.page();
  assert.equal(model.binding.phase, "scaffold");
  // the human types it lowercase with a space: same canonical code
  const typed = codes.approve.code.toLowerCase().replace("-", " ");
  const out = await f.con.handle(`approve ${typed}`);
  assert.match(out[0], new RegExp(`^Recorded: approve · shape ${f.capA.shapeVersion.slice(0, 12)}… · capture ${f.capA.captureVersion.slice(0, 12)}… · revision 1 · ${AT.replace(/\./g, "\\.")}\\.$`));
  assert.equal(f.sent[0].code, codes.approve.code, "the console sends the canonical code, not the typed spelling");
  const r = f.record();
  assert.deepEqual([r.authority.state.phase, r.authority.state.revision, r.authority.state.approvedVersion, r.authority.state.approvedCaptureVersion],
    ["fill", 1, f.capA.shapeVersion, f.capA.captureVersion]);
  assert.equal(r.commands.length, 1);
  assert.deepEqual(r.commands[0].command, { operationVersion: r.commands[0].command.operationVersion, operation: "verifyAndCommit", requestId: "req-1", action: "approve", code: codes.approve.code });
  assert.equal(r.commands[0].result.kind, "committed");
  assert.equal(r.commands[0].at, AT);
  assert.equal(r.authority.journal.length, 1);
  assert.equal(r.authority.journal[0].facts.captureVersion, f.capA.captureVersion, "the store observed the same capture under its lock");
  assert.equal(f.count.observe, 1);
});

lt("reshape: the page's reshape code is bound to the approved pair; typing it rotates the round, epoch and key", async (t) => {
  const f = await setup(t);
  const round1Approve = (await f.page()).codes.approve.code;
  await f.con.handle(`approve ${round1Approve}`);
  const fill = await f.page();
  assert.deepEqual(Object.keys(fill.codes), ["reshape"]);
  assert.equal(fill.codes.reshape.captureVersion, fill.model.binding.approvedCaptureVersion);
  // The store observes the reshaped workspace under its lock; the reply echoes the OLD approved pair.
  f.edit("const a = 3;\n// SKEL[1] step one, reshaped\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const capB = f.observe();
  const out = await f.con.handle(`reshape ${fill.codes.reshape.code}`);
  assert.match(out[0], new RegExp(`^Recorded: reshape · shape ${fill.codes.reshape.reviewVersion.slice(0, 12)}… · capture ${fill.codes.reshape.captureVersion.slice(0, 12)}… · revision 2 `));
  const r = f.record(), s = r.authority.state;
  assert.deepEqual([s.phase, s.reviewRoundId, s.reviewVersion, s.captureVersion, s.approvedCaptureVersion, s.revision],
    ["skeleton", "round-2", capB.shapeVersion, capB.captureVersion, null, 2]);
  assert.deepEqual(r.epochs.map((e) => [e.epochId, e.reviewRoundId]), [["epoch-1", "round-1"], ["epoch-2", "round-2"]]);
  assert.notEqual(r.epochs[0].keyHex, r.epochs[1].keyHex);
  assert.equal(r.current.epochId, "epoch-2");
  assert.deepEqual([r.commands.length, r.authority.journal.length], [2, 2]);
  const again = await f.page();
  assert.equal(again.model.binding.reviewRoundId, "round-2");
  assert.equal(again.model.shown.captureVersion, capB.captureVersion);
  assert.notEqual(again.codes.approve.code, round1Approve, "a new round never reuses the old approve code");
  assert.match((await f.con.handle(`approve ${again.codes.approve.code}`))[0], /^Recorded: approve .* revision 3 /);
});

lt("a code from an older snapshot is a mismatch after a changed recapture; the new page code works", async (t) => {
  const f = await setup(t);
  const old = (await f.page()).codes.approve.code;
  f.edit("const a = 2;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const capB = f.observe();
  await f.con.handle("recapture");
  assert.match((await f.con.handle("yes"))[0], /new snapshot is under review · .* revision 1\./);
  let r = f.record();
  assert.deepEqual([r.authority.state.revision, r.authority.state.captureVersion], [1, capB.captureVersion], "a changed recapture advances the durable revision");
  const stale = await f.con.handle(`approve ${old}`);
  assert.match(stale[0], /doesn't match the snapshot under review now/);
  r = f.record();
  assert.equal(r.commands.at(-1).result.kind, "mismatch");
  assert.deepEqual([r.current.roundMismatchCount, r.current.sessionMismatchCount], [1, 1]);
  assert.deepEqual([r.authority.journal.length, r.authority.state.phase], [1, "skeleton"], "a mismatch reaches no core transition");
  const fresh = (await f.page()).codes.approve.code;
  assert.notEqual(fresh, old);
  assert.match((await f.con.handle(`approve ${fresh}`))[0], /^Recorded: approve/);
  assert.equal(f.record().authority.state.approvedCaptureVersion, capB.captureVersion);
});

lt("a lost reply after commit: the retry, through a reopened store, returns the journaled answer and commits only once", async (t) => {
  const f = await setup(t);
  const code = (await f.page()).codes.approve.code;
  f.loseNextReply();
  assert.deepEqual(await f.con.handle(`approve ${code}`), [C.unknownOutcome]);
  const committed = f.bytes();
  assert.deepEqual([f.record().commands.length, f.record().authority.state.phase], [1, "fill"], "the commit is durable without a reply");
  assert.deepEqual(await f.con.handle(`approve ${code}`), [C.keptBlocksNew]);
  f.reopen();
  const before = { ...f.count };
  await f.con.handle("retry");
  assert.match((await f.con.handle("yes"))[0], /^Recorded: approve · .* revision 1 /);
  assert.deepEqual(f.sent.map((s) => s.requestId), ["req-1", "req-1"], "the retry resends the identical request");
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.deepEqual(f.bytes(), committed, "the replay leaves the record unchanged");
  assert.deepEqual(f.count, before, "the replay used no observation, clock or entropy");
  const r = f.record();
  assert.deepEqual([r.commands.length, r.authority.journal.length, r.authority.state.revision], [1, 1, 1], "committed once");
  // An identical duplicate straight to the store is answered from the record again.
  assert.deepEqual(f.store().verifyAndCommit(f.sent[0]), r.commands[0].result);
  assert.deepEqual(f.bytes(), committed);
});

lt("five wrong codes lock the round; recapture keeps the lock (candidate-no-recapture-reset-v1); only a new session unlocks", async (t) => {
  const f = await setup(t);
  const real = (await f.page()).codes.approve.code;
  const wrong = wrongFor(real);
  for (let i = 0; i < 4; i++) assert.match((await f.con.handle(`approve ${wrong}`))[0], /doesn't match/);
  // An unchanged recapture keeps the count: the fifth failure still locks.
  await f.con.handle("recapture"); assert.match((await f.con.handle("yes"))[0], /unchanged · revision 0\./);
  assert.equal(f.record().authority.state.revision, 0, "an unchanged recapture keeps the revision");
  assert.equal(f.record().current.roundMismatchCount, 4, "an unchanged recapture keeps the count");
  const fifth = await f.con.handle(`approve ${wrong}`);
  assert.match(fifth[0], /doesn't match/);
  assert.equal(fifth[2], "0 attempts left in this review round.");
  assert.deepEqual(await f.con.handle(`approve ${real}`), [C.locked["new-session"]]);
  // A changed recapture keeps the lock too, and the page's fresh code is still refused.
  f.edit("const a = 9;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  await f.con.handle("recapture"); assert.match((await f.con.handle("yes"))[0], /new snapshot/);
  assert.deepEqual(await f.con.handle(`approve ${(await f.page()).codes.approve.code}`), [C.locked["new-session"]]);
  const r = f.record();
  assert.deepEqual([r.current.roundMismatchCount, r.current.sessionMismatchCount, r.current.epochId, r.epochs.length], [5, 5, "epoch-1", 1], "recapture never resets the counters or the key");
  assert.deepEqual([r.authority.state.phase, r.authority.state.approvedCaptureVersion], ["skeleton", null]);
  assert.deepEqual(r.commands.slice(-3).map((e) => e.result.kind), ["locked", "recaptured", "locked"]);
});

lt("the listener drops codes that don't bind the rendered capture; the honest record-issued codes are accepted", async (t) => {
  const f = await setup(t);
  f.overrideCodes((s) => ({ approve: { code: "K7M2-QX9D", revision: s.revision, reviewVersion: s.reviewVersion, captureVersion: "0".repeat(64) } }));
  assert.deepEqual([(await f.page()).codes, (await f.page()).dropped], [{}, true]);
  f.overrideCodes(null);
  await f.con.handle(`approve ${(await f.page()).codes.approve.code}`);
  f.overrideCodes((s) => ({ reshape: { code: "K7M2-QX9D", revision: s.revision, reviewVersion: s.approvedVersion, captureVersion: "0".repeat(64) } }));
  assert.equal((await f.page()).dropped, true);
  f.overrideCodes(null);
  assert.deepEqual(Object.keys((await f.page()).codes), ["reshape"], "the honest reshape code is accepted");
});

lt("journal identity includes the operation; a lost end reply retries exactly; nothing changes after the session ends", async (t) => {
  const f = await setup(t);
  const store = () => f.store();
  const code = (await f.page()).codes.approve.code;
  const wrong = wrongFor(code);
  const first = store().verifyAndCommit({ action: "approve", code: wrong, requestId: "x-1" });
  assert.equal(first.kind, "mismatch");
  const afterFirst = f.bytes();
  // Cross-operation reuse of an id is refused and never replaces the original entry.
  assert.deepEqual(store().endSession({ requestId: "x-1" }), { requestId: "x-1", kind: "rejected", code: "request-reused" });
  assert.deepEqual(store().recapture({ requestId: "x-1" }), { requestId: "x-1", kind: "rejected", code: "request-reused" });
  assert.deepEqual(store().verifyAndCommit({ action: "approve", code: wrong, requestId: "x-1" }), first, "original entry kept");
  assert.deepEqual(f.bytes(), afterFirst, "reuse and exact replay write nothing");
  assert.equal(f.record().current.sessionMismatchCount, 1, "the replayed mismatch is counted once");
  // Recapture and end carry no action/code, so only the operation tells their identities apart.
  assert.equal(store().recapture({ requestId: "y-1" }).kind, "recaptured");
  assert.deepEqual(store().endSession({ requestId: "y-1" }), { requestId: "y-1", kind: "rejected", code: "request-reused" });
  // A lost end reply, retried with the SAME id, returns the journaled answer without executing again.
  const ends = () => f.record().commands.filter((e) => e.command.operation === "endSession").length;
  f.loseNextReply();
  await f.con.handle("end");
  assert.deepEqual(await f.con.handle("yes"), [C.endUnknown]);
  assert.equal(ends(), 1, "the end was committed although its reply was lost");
  const endEntry = f.record().commands.at(-1);
  assert.deepEqual(endEntry.result, { kind: "admissions-revoked", requestId: endEntry.command.requestId, at: AT });
  const atEnd = f.bytes();
  assert.deepEqual(store().endSession({ requestId: endEntry.command.requestId }), endEntry.result);
  assert.equal(ends(), 1, "the exact retry came from the journal");
  assert.deepEqual(f.bytes(), atEnd);
  // Through the console: the pending end resends the same id and reports decisions closed.
  await f.con.handle("end");
  assert.match((await f.con.handle("yes"))[0], /New decisions are now closed/);
  assert.equal(ends(), 1, "the console's resend of the lost end was answered from the journal");
  assert.match((await f.con.handle("status")).join(" "), /New decisions are closed for this session/);
  // After closure: no recapture effects (revision, selected capture, counters) and no decisions.
  f.edit("const a = 5;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const before = f.record(), observed = f.count.observe;
  assert.deepEqual(store().recapture({ requestId: "x-2" }), { requestId: "x-2", kind: "rejected", code: "session-ended" });
  assert.equal(store().verifyAndCommit({ action: "approve", code, requestId: "x-3" }).code, "session-ended");
  const after = f.record();
  assert.deepEqual([after.authority, after.current, after.epochs], [before.authority, before.current, before.epochs], "nothing mutated after end");
  assert.deepEqual(after.commands.slice(0, before.commands.length), before.commands);
  assert.deepEqual(after.commands.slice(before.commands.length).map((e) => e.result.code), ["session-ended", "session-ended"], "the refusals are journaled, nothing else");
  assert.equal(f.count.observe, observed, "a closed session observes nothing");
});

lt("reshape starts a new round with fresh round counters; the session count carries on", async (t) => {
  const f = await setup(t);
  await f.con.handle(`approve ${(await f.page()).codes.approve.code}`);
  const reshape = (await f.page()).codes.reshape.code;
  const wrong = wrongFor(reshape);
  assert.equal((await f.con.handle(`reshape ${wrong}`))[2], "4 attempts left in this review round.");
  assert.equal((await f.con.handle(`reshape ${wrong}`))[2], "3 attempts left in this review round.");
  assert.match((await f.con.handle(`reshape ${reshape}`))[0], /^Recorded: reshape/);
  let r = f.record();
  assert.deepEqual([r.current.roundMismatchCount, r.current.sessionMismatchCount], [0, 2]);
  const fresh = (await f.page()).codes.approve.code;
  assert.equal((await f.con.handle(`approve ${wrongFor(fresh)}`))[2], "4 attempts left in this review round.");
  r = f.record();
  assert.deepEqual([r.current.roundMismatchCount, r.current.sessionMismatchCount], [1, 3]);
});

// C13 against the real store: the store observes the workspace under its lock
// at approval, so a drift after the page was rendered (even a same-shape,
// same-size byte edit) is refused as stale-review. Approval never names a
// capture other than the one observed and shown.
lt("capture-version mismatch: a workspace edit after the page rendered refuses approval; recapture then approve names the new capture", async (t) => {
  const f = await setup(t);
  const view = await f.page();
  assert.equal(view.codes.approve.captureVersion, f.capA.captureVersion);
  // Same shape, same byte length, different bytes inside the fence.
  const sameShape = SRC_A.replace("SKEL_TODO", "SKEL_TOD0");
  assert.equal(Buffer.byteLength(sameShape), Buffer.byteLength(SRC_A));
  f.edit(sameShape);
  const capS = f.observe();
  assert.equal(capS.shapeVersion, f.capA.shapeVersion);
  assert.notEqual(capS.captureVersion, f.capA.captureVersion);
  const refused = await f.con.handle(`approve ${view.codes.approve.code}`);
  assert.deepEqual(refused, [C.rejectedDecision["stale-review"]]);
  let r = f.record();
  assert.deepEqual([r.authority.state.phase, r.authority.state.approvedCaptureVersion, r.authority.state.revision], ["skeleton", null, 0]);
  assert.deepEqual(r.commands.at(-1).result, { kind: "rejected", code: "stale-review", requestId: "req-1" });
  assert.equal(r.authority.journal.at(-1).facts.captureVersion, capS.captureVersion, "the refusal records the capture the store observed");
  assert.equal(r.current.sessionMismatchCount, 0, "a stale capture is not a wrong code");
  // A shape change is refused the same way.
  f.edit("const a = 'B';\n// SKEL[1] step one B\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const capB = f.observe();
  assert.deepEqual(await f.con.handle(`approve ${view.codes.approve.code}`), [C.rejectedDecision["stale-review"]]);
  // The page still shows A until recapture; afterwards the stale A code is a mismatch and B's code commits B.
  assert.equal((await f.page()).model.shown.captureVersion, f.capA.captureVersion);
  await f.con.handle("recapture");
  assert.match((await f.con.handle("yes"))[0], /new snapshot is under review/);
  assert.match((await f.con.handle(`approve ${view.codes.approve.code}`))[0], /doesn't match the snapshot under review now/);
  const viewB = await f.page();
  assert.equal(viewB.model.shown.captureVersion, capB.captureVersion);
  const commit = await f.con.handle(`approve ${viewB.codes.approve.code}`);
  assert.match(commit[0], new RegExp(`^Recorded: approve · shape ${capB.shapeVersion.slice(0, 12)}… · capture ${capB.captureVersion.slice(0, 12)}…`));
  r = f.record();
  assert.deepEqual([r.authority.state.approvedVersion, r.authority.state.approvedCaptureVersion], [capB.shapeVersion, capB.captureVersion]);
  assert.deepEqual(r.authority.journal.map((e) => e.result.kind), ["rejected", "rejected", "recaptured", "committed"]);
});
