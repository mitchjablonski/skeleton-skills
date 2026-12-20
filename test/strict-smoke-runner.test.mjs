// Fast unit tests for the opt-in strict smoke runner (sts-pue1).
// Mutation runs themselves live in test/strict-smoke-runner.mjs (opt-in only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverOfflineTests } from "./run-offline.mjs";
import { STRICT_MUTANTS, runContractChecks, runMutantSmoke } from "./strict-smoke-runner.mjs";

const REPO = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const RUNNER = path.join(REPO, "test", "strict-smoke-runner.mjs");

function makeSyntheticRepo(t, { libSrc, testSrc }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-unit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "lib", "guard.mjs"), libSrc, "utf8");
  fs.writeFileSync(path.join(dir, "test", "guard.test.mjs"), testSrc, "utf8");
  return dir;
}

test("strict contract-drift checks pass against the real repository", async () => {
  const report = await runContractChecks(REPO);
  assert.equal(report.strictState, "unverified");
  assert.equal(report.total, 6);
  assert.equal(report.failed, 0, JSON.stringify(report.checks.filter((c) => !c.ok), null, 2));
  assert.equal(report.ok, true);
});

test("offline test runner excludes strict-smoke-runner.mjs and includes its unit test", () => {
  const discovered = discoverOfflineTests(REPO);
  assert.equal(discovered.includes("test/strict-smoke-runner.mjs"), false);
  assert.equal(discovered.includes("test/strict-smoke-runner.test.mjs"), true);
});

test("runMutantSmoke reports killed, survived, baseline-failed, and drift accurately without touching source", (t) => {
  const libSrc = "export function allow(ok) { return ok === true; }\n";
  const testSrc = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { allow } from "../lib/guard.mjs";',
    'test("requires literal true", () => { assert.equal(allow(true), true); assert.equal(allow(1), false); });',
    "",
  ].join("\n");
  const repo = makeSyntheticRepo(t, { libSrc, testSrc });

  // 1. Killed mutant leaves source repo untouched.
  const killed = runMutantSmoke(repo, {
    mutants: [{
      id: "m-kill",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "ok === true",
      replacement: "Boolean(ok)",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(killed.strictState, "unverified");
  assert.equal(killed.ok, true);
  assert.equal(killed.killed, 1);
  assert.equal(killed.survived, 0);
  assert.equal(fs.readFileSync(path.join(repo, "lib", "guard.mjs"), "utf8"), libSrc);

  // 2. Survived mutant fails overall.
  const survived = runMutantSmoke(repo, {
    mutants: [{
      id: "m-survive",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "ok === true",
      replacement: "ok === true /* no-op */",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(survived.ok, false);
  assert.equal(survived.killed, 0);
  assert.equal(survived.survived, 1);

  // 3. Drifted pattern (0 matches) fails cleanly without running mutation.
  const driftZero = runMutantSmoke(repo, {
    mutants: [{
      id: "m-drift-0",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "does-not-exist",
      replacement: "x",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(driftZero.ok, false);
  assert.equal(driftZero.drift, 1);

  // 4. Drifted pattern (2 matches when 1 expected) fails cleanly.
  const driftTwo = runMutantSmoke(repo, {
    mutants: [{
      id: "m-drift-2",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "ok",
      replacement: "v",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(driftTwo.ok, false);
  assert.equal(driftTwo.drift, 1);

  // 5. Failing baseline never reports a false mutant kill.
  const brokenRepo = makeSyntheticRepo(t, {
    libSrc,
    testSrc: 'import { test } from "node:test"; import assert from "node:assert/strict"; test("broken", () => assert.fail("boom"));\n',
  });
  const baseFail = runMutantSmoke(brokenRepo, {
    mutants: [{
      id: "m-base-fail",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "ok === true",
      replacement: "false",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(baseFail.ok, false);
  assert.equal(baseFail.baselineFailed, 1);
  assert.equal(baseFail.killed, 0);
});

test("CLI supports --list --json, --contracts --json, and rejects unknown groups", () => {
  const listed = spawnSync(process.execPath, [RUNNER, "--list", "--json"], { cwd: REPO, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const parsedList = JSON.parse(listed.stdout);
  assert.equal(parsedList.strictState, "unverified");
  assert.equal(parsedList.mutants.length, STRICT_MUTANTS.length);

  const contracts = spawnSync(process.execPath, [RUNNER, "--contracts", "--json"], { cwd: REPO, encoding: "utf8" });
  assert.equal(contracts.status, 0, contracts.stderr);
  const parsedContracts = JSON.parse(contracts.stdout);
  assert.equal(parsedContracts.strictState, "unverified");
  assert.equal(parsedContracts.ok, true);
  assert.equal(parsedContracts.contracts.total, 6);

  const badGroup = spawnSync(process.execPath, [RUNNER, "--group", "nope"], { cwd: REPO, encoding: "utf8" });
  assert.equal(badGroup.status, 2);
  assert.match(badGroup.stderr, /unknown group/);
});
