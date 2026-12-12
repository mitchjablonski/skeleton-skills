// Opt-in, host-only X8 phase markers for the real-seat launcher (#79, sts-56mm).
//
// Off unless SKEL_STRICT_PHASE_LOG names an absolute file. When on, each
// marker appends one JSON line:
//   {"phase":"<phase>","mark":"start|end","t":<ns>,"wall":"<ISO>"}
//   {"phase":"<phase>","mark":"abort","reason":"<class>","t":<ns>,"wall":"<ISO>"}
// Phases: launch, ack, confirm, stop, restart, cleanup, prompt. An abort ends
// an open span that won't reach its end: timeout, refused, cancelled, lost or
// failed. It carries only that class, never the refusal code or any text.
// `t` is CLOCK_MONOTONIC in nanoseconds (process.hrtime.bigint(), the same
// clock as Python's time.monotonic_ns()), so the Node launcher and the Python
// wrapper can share one file. Only these fixed fields are written: never a
// code, phrase, tab token, path or prompt text. The file is opened here, in the
// host launcher, and the variable is removed from this process's environment
// so no child inherits it. Its descriptor is close-on-exec.
//
// The sink is a regular file on ext4 only (sts-66pc), the same filesystem rule
// as the strict stores (F1): statfs magic 0xef53 and a mountinfo name of ext4,
// observed through the open descriptor. That refuses procfs, sysfs, devtmpfs,
// tmpfs (including /dev/shm) and every other type. Paths under /proc, /sys and
// /dev are refused before any open. An existing entry is lstat-ed first and
// must already be an owner-only regular file, so a device or FIFO is never
// opened; a new file is created with O_EXCL. After the open, the descriptor
// must be that same entry (dev/ino), and /proc/self/fd/<fd> must name the
// checked path, outside every run directory.
import fs from "node:fs";
import path from "node:path";
import { STATE_PREFIX } from "./strict-real-seat-paths.mjs";
import { isExt4Observation, observeDescriptorFilesystem } from "../../lib/strict-storage-filesystem.mjs";

export const PHASE_LOG_ENV = "SKEL_STRICT_PHASE_LOG";
export const PHASES = Object.freeze(["launch", "ack", "confirm", "stop", "restart", "cleanup", "prompt"]);
const MARKS = Object.freeze(["start", "end", "abort"]);
/** Abort classes (sts-56mm follow-up). Nothing finer is written. */
export const ABORT_REASONS = Object.freeze(["timeout", "refused", "cancelled", "lost", "failed"]);
// Run directories the launcher creates; the log must live outside them.
const RUN_DIRECTORIES = [/^\/dev\/shm\/skel-wslg-/, STATE_PREFIX];
// Pseudo and device filesystems: never a phase log, whatever they report.
const SYSTEM_TREES = /^\/(?:proc|sys|dev)(?:\/|$)/;
const refusedPath = (candidate) => SYSTEM_TREES.test(candidate) || RUN_DIRECTORIES.some((re) => re.test(candidate));

let sink = null;

/**
 * Validate a configured path. Returns it or null. The refusal of run
 * directories is checked both on the path as given and on its parent after
 * realpath, so a symlinked parent cannot reach a run directory.
 */
export function phaseLogPath(value) {
  return resolvePhaseLogPath(value)?.value ?? null;
}

// The validated path and its parent-resolved form, or null.
function resolvePhaseLogPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0") || value.length > 4096) return null;
  if (path.normalize(value) !== value || refusedPath(value)) return null;
  let resolved;
  try {
    resolved = path.join(fs.realpathSync(path.dirname(value)), path.basename(value));
  } catch {
    return null;
  }
  if (refusedPath(resolved)) return null;
  return { value, resolved };
}

/**
 * The host gate, with the host injected for tests: Linux, getuid, positive
 * O_NOFOLLOW, O_NONBLOCK, O_NOCTTY and O_EXCL, and a usable uid. Returns the
 * uid or throws. Runs before any configured path is inspected or opened.
 */
export function phaseLogHost(host = { platform: process.platform, getuid: process.getuid, constants: fs.constants }) {
  const { platform, getuid, constants } = host;
  // This sink relies on Linux ownership and no-follow/non-blocking open semantics.
  if (platform !== "linux" || typeof getuid !== "function" ||
      ![constants?.O_NOFOLLOW, constants?.O_NONBLOCK, constants?.O_NOCTTY, constants?.O_EXCL].every(flag => Number.isInteger(flag) && flag > 0))
    throw new Error("phase log platform unsupported");
  const uid = getuid();
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("phase log owner unavailable");
  return uid;
}

/**
 * A sink over an injected writer: write(line) appends one complete line.
 * clock() returns a bigint of nanoseconds, wall() an ISO string.
 */
export function createPhaseSink({ write, clock = () => process.hrtime.bigint(), wall = () => new Date().toISOString() }) {
  if (typeof write !== "function") throw new TypeError("write required");
  return Object.freeze({
    mark(phase, mark, reason) {
      if (!PHASES.includes(phase) || !MARKS.includes(mark)) return;
      if (mark === "abort" ? !ABORT_REASONS.includes(reason) : reason !== undefined) return;
      const t = clock();
      if (typeof t !== "bigint" || t < 0n) return;
      const why = mark === "abort" ? `"reason":"${reason}",` : "";
      // `t` is written as an exact integer literal.
      write(`{"phase":"${phase}","mark":"${mark}",${why}"t":${t},"wall":${JSON.stringify(wall())}}\n`);
    },
  });
}

/** Open the configured file for appending, or return null when the sink is off. Throws when it is set but unusable. */
export function openPhaseLogFromEnvironment(environment = process.env) {
  const value = environment[PHASE_LOG_ENV];
  delete environment[PHASE_LOG_ENV];
  if (value === undefined) return null;
  // Refuse before even inspecting a configured path when the host lacks the guarantees.
  const uid = phaseLogHost();
  const checked = resolvePhaseLogPath(value);
  if (!checked) throw new Error("phase log path invalid");
  const { value: file, resolved } = checked;
  const trusted = (entry) => entry.isFile() && entry.uid === uid && (entry.mode & 0o077) === 0;
  // lstat first, so a device, FIFO or socket is refused without being opened.
  let before = null;
  try {
    before = fs.lstatSync(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("phase log file untrusted");
  }
  if (before && !trusted(before)) throw new Error("phase log file untrusted");
  // An absent file is created exclusively; an existing one is never created
  // over. O_NONBLOCK and O_NOCTTY stay as defence in depth for an entry
  // swapped after the lstat; the checks below then refuse it.
  const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_NOCTTY } = fs.constants;
  const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY
    | (before ? 0 : O_CREAT | O_EXCL), 0o600);
  try {
    const entry = fs.fstatSync(fd);
    if (!trusted(entry)) throw new Error("phase log file untrusted");
    if (before && (entry.dev !== before.dev || entry.ino !== before.ino)) throw new Error("phase log file untrusted");
    // The descriptor's own path: the checked path, outside every run directory.
    const opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (opened !== resolved || refusedPath(opened)) throw new Error("phase log file untrusted");
    const observed = observeDescriptorFilesystem(fd);
    if (!isExt4Observation(observed) || observed.dev !== entry.dev || observed.ino !== entry.ino)
      throw new Error("phase log filesystem refused");
    return createPhaseSink({ write: (line) => fs.writeSync(fd, line) });
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* retain the original check failure */ }
    throw error;
  }
}

// Spans opened in this process and not yet ended or aborted.
const open = new Set();

/** Install (or clear, with null) the process-wide sink. */
export function configurePhaseLog(value) { sink = value ?? null; open.clear(); }

/** Whether a sink is installed. Callers add measurement hooks only then. */
export function phaseLogActive() { return sink !== null; }

/** Record a marker. A no-op while the sink is off; a write failure never affects the run. */
export function phaseMark(phase, mark) {
  if (!sink) return;
  try { sink.mark(phase, mark); } catch { /* measurement only */ }
}

/** Open a span. A no-op while the sink is off or while that span is already open. */
export function phaseStart(phase) {
  if (!sink || !PHASES.includes(phase) || open.has(phase)) return;
  open.add(phase);
  phaseMark(phase, "start");
}

/** End an open span; the first end or abort wins, later ones are ignored. */
export function phaseEnd(phase) {
  if (!sink || !open.delete(phase)) return;
  phaseMark(phase, "end");
}

/** Abort an open span with a reason class, so a start never stays silently unpaired. */
export function phaseAbort(phase, reason) {
  if (!sink || !open.has(phase)) return;
  open.delete(phase);
  try { sink.mark(phase, "abort", ABORT_REASONS.includes(reason) ? reason : "failed"); } catch { /* measurement only */ }
}

/** Abort every span still open, for example when the run fails. */
export function phaseAbortOpen(reason) {
  for (const phase of [...open]) phaseAbort(phase, reason);
}

/** The abort class for a launcher refusal code. Only the class is ever written. */
export function abortReason(code) {
  if (typeof code !== "string") return "failed";
  if (code === "real-seat-interrupted") return "cancelled";
  // An approval whose outcome is unknown is not a refusal (#78, sts-h8ot).
  if (code === "protected-operator-approval-outcome-unknown") return "failed";
  if (/timeout/.test(code)) return "timeout";
  if (/lost/.test(code)) return "lost";
  // Attestation refusals end in -not-excluded, -not-attested or -unconfirmed.
  if (/refused|mismatch|-not-(?:excluded|attested)$|-unconfirmed$/.test(code)) return "refused";
  return "failed";
}

/**
 * Mark a prompt around an awaited confirmation. The operation gets note(reason)
 * to name how it ended; anything but true aborts the prompt (refused by default).
 */
export async function markedPrompt(operation) {
  let reason;
  const note = (value) => { reason = value; };
  phaseStart("prompt");
  try {
    const result = await operation(note);
    if (result === true) phaseEnd("prompt");
    else phaseAbort("prompt", reason ?? "refused");
    return result;
  } catch (error) {
    phaseAbort("prompt", reason ?? "failed");
    throw error;
  }
}
