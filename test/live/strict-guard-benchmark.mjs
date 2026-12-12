import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allocateTemp, cleanupOwned, observeFilesystem } from "./strict-benchmark-root.mjs";

const report = { strictState: "unverified", node: process.version, arch: process.arch,
  status: "failed", stage: "options", completed: 0, cleanupVerified: null };

function scratchParent(parent) {
  assert.ok(path.isAbsolute(parent));
  const root = fs.realpathSync(parent);
  // init can discover an existing project above its cwd. Reject even dangling
  // markers and ambiguous lookup errors before allocating any fixture.
  for (let dir = root; ; dir = path.dirname(dir)) {
    for (const marker of [".skeleton", ".git"]) {
      assert.equal(fs.lstatSync(path.join(dir, marker), { throwIfNoEntry: false }), undefined);
    }
    if (path.dirname(dir) === dir) break;
  }
  assert.notEqual(root, path.parse(root).root);
  return root;
}

function exercise(root, files) {
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  fs.mkdirSync(work);
  fs.mkdirSync(home);
  const env = {
    PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_STATE_HOME: path.join(home, ".local", "state"),
    TMPDIR: home, CLAUDE_PROJECT_DIR: work,
    GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const times = {};
  function invoke(stage, program, args, payload, expected = 0) {
    report.stage = stage;
    const argv = program ? [fileURLToPath(new URL("../../bin/" + program, import.meta.url)), ...args] : args;
    const options = { cwd: work, env, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      encoding: "utf8", input: payload && JSON.stringify({ cwd: work, session_id: "fixture", ...payload }) };
    const start = process.hrtime.bigint();
    const result = spawnSync(process.execPath, argv, options);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, expected);
    if (expected === 0) assert.equal(result.stderr, "");
    else assert.equal(result.stdout, "");
    if (stage !== "setup") times[stage] = ms;
    return expected ? result.stderr : result.stdout;
  }
  const state = () => JSON.parse(fs.readFileSync(path.join(work, ".skeleton", "state.json"), "utf8"));
  const setup = (...args) => invoke("setup", "skel.mjs", args);
  const todo = 'throw new Error("SKEL_TODO");';
  const source = i => (`// exterior\n// SKEL[${i}] benchmark\n${todo}\n// /SKEL[${i}]\n// `).padEnd(4095, "x") + "\n";
  const file = path.join(work, "file-1.js");
  setup("init", "benchmark");
  for (let i = 1; i <= files; i++) fs.writeFileSync(path.join(work, `file-${i}.js`), source(i), { flag: "wx" });
  setup("track", ...fs.readdirSync(work).filter(name => name.endsWith(".js")));
  setup("approve");
  setup("start", "1");
  const initial = state();
  assert.equal(initial.phase, "fill");
  assert.equal(initial.gate, "ask");
  assert.equal(initial.activeStep, "1");
  assert.equal(initial.files.length, files);

  const edit = (stage, old_string, new_string) => invoke(stage, "skel-hook.mjs", [], {
    tool_name: "Edit", tool_input: { file_path: file, old_string, new_string },
  });
  const stop = stage => invoke(stage, "skel-stop.mjs", [], { stop_hook_active: false });
  assert.equal(invoke("nodeStartup", null, ["-e", ""]), "");
  const body = "const value = 1;";
  assert.equal(edit("guardInside", todo, body), "");
  const ask = JSON.parse(edit("guardOutside", "// exterior", "// changed")).hookSpecificOutput;
  assert.equal(ask.hookEventName, "PreToolUse");
  assert.equal(ask.permissionDecision, "ask");
  assert.match(ask.permissionDecisionReason, /file-1\.js/);

  // The hook only evaluates proposals. Simulate the accepted edit, then drift.
  assert.equal(fs.readFileSync(file, "utf8"), source(1));
  const filled = source(1).replace(todo, body);
  fs.writeFileSync(file, filled);
  assert.equal(stop("stopFirstClean"), "");
  assert.equal(stop("stopClean"), "");
  fs.writeFileSync(file, filled.replace("// exterior", "// changed"));
  const drift = /drift from the approved skeleton[\s\S]*file-1\.js/;
  const first = JSON.parse(stop("stopDrift"));
  assert.match(first.systemMessage, drift);
  assert.equal(first.decision, "block");
  assert.match(first.reason, drift);
  const repeat = JSON.parse(stop("stopRepeat"));
  assert.match(repeat.systemMessage, drift);
  assert.equal(repeat.decision, undefined);
  assert.equal(repeat.reason, undefined);
  const refusal = invoke("doneDrift", "skel.mjs", ["done"], undefined, 1);
  assert.match(refusal, /can't finish step 1: drift from the approved skeleton/);
  assert.match(refusal, drift);
  assert.equal(state().activeStep, "1");
  fs.writeFileSync(file, filled);
  assert.equal(stop("stopRepaired"), "");
  assert.ok(invoke("doneClean", "skel.mjs", ["done"]).startsWith(`STEP 1 done. ${files - 1} pending`));
  assert.equal(state().activeStep, null);
  assert.equal(fs.readFileSync(file, "utf8"), filled);
  return times;
}

function trial(parent, files) {
  report.stage = "allocate";
  const temp = allocateTemp(parent, "guard");
  report.cleanupVerified = false;
  try {
    fs.writeFileSync(path.join(temp.root, ".strict-perf-owner"), temp.marker, { flag: "wx", mode: 0o600 });
    temp.marked = true;
    const filesystem = observeFilesystem(temp.root);
    if (report.filesystem) assert.deepEqual(filesystem, report.filesystem);
    report.filesystem = filesystem;
    return exercise(temp.root, files);
  } finally {
    const stage = report.stage;
    report.stage = "cleanup";
    report.cleanupVerified = cleanupOwned(temp);
    assert.ok(report.cleanupVerified);
    report.stage = stage;
  }
}

// Keep the synchronous trial's finally live on ordinary interruption. Deliver
// pending signals between trials, after cleanup and before publishing timings.
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { interrupted = true; });
try {
  assert.equal(process.platform, "linux");
  assert.ok(Number(process.versions.node.split(".")[0]) >= 20);
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    parent: { type: "string" }, trials: { type: "string", default: "1" }, files: { type: "string", default: "32" },
  } });
  assert.match(values.trials, /^(?:[1-9]|[12]\d|30)$/);
  assert.ok(["1", "32"].includes(values.files));
  const trials = Number(values.trials), files = Number(values.files);
  Object.assign(report, { trials, files, initialBytes: files * 4096 });
  report.stage = "parent";
  const parent = scratchParent(values.parent);
  const samples = [];
  for (let i = 0; i < trials; i++) {
    samples.push(trial(parent, files));
    report.completed++;
    report.stage = "interrupted";
    await setImmediate();
    await setImmediate();
    assert.ok(!interrupted);
  }
  const summaryMs = Object.fromEntries(Object.keys(samples[0]).map(key => {
    const sorted = samples.map(row => row[key]).sort((a, b) => a - b);
    const mid = Math.floor(trials / 2);
    const median = trials % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return [key, { median, max: sorted.at(-1), p95: trials === 30 ? sorted[Math.ceil(trials * .95) - 1] : null }];
  }));
  Object.assign(report, { status: "ok", stage: "complete", samplesMs: samples, summaryMs });
} catch {
  // A partial sequence (including uncertain cleanup) supplies no timing data.
  process.exitCode = 1;
}
console.log(JSON.stringify(report));
