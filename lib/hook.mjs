// The PreToolUse hook. It runs on every Edit/Write/MultiEdit/NotebookEdit/Bash
// in every project where it's installed, skeleton or not, so the common path
// loads state, phase and enrollment helpers: the gate (and the scanner) load
// only once a skeleton exists, or a call names skel's own state. Hook faults deny during enrolled fills.

import fs from "node:fs";
import { allowsForceInitHint, enrollment } from "./config-hook.mjs";
import path from "node:path";
import { isPhaseChange, mentionsStores, mentionsState } from "./phase.mjs";
import { findRoot, inSkelStores, leavesBase, readState, skelStoreDirs } from "./state.mjs";

export async function runHook({ loadGate = () => import("./gate.mjs"), checkEnrollment = enrollment } = {}) {
  const enrollmentCache = new Map();
  const protectedRoots = new Set();
  const inspect = (base, allowForceHint = false) => {
    const hit = checkEnrollment(base, enrollmentCache, { boundary: sessionBase, allowForceHint });
    if (hit?.protected) protectedRoots.add(hit.root || base);
    return hit;
  };
  const allowsAllProtected = async () => {
    for (const root of protectedRoots) if (!await allowsForceInitHint(root)) return false;
    return true;
  };
  let invalidGuidance;
  const formatInvalid = async (basePath, result) => {
    if (!result?.invalid) return result;
    // Only suggest force or shell repair when both the named invalid
    // project and any protected session/cwd allow default-mode guidance.
    invalidGuidance = false;
    protectedRoots.add(result.root || basePath);
    if (!await allowsAllProtected()) return result;
    invalidGuidance = true;
    return inspect(basePath, true);
  };
  const sessionBase = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let failureBase = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let failureTarget = null;
  let repairCommand = false;
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || "{}");
    const base = typeof input?.cwd === "string" && input.cwd ? input.cwd : failureBase;
    failureBase = base;
    if (input.tool_name === "Bash") repairCommand = isPhaseChange(input.tool_input?.command);
    // Explicit phase/state repair commands always ask (before any corrupt-state
    // throw), naming any unreadable owning state so the operator sees what needs
    // repair. Other commands — including plain .skeleton/ or store mentions —
    // must deny if the owning state is unreadable, and evaluate via the gate once
    // healthy.
    const storeDirs = skelStoreDirs();
    const sessionProtection = inspect(sessionBase);
    const protection = inspect(base);
    if (repairCommand) {
      const command = input.tool_input?.command;
      const { evaluateBash } = await loadGate();
      const root = protection.root;
      const verdict = evaluateBash({ command, state: !protection.invalid && root ? readState(root) : null, storeDirs });
      const invalid = protection.invalid
        ? await formatInvalid(base, protection)
        : sessionProtection.invalid
          ? await formatInvalid(sessionBase, sessionProtection)
          : null;
      return emit(invalid && verdict ? { ...verdict, reason: `${verdict.reason} (${invalid.reason})` } : verdict);
    }
    if (sessionProtection.invalid) throw new Error((await formatInvalid(sessionBase, sessionProtection)).reason);
    if (protection.invalid) throw new Error((await formatInvalid(base, protection)).reason);
    if (input.tool_name === "Bash" && (mentionsStores(input.tool_input?.command, storeDirs) || mentionsState(input.tool_input?.command))) {
      const { evaluateBash } = await loadGate();
      const root = protection.root;
      return emit(evaluateBash({ command: input.tool_input.command, state: root ? readState(root) : null, storeDirs }));
    }
    const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    const abs = typeof target === "string" && target ? path.resolve(base, target) : null;
    // The cwd skeleton owns paths inside its nearest root, including nested
    // skeletons. Match root selection below rather than scanning ignored state.
    const ownedByCwd = abs && protection.nearest && !leavesBase(path.relative(protection.nearest, abs));
    failureTarget = abs && !ownedByCwd ? path.dirname(abs) : null;
    if (failureTarget) {
      const targetProtection = inspect(failureTarget);
      if (targetProtection.invalid) throw new Error((await formatInvalid(failureTarget, targetProtection)).reason);
    }
    // Textual unless the path is outside the session's project (see inSkelStores).
    const project = process.env.CLAUDE_PROJECT_DIR || base;
    if (abs && inSkelStores(abs, { dir: storeDirs, project })) {
      const { evaluateStoreEdit } = await loadGate();
      const root = protection.root;
      return emit(evaluateStoreEdit({ toolName: input.tool_name, toolInput: input.tool_input, base, project, state: root ? readState(root) : null, storeDirs }));
    }
    // The session's skeleton when it contains the file; otherwise the one that
    // owns the file (a session started outside the project). Either way, an
    // enclosing skeleton that is mid-fill outranks a nested one, so a state
    // file planted (or shipped) deeper down can't unfence its subtree.
    const cwdRoot = protection.nearest;
    const inside = (r) => abs && !leavesBase(path.relative(r, abs));
    const owner = cwdRoot && (!abs || inside(cwdRoot)) ? protection : failureTarget ? inspect(failureTarget) : protection;
    const root = owner.root ?? protection.root;
    if (!root) return;
    const state = readState(root);
    if (!state) return;
    const { evaluate, evaluateBash } = await loadGate();
    let verdict;
    if (input.tool_name === "Bash") {
      verdict = evaluateBash({ command: input.tool_input?.command, state });
    } else {
      const { scanText } = await import("./markers.mjs");
      verdict = evaluate({
        toolName: input.tool_name,
        toolInput: input.tool_input,
        root,
        state,
        // Only used to word a refusal: the edited file's own fences, no repo scan.
        activeFences: () => {
          try {
            const p = path.resolve(base, String(input.tool_input?.file_path ?? ""));
            return scanText(fs.readFileSync(p, "utf-8"), path.relative(root, p)).filter((f) => f.id === state.activeStep);
          } catch {
            return [];
          }
        },
        readFile: (abs) => { try { return fs.readFileSync(abs, "utf-8"); } catch { return null; } },
      });
    }
    emit(verdict);
  } catch (err) {
    if (repairCommand) {
      const safeInspect = b => { try { return inspect(b); } catch { return null; } };
      const failureHit = safeInspect(failureBase);
      const sessionHit = safeInspect(sessionBase);
      const invalid = failureHit?.invalid
        ? await formatInvalid(failureBase, failureHit)
        : sessionHit?.invalid
          ? await formatInvalid(sessionBase, sessionHit)
          : null;
      const baseReason = "skel: the gate could not run. This command matches a phase-change pattern and requires your approval; inspect the entire command.";
      emit({ decision: "ask", reason: invalid ? `${baseReason} (${invalid.reason})` : baseReason });
      return;
    }
    process.stderr.write(`skel PreToolUse: ${err?.message ?? String(err)}\n`);
    let protectedHit = inspect(sessionBase);
    if (!protectedHit?.protected) protectedHit = inspect(failureBase);
    if (!protectedHit?.protected && failureTarget) protectedHit = inspect(failureTarget);
    if (protectedHit?.protected) {
      protectedRoots.add(protectedHit.root || failureBase);
      const allowForce = invalidGuidance ?? await allowsAllProtected();
      const guidance = allowForce
        ? "Repair the checkout or state using a terminal or Claude Code's ! shell mode before continuing."
        : "Leave existing files in place and ask the operator to repair or check the project from the strict launcher.";
      emit({ decision: "deny", reason: `skel: hook failed: ${err?.message ?? String(err)}. ${guidance}` });
    }
  }
}

/** The outermost skeleton at or above `root` that is mid-fill, else `root`. */
export function outermost(root) {
  if (!root) return root;
  let best = root;
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    const up = findRoot(dir);
    if (!up) break;
    if (readState(up)?.phase === "fill") best = up;
    if (path.dirname(up) === up) break;
    dir = up;
  }
  return best;
}

function emit(verdict) {
  if (!verdict) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: verdict.decision,
      permissionDecisionReason: verdict.reason,
    },
  }));
}
