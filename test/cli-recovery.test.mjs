import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { makeRequestedStandin, STANDIN_SEAM } from "./fixtures/strict-standin.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-cli-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env: { ...process.env, CLAUDE_PROJECT_DIR: root, XDG_STATE_HOME: path.join(root, "state"), XDG_CONFIG_HOME: path.join(root, "config"), LOCALAPPDATA: path.join(root, "localappdata") } };
}

test("ordinary CLI commands diagnose corrupt state without a TypeError stack", t => {
  const { root, env } = fixture(t);
  fs.mkdirSync(path.join(root, ".skeleton"));
  fs.writeFileSync(path.join(root, ".skeleton/state.json"), "{");
  for (const args of [["reshape"], ["done"], ["next"], ["finalize"], ["review"], ["approve"], ["start", "1"], ["track", "code.js"], ["serve"]]) {
    const result = spawnSync(process.execPath, [path.join(packageRoot, "bin/skel.mjs"), ...args], { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /state\.json/);
    assert.match(result.stderr, /init --force/);
    assert.doesNotMatch(result.stderr, /TypeError|at ModuleJob/);
  }
});

test("a broken gate leaves a human CLI recovery route and asks for phase repair", t => {
  const { root, env } = fixture(t);
  const installation = path.join(root, "installation");
  for (const dir of ["bin", "lib"]) fs.cpSync(path.join(packageRoot, dir), path.join(installation, dir), { recursive: true });
  const bin = path.join(installation, "bin/skel.mjs");
  const run = args => spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: "utf8" });
  assert.equal(run(["init", "recovery"]).status, 0);
  const source = path.join(root, "code.js");
  fs.writeFileSync(source, "// SKEL[1] value\nconst value = 1;\n// /SKEL[1]\n");
  assert.equal(run(["approve"]).status, 0);
  fs.writeFileSync(path.join(installation, "lib/gate.mjs"), "this is a syntax error {\n");
  const hook = input => spawnSync(process.execPath, [path.join(installation, "bin/skel-hook.mjs")], { cwd: root, env, input: JSON.stringify({ cwd: root, ...input }), encoding: "utf8" });
  const ordinary = hook({ tool_name: "Edit", tool_input: { file_path: source, old_string: "1", new_string: "2" } });
  assert.equal(JSON.parse(ordinary.stdout).hookSpecificOutput.permissionDecision, "deny");
  const repair = hook({ tool_name: "Bash", tool_input: { command: "skel reshape" } });
  assert.equal(JSON.parse(repair.stdout).hookSpecificOutput.permissionDecision, "ask");
  const unrelated = hook({ tool_name: "Bash", tool_input: { command: "echo .skeleton/state.json; rm -r src" } });
  assert.equal(JSON.parse(unrelated.stdout).hookSpecificOutput.permissionDecision, "deny", "a state-path mention alone is not a repair fallback");
  const reshaped = run(["reshape"]);
  assert.equal(reshaped.status, 0, reshaped.stderr);
  assert.equal(run(["help"]).status, 0);
  assert.equal(run(["review"]).status, 0);
});

test("strict-requested projects omit init --force hints in status, requireState callers, and config-hook (sts-ao0m)", t => {
  const { root, env } = fixture(t);
  const standinDir = path.join(root, "standin-plugin");
  makeRequestedStandin(packageRoot, standinDir);
  const projectDir = path.join(root, "project");
  fs.mkdirSync(path.join(projectDir, ".skeleton"), { recursive: true });
  const statePath = path.join(projectDir, ".skeleton", "state.json");
  fs.writeFileSync(statePath, "{");
  const projectEnv = { ...env, CLAUDE_PROJECT_DIR: projectDir };

  const runCli = (binDir, ...args) => spawnSync(process.execPath, [path.join(binDir, "bin", "skel.mjs"), ...args], { cwd: projectDir, env: projectEnv, encoding: "utf8" });
  const runHook = (binDir, entry, payload) => spawnSync(process.execPath, [path.join(binDir, "bin", entry)], { cwd: projectDir, env: projectEnv, input: JSON.stringify({ cwd: projectDir, ...payload }), encoding: "utf8" });

  // Site 1: skel status & skel status --json drop init --force when strict is requested.
  const humanStatus = runCli(standinDir, "status");
  assert.equal(humanStatus.status, 1);
  assert.match(humanStatus.stderr, /strict: unsupported/);
  assert.match(humanStatus.stderr, /state\.json/);
  assert.match(humanStatus.stderr, /leave it in place and ask the operator to repair or check the project from the strict launcher/);
  assert.doesNotMatch(humanStatus.stderr, /--force|decision page|! shell mode/i);

  const jsonStatus = runCli(standinDir, "status", "--json");
  assert.equal(jsonStatus.status, 1);
  const parsedStatus = JSON.parse(jsonStatus.stdout);
  assert.equal(parsedStatus.strict.requested, true);
  assert.match(parsedStatus.error, /state\.json/);
  assert.match(parsedStatus.error, /strict launcher/);
  assert.doesNotMatch(parsedStatus.error, /--force|decision page/i);

  // Default mode status still prints init --force unchanged.
  const defaultHumanStatus = runCli(packageRoot, "status");
  assert.equal(defaultHumanStatus.status, 1);
  assert.match(defaultHumanStatus.stderr, /skel init --force/);
  const defaultJsonStatus = JSON.parse(runCli(packageRoot, "status", "--json").stdout);
  assert.equal(defaultJsonStatus.strict.requested, false);
  assert.match(defaultJsonStatus.error, /skel init --force/);

  // Site 2: requireState callers omit init --force & ! shell mode when strict is requested.
  for (const args of [["next"], ["track", "code.js"], ["done"], ["start", "1"], ["review"], ["serve"]]) {
    const res = runCli(standinDir, ...args);
    assert.equal(res.status, 1, args.join(" "));
    assert.match(res.stderr, /can't read valid state from/, args.join(" "));
    assert.match(res.stderr, /state\.json/, args.join(" "));
    assert.match(res.stderr, /strict launcher/, args.join(" "));
    assert.doesNotMatch(res.stderr, /--force|! shell mode|decision page/i, args.join(" "));
  }
  assert.equal(fs.readFileSync(statePath, "utf8"), "{");

  // Site 3: config-hook & PreToolUse hook (via enrollment in lib/config-hook.mjs) omit init --force in strict-requested projects.
  const strictConfig = runHook(standinDir, "skel-config-hook.mjs", { source: "local_settings" });
  assert.equal(strictConfig.status, 0, strictConfig.stderr);
  const strictConfigDecision = JSON.parse(strictConfig.stdout);
  assert.equal(strictConfigDecision.decision, "block");
  assert.match(strictConfigDecision.reason, /state\.json/);
  assert.match(strictConfigDecision.reason, /Leave existing files in place and ask the operator to repair or check the project from the strict launcher/);
  assert.doesNotMatch(strictConfigDecision.reason, /--force|move an unexpected|decision page/i);

  const strictTool = runHook(standinDir, "skel-hook.mjs", { tool_name: "Edit", tool_input: { file_path: path.join(projectDir, "code.js"), old_string: "a", new_string: "b" } });
  assert.equal(strictTool.status, 0, strictTool.stderr);
  const strictToolDecision = JSON.parse(strictTool.stdout).hookSpecificOutput;
  assert.equal(strictToolDecision.permissionDecision, "deny");
  assert.match(strictToolDecision.permissionDecisionReason, /strict launcher/);
  assert.doesNotMatch(strictToolDecision.permissionDecisionReason, /--force|move an unexpected|decision page|! shell mode/i);

  // Default mode config-hook & PreToolUse hook still mention skel init --force & ! shell mode unchanged.
  const defaultConfig = runHook(packageRoot, "skel-config-hook.mjs", { source: "local_settings" });
  assert.equal(defaultConfig.status, 0, defaultConfig.stderr);
  const defaultConfigDecision = JSON.parse(defaultConfig.stdout);
  assert.equal(defaultConfigDecision.decision, "block");
  assert.match(defaultConfigDecision.reason, /skel init --force/);

  const defaultTool = runHook(packageRoot, "skel-hook.mjs", { tool_name: "Edit", tool_input: { file_path: path.join(projectDir, "code.js"), old_string: "a", new_string: "b" } });
  assert.equal(defaultTool.status, 0, defaultTool.stderr);
  const defaultToolDecision = JSON.parse(defaultTool.stdout).hookSpecificOutput;
  assert.equal(defaultToolDecision.permissionDecision, "deny");
  assert.match(defaultToolDecision.permissionDecisionReason, /skel init --force/);
  assert.match(defaultToolDecision.permissionDecisionReason, /! shell mode/);
});

test("inconclusive projectStrictStatus fails closed and omits init --force hints", t => {
  const { root, env } = fixture(t);
  const projectDir = path.join(root, "project");
  fs.mkdirSync(path.join(projectDir, ".skeleton"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, ".skeleton", "state.json"), "{");
  const projectEnv = { ...env, CLAUDE_PROJECT_DIR: projectDir };

  const variants = [
    ["throws", '(() => { throw Error("strict source unavailable"); })()'],
    ["non-boolean-requested", '({ state: "unsupported" })'],
  ];

  for (const [label, replacement] of variants) {
    const pluginDir = path.join(root, `plugin-${label}`);
    for (const part of ["bin", "lib", "package.json"]) {
      fs.cpSync(path.join(packageRoot, part), path.join(pluginDir, part), { recursive: true });
    }
    const statusFile = path.join(pluginDir, "lib", "strict-status.mjs");
    const src = fs.readFileSync(statusFile, "utf8");
    assert.equal(src.split(STANDIN_SEAM).length, 2, label);
    fs.writeFileSync(statusFile, src.replace(STANDIN_SEAM, replacement));

    const nextRes = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel.mjs"), "next"], { cwd: projectDir, env: projectEnv, encoding: "utf8" });
    assert.equal(nextRes.status, 1, label);
    assert.match(nextRes.stderr, /strict launcher/, label);
    assert.doesNotMatch(nextRes.stderr, /--force/i, label);

    const cfgRes = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel-config-hook.mjs")], { cwd: projectDir, env: projectEnv, input: JSON.stringify({ cwd: projectDir, source: "local_settings" }), encoding: "utf8" });
    assert.equal(cfgRes.status, 0, cfgRes.stderr);
    const cfgOut = JSON.parse(cfgRes.stdout);
    assert.equal(cfgOut.decision, "block", label);
    assert.match(cfgOut.reason, /strict launcher/, label);
    assert.doesNotMatch(cfgOut.reason, /--force/i, label);

    const statusHuman = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel.mjs"), "status"], { cwd: projectDir, env: projectEnv, encoding: "utf8" });
    assert.equal(statusHuman.status, 1, label);
    assert.match(statusHuman.stderr, /strict launcher/, label);
    assert.doesNotMatch(statusHuman.stderr, /--force|! shell mode/i, label);

    const statusJson = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel.mjs"), "status", "--json"], { cwd: projectDir, env: projectEnv, encoding: "utf8" });
    assert.equal(statusJson.status, 1, label);
    assert.doesNotMatch(JSON.parse(statusJson.stdout).error, /--force|! shell mode/i, label);

    const toolRes = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel-hook.mjs")], { cwd: projectDir, env: projectEnv, input: JSON.stringify({ cwd: projectDir, tool_name: "Edit", tool_input: { file_path: path.join(projectDir, "code.js"), old_string: "a", new_string: "b" } }), encoding: "utf8" });
    assert.equal(toolRes.status, 0, toolRes.stderr);
    const toolOut = JSON.parse(toolRes.stdout).hookSpecificOutput;
    assert.equal(toolOut.permissionDecision, "deny", label);
    assert.match(toolOut.permissionDecisionReason, /strict launcher/, label);
    assert.doesNotMatch(toolOut.permissionDecisionReason, /--force|! shell mode/i, label);
  }
});
