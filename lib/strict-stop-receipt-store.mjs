// Unwired offline candidate host-private store for finalization-only supervisor stop evidence.
// No authentication, runtime IPC, command-channel wiring, or restart authorization.
// Outside-host writers cooperate through .stop-lock; never remove a leftover lock
// automatically. The unkeyed SHA-256 stopEvidenceVersion detects corruption or drift only,
// not forgery by a writer able to modify the host-private directory. Strict remains unverified.
import { createHash } from "node:crypto";
import { types } from "node:util";
import { MAX_STOP_RECEIPT_BYTES, requireLinux, stopReceiptFile } from "./strict-authority-file.mjs";

export class StrictStopReceiptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StrictStopReceiptError";
    this.code = code;
  }
}

export const STOP_RECEIPT_FORMAT = 1;
export const STOP_RECEIPT_DOMAIN = "skel/strict-stop-receipt/v1\0";
export const MAX_STOP_RECEIPTS = 1024;
export const MAX_STOP_MEMBERS = 64;
export const MAX_SINGLE_RECEIPT_BYTES = 40 * 1024;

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
  if (keys.length !== allowed.length) {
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

function parseProcIdentity(value, label) {
  const raw = ownData(value, PROC_FIELDS, "STOP_RECEIPT_INPUT");
  return {
    pid: safeInt(raw.pid, 1, MAX_PID, "STOP_RECEIPT_INPUT"),
    startTime: requirePattern(raw.startTime, START_TIME, "STOP_RECEIPT_INPUT", `${label}.startTime`),
  };
}

export function parseStrictStopReceipt(value, { requireDigest = false } = {}) {
  const raw = ownData(
    value,
    requireDigest ? BODY_FIELDS_WITH_DIGEST : BODY_FIELDS,
    "STOP_RECEIPT_INPUT",
    requireDigest ? [] : ["stopEvidenceVersion"],
  );
  const hasDigest = Object.hasOwn(raw, "stopEvidenceVersion");

  const format = safeInt(raw.format, STOP_RECEIPT_FORMAT, STOP_RECEIPT_FORMAT, "STOP_RECEIPT_INPUT");
  const projectId = requirePattern(raw.projectId, ID, "STOP_RECEIPT_INPUT", "projectId");
  const sessionId = requirePattern(raw.sessionId, ID, "STOP_RECEIPT_INPUT", "sessionId");
  const reviewRoundId = requirePattern(raw.reviewRoundId, ID, "STOP_RECEIPT_INPUT", "reviewRoundId");
  const generationSequence = safeInt(raw.generationSequence, 1, MAX_GENERATION, "STOP_RECEIPT_INPUT");
  const finalCaptureVersion = requirePattern(raw.finalCaptureVersion, DIGEST, "STOP_RECEIPT_INPUT", "finalCaptureVersion");
  const bootId = requirePattern(raw.bootId, BOOT_ID, "STOP_RECEIPT_INPUT", "bootId");
  const pidNs = requirePattern(raw.pidNs, PID_NS, "STOP_RECEIPT_INPUT", "pidNs");
  const sinceTicks = safeInt(raw.sinceTicks, 0, Number.MAX_SAFE_INTEGER, "STOP_RECEIPT_INPUT");
  const outer = parseProcIdentity(raw.outer, "outer");
  const init = parseProcIdentity(raw.init, "init");

  const rawMembers = ownList(raw.members, 2, MAX_STOP_MEMBERS, "STOP_RECEIPT_INPUT");
  const members = [];
  const memberRoles = new Set();
  const seenProcs = new Set();
  let initMember = null;
  for (const entry of rawMembers) {
    const m = ownData(entry, MEMBER_FIELDS, "STOP_RECEIPT_INPUT");
    const role = requirePattern(m.role, ID, "STOP_RECEIPT_INPUT", "member.role");
    if (memberRoles.has(role)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", `duplicate member role: ${role}`);
    }
    memberRoles.add(role);
    const pid = safeInt(m.pid, 1, MAX_PID, "STOP_RECEIPT_INPUT");
    const startTime = requirePattern(m.startTime, START_TIME, "STOP_RECEIPT_INPUT", "member.startTime");
    const procKey = `${pid}:${startTime}`;
    if (seenProcs.has(procKey)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "duplicate member process identity");
    }
    seenProcs.add(procKey);
    const member = { role, pid, startTime };
    if (role === "init") initMember = member;
    members.push(member);
  }
  if (!initMember || initMember.pid !== init.pid || initMember.startTime !== init.startTime) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "members must include init matching top-level init");
  }
  if (!memberRoles.has("worker")) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "members must include worker");
  }
  members.sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));

  const rawExit = ownData(raw.wrapperExit, WRAPPER_EXIT_FIELDS, "STOP_RECEIPT_INPUT");
  if (rawExit.reaped !== true) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "wrapperExit.reaped must be true");
  }
  let code = null;
  let signal = null;
  if (rawExit.signal === null && rawExit.code !== null) {
    code = safeInt(rawExit.code, 0, 255, "STOP_RECEIPT_INPUT");
  } else if (rawExit.code === null && rawExit.signal !== null) {
    signal = safeInt(rawExit.signal, 1, 64, "STOP_RECEIPT_INPUT");
  } else {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "wrapperExit must specify exactly one of code or signal");
  }

  const rawExited = ownList(raw.provedMembersExited, 2, MAX_STOP_MEMBERS, "STOP_RECEIPT_INPUT");
  const provedMembersExited = [];
  const exitedRoles = new Set();
  for (const item of rawExited) {
    const role = requirePattern(item, ID, "STOP_RECEIPT_INPUT", "provedMembersExited role");
    if (exitedRoles.has(role) || !memberRoles.has(role)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "provedMembersExited must match exact members set");
    }
    exitedRoles.add(role);
    provedMembersExited.push(role);
  }
  if (exitedRoles.size !== memberRoles.size) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "provedMembersExited missing members");
  }
  provedMembersExited.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (raw.namespaceScanEmpty !== true) {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "namespaceScanEmpty must be true");
  }
  const provedAtBootNs = safeInt(raw.provedAtBootNs, 0, Number.MAX_SAFE_INTEGER, "STOP_RECEIPT_INPUT");
  if (raw.stopKind !== "finalization-graceful" && raw.stopKind !== "finalization-forced") {
    throw new StrictStopReceiptError("STOP_RECEIPT_INPUT", "invalid stopKind");
  }

  const body = {
    format,
    projectId,
    sessionId,
    reviewRoundId,
    generationSequence,
    finalCaptureVersion,
    bootId,
    pidNs,
    sinceTicks,
    outer,
    init,
    members,
    wrapperExit: { reaped: true, code, signal },
    provedMembersExited,
    namespaceScanEmpty: true,
    provedAtBootNs,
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

function parseStoreRecord(value) {
  const raw = ownData(value, STORE_FIELDS, "STOP_RECEIPT_INPUT");
  const format = safeInt(raw.format, STOP_RECEIPT_FORMAT, STOP_RECEIPT_FORMAT, "STOP_RECEIPT_INPUT");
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
  const expectedReceiptCount = activeGeneration === null ? highestGeneration : highestGeneration - 1;
  if (rawReceipts.length !== expectedReceiptCount) {
    throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "non-contiguous stop receipt count");
  }
  const receipts = [];
  const seenCaptures = new Set();
  for (let i = 0; i < rawReceipts.length; i++) {
    const parsed = parseStrictStopReceipt(rawReceipts[i], { requireDigest: true });
    if (!sameContext(parsed, context)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stored receipt context mismatch");
    }
    if (parsed.generationSequence !== i + 1) {
      throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "stored receipt generation sequence must be contiguous");
    }
    if (seenCaptures.has(parsed.finalCaptureVersion)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_CONFLICT", "duplicate finalCaptureVersion in stored receipts");
    }
    seenCaptures.add(parsed.finalCaptureVersion);
    receipts.push(parsed);
  }
  return deepFreeze({
    format,
    context,
    highestGeneration,
    activeGeneration,
    receipts,
  });
}

function createHandle(file, expected) {
  function assertContext(record) {
    if (!sameContext(record.context, expected)) {
      throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stop evidence context mismatch");
    }
  }

  function readUnlockedAndVerify() {
    file.assertUnlocked();
    const record = file.read();
    file.assertUnlocked();
    assertContext(record);
    return record;
  }

  function replaceChecked(nextRecord) {
    if (Buffer.byteLength(JSON.stringify(nextRecord) + "\n", "utf8") > MAX_STOP_RECEIPT_BYTES) {
      throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "stop evidence byte limit exceeded");
    }
    file.replace(nextRecord);
  }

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
        if (record.activeGeneration !== null || seq !== record.highestGeneration + 1) {
          throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "invalid generation registration");
        }
        if (record.receipts.length >= MAX_STOP_RECEIPTS) {
          throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "maximum stop receipts reached");
        }
        const nextRecord = {
          format: record.format,
          context: record.context,
          highestGeneration: seq,
          activeGeneration: seq,
          receipts: record.receipts,
        };
        if (Buffer.byteLength(JSON.stringify(nextRecord) + "\n", "utf8") + 1 + MAX_SINGLE_RECEIPT_BYTES > MAX_STOP_RECEIPT_BYTES) {
          throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "insufficient stop evidence byte budget");
        }
        replaceChecked(nextRecord);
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
        if (record.receipts.some(item => item.finalCaptureVersion === receipt.finalCaptureVersion)) {
          throw new StrictStopReceiptError("STOP_RECEIPT_CONFLICT", "finalCaptureVersion already recorded");
        }
        if (record.activeGeneration !== receipt.generationSequence || record.highestGeneration !== receipt.generationSequence) {
          throw new StrictStopReceiptError("STOP_RECEIPT_GENERATION", "generation is not active");
        }
        if (record.receipts.length >= MAX_STOP_RECEIPTS) {
          throw new StrictStopReceiptError("STOP_RECEIPT_LIMIT", "stop receipt limit reached");
        }
        replaceChecked({
          format: record.format,
          context: record.context,
          highestGeneration: record.highestGeneration,
          activeGeneration: null,
          receipts: [...record.receipts, receipt],
        });
        return receipt;
      } finally {
        release();
      }
    },

    /** Fails closed (returns null) if any generation is active, the store or lock
     * checks fail, or query.generationSequence !== highestGeneration.
     */
    readFinalizationReceipt(query) {
      try {
        const q = ownData(query, QUERY_FIELDS, "STOP_RECEIPT_INPUT");
        const generationSequence = safeInt(q.generationSequence, 1, MAX_GENERATION, "STOP_RECEIPT_INPUT");
        const finalCaptureVersion = requirePattern(q.finalCaptureVersion, DIGEST, "STOP_RECEIPT_INPUT", "finalCaptureVersion");
        const record = readUnlockedAndVerify();
        if (record.activeGeneration !== null) return null;
        if (record.highestGeneration === 0 || generationSequence !== record.highestGeneration) return null;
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

    /** Fails closed (returns null) if any generation is active, the store or lock
     * checks fail, or the latest receipt does not match finalCaptureVersion.
     */
    readLatestFinalizationEvidence(finalCaptureVersion) {
      try {
        if (typeof finalCaptureVersion !== "string" || !DIGEST.test(finalCaptureVersion)) {
          return null;
        }
        const record = readUnlockedAndVerify();
        if (record.activeGeneration !== null || record.highestGeneration === 0) return null;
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
  });
}

export function createStrictStopReceiptStore(directory, expectedContext, storageOperations) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const file = stopReceiptFile(directory, parseStoreRecord, storageOperations);
  file.createDirectory();
  const release = file.acquireLock();
  try {
    file.replace({
      format: STOP_RECEIPT_FORMAT,
      context: expected,
      highestGeneration: 0,
      activeGeneration: null,
      receipts: [],
    });
  } finally {
    release();
  }
  return createHandle(file, expected);
}

export function openStrictStopReceiptStore(directory, expectedContext, storageOperations) {
  requireLinux();
  const expected = parseContext(expectedContext, "STOP_RECEIPT_INPUT");
  const file = stopReceiptFile(directory, parseStoreRecord, storageOperations);
  file.assertUnlocked();
  const record = file.read();
  file.assertUnlocked();
  if (!sameContext(record.context, expected)) {
    throw new StrictStopReceiptError("STOP_RECEIPT_CONTEXT", "stop evidence context mismatch");
  }
  return createHandle(file, expected);
}
