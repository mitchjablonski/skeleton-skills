// #75: one-shot Node side of lib/strict-launcher-history.py. Outside host only.
// "inspect" only reads, and can only refuse. "open" takes the project's lease and runs
// the library's own locked checks, which write lock files and sync, and are the only
// thing that can accept. "close" gives the lease back once no writer is left.
// A refusal is one fixed word. No path or store error leaves this process.
import fs from "node:fs";
import path from "node:path";
import { humanRecordInstanceId } from "./strict-anchor-head.mjs";
import { humanAuthorityFile } from "./strict-authority-file.mjs";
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

function inspect({ plan, selection, directory }) {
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
  const index = openLauncherEnrollment(directory, selection.projectId).read();
  if (index.status === "absent") return "not-enrolled";
  if (index.status !== "closed") return "not-closed";
  return { earlier: index.record.savedStop?.storeParent ?? null };
}

function open({ plan, selection, projectIdentity, directory }) {
  const before = reopenSelectedHistory(plan, selection).status;
  // The one definite refusal here. Found first, it doesn't leave the project's record open.
  if (before === "approval-change-required") return before;
  let lease;
  try {
    lease = openLauncherEnrollment(directory, selection.projectId).take({ selection, projectIdentity, storeParent: plan.storeParent });
  } catch (error) {
    return before === "history-checked" && ["busy", "evidence-invalid"].includes(error.code) ? `lease-${error.code}` : "lease-unknown";
  }
  // From here the record is open. Every refusal leaves it so, for an operator to settle.
  if (before !== "history-checked") return before;
  const { savedStop } = lease;
  // The earlier session has its own store parent. The rest of the plan is this launch's.
  if (savedStop && checkRetainedStopReceipt({ ...plan, storeParent: savedStop.storeParent },
    savedStop.pins) !== "history-checked") return "stop-unconfirmed";
  // Again, now that no other launch can take the project. Its enrollment holds only this
  // selection and the paths under this plan, which the adapter already has.
  return reopenSelectedHistory(plan, selection).status === "history-checked" ? { lease } : "history-changed";
}

// The adapter calls this only once every process of the launch is proven gone.
function close({ plan, selection, directory, lease }) {
  if (reopenSelectedHistory(plan, selection).status !== "history-checked") return "history-refused";
  return openLauncherEnrollment(directory, selection.projectId).close(lease, selection) === true ? "closed" : "lease-unknown";
}

let reply;
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  reply = { inspect, open, close }[input.step](input);
} catch (error) {
  reply = !error?.code || SHAPE.has(error.code) ? "unreadable" : "storage-error";
}
process.stdout.write(JSON.stringify(reply));
