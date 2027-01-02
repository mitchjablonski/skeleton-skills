import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createControlSession } from "../lib/strict-control-session.mjs";
import { CONSOLE_COPY as C } from "../lib/strict-control-console.mjs";

test("help and status are accepted while a command is pending", async () => {
  let release;
  const output = [], calls = [];
  const session = createControlSession({
    write: line => output.push(line),
    authority: {
      async verifyAndCommit() {
        calls.push("decision");
        await new Promise(resolve => { release = resolve; });
      },
      async state() {
        calls.push("state");
        return { phase: "skeleton", revision: 1, reviewVersion: "a".repeat(64), captureVersion: "b".repeat(64) };
      },
    },
  });
  const push = text => session.push(Buffer.from(text));
  const decision = push("approve M3P8-4TWZ\r");
  await Promise.resolve();
  const help = push("help\r");
  const status = push("status\r");
  release();
  await Promise.all([decision, help, status]);
  assert.deepEqual(calls, ["decision", "state"]);
  assert.equal(output[1], C.help + "\r\n");
  assert.match(output[2], /^Phase skeleton/);
  await session.end();
});

test("a parser error closes the session to observations", async () => {
  const calls = [];
  const session = createControlSession({
    write: () => calls.push("write"),
    authority: { state: () => calls.push("state") },
  });
  await assert.rejects(session.push(null));
  await assert.rejects(session.observe(Buffer.alloc(32), () => calls.push("report")), /unavailable/);
  assert.deepEqual(calls, []);
  await session.end();
});

test("the host session imports only its crypto and pure control layers", () => {
  const source = readFileSync(new URL("../lib/strict-control-session.mjs", import.meta.url), "utf8");
  const checkImports = src => {
    const code = src.replace(/^\s*\/\/.*$/gm, "");
    const imports = [...code.matchAll(/^import .* from "([^"]+)";$/gm)];
    assert.equal((code.match(/\bimport\b/g) ?? []).length, imports.length);
    assert.doesNotMatch(code, /\brequire\s*\(/);
    assert.deepEqual(imports.map(match => match[1]), [
      "node:crypto", "./strict-control-input.mjs", "./strict-control-console.mjs",
    ]);
  };
  checkImports(source);
  for (const path of ["node:fs", "./strict-human-authority.mjs"]) {
    assert.throws(() => checkImports(`import "${path}";\n${source}`));
  }
});

test("the end is reported once, before its text, and only after the authority confirmed it", async () => {
  const at = "2026-11-14T03:00:00.000Z";
  const run = async (replies, lines, options = {}) => {
    const log = [];
    const session = createControlSession({
      write: text => log.push(text.trimEnd()),
      onEnd: () => { log.push("END"); if (options.fail) throw new Error("pipe closed"); },
      authority: { endSession: async ({ requestId }) => {
        const reply = replies.shift();
        if (options.hangup) void session.end();
        return { ...reply, requestId };
      } },
    });
    for (const line of lines) await session.push(Buffer.from(`${line}\r`));
    return { log, session };
  };
  const revoked = { kind: "admissions-revoked", at };
  const { log } = await run([{ kind: "unavailable" }, { kind: "journal-full" }, { ...revoked, at: "soon" }, revoked],
    ["end", "no", "end", "yes", "end", "yes", "end", "yes", "end", "yes", "end", "status"]);
  assert.equal(log.filter(line => line === "END").length, 1);
  assert.match(log[log.indexOf("END") + 1], /^New decisions are now closed for this session, and the launcher has been asked/);
  assert.ok(log.indexOf("END") > log.lastIndexOf(C.endUnknown));
  assert.match(log[0], /^Close new decisions for this strict session and have the launcher stop the agent\?/);
  const again = log.filter(line => line.startsWith("Try again to close new decisions"));
  assert.equal(again.length, 3);
  for (const line of again) assert.match(line, /^Try again to close new decisions for this strict session and have the launcher stop the agent\? You can't undo this\./);
  await assert.rejects(run([revoked], ["end", "yes"], { fail: true }), /pipe closed/);
  assert.deepEqual((await run([revoked], ["end", "yes"], { hangup: true })).log.filter(line => line === "END"), []);
  assert.throws(() => createControlSession({ write() {}, authority: {}, onEnd: true }), TypeError);
});
