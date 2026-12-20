// #77 control-window console logic (H3 proposal), against a scripted mock authority.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createControlConsole, normalizeCode, acceptInput, CONTROL_BANNER, CONSOLE_COPY as C } from "../lib/strict-control-console.mjs";
import { CONTROL_BANNER as PAGE_BANNER, DECISION_CODE_RE } from "../lib/strict-decision-codes.mjs";

const A = "a".repeat(64), B = "b".repeat(64), AT = "2026-11-13T04:00:00Z";
// Script entries are functions of the request (so they can echo requestId) or plain replies.
function mock(script = {}) {
  const calls = [];
  const next = (name, arg) => { calls.push({ name, arg }); const q = script[name] ?? []; const r = q.length > 1 ? q.shift() : q[0]; return typeof r === "function" ? r(arg) : r; };
  return { calls, authority: {
    verifyAndCommit: async (a) => next("verify", a), recapture: async (a) => next("recapture", a),
    endSession: async (a) => next("end", a), state: async () => next("state"),
  } };
}
const echo = (body) => (arg) => ({ requestId: arg.requestId, ...body });
const committed = (action = "approve", o = {}) => echo({ kind: "committed", action, revision: 8, reviewVersion: A, captureVersion: B, at: AT, ...o });
const mismatch = echo({ kind: "mismatch", revision: 9, reviewVersion: A, captureVersion: B, attemptsLeft: 1 });
const unavailable = echo({ kind: "unavailable" });
let ids = 0;
const make = (script) => { const m = mock(script); return { m, c: createControlConsole({ authority: m.authority, newRequestId: () => `req-${++ids}` }) }; };
const keepThenRetry = async (c) => { await c.handle("approve K7M2-QX9D"); await c.handle("retry"); return c.handle("yes"); };

test("approval-only console never offers or dispatches end or reshape, even after approval", async () => {
  const m = mock({ verify: [committed()] });
  const c = createControlConsole({ authority: m.authority, approvalOnly: true, newRequestId: () => "one" });
  const help = (await c.handle("help")).join(" ");
  assert.match(help, /approve.*recapture.*retry.*status/);
  assert.doesNotMatch(help, /\bend\b|reshape/);
  for (const cmd of ["END", "yes", "reshape K7M2-QX9D"]) {
    assert.deepEqual(await c.handle(cmd), [C.unknownCommand]);
  }
  assert.match((await c.handle("approve K7M2-QX9D"))[0], /^Recorded/);
  assert.deepEqual(await c.handle("end"), [C.unknownCommand]);
  assert.deepEqual(m.calls.map(call => call.name), ["verify"]);
});

test("approval-only refusals and retry guidance do not send the operator to end or reload", async () => {
  const locked = echo({ kind: "locked", unlock: "new-session" });
  const stale = echo({ kind: "rejected", code: "stale-review" });
  const changed = echo({ kind: "recaptured", changed: true, revision: 9, reviewVersion: A, captureVersion: B });
  const last = arg => ({ ...mismatch(arg), attemptsLeft: 0 });
  const m = mock({ verify: [locked, stale, mismatch, last, unavailable, locked], recapture: [changed] });
  const c = createControlConsole({ authority: m.authority, approvalOnly: true, newRequestId: () => `req-${++ids}` });
  const line = async cmd => {
    const text = (await c.handle(cmd)).join(" ");
    assert.doesNotMatch(text, /\bend\b|reload/i);
    return text;
  };
  const approve = () => line("approve K7M2-QX9D");
  assert.match(await approve(), /operator/);
  assert.match(await approve(), /recapture/);
  assert.match(await approve(), /1 attempt/);
  assert.match(await approve(), /operator/);
  assert.match(await approve(), /unknown/);
  assert.match(await approve(), /retry/);
  await line("retry");
  assert.match(await line("yes"), /retry/);
  await line("recapture");
  assert.match(await line("yes"), /run the approval step again/);
});

test("code normalisation and input policy", () => {
  assert.equal(normalizeCode("k7m2 qx9d"), "K7M2-QX9D");
  assert.equal(normalizeCode("IOLL-0000"), "1011-0000");
  for (const bad of ["K7M2-QX9", "K7M2-QX9DD", "K7U2-QX9D", "K7M2_QX9D", "", null]) assert.equal(normalizeCode(bad), null, String(bad));
  for (const bad of ["approve\nyes", "approve\r", "\x1b]52;c;Zm9v\x07", "approve \x9b2J", "approve\tK7M2", "a b", "a​b", "a\x7fb", "x".repeat(201)])
    assert.equal(acceptInput(bad), null, JSON.stringify(bad));
  assert.equal(acceptInput("  approve K7M2-QX9D "), "approve K7M2-QX9D");
});

test("banner and code format match the decision page", () => {
  assert.equal(CONTROL_BANNER, PAGE_BANNER);
  for (const typed of ["k7m2 qx9d", "iolz-0000"]) assert.match(normalizeCode(typed), DECISION_CODE_RE);
});

test("approve echoes the committed reply (with time) after commit", async () => {
  const { m, c } = make({ verify: [committed()] });
  const out = await c.handle("approve k7m2 qx9d");
  assert.equal(m.calls[0].arg.code, "K7M2-QX9D");
  assert.deepEqual(out, [`Recorded: approve · shape ${A.slice(0, 12)}… · capture ${B.slice(0, 12)}… · revision 8 · ${AT}.`]);
  assert.equal(c.kept(), null);
});

test("one request in flight: concurrent commands are refused, so replies can't race", async () => {
  let release;
  const { m, c } = make({ verify: [() => new Promise((r) => { release = r; })], state: [{ phase: "skeleton", revision: 1, reviewVersion: A, captureVersion: B }] });
  const first = c.handle("approve K7M2-QX9D");
  assert.deepEqual(await c.handle("reshape M3P8-4TWZ"), [C.busy]);
  assert.deepEqual(await c.handle("recapture"), [C.busy]);
  assert.match((await c.handle("status")).join(" "), /being sent/);
  assert.equal(m.calls.filter((x) => x.name === "verify").length, 1);
  release({ kind: "unavailable", requestId: m.calls[0].arg.requestId });
  assert.deepEqual(await first, [C.unknownOutcome]);
  assert.ok(c.kept());
});

test("a resend that again gets no usable answer says retrying won't help and not to re-enter the code (sts-qe9v)", async () => {
  for (const second of [unavailable, echo({ kind: "rejected", code: "unavailable" }), () => { throw new Error("locked"); }]) {
    const { m, c } = make({ verify: [unavailable, second, unavailable, committed()] });
    const first = await c.handle("approve K7M2-QX9D");
    assert.deepEqual(first, [C.unknownOutcome]);
    assert.match(C.unknownOutcome, /whether the request was recorded is unknown\. Don't type the code again\. Type retry/);
    await c.handle("retry");
    assert.deepEqual(await c.handle("yes"), [C.stillUnavailable]);
    assert.match(C.stillUnavailable, /still unknown/);
    assert.match(C.stillUnavailable, /Retrying may not help while its storage is locked\./);
    assert.match(C.stillUnavailable, /Type retry once more, or stop the session from the launcher and report this\./);
    assert.match(C.stillUnavailable, /Never type the code again\.$/);
    assert.doesNotMatch(C.stillUnavailable, /won't help|can't help/, "a resend can miss transiently, so the copy mustn't promise retry is futile");
    // The request stays kept with its id: a new code is still refused, and an explicit retry still resends it.
    assert.ok(c.kept());
    assert.deepEqual(await c.handle("approve M3P8-4TWZ"), [C.keptBlocksNew]);
    await c.handle("retry");
    assert.deepEqual(await c.handle("yes"), [C.stillUnavailable]);
    await c.handle("retry");
    assert.match((await c.handle("yes"))[0], /^Recorded: approve/);
    assert.deepEqual(new Set(m.calls.filter((x) => x.name === "verify").map((x) => x.arg.requestId)).size, 1);
  }
});

test("unknown outcomes keep the request; retyping is refused; retry resends the same id and code after yes", async () => {
  const unknowns = [unavailable, echo({ kind: "rejected", code: "unavailable" }), () => { throw new Error("socket"); },
    committed("reshape"), committed("approve", { at: "yesterday" }), committed("approve", { reviewVersion: `${A}\x1b]0;X\x07` }),
    committed("approve", { revision: -1 }), (a) => ({ kind: "committed", action: "approve", revision: 1, reviewVersion: A, captureVersion: B, at: AT, requestId: `${a.requestId}x` }),
    () => ({ get kind() { throw new Error("boom"); } }), () => new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); } }),
    echo({ junk: 1 }), null];
  for (const [i, unknown] of unknowns.entries()) {
    const { m, c } = make({ verify: [unknown, committed()] });
    const out = await c.handle("approve K7M2-QX9D");
    assert.ok([C.unknownOutcome, C.malformedReply].includes(out[0]), `case ${i}: ${out}`);
    assert.ok(c.kept(), `case ${i}`);
    assert.deepEqual(await c.handle("approve M3P8-4TWZ"), [C.keptBlocksNew], `case ${i}`);
    await c.handle("retry");
    const done = await c.handle("yes");
    assert.equal(m.calls[1].arg.requestId, m.calls[0].arg.requestId, `case ${i}`);
    assert.equal(m.calls[1].arg.code, "K7M2-QX9D");
    assert.match(done[0], /^Recorded: approve/, `case ${i}`);
  }
});

test("answers to a resend that can't settle the original keep the request", async () => {
  const cant = [echo({ kind: "rejected", code: "unauthorized-channel" }), echo({ kind: "rejected", code: "session-ended" }),
    echo({ kind: "rejected", code: "request-reused" }), mismatch, echo({ kind: "locked", unlock: "recapture" }), echo({ kind: "journal-full" })];
  for (const [i, reply] of cant.entries()) {
    const { c } = make({ verify: [unavailable, reply] });
    assert.deepEqual(await keepThenRetry(c), [C.stillUnknown], `case ${i}`);
    assert.ok(c.kept(), `case ${i}`);
    assert.deepEqual(await c.handle("approve M3P8-4TWZ"), [C.keptBlocksNew], `case ${i}`);
  }
  // stale-review/revision-conflict/invalid-transition come after the journal lookup: never recorded, even on a resend.
  for (const code of ["stale-review", "revision-conflict", "invalid-transition"]) {
    const { c } = make({ verify: [unavailable, echo({ kind: "rejected", code })] });
    assert.deepEqual(await keepThenRetry(c), [C.rejectedDecision[code]]);
    assert.equal(c.kept(), null, code);
  }
});

test("first-send refusals say this request made no change and clear nothing-kept", async () => {
  for (const code of ["stale-review", "revision-conflict", "invalid-transition", "unauthorized-channel", "session-ended", "request-reused"]) {
    const { c } = make({ verify: [echo({ kind: "rejected", code })] });
    const out = await c.handle("approve K7M2-QX9D");
    assert.equal(out[0], C.rejectedDecision[code]);
    assert.doesNotMatch(out[0], /earlier send/);
    assert.equal(c.kept(), null, code);
  }
  const { c } = make({ verify: [echo({ kind: "journal-full" })] });
  assert.deepEqual(await c.handle("approve K7M2-QX9D"), [C.journalFull]);
  assert.equal(c.kept(), null);
});

test("record-unreadable keeps the request and says a retry won't help", async () => {
  const { c } = make({ verify: [echo({ kind: "record-unreadable" })] });
  assert.deepEqual(await c.handle("approve K7M2-QX9D"), [C.recordUnreadable]);
  assert.ok(c.kept());
});

test("mismatch on a first send is generic, shows state and attempts, never echoes the code", async () => {
  const { c } = make({ verify: [mismatch] });
  const out = await c.handle("approve K7M2-QX9D");
  assert.match(out[0], /doesn't match the snapshot under review now. Nothing was recorded/);
  assert.match(out[1], /revision 9/);
  assert.equal(out[2], "1 attempt left in this review round.");
  assert.ok(!out.join(" ").includes("K7M2"));
  assert.doesNotMatch(out.join(" "), /older|stale|mistyp|wrong action/i);
  assert.equal(c.kept(), null);
  const { c: c2 } = make({ verify: [echo({ kind: "mismatch", revision: 9, reviewVersion: A, captureVersion: B, attemptsLeft: -1 })] });
  assert.deepEqual(await c2.handle("approve K7M2-QX9D"), [C.malformedReply]);
  assert.ok(c2.kept());
});

test("locked rounds name the unlock and clear", async () => {
  for (const unlock of ["recapture", "new-session"]) {
    const { c } = make({ verify: [echo({ kind: "locked", unlock })] });
    assert.deepEqual(await c.handle("reshape K7M2-QX9D"), [C.locked[unlock]]);
    assert.equal(c.kept(), null);
  }
});

test("a fresh capture refusal is conclusive only for approval or recapture", async () => {
  const failure = echo({ kind: "refused", reason: "capture-failed" });
  const { c } = make({ verify: [failure, committed()], recapture: [failure] });
  const expected = await c.handle("approve K7M2-QX9D");
  assert.match(expected[0], /couldn't be captured.*Nothing was recorded.*try again/);
  assert.equal(c.kept(), null);
  await c.handle("recapture");
  assert.deepEqual(await c.handle("yes"), expected);
  assert.equal(c.kept(), null);
  assert.match((await c.handle("approve K7M2-QX9D"))[0], /Recorded/);
  const retry = make({ verify: [unavailable, failure] }).c;
  assert.deepEqual(await keepThenRetry(retry), [C.stillUnknown]);
  assert.ok(retry.kept());
  const reshape = make({ verify: [failure] }).c;
  assert.deepEqual(await reshape.handle("reshape K7M2-QX9D"), [C.malformedReply]);
  assert.ok(reshape.kept());
});

test("recapture: needs yes, warns and abandons a kept request, reports changed/unchanged/refused", async () => {
  const { m, c } = make({ verify: [unavailable], recapture: [echo({ kind: "recaptured", changed: true, revision: 3, reviewVersion: A, captureVersion: B }),
    echo({ kind: "recaptured", changed: false, revision: 3, reviewVersion: A, captureVersion: B }), echo({ kind: "refused", reason: "fill-phase" }),
    echo({ kind: "recaptured", changed: "yes", revision: 3, reviewVersion: A, captureVersion: B })] });
  await c.handle("approve K7M2-QX9D");
  assert.equal((await c.handle("recapture"))[0], C.recaptureAbandons);
  assert.equal(m.calls.filter((x) => x.name === "recapture").length, 0);
  assert.match((await c.handle("yes"))[0], /new snapshot is under review/);
  assert.equal(c.kept(), null);
  await c.handle("recapture"); assert.deepEqual(await c.handle("yes"), ["Recaptured: the snapshot is unchanged · revision 3."]);
  await c.handle("recapture"); assert.deepEqual(await c.handle("yes"), [C.recaptureRefused["fill-phase"]]); assert.equal(c.kept(), null);
  await c.handle("recapture"); assert.deepEqual(await c.handle("yes"), [C.malformedReply]); assert.ok(c.kept(), "malformed recapture keeps it");
  const { c: c3 } = make({ recapture: [echo({ kind: "rejected", code: "stale-review" })] });
  await c3.handle("recapture");
  assert.deepEqual(await c3.handle("yes"), [C.rejectedRecapture["stale-review"]]);
  assert.doesNotMatch(C.rejectedRecapture["stale-review"], /code/);
});

test("end: needs yes, warns about a kept request, then every command but status/help is refused", async () => {
  const { m, c } = make({ verify: [unavailable], end: [echo({ kind: "admissions-revoked", at: AT })] });
  await c.handle("approve K7M2-QX9D");
  assert.equal((await c.handle("end"))[0], C.endAbandons);
  await c.handle("yes");
  assert.ok(c.ended());
  assert.equal(c.kept(), null);
  assert.deepEqual(await c.handle("approve M3P8-4TWZ"), [C.ended]);
  assert.deepEqual(await c.handle("retry"), [C.ended]);
  assert.equal(m.calls.filter((x) => x.name === "end").length, 1);
  const { c: c2 } = make({ end: [() => { throw new Error("x"); }] });
  await c2.handle("end"); assert.deepEqual(await c2.handle("yes"), [C.endUnknown]); assert.equal(c2.ended(), false);
});

test("prompts: anything but yes cancels; a refused input line cancels too; extra words are refused", async () => {
  const { m, c } = make({ verify: [unavailable], recapture: [echo({ kind: "recaptured", changed: false, revision: 1, reviewVersion: A, captureVersion: B })] });
  assert.deepEqual(await c.handle("retry"), [C.nothingToRetry]);
  await c.handle("recapture");
  assert.deepEqual(await c.handle("approve K7M2-QX9D\nyes"), [C.refusedInput]);
  assert.deepEqual(await c.handle("yes"), [C.unknownCommand], "the prompt was cancelled; a bare yes is just unknown");
  assert.equal(m.calls.filter((x) => x.name === "recapture").length, 0);
  await c.handle("approve K7M2-QX9D");
  await c.handle("retry");
  assert.deepEqual(await c.handle("y"), [C.cancelled]);
  assert.ok(c.kept());
  for (const cmd of ["retry foo", "recapture now", "end please"]) assert.deepEqual(await c.handle(cmd), [C.unknownCommand], cmd);
});

test("output never echoes raw input or authority-supplied text, and holds no control characters", async () => {
  const evil = "\x1b]0;APPROVED\x07";
  const { c } = make({
    verify: [committed("approve", { reviewVersion: `${A}${evil}` }), echo({ kind: "rejected", code: `stale-review${evil}` })],
    state: [{ phase: `skeleton${evil}`, revision: 1, reviewVersion: A, captureVersion: B }],
  });
  const outs = [];
  for (const line of ["approve K7M2-QX9D", "retry", "yes", "hello-unique-input", "approve NOTACODE!", "status", `approve ${evil}`]) outs.push(...await c.handle(line));
  const text = outs.join("\n");
  assert.doesNotMatch(text, /[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
  assert.ok(!text.includes("hello-unique-input") && !text.includes("NOTACODE") && !text.includes("APPROVED"));
  assert.equal(outs[0], C.malformedReply);
  assert.equal(outs.filter((l) => l === C.malformedReply).length, 2);
  assert.ok(outs.some((l) => /state is unknown/.test(l)), "malformed state phase is not printed");
});

test("status prints validated state and mentions a kept request", async () => {
  const { c } = make({ verify: [unavailable], state: [{ phase: "skeleton", revision: 4, reviewVersion: A, captureVersion: B }] });
  await c.handle("approve K7M2-QX9D");
  const out = await c.handle("status");
  assert.match(out[0], /^Phase skeleton · shape a{12}… · capture b{12}… · revision 4\.$/);
  assert.match(out[1], /outcome is unknown/);
});

test("pure text layer loaded only by the disabled control session", () => {
  const src = readFileSync(new URL("../lib/strict-control-console.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]), ["./strict-protocol.mjs"]);
  for (const bad of [/node:/, /process\./, /fetch\(/, /crypto|hmac/i]) assert.doesNotMatch(src, bad);
  for (const dir of ["lib", "bin"]) for (const f of readdirSync(new URL(`../${dir}/`, import.meta.url)))
    if (dir !== "lib" || !["strict-control-console.mjs", "strict-control-session.mjs", "strict-launcher-console-worker.mjs"].includes(f))
      assert.doesNotMatch(readFileSync(new URL(`../${dir}/${f}`, import.meta.url), "utf8"), /strict-control-(console|session)/, f);
});

test("a failing request-id factory sends nothing and never abandons a pending retry", async () => {
  let fail = false, n = 0;
  const m = mock({ verify: [unavailable], recapture: [echo({ kind: "recaptured", changed: false, revision: 1, reviewVersion: A, captureVersion: B })], end: [echo({ kind: "admissions-revoked", at: AT })] });
  const c = createControlConsole({ authority: m.authority, newRequestId: () => { if (fail) throw new Error("rng"); return `id-${++n}`; } });
  await c.handle("approve K7M2-QX9D");
  const before = c.kept();
  fail = true;
  for (const cmd of ["recapture", "end"]) {
    await c.handle(cmd);
    assert.deepEqual(await c.handle("yes"), [C.noRequestId], cmd);
    assert.deepEqual(c.kept(), before, `${cmd} kept the pending retry`);
  }
  const fresh = createControlConsole({ authority: m.authority, newRequestId: () => "bad id with spaces" });
  assert.deepEqual(await fresh.handle("approve K7M2-QX9D"), [C.noRequestId]);
  assert.equal(m.calls.filter((x) => x.name !== "verify").length, 0, "nothing else was sent");
  assert.equal(m.calls.length, 1);
});

test("an end with an unknown outcome blocks every other request until decisions are confirmed closed", async () => {
  const { m, c } = make({ verify: [unavailable], end: [unavailable, echo({ kind: "admissions-revoked", at: AT })] });
  await c.handle("approve K7M2-QX9D");
  await c.handle("end");
  assert.deepEqual(await c.handle("yes"), [C.endUnknown]);
  for (const cmd of ["approve M3P8-4TWZ", "reshape M3P8-4TWZ", "retry", "recapture"]) assert.deepEqual(await c.handle(cmd), [C.ending], cmd);
  assert.equal(m.calls.filter((x) => x.name === "verify").length, 1, "no new decision went out");
  assert.match((await c.handle("end"))[0], /again/);
  await c.handle("yes");
  assert.ok(c.ended());
  assert.deepEqual(await c.handle("approve M3P8-4TWZ"), [C.ended]);
});

test("status and help cancel a pending yes/no prompt", async () => {
  const { m, c } = make({ recapture: [echo({ kind: "recaptured", changed: false, revision: 1, reviewVersion: A, captureVersion: B })], state: [{ phase: "skeleton", revision: 1, reviewVersion: A, captureVersion: B }] });
  for (const interrupt of ["status", "help"]) {
    await c.handle("recapture");
    await c.handle(interrupt);
    assert.deepEqual(await c.handle("yes"), [C.unknownCommand], interrupt);
  }
  assert.equal(m.calls.filter((x) => x.name === "recapture").length, 0);
});

test("journal-full copy follows R4: earlier requests still resolve, recovery is outside the session", () => {
  assert.match(C.journalFull, /Earlier requests still resolve/);
  assert.match(C.journalFull, /recovery outside this session/);
  assert.doesNotMatch(C.journalFull, /new journal|End the session/);
});

// Every line the console can print about ending, including both confirm prompts.
const flatten = (o) => typeof o === "string" ? [o] : Object.values(o).flatMap(flatten);
const BANNED = /\bend(?:ed|ing|s)? (?:the|this)(?: strict)? session|session (?:is over|has ended|ended)|\bstops? the (?:session|agent)\b|closing this window|process(?:es)? (?:stopped|exited|died)|was stopped/i;
const ALLOWED = /doesn't stop the agent|stop the session from the launcher|launcher's own stop/gi;

test("no console line says the session, the agent or its processes ended or stopped", async () => {
  const prompts = [];
  const { c } = make({ verify: [unavailable], end: [unavailable] });
  prompts.push(...await c.handle("end"));
  await c.handle("yes");
  prompts.push(...await c.handle("end"));
  for (const line of [...flatten(C), ...prompts]) assert.doesNotMatch(line.replace(ALLOWED, ""), BANNED, line);
  assert.equal(prompts[0], "Close new decisions for this strict session? This doesn't stop the agent.");
  assert.equal(prompts[2], "Try again to close new decisions for this strict session?");
  assert.equal(C.revoked, "New decisions are now closed for this session. This doesn't stop the agent or prove any process has exited; the launcher's own stop does that.");
});

test("end closes decisions only, and status shows admissions revoked or live", async () => {
  const { c } = make({ end: [echo({ kind: "admissions-revoked", at: "2026-11-14T03:00:00.000Z" })],
    state: [{ phase: "fill", revision: 3, reviewVersion: A, captureVersion: B, admissions: "revoked" }] });
  await c.handle("end");
  assert.deepEqual(await c.handle("yes"), [C.revoked]);
  assert.match((await c.handle("status")).join(" "), /New decisions are closed for this session/);
  const live = make({ state: [{ phase: "fill", revision: 3, reviewVersion: A, captureVersion: B, admissions: "live" }] }).c;
  const out = await live.handle("status");
  assert.match(out[0], /^Phase fill/);
  assert.ok(!out.join(" ").includes("closed"));
});

test("journal-full on end is definitive: it says to stop from the launcher, never 'type end again', and blocks other requests", async () => {
  const { m, c } = make({ end: [echo({ kind: "journal-full" })] });
  await c.handle("end");
  assert.deepEqual(await c.handle("yes"), [C.endJournalFull]);
  assert.doesNotMatch(C.endJournalFull, /type end again/i);
  assert.match(C.endJournalFull, /Stop the session from the launcher/);
  assert.equal(c.ended(), false);
  assert.deepEqual(await c.handle("approve K7M2-QX9D"), [C.ending]);
  assert.equal(m.calls.filter((x) => x.name === "verify").length, 0);
});

test("an admissions-revoked reply without a valid time, or an 'ended' reply, is not taken as revocation", async () => {
  for (const reply of [echo({ kind: "admissions-revoked" }), echo({ kind: "admissions-revoked", at: "now" }), echo({ kind: "admissions-revoked", at: "2026-13-99T99:99:99Z" }), echo({ kind: "ended" })]) {
    const { c } = make({ end: [reply] });
    await c.handle("end");
    assert.deepEqual(await c.handle("yes"), [C.endUnknown]);
    assert.equal(c.ended(), false);
  }
});

test("status accepts a state without admissions, and refuses an unknown admissions value", async () => {
  const ok = make({ state: [{ phase: "skeleton", revision: 0, reviewVersion: A, captureVersion: B }] }).c;
  assert.match((await ok.handle("status"))[0], /^Phase skeleton/);
  const bad = make({ state: [{ phase: "skeleton", revision: 0, reviewVersion: A, captureVersion: B, admissions: "open" }] }).c;
  assert.match((await bad.handle("status"))[0], /state is unknown/);
});

test("an end with an unknown outcome is resent with its original request id", async () => {
  const { m, c } = make({ end: [unavailable, () => { throw new Error("lost"); }, echo({ kind: "admissions-revoked", at: "2026-11-14T03:00:00.000Z" })] });
  await c.handle("end"); assert.deepEqual(await c.handle("yes"), [C.endUnknown]);
  await c.handle("end"); assert.deepEqual(await c.handle("yes"), [C.endUnknown]);
  await c.handle("end"); assert.deepEqual(await c.handle("yes"), [C.revoked]);
  const ids = m.calls.filter((x) => x.name === "end").map((x) => x.arg.requestId);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 1, "every resend uses the first end's id");
});

test("status refuses admissions: null", async () => {
  const { c } = make({ state: [{ phase: "skeleton", revision: 0, reviewVersion: A, captureVersion: B, admissions: null }] });
  assert.match((await c.handle("status"))[0], /state is unknown/);
});

test("the command channel's transport-loss result reads as an unknown outcome, not a malformed reply", async () => {
  const { Duplex } = await import("node:stream");
  const { createHumanCommandClient } = await import("../lib/strict-human-channel.mjs");
  // The real client over a transport that dies before any reply.
  const dead = new Duplex({ read() {}, write(c, e, cb) { this.destroy(); cb(); } });
  const client = createHumanCommandClient(dead);
  const c = createControlConsole({ newRequestId: () => "r1", authority: { verifyAndCommit: a => client.verifyAndCommit(a), endSession: a => client.endSession(a) } });
  assert.deepEqual(await c.handle("approve K7M2-QX9D"), [C.unknownOutcome]);
  assert.equal(c.kept().requestId, "r1");
  // An unavailable reply naming a different request is still malformed.
  const { c: other } = make({ verify: [(a) => ({ kind: "rejected", code: "unavailable", requestId: `${a.requestId}x` })] });
  assert.deepEqual(await other.handle("approve K7M2-QX9D"), [C.malformedReply]);
  // Only an absent requestId is the channel's shape; null is malformed.
  const { c: nul } = make({ verify: [() => ({ kind: "rejected", code: "unavailable", requestId: null })] });
  assert.deepEqual(await nul.handle("approve K7M2-QX9D"), [C.malformedReply]);
});
