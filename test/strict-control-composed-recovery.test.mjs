// C12/C14 composed: the real control console, the real command channel over a
// fixture-owned Unix socket, and the real durable human authority store served
// by a separate process. A SIGKILL right after the durable commit loses the
// reply; a fresh server process answers the console's exact retry from the
// record alone. Fixture only: no launcher, no protected process, no human input.
import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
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
  const base = fs.mkdtempSync(path.join(storeRoot(), "control-composed-"));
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
  // Each connection is a fresh channel. The channel closes itself after
  // HUMAN_CHANNEL_CAPS.timeoutMs without a reply, so under load a caller may
  // need a new one.
  const connect = async () => {
    const socket = net.connect(socketPath);
    t.after(() => socket.destroy());
    await once(socket, "connect", { signal: t.signal });
    return createHumanCommandClient(socket);
  };
  return { child, exited, connect, stderr: () => stderr, client: await connect() };
}

// The channel closes after its one-second reply cap. The replay server skips
// fsync (see the fixture), so a miss should be rare; the console then reports
// an unknown outcome and keeps the request, which is correct, so retry the
// same request over a fresh channel a bounded number of times. Only an
// unknown outcome is an acceptable miss, and a failure reports the replay
// server's state.
async function retryUntilRecorded(ui, server, setCurrent, attempts = 5) {
  for (let i = 1; ; i++) {
    setCurrent(await server.connect());
    const ask = await ui.handle("retry");
    assert.equal(ask.at(-1), CONSOLE_COPY.confirmPrompt);
    assert.match(ask[0], /same request id/);
    const reply = await ui.handle("yes");
    if (/^Recorded: approve/.test(reply[0])) return i;
    // Every call here is a resend, so a transient miss (a slow fsync past the
    // 1 s cap) shows the still-unavailable copy, which offers one more retry.
    assert.deepEqual(reply, [CONSOLE_COPY.stillUnavailable], "the only acceptable miss is an unknown outcome");
    if (i >= attempts) {
      const alive = server.child.exitCode === null && server.child.signalCode === null;
      assert.fail(`no recorded answer after ${i} retries; replay server ${alive ? "alive" : "exited"}; stderr: ${server.stderr() || "(empty)"}`);
    }
    // Pace retries so a server that fails fast is not hammered.
    await new Promise(resolve => setTimeout(resolve, 250));
  }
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
  const tries = await retryUntilRecorded(ui, replay, c => { current = c; });
  t.diagnostic(`replay answered on try ${tries}`);
  assert.equal(sent.length, 1 + tries);
  for (const resent of sent.slice(1)) assert.deepEqual(resent, sent[0], "every retry resends the identical request");
  assert.equal(ui.kept(), null);
  // Replay used no protected callback (they throw in replay mode) and changed nothing.
  assert.deepEqual(fs.readFileSync(file), committedBytes);
  assert.equal(record().commands.length, 1);
  assert.equal(record().authority.journal.length, 1);
  assert.equal(replay.child.exitCode, null, "the replay server is still serving");

  // A duplicate of the same request on the same channel is answered from the
  // record again, still one durable command (C12 dedupe through the transport).
  const again = await current.verifyAndCommit(sent[0]);
  assert.equal(again.kind, "committed");
  assert.equal(again.requestId, "console-1");
  assert.deepEqual(fs.readFileSync(file), committedBytes);
  assert.equal(ids, 1, "the console minted exactly one request id");
});

for (const [mode, expectsTemp] of [["crash-under-lock", false], ["crash-before-rename", true]]) {
  test(`a server killed in ${mode} leaves a fresh replay server refusing without a partial commit`,
    { skip: process.platform !== "linux", timeout: 60_000 }, async t => {
      const { base, dir, file, record, code } = fixture(t);
      const original = fs.readFileSync(file);
      const crash = await startServer(t, base, mode, "crash");
      let current = crash.client;
      const sent = [];
      let ids = 0;
      const ui = createControlConsole({newRequestId: () => `console-${++ids}`, authority: {
        verifyAndCommit: args => { sent.push({ ...args }); return current.verifyAndCommit(args); },
      }});

      assert.deepEqual(await ui.handle("approve " + code), [CONSOLE_COPY.unknownOutcome]);
      const death = await crash.exited;
      assert.equal(death.signal, "SIGKILL", death.stderr());
      assert.deepEqual(fs.readFileSync(file), original);
      const lock = path.join(dir, ".authority-lock");
      assert.ok(fs.statSync(lock).isDirectory());
      const lockNames = fs.readdirSync(lock);
      assert.deepEqual(lockNames, ["holder.json"]);
      const holder = path.join(lock, "holder.json");
      const holderBytes = fs.readFileSync(holder);
      assert.equal(JSON.parse(holderBytes).pid, crash.child.pid);
      const names = fs.readdirSync(dir).sort();
      const temps = names.filter(name => name.startsWith(".authority-") && name.endsWith(".tmp"));
      assert.equal(temps.length, Number(expectsTemp), "crash reached the expected side of the temp write");
      const tempBytes = temps.map(name => fs.readFileSync(path.join(dir, name)));
      if (expectsTemp) {
        const staged = JSON.parse(tempBytes[0]);
        assert.equal(staged.commands[0].command.requestId, "console-1");
        assert.equal(staged.authority.state.phase, "fill");
      }

      async function assertRefusedRetry(replay, attemptedObservation) {
        current = replay.client;
        assert.equal((await ui.handle("retry")).at(-1), CONSOLE_COPY.confirmPrompt);
        const [[report], reply] = await Promise.all([
          once(replay.child.stdout, "data", { signal: t.signal }),
          ui.handle("yes"),
        ]);
        assert.deepEqual(JSON.parse(report), { kind: "rejected", code: "unavailable", attemptedObservation });
        // A held lock answers every resend unavailable: the copy says retrying won't help (sts-qe9v).
        assert.deepEqual(reply, [CONSOLE_COPY.stillUnavailable]);
        assert.equal(ui.kept().requestId, "console-1");
        assert.equal(ids, 1);
        assert.deepEqual(sent.at(-1), sent[0]);
      }

      const replay = await startServer(t, base, "replay", "replay");
      await assertRefusedRetry(replay, false);
      assert.equal(sent.length, 2);
      assert.deepEqual(fs.readFileSync(file), original);
      assert.deepEqual(fs.readdirSync(dir).sort(), names);
      assert.deepEqual(fs.readdirSync(lock), lockNames);
      assert.deepEqual(fs.readFileSync(holder), holderBytes);
      assert.deepEqual(temps.map(name => fs.readFileSync(path.join(dir, name))), tempBytes);
      if (expectsTemp) {
        // Simulate only the administrator's lock removal in our scratch store.
        // Keep the staged file and verify it cannot answer the next retry.
        replay.child.kill();
        await replay.exited;
        fs.unlinkSync(holder);
        fs.rmdirSync(lock);
        const unlocked = await startServer(t, base, "replay", "without-stale-lock");
        await assertRefusedRetry(unlocked, true);
        assert.equal(sent.length, 3);
        assert.deepEqual(fs.readFileSync(file), original);
        assert.deepEqual(fs.readdirSync(dir).sort(), names.filter(name => name !== ".authority-lock"));
        assert.deepEqual(fs.readFileSync(path.join(dir, temps[0])), tempBytes[0]);
      }
      assert.equal(record().authority.state.phase, "skeleton");
      assert.equal(record().commands.length, 0);
      assert.equal(record().authority.journal.length, 0);
    });
}
