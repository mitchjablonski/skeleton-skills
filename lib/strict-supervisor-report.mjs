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
export const STORE_MUTATION_PHASES = freeze(["history", "authority", "stop", "restart"]);
export const RECOVERY_LOCK_STATES = freeze(["absent", "held", "abandoned", "unknown"]);
export const RECOVERY_RECORD_STATUSES = freeze(["readable", "absent", "unreadable"]);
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
const SLUG = /^[a-z0-9-]+$/;

function exact(value, names) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== names.length || keys.some((k) => typeof k !== "string" || !names.includes(k))) return null;
    const out = {};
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
  if (r.code === "store-outcome-unknown" && !STORE_MUTATION_PHASES.includes(r.phase)) return null;
  if (r.phase === "stop" && r.cleanup !== "unproven"
    && !(r.code === "store-outcome-unknown" && r.cleanup === "retained")) return null;
  return freeze({ ...r });
}

export function parseStateInspect(raw) {
  if (raw === null || raw === undefined) {
    return deepFreeze({ present: false, status: "not-provided", boundaryInDoubt: false, needsOutsideRecovery: false });
  }
  const bad = () => deepFreeze({ present: true, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true });
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || types.isProxy(raw)) return bad();
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return bad();

  const refused = exact(raw, REFUSED_INSPECT_KEYS);
  if (refused) {
    if (refused.strictState !== "unverified" || refused.tool !== "strict-state-inspect" ||
        typeof refused.refused !== "string" || !SLUG.test(refused.refused)) return bad();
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
  if (p.holderPid !== null && !(Number.isSafeInteger(p.holderPid) && p.holderPid > 0)) return bad();
  if (p.stagedRecords !== null && !(Number.isSafeInteger(p.stagedRecords) && p.stagedRecords >= 0)) return bad();

  let record;
  const readable = exact(p.record, READABLE_RECORD_KEYS);
  if (readable) {
    if (readable.status !== "readable" || typeof readable.phase !== "string" || !SLUG.test(readable.phase) ||
        !Number.isSafeInteger(readable.revision) || readable.revision < 0 ||
        (readable.admissions !== "open" && readable.admissions !== "closed")) return bad();
    record = { status: "readable", phase: readable.phase, revision: readable.revision, admissions: readable.admissions };
  } else {
    const short = exact(p.record, SHORT_RECORD_KEYS);
    if (!short || (short.status !== "absent" && short.status !== "unreadable")) return bad();
    record = { status: short.status };
  }

  const boundaryInDoubt = p.lock === "held" || p.lock === "unknown" || record.status === "unreadable";
  const needsOutsideRecovery = boundaryInDoubt;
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

export function buildSupervisorReport(observations) {
  if (!observations || typeof observations !== "object" || Array.isArray(observations) || types.isProxy(observations)) {
    return unreadableReport(deepFreeze({ present: false, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true }));
  }
  const proto = Object.getPrototypeOf(observations);
  if (proto !== Object.prototype && proto !== null) {
    return unreadableReport(deepFreeze({ present: false, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true }));
  }
  const keys = Reflect.ownKeys(observations);
  if (keys.some((k) => typeof k !== "string" || !OBSERVATION_KEYS.includes(k))) {
    return unreadableReport(deepFreeze({ present: false, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true }));
  }
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(observations, k);
    if (!d || !d.enumerable || !("value" in d)) {
      return unreadableReport(deepFreeze({ present: false, status: "unreadable", boundaryInDoubt: true, needsOutsideRecovery: true }));
    }
  }

  const recovery = parseStateInspect(observations.stateInspect);
  const hasCheckpoint = observations.checkpoint !== undefined && observations.checkpoint !== null;
  const hasBootstrap = observations.bootstrap !== undefined && observations.bootstrap !== null;
  if (hasCheckpoint === hasBootstrap) return unreadableReport(recovery);

  if (hasCheckpoint) {
    const ck = checkpointStatus(observations.checkpoint);
    const ckDoubt = ck.phase === "unknown" || ck.boundaryInDoubt === true;
    const boundaryInDoubt = ckDoubt || recovery.boundaryInDoubt;
    let actions = ck.actions.filter((a) => !recovery.boundaryInDoubt || a !== "restart-from-approved");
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

  const bs = parseBootstrapRefusal(observations.bootstrap);
  if (!bs) return unreadableReport(recovery);
  const boundaryInDoubt = bs.cleanup === "unproven" || recovery.boundaryInDoubt;
  const storeCopy = bs.code === "store-outcome-unknown"
    ? "The storage operation may or may not have completed; the request identity is kept for outside reconciliation."
    : "";
  const detail = [storeCopy, CLEANUP_DETAIL[bs.cleanup]].filter(Boolean).join(" ");
  const next = boundaryInDoubt
    ? "Use the launcher's stop and do not repair host files inside an agent session."
    : bs.code === "store-outcome-unknown"
      ? "Reconcile the host store outside this session before retrying launch."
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
      actions: boundaryInDoubt ? ["launcher-stop"] : [],
      agentNotice: AGENT_WAIT,
      note: NO_CLAIM,
    },
    recovery,
    note: NO_CLAIM,
  });
}
