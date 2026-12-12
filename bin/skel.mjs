#!/usr/bin/env node
// skel — plan as code skeleton, fill it one fenced step at a time.
// Run `skel help` for commands.

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanRepo, searchable, toSteps, stripMarkers } from "../lib/markers.mjs";
import { STATE_DIR, findRoot, readState, statePath, writeState, initState, insideRoot, legacyConfigDir, projectKey, realish, refreshReceiptIndex, skelStateDir, storePath, writeFileAtomic } from "../lib/state.mjs";
import { clearConfigNotice, readConfigNotice } from "../lib/config-notice.mjs";
import { PROMPT_NOTICE_INCONCLUSIVE, projectStrictStatus, refuseInBoundaryTransition, strictStatusLead } from "../lib/strict-status.mjs";
import { renderPrBody } from "../lib/pr-body.mjs";
import { PLUGIN_ID, claudeConfigDir, hasLegacyHooks, installStatus, isSkelConfigHook, isSkelHook, pluginEvidence, pluginStatus, registrationNotice, rulePath, skelStopHook } from "../lib/install-status.mjs";
import { isLegacyCopy, renderLegacy } from "../lib/legacy-copy.mjs";
import { enrollment } from "../lib/config-hook.mjs";
import { SHELL_CSP, buildReviewData, clientScript, finalizedRecord, loadEscapeCheck, pagePayload, readDiagrams, renderShell, windowsReviewPath, writeReview } from "../lib/review.mjs";
import {
  approvalState, cleanFeedback, feedbackMarkdown, isVersion, lastReview, mergeRecords, newServeSession, sendRecord,
  addSession, clearSessions, historyDir, legacyQueued, pendingCount, queueDir, readServe, servePath,
  storeFeedback, takeFeedback, withFeedbackLock, ensureReviewRound, feedbackLockNotice, feedbackOrderNotice, storeFeedbackForHttp, isFeedbackError,
} from "../lib/feedback.mjs";
import { discardUnusedStateDirFiles, migrateProject, migrationPlan } from "../lib/migrate.mjs";
import { aliasNotice, storeNotice } from "../lib/store-notice.mjs";
import {
  clearRendered, clearSnapshot, compareWith, formatDrift, noteRendered, readRendered, readRenderedStore, readSnapshot, recordSkeleton, scanSkeleton, verifySnapshot, writeSnapshot,
} from "../lib/snapshot.mjs";
import { captureSourceSet, completionAdvice, coverageGap, describeCoverage, verifyCompletion } from "../lib/source-set.mjs";
import { ownsFence, readDeepPairing } from "../lib/deeppairing.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Forward slashes on every platform: these land in shell commands and skill text.
const SELF = path.join(PKG_ROOT, "bin", "skel.mjs").split(path.sep).join("/");
const HOOK = path.join(PKG_ROOT, "bin", "skel-hook.mjs").split(path.sep).join("/");
const STOP_HOOK = path.join(PKG_ROOT, "bin", "skel-stop.mjs").split(path.sep).join("/");
const CONFIG_HOOK = path.join(PKG_ROOT, "bin", "skel-config-hook.mjs").split(path.sep).join("/");

function warnDeepPairing(dp) {
  if (dp.status === "unreadable" || dp.ambiguous) {
    console.error("note: deepPairing fence ownership could not be verified. Keep skel and deepPairing plans in separate files.");
  } else if (dp.fresh) {
    console.error("note: a deepPairing skeleton plan is live. Both plugins use SKEL[id] fences. Keep their plans in separate files and use /deeppairing:skeleton for deepPairing.");
  }
}

const HELP = `skel — plan as code skeleton, fill one fenced step at a time

Usage: skel <command> [options]

Quick path
  1. The human sets up the project with skel install.
  2. The agent runs skel init "<title>", writes fenced stubs, and runs skel serve.
  3. The human reviews the skeleton and shares the approved version.
     The agent records it with skel approve --reviewed <version>.
  4. The agent runs skel next, fills inside the active fences, tests, and
     runs skel done. Repeat for each step, then run the full project test suite.
  5. When the human says yes, the agent runs skel finalize.
     The human answers any permission prompt.
  See docs/quickstart.md for what to do when skel refuses.

  init "<title>" [--gate ask|deny] [--force]
                                     start a skeleton in this project (--force replaces an existing one)
  track <file...>                    show unfenced skeleton files (types, wiring) in the review too
  status [--json]                    phase, active step, every step's status
  pr                                 print a Markdown pull-request body from the plan (read-only)
  review                             write .skeleton/review.html (static; copy feedback by hand)
  serve [--port N] [--send] [--stop] serve live read-only; --send enables feedback
  feedback [--wait SECONDS]          print (and archive) the human's latest feedback (waits up to 110s)
  approve [--reviewed VERSION]       enter the fill phase (the loaded hook requests permission;
                                     permission modes and integrations control who answers);
                                     refuses if the version the human last reviewed isn't the current one
  next                               start the first pending step and print its fences
  start <id> [--force]               start a specific step (--force abandons an unfinished active step,
                                     or reopens a filled one for rework)
  done                               finish the active step (fails if SKEL_TODO remains, or on drift
                                     outside the fences from the approved skeleton)
  reshape                            back to skeleton review (the loaded hook requests permission)
  finalize                           all steps filled and no drift: strip markers, phase done
  hook                               PreToolUse scope gate (reads hook JSON on stdin)
  stop-hook [--notify-only|--block]  Stop hook: one corrective continuation on drift, then notify
  migrate [--dry-run] [projectDir]   move this project's records from the old config dir to the state dir
                                     (run skel install and restart Claude Code first; refused during a fill)
  install [--notify-only|--block] [projectDir]
                                     protect a project for the skel plugin: deny rules for .skeleton/ state and
                                     skel's state dir, the project's Stop mode, and (once the plugin is
                                     enabled and outside a fill) removal of an older install's hooks and copies
  install --legacy [projectDir]      the pre-plugin install: skills, filler subagent, hooks and deny rules
                                     written into the project's .claude/ (kept for one release)
  uninstall [projectDir]             remove what install added (leaves .skeleton/, .gitignore and the plugin alone)
`;

/** Ask Git whether the new state file is ignored. This advisory check is bounded. */
function gitignoresStateDir(root) {
  try {
    const ignoreFile = fs.lstatSync(path.join(root, ".gitignore"), { throwIfNoEntry: false });
    if (ignoreFile && !ignoreFile.isFile()) return false;
    execFileSync("git", ["check-ignore", "-q", "--", `${STATE_DIR}/state.json`], {
      cwd: root,
      stdio: "ignore",
      timeout: 1000,
      killSignal: "SIGKILL",
    });
    return true;
  } catch {
    return false;
  }
}

// #78 / C15: in a project that requested strict, approve, reshape and
// finalize never run from inside the session, whatever status says. Default
// mode (every project in this release) gets null and runs unchanged.
async function refuseInStrict(root, action) {
  const refusal = refuseInBoundaryTransition(await projectStrictStatus(root), action);
  if (refusal) die(refusal);
}

function die(msg) {
  console.error(`skel: ${msg}`);
  process.exit(1);
}

function flag(args, name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function requireRoot() {
  const root = findRoot(process.cwd());
  if (!root) die(`no ${STATE_DIR}/state.json here or above — run \`skel init "<title>"\` first`);
  return root;
}

function validState(state) {
  return !!state && ["scaffold", "fill", "done"].includes(state.phase) && ["ask", "deny"].includes(state.gate) && typeof state.title === "string" && Array.isArray(state.files) && state.files.every(file => typeof file === "string") && (state.activeStep === null || typeof state.activeStep === "string") && Number.isFinite(state.reviewEpoch);
}

async function allowsForceInitHint(root, strict) {
  try {
    const status = strict === undefined ? await projectStrictStatus(root) : strict;
    return status?.requested === false;
  } catch {
    return false;
  }
}

function readValidStateOrDie(root, allowForce) {
  const state = readState(root);
  if (!validState(state)) {
    const stateFile = path.join(root, STATE_DIR, "state.json");
    if (allowForce) {
      die(`can't read valid state from ${stateFile}; repair it from a terminal or Claude Code's ! shell mode, or run skel init --force "<title>" from ${root} to replace the prior fill state`);
    }
    die(`can't read valid state from ${stateFile}; leave it in place and ask the operator to repair or check the project from the strict launcher`);
  }
  return state;
}

async function requireState(root) {
  const state = readState(root);
  if (validState(state)) return state;
  return readValidStateOrDie(root, await allowsForceInitHint(root));
}

function clearConfigNotices(root) {
  for (const owner of new Set([root, process.env.CLAUDE_PROJECT_DIR].filter(Boolean))) {
    try { clearConfigNotice(owner); } catch (err) { console.error(`skel: couldn't clear the historical settings notice (${err.code ?? err.message})`); }
  }
}

function snapshot(root, state) {
  const { fences, errors, files } = scanSkeleton(root, state);
  return { steps: toSteps(fences), errors, files };
}

/** Refuse when the working tree has drifted from the approved skeleton. */
async function requireNoDrift(root, state, fencedFiles, what) {
  const { drift, gap, failure } = await verifyCompletion(root, state, fencedFiles);
  if (!drift.ok) die(`can't ${what}: ${formatDrift(drift)}${completionAdvice(drift.items)}${gap ? `\n${gap}` : ""}`);
  if (gap || failure) die(`can't ${what}: ${gap ?? failure}`);
}

/**
 * What approve records: one discovery and one read, so the skeleton record and
 * the source baseline hold the same bytes. Needs no lock: nothing it reads is
 * skel's own state, and the checks after it decide whether it's used.
 */
async function captureApproval(root, state, files) {
  try {
    const source = await captureSourceSet(root, state, files);
    return { source, record: recordSkeleton(root, state, files, source.read, { strict: true }) };
  } catch (err) {
    // A tracked file's malformed markers throw SKEL_MARKERS; anything else is I/O.
    if (err.code === "SKEL_SOURCE") die(`can't approve: ${err.message}`);
    if (err.code === "SKEL_MARKERS") die(`fix marker errors first:\n  ${err.message}`);
    die(`couldn't read the skeleton to record it: ${err.message}`);
  }
}

/** Why approve refuses a stale review: what changed since the version the human saw. */
function staleReview(root, state, files, reviewed, how = "the human reviewed") {
  // The current version is not printed: the agent must only ever pass a
  // version it got from the human, so it isn't handed one to copy.
  const head = `can't approve: ${how} skeleton version ${reviewed}, and the skeleton has changed since.`;
  const tail = "Have the human reload the review page (a live page reloads by itself; regenerate a static one with `skel review`) and review it again. Approve with the version from the feedback they copy and paste (`--reviewed`), or after their next send in Send mode. Don't pass a version the human didn't give you.";
  const seen = readRendered(root).find((r) => r.version === reviewed);
  if (!seen) return `${head}\nVersion ${reviewed} isn't one this project's review page rendered recently, so there is no diff to show.\n${tail}`;
  const diff = compareWith(seen, root, state, files);
  return `${head}\n${formatDrift(diff, 8, { header: "Changed since that version (outside the fence bodies):", footer: tail })}`;
}

function printFences(step) {
  for (const f of step.fences) {
    console.log(`\n--- ${f.file}:${f.openLine}-${f.closeLine} (${f.status})`);
    console.log(f.body);
  }
}

/**
 * The review server named in serve.json, if it is really ours and running:
 * a 127.0.0.1 URL that answers with the serverId we recorded. A bare pid (or
 * a serve.json shipped in a repo) is never trusted, killed or handed out. Its
 * review token lives in serve.json too, and only ever goes back to that URL.
 * A server from before the token answers without one: that identifies it well
 * enough to stop or replace it, not to reuse it (readsProtected).
 */
/** How long `skel feedback --wait` waits for a review server to answer before saying there's none. */
const NO_SERVER_GRACE = 10_000;

/**
 * Which store layout a server understands, in /api/version. No path: anything
 * holding the token can read that endpoint. A server without it is from
 * before the state dir: it only ever reads the old location, so it reports a
 * missing approval record once a project has migrated.
 */
const STORE_PROTOCOL = 2;

/**
 * That a server's reads need the review token, in /api/version. Separate from
 * STORE_PROTOCOL: a server can understand the state dir and still serve source
 * to anyone (#41's did).
 */
const READ_AUTH = 1;

// Give an explicit stop longer to verify a server busy with feedback writes.
const STOP_SERVER_TIMEOUT_MS = 5000;

/**
 * Check whether the recorded review server PID is known to have exited.
 * Missing, non-integer, or `pid <= 1` values fail closed (`false`) so timeout
 * refusal stays active. If the server runs in another PID namespace (for
 * example a container), `process.kill(pid, 0)` may report `ESRCH` — which is
 * treated as absent, falling back to pre-#409 behavior rather than locking the
 * user out — or may expose an unrelated process at that number or another error
 * (e.g. `EPERM`), which keeps the conservative refusal.
 */
function recordedServerExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

async function liveServer(root, { timeoutMs = 1500, failOnTimeout = false } = {}) {
  const s = readServe(root);
  if (!s?.url || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(s.url) || !s.serverId) return null;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const token = typeof s.token === "string" && /^[0-9a-f]{32,128}$/.test(s.token) ? s.token : null;
    const res = await fetch(new URL("api/version", s.url), { headers: token ? { "x-skeleton-token": token } : {}, signal });
    const v = await res.json();
    if (!(v.serverId === s.serverId && Number.isInteger(v.pid) && v.pid > 1 && (s.pid === undefined || s.pid === v.pid))) return null;
    return {
      url: s.url,
      pid: v.pid,
      feedbackEnabled: v.feedbackEnabled !== false,
      storeProtocol: v.storeProtocol ?? 1,
      token,
      readAuth: v.readAuth,
      feedbackOrder: v.feedbackOrder,
      // The server accepted this token: a server that ignores the header
      // answers 200 as well, so this alone proves nothing (see readsProtected).
      tokenAccepted: !!token && res.status === 200,
    };
  } catch {
    if (failOnTimeout && signal.aborted && !recordedServerExited(s.pid)) {
      die("the review server did not respond in time. Try again shortly. " +
        "If you have confirmed the server stopped, remove the project's stale .skeleton/serve.json record and retry.");
    }
    return null;
  }
}

/**
 * Is it safe to hand out this verified server's URL as hardened? It must claim
 * the capability, have accepted our token, and refuse the same reads without
 * it. A token in serve.json proves none of that, and a stale or planted marker
 * is caught by the refusals. /api/version is asked first: an older server's
 * GET / would record a page view nobody saw. Any doubt, a timeout included,
 * counts as no: the caller replaces the server, which costs a reload.
 */
async function readsProtected(server) {
  if (!server.token || !server.tokenAccepted || !Number.isInteger(server.readAuth) || server.readAuth < READ_AUTH) return false;
  try {
    const get = (route) => fetch(new URL(route, server.url), { signal: AbortSignal.timeout(1500) });
    for (const route of ["api/version", "api/data"]) {
      const res = await get(route);
      await res.body?.cancel();
      if (res.status !== 401) return false;
    }
    const shell = await get("");
    return shell.ok && !!shell.headers.get("content-security-policy") && !(await shell.text()).includes('id="skeleton-data"');
  } catch {
    return false;
  }
}

/**
 * Feedback queued by a pre-upgrade server (whose session ids lived in the
 * project's serve.json) can't be verified, and isn't migrated: a committed
 * serve.json looks exactly like a real one, so trusting its list would let a
 * repo vouch for its own feedback again. Tell the human to send it again.
 */
/** Does this project's next store access read the old location? */
const usesLegacy = (root) => storePath(root).startsWith(legacyConfigDir() + path.sep);

function warnLegacyQueue(root) {
  const n = legacyQueued(root);
  if (n) {
    console.error(
      `skel: warning: ${n} unread feedback file(s) were queued by an older \`skel serve\` and can't be verified; ` +
        "`skel feedback` will set them aside. If they're yours, send them again from the review page.",
    );
  }
}

/**
 * Progress is derived from the code (a step is filled once its fences hold no SKEL_TODO),
 * so a step filled without being started never ran \`skel done\`'s checks. Since #247 the
 * fill records each step started (\`startedSteps\`: empty at a first approve, carried over
 * on re-approval after reshape for steps whose title and bodies didn't change). The skeleton version doesn't cover fence bodies, so a body
 * filled before approval is noted too. A fill approved before that has no record (and keeps
 * none through reshape, \`legacyFill\`), and gets no notice rather than a wrong one.
 */
/** A step's title and every fence (file, title, body): what \`skel done\` checked. */
function stepPrint(step) {
  return crypto.createHash("sha256").update(JSON.stringify([step.id, step.title, step.fences.map((f) => [f.file, f.title, f.body])])).digest("hex");
}

function skippedStepsNote(state, candidates) {
  if (!Array.isArray(state.startedSteps)) return;
  const skipped = candidates.filter((s) => s.status === "filled" && s.id !== state.activeStep && !state.startedSteps.includes(s.id));
  if (!skipped.length) return;
  const ids = skipped.map((s) => s.id).join(", ");
  const one = skipped.length === 1;
  console.log(`note: step${one ? "" : "s"} ${ids} ${one ? "is" : "are"} filled but ${one ? "was" : "were"} never started (filled before approval, or without \`skel next\`), so \`skel done\` never checked ${one ? "it" : "them"}; \`skel start ${skipped[0].id} --force\` reopens ${one ? "it" : "one"} for \`skel done\` to check`);
}

function setActive(root, state, step, force = false) {
  const filled = step.status !== "todo";
  if (filled && !force) die(`step ${step.id} is already filled; \`skel start ${step.id} --force\` reopens it for rework`);
  const startedSteps = Array.isArray(state.startedSteps) ? [...new Set([...state.startedSteps, step.id])] : state.startedSteps;
  writeState(root, { ...state, phase: "fill", activeStep: step.id, ...(startedSteps ? { startedSteps } : {}) });
  console.log(`STEP ${step.id} active: ${step.title}`);
  if (filled) {
    const action = state.activeStep === step.id ? "Already active" : "Reopened";
    console.log(`${action} for rework because this step is filled. Edit only inside its fences and leave the marker lines in place. Run skel done again when finished.`);
  } else {
    console.log("Edit only inside these fences; replace each SKEL_TODO stub. Leave the marker lines in place.");
  }
  printFences(step);
}

const SKILLS = ["skeleton", "skeleton-fill"];
// The fill skill delegates each step's edits to this subagent (Read, Grep,
// Glob, Edit, MultiEdit only: no shell, no Write).
const AGENT = "skeleton-filler";

/** [source, destination] for every file install writes into .claude/. */
function installedFiles(claudeDir) {
  return [
    ...SKILLS.map((name) => [path.join(PKG_ROOT, "skills", name, "SKILL.md"), path.join(claudeDir, "skills", name, "SKILL.md")]),
    [path.join(PKG_ROOT, "agents", `${AGENT}.md`), path.join(claudeDir, "agents", `${AGENT}.md`)],
  ];
}

/**
 * Claude Code permission rules `install` adds, so the agent's own file tools
 * can't write the tool's state: Claude Code enforces deny rules before any
 * hook (a hook's "allow" can't lift them), and the Bash sandbox, when enabled,
 * turns them into OS-level write denials. Only `Edit(...)` path rules match
 * (they cover Write, MultiEdit and NotebookEdit too; `Write(path)` rules
 * never match). A `!` carve-out can't reopen diagrams/ inside a denied
 * .skeleton/**, so the state is listed path by path, with no wildcard but a
 * trailing /** (the only kind the Linux sandbox honours).
 *
 * The rules name the project by its ABSOLUTE real path (`//abs/path/...`): a
 * `/path` rule in .claude/settings.local.json anchors at the session's primary
 * working directory, not the project, so a session launched from a
 * subdirectory would protect <subdir>/.skeleton and miss the real state. On
 * Windows Claude Code matches POSIX-normalized paths (C:\x becomes /c/x).
 */
const STATE_PATHS = ["state.json", "serve.json", "review.html", "feedback/**", "feedback-history/**"];
const LEGACY_DENY_RULES = STATE_PATHS.map((p) => `Edit(/${STATE_DIR}/${p})`);

/** The project's real path, as Windows spells it on disk (true case) or as POSIX does. */
const realDir = (target) => fs.realpathSync.native(target);

/** The deny rules for a project's .skeleton/ state, or why there are none (install still adds the hook and the skills). */
function denyRules(target) {
  const { path: p, why } = rulePath(realDir(target));
  return why ? { rules: [], why } : { rules: STATE_PATHS.map((s) => `Edit(/${p}/${STATE_DIR}/${s})`), why: null };
}

/**
 * The deny rule for each dir skel's stores can be in, or why there is none. The
 * approved-skeleton records, the rendered review versions, the serve sessions
 * and the ownership records live in the state dir, outside every project, where
 * the hook's fence doesn't reach and only Claude Code's
 * outside-the-working-directory prompt (skipped by bypassPermissions) would
 * otherwise stand in the way. The old config dir gets one too, created or not:
 * a migration trusts what it finds there. skel writes the stores from its own
 * process, which deny rules don't apply to. Resolved now: a later change of
 * XDG_STATE_HOME or XDG_CONFIG_HOME leaves a rule guarding the dir it named.
 */
function storeDenyRules() {
  const toRule = (real, dir, name) => {
    const { path: p, why } = rulePath(real);
    return why ? { name, dir, rule: null, why } : { name, dir, rule: `Edit(/${p}/**)`, why: null };
  };
  const dir = skelStateDir();
  let current;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    current = toRule(realDir(dir), dir, "state dir");
  } catch (err) {
    current = { name: "state dir", dir, rule: null, why: `can't create or resolve ${dir} (${err.code ?? err.message})` };
  }
  const old = toRule(realish(legacyConfigDir()), legacyConfigDir(), "old config dir");
  return old.rule && old.rule === current.rule ? [current] : [current, old];
}

/**
 * Any deny rule shaped like one skel writes, for any project: the absolute
 * form or the old project-relative one. Used to report rules install and
 * uninstall leave alone (a moved project's, or ones whose ownership record
 * was lost), never to remove them.
 */
const SKEL_SHAPED = new RegExp(`^Edit\\((//.*)?/\\.skeleton/(${STATE_PATHS.map((p) => p.replace(/[.*]/g, (c) => `\\${c}`)).join("|")})\\)$`);
/** A store-dir rule's shape, any dir: `Edit(//<abs>/skel/**)`. Loose (any skel/ dir matches), so only ever reported as "possibly" ours. */
const STORE_SHAPED = /^Edit\(\/\/.*\/skel\/\*\*\)$/;
function reportLeftInPlace(settings, notOurs) {
  const deny = (settings.permissions?.deny ?? []).filter((r) => typeof r === "string" && !notOurs.includes(r));
  const left = deny.filter((r) => SKEL_SHAPED.test(r));
  if (left.length) {
    console.log(`left in place: ${left.length} ${STATE_DIR}/ deny rule(s) this install didn't add (a moved project's, a lost ownership record's, or your own); remove any you no longer want by hand:`);
    for (const r of left) console.log(`  ${r}`);
  }
  const cfg = deny.filter((r) => STORE_SHAPED.test(r));
  if (cfg.length) {
    console.log(`left in place: ${cfg.length} deny rule(s) for a .../skel/** dir that this install didn't add; possibly skel's store-dir rule from an old XDG_STATE_HOME or XDG_CONFIG_HOME, a moved project or a lost ownership record, or your own. Remove any you no longer want by hand:`);
    for (const r of cfg) console.log(`  ${r}`);
  }
}

/**
 * Where Claude Code loads .claude/settings.local.json from: the git root on
 * Linux/macOS/WSL, but the launch directory outside git, on native Windows, in
 * a home-directory repo, or when the root isn't the user's. Warn when the
 * project isn't a place both agree on, so a launch from a subdirectory would
 * load neither the rules nor the hook.
 */
function launchWarning(target) {
  const real = realDir(target);
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const git = (...args) => execFileSync("git", ["-C", real, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let why = null;
  if (process.platform === "win32") {
    why = "on native Windows, Claude Code loads it from the directory you start in";
  } else {
    let top = null;
    try { top = realDir(git("rev-parse", "--show-toplevel")); } catch {}
    if (!top) why = "outside a git repository, Claude Code loads it from the directory you start in";
    else if (same(top, realDir(os.homedir()))) why = "in a repository rooted at your home directory, Claude Code loads it from the directory you start in"
    else if (!same(top, real)) why = `the project isn't its git repository's root (${top}), and Claude Code loads it from the root, or from the directory you start in`;
    else {
      try {
        if (!same(path.resolve(real, git("rev-parse", "--git-dir")), path.resolve(real, git("rev-parse", "--git-common-dir")))) why = "in a git worktree, Claude Code loads it from the main checkout's root, so what install just wrote here isn't loaded: run `skel install` in the main checkout too";
      } catch {}
    }
  }
  if (why) console.log(`warning: the hook and the deny rules live in .claude/settings.local.json, and ${why}. ${/main checkout too$/.test(why) ? "" : `Start Claude Code in ${real} itself, not a subdirectory.`}`.trimEnd());
}

/**
 * Which deny rules this install added, kept OUTSIDE the project (next to the
 * serve-session store), so uninstall removes only those: a rule the user
 * already had survives install + uninstall.
 */
const ownedStorePath = (target) => storePath(target, "-install");
function readOwned(target) {
  const file = ownedStorePath(target);
  let text;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    die(`can't read install's ownership record ${file} (${err.code ?? err.message}). Fix it first: without it, install would treat its own rules as yours.`);
  }
  // Unreadable isn't missing: guessing here would orphan rules, or take the user's.
  let o;
  try { o = JSON.parse(text).ownedDeny; } catch {}
  if (!Array.isArray(o)) die(`install's ownership record ${file} is corrupt. Delete it to treat every current rule as yours, or restore a good copy, then run this again.`);
  // A record outside the project can still be planted. Install only ever adds
  // rules of these shapes, so anything else stays the user's, whatever it says.
  const strings = o.filter((x) => typeof x === "string");
  const ours = (r) => SKEL_SHAPED.test(r) || STORE_SHAPED.test(r) || LEGACY_DENY_RULES.includes(r);
  const foreign = strings.filter((r) => !ours(r));
  if (foreign.length) console.log(`warning: install's ownership record ${file} lists ${foreign.length} rule(s) install never writes, so they're left alone: ${foreign.join(", ")}`);
  return strings.filter(ours);
}
function writeOwned(target, owned, stopMode = null) {
  if (!owned.length && !stopMode) return fs.rmSync(ownedStorePath(target), { force: true });
  writeFileAtomic(ownedStorePath(target), JSON.stringify({ root: realDir(target), ownedDeny: owned, ...(stopMode ? { stopMode } : {}) }, null, 2) + "\n", 0o600);
}
/** The Stop mode in install's ownership record ("notify-only" | "block"), or null. Read after readOwned vetted the file. */
function readStopMode(target) {
  try {
    const m = JSON.parse(fs.readFileSync(ownedStorePath(target), "utf-8")).stopMode;
    return m === "notify-only" || m === "block" ? m : null;
  } catch { return null; }
}

/**
 * Rules an install from before ownership tracking wrote: the old
 * project-relative set, claimed only when no ownership record exists, the
 * scope gate hook is installed and all five are present (a user's own lone
 * `Edit(/.skeleton/state.json)` is never taken).
 */
function legacyOwned(settings, owned) {
  if (owned) return [];
  const deny = settings.permissions?.deny ?? [];
  const hooked = (settings.hooks?.PreToolUse ?? []).some((m) => m?.hooks?.some?.((hk) => isSkelHook(hk?.command)));
  return hooked && LEGACY_DENY_RULES.every((r) => deny.includes(r)) ? LEGACY_DENY_RULES : [];
}

/**
 * A project's .claude/settings.local.json, parsed, for install/uninstall to
 * merge into. Dies rather than risk the user's settings: a symlink on the way
 * (we'd write through it), JSON we can't parse (we'd drop it), or a shape we
 * don't understand (we'd clobber it).
 */
function openProjectSettings(dir, { forInstall = false } = {}) {
  const target = path.resolve(dir);
  if (!fs.existsSync(target)) {
    if (!forInstall) die(`${target} doesn't exist`);
    fs.mkdirSync(target, { recursive: true }); // as install always has: it creates the project dir
  } else if (!fs.statSync(target).isDirectory()) die(`${target} isn't a directory`);
  const claudeDir = path.join(target, ".claude");
  const settingsPath = path.join(claudeDir, "settings.local.json");
  const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  // A symlinked folder would aim our writes outside the project, and a
  // symlinked file may be someone's live checkout: refuse both.
  const dests = installedFiles(claudeDir).flatMap(([, dest]) => [path.dirname(path.dirname(dest)), path.dirname(dest), dest]);
  for (const p of new Set([claudeDir, settingsPath, ...(forInstall ? [path.join(target, ".gitignore")] : []), ...dests])) {
    if (isLink(p)) die(`${p} is a symlink; refusing to write through it`);
  }
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    } catch {
      die(`${settingsPath} isn't valid JSON; fix it first (overwriting it would drop your settings)`);
    }
  }
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const bad = !isObj(settings) ? "the file"
    : settings.permissions !== undefined && !isObj(settings.permissions) ? '"permissions"'
    : settings.permissions?.deny !== undefined && !Array.isArray(settings.permissions.deny) ? '"permissions.deny"'
    : settings.hooks !== undefined && !isObj(settings.hooks) ? '"hooks"'
    : settings.hooks?.PreToolUse !== undefined && !Array.isArray(settings.hooks.PreToolUse) ? '"hooks.PreToolUse"'
    : settings.hooks?.Stop !== undefined && !Array.isArray(settings.hooks.Stop) ? '"hooks.Stop"'
    : settings.hooks?.ConfigChange !== undefined && !Array.isArray(settings.hooks.ConfigChange) ? '"hooks.ConfigChange"'
    : null;
  if (bad) die(`${settingsPath}: ${bad} isn't shaped the way Claude Code expects; fix it first (we won't overwrite it)`);
  return { target, claudeDir, settingsPath, settings };
}

/** This checkout's root with forward slashes, as legacy copies and hook commands spell it. */
const PKG_ROOT_FWD = PKG_ROOT.split(path.sep).join("/");
/** How a human runs this checkout's CLI from a terminal, fully quoted. */
const TERMINAL_SKEL = `node "${SELF}"`;

/**
 * The deny rules install owns for `target`, merged into `settings` (not yet
 * written): { rules, added, stateRules, why, stores, prevOwned }.
 */
function mergeRules(target, settings) {
  const { rules: stateRules, why } = denyRules(target);
  const stores = storeDenyRules();
  const rules = [...new Set([...stateRules, ...stores.map((s) => s.rule).filter(Boolean)])];
  const prevOwned = readOwned(target);
  const stale = [...legacyOwned(settings, prevOwned), ...(prevOwned ?? []).filter((r) => !rules.includes(r))];
  settings.permissions ??= {};
  settings.permissions.deny = (settings.permissions.deny ?? []).filter((r) => !stale.includes(r));
  const added = rules.filter((r) => !settings.permissions.deny.includes(r));
  settings.permissions.deny.push(...added);
  return { rules, added, stateRules, why, stores, prevOwned };
}

/** Write the settings (only when they changed, so a re-run leaves the file as it was), then the ownership record. */
function writeRules(target, settingsPath, settings, { rules, added, prevOwned }, stopMode) {
  const text = JSON.stringify(settings, null, 2) + "\n";
  let old = null;
  try { old = fs.readFileSync(settingsPath, "utf-8"); } catch {}
  // Settings first: a failed write must never record rules that weren't added.
  if (old !== text) writeFileAtomic(settingsPath, text);
  // Ours: what we add now, plus what an earlier install added and still owns.
  // A rule that was already there and isn't recorded stays the user's.
  writeOwned(target, rules.filter((r) => added.includes(r) || prevOwned?.includes(r)), stopMode);
  // .skeleton/ is per-run state (and holds the human's feedback): keep it
  // out of commits, so a repo can't ship a verdict.
  const gi = path.join(target, ".gitignore");
  const giText = fs.existsSync(gi) ? fs.readFileSync(gi, "utf-8") : "";
  if (!/^\/?\.skeleton\/?$/m.test(giText)) fs.appendFileSync(gi, `${giText && !giText.endsWith("\n") ? "\n" : ""}.skeleton/\n`);
}

function reportRules(target, settings, { rules, added, stateRules, why, stores }) {
  const addedState = added.filter((r) => stateRules.includes(r));
  if (why) console.log(`warning: no permission deny rules for ${STATE_DIR}/ state: ${why}. The hook still guards it; to get the rules too, move the project to a plainer path and re-run install`);
  else console.log(addedState.length ? `added ${addedState.length} permission deny rule(s) for ${STATE_DIR}/ state` : `permission deny rules for ${STATE_DIR}/ already present`);
  for (const { name, rule, why: noRule } of stores) {
    if (noRule) console.log(`warning: no permission deny rule for skel's ${name}: ${noRule}. The hook still asks about edits there`);
    else console.log(`${added.includes(rule) ? `added a permission deny rule for skel's ${name}` : `permission deny rule for skel's ${name} already present`}: ${rule} (it is resolved now: re-run install if you change XDG_STATE_HOME or XDG_CONFIG_HOME)`);
  }
  reportLeftInPlace(settings, rules);
  launchWarning(target);
}

/**
 * Take skel's hooks out of a parsed settings object, whatever checkout or form
 * wrote them, keeping every other hook, shared matchers, group metadata and
 * pre-existing empty groups: { removed, block, notifyOnly } where block and
 * notifyOnly say which Stop flags the removed entries carried.
 */
function removeSkelHooks(settings) {
  let removed = 0;
  let block = false;
  let notifyOnly = false;
  const strip = (event, test) => {
    const groups = settings.hooks?.[event];
    if (!Array.isArray(groups)) return;
    const emptied = new Set();
    for (const group of groups) {
      if (!Array.isArray(group?.hooks) || !group.hooks.length) continue;
      const before = group.hooks.length;
      group.hooks = group.hooks.filter((hk) => !test(hk?.command));
      removed += before - group.hooks.length;
      if (!group.hooks.length) emptied.add(group);
    }
    settings.hooks[event] = groups.filter((g) => !emptied.has(g));
    if (!settings.hooks[event].length) delete settings.hooks[event];
  };
  strip("PreToolUse", isSkelHook);
  strip("Stop", (cmd) => {
    const found = skelStopHook(cmd);
    if (found) { block ||= found.block; notifyOnly ||= found.notifyOnly; }
    return !!found;
  });
  strip("ConfigChange", isSkelConfigHook);
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  return { removed, block, notifyOnly };
}

/**
 * A fill (or unreadable skeleton state) that removing the project's hooks would
 * leave unguarded: one at or above `target` or CLAUDE_PROJECT_DIR, or any
 * skeleton below `target`. The legacy gate guards a skeleton wherever an edited
 * file sits (it walks up from the file), so this looks everywhere but `.git`
 * and `node_modules`, including the scanner's skipped dirs (build/, target/…),
 * and follows directory links (each real dir once). It fails closed: a dir it
 * can't list or a tree deeper than it will walk counts as a possible fill.
 * Returns enrollment's verdict (or one shaped like it), or null.
 */
const FILL_WALK_SKIP = new Set([".git", "node_modules"]);
const FILL_WALK_DEPTH = 40;
async function formatEnrollment(hit, base, opts = {}) {
  if (!hit?.invalid) return hit;
  return await allowsForceInitHint(hit.root || base) ? enrollment(base, new Map(), { ...opts, allowForceHint: true }) : hit;
}

async function fillAtOrBelow(target) {
  for (const base of [target, process.env.CLAUDE_PROJECT_DIR].filter(Boolean)) {
    const status = enrollment(base);
    if (status.protected) return formatEnrollment(status, base);
  }
  const unsure = (why) => ({ protected: true, reason: `skel can't rule out a fill below the project (${why})` });
  const seen = new Set();
  const stack = [[path.resolve(target), 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let real;
    try { real = fs.realpathSync.native(dir); } catch (err) { if (err.code === "ENOENT") continue; return unsure(`can't resolve ${dir}: ${err.code ?? err.message}`); }
    if (seen.has(real)) continue;
    seen.add(real);
    if (depth > FILL_WALK_DEPTH) return unsure(`${dir} is more than ${FILL_WALK_DEPTH} levels deep`);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") continue;
      return unsure(`can't list ${dir}: ${err.code ?? err.message}`);
    }
    for (const e of entries) {
      const child = path.join(dir, e.name);
      if (e.name === STATE_DIR) {
        const status = enrollment(dir, new Map(), { boundary: dir });
        if (status.protected) return formatEnrollment(status, dir, { boundary: dir });
        continue;
      }
      if (FILL_WALK_SKIP.has(e.name)) continue;
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) { try { isDir = fs.statSync(child).isDirectory(); } catch { isDir = false; } }
      if (isDir) stack.push([child, depth + 1]);
    }
  }
  return null;
}

/** The Stop flags skel's Stop hook entries in these settings carry. */
function legacyStopFlags(settings) {
  let block = false;
  let notifyOnly = false;
  for (const g of settings.hooks?.Stop ?? []) {
    for (const hk of Array.isArray(g?.hooks) ? g.hooks : []) {
      const found = skelStopHook(hk?.command);
      if (found) { block ||= found.block; notifyOnly ||= found.notifyOnly; }
    }
  }
  return { block, notifyOnly };
}

/**
 * Other settings files with skel's hooks that install doesn't edit (it only
 * ever wrote .claude/settings.local.json): [file].
 */
function hooksElsewhere(target) {
  return [path.join(target, ".claude", "settings.json"), path.join(claudeConfigDir(), "settings.json")].filter((file) => {
    try { return hasLegacyHooks(JSON.parse(fs.readFileSync(file, "utf-8"))); } catch { return false; }
  });
}

/**
 * `skel install`: protect a project for the plugin. Writes the deny rules and
 * the ownership record (with the project's Stop mode), and migrates an older
 * install's hooks and skill/agent copies out of .claude/ once the plugin's
 * hooks are positively in place, never during a fill.
 */
async function installForPlugin(dir, mode) {
  const { target, claudeDir, settingsPath, settings } = openProjectSettings(dir, { forInstall: true });
  const rules = mergeRules(target, settings);
  const legacyHooks = hasLegacyHooks(settings);
  const copies = installedFiles(claudeDir).filter(([, dest]) => fs.existsSync(dest));
  const flags = legacyStopFlags(settings);
  let stopMode = mode ?? readStopMode(target);
  const kept = [];
  let removedHooks = 0;
  let removedCopies = [];
  const customized = [];
  if (legacyHooks || copies.length) {
    const fill = await fillAtOrBelow(target);
    const evidence = pluginEvidence(target);
    if (fill) {
      kept.push(`not removing the older install's hooks or skill copies: ${fill.reason}. Removing the gate mid-fill is what the settings guard holds, and the running session keeps its hooks anyway. Finish the skeleton or run \`skel reshape\`, then run \`skel install\` again.`);
    } else if (!evidence.ok) {
      kept.push(`keeping the older install's hooks and skill copies: there's no positive evidence the ${PLUGIN_ID} plugin's hooks would load for this project, so removing them could leave it with no gate:\n${evidence.problems.map((p) => `  - ${p}`).join("\n")}\n  Install or fix the plugin (see the README), then run \`skel install\` again; or run \`skel install --legacy\` to keep the old install up to date.`);
    } else {
      if (legacyHooks && flags.block && flags.notifyOnly && !mode) {
        kept.push("keeping the older install's hooks: its Stop hook entries carry both --block and --notify-only, so skel can't tell which mode you meant. Remove one of them from .claude/settings.local.json, or re-run with `skel install --notify-only` or `skel install --block`.");
      } else if (legacyHooks) {
        if (!mode && flags.notifyOnly) stopMode = "notify-only";
        else if (!mode && flags.block) stopMode = "block";
        removedHooks = removeSkelHooks(settings).removed;
      }
      for (const [src, dest] of copies) {
        const rel = path.relative(PKG_ROOT, src).split(path.sep).join("/");
        let text = null;
        try { text = fs.readFileSync(dest, "utf-8"); } catch {}
        if (text !== null && isLegacyCopy(rel, text, fs.readFileSync(src, "utf-8"))) removedCopies.push(dest);
        else customized.push(dest);
      }
    }
  }
  writeRules(target, settingsPath, settings, rules, stopMode);
  for (const dest of removedCopies) {
    fs.rmSync(dest, { force: true });
    if (path.basename(dest) === "SKILL.md") { try { fs.rmdirSync(path.dirname(dest)); } catch {} } // only if we left it empty
  }
  reportRules(target, settings, rules);
  console.log(`Stop mode for this project: ${stopMode === "notify-only" ? "notify only: warn and let Claude stop if drift remains" : "ask Claude to correct each unchanged drift report once; if the same drift remains, warn and let it stop (default)"}${stopMode ? ` (recorded in ${ownedStorePath(target)})` : ""}`);
  for (const k of kept) console.log(`warning: ${k}`);
  if (removedHooks) console.log(`removed ${removedHooks} hook(s) an older skel install added to ${settingsPath} (your other hooks are untouched)`);
  for (const dest of removedCopies) console.log(`removed ${dest}: an unmodified copy an older skel install wrote (the plugin serves it now)`);
  for (const dest of customized) console.log(`left in place: ${dest} isn't a copy skel shipped (you changed it, or it's yours). The plugin's /skel:* skills and skel:skeleton-filler agent are separate; remove this one by hand once you don't need it.`);
  const plugin = pluginStatus(target);
  if (!plugin.enabled) {
    console.log(`note: the ${PLUGIN_ID} plugin isn't enabled for this project, so these rules have no hooks to go with them yet. Install it at local or project scope:\n  claude plugin marketplace add mitchjablonski/skeleton-skills --scope local\n  claude plugin install ${PLUGIN_ID} --scope local\nthen restart Claude Code.`);
  } else if (removedHooks || removedCopies.length) {
    console.log("note: settings on disk can't show what a running session loaded. Restart Claude Code (or run /reload-plugins), then check /hooks: skel's PreToolUse, Stop and ConfigChange hooks should each appear once, from the plugin.");
  }
  for (const file of hooksElsewhere(target)) console.log(`warning: ${file} also has skel's hooks${plugin.enabled ? ", so with the plugin they run twice" : ""}. install never edits that file; remove them by hand.`);
  const reg = registrationNotice(target, "cli");
  if (reg) console.log(`warning: ${reg}`);
  if (enrollment(target).protected) console.log("note: a fill is active, so a running Claude Code session won't reload these settings: it keeps enforcing the rules it loaded until you restart it.");
  const storesNote = await storeNotice(target);
  if (storesNote) console.log(`note: ${storesNote}`);
  if (/[\\/]plugins[\\/]cache[\\/]/.test(PKG_ROOT)) console.log(`note: this skel runs from Claude Code's plugin cache (${PKG_ROOT}), which moves with every update and is removed after one. For terminal recovery, keep a clone of skeleton-skills and run its bin/skel.mjs.`);
  else console.log(`To run skel from a terminal (recovery, uninstall, migrate), use this checkout: ${TERMINAL_SKEL}`);
}

/** `skel install --legacy`: today's full install, kept for one release. */
async function installLegacy(dir, mode) {
  // The hook command runs through a shell: refuse an install path that a
  // shell would interpret rather than quote it and hope. Windows paths are
  // written with forward slashes (Node accepts them), so their backslashes
  // never reach the shell.
  if (/["'`$\n\r]/.test(PKG_ROOT) || (process.platform !== "win32" && PKG_ROOT.includes("\\"))) {
    die(`can't install from a path containing quotes, $, backticks${process.platform === "win32" ? "" : " or backslashes"}: ${PKG_ROOT}`);
  }
  const { target, claudeDir, settingsPath, settings } = openProjectSettings(dir, { forInstall: true });
  const rules = mergeRules(target, settings);
  for (const [src, dest] of installedFiles(claudeDir)) {
    writeFileAtomic(dest, renderLegacy(fs.readFileSync(src, "utf-8"), PKG_ROOT_FWD));
  }
  const command = `node "${HOOK}"`;
  settings.hooks ??= {};
  settings.hooks.PreToolUse ??= [];
  const matcher = "Write|Edit|MultiEdit|NotebookEdit|Bash";
  // Shared matchers and metadata belong to the user's remaining hooks.
  let ours = false;
  let firstHook = null;
  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter((group) => {
    if (!Array.isArray(group?.hooks)) return true;
    const before = group.hooks.length;
    group.hooks = group.hooks.filter((hook) => {
      if (!isSkelHook(hook?.command)) return true;
      firstHook ??= hook;
      return false;
    });
    const removed = group.hooks.length !== before;
    ours ||= removed;
    return !removed || group.hooks.length > 0;
  });
  settings.hooks.PreToolUse.push({ matcher, hooks: [{ ...(firstHook ?? { type: "command" }), command }] });
  // The Stop hook checks for drift at the end of every turn during a fill.
  // Found by its script, so a moved clone is updated in place, duplicates
  // (two installs, a hand-added copy) collapse to the first, and a `--block`
  // on any of them survives a reinstall.
  const stopCommand = `node "${STOP_HOOK}"`;
  settings.hooks.Stop ??= [];
  let stopOurs = null;
  let block = false;
  let notifyOnly = false;
  const emptied = new Set();
  for (const m of settings.hooks.Stop) {
    if (!Array.isArray(m?.hooks) || !m.hooks.length) continue;
    m.hooks = m.hooks.filter((hk) => {
      const found = skelStopHook(hk?.command);
      if (!found) return true;
      block ||= found.block;
      notifyOnly ||= found.notifyOnly;
      if (stopOurs) return false;
      stopOurs = hk;
      return true;
    });
    if (!m.hooks.length) emptied.add(m);
  }
  settings.hooks.Stop = settings.hooks.Stop.filter((m) => !emptied.has(m));
  if (mode) { block = mode === "block"; notifyOnly = mode === "notify-only"; }
  const stopFlags = block ? " --block" : notifyOnly ? " --notify-only" : "";
  if (block && notifyOnly) console.log("warning: conflicting Stop hook modes; keeping --block. Remove the old --block entry to use --notify-only");
  if (stopOurs) stopOurs.command = stopCommand + stopFlags;
  else settings.hooks.Stop.push({ hooks: [{ type: "command", command: stopCommand + stopFlags }] });
  // Freeze ordinary settings reloads during a fill. Keep other hooks and
  // groups; remove only our exact standalone command, including moved clones.
  settings.hooks.ConfigChange ??= [];
  const configGroups = settings.hooks.ConfigChange;
  const emptiedConfigs = new Set();
  for (const group of configGroups) {
    if (!Array.isArray(group?.hooks) || !group.hooks.length) continue;
    group.hooks = group.hooks.filter((hk) => !isSkelConfigHook(hk?.command));
    if (!group.hooks.length) emptiedConfigs.add(group);
  }
  settings.hooks.ConfigChange = configGroups.filter((g) => !emptiedConfigs.has(g));
  settings.hooks.ConfigChange.push({
    matcher: "user_settings|project_settings|local_settings",
    hooks: [{ type: "command", command: `node "${CONFIG_HOOK}"` }],
  });
  writeRules(target, settingsPath, settings, rules, readStopMode(target));
  console.log(`installed /skeleton and /skeleton-fill into ${claudeDir}/skills`);
  console.log(`installed the skeleton-filler subagent into ${claudeDir}/agents (restart Claude Code if that folder is new)`);
  console.log(ours ? "scope gate hook updated" : `added scope gate hook to ${settingsPath}`);
  console.log(stopOurs ? "drift check (Stop) hook updated" : `added drift check (Stop) hook to ${settingsPath}`);
  console.log(`settings-reload guard (ConfigChange) configured; settings changes are held during a fill`);
  reportRules(target, settings, rules);
  if (pluginStatus(target).enabled) console.log(`warning: the ${PLUGIN_ID} plugin is enabled for this project too, so skel's hooks now run twice. Run \`skel install\` (without --legacy) to use the plugin's alone, or disable the plugin.`);
  if (enrollment(target).protected) console.log("note: a fill is active, so a running Claude Code session won't reload these settings: it keeps enforcing the rules it loaded until you restart it.");
  const storesNote = await storeNotice(target);
  if (storesNote) console.log(`note: ${storesNote}`);
  console.log(`optional: Claude Code's Bash sandbox can enforce those rules at the OS level; see "Security model" in the README (skel needs "excludedCommands": ["node \\"${SELF}\\" *"])`);
}

const commands = {
  help() {
    console.log(HELP);
  },

  async init(args) {
    const gate = flag(args, "gate", "ask");
    if (!["ask", "deny"].includes(gate)) die("--gate must be ask or deny");
    const force = args.includes("--force");
    const title = args.filter((a) => a !== "--force").join(" ").trim();
    if (!title) die('usage: skel init "<title>"');
    const root = findRoot(process.cwd()) ?? process.cwd();
    if (force) await refuseInStrict(root, "init-force");
    const existing = readState(root);
    const hasStateFile = (() => { try { fs.lstatSync(statePath(root)); return true; } catch (err) { return err.code !== "ENOENT"; } })();
    if (existing || hasStateFile) await refuseInStrict(root, "init");
    if (existing && existing.phase !== "done" && !force) {
      die(`a skeleton is already in progress here: "${existing.title}" (phase: ${existing.phase}). Use --force to replace it.`);
    }
    const old = await liveServer(root, { failOnTimeout: true });
    initState(root, title);
    writeState(root, { ...readState(root), gate });
    clearConfigNotices(root);
    // A new skeleton starts with no feedback and no review server: nothing
    // left over (or shipped in the repo) can pose as this review's notes.
    if (old) { try { process.kill(old.pid); } catch {} }
    for (const f of [queueDir(root), historyDir(root), servePath(root)]) fs.rmSync(f, { force: true, recursive: true });
    try {
      discardUnusedStateDirFiles(root);
      clearSessions(root);
      clearSnapshot(root);
      clearRendered(root);
    } catch (err) {
      console.error(`skel: warning: couldn't clear the previous skeleton's review sessions and approval record (${err.path ?? err.code ?? err.message}${err.path ? `: ${err.code}` : ""})`);
    }
    console.log(`skel: "${title}" started in ${root} (phase: scaffold, gate: ${gate})`);
    warnDeepPairing(readDeepPairing(root));
    if (!gitignoresStateDir(root)) console.log(`note: ${STATE_DIR}/ holds local working state; you can add it to .gitignore (skel doesn't edit .gitignore here)`);
  },

  async track(args) {
    if (!args.length) die("usage: skel track <file...>");
    const root = requireRoot();
    const state = await requireState(root);
    const rels = args.map((a) => path.relative(root, path.resolve(a)).split(path.sep).join("/"));
    const missing = rels.filter((r) => !fs.existsSync(path.join(root, r)));
    if (missing.length) die(`not found: ${missing.join(", ")}`);
    const outside = rels.filter((r) => !insideRoot(root, path.join(root, r)) || !fs.statSync(path.join(root, r)).isFile());
    if (outside.length) die(`only files inside the project can be tracked: ${outside.join(", ")}`);
    writeState(root, { ...state, files: [...new Set([...(state.files ?? []), ...rels])] });
    console.log(`tracking ${rels.join(", ")}`);
  },

  async status(args) {
    refreshReceiptIndex(); // #55: the hooks' index of record roots, if a record came or went without one
    const root = findRoot(process.cwd());
    const configNotice = readConfigNotice(process.env.CLAUDE_PROJECT_DIR || process.cwd()) || (root && readConfigNotice(root));
    if (!root) {
      if (configNotice) console.error(configNotice);
      // #55: a deleted .skeleton with a record the hooks can't prove is this project's.
      for (const dir of new Set([process.cwd(), process.env.CLAUDE_PROJECT_DIR].filter(Boolean))) {
        const note = aliasNotice(dir, { deleted: true });
        if (note) console.error(`skel: ${note}`);
      }
      die(`no ${STATE_DIR}/state.json here or above — run \`skel init "<title>"\` first`);
    }
    const feedbackLock = [feedbackLockNotice(root), feedbackOrderNotice(root)].filter(Boolean).join("\n") || null;
    // #78: strict-tier status from the default verifier, which is never active
    // in this release. There is no way to request strict yet, so the human
    // output has no strict lines; the JSON always carries the field. When
    // strict is requested, the human output leads with them (#229).
    let strict = null;
    let strictInconclusive = false;
    try {
      strict = await projectStrictStatus(root);
    } catch {
      strictInconclusive = true;
    }
    if (!strict || typeof strict.requested !== "boolean") {
      strictInconclusive = true;
      strict = Object.freeze({
        state: "inconclusive",
        requested: null,
        summary: `Strict tier: inconclusive. ${PROMPT_NOTICE_INCONCLUSIVE[0]}`,
        next: PROMPT_NOTICE_INCONCLUSIVE[1],
      });
    }
    const strictLead = strictInconclusive
      ? [
          `strict: inconclusive — ${PROMPT_NOTICE_INCONCLUSIVE[0]}`,
          `Next: ${PROMPT_NOTICE_INCONCLUSIVE[1]}`,
        ]
      : strictStatusLead(strict);
    const state = readState(root);
    if (!validState(state)) {
      const stateFile = path.join(root, STATE_DIR, "state.json");
      const error = (await allowsForceInitHint(root, strict))
        ? `can't read ${stateFile}; repair that file or run \`skel init --force "<title>"\` from ${root} (requires approval in Claude Code)`
        : `can't read ${stateFile}; leave it in place and ask the operator to repair or check the project from the strict launcher`;
      if (args.includes("--json")) {
        console.log(JSON.stringify({ error, configNotice, ...(feedbackLock ? { feedbackLockNotice: feedbackLock } : {}), strict }, null, 2));
        process.exitCode = 1;
        return;
      }
      for (const line of strictLead) console.error(line);
      if (configNotice) console.error(configNotice);
      if (feedbackLock) console.error(feedbackLock);
      die(error);
    }
    const { steps, errors, files } = snapshot(root, state);
    // The skeleton's own files only: agents run this constantly, and discovery and hashing every member can take many seconds.
    const drift = state.phase === "fill" ? verifySnapshot(root, state, files) : null;
    const record = state.phase === "fill" && !drift.reason ? readSnapshot(root) : null;
    const gap = record && coverageGap(record);
    const coverage = record && !gap ? record.coverage : null;
    const sourceCheck = { ...(gap ? { coverageGap: gap } : {}), ...(coverage ? { coverage: { id: coverage.id, policy: coverage.policy, mode: coverage.discovery.mode, fullCheck: "done and finalize" } } : {}) };
    const stores = await storeNotice(root);
    let registration = null;
    try { registration = registrationNotice(root, "cli"); } catch {}
    if (strictInconclusive) process.exitCode = 1;
    if (args.includes("--json")) {
      console.log(JSON.stringify({ ...state, errors, drift, ...sourceCheck, configNotice, ...(feedbackLock ? { feedbackLockNotice: feedbackLock } : {}), ...(stores ? { storeNotice: stores } : {}), ...(registration ? { registrationNotice: registration } : {}), strict, steps: steps.map(({ fences, ...s }) => ({
        ...s, fences: fences.map(({ body, ...f }) => f),
      })) }, null, 2));
      return;
    }
    for (const line of strictLead) console.log(line);
    // The same words as the review page's progress line (lib/review-progress.js).
    if (state.phase === "done") {
      const fin = finalizedRecord(state);
      console.log(`${state.title} — phase: done — finalized: ${fin ? `all ${fin.steps.length} step${fin.steps.length === 1 ? "" : "s"} filled and markers removed` : "markers removed"}`);
      if (configNotice) console.log(configNotice);
      if (feedbackLock) console.log(`  ! ${feedbackLock}`);
      if (stores) console.log(`  ! ${stores}`);
      if (registration) console.log(`  ! ${registration.replace(/\n/g, "\n  ! ")}`);
      return;
    }
    const active = state.activeStep && steps.some((s) => s.id === state.activeStep) ? state.activeStep : null;
    const done = steps.filter((s) => s.status === "filled" && s.id !== active).length;
    console.log(`${state.title} — phase: ${state.phase}${state.activeStep ? `, active: ${state.activeStep}` : ""} — ${done}/${steps.length} done${active ? ` · step ${active} filling` : ""}`);
    if (configNotice) console.log(configNotice);
    if (feedbackLock) console.log(`  ! ${feedbackLock}`);
    for (const s of steps) {
      const mark = s.id === state.activeStep ? "▶" : s.status === "filled" ? "✓" : "·";
      console.log(`  ${mark} ${s.id.padEnd(5)} ${s.title}  (${s.fences.map((f) => `${f.file}:${f.openLine}`).join(", ")})`);
    }
    for (const e of errors) console.log(`  ! ${e}`);
    if (stores) console.log(`  ! ${stores}`);
    if (registration) console.log(`  ! ${registration.replace(/\n/g, "\n  ! ")}`);
    if (drift && !drift.ok) console.log(`  ! ${formatDrift(drift).replace(/\n/g, "\n    ")}\n    (skel done and skel finalize refuse until it's resolved)`);
    if (gap) console.log(`  ! ${gap}`);
    // Rediscovering the source set takes from a quarter of a second to several
    // seconds on a Windows drive under WSL, too slow for a command agents run
    // constantly: say plainly what this didn't check (#67 B6).
    if (coverage) console.log(`  (this checked the skeleton's own files. skel done and skel finalize check source baseline ${coverage.id} for new, deleted or changed reviewable source paths)`);
    // Diagram nodes named step_<id> that match no step are silently uncolored
    // on the page; say so here.
    for (const d of readDiagrams(root)) {
      const ids = [...d.source.matchAll(/\bstep_([A-Za-z0-9_]+)/g)].map((m) => m[1].replace(/_/g, "."));
      const unknown = [...new Set(ids)].filter((id) => !steps.some((st) => st.id === id));
      if (unknown.length) console.log(`  ! diagram ${d.name}: node${unknown.length > 1 ? "s" : ""} ${unknown.map((i) => `step_${i.replace(/\./g, "_")}`).join(", ")} match no step`);
    }
  },

  async pr() {
    const root = requireRoot();
    const state = await requireState(root);
    // One scan; the approval record is used only when it belongs to this
    // skeleton (the same guard as status), so a stale record isn't shown.
    const scan = state.phase === "done" ? { steps: [], errors: [], files: [] } : snapshot(root, state);
    const drift = state.phase === "fill" ? verifySnapshot(root, state, scan.files) : null;
    const record = state.phase === "fill" && !drift.reason ? readSnapshot(root) : null;
    const coverage = record && !coverageGap(record) ? record.coverage : null;
    process.stdout.write(renderPrBody({
      title: state.title, phase: state.phase, steps: scan.steps, errors: scan.errors,
      finalized: state.phase === "done" ? finalizedRecord(state) : null,
      activeStep: state.activeStep ?? null, diagrams: readDiagrams(root), approvedVersion: record?.version ?? null,
      drift, coverage: coverage ? { id: coverage.id } : null,
    }));
  },

  async review() {
    const root = requireRoot();
    const out = writeReview(root, await requireState(root), await loadEscapeCheck());
    console.log(out);
    console.log(`file://${out}`);
    // On WSL a Windows browser can't open /tmp/... or file:///mnt/c/...
    const win = windowsReviewPath(out);
    if (win) console.log(`from Windows: ${win}`);
  },

  async serve(args) {
    const root = requireRoot();
    const stopping = args.includes("--stop");
    const running = await liveServer(root, { timeoutMs: stopping ? STOP_SERVER_TIMEOUT_MS : undefined, failOnTimeout: true });
    if (stopping) {
      if (running) { try { process.kill(running.pid); } catch (err) { if (err.code !== "ESRCH") throw err; } console.log(`stopped the review server (${running.url})`); }
      else console.log("no review server running");
      fs.rmSync(servePath(root), { force: true });
      return;
    }
    await requireState(root);
    const feedbackEnabled = args.includes("--send");
    const mode = feedbackEnabled ? "feedback enabled" : "read-only";
    const explainMode = () => console.log(feedbackEnabled
      ? "Send mode: send feedback from the page; Claude reads it with `skel feedback`."
      : "Copy mode: comment on the page, then copy feedback and paste it into chat.");
    // A verified server is reused, and its token kept, only if its reads are
    // shown to need that token. Anything else from before #39 is replaced.
    const protectedReads = running ? await readsProtected(running) : false;
    if (running && protectedReads && running.feedbackEnabled === feedbackEnabled && running.storeProtocol >= STORE_PROTOCOL && running.feedbackOrder === 1) {
      console.log(`skel review: ${running.url}#t=${running.token} (${mode}; already running; \`skel serve --stop\` stops it)`);
      explainMode();
      return;
    }
    if (running) {
      try { process.kill(running.pid); } catch (err) { if (err.code !== "ESRCH") throw err; }
      // Let it exit and release the port first, so the new server can take
      // the same port (and origin) instead of racing it onto a random one.
      for (const end = Date.now() + 3000; Date.now() < end;) {
        try { process.kill(running.pid, 0); } catch { break; }
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!protectedReads) console.log("replaced the running review server: it didn't show that its reads need the review token. Reload any tab still open on it, using the URL below.");
    }
    const { session } = feedbackEnabled ? newServeSession() : {};
    // One token, for reading and for Send: the page must hold it to do either,
    // so a second one would protect nothing from whatever can read the first.
    // A mode switch replaces a server we just verified, whose reads need its
    // token, and keeps that token, so open tabs follow it and reload. Any other
    // start gets a fresh one: a token left in serve.json by a dead server,
    // shipped in a repo, or never guarding reads isn't picked up, unless a
    // local process answers for it and passes readsProtected (same-user: out of
    // scope, and it could read the real token anyway).
    const token = protectedReads ? running.token : crypto.randomBytes(24).toString("hex");
    const tokenOk = (req) => {
      const given = Buffer.from(String(req.headers["x-skeleton-token"] ?? ""));
      const want = Buffer.from(token);
      return given.length === want.length && crypto.timingSafeEqual(given, want);
    };
    const serverId = crypto.randomBytes(12).toString("hex");
    // The session store vouches for this run's feedback. If it can't be
    // written, still serve the page (it's useful to read), but say plainly
    // that what's sent from it won't reach the agent (and refuse sends).
    let recorded = true;
    try {
      if (feedbackEnabled) addSession(root, session);
    } catch (err) {
      recorded = false;
      console.error(
        `skel: warning: can't record this review session in ${err.path ?? "skel's state dir"} (${err.code ?? err.message}). ` +
          "The page works, but it can't send feedback; copy it by hand, or make that directory writable (or set XDG_STATE_HOME) and restart `skel serve`.",
      );
    }
    warnLegacyQueue(root);
    // Polls re-stat only the skeleton's own files (fenced and tracked); finding
    // fences in NEW files takes a full search, which runs in a child process
    // so it never blocks a request (a git grep on WSL's /mnt/c can take
    // seconds). It runs every 30s while a page is polling, and on a page load
    // once the last one is >5s old.
    const cache = new Map();
    const escapeCheck = await loadEscapeCheck();
    let known = scanRepo(root, cache).files.map((f) => path.join(root, f));
    let searching = false;
    let lastSearch = Date.now();
    let lastPoll = 0;
    // Tracked files the search would look in (not gitignored, not under a
    // skipped dir), so one that gains fences shows up on the next poll, not
    // the next search. Ones the search excludes stay out: the page and the
    // CLI agree on the steps. Asked once per file between searches.
    const trackedSearchable = new Map();
    const pollTracked = (state) => {
      const rels = (state.files ?? []).map(String).filter((rel) => insideRoot(root, path.join(root, rel)));
      const fresh = rels.filter((rel) => !trackedSearchable.has(rel));
      if (fresh.length) {
        const ok = new Set(searchable(root, fresh));
        for (const rel of fresh) trackedSearchable.set(rel, ok.has(rel));
      }
      return rels.filter((rel) => trackedSearchable.get(rel)).map((rel) => path.join(root, rel));
    };
    const refresh = () => {
      if (searching) return;
      searching = true;
      execFile(process.execPath, [SELF, "__candidates"], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }, (err, out) => {
        searching = false;
        lastSearch = Date.now();
        if (!err) { try { known = JSON.parse(out); } catch {} }
        // .gitignore may have changed: ask again about tracked files.
        trackedSearchable.clear();
      });
    };
    setInterval(() => { if (Date.now() - lastPoll < 60_000) refresh(); }, 30_000).unref();
    const current = () => {
      const state = readState(root);
      // Tracked files are polled for fences only if the search would look in
      // them (pollTracked); buildReviewData reads the others' text itself.
      // Keep watching files that have fences or malformed markers until the
      // next search.
      const { record, ...data } = buildReviewData(root, state, cache, [...new Set([...known, ...pollTracked(state)])], escapeCheck);
      const watched = [...data.steps.flatMap((st) => st.locations.map((l) => l.file)), ...data.errored];
      known = [...new Set([...known, ...watched.map((f) => path.join(root, f))])];
      const { generatedAt, errored, ...stable } = data;
      return { data, record, version: crypto.createHash("sha1").update(JSON.stringify(stable)).digest("hex").slice(0, 12) };
    };
    const superseded = () => readServe(root)?.serverId !== serverId;
    let origin = "";
    const hosts = new Set();
    const server = http.createServer((req, res) => {
      // Refusals answer before reading a body; drain it so the client gets the
      // status instead of a connection reset (Windows resets on unread input).
      const refuse = (code, text) => { req.resume(); res.writeHead(code, { connection: "close" }).end(text); };
      try {
        // DNS rebinding: only answer requests addressed to us by name.
        if (!hosts.has(String(req.headers.host ?? "").toLowerCase())) return void refuse(421, "misdirected request");
        if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
          // The shell and the client script are the same for every project:
          // no source, no token. Everything else needs the token.
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-frame-options": "DENY",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "content-security-policy": SHELL_CSP,
          });
          res.end(renderShell());
        } else if (req.method === "GET" && req.url === "/assets/review.js") {
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(clientScript());
        } else if (req.method === "GET" && (req.url === "/api/data" || req.url === "/api/version") && !tokenOk(req)) {
          refuse(401, "this needs the review token: open the URL `skel serve` prints");
        } else if (req.method === "GET" && req.url === "/api/data") {
          lastPoll = Date.now();
          // Serve what we know now; the page's polls pick up the search's result.
          if (Date.now() - lastSearch > 5_000) refresh();
          const { data, record, version } = current();
          // Remember what the human was shown, so `skel approve` can diff
          // against the version they reviewed. This is the read that shows
          // it: the shell alone shows nothing.
          noteRendered(root, record);
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify(pagePayload(data, { version, feedbackEnabled, serverId })));
        } else if (req.method === "GET" && req.url === "/api/version") {
          lastPoll = Date.now();
          const now = current();
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ version: now.version, skeletonVersion: now.data.skeletonVersion, serverId, pid: process.pid, feedbackEnabled, storeProtocol: STORE_PROTOCOL, readAuth: READ_AUTH, feedbackOrder: 1 }));
        } else if (req.method === "POST" && req.url === "/api/feedback") {
          if (!feedbackEnabled) { req.resume(); return void res.writeHead(405, { Allow: "GET", connection: "close" }).end("read-only review; reload and use Copy feedback for Claude"); }
          // Cross-site writes: same origin, a JSON content type (forces a CORS
          // preflight we never answer), and the review token from the page.
          const sameOrigin = !req.headers.origin || hosts.has(String(req.headers.origin).replace(/^https?:\/\//, "").toLowerCase());
          const json = String(req.headers["content-type"] ?? "").split(";")[0].trim() === "application/json";
          if (!sameOrigin || !json || !tokenOk(req)) return void refuse(403, "forbidden");
          // A newer server (or a new skeleton) took over: don't accept notes
          // the agent would no longer trust.
          if (superseded()) return void refuse(409, `this review page is out of date; reload ${readServe(root)?.url ?? "the new review URL"}`);
          if (!recorded) return void refuse(503, "skel serve couldn't record its session, so Claude wouldn't trust this feedback; copy it to Claude by hand");
          let body = "";
          req.on("data", (c) => { body += c; if (body.length > 2_000_000) req.destroy(); });
          req.on("end", async () => {
            try {
              const fb = sendRecord(cleanFeedback(JSON.parse(body)));
              let now;
              await storeFeedbackForHttp(root, session, fb, () => (now = current().data.skeletonVersion));
              // A page that was already out of date is told so (the notes are
              // still delivered, marked stale).
              if (fb.version && fb.version !== now) {
                res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ stale: true, reviewed: fb.version, current: now }));
              } else res.writeHead(204).end();
            } catch (err) {
              res.writeHead(isFeedbackError(err) ? 503 : 400).end(isFeedbackError(err) ? err.message : "bad feedback payload");
            }
          });
        } else {
          res.writeHead(404).end("not found");
        }
      } catch {
        res.writeHead(500).end("internal error");
      }
    });
    // Keep the verified live origin during takeover, even if it used a
    // fallback port. An explicit port still takes precedence.
    const takeoverPort = protectedReads ? Number(new URL(running.url).port || 80) : 0;
    const preferred = Number(flag(args, "port", "0")) || takeoverPort || 41000 + (Number.parseInt(crypto.createHash("sha1").update(root).digest("hex").slice(0, 6), 16) % 8000);
    const onListening = () => {
      const p = server.address().port;
      for (const h of [`127.0.0.1:${p}`, `localhost:${p}`]) hosts.add(h);
      origin = `http://127.0.0.1:${p}`;
      writeFileAtomic(servePath(root), JSON.stringify({ url: `${origin}/`, port: p, pid: process.pid, serverId, feedbackEnabled, token }), 0o600);
      console.log(`skel review: ${origin}/#t=${token} (${mode})`);
      explainMode();
      console.log("Keep this process running while reviewing. Stop with Ctrl+C or `skel serve --stop` from another terminal.");
    };
    // The preferred port can be briefly busy (a server that is still closing,
    // or a short-lived connection's ephemeral port): retry it for a moment
    // before falling back to any free port (about 4 seconds). The listening
    // handler is registered once; listen() is called without a callback so
    // retries don't stack handlers.
    let attempts = 0;
    const onError = (err) => {
      if (err.code !== "EADDRINUSE") throw err;
      if (attempts === 0) console.log(`skel serve: port ${preferred} is busy; waiting up to 4 seconds for it…`);
      if (++attempts <= 40) return void setTimeout(() => { server.once("error", onError); server.listen(preferred, "127.0.0.1"); }, 100);
      console.log(`skel serve: port ${preferred} stayed busy, so this review uses a different port. Tabs open on the old address keep their drafts there; reopen the review at the new URL below.`);
      server.listen(0, "127.0.0.1");
    };
    server.once("listening", onListening);
    server.once("error", onError);
    server.listen(preferred, "127.0.0.1");
  },

  // Internal: the full fence search, run by `serve` in a child process.
  __candidates() {
    const root = requireRoot();
    console.log(JSON.stringify(scanRepo(root).files.map((f) => path.join(root, f))));
  },

  async feedback(args) {
    const root = requireRoot();
    // The agent's Bash tool times out at 120s by default: keep each wait under
    // it and let the skill loop.
    const wait = Math.min(Number(flag(args, "wait", "0")) || 0, 110);
    const deadline = performance.now() + wait * 1000;
    let readonly = false;
    // No server (a static review, or it stopped): nothing can send, so don't
    // sit out the wait. Only once none has answered for NO_SERVER_GRACE in a
    // row: `skel serve` scans the project before it listens (and only then
    // writes serve.json), so one just started in the background, or
    // restarting, must not be mistaken for none.
    let noServer = false;
    let missingSince = null;
    while (pendingCount(root) === 0) {
      const live = await liveServer(root);
      if (live?.feedbackEnabled === false) { readonly = true; break; }
      missingSince = live ? null : missingSince ?? performance.now();
      if (wait && missingSince !== null && performance.now() - missingSince >= NO_SERVER_GRACE) { noServer = true; break; }
      if (performance.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    warnLegacyQueue(root);
    const taken = takeFeedback(root);
    if (taken.quarantined) {
      console.log(
        `ignored ${taken.quarantined} feedback file(s) that didn't come from this \`skel serve\` run (moved to ${STATE_DIR}/feedback-history). ` +
          "They are not the human's feedback; don't act on them.\n",
      );
    }
    if (taken.status === "ok") {
      const state = await requireState(root);
      console.log(feedbackMarkdown(state.title, mergeRecords(taken.records, state.reviewRound ?? null), state.phase));
    }
    else if (readonly) console.log("READ_ONLY: the review is read-only; the human's feedback arrives as a chat message. Wait for it; don't poll. Only if the human asks for direct Send: skel serve --send.");
    else if (noServer) console.log("NO_SERVER: no review server is running (a static review, or it stopped), so nothing can be sent; the human's feedback arrives as a chat message. Wait for it; don't poll.");
    else console.log(`NO_FEEDBACK${wait ? ` (waited ${wait}s)` : ""}`);
  },

  async approve(args) {
    const given = flag(args, "reviewed", null);
    if (given !== null && !isVersion(given)) die('--reviewed takes the 12-character version the human reviewed (the "Reviewed skeleton version: …" line of their feedback)');
    const root = requireRoot();
    await refuseInStrict(root, "approve");
    let state = await requireState(root);
    if (state.phase !== "scaffold") die(`the skeleton is already ${state.phase === "fill" ? "approved and being filled" : "finalized"}`);
    const { steps, errors, files } = snapshot(root, state);
    if (errors.length) die(`fix marker errors first:\n  ${errors.join("\n  ")}`);
    if (!steps.length) die("no SKEL[...] fences found — nothing to approve");
    // The loaded hook requests permission (see evaluateBash); permission modes
    // and integrations determine who answers. This checks freshness, not
    // human authority: that what is approved is the version the human
    // last reviewed, so an edit made after their "looks good" can't ride along.
    // The slow part (seconds on a large /mnt/c project) runs first and alone, so
    // a lock taken for the checks below (#50's feedback lock) isn't held through it.
    const sourceStart = Date.now();
    const { record, source } = await captureApproval(root, state, files);
    const allowForce = await allowsForceInitHint(root);
    const capturedState = state;
    const review = withFeedbackLock(root, () => {
      const checked = readValidStateOrDie(root, allowForce);
      if (checked.reviewEpoch !== capturedState.reviewEpoch || checked.reviewRound !== capturedState.reviewRound || JSON.stringify(checked.files) !== JSON.stringify(capturedState.files)) die("review state changed during source capture; retry approval");
      if (checked.phase !== "scaffold") die("the skeleton is no longer open for approval; retry after the other operation");
      state = ensureReviewRound(root);
      const { record: last, unread, unknown } = lastReview(root, state.reviewRound);
      if (unread) die(`the human sent feedback you haven't read yet (${unread} send${unread > 1 ? "s" : ""}). Run \`skel feedback\` first; approve only if they still agree.`);
      // #68 P2: their latest verdict sent for this version (verdict-less sends
      // after it add their notes) is APPROVED WITH COMMENTS: an approval of
      // the version after the comments are applied, not of this one.
      if (!given && approvalState(root, state.reviewRound, record.version).withComments) die("the human's last verdict sent for this version was APPROVED WITH COMMENTS: they asked for changes first. Apply them, then have the human approve again: a new plain APPROVED, sent from the page or pasted (pass its --reviewed version).");
      if (unknown && !last && !given) die("legacy feedback has no reliable review round/order. Review again and have the human explicitly provide --reviewed <version>, or resend their review. The last rendered page cannot replace that review.");
      // What the human reviewed: the version named in the feedback the agent
      // was given (copied markdown → --reviewed), else the page's latest send,
      // else the version the review page (live or `skel review`) last rendered.
      // Under the read-only default the last is the common case: approving what
      // the page showed is fine, approving something it never showed is not.
      let review = null;
      if (given) review = { version: given, source: "reviewed-flag", at: null, how: "the human reviewed" };
      else if (last?.version) review = { version: last.version, source: "review-page", at: last.at, how: "the human reviewed" };
      let storeError = null;
      if (!review) {
        const store = readRenderedStore(root);
        storeError = store.unreadable;
        const shown = store.versions[0];
        if (shown) review = { version: shown.version, source: "rendered", at: shown.at, how: "no --reviewed was given and nothing was sent; the review page last showed" };
      }
      if (review && review.version !== record.version) die(staleReview(root, state, files, review.version, review.how));
      if (!review) console.log(`note: no reviewed version given (pass --reviewed <v> from the "Reviewed skeleton version" line of the feedback the human pasted), no send on record, and ${storeError ? `the rendered-versions store couldn't be read (${storeError}), so there's no rendered version to check against` : "no review page was ever rendered for this project"}. Approving on the human's word alone.`);
      console.log(`skeleton version ${record.version}: ${Object.keys(record.files).length} file(s), ${record.fences.length} fence(s)`);
      for (const line of describeCoverage(source.coverage, Object.keys(record.files).length)) console.log(line);
      const sourceTook = Date.now() - sourceStart;
      if (sourceTook > 3000) console.log(`  note: reading the source set took ${(sourceTook / 1000).toFixed(1)}s. \`done\` and \`finalize\` re-read it.`);
      // Started steps: none on a first approval. The version covers the code outside the
      // fences, not the bodies, so a body already filled here was never checked by
      // `skel done` and the note should say so. On re-approval after reshape, the steps
      // started in the earlier round stay started only if the step is unchanged since the
      // reshape (`startedPrints`: title and fence bodies), since bodies can change in a
      // reshape without changing the version. A fill from before #247 that was reshaped
      // (`legacyFill`) stays without a record.
      const prints = state.startedPrints && typeof state.startedPrints === "object" ? state.startedPrints : {};
      const kept = new Set(steps.filter((s) => prints[s.id] === stepPrint(s)).map((s) => s.id));
      const startedSteps = Array.isArray(state.startedSteps) ? state.startedSteps.filter((id) => kept.has(id)) : state.legacyFill ? undefined : [];
      const { startedSteps: _prior, startedPrints: _prints, ...rest } = state;
      const next = { ...rest, phase: "fill", activeStep: null, reviewEpoch: Date.now(), ...(startedSteps ? { startedSteps } : {}) };
      try {
        writeSnapshot(root, next, files, record, review && { version: review.version, source: review.source, at: review.at }, source.coverage);
      } catch (err) {
        die(`couldn't record the approved skeleton: ${err.message}`);
      }
      writeState(root, next);
      return review;
    });
    // Successful approval re-arms delivery even if a frozen or reversed clock
    // repeats the old approval identity. Advisory cache faults never undo it.
    try {
      const { clearStopNotice } = await import("../lib/stop-notice.mjs");
      await clearStopNotice(root);
    } catch {}
    if (review?.source === "rendered") console.log("note: no reviewed version was supplied or found in a Send record for this review round. Approving the version the page last rendered.");
    console.log(`skeleton approved: ${steps.length} steps, version ${record.version}${review ? (review.source === "rendered" ? " (the version the review page last showed)" : " (the version the human reviewed)") : ""}. Run \`skel next\` to start filling.`);
    const dp = readDeepPairing(root);
    warnDeepPairing(dp);
    if (dp.status === "present" && !dp.ambiguous) {
      const shared = record.fences.filter((f) => ownsFence(dp, f.file, f.id)).length;
      if (shared) console.error(`warning: a live deepPairing plan also claims ${shared} fence(s) just approved. Use separate files and distinct IDs before finalizing.`);
    }
    // This is where a record in an unguarded state dir gets used: say so, don't refuse.
    try { if (installStatus(root, skelStateDir()).status === "stale") console.log(`warning: ${await storeNotice(root)}`); }
    catch (err) { console.error(`note: approval succeeded; storage notice unavailable (${err.message})`); }
  },

  async next() {
    const root = requireRoot();
    const state = await requireState(root);
    if (state.phase !== "fill") die(`phase is ${state.phase} — the skeleton must be approved first (skel approve)`);
    const { steps } = snapshot(root, state);
    if (state.activeStep) {
      const active = steps.find((s) => s.id === state.activeStep);
      if (active) {
        console.log(`STEP ${active.id} is still active: ${active.title}`);
        printFences(active);
        return;
      }
    }
    const step = steps.find((s) => s.status === "todo");
    skippedStepsNote(state, step ? steps.slice(0, steps.indexOf(step)) : steps);
    if (!step) {
      console.log("all steps filled — run `skel finalize` when the human is happy");
      return;
    }
    setActive(root, state, step);
  },

  async start(args) {
    const force = args.includes("--force");
    const id = args.find((a) => a !== "--force");
    if (!id) die("usage: skel start <id> [--force]");
    const root = requireRoot();
    const state = await requireState(root);
    if (state.phase !== "fill") die(`phase is ${state.phase} — the skeleton must be approved first (skel approve)`);
    const { steps } = snapshot(root, state);
    const step = steps.find((s) => s.id === id);
    if (!step) die(`no step ${id}; steps are ${steps.map((s) => s.id).join(", ") || "(none)"}`);
    const active = steps.find((s) => s.id === state.activeStep);
    if (active && active.id !== id && active.status === "todo" && !force) {
      die(`step ${active.id} is still active with SKEL_TODO left; finish it (skel done) or abandon it with --force`);
    }
    const skipped = steps.slice(0, steps.indexOf(step)).filter((s) => s.status === "todo" && s.id !== id);
    if (skipped.length) console.log(`note: starting out of build order; ${skipped.map((s) => s.id).join(", ")} still pending before it`);
    setActive(root, state, step, force);
  },

  async done() {
    const root = requireRoot();
    const state = await requireState(root);
    if (!state.activeStep) die("no active step");
    const { steps, errors, files } = snapshot(root, state);
    if (errors.length) die(`fix marker errors first:\n  ${errors.join("\n  ")}`);
    await requireNoDrift(root, state, files, `finish step ${state.activeStep}`);
    const step = steps.find((s) => s.id === state.activeStep);
    if (!step) die(`step ${state.activeStep}'s fence is gone — its markers were removed or broken`);
    if (step.status === "todo") {
      const left = step.fences.filter((f) => f.status === "todo").map((f) => `${f.file}:${f.openLine}`);
      die(`step ${step.id} still has SKEL_TODO in ${left.join(", ")}`);
    }
    // The exterior check can't see a body that closes its own block and opens
    // a new one before the fence ends (the code after the fence is unchanged).
    // The hook's heuristic catches that for Edit/Write; repeat it here, as a
    // note, for fills it didn't see. A heuristic, so it never blocks.
    let bodyEscapesFence;
    try { ({ bodyEscapesFence } = await import("../lib/gate.mjs")); }
    catch (err) { die(`can't load the gate; restore or repair the skeleton-skills checkout from a terminal or ! shell mode (${err.message})`); }
    for (const f of step.fences) {
      const marker = fs.readFileSync(path.join(root, f.file), "utf-8").split("\n")[f.openLine - 1] ?? "";
      const escape = bodyEscapesFence(f.body.replace(/\r$/gm, ""), marker.replace(/\r$/, ""), f.file);
      if (escape) console.log(`note: in ${f.file}:${f.openLine}-${f.closeLine}, ${escape} (a heuristic; check that the fill stays inside its block)`);
    }
    writeState(root, { ...state, activeStep: null });
    const pending = steps.filter((s) => s.status === "todo" && s.id !== state.activeStep);
    console.log(`STEP ${state.activeStep} done. ${pending.length} pending${pending[0] ? `; next: ${pending[0].id} ${pending[0].title}` : ""}.`);
    skippedStepsNote(state, pending.length ? steps.slice(0, steps.indexOf(step)) : steps); // the last done checks every step (Codex, #256)
    if (!pending.length) console.log("Run the full project test suite, then ask the human whether to finalize. If they say yes, run skel finalize.");
  },

  async reshape(args) {
    const root = requireRoot();
    await refuseInStrict(root, "reshape");
    const allowForce = await allowsForceInitHint(root);
    return withFeedbackLock(root, () => {
      const state = readValidStateOrDie(root, allowForce);
      if (state.phase !== "fill") die(state.phase === "done" ? "this skeleton is finalized; start a new one with skel init" : "the skeleton is already open for changes");
      let record = { legacyFill: true };
      if (Array.isArray(state.startedSteps)) {
        const started = new Set(state.startedSteps);
        record = { startedPrints: Object.fromEntries(snapshot(root, state).steps.filter((s) => started.has(s.id)).map((s) => [s.id, stepPrint(s)])) };
      }
      writeState(root, { ...state, phase: "scaffold", activeStep: null, reviewEpoch: Date.now(), reviewRound: crypto.randomUUID(), ...record });
      // The record is of the shape being reopened; approve writes the new one.
      clearSnapshot(root);
      clearConfigNotices(root);
      console.log("back to skeleton review: edits are unfenced; get the human's approval again, then `skel approve`.");
    });
  },

  async finalize() {
    const root = requireRoot();
    await refuseInStrict(root, "finalize");
    const state = await requireState(root);
    const phase = state.phase;
    if (phase !== "fill") die(phase === "done" ? "already finalized" : "the skeleton hasn't been approved and filled yet");
    const { fences, errors, files: fenced } = scanSkeleton(root, state);
    if (errors.length) die(`fix marker errors first:\n  ${errors.join("\n  ")}`);
    await requireNoDrift(root, state, fenced, "finalize");
    const pending = fences.filter((f) => f.status === "todo");
    if (pending.length) die(`still pending: ${pending.map((f) => `${f.id} (${f.file}:${f.openLine})`).join(", ")}`);
    const dp = readDeepPairing(root);
    warnDeepPairing(dp);
    if (dp.status === "unreadable") die("can't tell which fences belong to deepPairing. Check its project records before finalizing.");
    if (dp.ambiguous) die("can't tell which fences belong to deepPairing. Resolve the active reshape or future scope timestamp before finalizing.");
    const claimed = fences.filter((f) => ownsFence(dp, f.file, f.id));
    if (claimed.length) die(`a live deepPairing plan claims ${claimed.length} fence(s) finalize would strip. Finish or close that plan before finalizing.`);
    const files = [...new Set(fences.map((f) => f.file))];
    for (const rel of files) {
      const abs = path.join(root, rel);
      writeFileAtomic(abs, stripMarkers(fs.readFileSync(abs, "utf-8")), fs.statSync(abs).mode & 0o777);
    }
    // The markers are gone after this, so record what they described: the
    // review page and `skel status` say "all N steps filled" from it.
    const finalized = { steps: toSteps(fences).map(({ id, title }) => ({ id, title })), files, at: new Date().toISOString() };
    writeState(root, { ...readState(root), phase: "done", activeStep: null, finalized });
    clearSnapshot(root);
    clearConfigNotices(root);
    console.log(`finalized: stripped markers from ${files.length} file(s)`);
  },

  async hook() {
    const { runHook } = await import("../lib/hook.mjs");
    await runHook();
  },

  async "stop-hook"(args) {
    const { stopMode, runStopHook } = await import("../lib/stop.mjs");
    let block;
    try { block = stopMode(args); } catch (err) { die(err.message); }
    await runStopHook({ block });
  },

  async install(args) {
    const usage = "usage: skel install [--legacy] [--notify-only|--block] [projectDir]";
    const unknown = args.find((a) => a.startsWith("-") && !["--legacy", "--notify-only", "--block"].includes(a));
    if (unknown) die(`unknown option ${unknown}\n${usage}`);
    if (args.includes("--notify-only") && args.includes("--block")) die(`--notify-only and --block are mutually exclusive\n${usage}`);
    const dirs = args.filter((a) => !a.startsWith("-"));
    if (dirs.length > 1) die(usage);
    const dir = dirs[0] ?? process.cwd();
    const mode = args.includes("--notify-only") ? "notify-only" : args.includes("--block") ? "block" : null;
    if (args.includes("--legacy")) return installLegacy(dir, mode);
    return installForPlugin(dir, mode);
  },

  /**
   * The one thing that moves records out of the old config dir. A human asks for
   * it (the hook asks them when an agent runs it), and never during a fill: the
   * guard then holds settings reloads, so the session's loaded deny rule still
   * names only the old dir. What a session has loaded can't be read from here,
   * so the rest is the note at the end.
   */
  async migrate(args) {
    const unknown = args.find((a) => a.startsWith("-") && a !== "--dry-run");
    if (unknown) die(`unknown option ${unknown}\nusage: skel migrate [--dry-run] [projectDir]`);
    const dirs = args.filter((a) => a !== "--dry-run");
    if (dirs.length > 1) die("usage: skel migrate [--dry-run] [projectDir]");
    const root = dirs[0] ? path.resolve(dirs[0]) : findRoot(process.cwd()) ?? process.cwd();
    if (!fs.existsSync(root)) die(`${root} doesn't exist`);
    await refuseInStrict(root, "migrate");
    const plan = migrationPlan(root);
    if (!plan.outcomes.length) return console.log(`nothing to migrate for ${root}: it uses ${usesLegacy(root) ? plan.from : plan.to}`);
    if (args.includes("--dry-run")) {
      console.log(`what \`skel migrate\` would do with this project's records, from ${plan.from} to ${plan.to} (nothing was changed):`);
      for (const o of plan.outcomes) console.log(`  ${path.basename(o.source)}: ${o.outcome}${o.why ? ` (${o.why})` : ""}`);
      return;
    }
    // Finishing a committed move changes nothing a session relies on.
    if (!plan.marked) {
      for (const base of new Set([root, process.env.CLAUDE_PROJECT_DIR].filter(Boolean))) {
        let status = enrollment(base);
        if (status.invalid && await allowsForceInitHint(status.root || base)) {
          status = enrollment(base, new Map(), { allowForceHint: true });
        }
        if (status.protected) die(`not migrating: ${status.reason}. Settings reloads are held until then, so the running session may enforce only the rule for ${plan.from}. Finish the skeleton first, or run \`skel reshape\`, which discards the approval so it has to be given again. Then restart Claude Code and run \`skel migrate\`. The records stay where they are, and skel keeps using them.`);
      }
      const install = installStatus(root, plan.to);
      if (install.status === "stale") die(`not migrating: ${install.why ?? `the settings in ${install.where} have no deny rule for ${plan.to}`}. Run \`skel install\` ${install.where ? `in ${install.where}` : "in the main checkout"} first, restart Claude Code so it loads the rule, then run \`skel migrate\`.`);
    }
    const running = await liveServer(root, { failOnTimeout: true });
    if (plan.problems.length) {
      // The real run words the refusal.
      try { migrateProject({ key: projectKey(root), from: plan.from, to: plan.to, keyOf: projectKey }); } catch (err) { die(err.message); }
    }
    // A server from before the state dir reads only the old location, and could
    // write to it during the move: stop it first. A current one follows the move.
    if (running && running.storeProtocol < STORE_PROTOCOL) {
      try { process.kill(running.pid); } catch (err) { if (err.code !== "ESRCH") throw err; }
      console.log(`stopped the review server at ${running.url}: it could only read the old location. Run \`skel serve\` to start it again.`);
    }
    let moved;
    try {
      moved = migrateProject({ key: projectKey(root), from: plan.from, to: plan.to, keyOf: projectKey });
    } catch (err) {
      if (err.code === "SKEL_STATE_MIGRATION") die(err.message);
      throw err;
    }
    if (plan.marked) {
      console.log(`removed ${plan.stale.length} leftover file(s) from ${plan.from}`);
      for (const o of plan.outcomes.filter((x) => x.outcome === "keep")) console.log(`kept ${o.source}: ${o.why}`);
      return;
    }
    console.log(`moved ${moved} of this project's records from ${plan.from} to ${plan.to}`);
    launchWarning(root);
    console.log("note: a Claude Code session started before `skel install` still enforces only the old rule: restart it.");
  },

  uninstall([dir = process.cwd()]) {
    const { target, claudeDir, settingsPath, settings } = openProjectSettings(dir);
    const prevOwned = readOwned(target);
    const owned = [...(prevOwned ?? []), ...legacyOwned(settings, prevOwned)];
    removeSkelHooks(settings);
    let removed = 0;
    let removedStores = 0;
    if (settings.permissions?.deny) {
      const gone = settings.permissions.deny.filter((r) => owned.includes(r));
      settings.permissions.deny = settings.permissions.deny.filter((r) => !owned.includes(r));
      removedStores = gone.filter((r) => STORE_SHAPED.test(r)).length;
      removed = gone.length - removedStores;
      if (!settings.permissions.deny.length) delete settings.permissions.deny;
      if (!Object.keys(settings.permissions).length) delete settings.permissions;
    }
    if (fs.existsSync(settingsPath)) writeFileAtomic(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    writeOwned(target, []);
    // Only copies a release of skel installed, byte for byte: a file you changed
    // (which a migration to the plugin also keeps) stays, and is named.
    const keptCopies = [];
    for (const [src, dest] of installedFiles(claudeDir)) {
      let text = null;
      try { text = fs.readFileSync(dest, "utf-8"); } catch { continue; }
      if (!isLegacyCopy(path.relative(PKG_ROOT, src).split(path.sep).join("/"), text, fs.readFileSync(src, "utf-8"))) { keptCopies.push(dest); continue; }
      fs.rmSync(dest, { force: true });
      // The agents folder may hold the user's own subagents: leave it. A skill dir goes only if we left it empty.
      if (path.basename(dest) === "SKILL.md") { try { fs.rmdirSync(path.dirname(dest)); } catch {} }
    }
    console.log(`removed /skeleton, /skeleton-fill, the ${AGENT} subagent (where unmodified), the scope gate hook, the drift check (Stop) hook and the settings-reload (ConfigChange) hook from ${claudeDir}`);
    for (const dest of keptCopies) console.log(`left in place: ${dest} isn't a copy skel shipped (you changed it, or it's yours); delete it by hand if you don't want it`);
    console.log("restart Claude Code if these hooks are already loaded; an external uninstall may not trigger a settings-reload event");
    console.log(`removed ${removed} ${STATE_DIR}/ permission deny rule(s) install added`);
    if (removedStores) console.log(`removed ${removedStores} store-dir permission deny rule(s) install added`);
    reportLeftInPlace(settings, []);
    console.log(`left in place: ${STATE_DIR}/ (delete it once you're done with it) and the ${STATE_DIR}/ line in .gitignore`);
    if (pluginStatus(target).enabled) console.log(`the ${PLUGIN_ID} plugin is still enabled for this project, so its hooks still run: \`claude plugin uninstall ${PLUGIN_ID} --scope local\` (or the scope you installed it at) removes it`);
  },
};

const [cmd = "help", ...rest] = process.argv.slice(2);
const command = cmd === "--help" || cmd === "-h" ? "help" : cmd;
const run = Object.hasOwn(commands, command) ? commands[command] : null;
if (!run) die(`unknown command "${cmd}"\n\n${HELP}`);
try { await run(rest); } catch (err) { if (isFeedbackError(err)) die(err.message); throw err; }
