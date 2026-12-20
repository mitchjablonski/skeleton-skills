// Fast unit tests for the opt-in strict smoke runner (sts-pue1).
// Default `npm test` runs only scope: "default" contract checks (no checks tied to
// exact source text in lib/strict-*.py). Mutation runs live in test/strict-smoke-runner.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverOfflineTests } from "./run-offline.mjs";
import { STRICT_MUTANTS, makeTestEnv, runContractChecks, runMutantSmoke } from "./strict-smoke-runner.mjs";

const REPO = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const RUNNER = path.join(REPO, "test", "strict-smoke-runner.mjs");

function makeSyntheticRepo(t, { libSrc, testSrc, libName = "guard.mjs", testName = "guard.test.mjs" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-unit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "lib", libName), libSrc, "utf8");
  fs.writeFileSync(path.join(dir, "test", testName), testSrc, "utf8");
  return dir;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("default-scoped contract checks pass against the real repository", async () => {
  const report = await runContractChecks(REPO, { scope: "default" });
  assert.equal(report.strictState, "unverified");
  assert.equal(report.scope, "default");
  assert.equal(report.total, 2);
  assert.equal(report.failed, 0, JSON.stringify(report.checks.filter((c) => !c.ok), null, 2));
  assert.equal(report.ok, true);
});

test("offline test runner excludes strict-smoke-runner.mjs and includes its unit test", () => {
  const discovered = discoverOfflineTests(REPO);
  assert.equal(discovered.includes("test/strict-smoke-runner.mjs"), false);
  assert.equal(discovered.includes("test/strict-smoke-runner.test.mjs"), true);
});

test("runMutantSmoke reports killed (with failing test name), survived, baseline-failed, baseline-skipped, and drift accurately", async (t) => {
  const libSrc = "export function allow(ok) { return ok === true; }\n";
  const testSrc = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { allow } from "../lib/guard.mjs";',
    'test("requires literal true", () => { assert.equal(allow(true), true); assert.equal(allow(1), false); });',
    "",
  ].join("\n");
  const repo = makeSyntheticRepo(t, { libSrc, testSrc });

  // 1. Killed mutant names the failing assertion test and leaves source repo untouched.
  const killed = await runMutantSmoke(repo, {
    handleSignals: false,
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
  assert.equal(killed.errors, 0);
  assert.deepEqual(killed.results[0].failedTests, ["requires literal true"]);
  assert.equal(fs.readFileSync(path.join(repo, "lib", "guard.mjs"), "utf8"), libSrc);

  // 2. Survived mutant fails overall.
  const survived = await runMutantSmoke(repo, {
    handleSignals: false,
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

  // 3. Drifted pattern (0 matches) fails cleanly and hints to update STRICT_MUTANTS.
  const driftZero = await runMutantSmoke(repo, {
    handleSignals: false,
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
  assert.match(driftZero.results[0].reason, /update STRICT_MUTANTS/);

  // 4. Drifted pattern (2 matches when 1 expected) fails cleanly.
  const driftTwo = await runMutantSmoke(repo, {
    handleSignals: false,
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
  const baseFail = await runMutantSmoke(brokenRepo, {
    handleSignals: false,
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

  // 6. All-skipped baseline is reported separately instead of survived.
  const skippedRepo = makeSyntheticRepo(t, {
    libSrc,
    testSrc: 'import { test } from "node:test"; test("skipped", { skip: true }, () => {});\n',
  });
  const baseSkipped = await runMutantSmoke(skippedRepo, {
    handleSignals: false,
    mutants: [{
      id: "m-base-skip",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "ok === true",
      replacement: "false",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(baseSkipped.ok, false);
  assert.equal(baseSkipped.baselineSkipped, 1);
  assert.equal(baseSkipped.survived, 0);
  assert.equal(baseSkipped.results[0].status, "baseline-skipped");
});

test("syntax errors, missing imports, process.exit(3), and timeouts report error instead of false kills", async (t) => {
  const libSrc = "export function allow(ok) { return ok === true; }\n";
  const testSrc = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { allow } from "../lib/guard.mjs";',
    'test("checks allow", () => { assert.equal(allow(true), true); });',
    "",
  ].join("\n");
  const repo = makeSyntheticRepo(t, { libSrc, testSrc });

  const falseKillCases = [
    { id: "m-syntax", replacement: "ok === ( /* broken" },
    { id: "m-import", replacement: 'await import("./missing-mod.mjs")' },
    { id: "m-exit3", replacement: "process.exit(3)" },
  ];
  for (const c of falseKillCases) {
    const res = await runMutantSmoke(repo, {
      handleSignals: false,
      mutants: [{
        id: c.id,
        group: "synthetic",
        file: "lib/guard.mjs",
        old: "return ok === true;",
        replacement: c.replacement,
        matchCount: 1,
        testFile: "test/guard.test.mjs",
        linuxOnly: false,
      }],
    });
    assert.equal(res.ok, false, `${c.id} must fail overall`);
    assert.equal(res.killed, 0, `${c.id} must not be counted as killed`);
    assert.equal(res.errors, 1, `${c.id} must be counted as error`);
    assert.equal(res.results[0].status, "error", `${c.id} status`);
  }

  // Timeout case: mutant loops forever past timeoutMs.
  const timedOut = await runMutantSmoke(repo, {
    handleSignals: false,
    timeoutMs: 1200,
    mutants: [{
      id: "m-timeout",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "return ok === true;",
      replacement: "while (true) {}",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.killed, 0);
  assert.equal(timedOut.errors, 1);
  assert.equal(timedOut.results[0].status, "error");
  assert.equal(timedOut.results[0].reason, "timeout");
});

test("mixed assertion + runtime error and incomplete TAP summary report error instead of killed", async (t) => {
  const libSrc = "export const MODE = 'ok';\n";
  const testSrc = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { MODE } from "../lib/guard.mjs";',
    'test("checks allow", () => {',
    '  assert.equal(MODE, "ok");',
    "});",
    'test("checks helper", () => {',
    '  if (MODE === "mixed") throw new Error("plain boom");',
    '  if (MODE === "exit") process.exit(3);',
    '  assert.equal(true, true);',
    "});",
    "",
  ].join("\n");
  const repo = makeSyntheticRepo(t, { libSrc, testSrc });

  const mixed = await runMutantSmoke(repo, {
    handleSignals: false,
    mutants: [{
      id: "m-mixed",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "MODE = 'ok'",
      replacement: "MODE = 'mixed'",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.killed, 0);
  assert.equal(mixed.errors, 1);
  assert.equal(mixed.results[0].status, "error");
  assert.match(mixed.results[0].reason, /mixed failure/);

  const incomplete = await runMutantSmoke(repo, {
    handleSignals: false,
    mutants: [{
      id: "m-incomplete",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "MODE = 'ok'",
      replacement: "MODE = 'exit'",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.killed, 0);
  assert.equal(incomplete.errors, 1);
  assert.equal(incomplete.results[0].status, "error");
  assert.match(incomplete.results[0].reason, /non-assertion failure|incomplete TAP summary|incoherent TAP summary|nonzero exit/);
});

test("refuses symlinked target without reading or modifying the external file", async (t) => {
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-outside-"));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, "secret.mjs");
  const original = "export function allow(ok) { return ok === true; }\n";
  fs.writeFileSync(outsideFile, original, "utf8");

  const repo = makeSyntheticRepo(t, {
    libSrc: original,
    testSrc: [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { allow } from "../lib/guard.mjs";',
      'test("allow", () => { assert.equal(allow(true), true); });',
      "",
    ].join("\n"),
  });
  fs.unlinkSync(path.join(repo, "lib", "guard.mjs"));
  try {
    fs.symlinkSync(outsideFile, path.join(repo, "lib", "guard.mjs"));
  } catch (err) {
    if (err?.code === "EPERM" && process.platform === "win32") {
      t.skip("file symlinks require elevated privilege on Windows");
      return;
    }
    throw err;
  }

  const res = await runMutantSmoke(repo, {
    handleSignals: false,
    mutants: [{
      id: "m-symlink",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "ok === true",
      replacement: "false",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.errors, 1);
  assert.match(res.results[0].reason, /symlink/);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), original);
});

test("makeTestEnv strips DISPLAY, WAYLAND_DISPLAY, XAUTHORITY, and NODE_TEST_CONTEXT", () => {
  const env = makeTestEnv(process.execPath, {
    PATH: "/usr/bin",
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "wayland-0",
    XAUTHORITY: "/tmp/xauth",
    NODE_TEST_CONTEXT: "child",
    KEEP_ME: "yes",
  });
  assert.equal(env.DISPLAY, undefined);
  assert.equal(env.WAYLAND_DISPLAY, undefined);
  assert.equal(env.XAUTHORITY, undefined);
  assert.equal(env.NODE_TEST_CONTEXT, undefined);
  assert.equal(env.KEEP_ME, "yes");
});

test("opt-in strict-mutant-target-drift failure tells reader to update STRICT_MUTANTS", async (t) => {
  const repo = makeSyntheticRepo(t, { libSrc: "const a = 1;\n", testSrc: "" });
  const report = await runContractChecks(repo, {
    scope: "opt-in",
    mutants: [{
      id: "m-drift",
      group: "synthetic",
      file: "lib/guard.mjs",
      old: "const a = 2;",
      replacement: "const a = 3;",
      matchCount: 1,
      testFile: "test/guard.test.mjs",
      linuxOnly: false,
    }],
  });
  const driftCheck = report.checks.find((c) => c.id === "strict-mutant-target-drift");
  assert.equal(driftCheck.ok, false);
  assert.match(driftCheck.error, /update STRICT_MUTANTS/);
});

test("copy errors remove only their own strict-smoke-* temp directory", async (t) => {
  const privTmp = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-copyerr-"));
  t.after(() => fs.rmSync(privTmp, { recursive: true, force: true }));
  const sibling = path.join(privTmp, "unrelated-sibling");
  fs.mkdirSync(sibling);
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = privTmp;
  t.after(() => {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  });

  const repo = makeSyntheticRepo(t, {
    libSrc: "export const x = 1;\n",
    testSrc: 'import { test } from "node:test"; test("ok", () => {});\n',
  });
  if (typeof process.getuid !== "function") {
    t.skip("chmod 0000 requires non-root POSIX");
    return;
  }
  const badFile = path.join(repo, "lib", "unreadable.mjs");
  fs.writeFileSync(badFile, "secret\n", { mode: 0o000 });
  if (process.getuid() === 0) {
    fs.chmodSync(badFile, 0o600);
    t.skip("running as root bypasses chmod 0000");
    return;
  }
  await assert.rejects(() =>
    runMutantSmoke(repo, {
      handleSignals: false,
      mutants: [{
        id: "m-copy",
        group: "synthetic",
        file: "lib/guard.mjs",
        old: "x = 1",
        replacement: "x = 2",
        matchCount: 1,
        testFile: "test/guard.test.mjs",
        linuxOnly: false,
      }],
    }),
  );
  fs.chmodSync(badFile, 0o600);
  const leftover = fs.readdirSync(privTmp).filter((n) => n.startsWith("strict-smoke-"));
  assert.deepEqual(leftover, []);
  assert.equal(fs.existsSync(sibling), true);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  test(`interruption by ${sig} stops started child and removes only its own temp folder`, { skip: process.platform !== "linux" }, async (t) => {
    const privTmp = fs.mkdtempSync(path.join(os.tmpdir(), `smoke-int-${sig}-`));
    t.after(() => fs.rmSync(privTmp, { recursive: true, force: true }));
    const sibling = path.join(privTmp, "unrelated-sibling");
    fs.mkdirSync(sibling);
    const pidFile = path.join(privTmp, "child.pid");

    const testSrc = [
      'import { test } from "node:test";',
      'import fs from "node:fs";',
      'import { SLOW } from "../lib/guard.mjs";',
      'test("slow", async () => {',
      "  if (SLOW) {",
      ...(sig === "SIGTERM" ? ['    process.on("SIGTERM", () => {});'] : []),
      `    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,
      `    await new Promise((r) => setTimeout(r, ${sig === "SIGTERM" ? 3500 : 30000}));`,
      "  }",
      "});",
      "",
    ].join("\n");
    const repo = makeSyntheticRepo(t, {
      libSrc: "export const SLOW = false;\n",
      testSrc,
    });

    const driver = path.join(privTmp, "driver.mjs");
    fs.writeFileSync(
      driver,
      [
        `import { runMutantSmoke } from ${JSON.stringify("file://" + RUNNER)};`,
        `const res = await runMutantSmoke(${JSON.stringify(repo)}, {`,
        "  mutants: [{",
        '    id: "m-slow", group: "synthetic", file: "lib/guard.mjs",',
        '    old: "SLOW = false", replacement: "SLOW = true", matchCount: 1,',
        '    testFile: "test/guard.test.mjs", linuxOnly: false,',
        "  }],",
        "});",
        "console.log(JSON.stringify(res));",
        "process.exit(res.interrupted === 'SIGINT' ? 130 : res.interrupted === 'SIGTERM' ? 143 : 0);",
      ].join("\n"),
      "utf8",
    );

    const proc = spawn(process.execPath, [driver], {
      cwd: REPO,
      env: { ...process.env, TMPDIR: privTmp },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const deadline = performance.now() + 10_000;
    while (!fs.existsSync(pidFile) && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.existsSync(pidFile), true, `mutant child never wrote pidFile before ${sig}`);
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(childPid > 0);

    proc.kill(sig);
    const exitCode = await new Promise((resolve) => proc.once("close", (code) => resolve(code)));
    assert.equal(exitCode, sig === "SIGINT" ? 130 : 143);

    const waitDead = performance.now() + 1_000;
    while (isPidAlive(childPid) && performance.now() < waitDead) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(isPidAlive(childPid), false, `child pid ${childPid} survived ${sig}`);

    const leftover = fs.readdirSync(privTmp).filter((n) => n.startsWith("strict-smoke-"));
    assert.deepEqual(leftover, []);
    assert.equal(fs.existsSync(sibling), true);
  });
}

test("CLI supports --list --json, --default-contracts --json, and rejects unknown groups", () => {
  const listed = spawnSync(process.execPath, [RUNNER, "--list", "--json"], { cwd: REPO, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const parsedList = JSON.parse(listed.stdout);
  assert.equal(parsedList.strictState, "unverified");
  assert.equal(parsedList.mutants.length, STRICT_MUTANTS.length);

  const contracts = spawnSync(process.execPath, [RUNNER, "--default-contracts", "--json"], { cwd: REPO, encoding: "utf8" });
  assert.equal(contracts.status, 0, contracts.stderr);
  const parsedContracts = JSON.parse(contracts.stdout);
  assert.equal(parsedContracts.strictState, "unverified");
  assert.equal(parsedContracts.ok, true);
  assert.equal(parsedContracts.contracts.scope, "default");
  assert.equal(parsedContracts.contracts.total, 2);

  const badGroup = spawnSync(process.execPath, [RUNNER, "--group", "nope"], { cwd: REPO, encoding: "utf8" });
  assert.equal(badGroup.status, 2);
  assert.match(badGroup.stderr, /unknown group/);
});
