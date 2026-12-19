// #79: keep docs/strict-verification-matrix.md honest.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  EXCLUDED_OFFLINE_TESTS,
  OFFLINE_TEST_RUNNER_SCRIPT,
  discoverOfflineTests,
  runOfflineTests,
} from "./run-offline.mjs";

const exists = (p) => fs.existsSync(new URL(`../${p}`, import.meta.url));
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const doc = read("docs/strict-verification-matrix.md");
const EXPECTED = [...Array.from({ length: 20 }, (_, i) => `C${i + 1}`), ...Array.from({ length: 18 }, (_, i) => `X${i + 1}`)];
const KINDS = new Set(["unit", "live-fixture", "live-model", "design", "—"]);
const CLAIMS = /\b(profile|verified|contained|containment (?:is )?(?:proven|established)|attested|production[- ]ready|active)\b/i;
const BROWSER_PROBES = [
  "test/live/strict-browser-matrix.mjs",
  "test/live/strict-decision-listener-crosssite.mjs",
  "test/live/strict-browser-firefox.mjs",
];

const rowLines = doc.split(/\r?\n/).filter((l) => /^\|\s*[CX]\d/.test(l));
const rows = rowLines.map((line) => {
  const m = /^\| ([CX]\d+) \|(.*)\|$/.exec(line);
  assert.ok(m, `row line doesn't parse: ${line.slice(0, 60)}`);
  const cols = m[2].split("|").map((c) => c.trim());
  assert.equal(cols.length, 4, `${m[1]} has requirement, evidence, kind and status`);
  return { id: m[1], requirement: cols[0], evidence: cols[1], kind: cols[2], status: cols[3], line };
});

const lastRunsStart = doc.indexOf("## Last runs");
const claudeHeading = doc.indexOf("## Claude-owned rows");
assert.ok(lastRunsStart > 0 && claudeHeading > lastRunsStart, "missing Last runs or Claude-owned rows heading");
const lastRunTableLines = doc.slice(lastRunsStart, claudeHeading).split(/\r?\n/).filter((l) => /^\s*\|/.test(l));
assert.ok(lastRunTableLines.length >= 2, "Last runs table missing header or separator");
assert.match(lastRunTableLines[0], /^\|\s*Probe\s*\|\s*Last run\s*\|\s*Environment\s*\|\s*Result\s*\|$/);
assert.match(lastRunTableLines[1], /^\|\s*---\s*\|\s*---\s*\|\s*---\s*\|\s*---\s*\|$/);
const lastRuns = lastRunTableLines.slice(2).map((line) => {
  const m = /^\| `([^`]+)` \|(.*)\|$/.exec(line);
  assert.ok(m, `Last runs row doesn't parse: ${line.slice(0, 60)}`);
  const cols = m[2].split("|").map((c) => c.trim());
  assert.equal(cols.length, 3, `${m[1]} has lastRun, environment and result`);
  return { probe: m[1], lastRun: cols[0], environment: cols[1], result: cols[2], line };
});
const lastRunProbes = new Set(lastRuns.map((r) => r.probe));

/** Expand `prefixN` and `prefixN–prefixM` / `prefixN-prefixM` ranges into IDs. */
function expandIds(text, prefix) {
  const ids = new Set();
  const re = new RegExp(`\\b${prefix}(\\d+)(?:[–-]${prefix}(\\d+))?\\b`, "g");
  for (const m of text.matchAll(re)) {
    const lo = Number(m[1]), hi = Number(m[2] ?? m[1]);
    assert.ok(lo <= hi, `reversed ${prefix} range "${m[0]}"`);
    for (let n = lo; n <= hi; n++) ids.add(`${prefix}${n}`);
  }
  return ids;
}

/** Return true only for non-runnable helper modules imported by a Last runs probe. */
function isHelperLibrary(probe) {
  if (!exists(probe)) return false;
  const src = read(probe);
  if (src.startsWith("#!/usr/bin/env node") || /\bprocess\.argv\b/.test(src)) return false;
  if (!/^\s*export\s+(?:async\s+)?(?:function|const|class)\b/m.test(src)) return false;
  const base = path.posix.basename(probe);
  return [...lastRunProbes].some((runner) => exists(runner) && read(runner).includes(`./${base}`));
}

test("the row ids are exactly the pinned set, each once", () => {
  assert.deepEqual(rows.map((r) => r.id), EXPECTED);
});

test("Claude rows sit under the Claude heading, Codex rows under the Codex heading", () => {
  const claude = doc.indexOf("## Claude-owned rows"), codex = doc.indexOf("## Codex-owned rows");
  assert.ok(claude > 0 && codex > claude);
  for (const r of rows) {
    const at = doc.indexOf(r.line);
    assert.ok(r.id.startsWith("C") ? at > claude && at < codex : at > codex, r.id);
  }
});

test("every cited file exists", () => {
  const cited = [...doc.matchAll(/`((?:test|lib|docs|skills|scripts)\/[A-Za-z0-9._/-]+)`/g)].map((m) => m[1]);
  assert.ok(cited.length > 30);
  for (const p of new Set(cited)) assert.ok(exists(p), `${p} is cited but missing`);
});

test("kinds are known, no Kind or Status cell claims more than fixture evidence, and evidence-free rows say so", () => {
  for (const r of rows) {
    for (const k of r.kind.split(",").map((s) => s.trim())) assert.ok(KINDS.has(k), `${r.id}: unknown kind "${k}"`);
    assert.doesNotMatch(r.kind, CLAIMS, `${r.id} kind`);
    assert.doesNotMatch(r.status.replace(/\bunverified\b/gi, ""), CLAIMS, `${r.id} status`);
    if (r.kind === "—") assert.match(r.evidence, /^none$/, `${r.id}: no kind means no evidence`);
    if (r.evidence === "none") assert.equal(r.kind, "—", `${r.id}: no evidence means kind —`);
  }
});

test("Last runs probes exist on disk without duplicates", () => {
  assert.ok(lastRuns.length >= 6, `expected at least 6 Last runs rows, got ${lastRuns.length}`);
  const seen = new Set();
  for (const r of lastRuns) {
    assert.ok(r.probe.startsWith("test/live/") && !r.probe.includes(".."),
      `Last runs probe must stay under test/live/: ${r.probe}`);
    assert.ok(!seen.has(r.probe), `duplicate Last runs probe: ${r.probe}`);
    seen.add(r.probe);
    assert.ok(r.lastRun.length > 0 && r.environment.length > 0 && r.result.length > 0,
      `Last runs row ${r.probe} has an empty cell`);
    assert.ok(exists(r.probe), `Last runs probe ${r.probe} is missing on disk`);
  }
});

test("browser row ids cited in the matrix exist in the probe", () => {
  const definedByProbe = new Map(
    BROWSER_PROBES.map((probe) => [
      probe,
      new Set([...read(probe).matchAll(/row\("([BLV]\d+)"/g)].map((m) => m[1])),
    ]),
  );

  for (const r of rows.filter((x) => x.id.startsWith("C"))) {
    for (const m of r.line.matchAll(/`(test\/live\/[^`]+)`\s*\(([^)]+)\)/g)) {
      const [, probe, parens] = m;
      const cited = new Set(["B", "L", "V"].flatMap((p) => [...expandIds(parens, p)]));
      if (cited.size === 0) continue;
      const defined = definedByProbe.get(probe);
      assert.ok(defined, `${r.id}: ${probe} has no row(...) definitions for ${[...cited].join(", ")}`);
      for (const id of cited) assert.ok(defined.has(id), `${r.id}: ${id} is not a row in ${probe}`);
    }
  }

  for (const r of lastRuns) {
    const cited = new Set(["B", "L", "V"].flatMap((p) => [...expandIds(r.result, p)]));
    if (cited.size === 0) continue;
    const defined = definedByProbe.get(r.probe);
    assert.ok(defined, `Last runs: ${r.probe} has no row(...) definitions for ${[...cited].join(", ")}`);
    for (const id of cited) assert.ok(defined.has(id), `Last runs (${r.probe}): ${id} is not a row in ${r.probe}`);
  }

  const allDefined = new Set([...definedByProbe.values()].flatMap((s) => [...s]));
  const allCitedB = expandIds(doc, "B");
  for (const id of ["B1", "B12", "B18", "B20", "B21"]) {
    assert.ok(allCitedB.has(id), `ids after a range are read too (${id})`);
  }
  for (const id of allCitedB) assert.ok(allDefined.has(id), `${id} is cited but not a probe row`);
});

const INVOKED_PROBE_RE = /(?:^|[\s`])(?:(?:\/usr\/bin\/)?python3(?:\s+-[A-Za-z]+)*|node)\s+(test\/live\/[A-Za-z0-9._/-]+\.(?:mjs|py))\b/gm;
function invokedProbes(text) {
  return new Set([...text.matchAll(INVOKED_PROBE_RE)].map((m) => m[1]));
}
// Cited C-row probes that currently lack a recorded run of their own; asserting
// the gap remains open forces removing the entry once a real run is recorded.
const KNOWN_UNRECORDED_RUN_GAPS = new Map([]);
function hasCompanionRun(docPath, probe, runRe) {
  if (!exists(docPath)) return false;
  const text = read(docPath);
  const allInvoked = invokedProbes(text);
  if (!allInvoked.has(probe)) return false;
  if (allInvoked.size === 1 && runRe.test(text)) return true;
  const sections = text.split(/^(?=## )/m);
  return sections.some((sec) => invokedProbes(sec).has(probe) && runRe.test(sec));
}

test("live C rows have a Last runs entry or companion recorded run for every runnable probe", () => {
  const docFiles = fs.readdirSync(new URL("../docs", import.meta.url))
    .filter((f) => f.endsWith(".md") && f !== "strict-verification-matrix.md")
    .map((f) => `docs/${f}`);
  const recordedRunRe = /(?:^(?:#{2,3}|\*\*)\s*(?:Measured|Observed|Recorded|Live\b)|^#{2,3}[^\n]*\b[Rr]un\b[^\n]*\b\d{4}-\d{2}-\d{2}\b|^Observed\b[^\n]*\b\d{4}-\d{2}-\d{2}\b)/m;
  const seenKnownGaps = new Set();

  for (const r of rows.filter((x) => x.id.startsWith("C"))) {
    const kinds = r.kind.split(",").map((s) => s.trim());
    if (!kinds.includes("live-fixture") && !kinds.includes("live-model")) continue;

    const probes = [...r.evidence.matchAll(/`(test\/live\/[^`]+)`/g)].map((m) => m[1]);
    assert.ok(probes.length > 0, `${r.id} has live kind (${r.kind}) but cites no test/live/ probe`);
    const citedDocs = [...r.evidence.matchAll(/`(docs\/[^`]+\.md)`/g)].map((m) => m[1]);

    for (const probe of probes) {
      if (probe.endsWith(".py")) {
        const candidateDocs = [...new Set([...citedDocs, ...docFiles])];
        const hasRecordedRun = candidateDocs.some((d) => hasCompanionRun(d, probe, recordedRunRe));
        const knownGap = KNOWN_UNRECORDED_RUN_GAPS.get(probe);
        if (knownGap) {
          seenKnownGaps.add(probe);
          assert.ok(!hasRecordedRun,
            `${r.id}: ${probe} now has a recorded run; remove it from KNOWN_UNRECORDED_RUN_GAPS (${knownGap.bead} / ${knownGap.doc})`);
        } else {
          assert.ok(hasRecordedRun, `${r.id}: ${probe} has no companion docs/*.md recorded run`);
        }
      } else if (probe.endsWith(".mjs")) {
        if (isHelperLibrary(probe)) continue;
        const hasLastRun = lastRunProbes.has(probe);
        // Require a `Measured` marker here (not `## Last run`, so C9 via docs/strict-skills-agent.md still requires `## Last runs`).
        const hasMeasuredCompanion = citedDocs.some((d) => hasCompanionRun(d, probe, /(?:^##|\*\*)\s*Measured\b/m));
        assert.ok(hasLastRun || hasMeasuredCompanion,
          `${r.id}: ${probe} has neither a Last runs row nor a companion docs/*.md Measured section`);
      } else {
        assert.fail(`${r.id}: unexpected live probe extension in ${probe}`);
      }
    }
  }
  for (const [probe, knownGap] of KNOWN_UNRECORDED_RUN_GAPS) {
    assert.ok(seenKnownGaps.has(probe),
      `${probe} in KNOWN_UNRECORDED_RUN_GAPS (${knownGap.bead}) is no longer cited in live C rows; remove the stale entry`);
  }
});

function assertOfflineRunnerScript(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg?.scripts?.test, OFFLINE_TEST_RUNNER_SCRIPT,
    `package.json scripts.test must equal ${OFFLINE_TEST_RUNNER_SCRIPT}`);
}

function offlineSuiteInventory(root, excluded = EXCLUDED_OFFLINE_TESTS) {
  assertOfflineRunnerScript(root);
  const paths = discoverOfflineTests(root, excluded), counts = new Map();
  for (const p of paths) counts.set(p, (counts.get(p) ?? 0) + 1);
  const excludedSet = new Set(excluded);
  const files = fs.readdirSync(path.join(root, "test"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs")).map((entry) => `test/${entry.name}`).sort();
  const expected = files.filter((p) => !excludedSet.has(p));
  assert.deepEqual(paths, expected);
  assert.equal(counts.size, expected.length);
  return new Set(paths);
}

function assertUnitCitations(evidenceRows, registered) {
  for (const r of evidenceRows.filter((x) => x.kind.split(",").map((s) => s.trim()).includes("unit")))
    for (const m of r.evidence.matchAll(/`(test\/[a-z0-9-]+\.test\.mjs)`/g))
      assert.ok(registered.has(m[1]), `${r.id}: ${m[1]} not in npm test`);
}

test("npm test registers every top-level offline test exactly once", () => {
  offlineSuiteInventory(fileURLToPath(new URL("../", import.meta.url)));
});

test("offline test inventory catches exclusions, non-regular entries, script drift, substring citations and runner behavior", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-suite-inventory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "test"));
  fs.mkdirSync(path.join(root, "test", "live"));
  const paths = ["test/sample.test.mjs", "test/sample.test.mjs-extra.test.mjs"], first = paths[0];
  for (const p of paths) fs.writeFileSync(path.join(root, p), "throw new Error('inventory must not execute tests');\n");
  fs.writeFileSync(path.join(root, "test", "helper.mjs"), "export const unused = 1;\n");
  fs.writeFileSync(path.join(root, "test", "live", "not-offline.test.mjs"), "throw new Error('live test must not run');\n");
  const writePkg = (script = OFFLINE_TEST_RUNNER_SCRIPT) => fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: script } }),
  );
  writePkg();
  assert.deepEqual(discoverOfflineTests(root), paths);
  assert.equal(offlineSuiteInventory(root).size, paths.length);

  writePkg("node --test test/*.test.mjs");
  assert.throws(() => offlineSuiteInventory(root), /package\.json scripts\.test must equal node test\/run-offline\.mjs/);
  writePkg();

  assert.throws(() => discoverOfflineTests(root, [first, first]), new RegExp(`duplicate exclusion: ${first}`));
  assert.throws(() => discoverOfflineTests(root, ["test/stale-not-real.test.mjs"]), /stale exclusion: test\/stale-not-real\.test\.mjs/);
  assert.throws(() => discoverOfflineTests(root, ["test/live/not-offline.test.mjs"]),
    /non-explicit or non-top-level exclusion: test\/live\/not-offline\.test\.mjs/);

  const subset = discoverOfflineTests(root, [first]);
  assert.deepEqual(subset, [paths[1]]);
  const rows = [{ id: "Xtest", kind: "unit", evidence: `\`${first}\`` }];
  assert.throws(() => assertUnitCitations(rows, new Set(subset)), /Xtest: .*not in npm test/);

  const badName = path.join(root, "test", "bad name.test.mjs");
  fs.writeFileSync(badName, "\n");
  assert.throws(() => discoverOfflineTests(root), /invalid offline test filename: test\/bad name\.test\.mjs/);
  fs.rmSync(badName);

  const symPath = path.join(root, "test", "symlink.test.mjs");
  let symCreated = false;
  try {
    fs.symlinkSync(path.join(root, first), symPath);
    symCreated = true;
  } catch {}
  if (symCreated) {
    assert.throws(() => discoverOfflineTests(root), /non-regular offline test entry: test\/symlink\.test\.mjs/);
    fs.rmSync(symPath);
  }

  const execRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skel-suite-exec-"));
  t.after(() => fs.rmSync(execRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(execRoot, "test", "live"), { recursive: true });
  fs.writeFileSync(path.join(execRoot, "test", "pass.test.mjs"),
    "import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('ok', () => fs.writeFileSync('ran.txt', 'ok'));\n");
  fs.writeFileSync(path.join(execRoot, "test", "live", "boom.test.mjs"),
    "throw new Error('live suite must never execute under runOfflineTests');\n");
  assert.equal(runOfflineTests(execRoot, { stdio: "pipe" }), 0);
  assert.equal(fs.readFileSync(path.join(execRoot, "ran.txt"), "utf8"), "ok");

  fs.writeFileSync(path.join(execRoot, "test", "fail.test.mjs"),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('bad', () => assert.fail('boom'));\n");
  assert.notEqual(runOfflineTests(execRoot, { stdio: "pipe" }), 0);
});

test("unit-kind rows cite test files that npm test runs", () => {
  assertUnitCitations(rows, offlineSuiteInventory(fileURLToPath(new URL("../", import.meta.url))));
});
