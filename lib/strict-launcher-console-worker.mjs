// #75: the control console as a launcher-owned process. Only
// lib/strict-launcher-console.py starts it, and no launcher slot uses that yet.
//
// Receives 7 distinct inherited descriptors (> 2) as CLI arguments:
//   socketFd, initialReportFd,
//   restartSignalFd, restartReportFd,
//   launchSignalFd, launchReportFd,
//   terminalFd
//
// Performs the single bootstrap state() call, writes the initial report, and
// discards all terminal input until the readiness challenge (restartSignalFd)
// has been answered after a live initial report. Once admitted, prints the
// control banner and routes raw terminal bytes through createControlSession.
//
// Lifetime is governed by the launcher (own_pinned_child + PR_SET_PDEATHSIG),
// terminal hangup (SIGHUP/EOF), and the authority socket closing. Strict
// remains unverified.
import fs from "node:fs";
import net from "node:net";
import tty from "node:tty";
import { createControlSession } from "./strict-control-session.mjs";
import { createHumanCommandClient, stateReadFailure } from "./strict-human-channel.mjs";

const fdArgs = process.argv.slice(2);
if (fdArgs.length !== 7 || !fdArgs.every((arg) => /^(?:0|[1-9][0-9]*)$/.test(arg))) {
  process.exit(2);
}
const fds = fdArgs.map(Number);
if (new Set(fds).size !== 7 || !fds.every((fd) => Number.isSafeInteger(fd) && fd > 2)) {
  process.exit(2);
}
const [
  socketFd,
  initialReportFd,
  restartSignalFd,
  restartReportFd,
  launchSignalFd,
  launchReportFd,
  terminalFd,
] = fds;
if (!tty.isatty(terminalFd)) {
  process.exit(2);
}

const signals = new Set();
const outputs = new Set([restartReportFd, launchReportFd]);
let initialOpen = true;
let initialReportWritten = false;
let initialOk = false;
let admittingCommands = false;
let authorityClosed = false;
let finishing = false;
let terminal = null;

function closeFdSafe(fd) {
  try {
    fs.closeSync(fd);
  } catch {
    // Already closed or hung up.
  }
}

function closeInitial() {
  if (initialOpen) {
    initialOpen = false;
    closeFdSafe(initialReportFd);
  }
}

function closeOutput(fd) {
  if (outputs.delete(fd)) {
    closeFdSafe(fd);
  }
}

function closeReports() {
  closeInitial();
  for (const sock of signals) {
    sock.destroy();
  }
  signals.clear();
  for (const fd of [...outputs]) {
    closeOutput(fd);
  }
}

function writeAll(fd, text) {
  const buf = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error("short write");
    }
    offset += written;
  }
}

const link = new net.Socket({ fd: socketFd, readable: true, writable: true });
const client = createHumanCommandClient(link);

let session = null;

function finish(status = 0) {
  if (finishing) return;
  finishing = true;
  admittingCommands = false;
  closeReports();
  if (terminal !== null) {
    terminal.destroy();
    terminal = null;
  }
  link.destroy();
  const done = session ? session.end() : Promise.resolve();
  done.then(() => process.exit(status), () => process.exit(4));
}

function writeTerminal(text) {
  if (finishing) return;
  try {
    writeAll(terminalFd, text);
  } catch {
    finish(4);
  }
}

session = createControlSession({
  authority: client,
  write: writeTerminal,
});

process.on("SIGHUP", () => finish(0));

const onAuthorityClose = () => {
  authorityClosed = true;
  if (initialReportWritten) {
    finish(1);
  }
};
link.on("end", onAuthorityClose);
link.on("close", onAuthorityClose);
link.on("error", onAuthorityClose);

// Start draining terminal input immediately (before bootstrap state() and
// closeInitial()) so pre-readiness bytes are discarded while admittingCommands
// is false and cannot execute once readiness completes.
terminal = fs.createReadStream(null, { fd: terminalFd, highWaterMark: 1024, autoClose: false });
terminal.on("data", (chunk) => {
  if (finishing || !admittingCommands) return;
  session.push(chunk).catch(() => finish(4));
});
terminal.on("end", () => finish(0));
terminal.on("error", () => finish(0));

try {
  const initial = await client.state();
  const reason = stateReadFailure(initial);
  initialOk = Boolean(initial && typeof initial === "object" && initial.kind !== "rejected");
  writeAll(initialReportFd, JSON.stringify(reason ? { ...initial, reason } : initial));
} catch {
  closeReports();
  finish(4);
} finally {
  closeInitial();
  initialReportWritten = true;
}

if (finishing) {
  await new Promise(() => {});
}
if (authorityClosed) {
  finish(1);
  await new Promise(() => {});
}

function observe(signalFd, outputFd, isReadiness) {
  let request = Buffer.alloc(0);
  const signal = new net.Socket({
    fd: signalFd,
    readable: true,
    writable: false,
    readableHighWaterMark: 33,
  });
  signals.add(signal);
  signal.on("error", () => finish(4));
  signal.on("data", (bytes) => {
    if (finishing) return;
    if (request.length + bytes.length > 32) {
      finish(4);
      return;
    }
    request = Buffer.concat([request, bytes]);
  });
  signal.on("end", async () => {
    signals.delete(signal);
    if (finishing) return;
    if (request.length !== 32) {
      finish(4);
      return;
    }
    try {
      await session.observe(request, (reply) => writeAll(outputFd, JSON.stringify(reply)));
      if (isReadiness && initialOk && !finishing && !admittingCommands) {
        admittingCommands = true;
        writeTerminal(`${session.banner}\r\n`);
      }
    } catch {
      finish(4);
    } finally {
      closeOutput(outputFd);
    }
  });
}

observe(restartSignalFd, restartReportFd, true);
observe(launchSignalFd, launchReportFd, false);
