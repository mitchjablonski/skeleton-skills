// #78/C8: offline unit controls for lib/strict-supervisor-report.mjs (standalone; strictState stays unverified).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore } from "../lib/strict-capture-store.mjs";
import { NO_CLAIM } from "../lib/strict-checkpoint-status.mjs";
import { createHumanAuthorityStore } from "../lib/strict-human-authority-store.mjs";
import { HUMAN_AUTHORITY_POLICY } from "../lib/strict-human-authority.mjs";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import {
  ABANDONED_LOCK_NOTE, AUTHORITY_ADMISSIONS, AUTHORITY_PHASES, BOOTSTRAP_CLEANUP, BOOTSTRAP_CODES, BOOTSTRAP_PHASES,
  RECOVERY_LOCK_STATES, STATE_INSPECT_REFUSALS, STORE_MUTATION_PHASES, STORE_OUTCOME_PHASES,
  buildSupervisorReport, parseBootstrapRefusal, parseStateInspect,
} from "../lib/strict-supervisor-report.mjs";
import { inspectStateDirectory } from "./live/strict-state-inspect.mjs";
import { isExt4 } from "./ext4-store-root.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const linux = process.platform === "linux";
const ext4Parent = linux ? ["/tmp", "/var/tmp"].find(isExt4) : undefined;
const linuxExt4 = { skip: !linux ? "linux only" : ext4Parent ? false : "no ext4 root on /tmp or /var/tmp" };
const BANNED = [/\bcontained\b/i, /\bsafe(ly)?\b/i, /\bsecure/i, /guarantee/i, /\bactive\b/i, /\bdelivered\b/i,
  /session stays stopped/i, /no (session )?process is running/i];
const ck = (o = {}) => ({ version: 1, phase: "running", stage: "fill", round: "r1", refusal: null, detail: null, ...o });
const bs = (o = {}) => ({ version: 1, strictState: "unverified", phase: "readiness", code: "step-failed", cleanup: "stopped", ...o });
const insp = (o = {}) => ({
  strictState: "unverified", tool: "strict-state-inspect", store: "present", lock: "absent",
  holderPid: null, holderLive: null, stagedRecords: 0, record: { status: "readable", phase: "skeleton", revision: 0, admissions: "live" }, ...o,
});
const allText = (r) => [r.status.headline, r.status.detail, r.status.next, r.status.pageNext, r.note, r.recovery.note ?? ""].join(" ");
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
  const EXPECTED_STORE_MUTATION_PHASES = ["history", "authority", "agent", "stop", "restart"];
  assert.deepEqual([...STORE_MUTATION_PHASES], EXPECTED_STORE_MUTATION_PHASES);
  assert.deepEqual([...STORE_OUTCOME_PHASES], ["history", "authority", "readiness", "listener", "browser", "agent", "stop", "restart"]);
  for (const phase of BOOTSTRAP_PHASES) {
    for (const code of BOOTSTRAP_CODES) {
      for (const cleanup of BOOTSTRAP_CLEANUP) {
        const input = bs({ phase, code, cleanup });
        const allowed =
          (phase !== "preflight" || cleanup === "not-started" || cleanup === "unproven") &&
          (cleanup !== "not-started" || phase === "preflight" || phase === "directories") &&
          (code !== "store-outcome-unknown" || STORE_OUTCOME_PHASES.includes(phase)) &&
          (code !== "store-outcome-unknown" || !["readiness", "listener", "browser", "agent"].includes(phase) || cleanup !== "stopped") &&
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
          assert.doesNotMatch(out.status.detail, /nothing was stored|request identity is kept/i);
          assert.match(out.status.next, /verify shutdown/i);
        }
      }
    }
  }
  assert.ok(parseBootstrapRefusal(bs({ phase: "restart", code: "store-outcome-unknown", cleanup: "stopped" })));
  assert.equal(parseBootstrapRefusal(bs({ phase: "browser", code: "store-outcome-unknown", cleanup: "stopped" })), null);
  let touched = false;
  const trap = () => { touched = true; throw new Error("proxy trap"); };
  const revObj = () => { const r = Proxy.revocable({ strictState: "unverified" }, {}); r.revoke(); return r.proxy; };
  const badBs = [
    bs({ strictState: "active" }), bs({ version: 2 }), bs({ extra: 1 }), bs({ phase: "unknown-phase" }),
    bs({ code: "bogus" }), bs({ cleanup: "clean" }), Object.assign(Object.create({ extra: 1 }), bs()), [], null,
    new Proxy(bs(), { getPrototypeOf: trap }), revObj(),
  ];
  for (const bad of badBs) {
    assert.equal(parseBootstrapRefusal(bad), null);
    const out = buildSupervisorReport({ bootstrap: bad });
    assertCleanReport(out);
    assert.equal(out.source, "unreadable");
    assert.equal(out.boundaryInDoubt, true);
  }
  for (const p of [new Proxy(insp(), { getPrototypeOf: trap }), revObj()]) {
    assert.equal(parseStateInspect(p).status, "unreadable");
    assert.equal(parseStateInspect(p).boundaryInDoubt, true);
  }
  for (const o of [
    new Proxy({ bootstrap: bs() }, { getPrototypeOf: trap }),
    revObj(),
    { checkpoint: new Proxy(ck(), { getPrototypeOf: trap }) },
    { checkpoint: revObj() },
    { checkpoint: ck({ phase: "refused", refusal: "drift", detail: new Proxy({ kind: "exterior", path: "a.js", line: 1 }, { getPrototypeOf: trap }) }) },
    { checkpoint: ck({ phase: "refused", refusal: "drift", detail: revObj() }) },
    { checkpoint: ck(), stateInspect: revObj() },
  ]) {
    const out = buildSupervisorReport(o);
    assertCleanReport(out);
    assert.equal(out.boundaryInDoubt, true);
    assert.ok(out.status.actions.includes("launcher-stop"));
  }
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
  try {
    Object.defineProperty(Object.prototype, "stateInspect", {
      value: { strictState: "unverified", tool: "strict-state-inspect", refused: STATE_INSPECT_REFUSALS[0] },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, "bootstrap", {
      value: bs(),
      configurable: true,
      writable: true,
    });
    const cleanProtoOut = buildSupervisorReport({ checkpoint: ck({ phase: "awaiting-review", stage: "scaffold" }) });
    assertCleanReport(cleanProtoOut);
    assert.equal(cleanProtoOut.source, "checkpoint");
    assert.equal(cleanProtoOut.recovery.status, "not-provided");
    assert.equal(cleanProtoOut.boundaryInDoubt, false);
  } finally {
    delete Object.prototype.stateInspect;
    delete Object.prototype.bootstrap;
  }
});

test("C8 integrates read-only stateInspect snapshots, enforces boundary doubt, and suppresses conflicting restart copy", () => {
  const driftCk = ck({ phase: "refused", refusal: "drift", detail: { kind: "exterior", path: "a.js", line: 2 } });
  const noRestartCopy = (r) => {
    assertCleanReport(r);
    assert.equal(r.status.tone, "refused");
    assert.ok(!r.status.actions.includes("restart-from-approved"));
    assert.ok(r.status.actions.includes("launcher-stop"));
    for (const field of [r.status.headline, r.status.detail, r.status.next, r.status.pageNext]) {
      assert.doesNotMatch(field, /restart/i);
    }
  };

  const absentStore = buildSupervisorReport({ checkpoint: driftCk, stateInspect: { strictState: "unverified", tool: "strict-state-inspect", store: "absent" } });
  noRestartCopy(absentStore);
  assert.equal(absentStore.recovery.status, "absent");
  assert.equal(absentStore.boundaryInDoubt, false);

  for (const phase of AUTHORITY_PHASES) {
    for (const admissions of AUTHORITY_ADMISSIONS) {
      const clean = buildSupervisorReport({
        checkpoint: driftCk,
        stateInspect: insp({ lock: "absent", holderPid: null, holderLive: null, stagedRecords: 0, record: { status: "readable", phase, revision: 1, admissions } }),
      });
      assertCleanReport(clean);
      assert.equal(clean.boundaryInDoubt, false);
      assert.equal(clean.recovery.needsOutsideRecovery, false);
      assert.ok(clean.status.actions.includes("restart-from-approved"));
    }
  }

  for (const lock of RECOVERY_LOCK_STATES) {
    const holderLive = lock === "held" ? true : lock === "abandoned" ? false : null;
    const holderPid = lock === "held" || lock === "abandoned" ? 4242 : null;
    const snap = insp({ lock, holderLive, holderPid, stagedRecords: 2 });
    const out = buildSupervisorReport({ checkpoint: driftCk, stateInspect: snap });
    noRestartCopy(out);
    assert.equal(out.recovery.lock, lock);
    assert.equal(out.recovery.stagedRecords, 2);
    assert.equal(out.recovery.needsOutsideRecovery, true);
    if (lock === "abandoned") {
      assert.equal(out.recovery.note, ABANDONED_LOCK_NOTE);
      assert.equal(out.boundaryInDoubt, true);
      assert.match(out.status.detail, /does not prove every session process stopped/);
      const stillDoubt = buildSupervisorReport({ checkpoint: ck({ phase: "refused", refusal: "teardown-unproven" }), stateInspect: snap });
      assert.equal(stillDoubt.boundaryInDoubt, true);
    } else if (lock === "held" || lock === "unknown") {
      assert.equal(out.boundaryInDoubt, true);
      assert.match(out.status.next, /verify shutdown/i);
    } else {
      assert.equal(out.boundaryInDoubt, false);
    }
  }

  const absentRec = buildSupervisorReport({ checkpoint: driftCk, stateInspect: insp({ record: { status: "absent" } }) });
  noRestartCopy(absentRec);
  assert.equal(absentRec.recovery.needsOutsideRecovery, true);

  for (const refused of STATE_INSPECT_REFUSALS) {
    const snap = { strictState: "unverified", tool: "strict-state-inspect", refused };
    const parsed = parseStateInspect(snap);
    assert.equal(parsed.status, "refused", refused);
    assert.equal(parsed.refused, refused);
    assert.equal(parsed.boundaryInDoubt, true);
    assert.equal(parsed.needsOutsideRecovery, true);
    const out = buildSupervisorReport({ checkpoint: driftCk, stateInspect: snap });
    noRestartCopy(out);
    assert.equal(out.boundaryInDoubt, true);
  }

  for (const badSnap of [
    { strictState: "unverified", tool: "strict-state-inspect", refused: "invented-refusal" },
    insp({ record: { status: "readable", phase: "skeleton", revision: 0, admissions: "open" } }),
    insp({ record: { status: "readable", phase: "skeleton", revision: 0, admissions: "closed" } }),
    insp({ record: { status: "readable", phase: "invented", revision: 0, admissions: "live" } }),
    insp({ lock: "absent", holderPid: 42 }),
    insp({ lock: "held", holderLive: false }),
    insp({ secretCode: "1234-5678" }),
    { strictState: "active", tool: "strict-state-inspect", store: "absent" },
  ]) {
    const parsed = parseStateInspect(badSnap);
    assert.equal(parsed.status, "unreadable");
    assert.equal(parsed.boundaryInDoubt, true);
    assert.equal(parsed.needsOutsideRecovery, true);
    const out = buildSupervisorReport({ checkpoint: driftCk, stateInspect: badSnap });
    noRestartCopy(out);
    assert.equal(out.boundaryInDoubt, true);
  }

  const unreadableRecSnap = insp({ record: { status: "unreadable" } });
  const parsedUnreadableRec = parseStateInspect(unreadableRecSnap);
  assert.equal(parsedUnreadableRec.status, "present");
  assert.equal(parsedUnreadableRec.record.status, "unreadable");
  assert.equal(parsedUnreadableRec.boundaryInDoubt, true);
  assert.equal(parsedUnreadableRec.needsOutsideRecovery, true);
  const outUnreadableRec = buildSupervisorReport({ checkpoint: driftCk, stateInspect: unreadableRecSnap });
  noRestartCopy(outUnreadableRec);
  assert.equal(outUnreadableRec.boundaryInDoubt, true);
});

test("C8 consumes real inspectStateDirectory() outputs from live ext4 stores", linuxExt4, (t) => {
  const suffix = "t_" + [...randomBytes(6)].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
  const state = `${ext4Parent}/skel-wslg-state-${suffix}`;
  fs.mkdirSync(state, { mode: 0o700 });
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));

  const work = path.join(state, "candidate");
  fs.mkdirSync(work, { mode: 0o700 });
  fs.writeFileSync(path.join(work, "file"), "// SKEL[1] body\nreturn 1;\n// /SKEL[1]\n");
  const fd = fs.openSync(work, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  t.after(() => fs.closeSync(fd));
  const capture = () => captureStrictManifest(fd, [{ path: "file", mode: "fenced" }]);
  const observed = capture();
  const history = path.join(state, "history");
  const capturesDir = path.join(history, "captures");
  const authorityDir = path.join(history, "authority");
  fs.mkdirSync(history, { mode: 0o700 });
  const captures = createCaptureStore(capturesDir);
  captures.put(observed);
  const initial = {
    protocolVersion: 2, projectId: "p", sessionId: "s", reviewRoundId: "round", phase: "skeleton", revision: 0,
    reviewVersion: observed.shapeVersion, captureVersion: observed.captureVersion, approvedVersion: null, approvedCaptureVersion: null,
  };
  const authority = createHumanAuthorityStore(authorityDir, {
    state: initial,
    policy: { policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10 },
  }, {
    captureStore: captures, observeUnderLock: capture,
    clock: () => "2026-12-12T12:00:00.000Z", keyBytes: () => Buffer.alloc(32, 7), epochId: () => "epoch", roundId: () => "next",
  });
  const record = JSON.parse(fs.readFileSync(path.join(authorityDir, "human-authority.json"), "utf8"));
  const code = deriveHumanCode(record.authority.state, "approve", Buffer.from(record.epochs.at(-1).keyHex, "hex"));
  const driftCk = ck({ phase: "refused", refusal: "drift", detail: { kind: "exterior", path: "a.js", line: 2 } });

  const s0 = inspectStateDirectory(state);
  const p0 = parseStateInspect(s0);
  assert.equal(p0.status, "present");
  assert.deepEqual(p0.record, { status: "readable", phase: "skeleton", revision: 0, admissions: "live" });
  assert.equal(p0.boundaryInDoubt, false);

  assert.equal(authority.verifyAndCommit({ action: "approve", code, requestId: "r-1" }).kind, "committed");
  const s1 = inspectStateDirectory(state);
  const r1 = buildSupervisorReport({ checkpoint: driftCk, stateInspect: s1 });
  assertCleanReport(r1);
  assert.deepEqual(r1.recovery.record, { status: "readable", phase: "fill", revision: 1, admissions: "live" });
  assert.equal(r1.boundaryInDoubt, false);
  assert.ok(r1.status.actions.includes("restart-from-approved"));

  const lockDir = path.join(authorityDir, ".authority-lock");
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const startTime = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ")[1].split(" ")[19];
  fs.writeFileSync(path.join(lockDir, "holder.json"), JSON.stringify({ pid: process.pid, bootId, startTime }) + "\n", { mode: 0o600 });
  const heldReport = buildSupervisorReport({ checkpoint: driftCk, stateInspect: inspectStateDirectory(state) });
  assertCleanReport(heldReport);
  assert.equal(heldReport.boundaryInDoubt, true);
  assert.ok(!heldReport.status.actions.includes("restart-from-approved"));
  assert.doesNotMatch(heldReport.status.next, /restart/i);

  fs.writeFileSync(path.join(lockDir, "holder.json"), JSON.stringify({ pid: process.pid, bootId, startTime: "0" }) + "\n", { mode: 0o600 });
  const abandReport = buildSupervisorReport({ checkpoint: driftCk, stateInspect: inspectStateDirectory(state) });
  assertCleanReport(abandReport);
  assert.equal(abandReport.recovery.lock, "abandoned");
  assert.equal(abandReport.recovery.needsOutsideRecovery, true);
  assert.equal(abandReport.boundaryInDoubt, true);
  assert.ok(!abandReport.status.actions.includes("restart-from-approved"));
  assert.doesNotMatch(abandReport.status.next, /restart/i);

  fs.rmSync(lockDir, { recursive: true, force: true });
  fs.unlinkSync(path.join(authorityDir, "human-authority.json"));
  const noRec = buildSupervisorReport({ checkpoint: driftCk, stateInspect: inspectStateDirectory(state) });
  assertCleanReport(noRec);
  assert.equal(noRec.recovery.record.status, "absent");
  assert.equal(noRec.recovery.needsOutsideRecovery, true);
  assert.ok(!noRec.status.actions.includes("restart-from-approved"));
  assert.doesNotMatch(noRec.status.next, /restart/i);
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
