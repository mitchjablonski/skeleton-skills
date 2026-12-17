// Disposable signer process for the lifecycle fixture. Its private key is made
// here and never written anywhere. argv: the binding, then an optional fault.
import net from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { EVIDENCE_CHANNEL_FORMAT as format, createEvidenceFrameDecoder, encodeEvidenceFrame } from "../../lib/strict-evidence-frame.mjs";
import { createEvidenceSigner } from "../../lib/strict-evidence-signer.mjs";
import { createFakeFactSource, fakeNow } from "./strict-evidence-fake-facts.mjs";

const [bindingText, fault, faultHex] = process.argv.slice(2);
const binding = JSON.parse(bindingText), OTHER = "0".repeat(64);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const signer = createEvidenceSigner({ privateKey, ...binding, ...(fault === "old-generation" && { launchGeneration: OTHER }) });
const facts = createFakeFactSource(), decoder = createEvidenceFrameDecoder("signer");
const channel = new net.Socket({ fd: 3, readable: true, writable: true });
const stubborn = fault === "stubborn" || fault === "hangup"; // Ignores every reason to exit.
const stop = (code) => { if (!stubborn) process.exit(code); };

const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
const keyFrame = encodeEvidenceFrame("key", { format, kind: "key", launchGeneration: fault === "key-generation" ? OTHER : binding.launchGeneration, publicKey: raw });

// What a faulty signer does in place of sending its reply.
const FAULTS = {
  silent() {},
  lost: () => stop(0),
  hangup: () => channel.end(),
  partial: (frame) => channel.end(frame.subarray(0, 20), () => stop(0)),
  dribble(frame) { let at = 0; setInterval(() => channel.write(frame.subarray(at, ++at)), 20); },
  altered(_, reply) { const b = Buffer.from(reply.signature, "base64"); b[0] ^= 1; channel.write(encodeEvidenceFrame("reply", { ...reply, signature: b.toString("base64") })); },
  "second-key": () => channel.write(keyFrame),
  replay: () => channel.write(Buffer.from(faultHex, "hex")),
};

channel.on("error", () => stop(1));
channel.on("end", () => stop(0)); // The host is gone or has retired this signer.
channel.on("data", (chunk) => {
  let request;
  try { request = decoder.push(chunk); } catch { return stop(1); }
  if (!request) return;
  if (Object.keys(binding).some((key) => request[key] !== binding[key])) return stop(1);
  const fact = facts.sample(), now = fakeNow(); // Only after the challenge arrives.
  const reply = signer.sign({ ...fact, challenge: request.challenge, observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString() });
  const frame = encodeEvidenceFrame("reply", reply);
  if (Object.hasOwn(FAULTS, fault ?? "")) FAULTS[fault](frame, reply);
  else if (fact.kind === "ended") channel.end(frame, () => stop(0));
  else channel.write(frame);
});
// Lets a test send unrequested bytes at a moment it chooses.
if (fault === "late") process.on("SIGUSR2", () => channel.write(Buffer.from([0])));
if (stubborn) setTimeout(() => process.exit(3), 60_000); // In case the test runner itself dies.
if (fault !== "no-key") channel.write(keyFrame);
