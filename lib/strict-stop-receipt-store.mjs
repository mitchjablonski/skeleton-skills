// Unwired offline candidate host-private store for finalization-only supervisor stop
// evidence and narrow non-finalizing generation retirement tombstones.
// No authentication, runtime IPC, command-channel wiring, or restart authorization.
// Outside-host writers cooperate through .stop-lock; never remove a leftover lock
// automatically. The unkeyed SHA-256 stopEvidenceVersion and retirementVersion detect
// corruption or drift only, not forgery by a writer able to modify the host-private
// directory. Strict (strictState) remains unverified.
//
// Trust boundary & compatibility notes:
// - Identity binding: the store cannot verify that a request's bootId/pidNs/outer/init
//   belongs to the namespace that actually owned generation N. That binding rests
//   entirely on the private host-owned reader/producer (a reader that merely echoes its
//   key would retire under a fabricated bootId; receipts share the same trust boundary).
// - One-way v1 compatibility: v1 store files omitting retiredGenerations reopen cleanly
//   here, while files written with retiredGenerations fail closed on older #337/#339
//   readers under format: 1.
// - New store records use format 2 with an enrollment nonce. Mutations preserve
//   the record's format and nonce. Receipt and retirement payloads use format 1.
// - retirementKind is caller-chosen informational metadata sealed in retirementVersion
//   and never serves as quiescence proof or restart authority.
// - Canonical provedAtBootNs encoding:
//   - 0..9007199254740991 (0..2^53-1, Number.MAX_SAFE_INTEGER) MUST be encoded as a
//     JSON number (0..Number.MAX_SAFE_INTEGER), preserving existing v1 stop receipt
//     and retirement digest vectors unchanged.
//   - 9007199254740992..9223372036854775807 (2^53..2^63-1, signed Linux
//     clock_gettime_ns nanosecond ceiling) MUST be encoded as a canonical unsigned
//     decimal string (no leading zero, no sign/whitespace) only above
//     Number.MAX_SAFE_INTEGER.
//   - Every valid timestamp has exactly one canonical encoding; unsafe JS numbers,
//     in-range strings, values > 2^63-1, and non-canonical strings are rejected, and
//     older store readers fail closed by refusing the widened decimal-string form.
import { createHash, randomBytes } from "node:crypto";
import { types } from "node:util";
import { stopStoreInstanceId } from "./strict-anchor-head.mjs";
import { MAX_STOP_RECEIPT_BYTES, requireLinux, stopReceiptFile } from "./strict-authority-file.mjs";

export class StrictStopReceiptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StrictStopReceiptError";
    this.code = code;
  }
}

export const STOP_RECEIPT_FORMAT = 1;
const STOP_RECEIPT_STORE_FORMAT = 2;
export const STOP_RECEIPT_DOMAIN = "skel/strict-stop-receipt/v1\0";
export const STOP_RETIREMENT_DOMAIN = "skel/strict-generation-retirement/v1\0";
export const MAX_STOP_RECEIPTS = 1024;
export const MAX_RETIRED_GENERATIONS = 1024;
export const MAX_STOP_MEMBERS = 64;
export const MAX_SINGLE_RECEIPT_BYTES = 40 * 1024;
export const MAX_SINGLE_RETIREMENT_BYTES = MAX_SINGLE_RECEIPT_BYTES;
export const STOP_RETIREMENT_KINDS = Object.freeze(["checkpoint-restart", "aborted", "recovery-retired"]);
export const STOP_QUIESCENCE_KINDS = Object.freeze(["non-finalizing-graceful", "non-finalizing-forced"]);

const MAX_GENERATION = 1_000_000;
const MAX_PID = 2_147_483_647;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PID_NS = /^pid:\[\d{1,20}\]$/;
const START_TIME = /^(0|[1-9]\d{0,19})$/;

const CONTEXT_FIELDS = ["projectId", "sessionId", "reviewRoundId"];
const PROC_FIELDS = ["pid", "startTime"];
const MEMBER_FIELDS = ["role", "pid", "startTime"];
const WRAPPER_EXIT_FIELDS = ["reaped", "code", "signal"];
const QUERY_FIELDS = ["generationSequence", "finalCaptureVersion"];
const STORE_FIELDS = ["format", "context", "highestGeneration", "activeGeneration", "receipts"];
const BODY_FIELDS = [
  "format",
  "projectId",
  "sessionId",
  "reviewRoundId",
  "generationSequence",
  "finalCaptureVersion",
  "bootId",
  "pidNs",
  "sinceTicks",
  "outer",
  "init",
  "members",
  "wrapperExit",
  "provedMembersExited",
  "namespaceScanEmpty",
  "provedAtBootNs",
  "stopKind",
];
const BODY_FIELDS_WITH_DIGEST = [...BODY_FIELDS, "stopEvidenceVersion"];
const RETIREMENT_REQUEST_FIELDS = [
  "format",
  "projectId",
  "sessionId",
  "reviewRoundId",
  "generationSequence",
  "bootId",
  "pidNs",
  "sinceTicks",
  "outer",
  "init",
  "retirementKind",
];
const QUIESCENCE_OBSERVATION_FIELDS = [
  "projectId",
  "sessionId",
  "reviewRoundId",
  "generationSequence",
  "bootId",
  "pidNs",
  "sinceTicks",
  "outer",
  "init",
  "members",
  "wrapperExit",
  "provedMembersExited",
  "namespaceScanEmpty",
  "provedAtBootNs",
  "quiescenceKind",
];
const RETIREMENT_BODY_FIELDS = [
  "format",
  "projectId",
  "sessionId",
  "reviewRoundId",
  "generationSequence",
  "bootId",
  "pidNs",
  "sinceTicks",
  "outer",
  "init",
  "retirementKind",
  "members",
  "wrapperExit",
  "provedMembersExited",
  "namespaceScanEmpty",
  "provedAtBootNs",
  "quiescenceKind",
];

function ownData(value, names, code = "STOP_RECEIPT_INPUT", optionalNames = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) {
    throw new StrictStopReceiptError(code, "expected plain data object");
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new StrictStopReceiptError(code, "unexpected object prototype");
  }
  const keys = Reflect.ownKeys(value);
  const allowed = optionalNames.length && keys.length === names.length + optionalNames.length
    ? [...names, ...optionalNames]
    : names;
  const allowedSet = new Set(allowed);
  if (keys.length !== allowed.length || keys.some(k => !allowedSet.has(k))) {
    throw new StrictStopReceiptError(code, "unexpected object keys");
  }
  const out = {};
  for (const name of allowed) {
    const desc = Object.getOwnPropertyDescriptor(value, name);
    if (!desc || !desc.enumerable || !("value" in desc)) {
      throw new StrictStopReceiptError(code, `missing or accessor property: ${name}`);
    }
    out[name] = desc.value;
  }
  return out;
}

function ownList(value, min, max, code = "STOP_RECEIPT_INPUT") {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new StrictStopReceiptError(code, "expected plain array");
  }
  if (value.length < min || value.length > max) {
    throw new StrictStopReceiptError(code, "array length out of bounds");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) {
    throw new StrictStopReceiptError(code, "sparse array or unexpected array properties");
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!desc || !desc.enumerable || !("value" in desc)) {
      throw new StrictStopReceiptError(code, `invalid array element at index ${i}`);
    }
    out.push(desc.value);
  }
  return out;
}

function safeInt(value, min, max, code = "STOP_RECEIPT_INPUT") {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    throw new StrictStopReceiptError(code, "invalid integer value");
  }
  return value;
}

const MAX_SAFE_BOOT_NS_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_PROVED_AT_BOOT_NS_BIGINT = 9223372036854775807n; // 2^63 - 1 (signed Linux clock_gettime_ns range)
const CANONICAL_LARGE_BOOT_NS = /^[1-9]\d{15,18}$/;

function parseProvedAtBootNs(value, code = "STOP_RECEIPT_INPUT") {
  if (typeof value === "number") {
    return safeInt(value, 0, Number.MAX_SAFE_INTEGER, code);
  }
  if (typeof value === "string") {
    if (!CANONICAL_LARGE_BOOT_NS.test(value)) {
      throw new StrictStopReceiptError(code, "invalid provedAtBootNs");
    }
    const parsed = BigInt(value);
    if (parsed <= MAX_SAFE_BOOT_NS_BIGINT || parsed > MAX_PROVED_AT_BOOT_NS_BIGINT) {
      throw new StrictStopReceiptError(code, "provedAtBootNs out of range");
    }
    return value;
  }
  throw new StrictStopReceiptError(code, "invalid provedAtBootNs");
}

function requirePattern(value, pattern, code, label) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new StrictStopReceiptError(code, `invalid ${label}`);
  }
  return value;
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze(value[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function parseContext(value, code = "STOP_RECEIPT_INPUT") {
  const raw = ownData(value, CONTEXT_FIELDS, code);
  return Object.freeze({
    projectId: requirePattern(raw.projectId, ID, code, "projectId"),
    sessionId: requirePattern(raw.sessionId, ID, code, "sessionId"),
    reviewRoundId: requirePattern(raw.reviewRoundId, ID, code, "reviewRoundId"),
  });
}

function sameContext(a, b) {
  return a.projectId === b.projectId && a.sessionId === b.sessionId && a.reviewRoundId === b.reviewRoundId;
}

function parseProcIdentity(value, label, code = "STOP_RECEIPT_INPUT") {
  const raw = ownData(value, PROC_FIELDS, code);
  return {
    pid: safeInt(raw.pid, 1, MAX_PID, code),
    startTime: requirePattern(raw.startTime, START_TIME, code, `${label}.startTime`),
  };
}

function parseGenerationIdentity(raw, code = "STOP_RECEIPT_INPUT") {
  return {
    projectId: requirePattern(raw.projectId, ID, code, "projectId"),
    sessionId: requirePattern(raw.sessionId, ID, code, "sessionId"),
    reviewRoundId: requirePattern(raw.reviewRoundId, ID, code, "reviewRoundId"),
    generationSequence: safeInt(raw.generationSequence, 1, MAX_GENERATION, code),
    bootId: requirePattern(raw.bootId, BOOT_ID, code, "bootId"),
    pidNs: requirePattern(raw.pidNs, PID_NS, code, "pidNs"),
    sinceTicks: safeInt(raw.sinceTicks, 0, Number.MAX_SAFE_INTEGER, code),
    outer: parseProcIdentity(raw.outer, "outer", code),
    init: parseProcIdentity(raw.init, "init", code),
  };
}

function sameGenerationIdentity(a, b) {
  return sameContext(a, b)
    && a.generationSequence === b.generationSequence
    && a.bootId === b.bootId
    && a.pidNs === b.pidNs
    && a.sinceTicks === b.sinceTicks
    && a.outer.pid === b.outer.pid
    && a.outer.startTime === b.outer.startTime
    && a.init.pid === b.init.pid
    && a.init.startTime === b.init.startTime;
}

function parseExitProof(raw, init, code = "STOP_RECEIPT_INPUT") {
  const rawMembers = ownList(raw.members, 2, MAX_STOP_MEMBERS, code);
  const members = [];
  const memberRoles = new Set();
  const seenProcs = new Set();
  let initMember = null;
  for (const entry of rawMembers) {
    const m = ownData(entry, MEMBER_FIELDS, code);
    const role = requirePattern(m.role, ID, code, "member.role");
    if (memberRoles.has(role)) {
      throw new StrictStopReceiptError(code, `duplicate member role: ${role}`);
    }
    memberRoles.add(role);
    const pid = safeInt(m.pid, 1, MAX_PID, code);
    const startTime = requirePattern(m.startTime, START_TIME, code, "member.startTime");
    const procKey = `${pid}:${startTime}`;
    if (seenProcs.has(procKey)) {
      throw new StrictStopReceiptError(code, "duplicate member process identity");
    }
    seenProcs.add(procKey);
    const member = { role, pid, startTime };
    if (role === "init") initMember = member;
    members.push(member);
  }
  if (!initMember || initMember.pid !== init.pid || initMember.startTime !== init.startTime) {
    throw new StrictStopReceiptError(code, "members must include init matching top-level init");
  }
  if (!memberRoles.has("worker")) {
    throw new StrictStopReceiptError(code, "members must include worker");
  }
  members.sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));

  const rawExit = ownData(raw.wrapperExit, WRAPPER_EXIT_FIELDS, code);
  if (rawExit.reaped !== true) {
    throw new StrictStopReceiptError(code, "wrapperExit.reaped must be true");
  }
  let exitCode = null;
  let signal = null;
  if (rawExit.signal === null && rawExit.code !== null) {
    exitCode = safeInt(rawExit.code, 0, 255, code);
  } else if (rawExit.code === null && rawExit.signal !== null) {
    signal = safeInt(rawExit.signal, 1, 64, code);
  } else {
    throw new StrictStopReceiptError(code, "wrapperExit must specify exactly one of code or signal");
  }

  const rawExited = ownList(raw.provedMembersExited, 2, MAX_STOP_MEMBERS, code);
  const provedMembersExited = [];
  const exitedRoles = new Set();
  for (const item of rawExited) {
    const role = requirePattern(item, ID, code, "provedMembersExited role");
    if (exitedRoles.has(role) || !memberRoles.has(role)) {
      throw new StrictStopReceiptError(code, "provedMembersExited must match exact members set");
    }
    exitedRoles.add(role);
    provedMembersExited.push(role);
  }
  if (exitedRoles.size !== memberRoles.size) {
    throw new StrictStopReceiptError(code, "provedMembersExited missing members");
  }
  provedMembersExited.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (raw.namespaceScanEmpty !== true) {
    throw new StrictStopReceiptError(code, "namespaceScanEmpty must be true");
  }
  const provedAtBootNs = parseProvedAtBootNs(raw.provedAtBootNs, code);

  return {
    members,
    wrapperExit: { reaped: true, code: exitCode, signal },
    provedMembersExited,
    namespaceScanEmpty: true,
    provedAtBootNs,
  };
}

export function parseStrictStopReceipt(value, { requireDigest = false } = {}) {
  const raw = ownData(value, BODY_FIELDS, "STOP_RECEIPT_INPUT", ["stopEvidenceVersion"]);
  const hasDigest = Object.hasOwn(raw, "stopEvidenceVersion");
  if (requireDigest && !hasDigest) {
    throw new StrictStopReceiptError("STOP_RECEIPT_DIGEST", "stopEvidenceVersion is required");
  }

  const format = safeInt(raw.format, STOP_RECEIPT_FORMAT, STOP_RECEIPT_FORMAT, "STOP_RECEIPT_INPUT");
  const identity = parseGenerationIdentity(raw, "STOP_RECEIPT_INPUT");
  const finalCaptureVersion = requirePattern(raw.finalCaptureVersion, DIGEST, "STOP_RECEIPT_INPUT", "finalCaptureVersion");
  const proof = parseExitProof(raw, identity.init, "STOP_RECEIPT_INPUT");
  if (raw.stopKind !== "finalization-graceful" && raw.stopKind !== "finalization-forced") {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "invalid stopKind");
  }

  const body = {
    format,
    projectId: identity.projectId,
    sessionId: identity.sessionId,
    reviewRoundId: identity.reviewRoundId,
    generationSequence: identity.generationSequence,
    finalCaptureVersion,
    bootId: identity.bootId,
    pidNs: identity.pidNs,
    sinceTicks: identity.sinceTicks,
    outer: identity.outer,
    init: identity.init,
    members: proof.members,
    wrapperExit: proof.wrapperExit,
    provedMembersExited: proof.provedMembersExited,
    namespaceScanEmpty: proof.namespaceScanEmpty,
    provedAtBootNs: proof.provedAtBootNs,
    stopKind: raw.stopKind,
  };
  const expectedDigest = createHash("sha256")
    .update(STOP_RECEIPT_DOMAIN + JSON.stringify(body), "utf8")
    .digest("hex");
  if (hasDigest) {
    if (typeof raw.stopEvidenceVersion !== "string" || !DIGEST.test(raw.stopEvidenceVersion) || raw.stopEvidenceVersion !== expectedDigest) {
      throw new StrictStopReceiptError("STOP_RECEIPT_DIGEST", "stopEvidenceVersion mismatch");
    }
  }
  const receipt = { ...body, stopEvidenceVersion: expectedDigest };
  if (Buffer.byteLength(JSON.stringify(receipt), "utf8") > MAX_SINGLE_RECEIPT_BYTES) {
    throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "single stop receipt byte limit exceeded");
  }
  return deepFreeze(receipt);
}

export function parseStrictGenerationRetirement(value, { requireDigest = false } = {}) {
  const raw = ownData(value, RETIREMENT_BODY_FIELDS, "STOP_RECEIPT_INPUT", ["retirementVersion"]);
  const hasDigest = Object.hasOwn(raw, "retirementVersion");
  if (requireDigest && !hasDigest) {
    throw new StrictStopReceiptError("STOP_RECEIPT_DIGEST", "retirementVersion is required");
  }

  const format = safeInt(raw.format, STOP_RECEIPT_FORMAT, STOP_RECEIPT_FORMAT, "STOP_RECEIPT_INPUT");
  const identity = parseGenerationIdentity(raw, "STOP_RECEIPT_INPUT");
  if (!STOP_RETIREMENT_KINDS.includes(raw.retirementKind)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "invalid retirementKind");
  }
  const proof = parseExitProof(raw, identity.init, "STOP_RECEIPT_INPUT");
  if (!STOP_QUIESCENCE_KINDS.includes(raw.quiescenceKind)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "invalid quiescenceKind");
  }

  const body = {
    format,
    projectId: identity.projectId,
    sessionId: identity.sessionId,
    reviewRoundId: identity.reviewRoundId,
    generationSequence: identity.generationSequence,
    bootId: identity.bootId,
    pidNs: identity.pidNs,
    sinceTicks: identity.sinceTicks,
    outer: identity.outer,
    init: identity.init,
    retirementKind: raw.retirementKind,
    members: proof.members,
    wrapperExit: proof.wrapperExit,
    provedMembersExited: proof.provedMembersExited,
    namespaceScanEmpty: proof.namespaceScanEmpty,
    provedAtBootNs: proof.provedAtBootNs,
    quiescenceKind: raw.quiescenceKind,
  };
  const expectedDigest = createHash("sha256")
    .update(STOP_RETIREMENT_DOMAIN + JSON.stringify(body), "utf8")
    .digest("hex");
  if (hasDigest) {
    if (typeof raw.retirementVersion !== "string" || !DIGEST.test(raw.retirementVersion) || raw.retirementVersion !== expectedDigest) {
      throw new StrictStopReceiptError("STOP_RECEIPT_DIGEST", "retirementVersion mismatch");
    }
  }
  const tombstone = { ...body, retirementVersion: expectedDigest };
  if (Buffer.byteLength(JSON.stringify(tombstone), "utf8") > MAX_SINGLE_RETIREMENT_BYTES) {
    throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "single generation retirement byte limit exceeded");
  }
  return deepFreeze(tombstone);
}

function parseRetirementRequest(value) {
  const raw = ownData(value, RETIREMENT_REQUEST_FIELDS, "STOP_RECEIPT_INPUT");
  const format = safeInt(raw.format, STOP_RECEIPT_FORMAT, STOP_RECEIPT_FORMAT, "STOP_RECEIPT_INPUT");
  const identity = parseGenerationIdentity(raw, "STOP_RECEIPT_INPUT");
  if (!STOP_RETIREMENT_KINDS.includes(raw.retirementKind)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "invalid retirementKind");
  }
  return {
    format,
    ...identity,
    retirementKind: raw.retirementKind,
  };
}

function parseQuiescenceObservation(value, req) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "expected plain quiescence observation object");
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "unexpected quiescence observation prototype");
  }
  if (Object.hasOwn(value, "then") || typeof value.then === "function") {
    throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "quiescence observation must be synchronous");
  }
  const raw = ownData(value, QUIESCENCE_OBSERVATION_FIELDS, "STOP_RECEIPT_QUIESCENCE");
  const identity = parseGenerationIdentity(raw, "STOP_RECEIPT_QUIESCENCE");
  if (!sameGenerationIdentity(identity, req)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "quiescence observation identity mismatch");
  }
  const proof = parseExitProof(raw, identity.init, "STOP_RECEIPT_QUIESCENCE");
  if (!STOP_QUIESCENCE_KINDS.includes(raw.quiescenceKind)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "invalid quiescenceKind");
  }
  return {
    ...identity,
    ...proof,
    quiescenceKind: raw.quiescenceKind,
  };
}

function parseStoreRecord(value) {
  const current = value && typeof value === "object" && !types.isProxy(value)
    && Object.getOwnPropertyDescriptor(value, "format")?.value === STOP_RECEIPT_STORE_FORMAT;
  const raw = current
    ? ownData(value, [...STORE_FIELDS, "enrollmentNonce", "retiredGenerations"])
    : ownData(value, STORE_FIELDS, "STOP_RECEIPT_INPUT", ["retiredGenerations"]);
  const format = safeInt(raw.format, 1, STOP_RECEIPT_STORE_FORMAT, "STOP_RECEIPT_INPUT");
  const enrollment = current
    ? { enrollmentNonce: requirePattern(raw.enrollmentNonce, DIGEST, "STOP_RECEIPT_INPUT", "enrollmentNonce") }
    : {};
  const context = parseContext(raw.context, "STOP_RECEIPT_INPUT");
  const highestGeneration = safeInt(raw.highestGeneration, 0, MAX_GENERATION, "STOP_RECEIPT_INPUT");
  let activeGeneration = null;
  if (raw.activeGeneration !== null) {
    activeGeneration = safeInt(raw.activeGeneration, 1, MAX_GENERATION, "STOP_RECEIPT_INPUT");
    if (activeGeneration !== highestGeneration) {
      throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "activeGeneration must equal highestGeneration");
    }
  }
  const rawReceipts = ownList(raw.receipts, 0, MAX_STOP_RECEIPTS, "STOP_RECEIPT_INPUT");
  const rawRetired = Object.hasOwn(raw, "retiredGenerations")
    ? ownList(raw.retiredGenerations, 0, MAX_RETIRED_GENERATIONS, "STOP_RECEIPT_INPUT")
    : [];

  const seen = new Set();
  const receipts = [];
  let prevReceiptSeq = 0;
  for (const item of rawReceipts) {
    const parsed = parseStrictStopReceipt(item, { requireDigest: true });
    if (!sameContext(parsed, context)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stored receipt context mismatch");
    }
    const seq = parsed.generationSequence;
    if (seq < 1 || seq > highestGeneration || seq === activeGeneration || seq <= prevReceiptSeq || seen.has(seq)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "stored receipt generation sequence invalid");
    }
    prevReceiptSeq = seq;
    seen.add(seq);
    receipts.push(parsed);
  }

  const retiredGenerations = [];
  let prevRetiredSeq = 0;
  for (const item of rawRetired) {
    const parsed = parseStrictGenerationRetirement(item, { requireDigest: true });
    if (!sameContext(parsed, context)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stored retirement context mismatch");
    }
    const seq = parsed.generationSequence;
    if (seq < 1 || seq > highestGeneration || seq === activeGeneration || seq <= prevRetiredSeq || seen.has(seq)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "stored retirement generation sequence invalid");
    }
    prevRetiredSeq = seq;
    seen.add(seq);
    retiredGenerations.push(parsed);
  }

  const expectedClosed = activeGeneration === null ? highestGeneration : highestGeneration - 1;
  if (seen.size !== expectedClosed) {
    throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "non-contiguous generation history");
  }

  return deepFreeze({
    format,
    ...enrollment,
    context,
    highestGeneration,
    activeGeneration,
    receipts,
    retiredGenerations,
  });
}

function createStoreOps(file, expected) {
  function assertContext(record) {
    if (!sameContext(record.context, expected)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stop evidence context mismatch");
    }
  }

  function readUnlockedAndVerify() {
    const record = file.readUnlocked();
    assertContext(record);
    return record;
  }

  function replaceChecked(nextRecord) {
    if (Buffer.byteLength(JSON.stringify(nextRecord) + "\n", "utf8") > MAX_STOP_RECEIPT_BYTES) {
      throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "stop evidence byte limit exceeded");
    }
    file.replace(nextRecord);
  }

  return { assertContext, readUnlockedAndVerify, replaceChecked };
}

// Under the stop lock: make `seq` the active generation, or throw.
function activateGeneration(record, seq, replaceChecked) {
  if (record.activeGeneration !== null || seq !== record.highestGeneration + 1) {
    throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "invalid generation registration");
  }
  if (record.receipts.length >= MAX_STOP_RECEIPTS || record.retiredGenerations.length >= MAX_RETIRED_GENERATIONS) {
    throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "maximum stop receipts or retired generations reached");
  }
  const closedTemplate = {
    ...record,
    highestGeneration: seq,
    activeGeneration: null,
  };
  const worstCaseEntryBytes = 1 + Math.max(MAX_SINGLE_RECEIPT_BYTES, MAX_SINGLE_RETIREMENT_BYTES);
  if (Buffer.byteLength(JSON.stringify(closedTemplate) + "\n", "utf8") + worstCaseEntryBytes > MAX_STOP_RECEIPT_BYTES) {
    throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "insufficient stop evidence byte budget");
  }
  replaceChecked({ ...closedTemplate, activeGeneration: seq });
}

function createHandle(file, expected) {
  const { assertContext, readUnlockedAndVerify, replaceChecked } = createStoreOps(file, expected);

  return Object.freeze({
    registerGeneration(generationSequence) {
      const seq = safeInt(generationSequence, 1, MAX_GENERATION, "STOP_RECEIPT_GENERATION");
      const release = file.acquireLock();
      try {
        const record = file.read();
        assertContext(record);
        if (record.activeGeneration === seq && record.highestGeneration === seq) {
          return Object.freeze({ generationSequence: seq, active: true });
        }
        activateGeneration(record, seq, replaceChecked);
        return Object.freeze({ generationSequence: seq, active: true });
      } finally {
        release();
      }
    },

    recordStopReceipt(input) {
      const receipt = parseStrictStopReceipt(input);
      if (!sameContext(receipt, expected)) {
        throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stop receipt context mismatch");
      }
      const release = file.acquireLock();
      try {
        const record = file.read();
        assertContext(record);
        const existing = record.receipts.find(item => item.generationSequence === receipt.generationSequence);
        if (existing) {
          if (JSON.stringify(existing) === JSON.stringify(receipt)) {
            return existing;
          }
          throw new StrictStopReceiptError("STOP_RECEIPT_CONFLICT", "conflicting stop receipt for generation");
        }
        if (record.retiredGenerations.some(item => item.generationSequence === receipt.generationSequence)) {
          throw new StrictStopReceiptError("STOP_RECEIPT_CONFLICT", "generation is already retired");
        }
        if (record.activeGeneration !== receipt.generationSequence || record.highestGeneration !== receipt.generationSequence) {
          throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "generation is not active");
        }
        if (record.receipts.length >= MAX_STOP_RECEIPTS) {
          throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "stop receipt limit reached");
        }
        replaceChecked({
          ...record,
          activeGeneration: null,
          receipts: [...record.receipts, receipt],
        });
        return receipt;
      } finally {
        release();
      }
    },

    /** Returns null if any generation was active or not latest in the verified
     * unlocked snapshot, or if mid-read replacement is detected via .stop-lock
     * or inode change (does not exclude writes occurring after this call returns).
     */
    readFinalizationReceipt(query) {
      try {
        const q = ownData(query, QUERY_FIELDS, "STOP_RECEIPT_INPUT", ["expectedInstanceId"]);
        const generationSequence = safeInt(q.generationSequence, 1, MAX_GENERATION, "STOP_RECEIPT_INPUT");
        const finalCaptureVersion = requirePattern(q.finalCaptureVersion, DIGEST, "STOP_RECEIPT_INPUT", "finalCaptureVersion");
        const record = readUnlockedAndVerify();
        // Reconciliation pins the enrollment and receipt in one snapshot.
        // Two separate reads could observe two stores for the same context.
        if (Object.hasOwn(q, "expectedInstanceId") &&
            (!Object.hasOwn(record, "enrollmentNonce") ||
             stopStoreInstanceId(record, record.enrollmentNonce) !== q.expectedInstanceId)) return null;
        if (record.activeGeneration !== null) return null;
        if (record.highestGeneration === 0 || generationSequence !== record.highestGeneration) return null;
        if (record.retiredGenerations.some(item => item.generationSequence === record.highestGeneration)) return null;
        const receipt = record.receipts[record.receipts.length - 1];
        if (!receipt || receipt.generationSequence !== generationSequence || receipt.finalCaptureVersion !== finalCaptureVersion) {
          return null;
        }
        return deepFreeze({
          projectId: expected.projectId,
          sessionId: expected.sessionId,
          reviewRoundId: expected.reviewRoundId,
          generationSequence: receipt.generationSequence,
          finalCaptureVersion: receipt.finalCaptureVersion,
          stopEvidenceVersion: receipt.stopEvidenceVersion,
          receipt,
        });
      } catch {
        return null;
      }
    },

    /** Returns null if any generation was active or not latest in the verified
     * unlocked snapshot, or if mid-read replacement is detected via .stop-lock
     * or inode change (does not exclude writes occurring after this call returns).
     */
    readLatestFinalizationEvidence(finalCaptureVersion) {
      try {
        if (typeof finalCaptureVersion !== "string" || !DIGEST.test(finalCaptureVersion)) {
          return null;
        }
        const record = readUnlockedAndVerify();
        if (record.activeGeneration !== null || record.highestGeneration === 0) return null;
        if (record.retiredGenerations.some(item => item.generationSequence === record.highestGeneration)) return null;
        const latest = record.receipts[record.receipts.length - 1];
        if (!latest || latest.generationSequence !== record.highestGeneration || latest.finalCaptureVersion !== finalCaptureVersion) {
          return null;
        }
        return Object.freeze({
          finalCaptureVersion: latest.finalCaptureVersion,
          stopEvidenceVersion: latest.stopEvidenceVersion,
        });
      } catch {
        return null;
      }
    },

    /** Read-only instance identity (enrollmentNonce + instanceId).
     * Uses unlocked snapshot verification (.stop-lock, fsync, inode stability,
     * context match); throws on held lock, context mismatch, or corrupt file.
     */
    readInstanceIdentity() {
      const record = readUnlockedAndVerify();
      if (!Object.hasOwn(record, "enrollmentNonce")) {
        return Object.freeze({ enrollmentNonce: null, instanceId: null });
      }
      return Object.freeze({
        enrollmentNonce: record.enrollmentNonce,
        instanceId: stopStoreInstanceId(record, record.enrollmentNonce),
      });
    },
  });
}

export function createStrictStopReceiptStore(directory, expectedContext, storageOperations) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const enrollmentNonce = randomBytes(32).toString("hex");
  const file = stopReceiptFile(directory, parseStoreRecord, storageOperations);
  file.createDirectory();
  const release = file.acquireLock();
  try {
    file.replace({
      format: STOP_RECEIPT_STORE_FORMAT,
      enrollmentNonce,
      context: expected,
      highestGeneration: 0,
      activeGeneration: null,
      receipts: [],
      retiredGenerations: [],
    });
  } finally {
    release();
  }
  return createHandle(file, expected);
}

/** For a fresh launcher: claim the generation after the stored highest one, in one
 * locked step. null, with nothing written, if any generation is active, even the one
 * the caller expects, or if this isn't the pinned store. Unlike registerGeneration()
 * it never accepts an earlier registration. A refused launch that never got here
 * leaves no gap. */
export function claimNextStopGeneration(directory, expectedContext, instanceId) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const file = stopReceiptFile(directory, parseStoreRecord);
  const { assertContext, replaceChecked } = createStoreOps(file, expected);
  const release = file.acquireLock();
  try {
    const record = file.read();
    assertContext(record);
    if (!Object.hasOwn(record, "enrollmentNonce") || stopStoreInstanceId(record, record.enrollmentNonce) !== instanceId ||
        record.activeGeneration !== null) return null;
    const seq = safeInt(record.highestGeneration + 1, 1, MAX_GENERATION, "STOP_RECEIPT_GENERATION");
    activateGeneration(record, seq, replaceChecked);
    return seq;
  } finally {
    release();
  }
}

// Keep the enrollment check and write-ahead publication under the same
// stop lock. Never reconstruct a request after a receipt or retirement.
export function withActiveStopGeneration(directory, expectedContext, instanceId, generationSequence, publish) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const sequence = safeInt(generationSequence, 1, MAX_GENERATION, "STOP_RECEIPT_GENERATION");
  const file = stopReceiptFile(directory, parseStoreRecord);
  const release = file.acquireLock();
  try {
    const record = file.read();
    if (!sameContext(record.context, expected) || !Object.hasOwn(record, "enrollmentNonce") ||
        stopStoreInstanceId(record, record.enrollmentNonce) !== instanceId ||
        record.activeGeneration !== sequence || record.highestGeneration !== sequence) return false;
    return publish() === true;
  } finally {
    release();
  }
}

export function openStrictStopReceiptStore(directory, expectedContext, storageOperations) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const file = stopReceiptFile(directory, parseStoreRecord, storageOperations);
  const record = file.readUnlocked();
  if (!sameContext(record.context, expected)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stop evidence context mismatch");
  }
  return createHandle(file, expected);
}

/** Opens the host-only capability for retiring an active non-finalizing generation.
 * Security & compatibility boundaries:
 * - The store cannot verify that a request's bootId/pidNs/outer/init is the namespace
 *   that owned generation N; binding rests entirely on the private host-owned
 *   readQuiescence reader (echoing the key without real namespace checks would retire
 *   under a fabricated bootId; receipts share this trust boundary).
 * - One-way v1 compatibility: v1 store files without retiredGenerations reopen cleanly
 *   here, whereas files written with retiredGenerations fail closed on older #337/#339
 *   readers under format: 1.
 * - retirementKind is caller-chosen informational metadata sealed in retirementVersion
 *   and never acts as quiescence proof or restart authority.
 * - `pin` is the host's own pin of the store, if it has one. Once passed, it must match,
 *   even if it is undefined.
 */
export function openStrictStopReceiptRetirement(directory, expectedContext, options, ...pin) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const rawOptions = ownData(options, ["readQuiescence"], "STOP_RECEIPT_INPUT", ["storageOperations"]);
  if (typeof rawOptions.readQuiescence !== "function") {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "readQuiescence must be a function");
  }
  const file = stopReceiptFile(directory, parseStoreRecord, rawOptions.storageOperations);
  const { assertContext, replaceChecked } = createStoreOps(file, expected);
  const initialRecord = file.readUnlocked();
  assertContext(initialRecord);

  let inQuiescenceRead = false;

  return Object.freeze({
    retireGeneration(request) {
      if (inQuiescenceRead) {
        throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "re-entrant retireGeneration during readQuiescence");
      }
      const req = parseRetirementRequest(request);
      if (!sameContext(req, expected)) {
        throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "retirement request context mismatch");
      }
      const release = file.acquireLock();
      try {
        const record = file.read();
        assertContext(record);
        if (pin.length && (!Object.hasOwn(record, "enrollmentNonce") ||
            stopStoreInstanceId(record, record.enrollmentNonce) !== pin[0])) {
          throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "not the pinned stop store");
        }
        if (record.receipts.some(item => item.generationSequence === req.generationSequence)) {
          throw new StrictStopReceiptError("STOP_RECEIPT_CONFLICT", "generation is already finalized");
        }
        const existing = record.retiredGenerations.find(item => item.generationSequence === req.generationSequence);
        if (existing) {
          if (
            existing.format === req.format
            && sameGenerationIdentity(existing, req)
            && existing.retirementKind === req.retirementKind
          ) {
            return Object.freeze({
              generationSequence: existing.generationSequence,
              retired: true,
              retirementKind: existing.retirementKind,
              retirementVersion: existing.retirementVersion,
            });
          }
          throw new StrictStopReceiptError("STOP_RECEIPT_CONFLICT", "conflicting retirement for generation");
        }
        if (record.activeGeneration !== req.generationSequence || record.highestGeneration !== req.generationSequence) {
          throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "generation is not active");
        }
        if (record.retiredGenerations.length >= MAX_RETIRED_GENERATIONS) {
          throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "maximum retired generations reached");
        }

        const quiescenceKey = deepFreeze({
          projectId: req.projectId,
          sessionId: req.sessionId,
          reviewRoundId: req.reviewRoundId,
          generationSequence: req.generationSequence,
          bootId: req.bootId,
          pidNs: req.pidNs,
          sinceTicks: req.sinceTicks,
          outer: { pid: req.outer.pid, startTime: req.outer.startTime },
          init: { pid: req.init.pid, startTime: req.init.startTime },
        });

        let rawObs;
        inQuiescenceRead = true;
        try {
          rawObs = rawOptions.readQuiescence(quiescenceKey);
        } catch (error) {
          if (error instanceof StrictStopReceiptError && error.code === "STOP_RECEIPT_QUIESCENCE") {
            throw error;
          }
          throw new StrictStopReceiptError("STOP_RECEIPT_QUIESCENCE", "readQuiescence failed");
        } finally {
          inQuiescenceRead = false;
        }

        const obs = parseQuiescenceObservation(rawObs, req);
        const tombstone = parseStrictGenerationRetirement({
          format: req.format,
          ...obs,
          retirementKind: req.retirementKind,
        });

        replaceChecked({
          ...record,
          activeGeneration: null,
          retiredGenerations: [...record.retiredGenerations, tombstone],
        });

        return Object.freeze({
          generationSequence: tombstone.generationSequence,
          retired: true,
          retirementKind: tombstone.retirementKind,
          retirementVersion: tombstone.retirementVersion,
        });
      } finally {
        release();
      }
    },
  });
}
