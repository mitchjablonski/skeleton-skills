// #78: strict-tier runtime status against the proposed RuntimeEvidence
// fixtures. Fixture phase: no evidence producer exists, so the CLI can never
// report active, and default-mode output must not change.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_VERIFIER, EVIDENCE_REASONS, IN_BOUNDARY_TRANSITIONS, LOCAL_REASONS, MAX_EVIDENCE_AGE_MS, MAX_EVIDENCE_LIFETIME_MS, STRICT_STATES, classifyEvidence, refuseInBoundaryTransition, refusePrivileged, EXPIRED_COPY, strictLine, strictPromptNotice, strictStatus, strictStatusLead, CONTROL_TAB_COPY } from "../lib/strict-status.mjs";
import { CONTROL_TAB } from "../lib/strict-decision-codes.mjs";
import { makeRequestedStandin } from "./fixtures/strict-standin.mjs";
import { ACTIVE, CONTEXT, MALFORMED, NEGATIVE, NOW, POSITIVE, PROFILE, PROJECT, SESSION, UNVERIFIED_REASONS, fixtureVerifier, throwingVerifier } from "./fixtures/strict-evidence.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "skel.mjs");
const TEMPS = [];
after(() => { for (const d of TEMPS) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); } catch {} } });
const mkTemp = (prefix) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); TEMPS.push(d); return d; };

const notActive = (status, label) => {
  assert.notEqual(status.state, "active", label);
  assert.equal(status.privilegedActions, status.requested === true ? "refused" : undefined, label);
  assert.equal(status.evidence, undefined, label);
  assert.ok(refusePrivileged(status, "approve"), label);
};

// ---- the fixtures ----

test("the fixture reasons match the module's evidence reasons", () => {
  assert.deepEqual(UNVERIFIED_REASONS, EVIDENCE_REASONS);
});

test("each positive fixture maps to its state, and only active allows privileged actions", async () => {
  for (const [name, { evidence, expect }] of Object.entries(POSITIVE)) {
    const status = await strictStatus({ verifier: fixtureVerifier(evidence), ...CONTEXT });
    assert.equal(status.state, expect.state, name);
    assert.equal(status.reason, expect.reason, name);
    if (expect.state === "active") {
      assert.equal(status.privilegedActions, "allowed");
      assert.equal(refusePrivileged(status, "approve", NOW), null);
      const { kind, ...bound } = ACTIVE;
      assert.deepEqual({ ...status.evidence }, bound);
    } else notActive(status, name);
  }
});

test("expired, wrong-project, wrong-session and other near-active evidence is never active", async () => {
  for (const [name, { evidence, expect, context }] of Object.entries(NEGATIVE)) {
    const status = await strictStatus({ verifier: fixtureVerifier(evidence), ...CONTEXT, ...context });
    assert.equal(status.state, expect.state, name);
    assert.equal(status.reason, expect.reason, name);
    notActive(status, name);
  }
});

test("malformed evidence is unreadable, never active", async () => {
  for (const [name, evidence] of Object.entries(MALFORMED)) {
    const status = await strictStatus({ verifier: fixtureVerifier(evidence), ...CONTEXT });
    assert.equal(status.state, "unverified", name);
    assert.equal(status.reason, "evidence-unreadable", name);
    notActive(status, name);
  }
});

test("a verifier that throws or rejects gives evidence-unreadable", async () => {
  notActive(await strictStatus({ verifier: throwingVerifier, ...CONTEXT }), "throws");
  assert.equal((await strictStatus({ verifier: throwingVerifier, ...CONTEXT })).reason, "evidence-unreadable");
  const rejecting = { verify: () => Promise.reject(new Error("closed")) };
  assert.equal((await strictStatus({ verifier: rejecting, ...CONTEXT })).reason, "evidence-unreadable");
  assert.equal((await strictStatus({ verifier: {}, ...CONTEXT })).reason, "evidence-unreadable", "no verify method");
  assert.equal((await strictStatus({ verifier: { verify: async () => ACTIVE }, ...CONTEXT })).state, "active", "an async verifier works");
});

test("active evidence needs a current project, session and supported profile to bind to", () => {
  notActive(classifyEvidence(ACTIVE, { ...CONTEXT, supportedProfiles: undefined }), "no profiles listed");
  assert.equal(classifyEvidence(ACTIVE, { ...CONTEXT, supportedProfiles: [] }).reason, "profile-unsupported");
  for (const ctx of [{ projectId: undefined }, { sessionId: null }, { sessionId: "" }, { projectId: PROJECT.toUpperCase() }]) {
    const status = classifyEvidence(ACTIVE, { ...CONTEXT, ...ctx });
    assert.equal(status.reason, "evidence-mismatch", JSON.stringify(ctx));
    notActive(status, JSON.stringify(ctx));
  }
  assert.equal(classifyEvidence(ACTIVE, { ...CONTEXT, now: NOW + 55_000 }).reason, "evidence-stale", "goes stale at expiresAt");
  assert.equal(classifyEvidence(ACTIVE, { ...CONTEXT, now: NOW + 54_999 }).state, "active");
});

test("the default verifier is never active, whatever the context", async () => {
  for (const ctx of [{}, CONTEXT, { projectId: PROJECT, sessionId: SESSION, supportedProfiles: [PROFILE] }]) {
    const status = await strictStatus(ctx);
    assert.equal(status.state, "unsupported");
    notActive(status, "default");
  }
  assert.deepEqual(DEFAULT_VERIFIER.verify(), { kind: "unsupported" });
  assert.ok(Object.isFrozen(DEFAULT_VERIFIER));
});

test("the control tab is named by its banner, the same words as the decision page (sts-sj8i)", () => {
  assert.equal(CONTROL_TAB_COPY, CONTROL_TAB);
  const src = fs.readFileSync(path.join(HERE, "..", "lib", "strict-status.mjs"), "utf8");
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ""), /control window/);
});

test("the status module reads no files, settings or environment", () => {
  const src = fs.readFileSync(path.join(HERE, "..", "lib", "strict-status.mjs"), "utf8");
  assert.doesNotMatch(src, /^\s*import\b/m, "no imports at all");
  assert.doesNotMatch(src, /process\.|require\(|import\(/);
});

// ---- copy ----

test("every state and reason has plain copy with a next step, and says drift is detected, not prevented", async () => {
  const statuses = [
    ...await Promise.all(Object.values(POSITIVE).map(({ evidence }) => strictStatus({ verifier: fixtureVerifier(evidence), ...CONTEXT }))),
    ...Object.values(NEGATIVE).map(({ evidence, context }) => classifyEvidence(evidence, { ...CONTEXT, ...context })),
  ];
  const seen = new Set(statuses.map((s) => s.reason ? `${s.state}:${s.reason}` : s.state));
  for (const reason of [...EVIDENCE_REASONS, ...LOCAL_REASONS]) assert.ok(seen.has(`unverified:${reason}`), reason);
  for (const state of STRICT_STATES) assert.ok([...seen].some((k) => k.startsWith(state)), state);
  for (const s of statuses) {
    assert.match(s.summary, /^Strict tier: /);
    assert.ok(s.next.length > 20, s.state);
    assert.match(s.drift, /detect.*refuse/);
    assert.match(s.drift, /does not stop files in the workspace from being written/);
    assert.doesNotMatch(`${s.summary} ${s.next}`, /contain|prevent|sandbox/i, "no containment claim");
    if (s.state !== "active") assert.match(s.next, /refused/, `${s.state}:${s.reason}`);
    else assert.match(`${s.summary} ${s.next}`, /Enforcement reports.*Enforcement reports/s, "active copy is conditional, not a capability claim");
  }
  // Each reason has its own words, not one generic message.
  const unverified = statuses.filter((s) => s.state === "unverified");
  assert.equal(new Set(unverified.map((s) => s.summary)).size, new Set(unverified.map((s) => s.reason)).size);
});

test("freshness is capped on top of the producer's expiresAt (provisional caps for Sol)", () => {
  assert.equal(MAX_EVIDENCE_LIFETIME_MS, 10 * 60_000);
  assert.equal(MAX_EVIDENCE_AGE_MS, 10 * 60_000);
  const at = (observed, expires) => ({ ...ACTIVE, observedAt: new Date(observed).toISOString(), expiresAt: new Date(expires).toISOString() });
  assert.equal(classifyEvidence(at(NOW - 1000, NOW - 1000 + MAX_EVIDENCE_LIFETIME_MS), CONTEXT).state, "active", "exactly the lifetime cap");
  assert.equal(classifyEvidence(at(NOW - 1000, NOW - 999 + MAX_EVIDENCE_LIFETIME_MS), CONTEXT).reason, "evidence-unreadable", "1ms over the lifetime cap");
  const lifted = { ...CONTEXT, maxLifetimeMs: 3_600_000 };
  assert.equal(classifyEvidence(at(NOW - MAX_EVIDENCE_AGE_MS, NOW + 60_000), lifted).state, "active", "exactly the age cap");
  assert.equal(classifyEvidence(at(NOW - MAX_EVIDENCE_AGE_MS - 1, NOW + 60_000), lifted).reason, "evidence-stale", "1ms over the age cap");
});

test("options and evidence are read from own properties only", async () => {
  const inherited = Object.assign(Object.create({ supportedProfiles: [PROFILE], now: NOW, maxLifetimeMs: Infinity }), { projectId: PROJECT, sessionId: SESSION });
  notActive(classifyEvidence(ACTIVE, inherited), "inherited options");
  assert.equal(classifyEvidence(Object.create(ACTIVE), CONTEXT).reason, "evidence-unreadable");
  const viaProto = Object.assign(Object.create({ verifier: fixtureVerifier(ACTIVE) }), CONTEXT);
  assert.equal((await strictStatus(viaProto)).state, "unsupported", "an inherited verifier is ignored");
});

test("requested and unrequested strict differ: only a request refuses privileged actions", async () => {
  const unrequested = await strictStatus({ ...CONTEXT, requested: false });
  assert.equal(unrequested.state, "unsupported");
  assert.equal(unrequested.requested, false);
  assert.equal(unrequested.privilegedActions, undefined);
  assert.match(unrequested.next, /default mode is unchanged/);
  const requested = await strictStatus({ ...CONTEXT, requested: true });
  assert.equal(requested.state, "unsupported");
  assert.equal(requested.requested, true);
  assert.equal(requested.privilegedActions, "refused");
  assert.match(requested.summary, /Strict was requested for this project/);
  assert.match(requested.next, /refused in strict mode, and skel doesn't fall back to default mode on its own/);
  assert.doesNotMatch(requested.next, /Nothing to do|unchanged/);
  assert.match(refusePrivileged(requested, "finalize"), /^refused: finalize .*unsupported\. Approve, reshape and finalize are refused/);
  notActive(classifyEvidence({ kind: "unverified", reason: "evidence-stale" }, { ...CONTEXT, requested: true }), "requested stale");
  // A strict helper refuses even active evidence when strict wasn't requested.
  assert.ok(refusePrivileged(classifyEvidence(ACTIVE, { ...CONTEXT, requested: false }), "approve"));
});

test("an unverified reason is read once, and a throwing getter or proxy is unreadable", async () => {
  let reads = 0;
  const flipping = { kind: "unverified", get reason() { reads += 1; return reads === 1 ? "evidence-stale" : "not-a-reason"; } };
  const status = classifyEvidence(flipping, CONTEXT);
  assert.equal(reads, 1);
  assert.equal(status.reason, "evidence-stale");
  assert.match(status.next, /^Restart the session/);
  const throwing = { kind: "unverified", get reason() { throw new Error("boom"); } };
  assert.equal(classifyEvidence(throwing, CONTEXT).reason, "evidence-unreadable");
  const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); } });
  assert.equal(classifyEvidence(proxy, CONTEXT).reason, "evidence-unreadable");
  assert.equal((await strictStatus({ verifier: fixtureVerifier(throwing), ...CONTEXT })).reason, "evidence-unreadable");
  const badOptions = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); } });
  assert.equal(classifyEvidence(ACTIVE, badOptions).reason, "evidence-unreadable");
});

test("requested must be exactly true: anything else shows as not requested and still refuses", () => {
  for (const requested of [undefined, null, false, "true", "yes", 1, {}, [true]]) {
    const label = JSON.stringify(requested) ?? "undefined";
    const active = classifyEvidence(ACTIVE, { ...CONTEXT, requested });
    assert.equal(active.requested, false, label);
    assert.equal(active.privilegedActions, undefined, label);
    assert.ok(refusePrivileged(active, "approve"), label);
    const stale = classifyEvidence({ kind: "unverified", reason: "evidence-stale" }, { ...CONTEXT, requested });
    assert.equal(stale.privilegedActions, undefined, label);
  }
  const { requested, ...absent } = CONTEXT;
  assert.equal(classifyEvidence(ACTIVE, absent).requested, false, "absent is not requested");
  assert.ok(refusePrivileged({ ...classifyEvidence(ACTIVE, CONTEXT), requested: "yes" }, "approve"), "a status without requested: true is refused");
});

test("unverified and ended copy says refused only when strict was requested", () => {
  const evidence = [{ kind: "ended" }, ...EVIDENCE_REASONS.map((reason) => ({ kind: "unverified", reason })), NEGATIVE["wrong-project"].evidence];
  for (const e of evidence) {
    const on = classifyEvidence(e, CONTEXT), off = classifyEvidence(e, { ...CONTEXT, requested: false });
    const label = `${on.state}:${on.reason}`;
    assert.match(on.next, /Approve, reshape and finalize are refused in this session\. In strict mode they go only through the protected decision page, opened from the terminal tab showing the SKELETON STRICT CONTROL banner\.$/, label);
    assert.doesNotMatch(off.next, /refused/, label);
    assert.match(off.next, /Strict wasn't requested for this project, so default mode applies unchanged\.$/, label);
    // Only authority-refusing's summary carries a refusal clause, dropped without a request.
    if (on.reason === "authority-refusing") assert.equal(off.summary, on.summary.replace(", so new decisions are refused across sessions.", "."), label);
    else assert.equal(on.summary, off.summary, label);
    assert.doesNotMatch(off.summary, /refused/, label);
  }
});

test("refusePrivileged: an active status held past its evidence's expiresAt is refused, failing closed at the boundary", () => {
  const active = classifyEvidence(ACTIVE, CONTEXT);
  const expires = Date.parse(ACTIVE.expiresAt);
  const expired = (a) => `refused: ${a} needs strict status active; ${EXPIRED_COPY}`;
  assert.equal(refusePrivileged(active, "approve", NOW), null, "fresh");
  assert.equal(refusePrivileged(active, "approve", expires - 1), null, "1 ms before expiry");
  for (const now of [expires, expires + 1, expires + 60_000])
    for (const a of ["approve", "reshape", "finalize"]) assert.equal(refusePrivileged(active, a, now), expired(a), `${a} at ${now - expires} ms past`);
  // The default clock is Date.now(), read at each call; mocked, so the machine's date doesn't matter.
  const realNow = Date.now;
  try {
    Date.now = () => expires - 1;
    assert.equal(refusePrivileged(active, "approve"), null, "default now, 1 ms before expiry");
    Date.now = () => expires;
    assert.equal(refusePrivileged(active, "approve"), expired("approve"), "default now, at expiry");
  } finally { Date.now = realNow; }
  for (const now of [NaN, Infinity, -Infinity, "1", String(NOW), null, {}, 1n])
    assert.equal(refusePrivileged(active, "approve", now), expired("approve"), `now=${String(now)}`);
  // Hand-built copies with missing, unreadable or inherited expiry fail closed, without throwing.
  const evidence = { ...active.evidence };
  const hand = [
    { ...active, evidence: undefined },
    { ...active, evidence: null },
    { ...active, evidence: { ...evidence, expiresAt: "2999-01-01" } },
    { ...active, evidence: { ...evidence, expiresAt: Date.parse("2999-01-01T00:00:00.000Z") } },
    { ...active, evidence: (({ expiresAt, ...e }) => e)(evidence) },
    { ...active, evidence: Object.create({ expiresAt: "2999-01-01T00:00:00.000Z" }) },
    { ...active, evidence: { get expiresAt() { throw new Error("getter"); } } },
    // evidence itself inherited from the status's prototype
    Object.assign(Object.create({ evidence: active.evidence }), { requested: true, state: "active", privilegedActions: "allowed" }),
  ];
  for (const [i, st] of hand.entries()) assert.equal(refusePrivileged(st, "approve", NOW), expired("approve"), `hand-built ${i}`);
  assert.equal(refusePrivileged({ ...active, evidence: { ...evidence } }, "approve", NOW), null, "a faithful copy is still allowed: this is copy, not a gate");
  assert.doesNotMatch(EXPIRED_COPY, /\bskel (approve|reshape|finalize|init|migrate)\b|--force|by hand/);
});

test("#78 copy: without a request, active and authority-refusing copy claims no refusal or routing", () => {
  const off = { ...CONTEXT, requested: false };
  const active = classifyEvidence(ACTIVE, off);
  assert.equal(active.next, "Strict wasn't requested for this project, so default mode applies unchanged.");
  assert.match(active.summary, /^Strict tier: active\. Enforcement reports profile /);
  const record = classifyEvidence({ kind: "unverified", reason: "authority-refusing" }, off);
  assert.equal(record.summary, "Strict tier: not verified. The strict record for this project can't be read or is full.");
  // Requested copy is unchanged, as pinned in docs/strict-decision-page.md.
  assert.match(classifyEvidence(ACTIVE, CONTEXT).next, /^Enforcement reports that approve, reshape and finalize go only through the protected human flow\./);
  assert.match(classifyEvidence({ kind: "unverified", reason: "authority-refusing" }, CONTEXT).summary, /, so new decisions are refused across sessions\.$/);
});

test("#78 copy: inherited unrequested copy, values or throwing getters, can't replace the default strings", () => {
  const expected = (evidence, requested) => {
    const st = classifyEvidence(evidence, { ...CONTEXT, requested });
    return { summary: st.summary, next: st.next };
  };
  const cases = [[{ kind: "unsupported" }, false], [{ kind: "unsupported" }, true], [ACTIVE, false], [{ kind: "unverified", reason: "authority-refusing" }, false], [{ kind: "ended" }, false]];
  const before = cases.map(([e, r]) => expected(e, r));
  assert.equal(before[0].next, "Nothing to do: default mode is unchanged. Strict is in development (issue #19).");
  const keys = ["unrequestedSummary", "unrequestedNext"];
  const saved = keys.map((k) => Object.getOwnPropertyDescriptor(Object.prototype, k));
  const restore = () => keys.forEach((k, i) => (saved[i] ? Object.defineProperty(Object.prototype, k, saved[i]) : delete Object.prototype[k]));
  try {
    // Each key on its own, so a fix to only one of them still fails.
    for (const k of keys) {
      Object.defineProperty(Object.prototype, k, { value: `inherited-${k}`, configurable: true, writable: true });
      cases.forEach(([e, r], i) => assert.deepEqual(expected(e, r), before[i], `inherited ${k} value, case ${i}`));
      Object.defineProperty(Object.prototype, k, { get() { throw new Error("inherited getter"); }, configurable: true });
      cases.forEach(([e, r], i) => assert.deepEqual(expected(e, r), before[i], `inherited ${k} getter, case ${i}`));
      restore();
    }
  } finally { restore(); }
  for (const k of keys) assert.equal(Object.hasOwn(Object.prototype, k), false, k);
});

test("#78 copy: every agent-facing strict string names the control terminal one way, CONTROL_TAB", () => {
  const repo = path.join(HERE, "..");
  // Allow-list: an anchor word (control, launcher, private, operator ...) up to
  // three words before a surface noun (tab, window, terminal, shell ...) names a
  // control surface, and must be CONTROL_TAB itself: removing every CONTROL_TAB
  // must leave no such phrase, nor the banner's name on its own. Punctuation ends a phrase, so "launcher, console
  // or page" as a list of parts is not one.
  const ANCHOR = "control|launcher|strict|private|operator|protected|trusted|host|banner";
  const NOUN = "tab|window|terminal|pane|panel|console|screen|seat|surface|pty|tty|shell";
  const SURFACE = new RegExp(`\\b(${ANCHOR})(?:'s)?(?:[\\s/-]+[^\\s.!?,;:|()]+){0,3}?[\\s/-]+(${NOUN})s?\\b|\\bwindow titled\\b|SKELETON STRICT CONTROL`, "i");
  const tab = new RegExp(`[Tt]${CONTROL_TAB.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
  const stray = (text) => {
    // Link targets are file names (strict-pty-output.md), not copy; link text still counts.
    // Emphasis, code, quote and bracket marks go too, so they can't split a phrase.
    const rest = text.replace(/\]\([^)\s]*\)/g, "]").replace(/[\[\]*`"“”]/g, "").replace(/’/g, "'")
      .replace(/\s+/g, " ").replace(tab, "<CONTROL_TAB>");
    const m = SURFACE.exec(rest);
    return m ? rest.slice(Math.max(0, m.index - 40), m.index + m[0].length + 20) : null;
  };
  const surfaces = Object.fromEntries(["skills/skeleton/SKILL.md", "skills/skeleton-fill/SKILL.md", "docs/strict-operator-guide.md"]
    .map((rel) => [rel, fs.readFileSync(path.join(repo, rel), "utf8")]));
  for (const [rel, text] of Object.entries(surfaces)) assert.equal(stray(text), null, rel);
  // The allow-list catches synonyms, not only the old name.
  for (const mutant of ["Type codes only in the control pane.", "Reopen it from the control console.", "Use the launcher tab.", "the launcher's control window", "the strict window", "the control surface", "the window titled SKELETON STRICT CONTROL",
    "H0, typing the approval in the private terminal without a code", "Type codes only in the operator terminal.", "the launcher's dedicated private operator terminal",
    "the launcher's very own separate window", "the protected terminal", "the trusted shell", "the host tty", "the banner tab", "the launcher's PTY", "the control shell", "the operator-facing console", "[the private terminal](strict-pty-output.md)",
    "Type it in the **control** window.", "Type it in the `launcher` terminal.", "Use the launcher’s window.", "the tab showing the SKELETON STRICT CONTROL banner"])
    assert.notEqual(stray(`${CONTROL_TAB}. ${mutant}`), null, mutant);
  for (const fine of ["No launcher, console or page does this yet.", "It goes through the protected page, not from this terminal.", "The launcher must refuse when display or seat evidence is missing."])
    assert.equal(stray(`Reopen it from ${CONTROL_TAB}. ${fine}`), null, fine);
  // Where a skill sends a pasted code, it names the tab exactly.
  for (const rel of ["skills/skeleton/SKILL.md", "skills/skeleton-fill/SKILL.md"])
    assert.match(surfaces[rel], new RegExp(`the code belongs in ${CONTROL_TAB}`), rel);
  assert.ok(surfaces["docs/strict-operator-guide.md"].replace(/\s+/g, " ").includes(CONTROL_TAB), "operator guide");
  // Status, refusal and notice copy for every state: the same name, or none.
  for (const { name, evidence } of EVERY_STATUS) for (const requested of [true, false]) {
    const st = classifyEvidence(evidence, { ...CONTEXT, requested });
    const shown = [st.summary, st.next, strictLine(st), ...strictStatusLead(st), strictPromptNotice(st) ?? "", ...IN_BOUNDARY_TRANSITIONS.flatMap((a) => [refusePrivileged(st, a), refuseInBoundaryTransition(st, a) ?? ""])].join("\n");
    assert.equal(stray(shown), null, `${name} requested=${requested}`);
  }
  assert.equal(stray(strictPromptNotice(null)), null, "inconclusive notice");
  assert.ok(refuseInBoundaryTransition(classifyEvidence(ACTIVE, CONTEXT), "approve").includes(CONTROL_TAB));
});

test("the refusal names the action, the state and the next step", () => {
  const stale = classifyEvidence(NEGATIVE.expired.evidence, CONTEXT);
  const msg = refusePrivileged(stale, "approve");
  assert.match(msg, /^refused: approve needs strict status active; it is unverified \(evidence-stale\)\. Restart the session/);
  assert.match(refusePrivileged(null, "finalize"), /^refused: finalize .*couldn't be read/);
  assert.match(refusePrivileged({ state: "active" }, "reshape"), /^refused/, "a hand-built active object without allowed is refused");
  assert.match(refusePrivileged({ state: "on", privilegedActions: "allowed" }, "reshape"), /couldn't be read/);
});

// ---- in-boundary CLI transitions (#84 (e)) ----

// Every state and reason the classifier can give, as { name, evidence }.
const EVERY_STATUS = [
  ...Object.entries(POSITIVE).map(([name, { evidence }]) => ({ name, evidence })),
  { name: "unverified:evidence-mismatch", evidence: NEGATIVE["wrong-project"].evidence },
];

test("in-boundary transitions: the cases cover every state and reason", () => {
  const seen = new Set(EVERY_STATUS.map(({ evidence }) => { const st = classifyEvidence(evidence, CONTEXT); return st.reason ? `${st.state}:${st.reason}` : st.state; }));
  const expected = ["active", "unsupported", "ended", ...[...EVIDENCE_REASONS, ...LOCAL_REASONS].map((r) => `unverified:${r}`)];
  assert.deepEqual([...seen].sort(), expected.sort());
  assert.deepEqual([...STRICT_STATES].sort(), [...new Set(expected.map((k) => k.split(":")[0]))].sort());
  assert.deepEqual([...IN_BOUNDARY_TRANSITIONS], ["approve", "reshape", "finalize", "init-force", "migrate"]);
});

test("in-boundary transitions: a strict-requested project ALWAYS refuses approve, reshape, finalize, init-force and migrate, even when active", () => {
  const unavailableCommands = { "init-force": "skel init --force", "migrate": "skel migrate" };
  for (const { name, evidence } of EVERY_STATUS) {
    const status = classifyEvidence(evidence, { ...CONTEXT, requested: true });
    assert.equal(status.requested, true, name);
    for (const action of IN_BOUNDARY_TRANSITIONS) {
      const msg = refuseInBoundaryTransition(status, action);
      assert.ok(msg, `${name} ${action}`);
      if (Object.hasOwn(unavailableCommands, action)) {
        const cliName = unavailableCommands[action];
        assert.match(msg, new RegExp(`^refused: ${cliName} isn't available in a strict project yet \\(strict status is ${status.state}`), `${name} ${action}`);
        assert.match(msg, /No project or store changes were made\. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher\./, `${name} ${action}`);
        assert.doesNotMatch(msg, /init-force|go only through the protected human decision page/, `${name} ${action}`);
      } else {
        assert.match(msg, new RegExp(`^refused: ${action} can't run from inside the session in a strict project, even when strict status is active \\(strict status is ${status.state}`), `${name} ${action}`);
        assert.match(msg, /go only through the protected human decision page/, `${name} ${action}`);
      }
      assert.doesNotMatch(msg, /until status shows active/, "never suggests active would let the CLI through");
    }
    const initMsg = refuseInBoundaryTransition(status, "init");
    assert.ok(initMsg, `${name} init`);
    assert.match(initMsg, new RegExp(`^refused: skel init can't replace an existing skeleton in a strict project yet \\(strict status is ${status.state}`), `${name} init`);
    assert.match(initMsg, /No project or store changes were made\. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher\./, `${name} init`);
    assert.doesNotMatch(initMsg, /--force|go only through the protected human decision page/, `${name} init`);
  }
  assert.equal(refuseInBoundaryTransition(classifyEvidence({ kind: "unsupported" }, { ...CONTEXT, requested: false }), "init"), null);
  // The difference from refusePrivileged, which is a copy helper and allows when active.
  const active = classifyEvidence(ACTIVE, CONTEXT);
  assert.equal(active.state, "active");
  assert.equal(active.privilegedActions, "allowed");
  assert.equal(refusePrivileged(active, "approve", NOW), null);
  assert.ok(refuseInBoundaryTransition(active, "approve"));
  // sts-sj8i: the in-boundary refusal names the control tab by its banner.
  assert.ok(refuseInBoundaryTransition(active, "approve").endsWith(
    `go only through the protected human decision page, opened from ${CONTROL_TAB_COPY}, not from this terminal.`));
  assert.ok(refuseInBoundaryTransition(active, "Approve"), "any action name is refused in a strict project");
});

test("in-boundary transitions: null only when strict wasn't requested, in every state", () => {
  for (const { name, evidence } of EVERY_STATUS) {
    const status = classifyEvidence(evidence, { ...CONTEXT, requested: false });
    assert.equal(status.requested, false, name);
    for (const action of IN_BOUNDARY_TRANSITIONS) assert.equal(refuseInBoundaryTransition(status, action), null, `${name} ${action}`);
  }
  // The CLI's own default status, which is what a default-mode project sees.
  assert.equal(refuseInBoundaryTransition(classifyEvidence(DEFAULT_VERIFIER.verify(), {}), "approve"), null);
});

test("in-boundary transitions: a missing or malformed status is refused, never allowed", () => {
  const active = classifyEvidence(ACTIVE, CONTEXT);
  for (const [label, status] of [
    ["null", null], ["undefined", undefined], ["string", "active"], ["empty object", {}],
    ["unknown state", { state: "on", requested: false }],
    ["requested missing", { state: "unsupported" }],
    ["requested 'no'", { state: "unsupported", requested: "no" }],
    ["requested 0", { state: "unsupported", requested: 0 }],
    ["requested 'yes' on active", { ...active, requested: "yes" }],
  ]) {
    const msg = refuseInBoundaryTransition(status, "finalize");
    assert.ok(msg, label);
    assert.match(msg, /^refused: finalize .*strict status couldn't be read/, label);
  }
});

test("in-boundary transitions: copies of a status are refused (respread, inherited, accessor, Proxy)", () => {
  const strictActive = classifyEvidence(ACTIVE, { ...CONTEXT, requested: true });
  const notRequested = classifyEvidence({ kind: "unsupported" }, { ...CONTEXT, requested: false });
  assert.equal(refuseInBoundaryTransition(notRequested, "approve"), null, "the genuine status is allowed");
  let reads = 0;
  const forged = {
    "respread": { ...strictActive, requested: false },
    "respread of an allowed status": { ...notRequested },
    "bare literal": { state: "active", requested: false },
    "inherited from a status": Object.create(notRequested),
    "inherited requested": Object.assign(Object.create({ requested: false }), { state: "active" }),
    "accessor answering differently on each read": Object.defineProperties({}, {
      state: { enumerable: true, value: "active" },
      requested: { enumerable: true, get: () => (reads++ === 0 ? true : false) },
    }),
    "Proxy over a strict status": new Proxy(strictActive, { get: (t, k) => (k === "requested" ? false : t[k]), getOwnPropertyDescriptor: (t, k) => (k === "requested" ? { value: false, writable: false, enumerable: true, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k)) }),
    "Proxy over an allowed status": new Proxy(notRequested, {}),
  };
  for (const [label, status] of Object.entries(forged)) {
    const msg = refuseInBoundaryTransition(status, "approve");
    assert.ok(msg, label);
    assert.match(msg, /^refused: approve .*strict status couldn't be read/, label);
  }
  assert.equal(reads, 0, "an accessor is never called");
});

test("in-boundary transitions: the action name is sanitized before it reaches the message", () => {
  const strictActive = classifyEvidence(ACTIVE, CONTEXT);
  for (const action of ["approve\nok: approved", "<b>x</b>", "", 42, null, undefined, "x".repeat(40)]) {
    const msg = refuseInBoundaryTransition(strictActive, action);
    assert.match(msg, /^refused: this transition can't run from inside the session/, String(action));
    assert.doesNotMatch(msg, /\n|<b>/);
  }
  assert.match(refuseInBoundaryTransition(strictActive, "finalize"), /^refused: finalize /);
});

test("in-boundary transitions: the CLI gates approve, reshape, finalize, init-force and migrate with the in-boundary helper, never refusePrivileged", () => {
  const bin = fs.readFileSync(BIN, "utf-8");
  assert.doesNotMatch(bin, /refusePrivileged/, "refusePrivileged allows when active; it is display copy, not a gate");
  assert.match(bin, /refuseInBoundaryTransition\(await projectStrictStatus\(root\), action\)/);
  for (const action of IN_BOUNDARY_TRANSITIONS) assert.match(bin, new RegExp(`await refuseInStrict\\(root, "${action}"\\);`), action);
});

test("the human strict line is one line with the state, reason and next step", () => {
  const line = strictLine(classifyEvidence({ kind: "unverified", reason: "launcher-absent" }, CONTEXT));
  assert.match(line, /^strict: unverified \(launcher-absent\) — This session wasn't started by the strict launcher.* Next: End this session/);
  assert.doesNotMatch(line, /\n/);
  assert.match(strictLine(classifyEvidence({ kind: "unsupported" }, CONTEXT)), /^strict: unsupported — Strict was requested for this project, but this release has no strict enforcement\. Next: Approve, reshape and finalize are refused/);
});

// ---- the CLI ----

function project() {
  const root = mkTemp("skel-strict-");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, XDG_STATE_HOME: path.join(root, "state"), XDG_CONFIG_HOME: path.join(root, "config"), LOCALAPPDATA: path.join(root, "localappdata") };
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, env, encoding: "utf8" });
  return { root, env, run };
}
const fenced = 'export function value() {\n// SKEL[1] value\nthrow new Error("SKEL_TODO");\n// /SKEL[1]\n}\n';

test("skel status --json carries strict: unsupported, not requested, and no refusal in default mode", () => {
  const { root, run } = project();
  assert.equal(run("init", "strict json").status, 0);
  fs.writeFileSync(path.join(root, "code.js"), fenced);
  for (const phase of ["scaffold", "fill"]) {
    if (phase === "fill") assert.equal(run("approve").status, 0);
    const res = run("status", "--json");
    assert.equal(res.status, 0, res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.phase, phase);
    assert.equal(json.strict.state, "unsupported");
    assert.equal(json.strict.requested, false);
    assert.equal(json.strict.privilegedActions, undefined, "default mode refuses nothing");
    assert.doesNotMatch(JSON.stringify(json.strict), /refused/, "default JSON never says refused");
    assert.match(json.strict.summary, /not available/);
    assert.match(json.strict.drift, /does not stop files/);
  }
});

test("planted evidence files and settings can't make skel status active", () => {
  const { root, env, run } = project();
  assert.equal(run("init", "planted").status, 0);
  fs.writeFileSync(path.join(root, "code.js"), fenced);
  const planted = JSON.stringify({ ...ACTIVE, projectId: root, expiresAt: "2999-01-01T00:00:00.000Z", observedAt: "2000-01-01T00:00:00.000Z" });
  for (const f of [".skeleton/strict.json", ".skeleton/strict-evidence.json", ".skeleton/runtime-evidence.json", "state/skel/strict-evidence.json", ".claude/settings.json"]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), f.endsWith("settings.json") ? JSON.stringify({ strict: true, skelStrict: ACTIVE }) : planted);
  }
  const state = JSON.parse(fs.readFileSync(path.join(root, ".skeleton/state.json"), "utf8"));
  fs.writeFileSync(path.join(root, ".skeleton/state.json"), JSON.stringify({ ...state, strict: ACTIVE }));
  const res = spawnSync(process.execPath, [BIN, "status", "--json"], { cwd: root, env: { ...env, SKEL_STRICT: "1", SKEL_STRICT_EVIDENCE: planted }, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.strict.state, "unsupported");
  assert.equal(json.strict.requested, false);
  assert.equal(json.strict.evidence, undefined);
  assert.equal(json.strict.privilegedActions, undefined);
});

test("skel status --json on unreadable state still carries strict", () => {
  const { root, run } = project();
  fs.mkdirSync(path.join(root, ".skeleton"));
  fs.writeFileSync(path.join(root, ".skeleton/state.json"), "{");
  const res = run("status", "--json");
  assert.equal(res.status, 1);
  const json = JSON.parse(res.stdout);
  assert.match(json.error, /init --force/);
  assert.equal(json.strict.state, "unsupported");
  assert.equal(json.strict.privilegedActions, undefined);
});

test("regression: default-mode skel status output is unchanged, with no strict line", () => {
  const { root, run } = project();
  assert.equal(run("init", "regress").status, 0);
  fs.writeFileSync(path.join(root, "code.js"), fenced);
  const scaffold = run("status");
  assert.equal(scaffold.status, 0, scaffold.stderr);
  assert.equal(scaffold.stdout, "regress — phase: scaffold — 0/1 done\n  · 1     value  (code.js:2)\n");
  assert.equal(run("approve").status, 0);
  const fill = run("status");
  assert.equal(fill.status, 0, fill.stderr);
  assert.match(fill.stdout, /^regress — phase: fill — 0\/1 done\n  · 1     value  \(code\.js:2\)\n  \(this checked the skeleton's own files\. skel done and skel finalize check source baseline [0-9a-f]{12} for new, deleted or changed reviewable source paths\)\n$/);
  for (const out of [scaffold, fill]) assert.doesNotMatch(out.stdout + out.stderr, /strict/i);
  // The default approve path is not gated on strict status.
  assert.equal(JSON.parse(run("status", "--json").stdout).phase, "fill");
});

// ---- #229: the human status leads with strict when it was requested ----

test("strictStatusLead: a refusal line, summary and next when requested; nothing otherwise", async () => {
  for (const status of [await strictStatus({ ...CONTEXT, requested: true }), classifyEvidence({ kind: "unverified", reason: "launcher-absent" }, CONTEXT), classifyEvidence(ACTIVE, CONTEXT), classifyEvidence({ kind: "ended" }, CONTEXT)]) {
    const lead = strictStatusLead(status);
    assert.equal(lead.length, 3, status.state);
    assert.match(lead[0], new RegExp(`^strict: ${status.state}${status.reason ? ` \\(${status.reason}\\)` : ""} — strict was requested, so approve, reshape and finalize are refused from this session\\.$`));
    assert.equal(lead[1], status.summary);
    assert.equal(lead[2], `Next: ${status.next}`);
  }
  assert.match(strictStatusLead(await strictStatus({ ...CONTEXT, requested: true })).join("\n"), /Use a release with strict support/);
  for (const status of [await strictStatus({ projectId: "p", sessionId: null, requested: false }), classifyEvidence(ACTIVE, { ...CONTEXT, requested: false }), null, undefined, { requested: "yes", state: "unsupported" }])
    assert.deepEqual(strictStatusLead(status), []);
});

/** A scratch project with an approved one-step skeleton, and a skel run there from `bin`. */
function approvedProject(bin) {
  const dir = mkTemp("skel-strict-lead-");
  const env = { ...process.env, XDG_STATE_HOME: path.join(dir, ".xdg"), CLAUDE_PROJECT_DIR: "" };
  const git = (...a) => spawnSync("git", ["-C", dir, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "add.js"), 'export function add(a, b) {\n  // SKEL[1] add\n  throw new Error("SKEL_TODO");\n  // /SKEL[1]\n}\n');
  const run = (b, ...args) => spawnSync(process.execPath, [b, ...args], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run(BIN, "init", "t", "--gate", "deny").status, 0);
  assert.equal(run(BIN, "approve").status, 0);
  return Object.assign((...args) => run(bin, ...args), { dir, real: (...args) => run(BIN, ...args) });
}

test("#229: default-mode `skel status` has no strict lines", () => {
  const out = approvedProject(BIN)("status");
  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stdout, /strict/i);
  assert.match(out.stdout.split("\n")[0], /^t — phase: fill/);
});

test("#229: with strict requested (the C9 probe's stand-in), `skel status` leads with the strict refusal, summary and next", () => {
  // The C9 probe's stand-in: a copy with the one requested: false call flipped. No real strict switch.
  const copy = makeRequestedStandin(path.join(HERE, ".."), mkTemp("skel-strict-standin-"), ["bin", "lib", "package.json"]);
  const skel = path.join(copy, "bin", "skel.mjs");
  const run = approvedProject(skel);
  const json = JSON.parse(run("status", "--json").stdout).strict;
  assert.equal(json.requested, true);
  const lines = run("status").stdout.split("\n");
  assert.deepEqual(lines.slice(0, 3), strictStatusLead(json));
  assert.match(lines[0], /^strict: unsupported — strict was requested, so approve, reshape and finalize are refused/);
  assert.match(lines[2], /^Next: .*Use a release with strict support/);
  assert.match(lines[3], /^t — phase: fill/, "the strict lines come before anything else");
});

test("C15: with strict requested (stand-in), approve, reshape and finalize refuse in the CLI and change nothing; default mode still runs them", () => {
  const copy = makeRequestedStandin(path.join(HERE, ".."), mkTemp("skel-strict-c15-"), ["bin", "lib", "package.json"]);
  const strictSkel = path.join(copy, "bin", "skel.mjs");
  const strict = approvedProject(strictSkel); // approved by the real CLI, then run through the stand-in
  const { dir } = strict;
  const stateFile = path.join(dir, ".skeleton", "state.json");
  const refuses = (action) => {
    const before = fs.readFileSync(stateFile, "utf8");
    const out = strict(action);
    assert.notEqual(out.status, 0, `${action} must refuse`);
    assert.match(out.stderr, new RegExp(`refused: ${action} can't run from inside the session in a strict project`));
    assert.match(out.stderr, /protected human decision page/);
    assert.match(out.stderr, /\(strict status is unsupported\)/, "the stand-in status was read, not refused as unreadable");
    assert.equal(fs.readFileSync(stateFile, "utf8"), before, `${action} must not touch state`);
  };
  refuses("reshape");
  refuses("finalize");
  // Back to scaffold through the real CLI: approve is refused there too.
  const { real } = strict;
  assert.equal(real("reshape").status, 0, "default mode reshape still runs");
  refuses("approve");
  assert.equal(real("approve").status, 0, "default mode approve still runs");
});

test("operator guide: links resolve, anchors exist, every state and reason is covered", () => {
  const docs = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs");
  const guidePath = path.join(docs, "strict-operator-guide.md");
  const guide = fs.readFileSync(guidePath, "utf8");
  // GitHub-style slugs for headings outside fenced code; duplicates get -1, -2.
  const anchors = (text) => {
    const seen = new Map(), out = new Set();
    let fenced = false;
    for (const line of text.split("\n")) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced || !/^#{1,6} /.test(line)) continue;
      const base = line.replace(/^#+ /, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim().toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      out.add(n ? `${base}-${n}` : base);
    }
    return out;
  };
  const links = [...guide.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).filter((l) => !/^https?:/.test(l));
  assert.ok(links.length > 10);
  for (const link of links) {
    const [file, anchor] = link.split("#");
    const target = file ? path.join(docs, file) : guidePath;
    assert.ok(fs.existsSync(target) && fs.statSync(target).isFile(), `missing ${link}`);
    if (anchor) assert.ok(anchors(fs.readFileSync(target, "utf8")).has(anchor), `missing anchor ${link}`);
  }
  for (const s of STRICT_STATES) assert.ok(guide.includes(`\`${s}\``), s);
  for (const r of [...EVIDENCE_REASONS, ...LOCAL_REASONS]) assert.ok(guide.includes(`\`${r}\``), r);
  const flat = guide.replace(/\s+/g, " ");
  assert.ok(flat.includes("Strict is not available in this release and nothing here enforces it."));
  assert.ok(flat.includes("Finalize is not offered in the proposed v1"));
});

test("operator guide: the next-step table is strict.next for every state and reason but active", () => {
  const guide = fs.readFileSync(path.join(HERE, "..", "docs", "strict-operator-guide.md"), "utf8");
  const section = guide.slice(guide.indexOf("## 5. "), guide.indexOf("## 6. "));
  const table = section.slice(section.indexOf("| State or reason | Next step |"));
  const rows = new Map([...table.matchAll(/^\| `([a-z-]+)` \| (.+) \|$/gm)].map((m) => [m[1], m[2]]));
  const want = new Map();
  for (const { evidence } of EVERY_STATUS) {
    const st = classifyEvidence(evidence, CONTEXT);
    if (st.state !== "active") want.set(st.reason ?? st.state, st.next.split(" Approve, reshape and finalize are refused in this session.")[0]);
  }
  assert.equal(want.size, EVIDENCE_REASONS.length + LOCAL_REASONS.length + 2);
  assert.deepEqual([...rows].sort(), [...want].sort());
});

test("README and operator guide: every gated command refuses in strict in every state, active included", () => {
  const read = (rel) => fs.readFileSync(path.join(HERE, "..", rel), "utf8").replace(/\s+/g, " ");
  const readme = read("README.md"), guide = read("docs/strict-operator-guide.md");
  assert.match(readme, /`skel approve`, `reshape`, `finalize`, `migrate`, `init --force` and a plain `init` over an existing project are refused from inside the session in every state, `active` included/);
  assert.doesNotMatch(readme, /anything but `active` refuses/);
  assert.match(guide, /covers `skel init --force`, `skel migrate` and a plain `skel init` over an existing project, in every state, `active` included/);
  // The commands the docs list are the ones bin/skel.mjs gates.
  const gated = [...fs.readFileSync(BIN, "utf8").matchAll(/refuseInStrict\(root, "([a-z-]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual(gated.sort(), ["approve", "finalize", "init", "init-force", "migrate", "reshape"]);
});

const RECORD_NEXT = {
  "state-diverged": "Return to the terminal tab showing the SKELETON STRICT CONTROL banner. Don't edit, restore or delete .skeleton/ to make it match.",
  "authority-refusing": "It needs recovery outside this session. Don't edit or delete .skeleton/ to work around it.",
};
test("#79 C16: record-side reasons refuse, name no workaround, and arrive through a verifier", async () => {
  for (const reason of ["state-diverged", "authority-refusing"]) {
    const evidence = { kind: "unverified", reason };
    const status = classifyEvidence(evidence, CONTEXT);
    assert.equal(status.state, "unverified");
    assert.equal(status.reason, reason);
    notActive(status, reason);
    // Pinned to docs/strict-decision-page.md: the only .skeleton/ advice is not to touch it.
    assert.ok(status.next.startsWith(RECORD_NEXT[reason]), reason);
    assert.equal(status.next.match(/\.skeleton\//g).length, 1, reason);
    assert.doesNotMatch(status.summary + status.next, /\bskel (approve|reshape|finalize|init|done)\b/, reason);
    assert.equal((await strictStatus({ ...CONTEXT, verifier: fixtureVerifier(evidence) })).reason, reason);
  }
  assert.match(classifyEvidence({ kind: "unverified", reason: "authority-refusing" }, CONTEXT).summary, /new decisions are refused across sessions/);
  // Near-miss reason strings are unreadable, not a record-side reason.
  assert.equal(classifyEvidence({ kind: "unverified", reason: "State-Diverged" }, CONTEXT).reason, "evidence-unreadable");
});

function snapshotTree(rootDir) {
  if (!fs.existsSync(rootDir)) return null;
  const entries = [];
  const walk = (rel) => {
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(rootDir, childRel);
      if (entry.isDirectory()) {
        entries.push([`${childRel}/`, null]);
        walk(childRel);
      } else {
        entries.push([childRel, fs.readFileSync(childAbs)]);
      }
    }
  };
  walk("");
  return entries;
}

test("#76: with strict requested (stand-in), skel init --force and skel migrate refuse and leave .skeleton/ and stores byte-identical; default mode unchanged", () => {
  const copy = makeRequestedStandin(path.join(HERE, ".."), mkTemp("skel-strict-y51s-"), ["bin", "lib", "package.json"]);
  const strictSkel = path.join(copy, "bin", "skel.mjs");

  // Case A: skel init --force refuses and leaves .skeleton/ and XDG_STATE_HOME/skel byte-identical.
  const initCase = approvedProject(strictSkel);
  const stateDir = path.join(initCase.dir, ".skeleton");
  const xdgState = path.join(initCase.dir, ".xdg", "skel");
  const beforeSkeleton = snapshotTree(stateDir);
  const beforeStore = snapshotTree(xdgState);
  assert.ok(beforeSkeleton && beforeStore);

  const refusedInit = initCase("init", "--force", "replaced");
  assert.equal(refusedInit.status, 1, "init --force must exit 1 in strict-requested project");
  assert.match(refusedInit.stderr, /refused: skel init --force isn't available in a strict project yet \(strict status is unsupported\)\. No project or store changes were made\. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher\./);
  assert.doesNotMatch(refusedInit.stderr, /init-force|go only through the protected human decision page/);
  assert.deepEqual(snapshotTree(stateDir), beforeSkeleton, ".skeleton/ must be byte-identical after refused init --force");
  assert.deepEqual(snapshotTree(xdgState), beforeStore, "store dir must be byte-identical after refused init --force");

  // Default mode still allows init --force unchanged.
  assert.equal(initCase.real("init", "--force", "replaced").status, 0, "default mode init --force still runs");

  // Case B: skel migrate and skel migrate --dry-run refuse and leave .skeleton/ and legacy/new stores byte-identical.
  const dir = mkTemp("skel-strict-migrate-");
  const cfgHome = path.join(dir, ".cfg");
  const stateHome = path.join(dir, ".state");
  const oldDir = path.join(cfgHome, "skel");
  const newDir = path.join(stateHome, "skel");
  const env = { ...process.env, XDG_CONFIG_HOME: cfgHome, XDG_STATE_HOME: stateHome, CLAUDE_PROJECT_DIR: "" };
  delete env.CLAUDE_PROJECT_DIR;
  spawnSync("git", ["-C", dir, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "init", "-q"], { encoding: "utf8" });
  fs.writeFileSync(path.join(dir, "add.js"), 'export function add(a, b) {\n  // SKEL[1] add\n  throw new Error("SKEL_TODO");\n  // /SKEL[1]\n}\n');
  const runAs = (bin, ...args) => spawnSync(process.execPath, [bin, ...args], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });

  assert.equal(runAs(BIN, "install", dir).status, 0);
  assert.equal(runAs(BIN, "init", "mig", "--gate", "deny").status, 0);
  assert.equal(runAs(BIN, "review").status, 0);
  assert.equal(runAs(BIN, "approve").status, 0);
  const stateJsonPath = path.join(dir, ".skeleton", "state.json");
  fs.writeFileSync(stateJsonPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateJsonPath, "utf8")), phase: "scaffold" }));
  fs.mkdirSync(oldDir, { recursive: true });
  for (const name of fs.readdirSync(newDir)) {
    fs.renameSync(path.join(newDir, name), path.join(oldDir, name));
  }

  const migSkeletonBefore = snapshotTree(path.join(dir, ".skeleton"));
  const migOldBefore = snapshotTree(oldDir);
  const migNewBefore = snapshotTree(newDir);
  assert.ok(migOldBefore.length >= 3, "legacy dir holds real install/rendered/snapshot records");

  for (const args of [["migrate"], ["migrate", "--dry-run"]]) {
    const res = runAs(strictSkel, ...args);
    assert.equal(res.status, 1, `${args.join(" ")} must exit 1 in strict-requested project`);
    assert.match(res.stderr, /refused: skel migrate isn't available in a strict project yet \(strict status is unsupported\)\. No project or store changes were made\. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher\./);
    assert.doesNotMatch(res.stderr, /init-force|go only through the protected human decision page/);
    assert.deepEqual(snapshotTree(path.join(dir, ".skeleton")), migSkeletonBefore, ".skeleton/ must be byte-identical");
    assert.deepEqual(snapshotTree(oldDir), migOldBefore, "old config dir must be byte-identical");
    assert.deepEqual(snapshotTree(newDir), migNewBefore, "new state dir must be byte-identical");
  }
  const outsideMig = spawnSync(process.execPath, [strictSkel, "migrate", dir], { cwd: path.dirname(dir), env, encoding: "utf8", timeout: 60_000 });
  assert.equal(outsideMig.status, 1, "migrate <projectDir> from outside cwd must exit 1 in strict-requested project");
  assert.match(outsideMig.stderr, /refused: skel migrate isn't available in a strict project yet \(strict status is unsupported\)\. No project or store changes were made\. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher\./);
  assert.doesNotMatch(outsideMig.stderr, /init-force|go only through the protected human decision page/);
  assert.deepEqual(snapshotTree(path.join(dir, ".skeleton")), migSkeletonBefore, ".skeleton/ must be byte-identical from outside cwd");
  assert.deepEqual(snapshotTree(oldDir), migOldBefore, "old config dir must be byte-identical from outside cwd");
  assert.deepEqual(snapshotTree(newDir), migNewBefore, "new state dir must be byte-identical from outside cwd");

  // Default mode still runs skel migrate unchanged.
  const okMig = runAs(BIN, "migrate");
  assert.equal(okMig.status, 0, okMig.stderr);
  assert.match(okMig.stdout, /moved \d+ of this project's records/);
});

test("#76: with strict requested (stand-in), plain skel init over an existing project (done, in-progress, or corrupt) refuses without suggesting --force; fresh dir and default mode unchanged", () => {
  const copy = makeRequestedStandin(path.join(HERE, ".."), mkTemp("skel-strict-mq5k-"), ["bin", "lib", "package.json"]);
  const strictSkel = path.join(copy, "bin", "skel.mjs");
  const expectedCopy = /refused: skel init can't replace an existing skeleton in a strict project yet \(strict status is unsupported\)\. No project or store changes were made\. The protected human decision page does not perform setup or migration; leave existing records in place and ask the operator to check the project from the strict launcher\./;

  // 1. In-progress project (scaffold and fill): refuses without suggesting --force; store and .skeleton/ stay byte-identical.
  const inProg = approvedProject(strictSkel);
  for (const phase of ["fill", "scaffold"]) {
    const stateJsonPath = path.join(inProg.dir, ".skeleton", "state.json");
    if (phase === "scaffold") {
      fs.writeFileSync(stateJsonPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateJsonPath, "utf8")), phase: "scaffold" }));
    }
    const beforeSkel = snapshotTree(path.join(inProg.dir, ".skeleton"));
    const beforeStore = snapshotTree(path.join(inProg.dir, ".xdg", "skel"));
    const refused = inProg("init", "replacement");
    assert.equal(refused.status, 1, `plain init in ${phase} must exit 1 in strict project`);
    assert.match(refused.stderr, expectedCopy);
    assert.doesNotMatch(refused.stderr, /--force/);
    assert.deepEqual(snapshotTree(path.join(inProg.dir, ".skeleton")), beforeSkel);
    assert.deepEqual(snapshotTree(path.join(inProg.dir, ".xdg", "skel")), beforeStore);

    // Invoking plain init from a subdirectory resolves the parent root and refuses too.
    const subdir = path.join(inProg.dir, "sub");
    fs.mkdirSync(subdir, { recursive: true });
    const subRefused = spawnSync(process.execPath, [strictSkel, "init", "sub"], {
      cwd: subdir,
      env: { ...process.env, XDG_STATE_HOME: path.join(inProg.dir, ".xdg"), CLAUDE_PROJECT_DIR: "" },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(subRefused.status, 1, `plain init from subdir in ${phase} must exit 1`);
    assert.match(subRefused.stderr, expectedCopy);
    assert.deepEqual(snapshotTree(path.join(inProg.dir, ".skeleton")), beforeSkel);

    // Default mode still prints the --force hint for an in-progress skeleton.
    const defRefused = inProg.real("init", "replacement");
    assert.equal(defRefused.status, 1);
    assert.match(defRefused.stderr, /Use --force to replace it/);
  }

  // 2. Finalized project (phase: "done"): plain init refuses and leaves state.json/stores byte-identical; default mode succeeds.
  const stateJsonPath = path.join(inProg.dir, ".skeleton", "state.json");
  fs.writeFileSync(stateJsonPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateJsonPath, "utf8")), phase: "done", activeStep: null }));
  const doneBeforeSkel = snapshotTree(path.join(inProg.dir, ".skeleton"));
  const doneBeforeStore = snapshotTree(path.join(inProg.dir, ".xdg", "skel"));
  const refusedDone = inProg("init", "second skeleton");
  assert.equal(refusedDone.status, 1, "plain init over phase done must exit 1 in strict project");
  assert.match(refusedDone.stderr, expectedCopy);
  assert.doesNotMatch(refusedDone.stderr, /--force/);
  assert.deepEqual(snapshotTree(path.join(inProg.dir, ".skeleton")), doneBeforeSkel);
  assert.deepEqual(snapshotTree(path.join(inProg.dir, ".xdg", "skel")), doneBeforeStore);

  const defaultDone = inProg.real("init", "second skeleton");
  assert.equal(defaultDone.status, 0, defaultDone.stderr);
  assert.equal(JSON.parse(fs.readFileSync(stateJsonPath, "utf8")).title, "second skeleton");

  // 3. Corrupt existing .skeleton/state.json: plain init refuses without overwriting the corrupt file.
  const corruptDir = mkTemp("skel-strict-mq5k-corrupt-");
  const corruptEnv = { ...process.env, XDG_STATE_HOME: path.join(corruptDir, ".xdg"), CLAUDE_PROJECT_DIR: "" };
  fs.mkdirSync(path.join(corruptDir, ".skeleton"));
  fs.writeFileSync(path.join(corruptDir, ".skeleton", "state.json"), "{corrupt");
  const corruptBefore = snapshotTree(path.join(corruptDir, ".skeleton"));
  const refusedCorrupt = spawnSync(process.execPath, [strictSkel, "init", "fresh"], { cwd: corruptDir, env: corruptEnv, encoding: "utf8", timeout: 60_000 });
  assert.equal(refusedCorrupt.status, 1);
  assert.match(refusedCorrupt.stderr, expectedCopy);
  assert.deepEqual(snapshotTree(path.join(corruptDir, ".skeleton")), corruptBefore);

  // 4. Brand-new directory with no .skeleton/state.json: plain init succeeds.
  const freshDir = mkTemp("skel-strict-mq5k-fresh-");
  const freshEnv = { ...process.env, XDG_STATE_HOME: path.join(freshDir, ".xdg"), CLAUDE_PROJECT_DIR: "" };
  const okFresh = spawnSync(process.execPath, [strictSkel, "init", "brand new"], { cwd: freshDir, env: freshEnv, encoding: "utf8", timeout: 60_000 });
  assert.equal(okFresh.status, 0, okFresh.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(freshDir, ".skeleton", "state.json"), "utf8")).title, "brand new");
});

for (const scenario of ["state lookup denied", "corrupt state from a subdirectory", "dangling state symlink"]) {
  test("#76: plain strict init refuses and preserves the project with " + scenario, (t) => {
    const copy = makeRequestedStandin(path.join(HERE, ".."), mkTemp("skel-strict-lookup-bin-"), ["bin", "lib", "package.json"]);
    const dir = mkTemp("skel-strict-lookup-");
    const state = path.join(dir, ".skeleton", "state.json");
    const store = path.join(dir, ".xdg", "skel");
    const env = { ...process.env, XDG_STATE_HOME: path.dirname(store), CLAUDE_PROJECT_DIR: "" };
    fs.mkdirSync(path.dirname(state));
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, "sentinel"), "keep store");
    const beforeStore = snapshotTree(store);
    const args = [];
    let cwd = dir;
    if (scenario === "state lookup denied") {
      // Model a non-ENOENT failure even when CI runs with elevated privileges.
      const preload = path.join(copy, "lookup.cjs");
      fs.writeFileSync(preload, [
        'const fs = require("node:fs"), lstat = fs.lstatSync;',
        'fs.lstatSync = (p, ...rest) => {',
        '  if (p === ' + JSON.stringify(state) + ') throw Object.assign(Error("denied"), {code:"EACCES"});',
        '  return lstat(p, ...rest);',
        '};',
      ].join("\n"));
      args.push("--require", preload);
    } else if (scenario === "corrupt state from a subdirectory") {
      fs.writeFileSync(state, "{corrupt");
      cwd = path.join(dir, "child");
      fs.mkdirSync(cwd);
    } else {
      try { fs.symlinkSync("missing.json", state, "file"); }
      catch (error) {
        if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) return t.skip(error.code);
        throw error;
      }
    }
    const result = spawnSync(process.execPath, [...args, path.join(copy, "bin", "skel.mjs"), "init", "replacement"],
      { cwd, env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /refused: skel init can't replace an existing skeleton in a strict project/);
    assert.doesNotMatch(result.stderr, /--force/);
    assert.deepEqual(snapshotTree(store), beforeStore);
    if (scenario === "state lookup denied") assert.deepEqual(fs.readdirSync(path.dirname(state)), []);
    else if (scenario === "corrupt state from a subdirectory") {
      assert.equal(fs.readFileSync(state, "utf8"), "{corrupt");
      assert.deepEqual(fs.readdirSync(cwd), []);
    } else {
      assert.equal(fs.readlinkSync(state), "missing.json");
      assert.equal(fs.existsSync(path.join(path.dirname(state), "missing.json")), false);
    }
  });
}
