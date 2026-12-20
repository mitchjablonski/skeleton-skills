// #75 / X18. Host-only text for a failed bootstrap. No startup, recovery,
// transport or checkpoint logic. Only the supervisor can establish cleanup.
// The checkpoint prototype is intentionally isolated. Test the wording together.
import { types } from "node:util";

const NOTE = "Strict status remains unverified: this report is the launcher's account of its own steps, not proof that the boundary held.";
const UNCERTAIN = "A process may still be running. Treat files it could reach as untrusted. Use the launcher's stop and verify shutdown before proceeding.";
const PHASE = {
  preflight: "checking launch requirements",
  directories: "preparing private working space",
  history: "checking private history",
  authority: "starting the decision service",
  console: "starting the private terminal",
  readiness: "checking the decision channel",
  listener: "starting the review service",
  browser: "checking the review window",
  agent: "starting the agent",
  stop: "stopping the session",
  restart: "preparing a new session",
};
const REASON = {
  "prerequisite-unavailable": "A required resource is unavailable.",
  "evidence-invalid": "The launcher could not verify the required evidence.",
  "step-failed": "The step failed.",
  "deadline-exceeded": "The step timed out.",
  "store-outcome-unknown": "A write may have completed.",
};
const CLEANUP = {
  "not-started": "The launcher had not acquired any session resources.",
  stopped: "The launcher verified shutdown and removed its temporary files.",
  retained: "The launcher verified shutdown and kept its temporary files for inspection.",
  unproven: UNCERTAIN,
};

const KEYS = ["version", "strictState", "phase", "code", "cleanup"];
const known = (table, key) => typeof key === "string" && Object.hasOwn(table, key);

function parse(report) {
  if (!report || typeof report !== "object" || types.isProxy(report)) return null;
  const proto = Object.getPrototypeOf(report);
  if ((proto !== null && proto !== Object.prototype) || Reflect.ownKeys(report).length !== KEYS.length) return null;
  const values = Object.create(null);
  for (const key of KEYS) {
    const field = Object.getOwnPropertyDescriptor(report, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    values[key] = field.value;
  }
  const { version, strictState, phase, code, cleanup } = values;
  if (version !== 1 || strictState !== "unverified" || !known(PHASE, phase)
    || !known(REASON, code) || !known(CLEANUP, cleanup)) return null;

  // Preflight is observation only. A collision can precede scratch acquisition.
  // Once directories finish, even a refusal must account for owned scratch.
  if (phase === "preflight" && !["not-started", "unproven"].includes(cleanup)) return null;
  if (cleanup === "not-started" && phase !== "preflight" && phase !== "directories") return null;
  if (code === "store-outcome-unknown" && !["history", "authority", "readiness", "listener", "browser", "agent", "stop", "restart"].includes(phase)) return null;
  if (code === "store-outcome-unknown" && ["readiness", "listener", "browser", "agent"].includes(phase) && cleanup === "stopped") return null;
  // A failed stop cannot certify exit. A later write failure after a proven
  // stop may leave the retained copy available for reconciliation.
  if (phase === "stop" && cleanup !== "unproven"
    && !(code === "store-outcome-unknown" && cleanup === "retained")) return null;
  return Object.freeze(values);
}

export function parseBootstrapRefusal(report) {
  try { return parse(report); } catch { return null; }
}

export function renderBootstrapRefusal(report) {
  const parsed = parseBootstrapRefusal(report);
  if (!parsed) return ["Launcher status could not be read.", UNCERTAIN, NOTE].join("\n");
  const { phase, code, cleanup } = parsed;
  const guidance = phase === "stop" && cleanup === "unproven"
    ? "A process may still be running. Treat files it could reach as untrusted. Use host controls outside the session to stop its processes and verify shutdown before proceeding."
    : CLEANUP[cleanup];
  const lines = [`The launcher could not finish ${PHASE[phase]}. ${REASON[code]}`, guidance];
  if (code === "store-outcome-unknown") {
    lines.push("Only after shutdown is verified, use the host recovery procedure to reconcile private history. Do not edit records or remove locks by hand.");
  }
  return [...lines, NOTE].join("\n");
}
