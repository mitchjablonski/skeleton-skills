// Outside host only. The launcher owns the final plan, trusted synchronous
// prompt and store operations. Never expose these hooks to a request or
// route the prompt to agent stdio. This does not establish seat trust.
import fs from "node:fs";
import path from "node:path";
import { types } from "node:util";
import { createHash } from "node:crypto";
import { canonicalAnchorJson, humanRecordInstanceId } from "./strict-anchor-head.mjs";
import { humanAuthorityFile, stopRequestFile } from "./strict-authority-file.mjs";
import { authorityBinding } from "./strict-authority-binding.mjs";
import { openCaptureStore } from "./strict-capture-store.mjs";
import { openStrictStopReceiptStore, withActiveStopGeneration } from "./strict-stop-receipt-store.mjs";
import { parseStopReceiptRequest } from "./strict-stop-receipt-child.mjs";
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
export function withProtectedHistory(input, { operation, prompt, use, beforeCreate }) {
  let outcome = "history-refused";
  try {
    if (!["enroll", "reopen", "rotate"].includes(operation) || typeof use !== "function" ||
        (beforeCreate !== undefined && (operation !== "enroll" || typeof beforeCreate !== "function")) ||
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
      // The first-enrollment host reserves its project only after consent,
      // but must persist the attempt before creating any history.
      if (beforeCreate !== undefined) {
        if (beforeCreate() !== true) throw Error("enrollment not reserved");
        check(parent, parentId);
      }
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
      if (use(layout, check) !== true) throw Error("store operation incomplete");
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

const FILL_FIELDS = ["projectId", "sessionId", "reviewRoundId", "revision", "reviewVersion", "captureVersion"];

// Independently supplied host pins, never reconstructed from either store.
// The slot excludes both digests so a conflicting record cannot occupy a
// second slot for the same generation.
const STOP_FIELDS = ["projectId", "sessionId", "reviewRoundId", "generationSequence"];
function custody(input) {
  if (!input || typeof input !== "object" || types.isProxy(input)) return null;
  const names = [...STOP_FIELDS, "instanceId", "requestSha256"];
  if (Reflect.ownKeys(input).length !== names.length) return null;
  const pins = {};
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(input, name);
    if (!field?.enumerable || !("value" in field)) return null;
    pins[name] = field.value;
  }
  const { instanceId, requestSha256, ...identity } = pins;
  const generation = identity.generationSequence;
  if (![instanceId, requestSha256].every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)) ||
      ![identity.projectId, identity.sessionId, identity.reviewRoundId].every(x =>
        typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(x)) ||
      !Number.isSafeInteger(generation) || generation < 1 || generation > 1_000_000) return null;
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const slot = hash(canonicalAnchorJson(identity));
  const prefix = Buffer.from(instanceId + "\n");
  function decode(bytes) {
    const receipt = parseStopReceiptRequest(bytes);
    if (!receipt || !STOP_FIELDS.every(name => receipt[name] === identity[name]) ||
        hash(bytes) !== requestSha256) return null;
    return receipt;
  }
  function access(layout, check, use) {
    const dir = path.join(path.dirname(layout.root), "stop-requests-v1");
    const prior = fs.lstatSync(dir);
    check(dir, prior);
    const result = use(stopRequestFile(dir, slot));
    check(dir, prior);
    return result;
  }
  return { instanceId, prefix, decode, access };
}

// Only "history-checked" acknowledges custody. A failure may have consumed
// the slot. Never retry, replace or remove it, even after a lost response.
export function retainProtectedStopRequest(plan, pins, requestBytes) {
  const record = custody(pins);
  const expected = record?.decode(requestBytes);
  if (!expected) return "history-refused";
  const bytes = Buffer.concat([record.prefix, requestBytes]);
  return withProtectedHistory(plan, {
    operation: "reopen",
    use: (layout, check) => withStopDirectory(layout, check, expected, (dir, context) =>
      withActiveStopGeneration(dir, context, record.instanceId, expected.generationSequence,
        () => record.access(layout, check, file => {
          file.create(bytes);
          return true;
        }))),
  });
}

export function checkRetainedStopReceipt(plan, pins) {
  const record = custody(pins);
  if (!record) return "history-refused";
  return withProtectedHistory(plan, {
    operation: "reopen",
    use: (layout, check) => record.access(layout, check, file => {
      const bytes = file.read();
      if (!bytes || !record.prefix.equals(bytes.subarray(0, record.prefix.length))) return false;
      const expected = record.decode(bytes.subarray(record.prefix.length));
      return !!expected && matchesStopReceipt(layout, check, record.instanceId, expected);
    }),
  });
}

// One private supervisor frame, through EOF. No paths, plans, request bytes
// or store diagnostics go back to the parent. This never calls the writer.
export async function receiveStopHistoryCheck(input) {
  try {
    const bytes = Buffer.alloc(41 * 1024);
    let length = 0;
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || chunk.length > bytes.length - length) return "history-refused";
      length += chunk.copy(bytes, length);
    }
    const frame = bytes.subarray(0, length);
    const { plan, pins } = JSON.parse(frame.toString("utf8"));
    if (!plan || !pins || !frame.equals(Buffer.from(JSON.stringify({ plan, pins })))) return "history-refused";
    return checkRetainedStopReceipt(plan, pins);
  } catch {
    return "history-refused";
  }
}

// Comparison only. The outside host must retain the exact request bytes and
// enrollment pin independently of the store being checked, and exclude all
// writers. Never infer either from the newly opened files. Nothing here
// clears a supervisor's outstanding operations or mints a restart proof.
// "history-checked" reports a visible match and successful syncs in this
// check. After a storage error stop writers and check storage health first.
// A later read or sync cannot prove the earlier write durable.
export function checkProtectedStopReceipt(plan, expectedInstanceId, requestBytes) {
  const expected = parseStopReceiptRequest(requestBytes);
  if (!expected) return "history-refused";
  if (typeof expectedInstanceId !== "string" || !/^[a-f0-9]{64}$/.test(expectedInstanceId)) return "history-refused";
  return withProtectedHistory(plan, {
    operation: "reopen",
    use: (layout, check) => matchesStopReceipt(layout, check, expectedInstanceId, expected),
  });
}

/** One locked step on this round's enrolled stop store, behind the same policy checks. */
export function withProtectedStopStore(plan, context, use) {
  return withProtectedHistory(plan, {
    operation: "reopen",
    use: (layout, check) => withStopDirectory(layout, check, context, use),
  });
}

function withStopDirectory(layout, check, { projectId, sessionId, reviewRoundId }, use) {
  const context = { projectId, sessionId, reviewRoundId };
  const name = createHash("sha256").update(canonicalAnchorJson(context)).digest("hex");
  const parent = path.join(path.dirname(layout.root), "stop-v1");
  const dir = path.join(parent, name);
  function pin(location, prior) {
    const info = fs.lstatSync(location);
    if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o7777) !== 0o700) {
      throw Error("unsafe stop directory");
    }
    check(location, prior ?? info);
    return info;
  }
  const parentId = pin(parent), dirId = pin(dir);
  const result = use(dir, context);
  pin(parent, parentId);
  pin(dir, dirId);
  return result;
}

function matchesStopReceipt(layout, check, expectedInstanceId, expected) {
  return withStopDirectory(layout, check, expected, (dir, context) =>
    matchesStoredReceipt(layout, dir, context, expectedInstanceId, expected));
}

function matchesStoredReceipt(layout, dir, context, expectedInstanceId, expected) {
  const { projectId, sessionId, reviewRoundId, generationSequence, finalCaptureVersion } = expected;
  const file = humanAuthorityFile(layout.authority);
  const release = file.acquireLock();
  try {
    const record = file.read();
    const state = record.authority.state;
    if (record.current.admissions !== "revoked" || state.phase !== "fill" ||
        state.projectId !== projectId || state.sessionId !== sessionId || state.reviewRoundId !== reviewRoundId) {
      return false;
    }
    openCaptureStore(layout.captures).get(finalCaptureVersion);
    const found = openStrictStopReceiptStore(dir, context).readFinalizationReceipt({
      expectedInstanceId, generationSequence, finalCaptureVersion,
    });
    if (!found || found.stopEvidenceVersion !== expected.stopEvidenceVersion) return false;
    file.sync();
  } finally {
    release();
  }
  return true;
}

// Host-only restart precondition. The trusted supervisor supplies its pinned
// selection, never a request, a project path or the previous console's choice.
// As above, require === "history-checked". No approval, stop proof, command
// handle or key leaves this check. A fresh supervisor still owes independent
// reconciliation of outstanding writes before permitting any new admission.
export function checkProtectedFillHistory(plan, selection) {
  return reopenSelection(plan, selection, "fill").status;
}

// The outside host pins the phase as well as the round and capture. Return
// the enrolled paths only after mount verification and lock release succeed.
// This is a point-in-time check, never a capability to skip a later reopen.
export function reopenSelectedHistory(plan, selection) {
  return reopenSelection(plan, selection, null);
}

/** The opposite of a reopen: "history-ended" for the same pinned selection, but ended by its
 * person, under the same locks and sync. It never says "history-checked", which could
 * pass for a reopen. */
export function checkEndedHistory(plan, selection) {
  const { status } = reopenSelection(plan, selection, null, "revoked");
  return status === "history-checked" ? "history-ended" : status;
}

function reopenSelection(plan, selection, requiredPhase, admissions = "live") {
  const fields = requiredPhase ? FILL_FIELDS : [...FILL_FIELDS, "phase", "authorityInstanceId"];
  const refused = { status: "history-refused" };
  if (!selection || typeof selection !== "object" || types.isProxy(selection) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(selection)) ||
      Reflect.ownKeys(selection).length !== fields.length) return refused;
  const expected = Object.create(null);
  for (const name of fields) {
    const field = Object.getOwnPropertyDescriptor(selection, name);
    if (!field?.enumerable || !Object.hasOwn(field, "value") ||
        (name === "revision" ? !Number.isSafeInteger(field.value) : typeof field.value !== "string")) {
      return refused;
    }
    expected[name] = field.value;
  }
  const phase = requiredPhase ?? expected.phase;
  if (phase !== "skeleton" && phase !== "fill") return refused;
  if (!requiredPhase && !/^[a-f0-9]{64}$/.test(expected.authorityInstanceId)) return refused;
  let enrollment;
  const status = withProtectedHistory(plan, {
    operation: "reopen",
    use(layout) {
      const file = humanAuthorityFile(layout.authority);
      const release = file.acquireLock();
      try {
        // read() verifies the full replay. Keep the authority locked across
        // the capture read, which decodes and rehashes the actual stored bytes.
        const record = file.read();
        if (!requiredPhase && humanRecordInstanceId(record) !== expected.authorityInstanceId) return false;
        const state = record.authority.state;
        if (record.current.admissions !== admissions || state.phase !== phase ||
            !FILL_FIELDS.every(name => state[name] === expected[name])) return false;
        if (phase === "fill" ? (state.approvedVersion !== state.reviewVersion ||
            state.approvedCaptureVersion !== state.captureVersion) :
            (state.approvedVersion !== null || state.approvedCaptureVersion !== null)) return false;
        const capture = openCaptureStore(layout.captures).get(state.captureVersion);
        if (capture.shapeVersion !== state.reviewVersion) return false;
        file.sync();
        enrollment = Object.freeze({
          binding: authorityBinding(state),
          authorityInstanceId: expected.authorityInstanceId,
          authorityDirectory: layout.authority,
          captureDirectory: layout.captures,
          expectedContext: Object.freeze({ projectId: expected.projectId, sessionId: expected.sessionId }),
        });
        return true;
      } finally {
        release();
      }
    },
  });
  return status === "history-checked" ? { status, enrollment } : { status };
}
