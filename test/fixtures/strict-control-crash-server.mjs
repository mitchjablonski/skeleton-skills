// C12/C14 fixture (test-only): serves the real human authority store over the
// real command channel on a fixture-owned Unix socket. In "crash" mode the
// process SIGKILLs itself right after a durable commit, before any reply is
// written. The two early crash modes stop before capture or record rename.
// In "replay" mode every protected callback throws, so an exact retry must
// be answered from the durable record alone or be refused. Replay skips
// fsync to avoid hitting the channel's reply cap on a loaded disk (#416).
// All crash modes keep real fsync on the writer side.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { openCaptureStore } from "../../lib/strict-capture-store.mjs";
import { openHumanAuthorityStore } from "../../lib/strict-human-authority-store.mjs";
import { createHumanCommandServer } from "../../lib/strict-human-channel.mjs";

const [base, socketPath, mode] = process.argv.slice(2);
if (!["crash", "crash-under-lock", "crash-before-rename", "replay"].includes(mode)) throw Error("invalid fixture mode");
const work = path.join(base, "work"), dir = path.join(base, "authority");
const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
const fail = name => () => { throw Error(`replay invoked protected callback ${name}`); };
let attemptedObservation = false;
function stopHere() {
  process.kill(process.pid, "SIGKILL");
  throw Error("fixture crash did not terminate the server");
}
const deps = mode !== "replay" ? {
  captureStore: openCaptureStore(path.join(base, "captures")),
  observeUnderLock: () => {
    if (mode === "crash-under-lock") stopHere();
    return captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]);
  },
  clock: () => "2026-11-14T12:00:00.000Z", keyBytes: () => Buffer.alloc(32, 7), epochId: () => "epoch", roundId: () => "next-round",
} : {
  captureStore: openCaptureStore(path.join(base, "captures"), { fsyncSync() {} }),
  storageOperations: { fsyncSync() {} },
  observeUnderLock() {
    attemptedObservation = true;
    throw Error("replay invoked protected callback observeUnderLock");
  },
  clock: fail("clock"), keyBytes: fail("keyBytes"), epochId: fail("epochId"), roundId: fail("roundId"),
};
if (mode === "crash-before-rename") deps.storageOperations = { renameSync: stopHere };
const store = openHumanAuthorityStore(dir, { projectId: "p", sessionId: "s" }, deps);
const authority = {
  verifyAndCommit(args) {
    attemptedObservation = false;
    const result = store.verifyAndCommit(args);
    if (mode === "crash" && result.kind === "committed") stopHere();
    if (mode === "replay") {
      const report = { kind: result.kind, code: result.code ?? null, attemptedObservation };
      process.stdout.write(JSON.stringify(report) + "\n");
    }
    return result;
  },
  recapture: args => store.recapture(args),
  endSession: args => store.endSession(args),
  state: () => store.state(),
};
const server = net.createServer(socket => createHumanCommandServer(socket, authority));
server.listen(socketPath, () => process.stdout.write("ready\n"));
