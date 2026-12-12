import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { configDecision, enrollment } from "../lib/config-hook.mjs";
import { makeRequestedStandin, STANDIN_SEAM } from "./fixtures/strict-standin.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-cli-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env: { ...process.env, CLAUDE_PROJECT_DIR: root, XDG_STATE_HOME: path.join(root, "state"), XDG_CONFIG_HOME: path.join(root, "config"), LOCALAPPDATA: path.join(root, "localappdata") } };
}

for (const mode of ["requested", "inconclusive", "session-requested", "session-inconclusive", "default"]) {
  test(`mixed-root repair guidance follows the invalid target (${mode})`, t => {
    const { root, env } = fixture(t);
    const plugin = path.join(root, "plugin");
    const session = path.join(root, "default-session");
    const target = path.join(root, "other-project");
    for (const part of ["bin", "lib", "package.json"])
      fs.cpSync(path.join(packageRoot, part), path.join(plugin, part), { recursive: true });
    for (const project of [session, target]) fs.mkdirSync(path.join(project, ".skeleton"), { recursive: true });
    fs.writeFileSync(path.join(session, ".skeleton/state.json"), JSON.stringify({ phase: "fill" }));
    fs.writeFileSync(path.join(target, ".skeleton/state.json"), "{");

    const status = path.join(plugin, "lib/strict-status.mjs");
    const source = fs.readFileSync(status, "utf8");
    assert.equal(source.split(STANDIN_SEAM).length, 2);
    const selected = mode.startsWith("session-") ? session : target;
    const branch = mode.endsWith("inconclusive") ? 'Promise.reject(new Error("test-only unavailable"))'
      : mode.endsWith("requested") ? STANDIN_SEAM.replace("requested: false", "requested: true") : STANDIN_SEAM;
    fs.writeFileSync(status, source.replace(STANDIN_SEAM,
      () => `(root === ${JSON.stringify(selected)} ? ${branch} : ${STANDIN_SEAM})`));
    const child = spawnSync(process.execPath, [path.join(plugin, "bin/skel-hook.mjs")], {
      cwd: session, env: { ...env, CLAUDE_PROJECT_DIR: session }, encoding: "utf8",
      input: JSON.stringify({ cwd: session, tool_name: "Edit", tool_input: { file_path: path.join(target, "code.js") } }),
    });
    assert.equal(child.status, 0, child.stderr);
    const output = JSON.parse(child.stdout).hookSpecificOutput;
    assert.equal(output.permissionDecision, "deny");
    const reason = output.permissionDecisionReason;
    if (mode === "default") {
      assert.match(reason, /init --force/);
      assert.match(reason, /! shell mode/);
    } else {
      assert.match(reason, /strict launcher/);
      assert.doesNotMatch(reason, /init --force|! shell mode/);
    }
  });
}

function runMixedConfigHook(t, { mode, sessionState, targetState }) {
  const { root, env } = fixture(t);
  const plugin = path.join(root, "plugin");
  const session = path.join(root, "default-session");
  const target = path.join(root, "other-project");
  for (const part of ["bin", "lib", "package.json"])
    fs.cpSync(path.join(packageRoot, part), path.join(plugin, part), { recursive: true });
  for (const [dir, raw] of [[session, sessionState], [target, targetState]]) {
    fs.mkdirSync(dir, { recursive: true });
    if (raw !== null) {
      fs.mkdirSync(path.join(dir, ".skeleton"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".skeleton/state.json"), raw);
    }
  }
  const status = path.join(plugin, "lib/strict-status.mjs");
  const source = fs.readFileSync(status, "utf8");
  assert.equal(source.split(STANDIN_SEAM).length, 2);
  const selected = mode.startsWith("session-") ? session : target;
  const branch = mode.endsWith("inconclusive") ? 'Promise.reject(new Error("test-only unavailable"))'
    : mode.endsWith("requested") ? STANDIN_SEAM.replace("requested: false", "requested: true") : STANDIN_SEAM;
  fs.writeFileSync(status, source.replace(STANDIN_SEAM,
    () => `(root === ${JSON.stringify(selected)} ? ${branch} : ${STANDIN_SEAM})`));
  return {
    session,
    target,
    run(cwd, claudeProjectDir) {
      const child = spawnSync(process.execPath, [path.join(plugin, "bin/skel-config-hook.mjs")], {
        cwd, env: { ...env, CLAUDE_PROJECT_DIR: claudeProjectDir }, encoding: "utf8",
        input: JSON.stringify({ cwd, source: "local_settings" }),
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    },
  };
}

for (const mode of ["requested", "inconclusive", "session-requested", "session-inconclusive", "default"]) {
  test(`mixed-root config-hook invalid cwd follows every protected hit (${mode})`, t => {
    const h = runMixedConfigHook(t, { mode, sessionState: JSON.stringify({ phase: "fill" }), targetState: "{" });
    const parsed = h.run(h.target, h.session);
    assert.equal(parsed.decision, "block");
    if (mode === "default") assert.match(parsed.reason, /init --force/);
    else {
      assert.match(parsed.reason, /strict launcher/);
      assert.doesNotMatch(parsed.reason, /init --force/);
    }
  });
}

for (const mode of ["requested", "inconclusive", "default"]) {
  test(`mixed-root config-hook unprotected cwd checks invalid session root (${mode})`, t => {
    const h = runMixedConfigHook(t, { mode, sessionState: null, targetState: "{" });
    const parsed = h.run(h.session, h.target);
    assert.equal(parsed.decision, "block");
    if (mode === "default") assert.match(parsed.reason, /init --force/);
    else {
      assert.match(parsed.reason, /strict launcher/);
      assert.doesNotMatch(parsed.reason, /init --force/);
    }
  });
}

for (const mode of ["requested", "default"]) {
  test(`mixed-root config-hook filling cwd prioritizes active fill over invalid session (${mode})`, t => {
    const h = runMixedConfigHook(t, { mode, sessionState: JSON.stringify({ phase: "fill" }), targetState: "{" });
    const parsed = h.run(h.session, h.target);
    assert.equal(parsed.decision, "block");
    assert.match(parsed.reason, /skeleton fill is active/);
    assert.doesNotMatch(parsed.reason, /init --force/);
  });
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
    assert.match(statusHuman.stderr, /strict: inconclusive/, label);
    assert.match(statusHuman.stderr, /strict launcher/, label);
    assert.doesNotMatch(statusHuman.stderr, /--force|! shell mode/i, label);

    const statusJson = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel.mjs"), "status", "--json"], { cwd: projectDir, env: projectEnv, encoding: "utf8" });
    assert.equal(statusJson.status, 1, label);
    const parsedInvalidJson = JSON.parse(statusJson.stdout);
    assert.equal(parsedInvalidJson.strict?.state, "inconclusive", label);
    assert.equal(parsedInvalidJson.strict?.requested, null, label);
    assert.doesNotMatch(parsedInvalidJson.error, /--force|! shell mode/i, label);

    const toolRes = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel-hook.mjs")], { cwd: projectDir, env: projectEnv, input: JSON.stringify({ cwd: projectDir, tool_name: "Edit", tool_input: { file_path: path.join(projectDir, "code.js"), old_string: "a", new_string: "b" } }), encoding: "utf8" });
    assert.equal(toolRes.status, 0, toolRes.stderr);
    const toolOut = JSON.parse(toolRes.stdout).hookSpecificOutput;
    assert.equal(toolOut.permissionDecision, "deny", label);
    assert.match(toolOut.permissionDecisionReason, /strict launcher/, label);
    assert.doesNotMatch(toolOut.permissionDecisionReason, /--force|! shell mode/i, label);

    // Valid state with inconclusive strict status must not silently exit 0 or set strict: null.
    const validProjectDir = path.join(root, `valid-${label}`);
    fs.mkdirSync(validProjectDir, { recursive: true });
    const validEnv = { ...env, CLAUDE_PROJECT_DIR: validProjectDir };
    const initValid = spawnSync(process.execPath, [path.join(packageRoot, "bin", "skel.mjs"), "init", "valid-inconclusive"], { cwd: validProjectDir, env: validEnv, encoding: "utf8" });
    assert.equal(initValid.status, 0, initValid.stderr);

    const validHuman = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel.mjs"), "status"], { cwd: validProjectDir, env: validEnv, encoding: "utf8" });
    assert.equal(validHuman.status, 1, label);
    assert.match(validHuman.stdout, /^strict: inconclusive — skel couldn't tell whether strict is requested for this project\./, label);
    assert.match(validHuman.stdout, /Next: Until `skel status` reads cleanly, don't approve, reshape or finalize/, label);
    assert.match(validHuman.stdout, /valid-inconclusive — phase: scaffold/, label);
    assert.doesNotMatch(validHuman.stdout + validHuman.stderr, /--force/i, label);

    const validJson = spawnSync(process.execPath, [path.join(pluginDir, "bin", "skel.mjs"), "status", "--json"], { cwd: validProjectDir, env: validEnv, encoding: "utf8" });
    assert.equal(validJson.status, 1, label);
    const parsedValidJson = JSON.parse(validJson.stdout);
    assert.equal(parsedValidJson.phase, "scaffold", label);
    assert.equal(parsedValidJson.strict?.state, "inconclusive", label);
    assert.equal(parsedValidJson.strict?.requested, null, label);
    assert.match(parsedValidJson.strict?.summary ?? "", /inconclusive/, label);
    assert.match(parsedValidJson.strict?.next ?? "", /skel status/, label);
  }
});

test("enrollment, configDecision, repair hooks, outside target edits, and skel install respect strict hint gating", t => {
  const { root, env } = fixture(t);
  const standinDir = path.join(root, "standin-plugin");
  makeRequestedStandin(packageRoot, standinDir);
  const projectDir = path.join(root, "project");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(path.join(projectDir, ".skeleton"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, ".skeleton", "state.json"), "{");

  // Direct API helpers fail closed unless allowForceHint: true is requested (H16).
  const directClosed = enrollment(projectDir);
  assert.equal(directClosed.protected, true);
  assert.equal(directClosed.invalid, true);
  assert.match(directClosed.reason, /strict launcher/);
  assert.doesNotMatch(directClosed.reason, /--force|move an unexpected/i);
  const directDecisionClosed = configDecision({ cwd: projectDir }, projectDir);
  assert.equal(directDecisionClosed.decision, "block");
  assert.match(directDecisionClosed.reason, /strict launcher/);
  assert.doesNotMatch(directDecisionClosed.reason, /--force|move an unexpected/i);
  assert.match(enrollment(projectDir, new Map(), { allowForceHint: true }).reason, /skel init --force/);
  assert.match(configDecision({ cwd: projectDir }, projectDir, { allowForceHint: true }).reason, /skel init --force/);

  // H6: phase-change Bash command when loadGate rejects (both cwd=project and outside cwd with session=project).
  const runFaultHook = (binDir, cwd, claudeDir) => {
    const hookUrl = pathToFileURL(path.join(binDir, "lib", "hook.mjs")).href;
    const code = `import { runHook } from ${JSON.stringify(hookUrl)}; await runHook({ loadGate: () => Promise.reject(new Error("gate load fault")) });`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd,
      env: { ...env, CLAUDE_PROJECT_DIR: claudeDir },
      input: JSON.stringify({ cwd, tool_name: "Bash", tool_input: { command: "skel reshape" } }),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).hookSpecificOutput;
  };
  for (const [label, cwd, claudeDir] of [
    ["cwd-invalid", projectDir, projectDir],
    ["session-invalid", outsideDir, projectDir],
  ]) {
    const strictFault = runFaultHook(standinDir, cwd, claudeDir);
    assert.equal(strictFault.permissionDecision, "ask", `strict H6 ${label}`);
    assert.match(strictFault.permissionDecisionReason, /gate could not run/, `strict H6 ${label}`);
    assert.match(strictFault.permissionDecisionReason, /state\.json/, `strict H6 ${label}`);
    assert.match(strictFault.permissionDecisionReason, /strict launcher/, `strict H6 ${label}`);
    assert.doesNotMatch(strictFault.permissionDecisionReason, /--force|move an unexpected|! shell mode/i, `strict H6 ${label}`);

    const defaultFault = runFaultHook(packageRoot, cwd, claudeDir);
    assert.equal(defaultFault.permissionDecision, "ask", `default H6 ${label}`);
    assert.match(defaultFault.permissionDecisionReason, /gate could not run/, `default H6 ${label}`);
    assert.match(defaultFault.permissionDecisionReason, /state\.json/, `default H6 ${label}`);
    assert.match(defaultFault.permissionDecisionReason, /skel init --force/, `default H6 ${label}`);
  }

  // H7: phase-change Bash command when gate runs normally against invalid protection or sessionProtection.
  const runHookBin = (binDir, cwd, claudeDir, payload) => {
    const res = spawnSync(process.execPath, [path.join(binDir, "bin", "skel-hook.mjs")], {
      cwd,
      env: { ...env, CLAUDE_PROJECT_DIR: claudeDir },
      input: JSON.stringify({ cwd, ...payload }),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout).hookSpecificOutput;
  };
  for (const [label, cwd, claudeDir] of [
    ["protection-invalid", projectDir, projectDir],
    ["sessionProtection-invalid", outsideDir, projectDir],
  ]) {
    const payload = { tool_name: "Bash", tool_input: { command: "skel reshape" } };
    const strictRepair = runHookBin(standinDir, cwd, claudeDir, payload);
    assert.equal(strictRepair.permissionDecision, "ask", `strict H7 ${label}`);
    assert.match(strictRepair.permissionDecisionReason, /state\.json/, `strict H7 ${label}`);
    assert.match(strictRepair.permissionDecisionReason, /strict launcher/, `strict H7 ${label}`);
    assert.doesNotMatch(strictRepair.permissionDecisionReason, /--force|move an unexpected|! shell mode/i, `strict H7 ${label}`);

    const defaultRepair = runHookBin(packageRoot, cwd, claudeDir, payload);
    assert.equal(defaultRepair.permissionDecision, "ask", `default H7 ${label}`);
    assert.match(defaultRepair.permissionDecisionReason, /state\.json/, `default H7 ${label}`);
    assert.match(defaultRepair.permissionDecisionReason, /skel init --force/, `default H7 ${label}`);
  }

  // H8: Edit outside cwd targeting an invalid-state project (failureTarget path).
  const targetEdit = { tool_name: "Edit", tool_input: { file_path: path.join(projectDir, "code.js"), old_string: "a", new_string: "b" } };
  const strictTarget = runHookBin(standinDir, outsideDir, outsideDir, targetEdit);
  assert.equal(strictTarget.permissionDecision, "deny");
  assert.match(strictTarget.permissionDecisionReason, /state\.json/);
  assert.match(strictTarget.permissionDecisionReason, /strict launcher/);
  assert.doesNotMatch(strictTarget.permissionDecisionReason, /--force|move an unexpected|! shell mode/i);

  const defaultTarget = runHookBin(packageRoot, outsideDir, outsideDir, targetEdit);
  assert.equal(defaultTarget.permissionDecision, "deny");
  assert.match(defaultTarget.permissionDecisionReason, /state\.json/);
  assert.match(defaultTarget.permissionDecisionReason, /skel init --force/);
  assert.match(defaultTarget.permissionDecisionReason, /! shell mode/);

  // skel install: fillAtOrBelow above (:694) and nested (:714) paths omit --force in strict mode.
  const legacySettings = JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Write|Edit|MultiEdit|NotebookEdit|Bash", hooks: [{ type: "command", command: 'node "/old/bin/skel-hook.mjs"' }] }],
    },
  });
  for (const [label, corruptRel] of [
    ["above", [".skeleton", "state.json"]],
    ["nested", ["nested", ".skeleton", "state.json"]],
  ]) {
    const installDir = path.join(root, `install-${label}`);
    fs.mkdirSync(path.join(installDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(installDir, ".claude", "settings.local.json"), legacySettings);
    const badStatePath = path.join(installDir, ...corruptRel);
    fs.mkdirSync(path.dirname(badStatePath), { recursive: true });
    fs.writeFileSync(badStatePath, "{");
    const installEnv = { ...env, CLAUDE_PROJECT_DIR: installDir };

    const strictInstall = spawnSync(process.execPath, [path.join(standinDir, "bin", "skel.mjs"), "install", installDir], { cwd: installDir, env: installEnv, encoding: "utf8" });
    assert.equal(strictInstall.status, 0, strictInstall.stderr);
    assert.match(strictInstall.stdout, /not removing the older install's hooks/, `strict install ${label}`);
    assert.match(strictInstall.stdout, /state\.json/, `strict install ${label}`);
    assert.match(strictInstall.stdout, /strict launcher/, `strict install ${label}`);
    assert.doesNotMatch(strictInstall.stdout + strictInstall.stderr, /--force|move an unexpected/i, `strict install ${label}`);

    const defaultInstall = spawnSync(process.execPath, [path.join(packageRoot, "bin", "skel.mjs"), "install", installDir], { cwd: installDir, env: installEnv, encoding: "utf8" });
    assert.equal(defaultInstall.status, 0, defaultInstall.stderr);
    assert.match(defaultInstall.stdout, /not removing the older install's hooks/, `default install ${label}`);
    assert.match(defaultInstall.stdout, /state\.json/, `default install ${label}`);
    assert.match(defaultInstall.stdout, /skel init --force/, `default install ${label}`);
  }

  // Default-mode skel migrate over an invalid project preserves its skel init --force hint (sts-7tj9).
  const migDir = path.join(root, "mig-default");
  const migCfg = path.join(root, "mig-cfg");
  const migState = path.join(root, "mig-state");
  const migEnv = { ...env, XDG_CONFIG_HOME: migCfg, XDG_STATE_HOME: migState, CLAUDE_PROJECT_DIR: migDir };
  fs.mkdirSync(migDir, { recursive: true });
  fs.writeFileSync(path.join(migDir, "code.js"), '// SKEL[1] v\nthrow new Error("SKEL_TODO");\n// /SKEL[1]\n');
  const migInstall = spawnSync(process.execPath, [path.join(packageRoot, "bin", "skel.mjs"), "install", migDir], { cwd: migDir, env: migEnv, encoding: "utf8" });
  assert.equal(migInstall.status, 0, migInstall.stderr);
  const oldSkelDir = path.join(migCfg, "skel");
  const newSkelDir = path.join(migState, "skel");
  fs.mkdirSync(oldSkelDir, { recursive: true });
  for (const name of fs.readdirSync(newSkelDir)) {
    fs.renameSync(path.join(newSkelDir, name), path.join(oldSkelDir, name));
  }
  fs.mkdirSync(path.join(migDir, ".skeleton"), { recursive: true });
  fs.writeFileSync(path.join(migDir, ".skeleton", "state.json"), "{");
  const defaultMigrate = spawnSync(process.execPath, [path.join(packageRoot, "bin", "skel.mjs"), "migrate"], { cwd: migDir, env: migEnv, encoding: "utf8" });
  assert.equal(defaultMigrate.status, 1);
  assert.match(defaultMigrate.stderr, /not migrating:/);
  assert.match(defaultMigrate.stderr, /state\.json/);
  assert.match(defaultMigrate.stderr, /skel init --force/);
});
