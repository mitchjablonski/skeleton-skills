// #75: one-shot Node side of lib/strict-launcher-history.py. Outside host only.
// "inspect" only reads, and can only refuse. "open" runs the library's own locked
// checks, which write lock files and sync, and are the only thing that can accept.
// The reply is one fixed word. No path or store error leaves this process.
import fs from "node:fs";
import path from "node:path";
import { humanRecordInstanceId } from "./strict-anchor-head.mjs";
import { humanAuthorityFile } from "./strict-authority-file.mjs";
import { readOperatorMountPolicy, verifyOperatorStoreMount } from "./strict-operator-mount.mjs";
import { checkRetainedStopReceipt, reopenSelectedHistory } from "./strict-protected-history.mjs";

const STATE = ["projectId", "sessionId", "reviewRoundId", "revision", "reviewVersion", "captureVersion", "phase"];
// These say what the store looks like. Any other error code may be failing storage.
const SHAPE = new Set(["ERR_ENCODING_INVALID_ENCODED_DATA", "ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EACCES", "EPERM"]);

function exists(name) {
  try { fs.lstatSync(name); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function inspect({ plan, selection }) {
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
  return "ready";
}

function open({ plan, selection, savedStop }) {
  // The earlier session has its own store parent. The rest of the plan is this launch's.
  if (savedStop && checkRetainedStopReceipt({ ...plan, storeParent: savedStop.storeParent },
    savedStop.pins) !== "history-checked") return "stop-unconfirmed";
  const { status, enrollment } = reopenSelectedHistory(plan, selection);
  if (status !== "history-checked") return status;
  const root = path.join(plan.storeParent, "history-v1");
  return enrollment.authorityInstanceId === selection.authorityInstanceId &&
    enrollment.authorityDirectory === path.join(root, "authority-v1") &&
    enrollment.captureDirectory === path.join(root, "captures-v1") &&
    enrollment.expectedContext.projectId === selection.projectId &&
    enrollment.expectedContext.sessionId === selection.sessionId ? status : "unexpected-enrollment";
}

let reply;
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  reply = { inspect, open }[input.step](input);
} catch (error) {
  reply = !error?.code || SHAPE.has(error.code) ? "unreadable" : "storage-error";
}
process.stdout.write(JSON.stringify(reply));
