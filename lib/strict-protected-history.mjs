// Outside host only. The launcher owns the final plan, trusted synchronous
// prompt and store operations. Never expose these hooks to a request or
// route the prompt to agent stdio. This does not establish seat trust.
import fs from "node:fs";
import path from "node:path";
import { prepareProtectedHistoryV1 } from "./strict-directories.mjs";
import { lockMountApproval } from "./strict-mount-approval.mjs";
import { readOperatorMountPolicy, verifyOperatorStoreMount } from "./strict-operator-mount.mjs";

// Printable ASCII only. JSON also distinguishes literal backslashes from
// escaped control characters. Escape non-ASCII code units, including bidi.
const display = value => JSON.stringify(value).replace(/[^ -~]/g,
  c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
function describe(policy) {
  return [
    "  Mount " + display(policy.expected.mountPoint),
    "  Filesystem " + display(policy.expected.type),
    "  Source " + display(policy.expected.source),
    "  SHA-256 " + policy.sha256,
  ];
}
function requireConfirmation(prompt, root, previous, proposed) {
  const reply = "approve " + proposed.sha256.slice(0, 12);
  const lines = [
    previous ? "Change the approved history mount?" : "Approve the first history mount?",
    "History " + display(root),
    ...(previous ? ["Previously approved", ...describe(previous)] : []),
    "Proposed", ...describe(proposed),
    "Compare these values with the independently provisioned host policy.",
    "Type " + reply + " to confirm. Any other reply cancels.",
  ];
  if (typeof prompt !== "function" || prompt(lines.join("\n")) !== reply) throw Error("cancelled");
}

// One synchronous host transaction. Never reuse its result as a grant.
// Enroll creates the layout and the host operation creates the two absent
// stores. Reopen never rotates. Rotate requires an existing valid receipt.
// Require the exact result === "history-checked". All outcomes are strings,
// including refusals. Never branch on the result's truthiness.
export function withProtectedHistory(input, { operation, prompt, use }) {
  let outcome = "history-refused";
  try {
    if (!["enroll", "reopen", "rotate"].includes(operation) || typeof use !== "function" ||
        !Array.isArray(input.writableBinds)) throw Error("invalid operation");
    const plan = Object.freeze({ ...input, writableBinds: Object.freeze([...input.writableBinds]) });
    const candidate = readOperatorMountPolicy(plan);
    if (!candidate) throw Error("no policy");
    const parent = plan.storeParent, root = path.join(parent, "history-v1");
    const firstEnrollment = operation === "enroll";
    const parentId = fs.lstatSync(parent);
    function check(dir, identity) {
      if (!verifyOperatorStoreMount(plan, candidate.sha256, dir, identity)) throw Error("mount changed");
    }
    check(parent, parentId);
    if (firstEnrollment) {
      try { fs.lstatSync(root); throw Error("already enrolled"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      outcome = "approval-declined";
      requireConfirmation(prompt, root, null, candidate);
      outcome = "history-refused";
      check(parent, parentId);
      outcome = "history-reconciliation-required";
    }
    const layout = prepareProtectedHistoryV1(root, { firstEnrollment });
    const rootId = fs.lstatSync(root);
    check(root, rootId);
    const stores = firstEnrollment ? [] : [layout.authority, layout.captures].map(dir => [dir, fs.lstatSync(dir)]);
    const lock = lockMountApproval(layout, { create: firstEnrollment });
    try {
      const policyId = fs.lstatSync(layout.policy);
      function verify() {
        check(parent, parentId);
        check(root, rootId);
        check(layout.policy, policyId);
        if (!firstEnrollment) {
          prepareProtectedHistoryV1(root);
          for (const [dir, identity] of stores) check(dir, identity);
        }
      }
      verify();
      const old = lock.previous;
      if (operation === "rotate") {
        if (old.sha256 === candidate.sha256) throw Error("unchanged policy");
        outcome = "approval-declined";
        requireConfirmation(prompt, root, old, candidate);
        outcome = "history-refused";
        verify();
        const current = lock.current();
        if (current.sha256 !== old.sha256 || current.revision !== old.revision) throw Error("stale approval");
      } else if (!firstEnrollment && old.sha256 !== candidate.sha256) {
        outcome = "approval-change-required";
        throw Error("changed policy");
      }
      outcome = "history-reconciliation-required";
      const receipt = operation === "reopen" ? old : lock.publish(candidate);
      verify();
      if (use(layout) !== true) throw Error("store operation incomplete");
      if (firstEnrollment) prepareProtectedHistoryV1(root);
      verify();
      const final = lock.current();
      if (final.sha256 !== candidate.sha256 || final.revision !== receipt.revision) throw Error("receipt changed");
    } finally {
      try { lock.release(); }
      catch { outcome = "history-reconciliation-required"; throw Error("release failed"); }
    }
    return "history-checked";
  } catch {
    // No raw paths, prompt replies or store errors cross this boundary.
    return outcome;
  }
}
