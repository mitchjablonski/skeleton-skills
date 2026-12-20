// #75/#78: offline contract-drift test pinning docs/strict-launcher-phase-checklist.md
// against lib/strict-bootstrap-plan.py, lib/strict-bootstrap-status.mjs, and
// lib/strict-supervisor-report.mjs. Runs offline only; strict remains unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { CONTROL_TAB } from "../lib/strict-decision-codes.mjs";
import { parseBootstrapRefusal, renderBootstrapRefusal } from "../lib/strict-bootstrap-status.mjs";
import {
  ABANDONED_LOCK_NOTE,
  BOOTSTRAP_CLEANUP,
  BOOTSTRAP_CODES,
  BOOTSTRAP_PHASES,
  STORE_MUTATION_PHASES, STORE_OUTCOME_PHASES,
  buildSupervisorReport,
} from "../lib/strict-supervisor-report.mjs";

const docUrl = new URL("../docs/strict-launcher-phase-checklist.md", import.meta.url);
const doc = fs.readFileSync(docUrl, "utf8");

function parseSectionTable(heading) {
  const start = doc.indexOf(heading);
  assert.ok(start >= 0, `missing section heading: ${heading}`);
  const afterHeading = doc.slice(start + heading.length);
  const nextHeading = afterHeading.search(/^## /m);
  const body = nextHeading >= 0 ? afterHeading.slice(0, nextHeading) : afterHeading;
  const lines = body.split(/\r?\n/).filter((line) => /^\|/.test(line));
  assert.ok(lines.length >= 3, `missing markdown table under ${heading}`);
  assert.match(lines[1], /^\|(?:\s*-+\s*\|)+\s*$/, `missing separator row under ${heading}`);
  return lines.slice(2).map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

function unquote(cell) {
  const m = /^`([^`]+)`$/.exec(cell);
  assert.ok(m, `expected backticked verbatim cell, got: ${cell}`);
  return m[1];
}

function loadPythonContract() {
  const script = [
    "import json, runpy",
    'm = runpy.run_path("lib/strict-bootstrap-plan.py")',
    'print(json.dumps({"phases": list(m["PHASES"]), "codes": list(m["_CODES"]), "store": list(m["_STORE_PHASES"]), "storeOutcome": list(m["_STORE_OUTCOME_PHASES"]), '
      + '"fbStop": m["render_host_fallback"]("stop"), "fbPre": m["render_host_fallback"]("preflight"), '
      + '"fbUnk": m["render_host_fallback"]("bogus")}))',
  ].join("; ");
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", script], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    env: {},
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("Section 1 phase table matches JS BOOTSTRAP_PHASES, STORE_MUTATION_PHASES, CONTROL_TAB, and renderBootstrapRefusal", () => {
  const rows = parseSectionTable("## 1. Launcher phases in order");
  assert.equal(rows.length, BOOTSTRAP_PHASES.length);
  assert.deepEqual(rows.map((r) => unquote(r[0])), BOOTSTRAP_PHASES);

  const storeSet = new Set(STORE_MUTATION_PHASES);
  const rowByPhase = new Map();
  for (const row of rows) {
    const phase = unquote(row[0]);
    const phrase = unquote(row[1]);
    const storeCol = row[2];
    rowByPhase.set(phase, row);
    assert.ok(storeCol === "yes" || storeCol === "no", `${phase}: invalid store column ${storeCol}`);
    assert.equal(storeCol === "yes", storeSet.has(phase), `${phase}: store mutation mismatch`);

    const rendered = renderBootstrapRefusal({
      version: 1,
      strictState: "unverified",
      phase,
      code: "step-failed",
      cleanup: "unproven",
    });
    assert.ok(rendered.startsWith(`The launcher could not finish ${phrase}.`), `${phase}: copy phrase drift`);
  }
  assert.ok(rowByPhase.get("console")[3].includes(CONTROL_TAB), "console row must use CONTROL_TAB wording");
  assert.doesNotMatch(rowByPhase.get("readiness")[3], /challenge/i);
  assert.match(rowByPhase.get("agent")[3], /fresh console challenge/i);
  assert.match(rowByPhase.get("stop")[3], /stop_outcome_unknown\(\)/);
  assert.match(rowByPhase.get("stop")[3], /always reports `unproven`/);
});

test("Section 2 refusal codes match JS BOOTSTRAP_CODES, renderBootstrapRefusal reasons, and buildSupervisorReport headlines", () => {
  const rows = parseSectionTable("## 2. Refusal codes and host-only copy");
  assert.deepEqual(rows.map((r) => unquote(r[0])), BOOTSTRAP_CODES);

  for (const row of rows) {
    const code = unquote(row[0]);
    const reason = unquote(row[1]);
    const headline = unquote(row[2]);
    const phase = code === "store-outcome-unknown" ? "restart" : "preflight";
    const cleanup = phase === "preflight" ? "not-started" : "retained";
    const report = { version: 1, strictState: "unverified", phase, code, cleanup };
    assert.ok(parseBootstrapRefusal(report), `${code}: fixture tuple rejected`);

    const lines = renderBootstrapRefusal(report).split("\n");
    assert.ok(lines[0].endsWith(` ${reason}`), `${code}: reason sentence drift`);
    assert.equal(buildSupervisorReport({ bootstrap: report }).status.headline, headline, `${code}: supervisor headline drift`);

    if (code === "store-outcome-unknown") {
      const listedPhases = [...row[3].matchAll(/`([a-z]+)`/g)].map((m) => m[1]);
      assert.deepEqual(listedPhases, STORE_OUTCOME_PHASES);
    } else {
      assert.equal(row[3], "all 11 phases");
      if (code === "prerequisite-unavailable" || code === "evidence-invalid") {
        assert.match(row[4], /cleanup state first/i);
      }
    }
  }
});

test("Section 3 cleanup states, Allowed phases, unreadable copy, and recovery notes match parser rules", () => {
  const rows = parseSectionTable("## 3. Cleanup states, fallback, and read-only inspection");
  const byCondition = new Map(rows.map((r) => [r[0], r]));

  for (const cleanup of BOOTSTRAP_CLEANUP) {
    const key = `\`${cleanup}\``;
    assert.ok(byCondition.has(key), `missing cleanup row ${key}`);
    const phase = cleanup === "not-started" ? "preflight" : cleanup === "unproven" ? "agent" : "directories";
    const rendered = renderBootstrapRefusal({ version: 1, strictState: "unverified", phase, code: "step-failed", cleanup }).split("\n");
    assert.equal(unquote(byCondition.get(key)[2]), rendered[1], `${cleanup}: copy drift`);
  }

  // Pin Section 3 Allowed phases column against every phase x code x cleanup tuple in parseBootstrapRefusal.
  const expectedByCleanup = {
    "not-started": new Set(["preflight", "directories"]),
    stopped: new Set(BOOTSTRAP_PHASES.filter((p) => p !== "preflight" && p !== "stop")),
    retained: new Set(BOOTSTRAP_PHASES.filter((p) => p !== "preflight")),
    unproven: new Set(BOOTSTRAP_PHASES),
  };
  assert.deepEqual([...byCondition.get("`not-started`")[1].matchAll(/`([a-z-]+)`/g)].map((m) => m[1]), ["preflight", "directories"]);
  assert.equal(byCondition.get("`stopped`")[1], "`directories`–`agent`, `restart`");
  assert.equal(byCondition.get("`retained`")[1], "`directories`–`agent`, `stop` (`store-outcome-unknown` only), `restart`");
  assert.equal(byCondition.get("`unproven`")[1], "all 11 phases");
  assert.equal(byCondition.get("`stop` + `unproven`")[1], "`stop`");

  for (const cleanup of BOOTSTRAP_CLEANUP) {
    for (const phase of BOOTSTRAP_PHASES) {
      for (const code of BOOTSTRAP_CODES) {
        const allowCode = code !== "store-outcome-unknown" || (STORE_OUTCOME_PHASES.includes(phase) && (!["readiness", "listener", "browser", "agent"].includes(phase) || cleanup !== "stopped"));
        const allowStopRetained = !(phase === "stop" && cleanup === "retained" && code !== "store-outcome-unknown");
        const want = expectedByCleanup[cleanup].has(phase) && allowCode && allowStopRetained;
        const parsed = parseBootstrapRefusal({ version: 1, strictState: "unverified", phase, code, cleanup });
        assert.equal(Boolean(parsed), want, `parseBootstrapRefusal(${phase}, ${code}, ${cleanup})`);
      }
    }
  }

  const stopUnproven = renderBootstrapRefusal({ version: 1, strictState: "unverified", phase: "stop", code: "step-failed", cleanup: "unproven" }).split("\n");
  assert.equal(unquote(byCondition.get("`stop` + `unproven`")[2]), stopUnproven[1]);

  const unreadableRow = byCondition.get("`unreadable`");
  const unreadable = renderBootstrapRefusal(null).split("\n");
  assert.equal(unquote(unreadableRow[2]), unreadable[0]);
  assert.match(unreadableRow[1], /\bunverified\b/);
  assert.match(unreadableRow[3], /\bunverified\b/);
  assert.ok(doc.includes(unreadable[2]), "missing bootstrap status disclaimer NOTE");

  const retainedHandling = byCondition.get("`retained`")[3];
  assert.match(retainedHandling, /skel-wslg-state-XXXXXXXX/);
  assert.match(retainedHandling, /path-shape/);
  assert.match(retainedHandling, /storage I\/O error/i);

  const storeUnknown = renderBootstrapRefusal({ version: 1, strictState: "unverified", phase: "stop", code: "store-outcome-unknown", cleanup: "retained" }).split("\n");
  assert.ok(doc.includes(storeUnknown[2]), "missing store-outcome-unknown recovery guidance");
  assert.ok(doc.includes(ABANDONED_LOCK_NOTE), "missing ABANDONED_LOCK_NOTE");

  const fbRow = byCondition.get("Host fallback (`render_host_fallback`)");
  assert.ok(fbRow, "missing Host fallback row");
  assert.deepEqual([...fbRow[3].matchAll(/`([a-z]+)`/g)].map((m) => m[1]), STORE_OUTCOME_PHASES);
});

test(
  "Python lib/strict-bootstrap-plan.py constants and render_host_fallback match JS exports and Section 3 checklist",
  { skip: process.platform !== "linux" },
  () => {
    const py = loadPythonContract();
    assert.deepEqual(py.phases, BOOTSTRAP_PHASES);
    assert.deepEqual(py.store, STORE_MUTATION_PHASES);
    assert.deepEqual(py.storeOutcome, STORE_OUTCOME_PHASES);
    assert.deepEqual(py.codes, BOOTSTRAP_CODES.filter((c) => c !== "store-outcome-unknown"));

    const rows = parseSectionTable("## 3. Cleanup states, fallback, and read-only inspection");
    const byCondition = new Map(rows.map((r) => [r[0], r]));
    const fbRow = byCondition.get("Host fallback (`render_host_fallback`)");
    assert.ok(fbRow, "missing Host fallback row");
    const fbStopLines = py.fbStop.split("\n");
    const fbPreLines = py.fbPre.split("\n");
    const fbUnkLines = py.fbUnk.split("\n");
    assert.ok(fbRow[2].includes(fbPreLines[0].replace("preflight", "<phase>")));
    assert.ok(fbRow[2].includes(fbPreLines[1]));
    assert.ok(fbRow[2].includes(fbPreLines[2]));
    assert.ok(fbRow[3].includes(fbStopLines[3]), "missing store-phase fallback reconciliation line");
    assert.deepEqual([...fbRow[3].matchAll(/`([a-z]+)`/g)].map((m) => m[1]), STORE_OUTCOME_PHASES);
    assert.equal(fbUnkLines[3], fbStopLines[3]);
  },
);

test("cited files exist and checklist enforces no-launcher, unconditional lock, and unverified invariants", () => {
  const cited = [...doc.matchAll(/`((?:lib|docs|test|bin)\/[A-Za-z0-9._/-]+)`/g)].map((m) => m[1]);
  const unique = [...new Set(cited)];
  assert.ok(unique.length >= 10, `expected >= 10 cited repo paths, got ${unique.length}`);
  for (const rel of unique) {
    assert.ok(fs.existsSync(new URL(`../${rel}`, import.meta.url)), `cited file missing: ${rel}`);
  }
  assert.match(doc, /strictState:\s*unverified/);
  assert.match(doc, /no production launcher runs it yet/);
  assert.match(doc, /No fallback \(X18\)/);
  assert.match(doc, /No manual lock or record edits:.*`Do not edit records or remove locks by hand\.`.*never delete or edit.*even after verified shutdown or an abandoned lock/i);
  assert.equal(doc.includes("while any session process may be alive"), false);
  const skel = fs.readFileSync(new URL("../bin/skel.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(skel, /strict-bootstrap-status/);
});
