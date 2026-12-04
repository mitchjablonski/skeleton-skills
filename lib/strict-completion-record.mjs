// #99: host-produced final completion record (MOCK-ONLY DESIGN).
//
// Wired into nothing. This is the smallest outside-host flow that turns exact
// retained captures, host-trusted fill selections and independently observed
// stop evidence into the `completionEvidenceVersion` a protected publication
// intent names, and into the exact evidence the final-output authority's
// `readFinalOutputEvidence` callback must return
// (lib/strict-human-authority-store.mjs, openHumanFinalOutputAuthority).
//
// What the record establishes, all by recomputation from the captures:
//   - a chain approved -> ... -> final in which every step changes exactly one
//     host-selected fence body and nothing else (verifyStrictFillTransition);
//   - completion: no fence body in the final capture still contains SKEL_TODO;
//   - the output identity the final capture installs as under the fixed policy.
//
// What it only binds, never proves: the stop evidence. The host must obtain it
// independently (a supervisor-owned observation that every contained writer had
// died before the final capture was taken). Here it is an injected reader whose
// result must name the exact final capture; a bare boolean is never accepted.
// Where that evidence is durably kept is open (bead sts-yam2). Strict remains
// unverified: nothing here is runtime evidence.
import { createHash } from "node:crypto";
import { validateStoredCapture } from "./strict-capture.mjs";
import { verifyStrictFillTransition } from "./strict-fill-transition.mjs";
import { createStrictOutputManifest } from "./strict-output-manifest.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "./strict-enumeration.mjs";

const freeze = Object.freeze;
const FORMAT = 1;
const DOMAIN = "skel/strict-completion-record/v1\0";
const TODO = "SKEL_TODO";
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST = /^[a-f0-9]{64}$/;
export const MAX_COMPLETION_STEPS = 256;
// The exact fields openHumanFinalOutputAuthority compares, in its order.
export const FINAL_OUTPUT_EVIDENCE_FIELDS = freeze(["projectId", "sessionId", "reviewRoundId", "approvedVersion",
  "approvedCaptureVersion", "finalCaptureVersion", "outputVersion", "coveragePolicyVersion", "completionEvidenceVersion"]);

export class StrictCompletionRecordError extends Error {
  constructor(code) {
    super(code);
    this.name = "StrictCompletionRecordError";
    this.code = code;
  }
}
const fail = code => { throw new StrictCompletionRecordError(code); };

/** Exactly these own enumerable data properties of a plain object, read once; otherwise fail. */
function ownData(value, names, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code);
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

/** A real array, copied once by index; otherwise fail. */
function list(value, code, max) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(code);
  const length = Object.getOwnPropertyDescriptor(value, "length").value;
  if (length < 1 || length > max) fail(code);
  return Array.from({ length }, (_, index) => {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) fail(code);
    return property.value;
  });
}

const id = (value, code) => typeof value === "string" && ID.test(value) ? value : fail(code);
const digest = (value, code) => typeof value === "string" && DIGEST.test(value) ? value : fail(code);

function bodyText(file, fence) {
  return file.display.slice(fence.openLine, fence.closeLine - 1).map(line => line.text + line.ending).join("");
}

function pendingFences(capture) {
  const pending = [];
  for (const file of capture.files) {
    if (file.mode !== "fenced") continue;
    for (const fence of file.fences) if (bodyText(file, fence).includes(TODO)) pending.push(`${file.path}#${fence.id}`);
  }
  return pending;
}

// Canonical JSON of a value built only from plain objects with fixed key order,
// arrays, strings and integers (the record below), so JSON.stringify is exact.
const recordDigest = body => createHash("sha256").update(DOMAIN + JSON.stringify(body), "utf8").digest("hex");

/**
 * Build the completion record.
 *
 * input = {
 *   context: { projectId, sessionId, reviewRoundId },
 *   captures: [approved, ...intermediate, final],   // retained capture values
 *   fills: [{ path, fenceId }, ...],                // one host-trusted selection per step
 *   coveragePolicyVersion,                          // must be the fixed policy
 *   readStopEvidence(finalCaptureVersion) -> { finalCaptureVersion, stopEvidenceVersion },
 * }
 */
export function createStrictCompletionRecord(input) {
  const { context: contextValue, captures: captureValues, fills: fillValues, coveragePolicyVersion, readStopEvidence } =
    ownData(input, ["context", "captures", "fills", "coveragePolicyVersion", "readStopEvidence"], "COMPLETION_INPUT");
  const context = ownData(contextValue, ["projectId", "sessionId", "reviewRoundId"], "COMPLETION_CONTEXT");
  for (const name of ["projectId", "sessionId", "reviewRoundId"]) id(context[name], "COMPLETION_CONTEXT");
  if (coveragePolicyVersion !== STRICT_ENUMERATION_POLICY_IDENTITY) fail("COMPLETION_POLICY");
  if (typeof readStopEvidence !== "function") fail("COMPLETION_STOP");

  const captures = list(captureValues, "COMPLETION_CAPTURES", MAX_COMPLETION_STEPS + 1).map(value => validateStoredCapture(value));
  if (captures.length < 2) fail("COMPLETION_CAPTURES");
  const fills = list(fillValues, "COMPLETION_FILLS", MAX_COMPLETION_STEPS)
    .map(value => ownData(value, ["path", "fenceId"], "COMPLETION_FILLS"));
  if (fills.length !== captures.length - 1) fail("COMPLETION_FILLS");

  const steps = fills.map((fill, index) => {
    const step = verifyStrictFillTransition(captures[index], captures[index + 1], fill.path, fill.fenceId);
    return { path: step.path, fenceId: step.fenceId, previousCaptureVersion: step.previousCaptureVersion,
      nextCaptureVersion: step.nextCaptureVersion, previousBodySha256: step.previousBodySha256,
      nextBodySha256: step.nextBodySha256 };
  });
  const approved = captures[0];
  const final = captures[captures.length - 1];
  if (pendingFences(final).length !== 0) fail("COMPLETION_PENDING");
  const { outputVersion } = createStrictOutputManifest(final, coveragePolicyVersion);

  const stop = ownData(readStopEvidence(final.captureVersion), ["finalCaptureVersion", "stopEvidenceVersion"], "COMPLETION_STOP");
  if (stop.finalCaptureVersion !== final.captureVersion) fail("COMPLETION_STOP");
  digest(stop.stopEvidenceVersion, "COMPLETION_STOP");

  const body = {
    format: FORMAT,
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
const RECORD_FIELDS = ["format", "projectId", "sessionId", "reviewRoundId", "approvedVersion", "approvedCaptureVersion",
  "finalCaptureVersion", "outputVersion", "coveragePolicyVersion", "stopEvidenceVersion", "steps", "completionEvidenceVersion"];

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
  for (const name of ["projectId", "sessionId", "reviewRoundId"]) id(record[name], "COMPLETION_RECORD");
  for (const name of ["approvedVersion", "approvedCaptureVersion", "finalCaptureVersion", "outputVersion",
    "coveragePolicyVersion", "stopEvidenceVersion", "completionEvidenceVersion"]) digest(record[name], "COMPLETION_RECORD");
  if (record.coveragePolicyVersion !== STRICT_ENUMERATION_POLICY_IDENTITY) fail("COMPLETION_RECORD");
  const steps = list(record.steps, "COMPLETION_RECORD", MAX_COMPLETION_STEPS).map(step => {
    const copy = ownData(step, STEP_FIELDS, "COMPLETION_RECORD");
    if (typeof copy.path !== "string" || typeof copy.fenceId !== "string") fail("COMPLETION_RECORD");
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
 * A mock `readFinalOutputEvidence` over host-held records, keyed by request ID.
 * Unknown IDs and records that no longer parse return null, so the authority
 * refuses. The reader never calls back into publication.
 */
export function createMockFinalOutputEvidenceReader(entries) {
  const byRequest = new Map();
  for (const [requestId, record] of entries) {
    id(requestId, "COMPLETION_INPUT");
    if (byRequest.has(requestId)) fail("COMPLETION_INPUT");
    byRequest.set(requestId, parseStrictCompletionRecord(record));
  }
  return requestId => {
    try { return byRequest.has(requestId) ? finalOutputEvidence(byRequest.get(requestId)) : null; }
    catch { return null; }
  };
}
