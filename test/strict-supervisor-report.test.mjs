// #78/C8: offline unit controls for lib/strict-supervisor-report.mjs (standalone; strictState stays unverified).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NO_CLAIM } from "../lib/strict-checkpoint-status.mjs";
import {
  ABANDONED_LOCK_NOTE, BOOTSTRAP_CLEANUP, BOOTSTRAP_CODES, BOOTSTRAP_PHASES,
  RECOVERY_LOCK_STATES, STORE_MUTATION_PHASES, buildSupervisorReport, parseBootstrapRefusal, parseStateInspect,
} from "../lib/strict-supervisor-report.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BANNED = [/\bcontained\b/i, /\bsafe(ly)?\b/i, /\bsecure/i, /guarantee/i, /\bactive\b/i, /\bdelivered\b/i,
  /session stays stopped/i, /no (session )?process is running/i];
const ck = (o = {}) => ({ version: 1, phase: "running", stage: "fill", round: "r1", refusal: null, detail: null, ...o });
const bs = (o = {}) => ({ version: 1, strictState: "unverified", phase: "readiness", code: "step-failed", cleanup: "stopped", ...o });
const insp = (o = {}) => ({
  strictState: "unverified", tool: "strict-state-inspect", store: "present", lock: "absent",
  holderPid: null, holderLive: null, stagedRecords: 0, record: { status: "readable", phase: "skeleton", revision: 0, admissions: "open" }, ...o,
});
const allText = (r) => [r.status.headline, r.status.detail, r.status.next, r.note, r.recovery.note ?? ""].join(" ");
const assertCleanReport = (r) => {
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.status) && Object.isFrozen(r.status.actions) && Object.isFrozen(r.recovery));
  assert.equal(r.strictState, "unverified");
  assert.equal(r.note, NO_CLAIM);
  for (const rx of BANNED) assert.doesNotMatch(allText(r), rx);
};

test("C8 checkpoint mode delegates copy, preserves NO_CLAIM, and stays strictly unverified", () => {
  const r = buildSupervisorReport({ checkpoint: ck({ phase: "awaiting-review", stage: "scaffold" }) });
  assertCleanReport(r);
  assert.equal(r.source, "checkpoint");
  assert.equal(r.boundaryInDoubt, false);
  assert.deepEqual([...r.status.actions], ["reopen-decision-page", "launcher-stop"]);
  assert.equal(r.recovery.status, "not-provided");
});

test("C8 bootstrap refusal mode covers closed enums, #517 invariants, and cleanup boundary doubt", () => {
  for (const phase of BOOTSTRAP_PHASES) {
    for (const code of BOOTSTRAP_CODES) {
      for (const cleanup of BOOTSTRAP_CLEANUP) {
        const input = bs({ phase, code, cleanup });
        const allowed =
          (phase !== "preflight" || cleanup === "not-started" || cleanup === "unproven") &&
          (cleanup !== "not-started" || phase === "preflight" || phase === "directories") &&
          (code !== "store-outcome-unknown" || STORE_MUTATION_PHASES.includes(phase)) &&
          (phase !== "stop" || cleanup === "unproven" || (code === "store-outcome-unknown" && cleanup === "retained"));
        assert.equal(Boolean(parseBootstrapRefusal(input)), allowed, `${phase}/${code}/${cleanup}`);
        const out = buildSupervisorReport({ bootstrap: input });
        assertCleanReport(out);
        if (!allowed) {
          assert.equal(out.source, "unreadable");
          assert.equal(out.boundaryInDoubt, true);
          assert.deepEqual([...out.status.actions], ["launcher-stop"]);
          continue;
        }
        assert.equal(out.source, "bootstrap");
        assert.notEqual(out.status.phase, "ended");
        assert.equal(out.boundaryInDoubt, cleanup === "unproven");
        assert.deepEqual([...out.status.actions], cleanup === "unproven" ? ["launcher-stop"] : []);
        if (code === "store-outcome-unknown") {
          assert.match(out.status.detail, /may or may not have completed/);
          assert.doesNotMatch(out.status.detail, /nothing was stored/i);
        }
      }
    }
  }
  let touched = false;
  const trap = () => { touched = true; throw new Error("proxy trap"); };
  const badBs = [
    bs({ strictState: "active" }), bs({ version: 2 }), bs({ extra: 1 }), bs({ phase: "unknown-phase" }),
    bs({ code: "bogus" }), bs({ cleanup: "clean" }), Object.assign(Object.create({ extra: 1 }), bs()), [], null,
    new Proxy(bs(), { getPrototypeOf: trap }),
  ];
  for (const bad of badBs) {
    assert.equal(parseBootstrapRefusal(bad), null);
    const out = buildSupervisorReport({ bootstrap: bad });
    assertCleanReport(out);
    assert.equal(out.source, "unreadable");
    assert.equal(out.boundaryInDoubt, true);
  }
  assert.equal(parseStateInspect(new Proxy(insp(), { getPrototypeOf: trap })).status, "unreadable");
  assert.equal(buildSupervisorReport(new Proxy({ bootstrap: bs() }, { getPrototypeOf: trap })).source, "unreadable");
  assert.equal(touched, false);
});

test("C8 collapses missing, conflicting, extra-key, or prototype-tampered observations fail-closed", () => {
  for (const badObs of [
    null, undefined, [], "bad", {}, { checkpoint: ck(), bootstrap: bs() },
    { checkpoint: ck(), strictState: "active" }, { bootstrap: bs(), boundaryInDoubt: false },
    { checkpoint: { ...ck(), extra: true } }, Object.assign(Object.create({ strictState: "active" }), { bootstrap: bs() }),
  ]) {
    const out = buildSupervisorReport(badObs);
    assertCleanReport(out);
    assert.equal(out.source, "unreadable");
    assert.equal(out.boundaryInDoubt, true);
    assert.deepEqual([...out.status.actions], ["launcher-stop"]);
  }
});

test("C8 integrates read-only stateInspect snapshots, enforces boundary doubt, and strips restart", () => {
  const absent = buildSupervisorReport({ checkpoint: ck(), stateInspect: { strictState: "unverified", tool: "strict-state-inspect", store: "absent" } });
  assertCleanReport(absent);
  assert.equal(absent.recovery.status, "absent");
  assert.equal(absent.boundaryInDoubt, false);

  for (const lock of RECOVERY_LOCK_STATES) {
    const holderLive = lock === "held" ? true : lock === "abandoned" ? false : null;
    const holderPid = lock === "held" || lock === "abandoned" ? 4242 : null;
    const snap = insp({ lock, holderLive, holderPid, stagedRecords: 2 });
    const out = buildSupervisorReport({ checkpoint: ck({ phase: "refused", refusal: "drift", detail: { kind: "exterior", path: "a.js", line: 2 } }), stateInspect: snap });
    assertCleanReport(out);
    assert.equal(out.recovery.lock, lock);
    assert.equal(out.recovery.stagedRecords, 2);
    if (lock === "abandoned") {
      assert.equal(out.recovery.note, ABANDONED_LOCK_NOTE);
      const stillDoubt = buildSupervisorReport({ checkpoint: ck({ phase: "refused", refusal: "teardown-unproven" }), stateInspect: snap });
      assert.equal(stillDoubt.boundaryInDoubt, true);
    }
    if (lock === "held" || lock === "unknown") {
      assert.equal(out.boundaryInDoubt, true);
      assert.ok(!out.status.actions.includes("restart-from-approved"));
      assert.ok(out.status.actions.includes("launcher-stop"));
    } else {
      assert.equal(out.boundaryInDoubt, false);
      assert.ok(out.status.actions.includes("restart-from-approved"));
    }
  }

  for (const badSnap of [
    { strictState: "unverified", tool: "strict-state-inspect", refused: "state-directory-not-private" },
    insp({ lock: "held", holderLive: false }),
    insp({ record: { status: "unreadable" } }),
    insp({ secretCode: "1234-5678" }),
    { strictState: "active", tool: "strict-state-inspect", store: "absent" },
  ]) {
    const parsed = parseStateInspect(badSnap);
    assert.equal(parsed.boundaryInDoubt, true);
    const out = buildSupervisorReport({
      checkpoint: ck({ phase: "refused", refusal: "drift", detail: { kind: "exterior", path: "a.js", line: 2 } }),
      stateInspect: badSnap,
    });
    assertCleanReport(out);
    assert.equal(out.boundaryInDoubt, true);
    assert.ok(!out.status.actions.includes("restart-from-approved"));
    assert.ok(out.status.actions.includes("launcher-stop"));
  }
});

test("C8 stays standalone and out of bin/skel.mjs and all other lib/bin files", () => {
  for (const dir of ["lib", "bin"]) {
    for (const f of fs.readdirSync(path.join(HERE, "..", dir))) {
      if (dir === "bin" || f !== "strict-supervisor-report.mjs") {
        assert.doesNotMatch(fs.readFileSync(path.join(HERE, "..", dir, f), "utf8"), /strict-supervisor-report/, `${dir}/${f}`);
      }
    }
  }
  const skel = fs.readFileSync(path.join(HERE, "..", "bin", "skel.mjs"), "utf8");
  const mod = fs.readFileSync(path.join(HERE, "..", "lib", "strict-supervisor-report.mjs"), "utf8");
  assert.doesNotMatch(skel, /strict-supervisor-report|strict-checkpoint-status/);
  assert.doesNotMatch(mod, /node:fs|node:child_process|test\/live|human-authority/);
});
