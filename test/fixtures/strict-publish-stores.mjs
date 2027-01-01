// #75: one approved round, filled once, admissions revoked, and a finalization receipt
// for generation 1, with empty output and publication stores. The same stores as the
// publish helper's own test builds.
import { storeRoot } from "../ext4-store-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { createCaptureStore } from "../../lib/strict-capture-store.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../../lib/strict-completion-content.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY as policy } from "../../lib/strict-enumeration.mjs";
import { createHumanAuthorityStore } from "../../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../../lib/strict-human-command.mjs";
import { createStrictOutputStore } from "../../lib/strict-output-store.mjs";
import { enrollStrictProtectedPublicationStore } from "../../lib/strict-protected-publication.mjs";
import { createStrictStopReceiptStore, STOP_RECEIPT_FORMAT } from "../../lib/strict-stop-receipt-store.mjs";

export function publishStores(t, context) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-publish-stores-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = name => path.join(root, name);
  const stage = dir("stage");
  fs.mkdirSync(stage);
  const file = path.join(stage, "file.js");
  const capture = () => {
    const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { return captureStrictManifest(fd, [{ path: "file.js", mode: "fenced" }]); } finally { fs.closeSync(fd); }
  };
  const body = work => `// SKEL[1] body\n${work}\n// /SKEL[1]\n`;
  fs.writeFileSync(file, body("throw Error('SKEL_TODO');"));
  const captures = createCaptureStore(dir("captures"));
  const approved = captures.put(capture());
  const state = { ...context, protocolVersion: 2, phase: "skeleton", revision: 0, reviewVersion: approved.shapeVersion,
    captureVersion: approved.captureVersion, approvedVersion: null, approvedCaptureVersion: null };
  const writer = createHumanAuthorityStore(dir("authority"), { state, policy: {
    policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10,
  } }, { captureStore: captures, observeUnderLock: capture, keyBytes: () => Buffer.alloc(32, 7) });
  const key = JSON.parse(fs.readFileSync(path.join(dir("authority"), "human-authority.json"), "utf8")).epochs.at(-1).keyHex;
  assert.equal(writer.verifyAndCommit({ requestId: "approve", action: "approve",
    code: deriveHumanCode(state, "approve", Buffer.from(key, "hex")) }).kind, "committed");
  fs.writeFileSync(file, body("return 2;"));
  const final = captures.put(validateStrictCaptureWithoutPlaceholders(capture()));
  assert.equal(writer.endSession({ requestId: "end" }).kind, "admissions-revoked");
  const stops = createStrictStopReceiptStore(dir("stop"), context);
  stops.registerGeneration(1);
  const init = { pid: 1002, startTime: "12346" };
  stops.recordStopReceipt({ format: STOP_RECEIPT_FORMAT, ...context, generationSequence: 1,
    finalCaptureVersion: final.captureVersion, bootId: "12345678-1234-4234-8234-123456789abc", pidNs: "pid:[4026531836]",
    sinceTicks: 100, outer: { pid: 1001, startTime: "12345" }, init, members: [{ role: "init", ...init }, { role: "worker", pid: 1003, startTime: "12347" }],
    wrapperExit: { reaped: true, code: 0, signal: null }, provedMembersExited: ["init", "worker"], namespaceScanEmpty: true,
    provedAtBootNs: 987654322, stopKind: "finalization-graceful" });
  createStrictOutputStore(dir("output"));
  enrollStrictProtectedPublicationStore(dir("publication"), { projectId: context.projectId, outputDirectory: dir("output"),
    lookupEnrollment: () => ({ authorityDirectory: dir("authority"), captureDirectory: dir("captures") }) });
  const snapshot = () => ["authority/human-authority.json", "publication/publication-journal", "publication/current.json"]
    .map(name => fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name)).toString("hex") : null);
  return { root, dir, approved, final, policy, snapshot };
}
