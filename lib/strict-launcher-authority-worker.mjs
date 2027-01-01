// #75: the human authority as a launcher-owned process. Only
// lib/strict-launcher-authority.py starts it, and no launcher slot uses that yet.
//
// stdin is a private socketpair to the launcher. The launcher sends one `open` line
// and gets one reply. It half-closes the link to retire this process. The console's
// commands arrive on a second inherited socket, and each commit's binding leaves on an
// inherited pipe for the listener. When the link or the console closes, the process
// finishes the command in progress, proves its history settled, says so and exits.
// It never observes the workspace, so here nobody can approve, recapture or reshape.
import fs from "node:fs";
import net from "node:net";
import { serveSelectedAuthority } from "./strict-authority-child.mjs";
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

// The store asks before it writes anything, so the command changes nothing.
const observe = () => { throw Error("this authority never observes"); };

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
    const { plan, selection, control, updates } = opened;
    const endpoint = new net.Socket({ fd: control, readable: true, writable: true });
    server = serveSelectedAuthority(endpoint, plan, selection, observe, listenerPipe(updates));
    latest = server.binding;
    endpoint.on("close", retire);
    say({ binding: latest });
  } catch { process.exit(1); }
});
