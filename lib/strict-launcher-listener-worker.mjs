// #75: the decision listener as a launcher-owned process. Only
// lib/strict-launcher-listener.py starts it, and no launcher slot uses that yet.
//
// stdin is a private socketpair to the launcher: one JSON line per request, one
// per reply, one at a time. The first request is `open`. Anything unexpected,
// and the launcher's end closing, ends the process. It starts no processes,
// writes nothing outside the link, and reads one capture by its digest.
import net from "node:net";
import { openCaptureStore } from "./strict-capture-store.mjs";
import { buildStrictCaptureViewModel } from "./strict-capture-view-model.mjs";
import { createDecisionListener } from "./strict-decision-listener.mjs";

const MAX_REQUEST = 16 * 1024;
const channel = new net.Socket({ fd: 0, readable: true, writable: true });
let listener = null, binding = null, navigation = null, pending = "", busy = false;

async function answer(request) {
  if (!listener) {
    if (request.op !== "open") throw new Error("not open");
    const capture = openCaptureStore(request.captures).get(request.binding.captureVersion);
    ({ binding } = buildStrictCaptureViewModel({ binding: request.binding, capture })); // refuses a mismatched pair
    listener = createDecisionListener({ provider: { read: () => ({ binding, capture }) } });
    const { origin } = await listener.start();
    return { port: Number(new URL(origin).port) };
  }
  if (request.op === "mint") {
    navigation = listener.mintWindowNavigation(binding, request.phrase === null ? {} : { windowPhrase: request.phrase });
    return { url: navigation.url };
  }
  if (request.op === "viewed") return { viewed: navigation !== null && navigation.takeView() };
  throw new Error("unknown request");
}

channel.setEncoding("utf8");
channel.on("data", async (chunk) => {
  try {
    pending += chunk;
    if (busy || pending.length > MAX_REQUEST) throw new Error("out of turn");
    if (!pending.includes("\n")) return;
    const request = JSON.parse(pending); // also refuses a second request behind the first
    pending = "";
    busy = true;
    const reply = await answer(request);
    busy = false;
    channel.write(`${JSON.stringify(reply)}\n`);
  } catch { process.exit(1); }
});
channel.on("error", () => process.exit(1));
channel.on("end", () => process.exit(0));
channel.on("close", () => process.exit(0));
