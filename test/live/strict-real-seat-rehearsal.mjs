import fs from "node:fs";
import { bindRealSeat } from "./strict-real-seat-preflight.mjs";
import { prepareSeatWindow } from "./strict-real-seat-window.mjs";
import { capturePrefix } from "../../lib/strict-decision-codes.mjs";

const INVOCATION_REFUSED = "real-desktop-invocation-invalid";
const EVIDENCE_UNAVAILABLE = "seat-rehearsal-evidence-unavailable";
const SEAT_MATCHED = "seat-metadata-matched";
const RESTART_REFUSED = "operator-restart-not-attested";
const WINDOW_REFUSED = "discriminating-phrase-mismatch";
const ATTESTATIONS = [
  ["Did you personally start this command in a fresh dedicated terminal tab with no other jobs?", "operator-initiation-not-attested"],
  ["Are all other unsandboxed agents and automation for your user stopped on Windows and WSL?", "unsandboxed-agent-not-excluded"],
  ["Are terminal broadcast input and pane synchronization off?", "terminal-broadcast-unconfirmed"],
  ["Are screen capture, recording, sharing and remote viewing off?", "windows-capture-not-excluded"],
  ["Are other tools that read the desktop through Windows UI Automation stopped?", "windows-ui-automation-not-excluded"],
  ["Are clipboard managers, history and cloud clipboard off?", "windows-clipboard-observer-not-excluded"],
  ["Are third-party input methods that record or predict input off?", "ime-not-excluded"],
];

export function bindControlTerminal(input, output, stat = fs.fstatSync) {
  const identity = () => {
    if (!input.isTTY || !output.isTTY) return null;
    try {
      const left = stat(input.fd, { bigint: true });
      const right = stat(output.fd, { bigint: true });
      if (!left.isCharacterDevice() || !right.isCharacterDevice()
          || left.dev !== right.dev || left.ino !== right.ino || left.rdev !== right.rdev) return null;
      return `${left.dev}:${left.ino}:${left.rdev}`;
    } catch {
      return null;
    }
  };
  const initial = identity();
  return () => initial !== null && identity() === initial;
}

// Only a single short, literal answer is accepted. Never echo input or put
// stdin in raw mode. Cooked terminal echo remains under the operator's control.
// note(reason), when given, receives how the prompt ended for the X8 phase log:
// "yes", "refused", "timeout", "cancelled" or "lost". The result is unchanged.
export function confirmAtTerminal(input, output, prompt, timeout = 120_000, signal, note = null, expected = "yes") {
  const tell = (reason) => { try { note?.(reason); } catch {} };
  if (typeof expected !== "string" || !/^[a-z]+$/.test(expected)) {
    tell("refused");
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    if (signal?.aborted || input.readableEnded || input.destroyed || output.destroyed) {
      tell(signal?.aborted ? "cancelled" : "lost");
      resolve(false);
      return;
    }
    const answer = Buffer.alloc(expected.length + 2); // expected word plus CRLF
    let total = 0;
    const finish = (confirmed, reason) => {
      clearTimeout(timer);
      input.off("data", read);
      input.off("end", lost);
      input.off("close", lost);
      input.off("error", lost);
      output.off("error", lost);
      signal?.removeEventListener("abort", cancelled);
      input.pause();
      tell(confirmed ? "yes" : reason);
      resolve(confirmed);
    };
    const refused = () => finish(false, "refused");
    const lost = () => finish(false, "lost");
    const cancelled = () => finish(false, "cancelled");
    const read = (chunk) => {
      if (!Buffer.isBuffer(chunk) || total + chunk.length > answer.length) return refused();
      chunk.copy(answer, total);
      total += chunk.length;
      const end = answer.indexOf(10);
      if (end === -1) return;
      const line = answer.subarray(0, end).toString("latin1");
      finish(end === total - 1 && (line === expected || line === `${expected}\r`), "refused");
    };
    const timer = setTimeout(() => finish(false, "timeout"), timeout);
    input.once("end", lost);
    input.once("close", lost);
    input.once("error", lost);
    output.once("error", lost);
    signal?.addEventListener("abort", cancelled, { once: true });
    input.pause();
    input.on("data", read);
    try {
      output.write(`${prompt} Type ${expected} to continue.\n`);
      input.resume();
    } catch {
      lost();
    }
  });
}

// Require the operator's terminal to stay quiet before printing a delayed idle notice and re-asking,
// so buffered type-ahead input (e.g. a second yes\n) is detected and rejected rather than auto-answering.
export function requireQuietTerminal(input, durationMs = 50, signal) {
  if (!input || input.readableEnded || input.destroyed || signal?.aborted) {
    return Promise.resolve(false);
  }
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (quiet) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.off("data", dirty);
      input.off("end", lost);
      input.off("close", lost);
      input.off("error", lost);
      signal?.removeEventListener("abort", aborted);
      try {
        input.pause();
      } catch {}
      resolve(quiet);
    };
    const dirty = () => finish(false);
    const lost = () => finish(false);
    const aborted = () => finish(false);
    const timer = setTimeout(() => finish(true), durationMs);
    input.pause();
    input.on("data", dirty);
    input.once("end", lost);
    input.once("close", lost);
    input.once("error", lost);
    signal?.addEventListener("abort", aborted, { once: true });
    try {
      input.resume();
    } catch {
      finish(false);
    }
  });
}

// Keep the terminal and seat checks together so readiness and restart use the
// same evidence captured after the operator confirmed the session conditions.
export async function bindOperatorSeat({ interactive, confirm, bind = bindRealSeat }) {
  try {
    for (const [prompt, refusal] of ATTESTATIONS) {
      if (interactive() !== true) return { code: INVOCATION_REFUSED };
      if (await confirm(prompt) !== true) return { code: refusal };
    }
    if (interactive() !== true) return { code: INVOCATION_REFUSED };
    const binding = bind();
    if (binding.code !== "real-seat-preflight-passed") return { code: binding.code };
    if (interactive() !== true) return { code: INVOCATION_REFUSED };
    let refusal;
    let confirming = false;
    const sample = () => {
      if (interactive() !== true) return INVOCATION_REFUSED;
      const code = binding.recheck();
      if (interactive() !== true) return INVOCATION_REFUSED;
      return typeof code === "string" && code ? code : EVIDENCE_UNAVAILABLE;
    };
    const recheck = () => {
      if (refusal) return refusal;
      try {
        const code = sample();
        if (code === SEAT_MATCHED) return code;
        refusal = code;
      } catch {
        refusal = EVIDENCE_UNAVAILABLE;
      }
      return refusal;
    };
    async function confirmOnSeat(prompt, refused, check = recheck, signal) {
      if (refusal) return refusal;
      if (confirming) {
        refusal = refused;
        return refusal;
      }
      const ready = recheck();
      if (ready !== SEAT_MATCHED) return ready;
      confirming = true;
      try {
        const confirmed = await confirm(prompt, signal);
        if (confirmed === true && !refusal) {
          const current = check();
          if (current === SEAT_MATCHED) return current;
          refusal ??= current;
        } else {
          refusal ??= refused;
        }
      } catch {
        refusal ??= EVIDENCE_UNAVAILABLE;
      } finally {
        confirming = false;
      }
      return refusal;
    }
    return Object.freeze({
      code: binding.code, recheck,
      confirmRestart() {
        return confirmOnSeat("The seat check passed. Do all of your attestations still hold for this restart?", RESTART_REFUSED);
      },
      prepareWindow(listener, captureBinding) {
        const window = prepareSeatWindow({ listener, binding: captureBinding, recheck });
        if (!window) return null;
        let matched = false;
        async function confirmWindow(restart, signal) {
          const expected = window.comparison();
          if (!expected || (restart && !matched)) {
            refusal ??= WINDOW_REFUSED;
            return refusal;
          }
          // The page's status line shows only this prefix, so the prompt shows the same text (sts-tij9).
          // The launcher still binds the full capture version; only the human comparison is a prefix.
          const comparison = `Match the review window phrase “${expected.phrase}” and capture `
            + `${capturePrefix(expected.captureVersion)} on the page's status line.`;
          const prompt = restart
            ? `${comparison} Do both still match, and do all your attestations still hold for this restart?`
            : `${comparison} Do both match?`;
          const result = await confirmOnSeat(prompt, WINDOW_REFUSED,
            () => window.comparison() === expected ? SEAT_MATCHED : WINDOW_REFUSED, signal);
          matched = result === SEAT_MATCHED;
          return result;
        }
        return Object.freeze({
          ...window,
          confirmMatch: (signal) => confirmWindow(false, signal),
          confirmRestart: (signal) => confirmWindow(true, signal),
        });
      },
    });
  } catch {
    return { code: EVIDENCE_UNAVAILABLE };
  }
}

export async function rehearseRealSeat(options) {
  try {
    const binding = await bindOperatorSeat(options);
    if (binding.code !== "real-seat-preflight-passed") return binding.code;
    const restart = await binding.confirmRestart();
    return restart === SEAT_MATCHED ? "real-seat-rehearsal-passed" : restart;
  } catch {
    return EVIDENCE_UNAVAILABLE;
  }
}
