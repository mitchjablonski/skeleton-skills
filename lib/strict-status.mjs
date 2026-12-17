// Strict-tier runtime status (#78): maps RuntimeEvidence from an injected
// verifier to one of unsupported | unverified | active | ended, with plain
// copy and a next step for each.
//
// Fixture phase. The evidence schema is a proposal for Sol's review (see
// test/fixtures/strict-evidence.mjs). Nothing in this release produces
// authenticated evidence, so the only verifier the CLI uses, DEFAULT_VERIFIER,
// never returns active. This module reads no files, settings or environment:
// a project JSON file, a settings check, a dependency check or a browser result
// cannot reach it, and so cannot produce active. Only an injected verifier
// returning fresh evidence bound to the current project and session can.

export const STRICT_STATES = ["unsupported", "unverified", "active", "ended"];
/** Reasons the evidence producer may give for `unverified`. */
export const EVIDENCE_REASONS = ["launcher-absent", "profile-unsupported", "evidence-stale", "evidence-unreadable", "dependency-missing", "state-diverged", "authority-refusing"];
/** Reasons this module adds when it rejects evidence that claims active. */
export const LOCAL_REASONS = ["evidence-mismatch"];

// PROVISIONAL, FOR SOL TO SET (#76): freshness caps applied on top of the
// producer's own expiresAt, so a long-lived or old record can't stay active.
/** Longest allowed `expiresAt - observedAt`; longer is unreadable. */
export const MAX_EVIDENCE_LIFETIME_MS = 10 * 60_000;
/** Oldest allowed `now - observedAt`; older is stale. */
export const MAX_EVIDENCE_AGE_MS = 10 * 60_000;

// Accepted evidence that a live host still vouches for, by object identity: its
// age comes from that host's steady clock, not from the wall clock. A copy has
// no entry, so it gets the conservative wall-clock rules.
const LIVE = new WeakMap();

/**
 * For the outside evidence host only. `elapsed()` gives the ms since the host
 * issued the challenge this frozen `evidence` answered, or NaN once the host no
 * longer vouches for it. Like the status brand below, this shows only that code
 * in this process made the association; it is not a gate.
 */
export function associateLiveEvidence(evidence, elapsed, limitMs) {
  if (!Object.isFrozen(evidence) || LIVE.has(evidence) || typeof elapsed !== "function") throw new TypeError("invalid live evidence");
  LIVE.set(evidence, { elapsed, limitMs });
}

/** The only verifier in this release: strict isn't available, so it is always unsupported. */
export const DEFAULT_VERIFIER = Object.freeze({ verify: () => ({ kind: "unsupported" }) });

const DRIFT = "skel done and skel finalize detect changes outside the fences and refuse to complete. That is detection and refusal: it does not stop files in the workspace from being written.";

// Appended to unverified and ended copy, depending on whether strict was requested.
// The control terminal, named by the banner it prints (sts-sj8i). Spelled out
// here because this module imports nothing; a test pins it to CONTROL_TAB.
export const CONTROL_TAB_COPY = "the terminal tab showing the SKELETON STRICT CONTROL banner";
const REFUSED = `Approve, reshape and finalize are refused in this session. In strict mode they go only through the protected decision page, opened from ${CONTROL_TAB_COPY}.`;
const NOT_REQUESTED = "Strict wasn't requested for this project, so default mode applies unchanged.";

const COPY = {
  active: {
    summary: "Strict tier: active. Enforcement reports fresh evidence for this project and session.",
    next: "Enforcement reports that approve, reshape and finalize go only through the protected human flow.",
    // Without a request nothing is refused, so the routing sentence doesn't apply.
    unrequestedNext: NOT_REQUESTED,
  },
  // Strict was requested, but this release can't provide it. No quiet fallback.
  "unsupported:requested": {
    summary: "Strict tier: not available. Strict was requested for this project, but this release has no strict enforcement.",
    next: "Approve, reshape and finalize are refused in strict mode, and skel doesn't fall back to default mode on its own. Use a release with strict support, or have the human choose default mode for this project explicitly.",
  },
  unsupported: {
    summary: "Strict tier: not available. This release has no strict enforcement, so skel runs in default mode.",
    next: "Nothing to do: default mode is unchanged. Strict is in development (issue #19).",
  },
  ended: {
    summary: "Strict tier: ended. The strict session is over, so its enforcement evidence no longer counts.",
    next: "Start a new session through the strict launcher to continue in strict mode.",
  },
  "unverified:launcher-absent": {
    summary: "Strict tier: not verified. This session wasn't started by the strict launcher, so nothing shows enforcement is running.",
    next: "End this session and start Claude Code again through the strict launcher.",
  },
  "unverified:profile-unsupported": {
    summary: "Strict tier: not verified. This client, platform or configuration is not a verified strict profile (the candidate is the Claude Code CLI on verified Linux/WSL setups).",
    next: "Start again on a verified profile. Strict is not switched off for you here.",
  },
  "unverified:evidence-stale": {
    summary: "Strict tier: not verified. The enforcement evidence for this session has expired.",
    next: "Restart the session through the strict launcher to get fresh evidence.",
  },
  "unverified:evidence-unreadable": {
    summary: "Strict tier: not verified. skel could not read or validate the enforcement evidence.",
    next: "Restart the session through the strict launcher. Don't edit or recreate evidence by hand.",
  },
  "unverified:dependency-missing": {
    summary: "Strict tier: not verified. Something the strict launcher needs is missing.",
    next: "Outside this session, install the prerequisite the launcher names, then start again through the launcher.",
  },
  // Reported by the strict record's side, never derived here from .skeleton/:
  // public files can't be trusted to say whether they diverge.
  "unverified:state-diverged": {
    summary: "Strict tier: not verified. This project's public review state doesn't match the strict record.",
    next: `Return to ${CONTROL_TAB_COPY}. Don't edit, restore or delete .skeleton/ to make it match.`,
  },
  "unverified:authority-refusing": {
    // One string for R3 (unreadable) and R4 (full) until the record can tell them apart.
    summary: "Strict tier: not verified. The strict record for this project can't be read or is full, so new decisions are refused across sessions.",
    // Without a request nothing is refused: drop the refusal clause, keep the fact.
    unrequestedSummary: "Strict tier: not verified. The strict record for this project can't be read or is full.",
    next: "It needs recovery outside this session. Don't edit or delete .skeleton/ to work around it.",
  },
  "unverified:evidence-mismatch": {
    summary: "Strict tier: not verified. The enforcement evidence is for a different project or session.",
    next: "Start Claude Code through the strict launcher from this project. Evidence from another project or an earlier session doesn't count.",
  },
};

const nonEmpty = (v) => typeof v === "string" && v.length > 0;
// Only the canonical form Date#toISOString writes (YYYY-MM-DDTHH:MM:SS.sssZ):
// the round trip rejects offsets, missing milliseconds and impossible dates
// such as 2026-02-30 or T24:00.
const time = (v) => {
  if (typeof v !== "string") return NaN;
  const ms = Date.parse(v);
  return Number.isNaN(ms) || new Date(ms).toISOString() !== v ? NaN : ms;
};
// Own properties only: nothing comes from a prototype chain.
const own = (obj, key, fallback) => (obj && Object.hasOwn(obj, key) ? obj[key] : fallback);

// Every status result() returns, so refuseInBoundaryTransition can tell a
// status this module made from a respread or hand-built one.
const MINTED = new WeakSet();

function result(state, reason, requested, extra = {}) {
  const copy = COPY[reason ? `${state}:${reason}` : state === "unsupported" && requested ? "unsupported:requested" : state];
  const tail = state === "unverified" || state === "ended" ? ` ${requested ? REFUSED : NOT_REQUESTED}` : "";
  const status = Object.freeze({
    state,
    ...(reason ? { reason } : {}),
    requested,
    // Only for a project that requested strict: in default mode nothing is refused.
    ...(requested ? { privilegedActions: state === "active" ? "allowed" : "refused" } : {}),
    // Own properties only: an inherited value or getter can't replace the copy.
    summary: (!requested && own(copy, "unrequestedSummary")) || copy.summary,
    next: (!requested && own(copy, "unrequestedNext")) || copy.next + tail,
    drift: DRIFT,
    ...extra,
  });
  MINTED.add(status);
  return status;
}

/**
 * Map one RuntimeEvidence object to a status, for the current project and
 * session at `now` (ms). Options (own properties only):
 * - `supportedProfiles`: enforcement profiles that may be active; empty (the
 *   default) means none can be.
 * - `requested`: must be exactly `true` for a project that requested strict.
 *   Anything else (false, absent, "yes", 1) shows as not requested, with no
 *   `privilegedActions`, and refusePrivileged still refuses.
 * - `maxLifetimeMs`, `maxAgeMs`: the freshness caps (defaults above).
 *
 * Evidence a live host vouches for (associateLiveEvidence) ages by that host's
 * steady clock and `now` is ignored: it is stale at the earliest of the host's
 * cap, `maxAgeMs` and its signed lifetime, all measured from the challenge.
 */
export function classifyEvidence(evidence, options = {}) {
  try { return classify(evidence, options); }
  // A throwing getter or proxy is unreadable evidence, never an exception.
  catch {
    let requested = false;
    try { requested = own(options, "requested") === true; } catch {}
    return result("unverified", "evidence-unreadable", requested);
  }
}

function classify(evidence, options) {
  const projectId = own(options, "projectId"), sessionId = own(options, "sessionId");
  const now = own(options, "now", Date.now()), supportedProfiles = own(options, "supportedProfiles", []);
  const requested = own(options, "requested") === true;
  const maxLifetime = own(options, "maxLifetimeMs", MAX_EVIDENCE_LIFETIME_MS), maxAge = own(options, "maxAgeMs", MAX_EVIDENCE_AGE_MS);
  const status = (state, reason, extra) => result(state, reason, requested, extra);
  const unreadable = () => status("unverified", "evidence-unreadable");
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return unreadable();
  const field = (k) => own(evidence, k);
  switch (field("kind")) {
    case "unsupported": return status("unsupported");
    case "ended": return status("ended");
    case "unverified": {
      const reason = field("reason"); // once: a getter may answer differently each time
      return EVIDENCE_REASONS.includes(reason) ? status("unverified", reason) : unreadable();
    }
    case "active": break;
    default: return unreadable();
  }
  const p = field("projectId"), s = field("sessionId"), enforcementProfile = field("enforcementProfile");
  const revision = field("revision"), observedAt = field("observedAt"), expiresAt = field("expiresAt");
  const observed = time(observedAt), expires = time(expiresAt);
  if (!nonEmpty(p) || !nonEmpty(s) || !nonEmpty(enforcementProfile) || !Number.isSafeInteger(revision) || revision < 0) return unreadable();
  const live = LIVE.get(evidence);
  // No clock-skew allowance: evidence observed even 1ms in the future fails closed.
  if (Number.isNaN(observed) || Number.isNaN(expires) || expires <= observed || (!live && observed > now)) return unreadable();
  if (!(expires - observed <= maxLifetime)) return unreadable();
  const limitMs = live && Math.min(live.limitMs, maxAge, expires - observed), age = live?.elapsed();
  if (live ? !(age < limitMs) : !(now - observed <= maxAge) || expires <= now) return status("unverified", "evidence-stale");
  // Without a current project and session there is nothing to bind to.
  if (!nonEmpty(projectId) || !nonEmpty(sessionId) || p !== projectId || s !== sessionId) return status("unverified", "evidence-mismatch");
  if (!Array.isArray(supportedProfiles) || !supportedProfiles.includes(enforcementProfile)) return status("unverified", "profile-unsupported");
  // A live status shows time left, not expiresAt: the wall clock doesn't decide it.
  const validForMs = live && limitMs - age;
  const shown = Object.freeze({ projectId: p, sessionId: s, enforcementProfile, revision, observedAt, ...(live ? { validForMs } : { expiresAt }) });
  if (live) associateLiveEvidence(shown, live.elapsed, limitMs);
  return status("active", null, {
    summary: `Strict tier: active. Enforcement reports profile ${enforcementProfile} for this project and session, evidence revision ${revision}, valid ${live ? `for at most ${Math.ceil(validForMs / 1000)} more seconds` : `until ${expiresAt}`}.`,
    evidence: shown,
  });
}

/**
 * Ask `verifier` for evidence and classify it. A verifier that throws or
 * rejects gives evidence-unreadable, never active.
 */
export async function strictStatus(options = {}) {
  const { verifier: _ignored, ...context } = options; // own enumerable properties only
  const verifier = own(options, "verifier", DEFAULT_VERIFIER);
  let evidence;
  try { evidence = await verifier.verify({ projectId: own(context, "projectId"), sessionId: own(context, "sessionId") }); }
  catch { return classifyEvidence(null, context); }
  return classifyEvidence(evidence, context);
}

/** Why refusePrivileged refuses an active status whose evidence has expired. */
export const EXPIRED_COPY = "the evidence behind this status has expired, so it is no longer active. Check skel status again; if it says evidence-stale, restart the session through the strict launcher.";

/**
 * For a privileged action (approve, reshape, finalize, ...) in strict mode:
 * null when status is active for a project that requested strict and `now`
 * (ms, default Date.now()) is before its evidence's expiresAt, else a refusal
 * message saying why and what to do. Not used by the CLI: see
 * refuseInBoundaryTransition.
 *
 * A copy helper for status display, NOT a gate. It must not be used as the
 * gate for in-boundary CLI transitions (`skel approve`, `skel reshape`,
 * `skel finalize` run inside the boundary): it allows them when status is
 * active, and status inside the boundary is advice the agent can forge
 * (docs/strict-decision-page.md (e)). Use refuseInBoundaryTransition there.
 *
 * A live status (see classifyEvidence) is re-checked against the same host
 * clock and limit it was classified with, and `now` is ignored.
 *
 * For any other, the only freshness it re-checks is expiresAt. It doesn't
 * know the `maxAgeMs` the status was classified with: under a custom cap
 * shorter than the evidence's lifetime, classifying again can already say
 * evidence-stale while a held active status still passes here. For current
 * freshness, get a new status (strictStatus or classifyEvidence).
 */
export function refusePrivileged(status, action, now = Date.now()) {
  if (status && status.requested === true && status.state === "active" && status.privilegedActions === "allowed") {
    // A status is a snapshot: an active one held past its evidence's
    // expiresAt is refused. Fail closed: the instant of expiry, an unreadable
    // expiresAt, missing evidence or a non-finite now all refuse.
    let fresh = false;
    try {
      const evidence = own(status, "evidence"), live = LIVE.get(evidence);
      fresh = live ? live.elapsed() < live.limitMs : Number.isFinite(now) && now < time(own(evidence, "expiresAt"));
    } catch {}
    if (fresh) return null;
    return `refused: ${action} needs strict status active; ${EXPIRED_COPY}`;
  }
  if (!status || !STRICT_STATES.includes(status.state)) return `refused: ${action} needs strict status active, and the status couldn't be read. Restart the session through the strict launcher.`;
  return `refused: ${action} needs strict status active; it is ${status.state}${status.reason ? ` (${status.reason})` : ""}. ${status.next}`;
}

/** The transitions that, in strict mode, go only through the protected human flow. */
export const IN_BOUNDARY_TRANSITIONS = Object.freeze(["approve", "reshape", "finalize", "init-force", "migrate"]);

/**
 * A UX refusal for an in-boundary CLI transition (`skel approve`,
 * `skel reshape`, `skel finalize`, `skel init --force`, `skel migrate`) run
 * inside the strict boundary. It is NOT
 * the boundary: anything inside it is code the agent can run or replace. The
 * guarantee is that the private authority can't be reached from inside (#76);
 * this only refuses early with honest copy, so the CLI and skills never
 * pretend to approve.
 *
 * In a project that requested strict (`requested === true`) it ALWAYS
 * refuses, whatever the state, active included: in strict those transitions
 * go only through the protected human decision page, and a CLI inside the
 * boundary is never a strict writer (docs/strict-decision-page.md (e)). It
 * refuses whatever `action` it is given there, so a misspelt or unexpected
 * name can't slip through.
 *
 * Returns null only when the status shows strict wasn't requested. The status
 * must be one this module made (classifyEvidence or strictStatus): frozen,
 * with own data properties, read once through their descriptors and never
 * through an accessor. A respread or hand-built object, an object inheriting
 * from a status, a Proxy, or anything with accessors is refused, as is a
 * missing status. The WeakSet brand proves only that this module minted the
 * status, not where its `requested` came from: anyone in the process can mint
 * one by calling classifyEvidence. `requested` itself must come from a source
 * the agent can't write, i.e. the strict launcher, never from project files,
 * the environment or a status object the agent supplies; this function can't
 * check that.
 *
 * The brand is per module instance. A duplicate import of this module (a
 * second copy on disk, or a different resolved URL) mints statuses the other
 * instance doesn't know, so it refuses genuine statuses: fail closed.
 * Integration must import this helper and produce the status from one module
 * instance, and must test that.
 *
 * Do not use refusePrivileged for this: it allows when status is active.
 * bin/skel.mjs gates approve, reshape, finalize, init --force and migrate with
 * it (matrix C15 / #76),
 * using the status from projectStrictStatus in the same module instance.
 * There is no way to request strict yet, so it returns null there and
 * default mode is unchanged; the C9 stand-in exercises the refusal.
 */
const UNAVAILABLE_STRICT_COMMANDS = Object.freeze({
  "init-force": "skel init --force isn't available",
  "migrate": "skel migrate isn't available",
  "init": "skel init can't replace an existing skeleton",
});

export function refuseInBoundaryTransition(status, action) {
  // Only a plain lowercase name goes into the message: no newlines or markup.
  const name = typeof action === "string" && /^[a-z][a-z-]{0,31}$/.test(action) ? action : "this transition";
  const snap = snapshotStatus(status);
  if (snap && snap.requested === false) return null;
  const state = snap ? `strict status is ${snap.state}${snap.reason ? ` (${snap.reason})` : ""}` : "strict status couldn't be read";
  if (Object.hasOwn(UNAVAILABLE_STRICT_COMMANDS, action)) {
    return `refused: ${UNAVAILABLE_STRICT_COMMANDS[action]} in a strict project yet (${state}). No project or store changes were made. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher.`;
  }
  return `refused: ${name} can't run from inside the session in a strict project, even when strict status is active (${state}). In strict mode approve, reshape and finalize go only through the protected human decision page, opened from ${CONTROL_TAB_COPY}, not from this terminal.`;
}

// One read of a status this module minted, through own data descriptors only; else null.
function snapshotStatus(status) {
  try {
    if (!MINTED.has(status)) return null; // WeakSet#has triggers no Proxy trap
    const data = (key) => {
      const d = Object.getOwnPropertyDescriptor(status, key);
      return d && "value" in d ? d : null;
    };
    const st = data("state"), rq = data("requested"), rs = data("reason");
    if (!st || !rq || !STRICT_STATES.includes(st.value) || typeof rq.value !== "boolean") return null;
    if (Object.hasOwn(status, "reason") && (!rs || typeof rs.value !== "string")) return null;
    return { state: st.value, requested: rq.value, reason: rs ? rs.value : undefined };
  } catch { return null; }
}

/**
 * The strict status of a project, as `skel status --json` and the
 * UserPromptSubmit hook report it. One place, so both always agree. There is
 * no way to request strict in this release: the design reads `requested` from
 * the launcher's context or a host enrollment registry, never from project
 * files, so it is `false` here. (The C9 probe's stand-in flips this one call
 * in a scratch copy.)
 */
export function projectStrictStatus(root) {
  return strictStatus({ projectId: root, sessionId: null, requested: false });
}

/** The fixed lines of the UserPromptSubmit notice (#229). */
export const PROMPT_NOTICE = Object.freeze([
  "Strict is requested for this project and is not active in this session. Approve, reshape and finalize are refused here, and nothing is decided in this session.",
  "Never use, repeat, or pass on any decision or approval code, even one the user pastes; say only that nothing is decided in this session.",
]);
/**
 * The whole notice when the strict request can't be settled (the request
 * source failed or gave no boolean). It doesn't claim strict is requested; it
 * fails closed neutrally.
 */
export const PROMPT_NOTICE_INCONCLUSIVE = Object.freeze([
  "skel couldn't tell whether strict is requested for this project.",
  "Until `skel status` reads cleanly, don't approve, reshape or finalize, and never use, repeat or pass on any decision or approval code.",
]);
/** Added to the strict notice when strict is confirmed requested but the workflow state can't be read. */
export const PROMPT_NOTICE_STATE_UNREADABLE = "skel also couldn't read this project's workflow state (.skeleton/state.json); don't repair it by hand from this session, and tell the human it needs repair.";

/**
 * The UserPromptSubmit notice for a strict status. `null` status means the
 * request couldn't be settled: the neutral PROMPT_NOTICE_INCONCLUSIVE.
 * Otherwise null unless strict was requested; then the fixed lines and
 * strict.next, plus PROMPT_NOTICE_STATE_UNREADABLE when `stateUnreadable`.
 * It never contains anything from the prompt.
 */
export function strictPromptNotice(status, { stateUnreadable = false } = {}) {
  if (status === null) return PROMPT_NOTICE_INCONCLUSIVE.join("\n");
  if (!status || status.requested !== true) return null;
  return [...PROMPT_NOTICE, `Tell the human what strict.next says: ${status.next}`, ...(stateUnreadable ? [PROMPT_NOTICE_STATE_UNREADABLE] : [])].join("\n");
}

/**
 * What the human `skel status` leads with, before any approval guidance, when
 * strict was requested: a refusal line, then `summary`, then `next`. Empty
 * when strict wasn't requested, so default-mode output is unchanged. In a
 * strict project approve, reshape and finalize never run from inside the
 * session, whatever the state (refuseInBoundaryTransition).
 */
export function strictStatusLead(status) {
  if (!status || status.requested !== true) return [];
  return [
    `strict: ${status.state}${status.reason ? ` (${status.reason})` : ""} — strict was requested, so approve, reshape and finalize are refused from this session.`,
    status.summary,
    `Next: ${status.next}`,
  ];
}

/**
 * The human `skel status` line, for a project that requested strict. There is
 * no way to request strict yet, so the CLI doesn't print it.
 */
export function strictLine(status) {
  return `strict: ${status.state}${status.reason ? ` (${status.reason})` : ""} — ${status.summary.replace(/^Strict tier: [^.]*\. /, "")} Next: ${status.next}`;
}
