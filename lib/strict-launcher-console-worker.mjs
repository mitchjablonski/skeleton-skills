// #75: the control console as a launcher-owned process. Only
// lib/strict-launcher-console.py starts it, and no launcher slot uses that yet.
//
// Receives 9 distinct inherited descriptors (> 2) as CLI arguments:
//   socketFd, initialReportFd,
//   restartSignalFd, restartReportFd,
//   launchSignalFd, launchReportFd, endReportFd,
//   terminalFd, gateFd
//
// Performs the single bootstrap state() call, writes the initial report, and
// starts NO terminal read until the readiness reply has closed and the
// launcher sends exact byte 0x01 followed by EOF on gateFd (#75 comment
// 7878656616). Empty EOF, malformed bytes, extra data, or data before
// readiness closes refuses admission with no banner and no terminal reads.
// Once admitted, prints the control banner and attaches an epoll-backed
// tty.ReadStream so an idle console exits promptly when the authority dies
// or finish() runs without waiting on a blocked threadpool read.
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
if (fdArgs.length !== 9 || !fdArgs.every((arg) => /^(?:0|[1-9][0-9]*)$/.test(arg))) {
  process.exit(2);
}
const fds = fdArgs.map(Number);
if (new Set(fds).size !== 9 || !fds.every((fd) => Number.isSafeInteger(fd) && fd > 2)) {
  process.exit(2);
}
const [
  socketFd,
  initialReportFd,
  restartSignalFd,
  restartReportFd,
  launchSignalFd,
  launchReportFd,
  endReportFd,
  terminalFd,
  gateFd,
] = fds;
if (!tty.isatty(terminalFd)) {
  process.exit(2);
}

// The launcher's END_FRAME. Closing the pipe without it says that nobody ended the session.
const END_FRAME = "end-confirmed\n";
const signals = new Set();
const outputs = new Set([restartReportFd, launchReportFd, endReportFd]);
let initialOpen = true;
let initialReportWritten = false;
let initialOk = false;
let readinessClosed = false;
let gateRawOpen = true;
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
  if (gateRawOpen) {
    gateRawOpen = false;
    closeFdSafe(gateFd);
  }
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
  } else {
    closeFdSafe(terminalFd);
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

// Do NOT open any terminal reader before the launcher's accept_input gate
// succeeds after readiness closes (#75 comment 7878656616).
try {
  const initial = await client.state();
  // Bind the command set once, before opening input. A later state reply
  // (including the approval itself) must never widen this session.
  session = createControlSession({
    authority: client,
    write: writeTerminal,
    approvalOnly: initial?.phase === "skeleton",
    onEnd() {
      writeAll(endReportFd, END_FRAME);
      closeOutput(endReportFd);
    },
  });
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
    } catch {
      finish(4);
      return;
    } finally {
      closeOutput(outputFd);
    }
    if (isReadiness && !finishing) {
      readinessClosed = true;
    }
  });
}

observe(restartSignalFd, restartReportFd, true);
observe(launchSignalFd, launchReportFd, false);

// Readiness-side input admission gate (#75 comment 7878656616): exact byte
// 0x01 followed by EOF, received only after restartReportFd closes on a live
// initial report. No terminal read starts before this gate completes.
gateRawOpen = false;
let gateBuf = Buffer.alloc(0);
const gate = new net.Socket({
  fd: gateFd,
  readable: true,
  writable: false,
  readableHighWaterMark: 4,
});
signals.add(gate);
gate.on("error", () => finish(4));
gate.on("data", (bytes) => {
  if (finishing) return;
  if (!readinessClosed || !initialOk || gateBuf.length + bytes.length > 1) {
    finish(4);
    return;
  }
  gateBuf = Buffer.concat([gateBuf, bytes]);
});
gate.on("end", () => {
  signals.delete(gate);
  if (finishing) return;
  if (!readinessClosed || !initialOk || admittingCommands || gateBuf.length !== 1 || gateBuf[0] !== 0x01) {
    finish(4);
    return;
  }
  admittingCommands = true;
  writeTerminal(`${session.banner}\r\n`);
  if (finishing) return;
  try {
    // Epoll-backed uv_tty_t so idle exit during finish()/authority death never
    // blocks on a libuv threadpool read().
    terminal = new tty.ReadStream(terminalFd);
  } catch {
    finish(4);
    return;
  }
  terminal.on("data", (chunk) => {
    if (finishing || !admittingCommands) return;
    session.push(chunk).catch(() => finish(4));
  });
  terminal.on("end", () => finish(0));
  terminal.on("error", () => finish(0));
});
