// #99: host-produced final completion record (MOCK-ONLY DESIGN).
//
// Wired into nothing. This is the smallest outside-host flow that turns exact
// retained captures, host-trusted fill selections and independently observed
// stop evidence into the `completionEvidenceVersion` a protected publication
// intent names, and into the exact evidence the final-output authority's
// `readFinalOutputEvidence` callback must return for that request
// (lib/strict-human-authority-store.mjs, openHumanFinalOutputAuthority).
//
// What the record establishes, all by recomputation from the captures:
//   - a chain approved -> ... -> final in which every step changes exactly one
//     host-selected fence body and nothing else (verifyStrictFillTransition);
//   - completion: no fence body in the final capture still contains the
//     placeholder token (validateStrictCaptureWithoutPlaceholders);
//   - the output identity the final capture installs as under the fixed policy.
//
// What it only binds, never proves: the stop evidence. The host must obtain it
// independently (a supervisor-owned observation that every contained writer of
// the exact project, session, round and generation that owned the captured
// stage had died before the final capture was taken). Here it is an injected
// reader whose result must name the exact final capture; a bare boolean is never
// accepted. The host-private stop-receipt store (#337) keeps it durably, and
// lib/strict-host-finalization.mjs reads it for one exact generation. Strict
// remains unverified: nothing here is runtime evidence.
//
// Work bound: the steps are counted before any capture is rebuilt, and captures
// are rebuilt one at a time against a chain-wide byte and display-line budget,
// so a hostile chain stops after at most one capture past the budget. Each
// transition then rebuilds its two captures again, so total rebuild work is at
// most three times the budget, plus two more passes over the final capture (the
// placeholder check and the output manifest each rebuild it).
import { createHash } from "node:crypto";
import { types } from "node:util";
import { validateStoredCapture } from "./strict-capture.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "./strict-completion-content.mjs";
import { verifyStrictFillTransition } from "./strict-fill-transition.mjs";
import { createStrictOutputManifest } from "./strict-output-manifest.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY, strictEnumerationMode } from "./strict-enumeration.mjs";
import { TODO_TOKEN } from "./markers.mjs";

const freeze = Object.freeze;
const FORMAT = 1;
const DOMAIN = "skel/strict-completion-record/v1\0";
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST = /^[a-f0-9]{64}$/;
export const STRICT_COMPLETION_LIMITS = freeze({ maxSteps: 64, maxBytes: 32 * 1024 * 1024, maxLines: 524288 });
// The exact fields openHumanFinalOutputAuthority compares, request included.
export const FINAL_OUTPUT_EVIDENCE_FIELDS = freeze(["requestId", "projectId", "sessionId", "reviewRoundId",
  "approvedVersion", "approvedCaptureVersion", "finalCaptureVersion", "outputVersion", "coveragePolicyVersion",
  "completionEvidenceVersion"]);

export class StrictCompletionRecordError extends Error {
  constructor(code) {
    super(code);
    this.name = "StrictCompletionRecordError";
    this.code = code;
  }
}
const fail = code => { throw new StrictCompletionRecordError(code); };

/** Exactly these own enumerable data properties of a plain, non-Proxy object, read once; otherwise fail. */
function ownData(value, names, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) fail(code);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(code);
  const properties = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(properties).length !== names.length) fail(code);
  return Object.fromEntries(names.map(name => {
    const property = Object.hasOwn(properties, name) ? properties[name] : null;
    if (!property?.enumerable || !Object.hasOwn(property, "value")) fail(code);
    return [name, property.value];
  }));
}

/** A real, dense, non-Proxy array of 1..max entries, copied once by index; otherwise fail. */
function list(value, code, max) {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(code);
  const length = Object.getOwnPropertyDescriptor(value, "length").value;
  if (length < 1 || length > max) fail(code);
  if (Reflect.ownKeys(value).length !== length + 1) fail(code);
  return Array.from({ length }, (_, index) => {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) fail(code);
    return property.value;
  });
}

const FENCE_ID = /^[A-Za-z0-9][\w.-]*$/;
const PATH = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0")
  && !value.startsWith("/") && !value.split("/").some(part => part === "" || part === "." || part === "..");
const id = (value, code) => typeof value === "string" && ID.test(value) ? value : fail(code);
const digest = (value, code) => typeof value === "string" && DIGEST.test(value) ? value : fail(code);

/** Budgets may only be tightened (for tests and smaller hosts), never raised. */
function limits(value) {
  if (value === undefined) return STRICT_COMPLETION_LIMITS;
  const requested = ownData(value, Object.keys(STRICT_COMPLETION_LIMITS), "COMPLETION_INPUT");
  return freeze(Object.fromEntries(Object.entries(STRICT_COMPLETION_LIMITS).map(([name, max]) => {
    const n = requested[name];
    if (!Number.isSafeInteger(n) || n < 1 || n > max) fail("COMPLETION_INPUT");
    return [name, n];
  })));
}

// Canonical JSON of a value built only from plain objects with fixed key order,
// arrays, strings and the integer format (the record below), so JSON.stringify
// is exact and unambiguous.
const recordDigest = body => createHash("sha256").update(DOMAIN + JSON.stringify(body), "utf8").digest("hex");

/**
 * Build the completion record for one publication request.
 *
 * input = {
 *   requestId,                                      // the protected intent's request ID
 *   context: { projectId, sessionId, reviewRoundId },
 *   captures: [approved, ...intermediate, final],   // retained capture values
 *   fills: [{ path, fenceId }, ...],                // one host-trusted selection per step
 *   coveragePolicyVersion,                          // must be the fixed policy
 *   readStopEvidence(finalCaptureVersion) -> { finalCaptureVersion, stopEvidenceVersion },
 * }
 * options = { limits: { maxSteps, maxBytes, maxLines } }  // optional, tighten only
 */
export function createStrictCompletionRecord(input, options = {}) {
  const optionNames = options !== null && typeof options === "object" && Object.hasOwn(options, "limits") ? ["limits"] : [];
  const budget = limits(ownData(options, optionNames, "COMPLETION_INPUT").limits);
  const { requestId, context: contextValue, captures: captureValues, fills: fillValues, coveragePolicyVersion, readStopEvidence } =
    ownData(input, ["requestId", "context", "captures", "fills", "coveragePolicyVersion", "readStopEvidence"], "COMPLETION_INPUT");
  id(requestId, "COMPLETION_INPUT");
  const context = ownData(contextValue, ["projectId", "sessionId", "reviewRoundId"], "COMPLETION_CONTEXT");
  for (const name of ["projectId", "sessionId", "reviewRoundId"]) id(context[name], "COMPLETION_CONTEXT");
  if (coveragePolicyVersion !== STRICT_ENUMERATION_POLICY_IDENTITY) fail("COMPLETION_POLICY");
  if (typeof readStopEvidence !== "function") fail("COMPLETION_STOP");

  // Count before rebuilding anything.
  const fills = list(fillValues, "COMPLETION_FILLS", budget.maxSteps)
    .map(value => ownData(value, ["path", "fenceId"], "COMPLETION_FILLS"));
  const captureList = list(captureValues, "COMPLETION_CAPTURES", budget.maxSteps + 1);
  if (captureList.length !== fills.length + 1) fail("COMPLETION_FILLS");

  // Rebuild one capture at a time against the chain-wide budget.
  let bytes = 0, lines = 0;
  const captures = captureList.map(value => {
    const capture = validateStoredCapture(value);
    for (const file of capture.files) { bytes += file.byteLength; lines += file.display.length; }
    if (bytes > budget.maxBytes || lines > budget.maxLines) fail("COMPLETION_BUDGET");
    // Under the fixed policy a file is fenced exactly when it has a marker
    // candidate. A whole-mode file holding a fence would hide it from the
    // body-only placeholder check, so the modes must be the policy's.
    if (capture.files.some(file => file.mode !== strictEnumerationMode(file.text))) fail("COMPLETION_MODE");
    return capture;
  });

  const steps = fills.map((fill, index) => {
    const step = verifyStrictFillTransition(captures[index], captures[index + 1], fill.path, fill.fenceId);
    return { path: step.path, fenceId: step.fenceId, previousCaptureVersion: step.previousCaptureVersion,
      nextCaptureVersion: step.nextCaptureVersion, previousBodySha256: step.previousBodySha256,
      nextBodySha256: step.nextBodySha256 };
  });
  const approved = captures[0];
  const final = captures[captures.length - 1];
  // Permitted transitions: only fences still pending in the approved capture
  // may be filled. A body the human approved as written is never rewritten.
  for (const fill of fills) {
    const file = approved.files.find(entry => entry.path === fill.path);
    const fence = file.fences.find(entry => entry.id === fill.fenceId);
    const body = file.display.slice(fence.openLine, fence.closeLine - 1).map(line => line.text + line.ending).join("");
    if (!body.includes(TODO_TOKEN)) fail("COMPLETION_NOT_PENDING");
  }
  try { validateStrictCaptureWithoutPlaceholders(final); }
  catch (error) { if (error?.code === "FILL_PLACEHOLDER") fail("COMPLETION_PENDING"); throw error; }
  const { outputVersion } = createStrictOutputManifest(final, coveragePolicyVersion);

  // Stop evidence is consulted only after every capture check has passed.
  const stop = ownData(readStopEvidence(final.captureVersion), ["finalCaptureVersion", "stopEvidenceVersion"], "COMPLETION_STOP");
  if (stop.finalCaptureVersion !== final.captureVersion) fail("COMPLETION_STOP");
  digest(stop.stopEvidenceVersion, "COMPLETION_STOP");

  const body = {
    format: FORMAT,
    requestId,
    projectId: context.projectId,
    sessionId: context.sessionId,
    reviewRoundId: context.reviewRoundId,
    approvedVersion: approved.shapeVersion,
    approvedCaptureVersion: approved.captureVersion,
    finalCaptureVersion: final.captureVersion,
    outputVersion,
    coveragePolicyVersion,
    stopEvidenceVersion: stop.stopEvidenceVersion,
    steps,
  };
  return deepFreeze({ ...body, completionEvidenceVersion: recordDigest(body) });
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    freeze(value);
  }
  return value;
}

const STEP_FIELDS = ["path", "fenceId", "previousCaptureVersion", "nextCaptureVersion", "previousBodySha256", "nextBodySha256"];
const RECORD_FIELDS = ["format", "requestId", "projectId", "sessionId", "reviewRoundId", "approvedVersion",
  "approvedCaptureVersion", "finalCaptureVersion", "outputVersion", "coveragePolicyVersion", "stopEvidenceVersion",
  "steps", "completionEvidenceVersion"];

/**
 * Re-check a stored record's own consistency: exact shape, a continuous chain
 * from the approved capture to the final one, and its digest. The digest is
 * unkeyed, so it detects edits but authenticates nothing: the record must come
 * from host-private storage, and a consumer that needs proof re-derives it from
 * the retained captures with createStrictCompletionRecord.
 */
export function parseStrictCompletionRecord(value) {
  const record = ownData(value, RECORD_FIELDS, "COMPLETION_RECORD");
  if (record.format !== FORMAT) fail("COMPLETION_RECORD");
  for (const name of ["requestId", "projectId", "sessionId", "reviewRoundId"]) id(record[name], "COMPLETION_RECORD");
  for (const name of ["approvedVersion", "approvedCaptureVersion", "finalCaptureVersion", "outputVersion",
    "coveragePolicyVersion", "stopEvidenceVersion", "completionEvidenceVersion"]) digest(record[name], "COMPLETION_RECORD");
  if (record.coveragePolicyVersion !== STRICT_ENUMERATION_POLICY_IDENTITY) fail("COMPLETION_RECORD");
  const steps = list(record.steps, "COMPLETION_RECORD", STRICT_COMPLETION_LIMITS.maxSteps).map(step => {
    const copy = ownData(step, STEP_FIELDS, "COMPLETION_RECORD");
    if (!PATH(copy.path) || typeof copy.fenceId !== "string" || !FENCE_ID.test(copy.fenceId)) fail("COMPLETION_RECORD");
    for (const name of STEP_FIELDS.slice(2)) digest(copy[name], "COMPLETION_RECORD");
    return copy;
  });
  let cursor = record.approvedCaptureVersion;
  for (const step of steps) {
    if (step.previousCaptureVersion !== cursor || step.previousBodySha256 === step.nextBodySha256) fail("COMPLETION_RECORD");
    cursor = step.nextCaptureVersion;
  }
  if (cursor !== record.finalCaptureVersion) fail("COMPLETION_RECORD");
  const { completionEvidenceVersion, ...rest } = record;
  if (recordDigest({ ...rest, steps }) !== completionEvidenceVersion) fail("COMPLETION_RECORD");
  return deepFreeze({ ...rest, steps, completionEvidenceVersion });
}

/** The exact evidence object openHumanFinalOutputAuthority compares against an intent. */
export function finalOutputEvidence(recordValue) {
  const record = parseStrictCompletionRecord(recordValue);
  return freeze(Object.fromEntries(FINAL_OUTPUT_EVIDENCE_FIELDS.map(name => [name, record[name]])));
}

/**
 * A mock `readFinalOutputEvidence` over host-held records, each keyed by the
 * request ID bound inside it. Unknown IDs return null, so the authority
 * refuses. The reader never calls back into publication.
 */
export function createMockFinalOutputEvidenceReader(records) {
  const byRequest = new Map();
  for (const value of records) {
    const record = parseStrictCompletionRecord(value);
    if (byRequest.has(record.requestId)) fail("COMPLETION_INPUT");
    byRequest.set(record.requestId, finalOutputEvidence(record));
  }
  return requestId => byRequest.get(requestId) ?? null;
}
