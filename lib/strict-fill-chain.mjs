// #75: compute the fill chain from the approved and final captures.
//
// Wired into nothing; strict stays unverified. The intermediate captures are
// computed, never observed on disk: step k is the approved capture with the
// first k changed fence bodies taken from the final one. They exist only so
// createStrictCompletionRecord can check one fence per step.
//
// Nothing is judged here that verifyStrictFillTransition judges. Every step,
// including the last one into the final capture as stored, goes through it, so
// exterior lines, other fences, modes and members are checked there. This
// file adds only what a chain needs: which fences changed, that each was
// pending in the approved capture, that none is left pending, the step limit,
// and that applying every body reproduces the final capture exactly.
import { buildStrictCapture, validateStoredCapture } from "./strict-capture.mjs";
import { STRICT_COMPLETION_LIMITS } from "./strict-completion-record.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "./strict-completion-content.mjs";
import { verifyStrictFillTransition } from "./strict-fill-transition.mjs";
import { TODO_TOKEN } from "./markers.mjs";

export class StrictFillChainError extends Error {
  constructor(code) {
    super(code);
    this.name = "StrictFillChainError";
    this.code = code;
  }
}
const fail = code => { throw new StrictFillChainError(code); };

const body = (file, fence) => file.display.slice(fence.openLine, fence.closeLine - 1)
  .map(line => line.text + line.ending).join("");
const lines = (file, from, to) => file.display.slice(from, to).map(line => line.text + line.ending).join("");

/** The file's text as exterior pieces around its fence bodies, so a body of
 * any length can be swapped in without moving the markers after it. */
function pieces(file) {
  const out = [];
  let at = 0;
  for (const fence of file.fences) {
    out.push(lines(file, at, fence.openLine), body(file, fence));
    at = fence.closeLine - 1;
  }
  out.push(lines(file, at, file.display.length));
  return out;
}

function build(approved, bodies) {
  return buildStrictCapture(approved.files.map(file => {
    const text = file.mode === "fenced"
      ? pieces(file).map((piece, n) => n % 2 ? bodies.get(`${file.path}\0${(n - 1) / 2}`) ?? piece : piece).join("")
      : file.text;
    return { path: file.path, mode: file.mode, unixMode: file.unixMode, text };
  }));
}

/**
 * approvedValue, finalValue: stored captures. options.limits.maxSteps may only
 * tighten STRICT_COMPLETION_LIMITS.maxSteps.
 * Returns { captures: [approved, ...computed, final], fills: [{ path, fenceId }] }.
 * Throws StrictFillChainError, or the transition's own error for a bad step.
 */
export function computeStrictFillChain(approvedValue, finalValue, options = {}) {
  const maxSteps = options.limits?.maxSteps ?? STRICT_COMPLETION_LIMITS.maxSteps;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > STRICT_COMPLETION_LIMITS.maxSteps) fail("CHAIN_INPUT");
  const approved = validateStoredCapture(approvedValue);
  const final = validateStoredCapture(finalValue);
  if (approved.captureVersion === final.captureVersion) fail("CHAIN_UNCHANGED");
  if (approved.files.length !== final.files.length
      || approved.files.some((file, n) => file.path !== final.files[n].path)) fail("FILL_MEMBERS");

  // Files in capture order, fences in file order. Pair fences by position and id.
  const fills = [], bodies = new Map();
  for (const [index, file] of approved.files.entries()) {
    const other = final.files[index];
    if (file.mode !== "fenced" || other.mode !== "fenced") continue;
    for (const [n, fence] of file.fences.entries()) {
      const after = other.fences[n];
      if (after?.id !== fence.id) continue; // A moved or renamed marker fails the last step's exterior check.
      const next = body(other, after);
      if (next === body(file, fence)) continue;
      if (!body(file, fence).includes(TODO_TOKEN)) fail("CHAIN_NOT_PENDING");
      fills.push({ path: file.path, fenceId: fence.id });
      bodies.set(`${file.path}\0${n}`, next);
    }
  }
  if (fills.length > maxSteps) fail("CHAIN_LIMIT"); // Counted before any capture is built.
  try { validateStrictCaptureWithoutPlaceholders(final); }
  catch (error) { if (error?.code === "FILL_PLACEHOLDER") fail("CHAIN_PENDING"); throw error; }
  if (!fills.length) fail("CHAIN_OUTSIDE_FENCE"); // Different captures, but no fence body changed.

  const captures = [approved];
  const applied = new Map();
  for (const [key, value] of bodies) {
    if (applied.size === bodies.size - 1) break;
    applied.set(key, value);
    captures.push(build(approved, applied));
  }
  captures.push(final);
  for (const [n, fill] of fills.entries()) verifyStrictFillTransition(captures[n], captures[n + 1], fill.path, fill.fenceId);
  // The last step above compared against the final capture as stored. Every
  // body applied at once must also be that capture, byte for byte.
  if (build(approved, bodies).captureVersion !== final.captureVersion) fail("CHAIN_FINAL");
  return Object.freeze({ captures: Object.freeze(captures), fills: Object.freeze(fills.map(Object.freeze)) });
}
