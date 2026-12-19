// #75: the decision listener as a launcher-owned process. Only
// lib/strict-launcher-listener.py starts it, and no launcher slot uses that yet.
//
// stdin is a private socketpair to the launcher: one JSON line per request, one
// per reply, one at a time. The first request is `open`. It names an inherited
// one-way pipe, on which the host sends the full authority binding after each
// commit. Anything unexpected, and either of them closing, ends the process: a
// listener that may have missed a commit must not go on showing the old state.
// It starts no processes, writes nothing outside the link, and reads captures
// by digest.
import net from "node:net";
import { openCaptureStore } from "./strict-capture-store.mjs";
import { buildStrictCaptureViewModel } from "./strict-capture-view-model.mjs";
import { createDecisionListener } from "./strict-decision-listener.mjs";

const MAX_LINE = 16 * 1024;
const PAGE_PHASES = new Map([["skeleton", "scaffold"], ["fill", "fill"], ["finalized", "done"]]);
const ENROLLED = ["protocolVersion", "projectId", "sessionId"];
const channel = new net.Socket({ fd: 0, readable: true, writable: true });
let listener = null, store = null, state = null, shown = null, navigation = null, busy = false;

// One JSON value per line. An unfinished line waits for the rest of it.
function lines(stream, handle) {
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    try {
      const parts = (pending + chunk).split("\n");
      pending = parts.pop();
      if ([pending, ...parts].some((part) => part.length > MAX_LINE)) throw new Error("line too long");
      for (const part of parts) handle(JSON.parse(part));
    } catch { process.exit(1); }
  });
  stream.on("error", () => process.exit(1));
}

// The authority's ten fields, as the page binding and the capture it names.
// Throws for an unknown phase, an extra or missing field, or a mismatched pair.
function load(next) {
  const { revision, ...rest } = next; // The launcher checked the first revision; update() checks the rest.
  if (Object.hasOwn(rest, "pendingNotes")) throw new Error("invalid state");
  const capture = store.get(rest.captureVersion);
  const { binding } = buildStrictCaptureViewModel({ capture,
    binding: { ...rest, phase: PAGE_PHASES.get(rest.phase), pendingNotes: true } });
  return { binding, capture };
}

// Each commit that changes the state raises the revision by one, so a gap is a
// missed update. A commit that changes nothing repeats the same binding.
function update(next) {
  const loaded = load(next);
  if (ENROLLED.some((key) => next[key] !== state[key])) throw new Error("another enrollment");
  if (next.revision === state.revision) {
    if (Object.keys(state).some((key) => next[key] !== state[key])) throw new Error("same revision, another state");
    return;
  }
  if (next.revision !== state.revision + 1) throw new Error("missed update");
  state = next;
  shown = loaded;
  // Revokes the live tab, any unused URL and the window being watched. This URL is dropped.
  listener.mintNavigation();
}

async function answer(request) {
  if (!listener) {
    if (request.op !== "open") throw new Error("not open");
    store = openCaptureStore(request.captures);
    shown = load(request.state);
    state = request.state;
    listener = createDecisionListener({ provider: { read: () => shown } });
    const { origin } = await listener.start();
    // Updates sent since the authority attached are still in the pipe.
    const updates = new net.Socket({ fd: request.updates, readable: true, writable: false });
    lines(updates, update);
    for (const event of ["end", "close"]) updates.on(event, () => process.exit(1));
    return { port: Number(new URL(origin).port) };
  }
  if (request.op === "mint") {
    navigation = listener.mintWindowNavigation(shown.binding, request.phrase === null ? {} : { windowPhrase: request.phrase });
    return { url: navigation.url };
  }
  if (request.op === "viewed") return { viewed: navigation !== null && navigation.takeView() };
  throw new Error("unknown request");
}

lines(channel, (request) => {
  if (busy) throw new Error("out of turn");
  busy = true;
  answer(request).then((reply) => {
    busy = false;
    channel.write(`${JSON.stringify(reply)}\n`);
  }).catch(() => process.exit(1));
});
for (const event of ["end", "close"]) channel.on(event, () => process.exit(0));
