// Disabled/unwired offline host adapter (strictState: unverified) for receiving
// one bounded stop receipt over a distinct binary stream and committing it durably
// to the host-private store. The launcher owns descriptor provenance and the
// enrollment, and possession of the descriptor is the authority. Every receipt
// field is sender-asserted, and Node verifies none of them physically; the
// supervisor must prove the physical stop before invoking or trusting this leaf.
import path from "node:path";
import { types } from "node:util";
import { requireLinux } from "./strict-authority-file.mjs";
import {
  MAX_SINGLE_RECEIPT_BYTES,
  STOP_RECEIPT_FORMAT,
  openStrictStopReceiptStore,
  parseStrictStopReceipt,
} from "./strict-stop-receipt-store.mjs";

export const STOP_RECEIPT_CHILD_FORMAT = STOP_RECEIPT_FORMAT;
export const STOP_RECEIPT_REQUEST_MAX_BYTES = MAX_SINGLE_RECEIPT_BYTES + 1024;
export const STOP_RECEIPT_REPLY_MAX_BYTES = 512;
export const STOP_RECEIPT_CHILD_TIMEOUT_MS = 1000;

const MAX_GENERATION = 1_000_000;
const MAX_PATH_BYTES = 4096;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const UNAVAILABLE = Object.freeze({ kind: "rejected", code: "unavailable" });

function ownData(value, names, optionalNames = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) {
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length < names.length || keys.length > names.length + optionalNames.length) {
    return null;
  }
  const allowedSet = new Set(optionalNames.length ? [...names, ...optionalNames] : names);
  for (const key of keys) {
    if (typeof key !== "string" || !allowedSet.has(key)) {
      return null;
    }
  }
  const keySet = new Set(keys);
  for (const required of names) {
    if (!keySet.has(required)) {
      return null;
    }
  }
  const out = Object.create(null);
  for (const name of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, name);
    if (!desc || !desc.enumerable || !("value" in desc)) {
      return null;
    }
    out[name] = desc.value;
  }
  return out;
}

function isSafeInt(value, min, max) {
  return Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
}

function isPathString(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_PATH_BYTES && !value.includes("\0") && path.posix.isAbsolute(value);
}

function parseContext(value) {
  const raw = ownData(value, ["projectId", "sessionId", "reviewRoundId"]);
  if (!raw) return null;
  if (
    typeof raw.projectId !== "string" || !ID.test(raw.projectId)
    || typeof raw.sessionId !== "string" || !ID.test(raw.sessionId)
    || typeof raw.reviewRoundId !== "string" || !ID.test(raw.reviewRoundId)
  ) {
    return null;
  }
  return Object.freeze({
    projectId: raw.projectId,
    sessionId: raw.sessionId,
    reviewRoundId: raw.reviewRoundId,
  });
}

function parseEnrollment(enrollment) {
  const raw = ownData(enrollment, [
    "stopEvidenceDirectory",
    "expectedContext",
    "expectedGenerationSequence",
    "expectedFinalCaptureVersion",
  ]);
  if (!raw) return null;
  if (!isPathString(raw.stopEvidenceDirectory)) return null;
  const expectedContext = parseContext(raw.expectedContext);
  if (!expectedContext) return null;
  if (!isSafeInt(raw.expectedGenerationSequence, 1, MAX_GENERATION)) return null;
  if (typeof raw.expectedFinalCaptureVersion !== "string" || !DIGEST.test(raw.expectedFinalCaptureVersion)) {
    return null;
  }
  return {
    stopEvidenceDirectory: raw.stopEvidenceDirectory,
    expectedContext,
    expectedGenerationSequence: raw.expectedGenerationSequence,
    expectedFinalCaptureVersion: raw.expectedFinalCaptureVersion,
  };
}

function parseOptions(options) {
  if (options === undefined) {
    return { storageOperations: undefined, timeoutMs: STOP_RECEIPT_CHILD_TIMEOUT_MS };
  }
  const raw = ownData(options, [], ["storageOperations", "timeoutMs"]);
  if (!raw) return null;
  let timeoutMs = STOP_RECEIPT_CHILD_TIMEOUT_MS;
  if (Object.hasOwn(raw, "timeoutMs")) {
    if (!isSafeInt(raw.timeoutMs, 1, STOP_RECEIPT_CHILD_TIMEOUT_MS)) return null;
    timeoutMs = raw.timeoutMs;
  }
  return {
    storageOperations: raw.storageOperations,
    timeoutMs,
  };
}

export function parseStopReceiptChildReply(value) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) {
      return null;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return null;
    }
    const kindDesc = Object.getOwnPropertyDescriptor(value, "kind");
    if (!kindDesc || !kindDesc.enumerable || !("value" in kindDesc)) {
      return null;
    }
    let out = null;
    if (kindDesc.value === "rejected") {
      const raw = ownData(value, ["kind", "code"]);
      if (!raw || raw.code !== "unavailable") return null;
      out = Object.freeze({ kind: "rejected", code: "unavailable" });
    } else if (kindDesc.value === "recorded") {
      const raw = ownData(value, ["kind", "generationSequence", "finalCaptureVersion", "stopEvidenceVersion"]);
      if (
        !raw
        || !isSafeInt(raw.generationSequence, 1, MAX_GENERATION)
        || typeof raw.finalCaptureVersion !== "string" || !DIGEST.test(raw.finalCaptureVersion)
        || typeof raw.stopEvidenceVersion !== "string" || !DIGEST.test(raw.stopEvidenceVersion)
      ) {
        return null;
      }
      out = Object.freeze({
        kind: "recorded",
        generationSequence: raw.generationSequence,
        finalCaptureVersion: raw.finalCaptureVersion,
        stopEvidenceVersion: raw.stopEvidenceVersion,
      });
    } else {
      return null;
    }
    if (Buffer.byteLength(JSON.stringify(out), "utf8") > STOP_RECEIPT_REPLY_MAX_BYTES) {
      return null;
    }
    return out;
  } catch {
    return null;
  }
}

// Shared by the writer and the outside host comparing its retained request.
// Validate framing before JSON loses duplicate keys or alternate number forms.
// This is a receipt body, never proof of its origin or of a completed write.
export function parseStopReceiptRequest(bytes) {
  try {
    if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) || types.isSharedArrayBuffer(bytes.buffer) ||
        bytes.length === 0 || bytes.length > STOP_RECEIPT_REQUEST_MAX_BYTES) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const request = JSON.parse(text);
    if (JSON.stringify(request) !== text) return null;
    const raw = ownData(request, ["format", "operation", "receipt"]);
    if (!raw || raw.format !== STOP_RECEIPT_CHILD_FORMAT || raw.operation !== "recordStopReceipt") return null;
    return parseStrictStopReceipt(raw.receipt);
  } catch {
    return null;
  }
}

export async function receiveStopReceiptChild(input, enrollment, options) {
  let deadline = null;
  try {
    requireLinux();
    if (
      !input
      || typeof input !== "object"
      || typeof input[Symbol.asyncIterator] !== "function"
      || typeof input.destroy !== "function"
    ) {
      return UNAVAILABLE;
    }
    const parsedEnrollment = parseEnrollment(enrollment);
    if (!parsedEnrollment) return UNAVAILABLE;
    const parsedOptions = parseOptions(options);
    if (!parsedOptions) return UNAVAILABLE;

    deadline = setTimeout(() => {
      try {
        input.destroy(Error("stop receipt input expired"));
      } catch {}
    }, parsedOptions.timeoutMs);

    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || size + chunk.length > STOP_RECEIPT_REQUEST_MAX_BYTES) {
        return UNAVAILABLE;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
    clearTimeout(deadline);
    deadline = null;

    const parsed = parseStopReceiptRequest(Buffer.concat(chunks, size));
    if (!parsed) return UNAVAILABLE;
    const {
      stopEvidenceDirectory,
      expectedContext,
      expectedGenerationSequence,
      expectedFinalCaptureVersion,
    } = parsedEnrollment;

    if (
      parsed.projectId !== expectedContext.projectId
      || parsed.sessionId !== expectedContext.sessionId
      || parsed.reviewRoundId !== expectedContext.reviewRoundId
      || parsed.generationSequence !== expectedGenerationSequence
      || parsed.finalCaptureVersion !== expectedFinalCaptureVersion
    ) {
      return UNAVAILABLE;
    }

    const store = openStrictStopReceiptStore(
      stopEvidenceDirectory,
      expectedContext,
      parsedOptions.storageOperations,
    );
    const recorded = store.recordStopReceipt(parsed);
    if (
      recorded.generationSequence !== expectedGenerationSequence
      || recorded.finalCaptureVersion !== expectedFinalCaptureVersion
    ) {
      return UNAVAILABLE;
    }

    const reply = Object.freeze({
      kind: "recorded",
      generationSequence: recorded.generationSequence,
      finalCaptureVersion: recorded.finalCaptureVersion,
      stopEvidenceVersion: recorded.stopEvidenceVersion,
    });
    if (Buffer.byteLength(JSON.stringify(reply), "utf8") > STOP_RECEIPT_REPLY_MAX_BYTES) {
      return UNAVAILABLE;
    }
    return reply;
  } catch {
    return UNAVAILABLE;
  } finally {
    if (deadline) clearTimeout(deadline);
    try {
      if (input && typeof input.destroy === "function") {
        input.destroy();
      }
    } catch {}
  }
}
