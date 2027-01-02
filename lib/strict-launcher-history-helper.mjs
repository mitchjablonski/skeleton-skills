// #75: one-shot Node side of lib/strict-launcher-history.py. Outside host only.
// "inspect" only reads, and can only refuse. "open" takes the project's lease and runs
// the library's own locked checks, which write lock files and sync, and are the only
// thing that can accept. "check" only reads the project's record again. "close" gives the
// lease back once no writer is left.
// A refusal is one fixed word. No path or store error leaves this process.
import fs from "node:fs";
import path from "node:path";
import { humanRecordInstanceId } from "./strict-anchor-head.mjs";
import { humanAuthorityFile } from "./strict-authority-file.mjs";
import { canOfferApproval } from "./strict-human-authority.mjs";
import { openLauncherEnrollment } from "./strict-launcher-enrollment.mjs";
import { readOperatorMountPolicy, verifyOperatorStoreMount } from "./strict-operator-mount.mjs";
import { checkRetainedStopReceipt, reopenSelectedHistory } from "./strict-protected-history.mjs";

const STATE = ["projectId", "sessionId", "reviewRoundId", "revision", "reviewVersion", "captureVersion", "phase"];
// These say what the store looks like. Any other error code may be failing storage.
const SHAPE = new Set(["ERR_ENCODING_INVALID_ENCODED_DATA", "ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EACCES", "EPERM"]);

function exists(name) {
  try { fs.lstatSync(name); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function inspect({ plan, selection, directory, opens }) {
  // First, so that a second launcher is told this and not what the first one is doing.
  const index = openLauncherEnrollment(directory, selection.projectId).read();
  if (!["closed", "absent"].includes(index.status)) return "not-closed";
  // Here and not after the lease, so that the wrong command leaves the record closed.
  if (index.status === "closed" && index.record.selection.phase !== opens) return opens === "fill" ? "not-approved" : "already-approved";
  const policy = readOperatorMountPolicy(plan);
  if (!policy) return "no-mount-policy";
  const root = path.join(plan.storeParent, "history-v1");
  const authority = path.join(root, "authority-v1");
  for (const dir of [plan.storeParent, root, authority, path.join(root, "captures-v1"), path.join(root, "mount-policy-v1")]) {
    if (!verifyOperatorStoreMount(plan, policy.sha256, dir, fs.lstatSync(dir))) return "wrong-mount";
  }
  // A leftover approval lock is refused by "open", with the same result.
  if (exists(path.join(authority, ".authority-lock"))) return "locked";
  // A receipt only matches a revoked session, and only a live one can be opened
  // here. So any request saved beside this history is unconfirmed.
  const requests = path.join(plan.storeParent, "stop-requests-v1");
  if (exists(requests) && fs.readdirSync(requests).length) return "stop-unconfirmed";
  const record = humanAuthorityFile(authority).readUnlocked();
  if (humanRecordInstanceId(record) !== selection.authorityInstanceId) return "other-enrollment";
  if (record.current.admissions !== "live" ||
      STATE.some(name => record.authority.state[name] !== selection[name])) return "other-selection";
  if (index.status === "absent") return "not-enrolled";
  // The authority could give no code either, but only after the lease, where that is unknown.
  // Reading is enough: a closed record was settled, and no command gives a skeleton more tries.
  // It is live and at this selection, so only a full count is left as the reason.
  if (opens === "skeleton" && selection.phase === "skeleton" && !canOfferApproval(record)) return "codes-used-up";
  return { earlier: index.record.savedStop?.storeParent ?? null };
}

// The lease comes first. The history's own locks fail at once if another launcher holds
// them, so two launchers checking it side by side could both fail with the record open.
function open({ plan, selection, projectIdentity, directory }) {
  const index = openLauncherEnrollment(directory, selection.projectId);
  let lease;
  try {
    lease = index.take({ selection, projectIdentity, storeParent: plan.storeParent });
  } catch (error) {
    return ["busy", "evidence-invalid"].includes(error.code) ? `lease-${error.code}` : "lease-unknown";
  }
  // From here the record is open. Every refusal but one leaves it so, for an operator to settle.
  const { status } = reopenSelectedHistory(plan, selection);
  // A definite refusal that wrote no history. If close() throws, the answer is an error word instead.
  if (status === "approval-change-required") return index.close(lease, selection) === true ? status : "lease-unknown";
  if (status !== "history-checked") return status;
  const { savedStop } = lease;
  // The earlier session has its own store parent. The rest of the plan is this launch's.
  if (savedStop && checkRetainedStopReceipt({ ...plan, storeParent: savedStop.storeParent },
    savedStop.pins) !== "history-checked") return "stop-unconfirmed";
  // The enrollment holds only this selection and paths under this plan, which the adapter has.
  return { lease };
}

// One moment only: nothing stops a change right after it.
function check({ selection, directory, lease }) {
  return openLauncherEnrollment(directory, selection.projectId).check(lease) === true ? "held" : "not-held";
}

// The adapter calls this only once every process of the launch is proven gone. `final` is
// the opening selection, or the state that an approval run's stop phase settled.
function close({ plan, final, directory, lease }) {
  if (reopenSelectedHistory(plan, final).status !== "history-checked") return "history-refused";
  return openLauncherEnrollment(directory, final.projectId).close(lease, final) === true ? "closed" : "lease-unknown";
}

let reply;
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  reply = { inspect, open, check, close }[input.step](input);
} catch (error) {
  reply = !error?.code || SHAPE.has(error.code) ? "unreadable" : "storage-error";
}
process.stdout.write(JSON.stringify(reply));
