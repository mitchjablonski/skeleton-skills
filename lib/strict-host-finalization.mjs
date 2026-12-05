// #99: offline outside-host finalize caller (docs/strict-publication.md).
//
// MOCK-ONLY PROPOSAL, wired into nothing. It composes three merged pieces:
//   - the host-private stop-receipt store (lib/strict-stop-receipt-store.mjs),
//     read for one exact generation named by the trusted host;
//   - the host completion record (lib/strict-completion-record.mjs), derived
//     from the retained private captures and the trusted fill order;
//   - the protected final-output authority
//     (openHumanFinalOutputAuthority in lib/strict-human-authority-store.mjs).
//
// Trust: everything in `options` comes from the outside host, never from the
// agent: the project, session and round, the exact generation, the capture
// chain and fill order, and the coverage policy. The intent passed to record()
// is the host's retained publication intent; its completionEvidenceVersion
// comes from completion() for the same request.
//
// First issuance: the authority calls the evidence reader under its lock only
// when it has no final output yet. The reader re-derives the completion record
// from the exact generation's finalization receipt, so a missing, stale or
// still-active generation, or a record that differs from the intent, refuses
// and leaves the authority unchanged.
//
// Exact retry: once the authority has durably recorded the final output, an
// identical intent is answered from that record without calling the reader.
// The stop store is not opened, so a retry doesn't need a current supervisor
// receipt (a later generation may already be registered, or the store may be
// unavailable). A differing intent refuses.
//
// Strict remains unverified: no supervisor producer, transport or runtime
// evidence is involved, and multi-round history is not bound (the authority
// binds only the current review round).
import path from "node:path";
import { types } from "node:util";
import { openCaptureStore } from "./strict-capture-store.mjs";
import { createStrictCompletionRecord, finalOutputEvidence, STRICT_COMPLETION_LIMITS, StrictCompletionRecordError }
  from "./strict-completion-record.mjs";
import { openHumanFinalOutputAuthority } from "./strict-human-authority-store.mjs";
import { openStrictStopReceiptStore } from "./strict-stop-receipt-store.mjs";

const freeze = Object.freeze;
const OPTION_KEYS = ["authorityDirectory", "captureDirectory", "stopDirectory", "context", "generationSequence",
  "captureChain", "fills", "coveragePolicyVersion"];
const LIMIT_KEYS = Object.keys(STRICT_COMPLETION_LIMITS);
const CONTEXT_KEYS = ["projectId", "sessionId", "reviewRoundId"];
const DIGEST = /^[0-9a-f]{64}$/;
const MAX_CHAIN = 65;

export class StrictHostFinalizationError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "StrictHostFinalizationError";
    this.code = code;
  }
}
const fail = message => { throw new StrictHostFinalizationError("HOST_FINALIZE_INPUT", message); };

/** Exactly the named own enumerable data properties of a plain object, copied once. */
function ownData(value, keys, label, optional = []) {
  if (value === null || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) fail(`${label} must be an object`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(`${label} must be a plain object`);
  const own = Reflect.ownKeys(value);
  const present = [...keys, ...optional.filter(key => own.includes(key))];
  if (own.length !== present.length || own.some(key => !present.includes(key))) fail(`${label} has unexpected keys`);
  const out = {};
  for (const key of present) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) fail(`${label}.${String(key)} must be a data property`);
    out[key] = d.value;
  }
  return out;
}

/** A dense plain array of 1..max entries, copied once. */
function list(value, max, label) {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(`${label} must be an array`);
  const length = value.length;
  if (length < 1 || length > max || Reflect.ownKeys(value).length !== length + 1) fail(`${label} has the wrong shape`);
  const out = [];
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !d.enumerable || !Object.hasOwn(d, "value")) fail(`${label}[${i}] must be a data element`);
    out.push(d.value);
  }
  return out;
}

const text = (value, label) => {
  if (typeof value !== "string" || value.length === 0) fail(`${label} must be a non-empty string`);
  return value;
};

/**
 * options: { authorityDirectory, captureDirectory, stopDirectory,
 *   context: { projectId, sessionId, reviewRoundId }, generationSequence,
 *   captureChain: [approvedCaptureVersion, ..., finalCaptureVersion],
 *   fills: [{ path, fenceId }] (one per step), coveragePolicyVersion,
 *   limits?: { maxSteps, maxBytes, maxLines } (tighten only; defaults to STRICT_COMPLETION_LIMITS) }
 * -> { completion(requestId), record(intent) }
 *
 * The component readers validate their own inputs again; this only fixes the
 * shapes and copies them once so later mutation by the caller has no effect.
 */
export function openStrictHostFinalization(options) {
  const o = ownData(options, OPTION_KEYS, "options", ["limits"]);
  const requestedLimits = o.limits === undefined ? null : ownData(o.limits, LIMIT_KEYS, "limits");
  const limits = !requestedLimits ? STRICT_COMPLETION_LIMITS : freeze(Object.fromEntries(LIMIT_KEYS.map(name => {
    const n = requestedLimits[name];
    if (!Number.isSafeInteger(n) || n < 1 || n > STRICT_COMPLETION_LIMITS[name]) fail(`limits.${name} must tighten the default`);
    return [name, n];
  })));
  const context = freeze(ownData(o.context, CONTEXT_KEYS, "context"));
  for (const key of CONTEXT_KEYS) text(context[key], `context.${key}`);
  const authorityDirectory = text(o.authorityDirectory, "authorityDirectory");
  const captureDirectory = text(o.captureDirectory, "captureDirectory");
  const stopDirectory = path.resolve(text(o.stopDirectory, "stopDirectory"));
  const generationSequence = o.generationSequence;
  if (!Number.isSafeInteger(generationSequence) || generationSequence < 1) fail("generationSequence must be a positive integer");
  const captureChain = freeze(list(o.captureChain, Math.min(MAX_CHAIN, limits.maxSteps + 1), "captureChain"));
  if (captureChain.length < 2 || captureChain.some(version => typeof version !== "string" || !DIGEST.test(version))) {
    fail("captureChain must hold at least two capture versions");
  }
  const fills = freeze(list(o.fills, MAX_CHAIN - 1, "fills").map((fill, i) => freeze(ownData(fill, ["path", "fenceId"], `fills[${i}]`))));
  if (fills.length !== captureChain.length - 1) fail("fills must name one fill per capture step");
  const coveragePolicyVersion = o.coveragePolicyVersion;
  if (typeof coveragePolicyVersion !== "string" || !DIGEST.test(coveragePolicyVersion)) fail("coveragePolicyVersion must be a digest");

  // The authority and capture store are opened once; both re-read and verify
  // their files on every operation.
  const captures = openCaptureStore(captureDirectory);
  const authority = openHumanFinalOutputAuthority(authorityDirectory,
    { projectId: context.projectId, sessionId: context.sessionId },
    { captureDirectory, readFinalOutputEvidence: requestId => finalOutputEvidence(completion(requestId)) });

  /** Derive the completion record for one request from the exact generation's receipt. Throws on refusal. */
  function completion(requestId) {
    // The completion record calls this only after every capture check has
    // passed. The store is opened per derivation, so the receipt is read fresh
    // under its own checks. Any store failure (missing, unsafe, another
    // context, lock held) or a missing receipt refuses as COMPLETION_STOP.
    const readStopEvidence = finalCaptureVersion => {
      let receipt = null;
      try {
        receipt = openStrictStopReceiptStore(stopDirectory, context).readFinalizationReceipt({ generationSequence, finalCaptureVersion });
      } catch { return null; }
      return receipt && { finalCaptureVersion: receipt.finalCaptureVersion, stopEvidenceVersion: receipt.stopEvidenceVersion };
    };
    return createStrictCompletionRecord({
      requestId, context: { ...context }, captures: loadChain(),
      fills: fills.map(fill => ({ ...fill })), coveragePolicyVersion, readStopEvidence,
    }, { limits: { ...limits } });
  }

  // Each retained capture is parsed and rebuilt by the store's get(). Load them
  // one at a time against the same chain-wide budget the completion record
  // enforces, so an over-budget chain stops after at most one capture past the
  // budget instead of loading the whole chain first. This can run under the
  // authority lock during first issuance.
  function loadChain() {
    let bytes = 0, lines = 0;
    return captureChain.map(version => {
      const capture = captures.get(version);
      for (const file of capture.files) { bytes += file.byteLength; lines += file.display.length; }
      if (bytes > limits.maxBytes || lines > limits.maxLines) throw new StrictCompletionRecordError("COMPLETION_BUDGET");
      return capture;
    });
  }

  return freeze({
    completion,
    /** Finalize, or retry, the exact intent. True only when the authority holds this final output. */
    record: intent => authority.record(intent),
  });
}
