import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { createCaptureStore } from "../../lib/strict-capture-store.mjs";
import { createControlConsole } from "../../lib/strict-control-console.mjs";
import { prepareDurableHistory } from "../../lib/strict-directories.mjs";
import { enumerateStrictManifest } from "../../lib/strict-enumeration.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../../lib/strict-human-authority.mjs";
import { createHumanAuthorityStore } from "../../lib/strict-human-authority-store.mjs";
import { deriveHumanCode } from "../../lib/strict-human-command.mjs";
import { Fail } from "./strict-browser-fixture.mjs";
import { FIXTURE_CONTEXT, FIXTURE_PLAN } from "./strict-candidate-inner.mjs";
import { readOperatorApproval } from "./strict-operator-terminal-input.mjs";
import { STATE_DIRECTORY } from "./strict-real-seat-paths.mjs";
import { requireQuietTerminal } from "./strict-real-seat-rehearsal.mjs";
import { phaseEnd, phaseStart } from "./strict-phase-log.mjs";

const DRIVER = fileURLToPath(new URL("./strict-real-seat-restart.py", import.meta.url));
const REFUSED = Object.freeze({ kind: "rejected", code: "unavailable" });
const SUCCESS = "real-seat-contained-restart-passed";
const INTERACTIVE_SUCCESS = "real-seat-interactive-restart-passed";
const RELAY_REFUSALS = new Map([
  [40, "interactive-agent-pane-closed"],
  [41, "interactive-agent-input-refused"],
  [42, "interactive-agent-not-ready"],
  [43, "interactive-agent-channel-refused"],
  [44, "interactive-agent-turn-missing"],
]);
export const WITHHELD_REPORT_LIMIT = 128;
export const STEP_DEADLINE_MS = Object.freeze({ "1": 130_000, "2": 250_000 });
export const REASK_MARGIN_MS = 10_000;
export const REASK_MIN_TIMEOUT_MS = 5_000;
export const REASK_QUIET_MS = 50;
export const REASK_CONFIRM_WORD = "confirm";

export function renderIdleWithheldNotice(generation, kind, count) {
  const detail = count === 0 ? "" : ` (${count} withheld ${count === 1 ? "byte" : "bytes"})`;
  return `The agent pane may be hiding output for worker ${generation}: the filter was inside ${kind.toUpperCase()}${detail} when output paused. Check the pane, then answer again.\n`;
}

export function parseWithheldLines(lines) {
  const idleByGen = new Map();
  const endReports = [];
  let maxIdleGen = 0;
  let lastEndGen = 0;
  for (const line of lines) {
    const idleMatch = /^idle ([12]) (osc|dcs|apc|pm|sos|csi|escape) (0|[1-9][0-9]{0,15})$/.exec(line);
    if (idleMatch) {
      const generation = idleMatch[1];
      const genNum = Number(generation);
      const count = Number(idleMatch[3]);
      if (!Number.isSafeInteger(count) || genNum <= maxIdleGen || genNum <= lastEndGen || idleByGen.has(generation)) return null;
      maxIdleGen = genNum;
      idleByGen.set(generation, { generation, kind: idleMatch[2], count });
      continue;
    }
    const endMatch = /^([12]) (osc|dcs|apc|pm|sos|csi|escape) (0|[1-9][0-9]{0,15})$/.exec(line);
    if (!endMatch) return null;
    const genNum = Number(endMatch[1]);
    const count = Number(endMatch[3]);
    if (!Number.isSafeInteger(count) || genNum <= lastEndGen || genNum < maxIdleGen || endReports.length >= 2) return null;
    lastEndGen = genNum;
    endReports.push([endMatch[1], endMatch[2], endMatch[3]]);
  }
  return { idleByGen, endReports };
}

export function renderWithheldReports(buffer, output) {
  const lines = buffer.toString("latin1").split("\n");
  if (lines.pop() !== "") return;
  const parsed = parseWithheldLines(lines);
  if (!parsed) return;
  for (const [generation, kind, count] of parsed.endReports) {
    output.write(`Agent pane output may be incomplete for worker ${generation}. The filter ended inside ${kind.toUpperCase()} with ${count} withheld bytes.\n`);
  }
}

function prepareReview(scratch) {
  const candidate = path.join(scratch, "candidate");
  fs.mkdirSync(candidate, { mode: 0o700 });
  for (const [name, body] of [["context.txt", FIXTURE_CONTEXT], ["plan.js", FIXTURE_PLAN]]) {
    fs.writeFileSync(path.join(candidate, name), body, { flag: "wx", mode: 0o600 });
  }
  function observe() {
    const fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const { manifest } = enumerateStrictManifest(fd);
      return captureStrictManifest(fd, manifest);
    } finally {
      fs.closeSync(fd);
    }
  }
  const durable = prepareDurableHistory(path.join(scratch, "history"), { firstEnrollment: true });
  const captureStore = createCaptureStore(durable.captures);
  const capture = captureStore.put(observe());
  const state = Object.freeze({
    protocolVersion: 2, projectId: "binding-fixture", sessionId: "selected", reviewRoundId: "round",
    phase: "skeleton", revision: 0, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
    approvedVersion: null, approvedCaptureVersion: null,
  });
  const { revision, ...viewState } = state;
  const binding = Object.freeze({ ...viewState, phase: "scaffold", pendingNotes: false });
  const policy = { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4,
    commandCap: 20, authorityCap: 10 };
  const key = randomBytes(32);
  try {
    const authority = createHumanAuthorityStore(durable.authority, { state, policy }, {
      captureStore, observeUnderLock: observe, keyBytes: () => key,
    });
    const approve = Object.freeze({ code: deriveHumanCode(state, "approve", key),
      revision, reviewVersion: binding.reviewVersion, captureVersion: binding.captureVersion });
    return { binding, capture, authority, approve };
  } finally {
    key.fill(0);
  }
}

async function waitForExit(exited, ms) {
  let timer;
  try {
    return await Promise.race([exited, new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runNamespace({ scratch, receipt, terminalPin, review, output, control, client, terminal, input, confirmAgent, quietMs = REASK_QUIET_MS, now = () => performance.now() }, spawnDriver = spawn) {
  const { signal, windowCurrent, confirmRestart, confirmRetained } = control;
  const { reviewVersion, captureVersion } = review.binding;
  const clientArgs = client ? [client.path, client.pin, terminal] : [];
  const child = spawnDriver("/usr/bin/python3", ["-I", DRIVER, scratch, process.execPath, receipt,
    terminalPin, reviewVersion, captureVersion, ...clientArgs], {
    detached: true, env: {}, stdio: client ? ["pipe", "pipe", "ignore", "pipe"] : ["pipe", "pipe", "ignore"],
  });
  // Status is advisory and travels on a host-only pipe, separate from prompt steps and pane text.
  const withheldReports = Buffer.alloc(WITHHELD_REPORT_LIMIT);
  let reportLength = 0;
  let idleByGen = new Map();
  let idleValid = true;
  const reportPipe = child.stdio?.[3];
  reportPipe?.on("data", (bytes) => {
    if (reportLength === null) return;
    if (bytes.length > withheldReports.length - reportLength) {
      reportLength = null;
      idleValid = false;
      idleByGen.clear();
      return;
    }
    bytes.copy(withheldReports, reportLength);
    reportLength += bytes.length;
    const completed = withheldReports.subarray(0, reportLength).toString("latin1");
    const lastNl = completed.lastIndexOf("\n");
    if (lastNl !== -1) {
      const parsed = parseWithheldLines(completed.slice(0, lastNl).split("\n"));
      if (!parsed) {
        idleValid = false;
        idleByGen.clear();
      } else if (idleValid) {
        idleByGen = parsed.idleByGen;
      }
    }
  });
  reportPipe?.once("error", () => { reportLength = null; idleValid = false; idleByGen.clear(); });
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve({ code: 1 }));
    child.once("close", (code) => resolve({ code }));
  });
  const driverEnded = new AbortController();
  const driverRefused = () => driverEnded.abort(new Fail("contained-restart-refused"));
  child.once("error", driverRefused);
  child.once("exit", driverRefused);
  const promptSignal = AbortSignal.any([signal, driverEnded.signal]);
  const stop = () => child.stdin.destroy();
  child.stdin.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const steps = ["1", "R", "2"];
  let phase = 0;
  let permitted = 0;
  let failed = false;
  let failure;
  try {
    for await (const data of child.stdout) {
      const step = data.toString("latin1");
      if (signal.aborted || !windowCurrent()) throw new Fail("wslg-owned-window-lost");
      if (step === "W" && ++permitted <= 12) {
        child.stdin.write("y");
        continue;
      }
      if (step !== steps[phase] || phase >= steps.length) throw new Fail("contained-restart-protocol-refused");
      phase++;
      const stepArrivedAt = step === "1" || step === "2" ? now() : 0;
      if (step === "1") output.write("First contained worker is running from the approved capture.\n");
      if (step === "R") {
        // X8: the driver reports "R" once the stop is proven; restart runs from
        // that proof to the new worker's readiness.
        phaseEnd("stop");
        phaseStart("restart");
        output.write("The first worker stopped. Confirm the retained review before restart.\n");
        await confirmRestart(promptSignal);
      }
      if (step === "2") {
        phaseEnd("restart");
        output.write("A new contained worker is running from the same approved capture.\n");
        await confirmRetained(promptSignal);
      }
      driverEnded.signal.throwIfAborted();
      if (client && (step === "1" || step === "2")) {
        // Absolute paths: the relay accepts only this exact pane command (#270).
        // env -i: the relay refuses a pane with NODE_OPTIONS or LD_* set, and the
        // pane reads no environment, so start it clean whatever the shell exports.
        const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
        const pane = fileURLToPath(new URL("./strict-real-seat-agent-pane.mjs", import.meta.url));
        output.write(`In a separate WSL tab run: /usr/bin/env -i ${quote(process.execPath)} ${quote(pane)} ${quote(`${scratch}/agent.sock`)}\n`);
        const confirmed = await confirmAgent("Did the separate agent pane show its expected reply?", promptSignal);
        driverEnded.signal.throwIfAborted();
        if (!confirmed)
          throw new Fail("interactive-agent-witness-refused");
        const idle = idleValid ? idleByGen.get(step) : null;
        if (idle) {
          const quiet = await requireQuietTerminal(input, quietMs, promptSignal);
          driverEnded.signal.throwIfAborted();
          if (!quiet)
            throw new Fail("interactive-agent-witness-refused");
          output.write(renderIdleWithheldNotice(idle.generation, idle.kind, idle.count));
          const remainingMs = STEP_DEADLINE_MS[step] - (now() - stepArrivedAt) - REASK_MARGIN_MS;
          if (!Number.isFinite(remainingMs) || remainingMs < REASK_MIN_TIMEOUT_MS)
            throw new Fail("interactive-agent-witness-refused");
          const reconfirmed = await confirmAgent("Did the separate agent pane show its expected reply?",
            promptSignal, Math.min(120_000, Math.floor(remainingMs)), REASK_CONFIRM_WORD);
          driverEnded.signal.throwIfAborted();
          if (!reconfirmed)
            throw new Fail("interactive-agent-witness-refused");
        }
      }
      if (signal.aborted || !windowCurrent()) throw new Fail("wslg-owned-window-lost");
      // X8: the host's answer to "1" releases the driver's graceful stop of the
      // first worker, so stop runs from this write to the driver's "R" proof.
      if (step === "1") phaseStart("stop");
      child.stdin.write("y");
    }
  } catch (error) {
    failed = true;
    failure = driverEnded.signal.aborted ? driverEnded.signal.reason : error;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
  const status = await waitForExit(exited, 25_000);
  if (!status || status.code === 125 || status.code === null)
    throw new Fail("real-seat-cleanup-unproven");
  if (reportLength) {
    // Reporting a transcript diagnostic must not replace the driver's outcome.
    try { renderWithheldReports(withheldReports.subarray(0, reportLength), output); } catch {}
  }
  if (RELAY_REFUSALS.has(status.code)) throw new Fail(RELAY_REFUSALS.get(status.code));
  if (failed) throw failure;
  if (status.code !== 0 || phase !== steps.length) throw new Fail("contained-restart-refused");
}

/**
 * Holds the console's parsed Recorded line from readOperatorApproval, for the
 * run's result packet (#78, sts-1j7b). Only the commit echo's shape is kept.
 */
export function approvalRecorder() {
  let value = null;
  return Object.freeze({
    onRecorded(recorded) {
      if (recorded && typeof recorded === "object" && recorded.action === "approve"
          && /^[0-9a-f]{12}$/.test(recorded.shapePrefix ?? "") && /^[0-9a-f]{12}$/.test(recorded.capturePrefix ?? "")
          && Number.isSafeInteger(recorded.revision) && recorded.revision > 0 && typeof recorded.at === "string")
        value = recorded;
    },
    recorded: () => value,
  });
}

// The approval refusal code. After Enter, an authority answer that leaves the
// console holding the request (unavailable, record-unreadable, a throw or a
// malformed reply) means the outcome is unknown: the store may be locked,
// staged or unreadable. So does an authority commit that still ends without
// acceptance (the launcher's own check failed, or the terminal was lost after
// the handler returned): the record has changed. Both get their own code, so
// the operator doesn't take them for a mistyped or cancelled line. Anything
// else, including a refusal by the wrapper before the authority is reached,
// stays a plain refusal.
export const APPROVAL_REFUSED = "protected-operator-approval-refused";
export const APPROVAL_OUTCOME_UNKNOWN = "protected-operator-approval-outcome-unknown";
export function approvalRefusal(reachedAuthority, console, authorityCommitted = false) {
  let kept = null;
  try { kept = console?.kept?.() ?? null; } catch { kept = null; }
  return reachedAuthority === true && (kept !== null || authorityCommitted === true)
    ? APPROVAL_OUTCOME_UNKNOWN : APPROVAL_REFUSED;
}

export function configureContainedRun(workspace, receipt, terminalPin, client = null) {
  if (typeof workspace !== "string" || !STATE_DIRECTORY.test(workspace)
      || !path.isAbsolute(receipt ?? "") || !/^[0-9a-f]{64}$/.test(terminalPin ?? "")
      || (client && (!path.isAbsolute(client.path ?? "") || !/^[0-9a-f]{64}$/.test(client.pin ?? ""))))
    throw new Fail("contained-runtime-selection-invalid");
  const recorder = approvalRecorder();
  return {
    success: client ? INTERACTIVE_SUCCESS : SUCCESS,
    recorded: recorder.recorded,
    prepare({ input, output, interactive, confirmAgent }) {
      const entry = fs.lstatSync(workspace);
      if (!entry.isDirectory() || entry.uid !== process.getuid() || (entry.mode & 0o7777) !== 0o700
          || fs.realpathSync(workspace) !== workspace || fs.readdirSync(workspace).length !== 0)
        throw new Fail("contained-workspace-untrusted");
      const review = prepareReview(workspace);
      const { authority, binding, capture, approve } = review;
      let terminal;
      if (client) {
        const fd = fs.fstatSync(input.fd, { bigint: true });
        terminal = `${fd.dev}:${fd.ino}:${fd.rdev}`;
      }
      let committed = false, reachedAuthority = false, authorityCommitted = false, stillUnknown = false;
      return {
        review: { binding, read: () => ({ binding, capture, codes: committed ? {} : { approve } }) },
        async exercise(control) {
          const console = createControlConsole({
            newRequestId: randomUUID,
            authority: {
              state: authority.state,
              verifyAndCommit(request) {
                if (control.signal.aborted || !control.windowCurrent() || committed || request.action !== "approve")
                  return REFUSED;
                reachedAuthority = true;
                const result = authority.verifyAndCommit(request);
                // The store answered committed, whatever the launcher's own check says next.
                authorityCommitted = result?.kind === "committed";
                committed = result.kind === "committed" && result.action === "approve" && result.revision === 1
                  && result.reviewVersion === binding.reviewVersion && result.captureVersion === binding.captureVersion;
                return result;
              },
              // One fixed capture: recapture is refused before the console
              // (sts-y2ix), and this stays as the backstop.
              recapture: () => REFUSED,
              // end closes new decision admission in the real store, so a
              // kept approval can be given up cleanly (sts-y2ix).
              endSession(request) {
                if (control.signal.aborted || !control.windowCurrent()) return REFUSED;
                return authority.endSession(request);
              },
            },
          });
          // Set when a recovery ends with the approval still kept or given up by end.
          const noteUnknown = (unknown) => { stillUnknown = unknown === true; };
          output.write("Reveal the approval command on the page. Type it in this terminal, then press Enter.\n");
          const accepted = await readOperatorApproval({
            input, output, interactive, console, signal: control.signal, committed: () => committed,
            onRecorded: recorder.onRecorded, recover: true, onOutcomeUnknown: noteUnknown,
          });
          if (!accepted) throw new Fail(approvalRefusal(reachedAuthority, console, authorityCommitted || stillUnknown));
          output.write("Approval recorded for the selected capture.\n");
          phaseEnd("confirm");
          await runNamespace({ scratch: workspace, receipt, terminalPin, review, output, control,
            client, terminal, input, confirmAgent });
        },
      };
    },
  };
}
