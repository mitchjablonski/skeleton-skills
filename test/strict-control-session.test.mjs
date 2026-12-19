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
