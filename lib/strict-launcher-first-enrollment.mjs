// Outside host only. No launcher slot or command invokes this adapter.
// The host owns the project descriptor, stable project ID, private index,
// final mount plan, authority policy and synchronous operator prompt.
import fs from "node:fs";
import path from "node:path";
import { captureStrictManifest } from "./strict-capture.mjs";
import { createCaptureStore } from "./strict-capture-store.mjs";
import { enumerateStrictManifest } from "./strict-enumeration.mjs";
import { initialAuthorityInputs, preparePinnedHumanAuthorityStore } from "./strict-human-authority-store.mjs";
import { openLauncherEnrollment } from "./strict-launcher-enrollment.mjs";
import { reopenSelectedHistory, withProtectedHistory } from "./strict-protected-history.mjs";

function projectIdentity(fd, project) {
  const held = fs.fstatSync(fd, { bigint: true });
  const named = fs.lstatSync(project, { bigint: true });
  if (!held.isDirectory() || !named.isDirectory() || fs.realpathSync.native(project) !== project ||
      named.dev !== held.dev || named.ino !== held.ino ||
      held.dev > BigInt(Number.MAX_SAFE_INTEGER) || held.ino > BigInt(Number.MAX_SAFE_INTEGER))
    throw Error("project changed");
  return { path: project, dev: Number(held.dev), ino: Number(held.ino) };
}

function separate(index, other) {
  return typeof other === "string" && path.isAbsolute(other) && other !== "/" &&
    path.resolve(other) === other && index !== other &&
    !index.startsWith(other + "/") && !other.startsWith(index + "/");
}

// Never return the key, code, paths, command handle or an admission grant.
// Only "enrolled" is success. No retries after any possibly durable change.
export function enrollFirstSkeleton(input, prompt) {
  let outcome = "history-refused";
  try {
    const { enrollmentIndex, projectFd, projectId, sessionId, reviewRoundId, policy } = input;
    if (!Array.isArray(input.plan.writableBinds)) return outcome;
    const plan = Object.freeze({ ...input.plan, writableBinds: Object.freeze([...input.plan.writableBinds]) });
    const { project, storeParent } = plan;
    if (![project, storeParent, plan.scratch, ...plan.writableBinds].every(dir => separate(enrollmentIndex, dir)))
      return outcome;
    const index = openLauncherEnrollment(enrollmentIndex, projectId);
    const previous = index.read();
    if (previous.locked !== false || previous.status !== "absent") return "enrollment-unavailable";
    const identity = projectIdentity(projectFd, project);
    let capture, first, enrollment, attempt, pinned, selection;
    const status = withProtectedHistory(plan, {
      operation: "enroll", prompt,
      beforeCreate() {
        const current = projectIdentity(projectFd, project);
        if (current.dev !== identity.dev || current.ino !== identity.ino) return false;
        // The prompt can take arbitrarily long. Read the project only after
        // consent and before any writes, using the same directory handle.
        capture = captureStrictManifest(projectFd, enumerateStrictManifest(projectFd).manifest);
        first = { projectId, sessionId, reviewRoundId, phase: "skeleton", revision: 0,
          reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion };
        enrollment = initialAuthorityInputs({ policy,
          state: { ...first, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null } });
        outcome = "history-reconciliation-required";
        attempt = index.beginEnrollment({ sessionId, storeParent, projectIdentity: identity, predecessor: null });
        return true;
      },
      use(layout) {
        const captureStore = createCaptureStore(layout.captures);
        captureStore.put(capture);
        const prepared = preparePinnedHumanAuthorityStore(layout.authority, enrollment, {
          captureStore, observeUnderLock() { throw Error("enrollment cannot accept decisions"); },
        });
        selection = { ...first, authorityInstanceId: prepared.authorityInstanceId };
        pinned = index.pinEnrollment(attempt, selection);
        prepared.install();
        return true;
      },
    });
    if (status !== "history-checked") return outcome === "history-reconciliation-required" ? outcome : status;
    // Reopen independently after the mount lock has been released. Failure
    // here leaves a pinned attempt for inspection, never an openable lease.
    if (reopenSelectedHistory(plan, selection).status !== "history-checked") return outcome;
    index.finishEnrollment(pinned, selection);
    return "enrolled";
  } catch {
    return outcome;
  }
}
