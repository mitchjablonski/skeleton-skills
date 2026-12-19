// #76/#78 C10/C16: disposable two-process lifecycle fixture (sts-f1km). Test
// only: wired into nothing, its facts are fake, and it isolates nothing.
//
// One peer is one host, generation, child, key and channel. Any failure retires
// all of them together, so a challenge whose request was sent can't be used again.
import { spawn } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { fileURLToPath } from "node:url";
import { EVIDENCE_CHANNEL_FORMAT as format, createEvidenceFrameDecoder, encodeEvidenceFrame } from "../../lib/strict-evidence-frame.mjs";
import { createEvidenceHost } from "../../lib/strict-evidence-signer.mjs";
import { verifyRuntimeEvidence } from "../../lib/strict-evidence-verifier.mjs";

const CHILD = fileURLToPath(new URL("./strict-evidence-signer-child.mjs", import.meta.url));
const failure = (code) => Object.assign(new Error(`evidence channel: ${code}`), { code });

/**
 * Start one signer. `ready` settles once its key is pinned, `request()` returns
 * one verified record, and `closed` gives `{ reason, code, signal }` after the
 * child has been reaped. `fault` is passed to the child.
 */
export function startEvidencePeer({ projectId, sessionId, startupMs = 30_000, deadlineMs = 30_000, fault = [] }) {
  const host = createEvidenceHost({ projectId, sessionId, verifyRuntimeEvidence, exchangeMs: deadlineMs });
  const binding = { projectId, sessionId, launchGeneration: host.launchGeneration };
  const decoder = createEvidenceFrameDecoder("host");
  // On Linux, Node makes descriptor 3 an unnamed, close-on-exec socketpair.
  const child = spawn(process.execPath, [CHILD, JSON.stringify(binding), ...fault], { env: {}, stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const channel = child.stdio[3];
  let waiting = null, reason = null, killTimer;

  const settle = (how, value) => {
    if (!waiting) return;
    clearTimeout(waiting.timer);
    const { [how]: done } = waiting;
    waiting = null;
    done(value);
  };
  function retire(why) {
    if (reason) return;
    reason = why;
    host.close();
    channel.destroy();
    settle("reject", failure(why));
    // Only ever this child, through its own handle. After `ended` it exits itself.
    if (why === "ended") killTimer = setTimeout(() => child.kill("SIGKILL"), deadlineMs);
    else child.kill("SIGKILL");
  }
  /** One exchange: run `send`, then pass the one message that answers it to `take`. */
  const exchange = (ms, take, send = () => {}) => new Promise((resolve, reject) => {
    if (reason || waiting) return reject(failure(reason ? "channel-retired" : "request-outstanding"));
    const endsAt = performance.now() + ms;
    waiting = { resolve, reject, take, endsAt, timer: setTimeout(retire, ms, "deadline") };
    try { send(); } catch (error) { retire(error.code ?? "refused"); }
  });

  channel.on("data", (chunk) => {
    if (reason) return;
    if (!waiting) return retire("late-data");
    // A stalled event loop can deliver a reply before its overdue timer.
    if (performance.now() >= waiting.endsAt) return retire("deadline");
    try {
      const message = decoder.push(chunk);
      if (!message) return;
      const value = waiting.take(message);
      settle("resolve", value);
      if (value?.kind === "ended") retire("ended");
    } catch (error) { retire(error.code ?? "refused"); }
  });
  channel.on("end", () => {
    if (reason) return;
    try { decoder.end(); retire("peer-closed"); } catch (error) { retire(error.code); }
  });
  channel.on("error", () => retire("peer-closed"));
  const closed = new Promise((resolve) => {
    // "close" comes after exit and the channel's last byte, so no reply is lost.
    child.once("close", (code, signal) => { clearTimeout(killTimer); retire("peer-closed"); resolve({ reason, code, signal }); });
    child.on("error", () => { retire("spawn-failed"); if (child.pid === undefined) resolve({ reason, code: null, signal: null }); });
  });

  const ready = exchange(startupMs, (key) => {
    if (key.launchGeneration !== host.launchGeneration) throw failure("key-generation");
    host.pinPublicKey(createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key.publicKey, "base64").toString("base64url") } }));
    return key.publicKey;
  });
  ready.catch(() => {}); // Callers may watch only `closed`.
  return Object.freeze({
    ready, closed, host, child, channel, binding: Object.freeze(binding),
    request: () => exchange(deadlineMs, host.accept, () => {
      const { challenge } = host.issue();
      channel.write(encodeEvidenceFrame("request", { format, kind: "request", ...binding, challenge }));
    }),
    close() { retire("closed"); return closed; },
  });
}
