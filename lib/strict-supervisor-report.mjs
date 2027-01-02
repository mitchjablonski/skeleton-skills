// #78/C8: standalone opt-in operator supervisor report combining checkpoint
// status copy, #75 bootstrap refusal reports, and read-only state inspection.
// Never imported by bin/skel.mjs, never reads files or env, and always keeps
// strictState: "unverified" with pinned NO_CLAIM.
import { types } from "node:util";
import { AGENT_WAIT, NO_CLAIM, checkpointStatus } from "./strict-checkpoint-status.mjs";

const freeze = Object.freeze;
const deepFreeze = (v) => {
  if (!v || typeof v !== "object") return v;
  for (const k of Reflect.ownKeys(v)) deepFreeze(v[k]);
  return freeze(v);
};

export const SUPERVISOR_REPORT_VERSION = 1;
export const BOOTSTRAP_PHASES = freeze([
  "preflight", "directories", "history", "authority", "console",
  "readiness", "listener", "browser", "agent", "stop", "restart",
]);
export const BOOTSTRAP_CODES = freeze([
  "prerequisite-unavailable", "evidence-invalid", "step-failed", "deadline-exceeded", "store-outcome-unknown",
]);
export const BOOTSTRAP_CLEANUP = freeze(["not-started", "stopped", "retained", "unproven"]);
export const STORE_OUTCOME_PHASES = freeze(["history", "authority", "readiness", "listener", "browser", "agent", "stop", "restart"]);
export const STORE_MUTATION_PHASES = freeze(["history", "authority", "agent", "stop", "restart"]);
export const RECOVERY_LOCK_STATES = freeze(["absent", "held", "abandoned", "unknown"]);
export const RECOVERY_RECORD_STATUSES = freeze(["readable", "absent", "unreadable"]);
export const AUTHORITY_PHASES = freeze(["skeleton", "fill", "finalized"]);
export const AUTHORITY_ADMISSIONS = freeze(["live", "revoked"]);
export const STATE_INSPECT_REFUSALS = freeze([
  "linux-only", "path-shape", "usage",
  "state-directory-missing", "state-directory-unreadable", "state-directory-symlink",
  "state-directory-not-directory", "state-directory-not-private",
  "history-unreadable", "history-symlink", "history-not-directory", "history-not-private",
  "authority-unreadable", "authority-symlink", "authority-not-directory", "authority-not-private",
]);
export const ABANDONED_LOCK_NOTE =
  "An abandoned authority lock means its holder process was not observed live; it does not prove other session processes stopped.";

const OBSERVATION_KEYS = freeze(["checkpoint", "bootstrap", "stateInspect"]);
const BOOTSTRAP_KEYS = freeze(["version", "strictState", "phase", "code", "cleanup"]);
const REFUSED_INSPECT_KEYS = freeze(["strictState", "tool", "refused"]);
const ABSENT_INSPECT_KEYS = freeze(["strictState", "tool", "store"]);
const PRESENT_INSPECT_KEYS = freeze([
  "strictState", "tool", "store", "lock", "holderPid", "holderLive", "stagedRecords", "record",
]);
const READABLE_RECORD_KEYS = freeze(["status", "phase", "revision", "admissions"]);
const SHORT_RECORD_KEYS = freeze(["status"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || types.isProxy(value)) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exact(value, names) {
  try {
    if (!isPlainObject(value)) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== names.length || keys.some((k) => typeof k !== "string" || !names.includes(k))) return null;
    const out = Object.create(null);
    for (const k of names) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (!d || !d.enumerable || !("value" in d)) return null;
      out[k] = d.value;
    }
    return out;
  } catch {
    return null;
  }
}

export function parseBootstrapRefusal(raw) {
  const r = exact(raw, BOOTSTRAP_KEYS);
  if (!r || r.version !== SUPERVISOR_REPORT_VERSION || r.strictState !== "unverified") return null;
  if (!BOOTSTRAP_PHASES.includes(r.phase) || !BOOTSTRAP_CODES.includes(r.code) || !BOOTSTRAP_CLEANUP.includes(r.cleanup)) {
    return null;
  }
  if (r.phase === "preflight" && r.cleanup !== "not-started" && r.cleanup !== "unproven") return null;
  if (r.cleanup === "not-started" && r.phase !== "preflight" && r.phase !== "directories") return null;
  if (r.code === "store-outcome-unknown" && !STORE_OUTCOME_PHASES.includes(r.phase)) return null;
  if (r.code === "store-outcome-unknown" && ["readiness", "listener", "browser", "agent"].includes(r.phase) && r.cleanup === "stopped") return null;
  if (r.phase === "stop" && r.cleanup !== "unproven"
    && !(r.code === "store-outcome-unknown" && r.cleanup === "retained")) return null;
  return freeze({ ...r });
}

export function parseStateInspect(raw) {
  if (raw === null || raw === undefined) {
    return deepFreeze({ present: false, status: "not-provided", boundaryInDoubt: false, needsOutsideRecovery: false });
  }
  const bad = () => deepFreeze({ present: true, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true });
  try {
    if (!isPlainObject(raw)) return bad();

    const refused = exact(raw, REFUSED_INSPECT_KEYS);
    if (refused) {
      if (refused.strictState !== "unverified" || refused.tool !== "strict-state-inspect" ||
          !STATE_INSPECT_REFUSALS.includes(refused.refused)) return bad();
      return deepFreeze({
        present: true, status: "refused", refused: refused.refused,
        boundaryInDoubt: true, needsOutsideRecovery: true,
      });
    }

    const absent = exact(raw, ABSENT_INSPECT_KEYS);
    if (absent) {
      if (absent.strictState !== "unverified" || absent.tool !== "strict-state-inspect" || absent.store !== "absent") return bad();
      return deepFreeze({ present: true, status: "absent", boundaryInDoubt: false, needsOutsideRecovery: false });
    }

    const p = exact(raw, PRESENT_INSPECT_KEYS);
    if (!p || p.strictState !== "unverified" || p.tool !== "strict-state-inspect" || p.store !== "present") return bad();
    if (!RECOVERY_LOCK_STATES.includes(p.lock)) return bad();
    const expectedLive = p.lock === "held" ? true : p.lock === "abandoned" ? false : null;
    if (p.holderLive !== expectedLive) return bad();
    if (p.lock === "absent" || p.lock === "unknown") {
      if (p.holderPid !== null) return bad();
    } else if (p.holderPid !== null && !(Number.isSafeInteger(p.holderPid) && p.holderPid > 0)) {
      return bad();
    }
    if (p.stagedRecords !== null && !(Number.isSafeInteger(p.stagedRecords) && p.stagedRecords >= 0)) return bad();

    let record;
    const readable = exact(p.record, READABLE_RECORD_KEYS);
    if (readable) {
      if (readable.status !== "readable" || !AUTHORITY_PHASES.includes(readable.phase) ||
          !Number.isSafeInteger(readable.revision) || readable.revision < 0 ||
          !AUTHORITY_ADMISSIONS.includes(readable.admissions)) return bad();
      record = { status: "readable", phase: readable.phase, revision: readable.revision, admissions: readable.admissions };
    } else {
      const short = exact(p.record, SHORT_RECORD_KEYS);
      if (!short || (short.status !== "absent" && short.status !== "unreadable")) return bad();
      record = { status: short.status };
    }

    const boundaryInDoubt = p.lock === "held" || p.lock === "unknown" || p.lock === "abandoned" || record.status === "unreadable";
    const needsOutsideRecovery = p.lock !== "absent" || record.status !== "readable" ||
      (p.stagedRecords !== null && p.stagedRecords > 0);
    return deepFreeze({
      present: true,
      status: "present",
      lock: p.lock,
      holderPid: p.holderPid,
      holderLive: p.holderLive,
      stagedRecords: p.stagedRecords,
      record,
      boundaryInDoubt,
      needsOutsideRecovery,
      ...(p.lock === "abandoned" ? { note: ABANDONED_LOCK_NOTE } : {}),
    });
  } catch {
    return bad();
  }
}

const BOOTSTRAP_HEADLINES = freeze({
  "prerequisite-unavailable": "Strict launch refused: a required prerequisite is unavailable.",
  "evidence-invalid": "Strict launch refused: launch evidence could not be verified.",
  "step-failed": "Strict launch stopped: a launcher step failed.",
  "deadline-exceeded": "Strict launch stopped: a launcher step exceeded its deadline.",
  "store-outcome-unknown": "Strict launch stopped: storage outcome could not be confirmed.",
});

const CLEANUP_DETAIL = freeze({
  "not-started": "No launcher resources were acquired before refusal.",
  stopped: "Launcher cleanup stopped its child processes and removed owned scratch.",
  retained: "Launcher cleanup stopped its child processes and retained owned scratch for inspection.",
  unproven: "Launcher cleanup could not prove every process stopped; treat the session as possibly still running.",
});

function unreadableReport(recovery) {
  return deepFreeze({
    version: SUPERVISOR_REPORT_VERSION,
    strictState: "unverified",
    source: "unreadable",
    boundaryInDoubt: true,
    status: {
      phase: "unknown",
      stage: null,
      tone: "refused",
      boundaryInDoubt: true,
      headline: "The supervisor status couldn't be read.",
      detail: "One or more supervisor observations were missing, conflicting, or malformed. Treat any session as possibly still running and nothing as approved.",
      next: "Use the launcher's stop to stop any session processes and recover storage outside the session.",
      pageNext: "Use the launcher control terminal for the next step.",
      actions: ["launcher-stop"],
      agentNotice: AGENT_WAIT,
      note: NO_CLAIM,
    },
    recovery,
    note: NO_CLAIM,
  });
}

function checkpointSafe(raw) {
  try {
    if (!isPlainObject(raw)) return false;
    const desc = Object.getOwnPropertyDescriptor(raw, "detail");
    if (desc !== undefined) {
      if (!desc.enumerable || !("value" in desc)) return false;
      if (desc.value !== null && desc.value !== undefined && !isPlainObject(desc.value)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function buildSupervisorReport(observations) {
  const invalidRecovery = deepFreeze({ present: false, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true });
  let obs;
  try {
    if (!isPlainObject(observations)) return unreadableReport(invalidRecovery);
    const keys = Reflect.ownKeys(observations);
    if (keys.some((k) => typeof k !== "string" || !OBSERVATION_KEYS.includes(k))) return unreadableReport(invalidRecovery);
    obs = Object.create(null);
    for (const k of keys) {
      const d = Object.getOwnPropertyDescriptor(observations, k);
      if (!d || !d.enumerable || !("value" in d)) return unreadableReport(invalidRecovery);
      obs[k] = d.value;
    }
  } catch {
    return unreadableReport(invalidRecovery);
  }

  const recovery = parseStateInspect(obs.stateInspect);
  const hasCheckpoint = obs.checkpoint !== undefined && obs.checkpoint !== null;
  const hasBootstrap = obs.bootstrap !== undefined && obs.bootstrap !== null;
  if (hasCheckpoint === hasBootstrap) return unreadableReport(recovery);

  if (hasCheckpoint) {
    if (!checkpointSafe(obs.checkpoint)) return unreadableReport(recovery);
    const ck = checkpointStatus(obs.checkpoint);
    const ckDoubt = ck.phase === "unknown" || ck.boundaryInDoubt === true;
    const boundaryInDoubt = ckDoubt || recovery.boundaryInDoubt;
    const storageBlocksRestart = recovery.needsOutsideRecovery || recovery.status === "absent";
    if (ck.phase !== "unknown" &&
        (recovery.boundaryInDoubt || recovery.needsOutsideRecovery || (storageBlocksRestart && ck.actions.includes("restart-from-approved")))) {
      const actions = ck.actions.filter((a) => a === "show-details");
      if (!actions.includes("launcher-stop")) actions.push("launcher-stop");
      const detail = boundaryInDoubt
        ? [
          "Read-only inspection reported a lock, refusal, or unreadable state that does not prove every session process stopped. Treat every file the session could reach as untrusted, and nothing from the session is approved.",
          ...(recovery.lock === "abandoned" ? [ABANDONED_LOCK_NOTE] : []),
        ].join(" ")
        : "The authority record is missing or incomplete in read-only inspection, so a new session cannot be started from approved state.";
      const status = {
        ...ck,
        tone: "refused",
        boundaryInDoubt,
        headline: boundaryInDoubt
          ? "Session shutdown or storage state is in doubt."
          : "Launcher storage requires outside reconciliation before continuing.",
        detail,
        next: boundaryInDoubt
          ? "Use the launcher's stop and verify shutdown first, then reconcile launcher storage outside the session. Do not edit records or remove locks by hand."
          : "Use the launcher's stop and reconcile launcher storage outside the session. Do not edit records or remove locks by hand.",
        pageNext: "Use the launcher control terminal for the next step.",
        actions,
        agentNotice: AGENT_WAIT,
        note: NO_CLAIM,
      };
      return deepFreeze({
        version: SUPERVISOR_REPORT_VERSION,
        strictState: "unverified",
        source: "checkpoint",
        boundaryInDoubt,
        status,
        recovery,
        note: NO_CLAIM,
      });
    }
    let actions = [...ck.actions];
    if (boundaryInDoubt && !actions.includes("launcher-stop")) actions = [...actions, "launcher-stop"];
    return deepFreeze({
      version: SUPERVISOR_REPORT_VERSION,
      strictState: "unverified",
      source: ck.phase === "unknown" ? "unreadable" : "checkpoint",
      boundaryInDoubt,
      status: { ...ck, boundaryInDoubt, actions },
      recovery,
      note: NO_CLAIM,
    });
  }

  const bs = parseBootstrapRefusal(obs.bootstrap);
  if (!bs) return unreadableReport(recovery);
  const boundaryInDoubt = bs.cleanup === "unproven" || recovery.boundaryInDoubt;
  const storeCopy = bs.code === "store-outcome-unknown"
    ? "The storage operation may or may not have completed."
    : "";
  const detail = [
    storeCopy,
    CLEANUP_DETAIL[bs.cleanup],
    ...(recovery.lock === "abandoned" ? [ABANDONED_LOCK_NOTE] : []),
  ].filter(Boolean).join(" ");
  const next = bs.code === "store-outcome-unknown"
    ? (boundaryInDoubt
      ? "Use the launcher's stop and verify shutdown first. Only after shutdown is verified, reconcile host storage outside the session. Do not edit records or remove locks by hand."
      : "Verify shutdown first, then reconcile host storage outside the session before starting again. Do not edit records or remove locks by hand.")
    : boundaryInDoubt
      ? "Use the launcher's stop and verify shutdown first, and do not repair host files inside an agent session."
      : recovery.needsOutsideRecovery
        ? "Fix the reported phase issue and reconcile launcher storage outside the session before starting again."
        : "Fix the reported phase issue outside the session before starting again.";
  return deepFreeze({
    version: SUPERVISOR_REPORT_VERSION,
    strictState: "unverified",
    source: "bootstrap",
    bootstrap: bs,
    boundaryInDoubt,
    status: {
      phase: bs.phase,
      code: bs.code,
      cleanup: bs.cleanup,
      tone: "refused",
      boundaryInDoubt,
      headline: BOOTSTRAP_HEADLINES[bs.code],
      detail,
      next,
      actions: boundaryInDoubt || recovery.needsOutsideRecovery ? ["launcher-stop"] : [],
      agentNotice: AGENT_WAIT,
      note: NO_CLAIM,
    },
    recovery,
    note: NO_CLAIM,
  });
}
