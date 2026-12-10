// C12/C14 composed: the real control console, the real command channel over a
// fixture-owned Unix socket, and the real durable human authority store served
// by a separate process. A SIGKILL right after the durable commit loses the
// reply; a fresh server process answers the console's exact retry from the
// record alone. Fixture only: no launcher, no protected process, no human input.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createHumanCommandClient } from "../lib/strict-human-channel.mjs";
import { createControlConsole, CONSOLE_COPY } from "../lib/strict-control-console.mjs";

const SERVER = fileURLToPath(new URL("./fixtures/strict-control-crash-server.mjs", import.meta.url));

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "control-composed-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, "work"); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "file"), "// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n");
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); t.after(() => fs.closeSync(fd));
  const observed = captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]);
  const captures = createCaptureStore(path.join(base, "captures")); captures.put(observed);
  const dir = path.join(base, "authority");
  const state = { protocolVersion: 2, projectId: "p", sessionId: "s", reviewRoundId: "round", phase: "skeleton", revision: 0,
    reviewVersion: observed.shapeVersion, captureVersion: observed.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  createHumanAuthorityStore(dir, { state, policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 } }, {
    captureStore: captures, observeUnderLock: () => captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]),
    clock: () => "2026-11-14T12:00:00.000Z", keyBytes: () => Buffer.alloc(32, 7), epochId: () => "epoch", roundId: () => "next-round" });
  const file = path.join(dir, "human-authority.json"), record = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const r = record(), code = deriveHumanCode(r.authority.state, "approve", Buffer.from(r.epochs.at(-1).keyHex, "hex"));
  return { base, dir, file, record, code, observed };
}

async function startServer(t, base, mode, name) {
  const socketPath = path.join(base, `${name}.sock`);
  const child = spawn(process.execPath, [SERVER, base, socketPath, mode], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", d => { stderr += d; });
  const exited = new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal, stderr: () => stderr }));
    child.once("error", error => resolve({ error, stderr: () => stderr }));
  });
  t.after(async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const ready = once(child.stdout, "data", { signal: t.signal });
  const [line] = await Promise.race([ready, exited.then(result => {
    throw Error(`${mode} server exited before ready: ${result.error?.message ?? result.stderr()}`);
  })]);
  assert.equal(String(line), "ready\n", `${mode} server readiness`);
  const socket = net.connect(socketPath);
  t.after(() => socket.destroy());
  await once(socket, "connect", { signal: t.signal });
  return { child, exited, client: createHumanCommandClient(socket) };
}

test("a server killed after the durable commit loses only the reply; a fresh server answers the exact retry from the record",
  { skip: process.platform !== "linux", timeout: 60_000 }, async t => {
  const { base, file, record, code, observed } = fixture(t);
  let current = null; const sent = [];
  let ids = 0;
  const ui = createControlConsole({ newRequestId: () => `console-${++ids}`, authority: {
    verifyAndCommit: args => { sent.push({ ...args }); return current.verifyAndCommit(args); },
    endSession: args => current.endSession(args),
  } });

  const crash = await startServer(t, base, "crash", "crash");
  current = crash.client;
  assert.deepEqual(await ui.handle("approve " + code), [CONSOLE_COPY.unknownOutcome]);
  const death = await crash.exited;
  assert.equal(death.signal, "SIGKILL", `the server died from the crash, not an exit: ${death.stderr()}`);
  // The commit is durable even though no reply was written.
  assert.equal(record().commands.length, 1);
  assert.equal(record().authority.journal.length, 1);
  assert.equal(record().authority.state.phase, "fill");
  assert.equal(record().authority.state.approvedCaptureVersion, observed.captureVersion);
  assert.equal(ui.kept().requestId, "console-1");
  assert.equal(fs.existsSync(path.join(path.dirname(file), ".authority-lock")), false, "the crash left no store lock");
  const committedBytes = fs.readFileSync(file);

  // A new code is refused while the outcome is unknown (no second request).
  assert.deepEqual(await ui.handle("approve " + code), [CONSOLE_COPY.keptBlocksNew]);
  assert.equal(sent.length, 1);

  const replay = await startServer(t, base, "replay", "replay");
  current = replay.client;
  const ask = await ui.handle("retry");
  assert.equal(ask.at(-1), CONSOLE_COPY.confirmPrompt);
  assert.match(ask[0], /same request id/);
  const recorded = await ui.handle("yes");
  assert.match(recorded[0], /^Recorded: approve/);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0], "the retry resends the identical request");
  assert.equal(ui.kept(), null);
  // Replay used no protected callback (they throw in replay mode) and changed nothing.
  assert.deepEqual(fs.readFileSync(file), committedBytes);
  assert.equal(record().commands.length, 1);
  assert.equal(record().authority.journal.length, 1);
  assert.equal(replay.child.exitCode, null, "the replay server is still serving");

  // A duplicate of the same request on the same channel is answered from the
  // record again, still one durable command (C12 dedupe through the transport).
  const again = await replay.client.verifyAndCommit(sent[0]);
  assert.equal(again.kind, "committed");
  assert.equal(again.requestId, "console-1");
  assert.deepEqual(fs.readFileSync(file), committedBytes);
  assert.equal(ids, 1, "the console minted exactly one request id");
});
