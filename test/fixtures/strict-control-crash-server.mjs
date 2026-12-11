// C12/C14 fixture (test-only): serves the real human authority store over the
// real command channel on a fixture-owned Unix socket. In "crash" mode the
// process SIGKILLs itself right after a durable commit, before any reply is
// written: a real process death, not a deliberate exit. In "replay" mode every
// protected callback throws, so an exact retry must be answered from the
// durable record alone. Replay only reads the committed record, so its stores
// skip fsync: with ten synchronous fsyncs per request, a loaded disk (about
// 95 ms per fsync) made every reply miss the channel's 1 s cap (#416). The
// crash server keeps real fsync, so the commit's durability is still real.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { openCaptureStore } from "../../lib/strict-capture-store.mjs";
import { openHumanAuthorityStore } from "../../lib/strict-human-authority-store.mjs";
import { createHumanCommandServer } from "../../lib/strict-human-channel.mjs";

const [base, socketPath, mode] = process.argv.slice(2);
if (!["crash", "replay"].includes(mode)) throw Error("mode must be crash or replay");
const work = path.join(base, "work"), dir = path.join(base, "authority");
const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
const fail = name => () => { throw Error(`replay invoked protected callback ${name}`); };
const deps = mode === "crash" ? {
  captureStore: openCaptureStore(path.join(base, "captures")),
  observeUnderLock: () => captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]),
  clock: () => "2026-11-14T12:00:00.000Z", keyBytes: () => Buffer.alloc(32, 7), epochId: () => "epoch", roundId: () => "next-round",
} : {
  captureStore: openCaptureStore(path.join(base, "captures"), { fsyncSync() {} }),
  storageOperations: { fsyncSync() {} },
  observeUnderLock: fail("observeUnderLock"), clock: fail("clock"), keyBytes: fail("keyBytes"), epochId: fail("epochId"), roundId: fail("roundId"),
};
const store = openHumanAuthorityStore(dir, { projectId: "p", sessionId: "s" }, deps);
const authority = {
  verifyAndCommit(args) {
    const result = store.verifyAndCommit(args);
    if (mode === "crash" && result.kind === "committed") process.kill(process.pid, "SIGKILL");
    return result;
  },
  recapture: args => store.recapture(args),
  endSession: args => store.endSession(args),
  state: () => store.state(),
};
const server = net.createServer(socket => createHumanCommandServer(socket, authority));
server.listen(socketPath, () => process.stdout.write("ready\n"));
