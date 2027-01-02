// #75: the human authority as a launcher-owned process. Only
// lib/strict-launcher-authority.py starts it, and no launcher slot uses that yet.
//
// stdin is a private socketpair to the launcher. The launcher sends one `open` line
// and gets one reply. It half-closes the link to retire this process. The console's
// commands arrive on a second inherited socket, and each commit's binding leaves on an
// inherited pipe for the listener. When the link or the console closes, the process
// finishes the command in progress, proves its history settled, says so and exits.
//
// In an ordinary launch it never observes the project, so nobody can approve, recapture or
// reshape. Only the approval command sends `project`, an inherited handle to the enrolled
// directory. Then an approval can commit, and the process finishes right after the first one.
// It also sends `opening`, a pipe for the listener: before any command is read, this
// process writes the pinned approval there once, and closes it whatever happened. After
// Codex's rehearsal branch, codex/rehearse-75-combined.
import fs from "node:fs";
import net from "node:net";
import { isDeepStrictEqual } from "node:util";
import { serveSelectedAuthority, writeOpeningApproval } from "./strict-authority-child.mjs";
import { captureStrictManifest } from "./strict-capture.mjs";
import { enumerateStrictManifest } from "./strict-enumeration.mjs";
import { checkEndedHistory, reopenSelectedHistory } from "./strict-protected-history.mjs";

const MAX_OPEN = 64 * 1024;
const MAX_UPDATE = 4096; // PIPE_BUF: the kernel takes a write this small whole or not at all.
const link = new net.Socket({ fd: 0, readable: true, writable: true, allowHalfOpen: true });
let opened = null, server = null, latest = null, done = false;
let updatesUnclosed = false; // Set before the close, so no failure after it can be forgotten.

// Synchronous, so it is sent before anything that follows, an exit included.
function say(message) {
  const line = Buffer.from(JSON.stringify(message) + "\n");
  if (fs.writeSync(0, line) !== line.length) throw Error("partial reply");
}

// What serveSelectedAuthority calls after each commit, before the console's reply.
function listenerPipe(fd) {
  let open = true;
  return {
    publish(binding) {
      latest = binding;
      // Once the reply is sent, and before anything more is read from the console. This
      // comes first, because the approval stands even if the listener can't be told.
      if (opened.project !== undefined && binding.phase === "fill") process.nextTick(retire);
      const line = Buffer.from(JSON.stringify(binding) + "\n");
      // The launcher made the pipe nonblocking. A full one throws, which closes it.
      return line.length <= MAX_UPDATE && fs.writeSync(fd, line) === line.length;
    },
    close() {
      if (!open) return;
      open = false;
      updatesUnclosed = true;
      fs.closeSync(fd); // Tried once. The caller hides an error, so retire() reports it.
      updatesUnclosed = false;
    },
  };
}

// The store asks before it writes anything, so after a throw the command changed nothing.
function observe() {
  const { project } = opened; // A handle, never a path.
  if (project === undefined) throw Error("this authority never observes");
  return captureStrictManifest(project, enumerateStrictManifest(project).manifest);
}

// Commands are synchronous, so none is in progress here.
function retire() {
  if (done) return;
  done = true;
  if (!server) process.exit(1);
  try {
    server.close();
    if (updatesUnclosed) {
      say({ updates: "close-failed" }); // Never a settled history after this, even if it can't be sent.
      process.exit(0);
    }
    if (server.uncertain()) {
      say({ history: "uncertain", binding: latest });
      process.exit(0);
    }
    const { plan, selection } = opened;
    const last = Object.fromEntries(Object.keys(selection).map(name => [name, latest[name] ?? selection[name]]));
    // Takes the lock, syncs, and compares. A commit nobody heard about is another revision.
    let history = reopenSelectedHistory(plan, last).status;
    if (history !== "history-checked" && checkEndedHistory(plan, last) === "history-checked") history = "history-ended";
    say({ history, binding: latest });
    process.exit(0);
  } catch { process.exit(1); }
}

let text = "";
link.setEncoding("utf8");
link.on("error", () => process.exit(1));
link.on("end", retire);
link.on("data", chunk => {
  try {
    text += chunk;
    if (opened || text.length > MAX_OPEN) process.exit(1);
    if (!text.endsWith("\n")) return;
    opened = JSON.parse(text);
    if (opened.op !== "open") process.exit(1);
    const { plan, selection, control, updates, opening, project } = opened;
    if ((opening === undefined) !== (project === undefined) || (opening !== undefined &&
        (!Number.isSafeInteger(opening) || opening <= 2 || [control, updates, project].includes(opening)))) process.exit(1);
    // The checked enrollment for the opening, from the same history the server reopens next.
    const pinned = opening === undefined ? null : reopenSelectedHistory(plan, selection);
    const endpoint = new net.Socket({ fd: control, readable: true, writable: true });
    server = serveSelectedAuthority(endpoint, plan, selection, observe, listenerPipe(updates));
    latest = server.binding;
    if (opening !== undefined) {
      // Commands are read only after this returns. Any doubt withholds the opening and ends
      // this process before the first one. The code goes only into the pipe.
      let sent = false;
      try {
        sent = pinned.status === "history-checked" && isDeepStrictEqual(pinned.enrollment.binding, latest) &&
          writeOpeningApproval(opening, pinned.enrollment, server.uncertain()) === true;
      } finally { fs.closeSync(opening); }
      if (!sent) process.exit(1);
    }
    endpoint.on("close", retire);
    say({ binding: latest });
  } catch { process.exit(1); }
});
