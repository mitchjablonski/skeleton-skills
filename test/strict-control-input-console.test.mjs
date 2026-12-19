// #124/#99 composition fixture. Bytes here are fixed synthetic input with no
// terminal attached. The fixture provides no claim about terminal trust or human origin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createControlInput } from "../lib/strict-control-input.mjs";
import { createControlConsole, CONSOLE_COPY as C } from "../lib/strict-control-console.mjs";
import { createControlSession } from "../lib/strict-control-session.mjs";

const PS = "\x1b[200~", PE = "\x1b[201~";
const CODE = "M3P8-4TWZ";
const HIDDEN = "fixture-hidden-value";
const A = "a".repeat(64), B = "b".repeat(64), AT = "2026-11-13T04:00:00Z";

function fixture({ loseFirstReply = false, bytewise = false } = {}) {
  const input = createControlInput();
  const calls = [];
  let ids = 0;
  const authority = {
    async verifyAndCommit(request) {
      calls.push({ method: "verifyAndCommit", request });
      if (loseFirstReply && calls.length === 1) throw new Error(HIDDEN);
      return {
        kind: "committed", action: request.action, requestId: request.requestId,
        revision: 8, reviewVersion: A, captureVersion: B, at: AT,
      };
    },
    async recapture(request) { calls.push({ method: "recapture", request }); },
    async endSession(request) { calls.push({ method: "endSession", request }); },
    async state() { calls.push({ method: "state" }); },
  };
  const console = createControlConsole({ authority, newRequestId: () => `req-${++ids}` });

  async function feed(text) {
    const bytes = Buffer.from(text, "latin1");
    const chunks = bytewise ? [...bytes].map((byte) => Uint8Array.of(byte)) : [bytes];
    const lines = [];
    for (const chunk of chunks) {
      for (const event of input.push(chunk)) {
        if (event.type === "line") {
          lines.push(...await console.handle(event.text));
        } else {
          assert.ok(event.type === "rejected" || event.type === "interrupt");
          // Exercise the console's input refusal with a fixed invalid value.
          // This dispatch is only for the fixture.
          lines.push(...await console.handle(null));
        }
      }
    }
    for (const line of lines) {
      assert.ok(!line.includes(CODE) && !line.includes(HIDDEN), "console copy exposed a fixture value");
    }
    return lines;
  }

  return { feed, calls, kept: console.kept };
}

const decisionCall = {
  method: "verifyAndCommit",
  request: { action: "approve", code: CODE, requestId: "req-1" },
};
const recorded = [`Recorded: approve · shape ${A.slice(0, 12)}… · capture ${B.slice(0, 12)}… · revision 8 · ${AT}.`];

test("a host session keeps retry identity and gives each new decision a fresh id", async () => {
  const calls = [], output = [];
  const session = createControlSession({
    write: text => output.push(text),
    authority: {
      async verifyAndCommit(request) {
        calls.push(request);
        if (calls.length === 1) throw new Error(HIDDEN);
        return { kind: "committed", action: request.action, requestId: request.requestId,
          revision: 8, reviewVersion: A, captureVersion: B, at: AT };
      },
      async recapture() { calls.push("unexpected"); },
    },
  });
  const feed = text => session.push(Buffer.from(text));
  await feed("recapture\r");
  await feed(`${PS}yes\n${PE}\ryes\r`);
  await feed(`approve ${CODE}`);
  assert.deepEqual(calls, []);
  await feed("\r");
  assert.equal(output.at(-1), C.unknownOutcome + "\r\n");
  await feed("retry\r");
  assert.equal(calls.length, 1);
  await feed("yes\r");
  assert.equal(output.at(-1), recorded[0] + "\r\n");
  await feed(`approve ${CODE}\r`);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1], calls[0]);
  assert.match(calls[0].requestId, /^[0-9a-f-]{36}$/);
  assert.notEqual(calls[2].requestId, calls[0].requestId);
  assert.ok(output.every(text => !text.includes(CODE) && !text.includes(HIDDEN)));
  await feed("approve ");
  assert.equal((await session.end())[0].reason, "incomplete");
  await assert.rejects(feed(`${CODE}\r`));
  assert.equal(calls.length, 3);
});

test("observations serialize with terminal commands and use a snapshot of the challenge", async () => {
  const calls = [], reports = [];
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const session = createControlSession({
    write: () => calls.push("write"),
    authority: {
      async verifyAndCommit() { calls.push("decision"); await waiting; },
      async state() { calls.push("state"); return { revision: calls.length }; },
    },
  });
  const challenge = Buffer.alloc(32, 1);
  const decision = session.push(Buffer.from(`approve ${CODE}\r`));
  const observed = session.observe(challenge, report => reports.push(report));
  challenge.fill(2);
  await Promise.resolve();
  assert.deepEqual(calls, ["decision"]);
  release();
  await Promise.all([decision, observed]);
  await session.observe(challenge, report => reports.push(report));
  assert.deepEqual(calls, ["decision", "write", "state", "state"]);
  assert.deepEqual(reports, [
    { challenge: "01".repeat(32), state: { revision: 3 } },
    { challenge: "02".repeat(32), state: { revision: 4 } },
  ]);
  await session.end();
});

test("hangup cancels queued commands and suppresses late reports and terminal output", async () => {
  for (const observation of [true, false]) {
    let release;
    const calls = [];
    const hold = () => new Promise(resolve => { calls.push("started"); release = resolve; });
    const session = createControlSession({
      authority: { state: hold, verifyAndCommit: hold },
      write: () => calls.push("write"),
    });
    const push = () => session.push(Buffer.from(`approve ${CODE}\r`));
    const observe = () => session.observe(Buffer.alloc(32), () => calls.push("report"));
    const pending = [observation ? observe() : push(), push(), observe()];
    await Promise.resolve();
    const closing = session.end();
    release();
    await Promise.all([...pending, closing]);
    assert.deepEqual(calls, ["started"]);
  }
});

test("a queued decision never runs after an earlier command or pre-submitted prompt", async () => {
  let release;
  const calls = [], output = [];
  const session = createControlSession({
    write: text => output.push(text),
    authority: {
      async verifyAndCommit(request) {
        calls.push(request);
        await new Promise(resolve => { release = resolve; });
      },
      async endSession() { calls.push("end"); },
    },
  });
  const feed = text => session.push(Buffer.from(text));
  await feed("end\ryes\r");
  assert.deepEqual(output, [C.refusedInput + "\r\n"]);
  await Promise.all([feed("end\r"), feed("yes\r")]);
  await feed("yes\r");
  assert.equal(output.at(-1), C.unknownCommand + "\r\n");
  assert.deepEqual(calls, []);
  const first = feed(`approve ${CODE}\r`);
  await Promise.resolve();
  const second = feed(`approve ${CODE}\r`);
  release();
  await Promise.all([first, second]);
  assert.equal(calls.length, 1);
  assert.equal(output.at(-1), C.busy + "\r\n");
  await session.end();
});

test("overflow cancels queued observations without starting a new read", async () => {
  const calls = [];
  const session = createControlSession({
    authority: { state: () => calls.push("state") }, write: () => {},
  });
  const observe = () => session.observe(Buffer.alloc(32), () => calls.push("report"));
  const pending = Array.from({ length: 16 }, observe);
  await assert.rejects(observe(), /unavailable/);
  await Promise.all(pending);
  assert.deepEqual(calls, []);
  await session.end();
});

test("a failed observation prevents queued commands and later reports", async () => {
  for (const failState of [true, false]) {
    const calls = [];
    const session = createControlSession({
      authority: {
        state() { calls.push("state"); if (failState) throw new Error("state failed"); },
        verifyAndCommit() { calls.push("decision"); },
      },
      write: () => calls.push("write"),
    });
    const observe = () => session.observe(Buffer.alloc(32), () => { throw new Error("report failed"); });
    const first = observe();
    const command = session.push(Buffer.from(`approve ${CODE}\r`));
    await Promise.all([assert.rejects(first, /failed/), assert.rejects(command, /failed/)]);
    await assert.rejects(observe());
    await assert.rejects(session.end(), /failed/);
    assert.deepEqual(calls, ["state"]);
  }
});

test("a bad challenge or failed writer prevents later session operations", async () => {
  for (const length of [0, 31, 33, 32]) {
    let reads = 0;
    const session = createControlSession({
      authority: { state: () => { reads++; } },
      write: () => { throw new Error("writer closed"); },
    });
    const observe = size => session.observe(Buffer.alloc(size), () => {});
    if (length === 32) await assert.rejects(session.push(Buffer.from("help\r")), /writer closed/);
    else await assert.rejects(observe(length), /invalid control observation/);
    await assert.rejects(observe(32));
    assert.equal(reads, 0);
  }
});

test("plain and printable-pasted bytes need Enter before a decision is sent", async () => {
  for (const bytewise of [false, true]) {
    for (const command of [`approve ${CODE}`, `approve ${PS}${CODE}${PE}`]) {
      const { feed, calls } = fixture({ bytewise });
      assert.deepEqual(await feed(command), []);
      assert.deepEqual(calls, []);
      assert.deepEqual(await feed("\r\n"), recorded);
      assert.deepEqual(calls, [decisionCall]);
    }
  }
});

test("bad paste bytes and interrupts cancel a pending console confirmation", async () => {
  for (const bytewise of [false, true]) {
    for (const bad of [`\n${HIDDEN}`, `\r\n${HIDDEN}`, `\t${HIDDEN}`, `\x03${HIDDEN}`]) {
      const { feed, calls } = fixture({ bytewise });
      assert.equal((await feed("recapture\r")).at(-1), C.confirmPrompt);
      assert.deepEqual(await feed(`${PS}yes${bad}`), []);
      assert.deepEqual(await feed(PE), []);
      assert.deepEqual(calls, []);
      assert.deepEqual(await feed("\ryes\r"), [C.refusedInput, C.unknownCommand]);
      assert.deepEqual(calls, []);
    }

    const { feed, calls } = fixture({ bytewise });
    assert.equal((await feed("recapture\r")).at(-1), C.confirmPrompt);
    assert.deepEqual(await feed("ye\x03yes\r"), [C.refusedInput, C.unknownCommand]);
    assert.deepEqual(calls, []);
  }
});

test("a lost reply is retried with the original request after a submitted yes", async () => {
  for (const bytewise of [false, true]) {
    const { feed, calls, kept } = fixture({ bytewise, loseFirstReply: true });
    assert.deepEqual(await feed(`approve ${CODE}\r`), [C.unknownOutcome]);
    assert.deepEqual(calls, [decisionCall]);
    assert.equal(kept()?.requestId, decisionCall.request.requestId);
    assert.equal((await feed("retry\r")).at(-1), C.confirmPrompt);
    assert.deepEqual(await feed(`${PS}yes${PE}`), []);
    assert.deepEqual(calls, [decisionCall]);
    assert.deepEqual(await feed("\r"), recorded);
    assert.deepEqual(calls, [decisionCall, decisionCall]);
    assert.equal(kept(), null);
  }
});
