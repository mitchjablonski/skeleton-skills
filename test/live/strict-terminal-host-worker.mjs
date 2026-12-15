// Fixed control-console worker for a launcher-owned fixture PTY.
import fs from 'node:fs';
import net from 'node:net';
import tty from 'node:tty';
import {createControlInput} from '../../lib/strict-control-input.mjs';
import {createControlConsole} from '../../lib/strict-control-console.mjs';
import {createHumanCommandClient} from '../../lib/strict-human-channel.mjs';

const [mode, ...fdArgs] = process.argv.slice(2);
if (!['standalone', 'decision', 'restart', 'operator-restart', 'launch-stale',
  'refresh-lost', 'refresh-malformed'].includes(mode)) process.exit(2);
const fds = fdArgs.map(Number);
const refreshEnabled = mode !== 'standalone' && mode !== 'decision';
if (fds.length !== (refreshEnabled ? 7 : 5) || new Set(fds).size !== fds.length
    || !fds.every((fd) => Number.isSafeInteger(fd) && fd > 2)) process.exit(2);
const terminalFd = fds.pop();
const [socketFd, reportFd, refreshSignalFd, refreshReportFd, launchSignalFd, launchReportFd] = fds;
if (!tty.isatty(terminalFd)) process.exit(2);
const signals = new Set();
const outputs = new Set(refreshEnabled ? [launchReportFd, refreshReportFd] : [refreshReportFd]);
function closeOutput(fd) {
  if (outputs.delete(fd)) fs.closeSync(fd);
}
function closeReports() {
  for (const socket of signals) socket.destroy();
  for (const fd of outputs) closeOutput(fd);
}
if (!refreshEnabled) {
  fs.closeSync(refreshSignalFd);
  closeReports();
}
// Match the operator authority lifetime so the console survives the complete restart.
setTimeout(() => {
  closeReports();
  process.exit(3);
}, mode === 'operator-restart' ? 720_000 : 15_000);

const client = createHumanCommandClient(new net.Socket({fd: socketFd, readable: true, writable: true}));
let stateCalls = 0;
let decisionCalls = 0;
const reject = async () => {
  decisionCalls++;
  return {kind: 'rejected', code: 'unavailable'};
};
const control = createControlConsole({
  authority: {
    state: () => { stateCalls++; return client.state(); },
    verifyAndCommit: mode === 'decision' ? (request) => client.verifyAndCommit(request) : reject,
    recapture: reject, endSession: reject,
  },
  newRequestId: () => 'terminal-fixture-only',
});
const input = createControlInput();
let pending = Promise.resolve();
let finishing = false;
function finish(status = 0) {
  if (finishing) return;
  finishing = true;
  closeReports();
  pending.then(() => {
    const tail = input.end();
    const clean = mode !== 'standalone' || (
      stateCalls === 1 && decisionCalls === 0 && tail.length === 1 && tail[0].reason === 'incomplete'
    );
    process.exit(clean ? status : 4);
  }, () => process.exit(4));
}
process.on('SIGHUP', () => finish());

function queue(operation) {
  pending = pending.then(() => {
    if (!finishing) return operation();
  });
  pending.catch(() => finish(4));
}

try {
  fs.writeFileSync(reportFd, JSON.stringify(await client.state()));
} catch (error) {
  closeReports();
  throw error;
} finally {
  fs.closeSync(reportFd);
}
fs.writeSync(terminalFd, `${control.banner}\r\n`);

const terminal = fs.createReadStream(null, {fd: terminalFd, highWaterMark: 1024, autoClose: false});
terminal.on('data', (chunk) => {
  if (finishing) return;
  for (const event of input.push(chunk)) {
    const line = event.type === 'line' ? event.text : null;
    queue(async () => {
      const lines = await control.handle(line);
      if (!finishing && lines.length) fs.writeSync(terminalFd, lines.map((item) => `${item}\r\n`).join(''));
    });
  }
});
terminal.on('end', finish);
terminal.on('error', () => finish());

function observe(signalFd, outputFd, restart) {
  let request = Buffer.alloc(0);
  // A pollable stream lets a terminal hangup cancel a pending refresh without
  // waiting for the launcher to write to or close the refresh pipe first.
  const refresh = new net.Socket({fd: signalFd, readable: true, writable: false, readableHighWaterMark: 33});
  signals.add(refresh);
  refresh.on('error', () => finish(4));
  refresh.on('data', (bytes) => {
    if (request.length + bytes.length > 32) {
      finish(4);
      return;
    }
    request = Buffer.concat([request, bytes]);
  });
  refresh.on('end', () => {
    if (request.length !== 32) {
      finish(4);
      return;
    }
    queue(async () => {
      try {
        if (!restart || mode === 'restart' || mode === 'operator-restart') {
          const state = await client.state();
          if (!restart && mode === 'launch-stale') request[0] ^= 1;
          if (!finishing) fs.writeFileSync(outputFd, JSON.stringify({challenge: request.toString('hex'), state}));
        } else if (mode === 'refresh-malformed') {
          fs.writeFileSync(outputFd, '[]');
        }
      } finally {
        closeOutput(outputFd);
      }
    });
  });
}
if (refreshEnabled) {
  observe(launchSignalFd, launchReportFd, false);
  observe(refreshSignalFd, refreshReportFd, true);
}
