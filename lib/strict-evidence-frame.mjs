// #76/#78 C10/C16: pure frame codec for the evidence channel (wired into nothing).
//
// Frame: a 4-byte big-endian length, then 1 to 8192 bytes of canonical JSON.
// - key:     { format, kind: "key", launchGeneration, publicKey }, signer to host,
//            first and once. publicKey is the raw 32-byte Ed25519 key in base64.
// - request: { format, kind: "request", projectId, sessionId, launchGeneration,
//            challenge }, host to signer.
// - reply:   { payload, signature }, signer to host: the verifier's own envelope,
//            untagged. The direction and position say which kind a frame must be.
//
// Shape only. The caller still owns every expectation: matching the generation,
// one outstanding request, deadlines, refusing bytes that arrive when no request
// is outstanding, and retiring both ends after any refusal. No I/O, clock or
// keys here, and a decoded reply is unverified until verifyRuntimeEvidence.

import { types } from "node:util";
import { canonicalAnchorJson } from "./strict-anchor-head.mjs";
import { MAX_EVIDENCE_ENVELOPE_BYTES, decodeCanonicalBase64, isEvidenceId, isHex64, parseCanonicalJson, readEvidenceEnvelope } from "./strict-evidence-verifier.mjs";

export const EVIDENCE_CHANNEL_FORMAT = "skel/strict-evidence-channel/v1";
export const MAX_EVIDENCE_FRAME_BYTES = MAX_EVIDENCE_ENVELOPE_BYTES;
/** Every refusal is one of these, as `error.code`. Neither code nor message carries input. */
export const EVIDENCE_FRAME_ERROR_CODES = Object.freeze([
  "chunk-invalid", "frame-size", "message-invalid", "trailing-data", "incomplete-frame", "decoder-closed",
]);

const HEADER_BYTES = 4;
const refusal = (code) => Object.freeze(Object.assign(new Error(`strict evidence frame refused: ${code}`), { code }));
const sizeOk = (size) => size >= 1 && size <= MAX_EVIDENCE_FRAME_BYTES;

// Field checks for the two tagged kinds. A message has exactly these keys.
const TAGGED = {
  key: { launchGeneration: isHex64, publicKey: (v) => typeof v === "string" && decodeCanonicalBase64(v)?.length === 32 },
  request: { projectId: isEvidenceId, sessionId: isEvidenceId, launchGeneration: isHex64, challenge: isHex64 },
};

function readMessage(kind, bytes) {
  try {
    const raw = parseCanonicalJson(bytes);
    if (kind === "reply") readEvidenceEnvelope(raw);
    else {
      const checks = { format: (v) => v === EVIDENCE_CHANNEL_FORMAT, kind: (v) => v === kind, ...TAGGED[kind] };
      const keys = Object.keys(checks);
      if (Object.keys(raw).length !== keys.length || !keys.every((key) => Object.hasOwn(raw, key) && checks[key](raw[key]))) throw refusal("message-invalid");
    }
    return Object.freeze(raw);
  } catch { throw refusal("message-invalid"); }
}

/** Encode one complete message of `kind` ("key", "request" or "reply") as a frame. */
export function encodeEvidenceFrame(kind, message) {
  if (kind !== "reply" && !Object.hasOwn(TAGGED, kind)) throw new TypeError("unknown evidence message kind");
  let body;
  try { body = Buffer.from(canonicalAnchorJson(message), "utf8"); } catch { throw refusal("message-invalid"); }
  if (!sizeOk(body.length)) throw refusal("frame-size");
  readMessage(kind, body); // Checks the bytes to be sent, not the caller's object.
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/**
 * Decode the bytes one side receives. "host" takes one key and then replies;
 * "signer" takes requests.
 *
 * push(chunk) returns the frozen message the chunk completes, or null. Each side
 * waits for the other, so bytes after a complete frame in the same chunk are a
 * violation, and that frame is not delivered. end() refuses a partial frame.
 * Any refusal, and end(), is final: every later call throws "decoder-closed".
 * It holds at most one frame, allocated only after its length is accepted.
 */
export function createEvidenceFrameDecoder(side) {
  if (side !== "host" && side !== "signer") throw new TypeError("unknown evidence channel side");
  const header = Buffer.alloc(HEADER_BYTES);
  let next = side === "host" ? "key" : "request", body = null, filled = 0, closed = false;
  const refuse = (code) => { closed = true; body = null; throw refusal(code); };
  return Object.freeze({
    push(chunk) {
      if (closed) refuse("decoder-closed");
      if (!types.isUint8Array(chunk)) refuse("chunk-invalid");
      let at = 0;
      const fill = (target) => {
        const count = Math.min(target.length - filled, chunk.length - at);
        target.set(chunk.subarray(at, at + count), filled);
        at += count; filled += count;
        return filled === target.length;
      };
      if (!body) {
        if (!fill(header)) return null;
        const size = header.readUInt32BE();
        if (!sizeOk(size)) refuse("frame-size");
        body = Buffer.alloc(size); filled = 0;
      }
      if (!fill(body)) return null;
      if (at < chunk.length) refuse("trailing-data");
      const bytes = body, kind = next;
      body = null; filled = 0;
      if (side === "host") next = "reply";
      try { return readMessage(kind, bytes); } catch (error) { closed = true; throw error; }
    },
    end() {
      if (closed) refuse("decoder-closed");
      if (body || filled > 0) refuse("incomplete-frame");
      closed = true;
    },
  });
}
