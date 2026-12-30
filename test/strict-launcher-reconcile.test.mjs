// #75: strictly read-only launcher enrollment reconciliation tests on ext4.
// Uses real enrollment and protected-history stores; zero mutation exported.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { storeRoot, storeTest } from "./ext4-store-root.mjs";
import { mockOperatorMetadata } from "./fixtures/strict-operator-metadata.mjs";
import { enroll, key } from "./fixtures/strict-launcher-history.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { openLauncherEnrollment } from "../lib/strict-launcher-enrollment.mjs";
import * as reconcile from "../lib/strict-launcher-reconcile.mjs";

const {
  RECONCILE_MUTATION_ENABLED,
  RECONCILE_SCHEMA,
  formatReconciliationReport,
  inspectLauncherReconciliation,
} = reconcile;

const skip =
  process.platform !== "linux"
    ? "reconciliation requires Linux ext4"
    : !process.geteuid?.() && "needs a non-root operator";
const test = (name, fn) => storeTest(name, { skip }, fn);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function makeDirs(t) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "strict-reconcile-"));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const mk = (name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  const enrollmentDirectory = mk("enrollment");
  const project = mk("project");
  const storeParent = mk("store");
  const scratch = mk("scratch");
  const st = fs.lstatSync(project, { bigint: true });
  const projectIdentity = { path: project, dev: Number(st.dev), ino: Number(st.ino) };
  const projectId = "project";
  const store = openLauncherEnrollment(enrollmentDirectory, projectId);
  const enrollmentSlot = `enrollment-${sha256(projectId)}`;
  const enrollmentFile = path.join(enrollmentDirectory, `${enrollmentSlot}.json`);
  const enrollmentLockPath = path.join(enrollmentDirectory, `.${enrollmentSlot}-lock`);
  const plan = {
    storeParent,
    project,
    scratch,
    agentHome: "fresh-tmpfs",
    writableBinds: [scratch],
  };
  return {
    base,
    mk,
    enrollmentDirectory,
    project,
    storeParent,
    scratch,
    projectIdentity,
    projectId,
    store,
    enrollmentFile,
    enrollmentLockPath,
    plan,
  };
}

function snapshotTree(root) {
  const entries = [];
  function walk(dir) {
    let names;
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full, { bigint: true });
      entries.push({
        rel: path.relative(root, full),
        mode: st.mode.toString(8),
        ino: st.ino.toString(),
        size: st.size.toString(),
        mtimeNs: st.mtimeNs.toString(),
      });
      if (st.isDirectory() && !st.isSymbolicLink()) walk(full);
    }
  }
  walk(root);
  return entries;
}

function assertReadOnly(f, fn) {
  const beforeEnroll = snapshotTree(f.enrollmentDirectory);
  const beforeStore = snapshotTree(f.storeParent);
  const result = fn();
  assert.deepEqual(snapshotTree(f.enrollmentDirectory), beforeEnroll, "enrollment dir mutated");
  assert.deepEqual(snapshotTree(f.storeParent), beforeStore, "storeParent mutated");
  return result;
}

function makeSelection(f, sessionId = "session", overrides = {}) {
  return {
    projectId: f.projectId,
    sessionId,
    reviewRoundId: "round",
    authorityInstanceId: "a".repeat(64),
    reviewVersion: "b".repeat(64),
    captureVersion: "c".repeat(64),
    revision: 0,
    phase: "skeleton",
    ...overrides,
  };
}

function makeStopPins(f, sessionId = "session", reviewRoundId = "round") {
  return {
    projectId: f.projectId,
    sessionId,
    reviewRoundId,
    generationSequence: 1,
    instanceId: "d".repeat(64),
    requestSha256: "e".repeat(64),
  };
}

function enrollReal(t, f, sessionId = "session") {
  const operator = mockOperatorMetadata(t.mock, f.storeParent);
  t.after(operator.check);
  return enroll(f.plan, sessionId, { approved: false });
}

test("module exports only read-only symbols and disables mutation", () => {
  assert.deepEqual(
    Object.keys(reconcile).sort(),
    [
      "RECONCILE_MUTATION_ENABLED",
      "RECONCILE_SCHEMA",
      "formatReconciliationReport",
      "inspectLauncherReconciliation",
    ],
  );
  assert.equal(RECONCILE_SCHEMA, "strict-launcher-reconcile/v1");
  assert.equal(RECONCILE_MUTATION_ENABLED, false);
});

test("validates input strictly and rejects proxies, extra keys, and bad paths", (t) => {
  const f = makeDirs(t);
  const valid = { enrollmentDirectory: f.enrollmentDirectory, projectId: f.projectId };
  const bad = [
    null,
    undefined,
    {},
    { enrollmentDirectory: f.enrollmentDirectory },
    { ...valid, extra: true },
    { ...valid, enrollmentDirectory: "relative/path" },
    { ...valid, enrollmentDirectory: `${f.enrollmentDirectory}/` },
    { ...valid, enrollmentDirectory: `${f.enrollmentDirectory}\0` },
    { ...valid, projectId: "../bad" },
    { ...valid, projectId: "" },
    new Proxy(valid, {}),
  ];
  for (const input of bad) {
    assert.throws(() => inspectLauncherReconciliation(input), { code: "evidence-invalid" });
  }
});

test("reports absent enrollment as observed-absent-enrollment without mutating", (t) => {
  const f = makeDirs(t);
  const res = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(res.schema, RECONCILE_SCHEMA);
  assert.equal(res.strictState, "unverified");
  assert.equal(res.mutationEnabled, false);
  assert.equal(res.enrollmentStatus, "absent");
  assert.equal(res.locks.enrollment, "absent");
  assert.equal(res.recommendedAction, "observed-absent-enrollment");
  assert.equal(res.abortBlocked, false);
  assert.equal(Object.isFrozen(res), true);
  assert.equal(Object.isFrozen(res.locks), true);
});

test("treats unreadable records, non-canonical JSON, bad perms, and missing dir as fail-closed with unknown lock", (t) => {
  const f = makeDirs(t);

  // Missing enrollment directory -> lock is unknown
  const missing = path.join(f.base, "does-not-exist");
  const rMissing = inspectLauncherReconciliation({
    enrollmentDirectory: missing,
    projectId: f.projectId,
  });
  assert.equal(rMissing.enrollmentStatus, "unreadable");
  assert.equal(rMissing.locks.enrollment, "unknown");
  assert.equal(rMissing.recommendedAction, "incident-fail-closed");
  assert.equal(rMissing.abortBlocked, true);

  // Bad permissions (0o500) -> lock is unknown
  fs.chmodSync(f.enrollmentDirectory, 0o500);
  try {
    const rPerm = inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    });
    assert.equal(rPerm.enrollmentStatus, "unreadable");
    assert.equal(rPerm.locks.enrollment, "unknown");
    assert.equal(rPerm.recommendedAction, "incident-fail-closed");
    assert.equal(rPerm.abortBlocked, true);
  } finally {
    fs.chmodSync(f.enrollmentDirectory, 0o700);
  }

  // Corrupt JSON record
  fs.writeFileSync(f.enrollmentFile, "{bad", { mode: 0o600 });
  const rCorrupt = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rCorrupt.enrollmentStatus, "unreadable");
  assert.equal(rCorrupt.locks.enrollment, "absent");
  assert.equal(rCorrupt.recommendedAction, "incident-fail-closed");
  assert.equal(rCorrupt.abortBlocked, true);

  // Non-canonical JSON (extra whitespace)
  fs.writeFileSync(f.enrollmentFile, "{ }\n", { mode: 0o600 });
  const rNonCanon = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rNonCanon.enrollmentStatus, "unreadable");
  assert.equal(rNonCanon.recommendedAction, "incident-fail-closed");
});

test("holds when enrollment lock is present (absent record and canonical record)", (t) => {
  const f = makeDirs(t);
  fs.mkdirSync(f.enrollmentLockPath, { mode: 0o700 });
  const rAbsent = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rAbsent.enrollmentStatus, "absent");
  assert.equal(rAbsent.locks.enrollment, "present");
  assert.equal(rAbsent.recommendedAction, "hold-enrollment-locked");
  assert.equal(rAbsent.abortBlocked, true);
  fs.rmdirSync(f.enrollmentLockPath);

  const attempt = f.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: f.projectIdentity,
    storeParent: f.storeParent,
    predecessor: null,
  });
  fs.mkdirSync(f.enrollmentLockPath, { mode: 0o700 });
  const rCanon = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rCanon.enrollmentStatus, "enrolling");
  assert.equal(rCanon.attemptId, attempt.attemptId);
  assert.equal(rCanon.locks.enrollment, "present");
  assert.equal(rCanon.recommendedAction, "hold-enrollment-locked");
  assert.equal(rCanon.abortBlocked, true);
  fs.rmdirSync(f.enrollmentLockPath);
});

test("unpinned enrolling handles absent history, successor savedStop warning, and all abort blockers", (t) => {
  const f = makeDirs(t);
  const attempt = f.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: f.projectIdentity,
    storeParent: f.storeParent,
    predecessor: null,
  });

  // Clean unpinned first enrollment with absent history-v1
  const rClean = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rClean.enrollmentStatus, "enrolling");
  assert.equal(rClean.historyEntry, "absent");
  assert.equal(rClean.attemptId, attempt.attemptId);
  assert.equal(rClean.savedStopPresent, false);
  assert.equal(rClean.abortBlocked, false);
  assert.equal(rClean.recommendedAction, "eligible-abort-unpinned-enrollment");

  const historyPath = path.join(f.storeParent, "history-v1");

  // (a) Empty history-v1 dir blocks abort
  fs.mkdirSync(historyPath, { mode: 0o700 });
  const rEmpty = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rEmpty.historyEntry, "present");
  assert.equal(rEmpty.abortBlocked, true);
  assert.equal(rEmpty.recommendedAction, "block-abort-unpinned-history");
  assert.match(rEmpty.operatorCopy, /enrolling record still blocks new enrollment/);
  assert.match(rEmpty.operatorCopy, /Preserve the index and history untouched/);
  assert.doesNotMatch(rEmpty.operatorCopy, /quarantine|new storeParent/i);

  // (b) Partial history-v1 dir blocks abort
  fs.writeFileSync(path.join(historyPath, "partial"), "x");
  const rPartial = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rPartial.historyEntry, "present");
  assert.equal(rPartial.abortBlocked, true);
  assert.equal(rPartial.recommendedAction, "block-abort-unpinned-history");
  fs.rmSync(historyPath, { recursive: true });

  // (c) Regular file named history-v1 blocks abort
  fs.writeFileSync(historyPath, "not-a-dir");
  const rFile = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rFile.historyEntry, "present");
  assert.equal(rFile.abortBlocked, true);
  assert.equal(rFile.recommendedAction, "block-abort-unpinned-history");
  fs.unlinkSync(historyPath);

  // (d) Symlink named history-v1 blocks abort
  fs.symlinkSync("/nonexistent-target", historyPath);
  const rSymlink = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rSymlink.historyEntry, "present");
  assert.equal(rSymlink.abortBlocked, true);
  assert.equal(rSymlink.recommendedAction, "block-abort-unpinned-history");
  fs.unlinkSync(historyPath);

  // (e) Missing storeParent -> historyEntry unknown -> blocks abort
  const aside = `${f.storeParent}-aside`;
  fs.renameSync(f.storeParent, aside);
  try {
    const rGone = inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    });
    assert.equal(rGone.historyEntry, "unknown");
    assert.equal(rGone.abortBlocked, true);
    assert.equal(rGone.recommendedAction, "block-abort-unpinned-history");
  } finally {
    fs.renameSync(aside, f.storeParent);
  }

  // (f) Unreadable storeParent (0o000) -> historyEntry unknown -> blocks abort
  fs.chmodSync(f.storeParent, 0o000);
  try {
    const rNoPerm = inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    });
    assert.equal(rNoPerm.historyEntry, "unknown");
    assert.equal(rNoPerm.abortBlocked, true);
    assert.equal(rNoPerm.recommendedAction, "block-abort-unpinned-history");
  } finally {
    fs.chmodSync(f.storeParent, 0o700);
  }

  // Successor unpinned enrollment with absent history-v1 -> diagnostic, no rollback promise
  const f2 = makeDirs(t);
  const a1 = f2.store.beginEnrollment({
    sessionId: "sess-1",
    projectIdentity: f2.projectIdentity,
    storeParent: f2.storeParent,
    predecessor: null,
  });
  const sel1 = makeSelection(f2, "sess-1");
  const p1 = f2.store.pinEnrollment(a1, sel1);
  f2.store.finishEnrollment(p1, sel1);
  const l1 = f2.store.take({
    storeParent: f2.storeParent,
    projectIdentity: f2.projectIdentity,
    selection: sel1,
  });
  f2.store.end(l1, makeStopPins(f2, "sess-1"));
  const ended = f2.store.read().record;
  const store2 = f2.mk("store2");
  f2.store.beginEnrollment({
    sessionId: "sess-2",
    projectIdentity: f2.projectIdentity,
    storeParent: store2,
    predecessor: ended,
  });
  const rSucc = inspectLauncherReconciliation({
    enrollmentDirectory: f2.enrollmentDirectory,
    projectId: f2.projectId,
  });
  assert.equal(rSucc.savedStopPresent, true);
  assert.equal(rSucc.historyEntry, "absent");
  assert.equal(rSucc.abortBlocked, true);
  assert.equal(rSucc.recommendedAction, "diagnostic-successor-unpinned-enrollment");
  assert.match(rSucc.operatorCopy, /savedStop is not the previous ended record/);
  assert.match(rSucc.operatorCopy, /do not promise rollback/);
});

test("pinned enrolling covers absent history, successor warning, exact match, locks, stop-requests, and mismatch", (t) => {
  const f = makeDirs(t);
  const real = enrollReal(t, f, "session");
  const attempt = f.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: f.projectIdentity,
    storeParent: f.storeParent,
    predecessor: null,
  });
  f.store.pinEnrollment(attempt, real.pin);

  // Matching live authority
  const rMatch = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rMatch.enrollmentStatus, "enrolling");
  assert.equal(rMatch.locks.authority, "absent");
  assert.equal(rMatch.locks.mountApproval, "absent");
  assert.equal(rMatch.authorityState, "live");
  assert.equal(rMatch.selectionMatch, "exact");
  assert.equal(rMatch.projectIdentityState, "matched");
  assert.equal(rMatch.recommendedAction, "observed-pinned-enrollment-match");
  assert.match(rMatch.operatorCopy, /does not prove earlier writes were acknowledged/);
  assert.match(rMatch.operatorCopy, /mount approval, capture bytes, or predecessor stop receipts/);
  assert.equal(rMatch.abortBlocked, true);

  // .authority-lock present
  const authLock = path.join(real.root, "authority-v1", ".authority-lock");
  fs.mkdirSync(authLock, { mode: 0o700 });
  const rAuthLock = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rAuthLock.locks.authority, "present");
  assert.equal(rAuthLock.authorityState, "locked");
  assert.equal(rAuthLock.recommendedAction, "diagnostic-pinned-enrollment-mismatch");
  fs.rmdirSync(authLock);

  // .approval-lock present
  const apprLock = path.join(real.root, "mount-policy-v1", ".approval-lock");
  fs.mkdirSync(apprLock, { mode: 0o700 });
  const rApprLock = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rApprLock.locks.mountApproval, "present");
  assert.equal(rApprLock.recommendedAction, "diagnostic-pinned-enrollment-mismatch");
  fs.rmdirSync(apprLock);

  // stop-requests-v1 non-empty
  const stopReq = path.join(f.storeParent, "stop-requests-v1");
  fs.mkdirSync(stopReq, { mode: 0o700 });
  fs.writeFileSync(path.join(stopReq, "pending"), "x");
  const rStopReq = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rStopReq.stopRequests, "present");
  assert.equal(rStopReq.recommendedAction, "diagnostic-pinned-enrollment-mismatch");
  fs.rmSync(stopReq, { recursive: true });

  // Unreadable authority record
  const authFile = path.join(real.root, "authority-v1", "human-authority.json");
  const savedAuth = fs.readFileSync(authFile);
  fs.writeFileSync(authFile, "corrupt");
  const rBadAuth = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rBadAuth.authorityState, "unreadable");
  assert.equal(rBadAuth.recommendedAction, "diagnostic-pinned-enrollment-mismatch");
  fs.writeFileSync(authFile, savedAuth);

  // Pinned with absent history-v1 (first vs successor)
  const fAbsent = makeDirs(t);
  const aAbs = fAbsent.store.beginEnrollment({
    sessionId: "s1",
    projectIdentity: fAbsent.projectIdentity,
    storeParent: fAbsent.storeParent,
    predecessor: null,
  });
  const selAbs = makeSelection(fAbsent, "s1");
  fAbsent.store.pinEnrollment(aAbs, selAbs);
  const rPinAbs = inspectLauncherReconciliation({
    enrollmentDirectory: fAbsent.enrollmentDirectory,
    projectId: fAbsent.projectId,
  });
  assert.equal(rPinAbs.historyEntry, "absent");
  assert.equal(rPinAbs.abortBlocked, false);
  assert.equal(rPinAbs.recommendedAction, "eligible-abort-pinned-enrollment");

  // Finish and end, then successor pinned with absent history
  const pinnedAbs = fAbsent.store.read().record;
  fAbsent.store.finishEnrollment(pinnedAbs, selAbs);
  const lAbs = fAbsent.store.take({
    storeParent: fAbsent.storeParent,
    projectIdentity: fAbsent.projectIdentity,
    selection: selAbs,
  });
  fAbsent.store.end(lAbs, makeStopPins(fAbsent, "s1"));
  const store2 = fAbsent.mk("store2");
  const a2 = fAbsent.store.beginEnrollment({
    sessionId: "s2",
    projectIdentity: fAbsent.projectIdentity,
    storeParent: store2,
    predecessor: fAbsent.store.read().record,
  });
  fAbsent.store.pinEnrollment(a2, makeSelection(fAbsent, "s2"));
  const rPinSucc = inspectLauncherReconciliation({
    enrollmentDirectory: fAbsent.enrollmentDirectory,
    projectId: fAbsent.projectId,
  });
  assert.equal(rPinSucc.savedStopPresent, true);
  assert.equal(rPinSucc.abortBlocked, true);
  assert.equal(rPinSucc.recommendedAction, "diagnostic-successor-pinned-enrollment");

  // Mismatched authorityInstanceId
  const fMis = makeDirs(t);
  const realMis = enrollReal(t, fMis, "session");
  const aMis = fMis.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: fMis.projectIdentity,
    storeParent: fMis.storeParent,
    predecessor: null,
  });
  fMis.store.pinEnrollment(aMis, { ...realMis.pin, authorityInstanceId: "f".repeat(64) });
  const rMis = inspectLauncherReconciliation({
    enrollmentDirectory: fMis.enrollmentDirectory,
    projectId: fMis.projectId,
  });
  assert.equal(rMis.selectionMatch, "mismatched");
  assert.equal(rMis.recommendedAction, "diagnostic-pinned-enrollment-mismatch");
});

test("closed, open (unchanged and newer revision), and ended states classify strictly", (t) => {
  const f = makeDirs(t);
  const real = enrollReal(t, f, "session");
  const a = f.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: f.projectIdentity,
    storeParent: f.storeParent,
    predecessor: null,
  });
  const pinned = f.store.pinEnrollment(a, real.pin);
  f.store.finishEnrollment(pinned, real.pin);

  // closed clean -> factual observation only (never clears lost release uncertainty)
  const rClosed = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rClosed.recommendedAction, "observed-closed-match");
  assert.match(rClosed.operatorCopy, /does not prove the last write or lock release was acknowledged/);
  assert.match(rClosed.operatorCopy, /mount approval, capture bytes, or predecessor stop receipts/);
  assert.equal(rClosed.abortBlocked, true);

  // closed with missing project -> diagnostic-closed-drift
  const projAside = `${f.project}-aside`;
  fs.renameSync(f.project, projAside);
  try {
    const rGoneProj = inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    });
    assert.equal(rGoneProj.projectIdentityState, "absent");
    assert.equal(rGoneProj.recommendedAction, "diagnostic-closed-drift");
  } finally {
    fs.renameSync(projAside, f.project);
  }

  // open unchanged -> diagnostic-open-lease-unchanged
  const lease = f.store.take({
    storeParent: f.storeParent,
    projectIdentity: f.projectIdentity,
    selection: real.pin,
  });
  const rOpen = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rOpen.launchId, lease.launchId);
  assert.equal(rOpen.selectionMatch, "exact");
  assert.equal(rOpen.recommendedAction, "diagnostic-open-lease-unchanged");

  // Advance authority revision via real approval while lease stays at revision 0
  const state0 = {
    projectId: real.pin.projectId,
    sessionId: real.pin.sessionId,
    reviewRoundId: real.pin.reviewRoundId,
    phase: real.pin.phase,
    revision: real.pin.revision,
    reviewVersion: real.pin.reviewVersion,
    captureVersion: real.pin.captureVersion,
    protocolVersion: 2,
    approvedVersion: null,
    approvedCaptureVersion: null,
  };
  assert.equal(
    real.authority.verifyAndCommit({
      action: "approve",
      requestId: "approve",
      code: deriveHumanCode(state0, "approve", key),
    }).kind,
    "committed",
  );
  const rNewer = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rNewer.selectionMatch, "newer-revision");
  assert.equal(rNewer.recommendedAction, "diagnostic-open-lease-diverged");
  assert.match(rNewer.operatorCopy, /newer revision alone/);

  // Close lease to new revision, verify closed factual observation, then revoke and end
  const sel1 = { ...real.pin, phase: "fill", revision: 1 };
  f.store.close(lease, sel1);
  assert.equal(
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }).recommendedAction,
    "observed-closed-match",
  );

  const lease2 = f.store.take({
    storeParent: f.storeParent,
    projectIdentity: f.projectIdentity,
    selection: sel1,
  });
  f.store.end(lease2, makeStopPins(f, "session"));

  // ended while authority is still live -> diagnostic-ended-mismatch
  const rEndedLive = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  assert.equal(rEndedLive.authorityState, "live");
  assert.equal(rEndedLive.recommendedAction, "diagnostic-ended-mismatch");

  // Revoke authority -> observed-ended-revoked-match (still diagnostic, stopPins unverified)
  assert.equal(real.authority.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const rEndedOk = assertReadOnly(f, () =>
    inspectLauncherReconciliation({
      enrollmentDirectory: f.enrollmentDirectory,
      projectId: f.projectId,
    }),
  );
  assert.equal(rEndedOk.authorityState, "revoked");
  assert.equal(rEndedOk.selectionMatch, "exact");
  assert.equal(rEndedOk.recommendedAction, "observed-ended-revoked-match");
  assert.match(rEndedOk.operatorCopy, /does not verify stopPins against retained durable stop evidence/);
  assert.equal(rEndedOk.abortBlocked, true);

  // ended with revoked authority whose authorityInstanceId mismatches -> diagnostic-ended-authority-mismatch
  const fIdMis = makeDirs(t);
  const realIdMis = enrollReal(t, fIdMis, "session");
  const aIdMis = fIdMis.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: fIdMis.projectIdentity,
    storeParent: fIdMis.storeParent,
    predecessor: null,
  });
  fIdMis.store.finishEnrollment(fIdMis.store.pinEnrollment(aIdMis, realIdMis.pin), realIdMis.pin);
  const lIdMis = fIdMis.store.take({
    storeParent: fIdMis.storeParent,
    projectIdentity: fIdMis.projectIdentity,
    selection: realIdMis.pin,
  });
  fIdMis.store.end(lIdMis, makeStopPins(fIdMis, "session"));
  const otherAuthDir = path.join(fIdMis.base, "other-authority");
  const primaryRecordPath = path.join(realIdMis.root, "authority-v1", "human-authority.json");
  const { authorityInstanceId: _unusedId, ...baseState } = realIdMis.pin;
  const otherAuthority = createHumanAuthorityStore(
    otherAuthDir,
    {
      state: {
        ...baseState,
        protocolVersion: 2,
        approvedVersion: null,
        approvedCaptureVersion: null,
      },
      policy: JSON.parse(fs.readFileSync(primaryRecordPath, "utf8")).policy,
    },
    { captureStore: realIdMis.captures, observeUnderLock: () => realIdMis.capture, keyBytes: () => key },
  );
  assert.equal(otherAuthority.endSession({ requestId: "end-other" }).kind, "admissions-revoked");
  fs.writeFileSync(
    primaryRecordPath,
    fs.readFileSync(path.join(otherAuthDir, "human-authority.json")),
  );
  const rEndedIdMis = inspectLauncherReconciliation({
    enrollmentDirectory: fIdMis.enrollmentDirectory,
    projectId: fIdMis.projectId,
  });
  assert.equal(rEndedIdMis.authorityState, "revoked");
  assert.equal(rEndedIdMis.selectionMatch, "mismatched");
  assert.equal(rEndedIdMis.recommendedAction, "diagnostic-ended-authority-mismatch");
  assert.equal(rEndedIdMis.abortBlocked, true);

  // ended with revoked authority at a newer revision/phase -> diagnostic-ended-authority-mismatch
  const fRevMis = makeDirs(t);
  const realRevMis = enrollReal(t, fRevMis, "session");
  const aRevMis = fRevMis.store.beginEnrollment({
    sessionId: "session",
    projectIdentity: fRevMis.projectIdentity,
    storeParent: fRevMis.storeParent,
    predecessor: null,
  });
  fRevMis.store.finishEnrollment(fRevMis.store.pinEnrollment(aRevMis, realRevMis.pin), realRevMis.pin);
  const lRevMis = fRevMis.store.take({
    storeParent: fRevMis.storeParent,
    projectIdentity: fRevMis.projectIdentity,
    selection: realRevMis.pin,
  });
  fRevMis.store.end(lRevMis, makeStopPins(fRevMis, "session"));
  assert.equal(
    realRevMis.authority.verifyAndCommit({
      action: "approve",
      requestId: "approve-after-end",
      code: deriveHumanCode(
        {
          projectId: realRevMis.pin.projectId,
          sessionId: realRevMis.pin.sessionId,
          reviewRoundId: realRevMis.pin.reviewRoundId,
          phase: realRevMis.pin.phase,
          revision: realRevMis.pin.revision,
          reviewVersion: realRevMis.pin.reviewVersion,
          captureVersion: realRevMis.pin.captureVersion,
          protocolVersion: 2,
          approvedVersion: null,
          approvedCaptureVersion: null,
        },
        "approve",
        key,
      ),
    }).kind,
    "committed",
  );
  assert.equal(realRevMis.authority.endSession({ requestId: "end-rev1" }).kind, "admissions-revoked");
  const rEndedRevMis = inspectLauncherReconciliation({
    enrollmentDirectory: fRevMis.enrollmentDirectory,
    projectId: fRevMis.projectId,
  });
  assert.equal(rEndedRevMis.authorityState, "revoked");
  assert.equal(rEndedRevMis.selectionMatch, "newer-revision");
  assert.equal(rEndedRevMis.recommendedAction, "diagnostic-ended-authority-mismatch");
  assert.equal(rEndedRevMis.abortBlocked, true);
});

test("formatReconciliationReport produces printable ASCII and rejects tampered objects", (t) => {
  const f = makeDirs(t);
  const res = inspectLauncherReconciliation({
    enrollmentDirectory: f.enrollmentDirectory,
    projectId: f.projectId,
  });
  const text = formatReconciliationReport(res);
  assert.match(text, /strictState: "unverified"/);
  assert.match(text, /mutationEnabled: false/);
  assert.match(text, /recommendedAction: "observed-absent-enrollment"/);
  assert.equal(/^[\x20-\x7e\n]+$/.test(text), true);

  // Escapes non-ASCII/control characters in display fields
  const withCtrl = { ...res, storeParent: "/tmp/a\n\u202eb" };
  const ctrlText = formatReconciliationReport(withCtrl);
  assert.equal(/^[\x20-\x7e\n]+$/.test(ctrlText), true);
  assert.match(ctrlText, /\\u202e/);

  assert.throws(() => formatReconciliationReport({ ...res, mutationEnabled: true }), {
    code: "evidence-invalid",
  });
  assert.throws(() => formatReconciliationReport({ ...res, strictState: "verified" }), {
    code: "evidence-invalid",
  });
  assert.throws(() => formatReconciliationReport({ ...res, operatorCopy: "tampered" }), {
    code: "evidence-invalid",
  });
  assert.throws(() => formatReconciliationReport(new Proxy(res, {})), {
    code: "evidence-invalid",
  });
});
