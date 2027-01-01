// Outside host only, read-only, not attached.
// Inspects launcher enrollment and on-disk history facts without creating
// directories, acquiring or removing locks, fsyncing, or repairing storage.
// Mutation stays disabled until host shutdown proof binding the exact
// observed attempt/lease and processes is agreed.
// strictState remains unverified.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as same, types } from "node:util";
import { humanRecordInstanceId } from "./strict-anchor-head.mjs";
import { humanAuthorityFile, requireLinux } from "./strict-authority-file.mjs";
import { openLauncherEnrollment } from "./strict-launcher-enrollment.mjs";

export const RECONCILE_SCHEMA = "strict-launcher-reconcile/v1";
export const RECONCILE_MUTATION_ENABLED = false;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const SELECTION_KEYS = [
  "projectId",
  "sessionId",
  "reviewRoundId",
  "authorityInstanceId",
  "reviewVersion",
  "captureVersion",
  "revision",
  "phase",
];

const OPERATOR_COPY = Object.freeze({
  "incident-fail-closed":
    "Enrollment record or lock state cannot be verified; a healthy write may be in progress. Try the inspection again before treating this as an incident. Do not mutate or delete any files or locks; inspect host storage outside the launcher if it persists.",
  "hold-enrollment-locked":
    "Enrollment lock is present. Do not remove the lock automatically or mutate the record; verify outside the launcher that all writers have stopped before manual reconciliation.",
  "hold-history-locked":
    "A history lock (.authority-lock or .approval-lock) is present; a writer may be in progress. Try the inspection again; do not remove locks, overwrite records, or act.",
  "changed-during-inspection":
    "Enrollment record or lock state changed during inspection. Try the inspection again and do not act. Even two matching reads do not prove shutdown or authorize a write.",
  "observed-absent-enrollment":
    "No enrollment record or lock observed for this project. Factual observation only: confirm no unacknowledged host error is pending before starting a first enrollment through the host enrollment flow.",
  "block-abort-unpinned-history":
    "Abort is blocked: storeParent/history-v1 is present or its absence cannot be verified for an unpinned enrollment, and the enrolling record still blocks new enrollment. Preserve the index and history untouched without adopting, moving, renaming, or deleting them, and seek outside-host recovery.",
  "observed-unpinned-enrollment-absent-history":
    "Unpinned first enrollment with observed absent history-v1. Diagnostic only: mutation is disabled pending agreed host shutdown proof binding this exact attemptId and processes.",
  "diagnostic-successor-unpinned-enrollment":
    "Successor unpinned enrollment with observed absent history-v1. Diagnostic only: savedStop is not the previous ended record, so do not promise rollback to it or mutate automatically.",
  "observed-pinned-enrollment-absent-history":
    "Pinned first enrollment with observed absent history-v1. Diagnostic only: mutation is disabled pending agreed host shutdown proof binding this exact attemptId and processes.",
  "diagnostic-successor-pinned-enrollment":
    "Successor pinned enrollment with observed absent history-v1. Diagnostic only: savedStop is not the previous ended record, so do not promise rollback to it or mutate automatically.",
  "observed-pinned-enrollment-match":
    "Observed pinned enrollment matching the unlocked live authority, project identity, and absent or empty stop-requests-v1. Factual observation only: this read-only check does not prove earlier writes were acknowledged and does not verify mount approval, capture bytes, or predecessor stop receipts. Mutation remains disabled pending agreed host shutdown proof binding this exact attemptId and locked protected-history verification.",
  "diagnostic-pinned-enrollment-mismatch":
    "Pinned enrollment does not cleanly match the on-disk history state. Do not swap keys, overwrite records, or delete locks; inspect outside the launcher.",
  "observed-closed-match":
    "Observed closed enrollment matching the unlocked live authority, project identity, and absent or empty stop-requests-v1. Factual observation only: this read-only check does not prove the last write or lock release was acknowledged and does not verify mount approval, capture bytes, or predecessor stop receipts. Require independent host confirmation and locked protected-history verification before launch.",
  "diagnostic-closed-drift":
    "Closed enrollment does not match the on-disk history or project state. Do not launch or mutate automatically; inspect outside the launcher.",
  "diagnostic-open-lease-unchanged":
    "Open lease matches the unlocked live authority with no revision advance. Diagnostic only: mutation is disabled pending agreed host shutdown proof binding this exact launchId and processes.",
  "diagnostic-open-lease-diverged":
    "Open lease does not match the current unlocked authority state. Do not infer settlement from a newer revision alone or settle to ended without verified durable terminal stopPins and agreed host shutdown proof binding this exact launchId.",
  "observed-ended-revoked-match":
    "Observed ended enrollment matching the unlocked revoked authority and project identity. Diagnostic only: this read-only check does not verify stopPins against retained durable stop evidence, mount approval, or capture bytes. Do not reopen this history; any successor enrollment requires independent verification of durable stop evidence and host acknowledgement.",
  "diagnostic-ended-authority-mismatch":
    "Ended enrollment does not match the observed unlocked revoked authority identity or selection context. Do not start a successor enrollment or mutate automatically; preserve all files untouched and inspect outside the launcher.",
  "diagnostic-ended-mismatch":
    "Ended enrollment does not show a cleanly unlocked revoked authority and matching project identity. Do not reopen, start a successor, or mutate automatically; preserve all files untouched and inspect outside the launcher.",
});

const ACTION_SET = new Set(Object.keys(OPERATOR_COPY));

function fail(code = "evidence-invalid") {
  throw Object.assign(Error(code), { code });
}

function exactPlain(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !types.isProxy(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const prop = Object.getOwnPropertyDescriptor(value, key);
      return prop?.enumerable && Object.hasOwn(prop, "value");
    })
  );
}

function isCanonicalAbsolute(value) {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.includes("\0") &&
    path.resolve(value) === value &&
    Buffer.byteLength(value) < 4096 &&
    Buffer.from(value).toString() === value
  );
}

function isValidSelection(sel) {
  return (
    exactPlain(sel, SELECTION_KEYS) &&
    ID_RE.test(sel.projectId) &&
    ID_RE.test(sel.sessionId) &&
    ID_RE.test(sel.reviewRoundId) &&
    DIGEST_RE.test(sel.authorityInstanceId) &&
    DIGEST_RE.test(sel.reviewVersion) &&
    DIGEST_RE.test(sel.captureVersion) &&
    Number.isSafeInteger(sel.revision) &&
    sel.revision >= 0 &&
    (sel.phase === "skeleton" || sel.phase === "fill")
  );
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

function cloneSelection(sel) {
  if (!sel) return null;
  const out = {};
  for (const key of SELECTION_KEYS) out[key] = sel[key];
  return out;
}

function ascii(value) {
  return JSON.stringify(value).replace(
    /[^ -~]/g,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function inspectProjectIdentity(identity) {
  try {
    const stat = fs.lstatSync(identity.path, { bigint: true });
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      fs.realpathSync.native(identity.path) !== identity.path ||
      stat.dev !== BigInt(identity.dev) ||
      stat.ino !== BigInt(identity.ino)
    ) {
      return "mismatched";
    }
    return "matched";
  } catch (error) {
    return error?.code === "ENOENT" ? "absent" : "unknown";
  }
}

function verifyCanonicalDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      fs.realpathSync.native(dir) !== dir
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function inspectHistoryEntry(storeParent) {
  if (!verifyCanonicalDir(storeParent)) return { storeParentOk: false, historyEntry: "unknown" };
  try {
    // Any entry type at history-v1 (directory, empty directory, file, symlink, FIFO) blocks abort.
    fs.lstatSync(path.join(storeParent, "history-v1"));
    return { storeParentOk: true, historyEntry: "present" };
  } catch (error) {
    return {
      storeParentOk: true,
      historyEntry: error?.code === "ENOENT" ? "absent" : "unknown",
    };
  }
}

function inspectLockEntry(dir, lockName, { exactPrivate = false } = {}) {
  try {
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      fs.realpathSync.native(dir) !== dir ||
      stat.uid !== process.geteuid() ||
      (stat.mode & 0o022) !== 0 ||
      (exactPrivate && (stat.mode & 0o7777) !== 0o700)
    ) {
      return "unknown";
    }
  } catch {
    return "unknown";
  }
  try {
    fs.lstatSync(path.join(dir, lockName));
    return "present";
  } catch (error) {
    return error?.code === "ENOENT" ? "absent" : "unknown";
  }
}

function inspectStopRequests(storeParent, storeParentOk) {
  if (!storeParentOk) return "unknown";
  const dir = path.join(storeParent, "stop-requests-v1");
  try {
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      fs.realpathSync.native(dir) !== dir
    ) {
      return "unknown";
    }
    return fs.readdirSync(dir).length === 0 ? "empty" : "present";
  } catch (error) {
    return error?.code === "ENOENT" ? "absent" : "unknown";
  }
}

function inspectAuthority(authorityDir, authorityLock) {
  if (authorityLock === "present") return { authorityState: "locked", observedSelection: null };
  if (authorityLock === "unknown") return { authorityState: "unreadable", observedSelection: null };
  try {
    const record = humanAuthorityFile(authorityDir).readUnlocked();
    const admissions = record?.current?.admissions;
    if (admissions !== "live" && admissions !== "revoked") {
      return { authorityState: "unreadable", observedSelection: null };
    }
    const state = record?.authority?.state;
    const candidate = {
      projectId: state?.projectId,
      sessionId: state?.sessionId,
      reviewRoundId: state?.reviewRoundId,
      authorityInstanceId: humanRecordInstanceId(record),
      reviewVersion: state?.reviewVersion,
      captureVersion: state?.captureVersion,
      revision: state?.revision,
      phase: state?.phase,
    };
    if (!isValidSelection(candidate)) {
      return { authorityState: "unreadable", observedSelection: null };
    }
    return { authorityState: admissions, observedSelection: candidate };
  } catch {
    return { authorityState: "unreadable", observedSelection: null };
  }
}

function compareSelections(expected, observed) {
  if (!expected || !observed) return "not-checked";
  if (same(expected, observed)) return "exact";
  if (
    observed.authorityInstanceId === expected.authorityInstanceId &&
    observed.projectId === expected.projectId &&
    observed.sessionId === expected.sessionId &&
    observed.revision > expected.revision
  ) {
    return "newer-revision";
  }
  return "mismatched";
}

function classify(facts) {
  const {
    enrollmentStatus,
    enrollmentLock,
    authorityLock,
    mountApprovalLock,
    projectIdentityState,
    historyEntry,
    stopRequests,
    authorityState,
    selectionMatch,
    savedStopPresent,
    hasPinnedSelection,
  } = facts;

  if (enrollmentStatus === "unreadable" || enrollmentLock === "unknown") {
    return { recommendedAction: "incident-fail-closed", abortBlocked: true };
  }
  if (enrollmentLock === "present") {
    return { recommendedAction: "hold-enrollment-locked", abortBlocked: true };
  }
  if (enrollmentStatus === "absent") {
    return { recommendedAction: "observed-absent-enrollment", abortBlocked: false };
  }

  const cleanLiveExact =
    historyEntry === "present" &&
    authorityLock === "absent" &&
    mountApprovalLock === "absent" &&
    authorityState === "live" &&
    selectionMatch === "exact" &&
    (stopRequests === "absent" || stopRequests === "empty") &&
    projectIdentityState === "matched";

  if (enrollmentStatus === "enrolling" && !hasPinnedSelection) {
    if (historyEntry !== "absent") {
      return { recommendedAction: "block-abort-unpinned-history", abortBlocked: true };
    }
    if (savedStopPresent) {
      return { recommendedAction: "diagnostic-successor-unpinned-enrollment", abortBlocked: true };
    }
    return { recommendedAction: "observed-unpinned-enrollment-absent-history", abortBlocked: false };
  }

  if (authorityLock === "present" || mountApprovalLock === "present") {
    return { recommendedAction: "hold-history-locked", abortBlocked: true };
  }

  if (enrollmentStatus === "enrolling" && hasPinnedSelection) {
    if (historyEntry === "absent") {
      if (savedStopPresent) {
        return { recommendedAction: "diagnostic-successor-pinned-enrollment", abortBlocked: true };
      }
      return { recommendedAction: "observed-pinned-enrollment-absent-history", abortBlocked: false };
    }
    if (cleanLiveExact) {
      return { recommendedAction: "observed-pinned-enrollment-match", abortBlocked: true };
    }
    return { recommendedAction: "diagnostic-pinned-enrollment-mismatch", abortBlocked: true };
  }

  if (enrollmentStatus === "closed") {
    return {
      recommendedAction: cleanLiveExact ? "observed-closed-match" : "diagnostic-closed-drift",
      abortBlocked: true,
    };
  }

  if (enrollmentStatus === "open") {
    return {
      recommendedAction: cleanLiveExact
        ? "diagnostic-open-lease-unchanged"
        : "diagnostic-open-lease-diverged",
      abortBlocked: true,
    };
  }

  if (enrollmentStatus === "ended") {
    const cleanEnded =
      historyEntry === "present" &&
      authorityLock === "absent" &&
      mountApprovalLock === "absent" &&
      authorityState === "revoked" &&
      selectionMatch === "exact" &&
      projectIdentityState === "matched";
    if (cleanEnded) {
      return { recommendedAction: "observed-ended-revoked-match", abortBlocked: true };
    }
    if (authorityState === "revoked" && selectionMatch !== "exact") {
      return { recommendedAction: "diagnostic-ended-authority-mismatch", abortBlocked: true };
    }
    return { recommendedAction: "diagnostic-ended-mismatch", abortBlocked: true };
  }

  return { recommendedAction: "incident-fail-closed", abortBlocked: true };
}

export function inspectLauncherReconciliation(input) {
  requireLinux();
  if (
    !exactPlain(input, ["enrollmentDirectory", "projectId"]) ||
    !isCanonicalAbsolute(input.enrollmentDirectory) ||
    typeof input.projectId !== "string" ||
    !ID_RE.test(input.projectId)
  ) {
    fail("evidence-invalid");
  }

  const { enrollmentDirectory, projectId } = input;
  const enrollmentStore = openLauncherEnrollment(enrollmentDirectory, projectId);
  let observed;
  try {
    observed = enrollmentStore.read();
  } catch {
    observed = { status: "unreadable", record: null, locked: null };
  }

  const enrollmentLock =
    observed.locked === false ? "absent" : observed.locked === true ? "present" : "unknown";
  const enrollmentStatus = observed.status;
  const record = observed.record;

  let projectIdentityState = "not-checked";
  let historyEntry = "not-checked";
  let stopRequests = "not-checked";
  let authorityLock = "not-checked";
  let mountApprovalLock = "not-checked";
  let authorityState = "not-checked";
  let observedSelection = null;
  let selectionMatch = "not-checked";

  const hasPinnedSelection = Boolean(record && Object.hasOwn(record, "pinnedSelection"));
  const savedStopPresent = Boolean(record && record.savedStop !== null);
  const pinnedSelection = hasPinnedSelection ? cloneSelection(record.pinnedSelection) : null;
  const selection =
    record && Object.hasOwn(record, "selection") ? cloneSelection(record.selection) : null;
  const expectedSelection =
    enrollmentStatus === "enrolling" ? pinnedSelection : selection;

  if (record) {
    projectIdentityState = inspectProjectIdentity(record.projectIdentity);
    const hist = inspectHistoryEntry(record.storeParent);
    historyEntry = hist.historyEntry;
    stopRequests = inspectStopRequests(record.storeParent, hist.storeParentOk);

    if (historyEntry === "present") {
      const historyRoot = path.join(record.storeParent, "history-v1");
      const authorityDir = path.join(historyRoot, "authority-v1");
      const mountPolicyDir = path.join(historyRoot, "mount-policy-v1");
      authorityLock = inspectLockEntry(authorityDir, ".authority-lock");
      mountApprovalLock = inspectLockEntry(mountPolicyDir, ".approval-lock", {
        exactPrivate: true,
      });
      const auth = inspectAuthority(authorityDir, authorityLock);
      authorityState = auth.authorityState;
      observedSelection = auth.observedSelection;
      selectionMatch = compareSelections(expectedSelection, observedSelection);
    } else if (historyEntry === "unknown") {
      authorityLock = "unknown";
      mountApprovalLock = "unknown";
      authorityState = "not-checked";
    }
  }

  let changedDuringInspection = false;
  if (enrollmentStatus !== "unreadable" && enrollmentLock !== "unknown") {
    let observedAfter;
    try {
      observedAfter = enrollmentStore.read();
    } catch {
      observedAfter = { status: "unreadable", record: null, locked: null };
    }
    if (
      observedAfter.status !== observed.status ||
      observedAfter.locked !== observed.locked ||
      !same(observedAfter.record, observed.record)
    ) {
      changedDuringInspection = true;
    }
  }

  const { recommendedAction, abortBlocked } = changedDuringInspection
    ? { recommendedAction: "changed-during-inspection", abortBlocked: true }
    : classify({
        enrollmentStatus,
        enrollmentLock,
        authorityLock,
        mountApprovalLock,
        projectIdentityState,
        historyEntry,
        stopRequests,
        authorityState,
        selectionMatch,
        savedStopPresent,
        hasPinnedSelection,
      });

  return deepFreeze({
    schema: RECONCILE_SCHEMA,
    strictState: "unverified",
    mutationEnabled: RECONCILE_MUTATION_ENABLED,
    projectId,
    enrollmentStatus,
    locks: {
      enrollment: enrollmentLock,
      authority: authorityLock,
      mountApproval: mountApprovalLock,
    },
    projectIdentityState,
    historyEntry,
    stopRequests,
    authorityState,
    selectionMatch,
    abortBlocked,
    savedStopPresent,
    attemptId: record ? record.attemptId : null,
    launchId: record && Object.hasOwn(record, "launchId") ? record.launchId : null,
    sessionId: record ? record.sessionId : null,
    storeParent: record ? record.storeParent : null,
    selection,
    pinnedSelection,
    observedSelection,
    recommendedAction,
    operatorCopy: OPERATOR_COPY[recommendedAction],
  });
}

export function formatReconciliationReport(inspection) {
  if (
    !inspection ||
    typeof inspection !== "object" ||
    types.isProxy(inspection) ||
    inspection.schema !== RECONCILE_SCHEMA ||
    inspection.strictState !== "unverified" ||
    inspection.mutationEnabled !== false ||
    typeof inspection.recommendedAction !== "string" ||
    !ACTION_SET.has(inspection.recommendedAction) ||
    inspection.operatorCopy !== OPERATOR_COPY[inspection.recommendedAction]
  ) {
    fail("evidence-invalid");
  }

  const locks = inspection.locks ?? {};
  const lines = [
    `schema: ${ascii(inspection.schema)}`,
    `strictState: ${ascii(inspection.strictState)}`,
    `mutationEnabled: ${ascii(inspection.mutationEnabled)}`,
    `projectId: ${ascii(inspection.projectId)}`,
    `enrollmentStatus: ${ascii(inspection.enrollmentStatus)}`,
    `enrollmentLock: ${ascii(locks.enrollment ?? "unknown")}`,
    `authorityLock: ${ascii(locks.authority ?? "unknown")}`,
    `mountApprovalLock: ${ascii(locks.mountApproval ?? "unknown")}`,
    `projectIdentityState: ${ascii(inspection.projectIdentityState)}`,
    `historyEntry: ${ascii(inspection.historyEntry)}`,
    `stopRequests: ${ascii(inspection.stopRequests)}`,
    `authorityState: ${ascii(inspection.authorityState)}`,
    `selectionMatch: ${ascii(inspection.selectionMatch)}`,
    `abortBlocked: ${ascii(inspection.abortBlocked)}`,
    `savedStopPresent: ${ascii(inspection.savedStopPresent)}`,
    `attemptId: ${ascii(inspection.attemptId)}`,
    `launchId: ${ascii(inspection.launchId)}`,
    `sessionId: ${ascii(inspection.sessionId)}`,
    `storeParent: ${ascii(inspection.storeParent)}`,
    `recommendedAction: ${ascii(inspection.recommendedAction)}`,
    `operatorCopy: ${ascii(inspection.operatorCopy)}`,
  ];
  return lines.join("\n");
}
