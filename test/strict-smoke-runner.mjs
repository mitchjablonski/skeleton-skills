// Opt-in offline mutant and contract-drift smoke runner for the strict tier (sts-pue1).
// Deliberately NOT named *.test.mjs so default `npm test` (test/run-offline.mjs)
// never discovers or slows down on mutation runs.
//
// Strict status remains `unverified`: passing this offline smoke suite proves
// only that selected contract checks agree and selected deliberate regressions
// are caught by assertions in the existing offline test files in a disposable copy.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverOfflineTests } from "./run-offline.mjs";

const REPO_COPY_ENTRIES = Object.freeze([
  "lib",
  "test",
  "bin",
  "docs",
  "hooks",
  "skills",
  "agents",
  ".claude-plugin",
  "package.json",
  "README.md",
]);

const CLEANUP_STATES = Object.freeze(["not-started", "stopped", "retained", "unproven"]);
const DEFAULT_MUTANT_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 500;
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const SYNTAX_OR_IMPORT_RE = /\b(SyntaxError|IndentationError|ModuleNotFoundError|ImportError|ERR_MODULE_NOT_FOUND)\b/;
const STRIPPED_ENV_VARS = Object.freeze([
  "NODE_TEST_CONTEXT",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
]);

export const STRICT_MUTANTS = Object.freeze([
  Object.freeze({
    id: "console-drop-pdeathsig",
    group: "console",
    file: "lib/strict-launcher-console.py",
    old: "pdeathsig()",
    replacement: "pass",
    matchCount: 1,
    testFile: "test/strict-launcher-console.test.mjs",
    linuxOnly: true,
    why: "Console worker must keep PR_SET_PDEATHSIG so launcher death cascades through the authority socketpair.",
  }),
  Object.freeze({
    id: "console-release-fallback-true",
    group: "console",
    file: "lib/strict-launcher-console.py",
    old: "        if callable(rel):\n            return rel() is True\n    return False",
    replacement: "        if callable(rel):\n            return rel() is True\n    return True",
    matchCount: 1,
    testFile: "test/strict-launcher-console.test.mjs",
    linuxOnly: true,
    why: "Terminal release must never report proven cleanup without a callable release returning literal True.",
  }),
  Object.freeze({
    id: "console-drop-tcflush",
    group: "console",
    file: "lib/strict-launcher-console.py",
    old: 'termios.tcflush(gate["flush"].fileno(), termios.TCIFLUSH)',
    replacement: "pass",
    matchCount: 1,
    testFile: "test/strict-launcher-console.test.mjs",
    linuxOnly: true,
    why: "accept_input() must flush queued PTY bytes immediately before sending the admission byte.",
  }),
  Object.freeze({
    id: "console-blocking-readstream",
    group: "console",
    file: "lib/strict-launcher-console-worker.mjs",
    old: "terminal = new tty.ReadStream(terminalFd);",
    replacement: "terminal = fs.createReadStream(null, { fd: terminalFd, highWaterMark: 1024, autoClose: false });",
    matchCount: 1,
    testFile: "test/strict-launcher-console.test.mjs",
    linuxOnly: true,
    why: "An idle console worker must exit promptly on authority death without blocking on a libuv threadpool read.",
  }),
  Object.freeze({
    id: "readiness-skip-accept-input",
    group: "readiness",
    file: "lib/strict-launcher-readiness.py",
    old: "if context.accept_input(accept) is not True:",
    replacement: "if False:",
    matchCount: 1,
    testFile: "test/strict-launcher-readiness.test.mjs",
    linuxOnly: true,
    why: "Readiness must call the interactive console's single-use accept_input() gate and require literal True.",
  }),
  Object.freeze({
    id: "readiness-poll-reap",
    group: "readiness",
    file: "lib/strict-launcher-readiness.py",
    old: "or os.waitid(os.P_PID, peer.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None):",
    replacement: "or peer.poll() is not None):",
    matchCount: 1,
    testFile: "test/strict-launcher-readiness.test.mjs",
    linuxOnly: true,
    why: "Readiness peer checks must never reap an owned child via poll().",
  }),
  Object.freeze({
    id: "pinned-exec-drop-cloexec",
    group: "pinned-exec",
    file: "lib/strict-pinned-exec.py",
    old: "fcntl.fcntl(exe_fd, fcntl.F_SETFD, fcntl.FD_CLOEXEC)",
    replacement: "pass",
    matchCount: 1,
    testFile: "test/strict-pinned-spawn.test.mjs",
    linuxOnly: true,
    why: "Pinned ELF children must not inherit their own executable descriptor across execve.",
  }),
  Object.freeze({
    id: "control-allow-paste-control-byte",
    group: "control",
    file: "lib/strict-control-input.mjs",
    old: 'if (!printable(b)) poisonWith("paste-content");',
    replacement: 'if (false) poisonWith("paste-content");',
    matchCount: 1,
    testFile: "test/strict-control-input.test.mjs",
    linuxOnly: false,
    why: "Control bytes inside a bracketed paste must poison the entire line.",
  }),
  Object.freeze({
    id: "control-skip-line-poison",
    group: "control",
    file: "lib/strict-control-input.mjs",
    old: "out.push(poison ? rejected(poison) : line(buf));",
    replacement: "out.push(line(buf));",
    matchCount: 1,
    testFile: "test/strict-control-input.test.mjs",
    linuxOnly: false,
    why: "A poisoned line must reject whole instead of emitting any typed prefix.",
  }),
  Object.freeze({
    id: "status-drop-profile-check",
    group: "status",
    file: "lib/strict-status.mjs",
    old: 'if (!Array.isArray(supportedProfiles) || !supportedProfiles.includes(enforcementProfile)) return status("unverified", "profile-unsupported");',
    replacement: 'if (false) return status("unverified", "profile-unsupported");',
    matchCount: 1,
    testFile: "test/strict-status.test.mjs",
    linuxOnly: false,
    why: "Unsupported enforcement profiles must stay unverified.",
  }),
  Object.freeze({
    id: "bootstrap-accept-unknown-code",
    group: "status",
    file: "lib/strict-bootstrap-status.mjs",
    old: "const known = (table, key) => typeof key === \"string\" && Object.hasOwn(table, key);",
    replacement: "const known = () => true;",
    matchCount: 1,
    testFile: "test/strict-bootstrap-fault.test.mjs",
    linuxOnly: false,
    why: "Bootstrap refusal rendering must reject unknown phases, codes, and cleanup states.",
  }),
  Object.freeze({
    id: "coexist-drop-future-ts",
    group: "coexist",
    file: "lib/deeppairing.mjs",
    old: "if (updated > now) { out.ambiguous = true; continue; }",
    replacement: "if (false) { out.ambiguous = true; continue; }",
    matchCount: 1,
    testFile: "test/deeppairing-coexist.test.mjs",
    linuxOnly: false,
    why: "Future-dated deepPairing timestamps must fail closed as ambiguous ownership.",
  }),
]);

export const STRICT_MUTANT_GROUPS = Object.freeze([...new Set(STRICT_MUTANTS.map((m) => m.group))]);

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = text.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

function parsePyStringTuple(source, name) {
  const re = new RegExp(`^${name}\\s*=\\s*\\(([^)]*)\\)`, "m");
  const match = re.exec(source);
  if (!match) {
    throw new Error(`could not parse ${name} tuple`);
  }
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

function parsePyDictBody(source, name) {
  const re = new RegExp(`^${name}\\s*=\\s*\\{([^}]*)\\}`, "m");
  const match = re.exec(source);
  if (!match) {
    throw new Error(`could not parse ${name} dict`);
  }
  const entries = new Map();
  for (const m of match[1].matchAll(/["']([^"']+)["']\s*:\s*([^,\n#]+)/g)) {
    entries.set(m[1], m[2].trim());
  }
  return entries;
}

function sameKeySet(a, b) {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((k) => setB.has(k));
}

function readUtf8(root, rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function loadBootstrapConstants(root) {
  const planPath = path.join(root, "lib/strict-bootstrap-plan.py");
  const launcherPath = path.join(root, "lib/strict-launcher.py");
  const pythonBin = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const script = [
    "import json, runpy, sys",
    "plan = runpy.run_path(sys.argv[1])",
    "launcher = runpy.run_path(sys.argv[2])",
    "print(json.dumps({",
    '  "phases": list(plan["PHASES"]),',
    '  "codes": list(plan["_CODES"]),',
    '  "storeOutcomePhases": list(plan["_STORE_OUTCOME_PHASES"]),',
    '  "storePhases": list(plan["_STORE_PHASES"]),',
    '  "adapters": list(launcher["_ADAPTERS"].keys()),',
    '  "deadlines": list(launcher["_DEADLINES"].keys()),',
    "}))",
  ].join("\n");
  const proc = spawnSync(pythonBin, ["-I", "-B", "-c", script, planPath, launcherPath], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (!proc.error && proc.status === 0 && proc.stdout.trim()) {
    return JSON.parse(proc.stdout.trim());
  }
  // Fallback for environments without Python (e.g. Windows without python3).
  const plan = fs.readFileSync(planPath, "utf8");
  const launcher = fs.readFileSync(launcherPath, "utf8");
  return {
    phases: parsePyStringTuple(plan, "PHASES"),
    codes: parsePyStringTuple(plan, "_CODES"),
    storeOutcomePhases: parsePyStringTuple(plan, "_STORE_OUTCOME_PHASES"),
    storePhases: parsePyStringTuple(plan, "_STORE_PHASES"),
    adapters: [...parsePyDictBody(launcher, "_ADAPTERS").keys()],
    deadlines: [...parsePyDictBody(launcher, "_DEADLINES").keys()],
  };
}

/**
 * Run cross-module contract checks against `root`.
 * - `scope: "default"`: safe for default `npm test` (no checks tied to exact source lines).
 * - `scope: "opt-in"`: source-text / drift / Python-parity checks for opt-in runs.
 * - `scope: "all"`: both default and opt-in checks.
 */
export async function runContractChecks(root, { mutants = STRICT_MUTANTS, scope = "all" } = {}) {
  if (scope !== "default" && scope !== "opt-in" && scope !== "all") {
    throw new Error(`unknown contract scope: ${scope}`);
  }
  const checks = [];
  async function check(id, checkScope, fn) {
    if (scope !== "all" && scope !== checkScope) return;
    const start = performance.now();
    try {
      await fn();
      checks.push({ id, scope: checkScope, ok: true, durationMs: Math.round(performance.now() - start) });
    } catch (err) {
      checks.push({
        id,
        scope: checkScope,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - start),
      });
    }
  }

  await check("strict-isolation-allowlist-parity", "default", () => {
    const skel = readUtf8(root, "bin/skel.mjs");
    const pkg = readUtf8(root, "package.json");
    for (const [rel, text] of [["bin/skel.mjs", skel], ["package.json", pkg]]) {
      for (const forbidden of ["strict-launcher-", "strict-pinned-exec"]) {
        if (text.includes(forbidden)) {
          throw new Error(`${rel} references ${forbidden}`);
        }
      }
    }
  });

  await check("strict-offline-runner-exclusion", "default", () => {
    const discovered = discoverOfflineTests(root);
    if (discovered.includes("test/strict-smoke-runner.mjs")) {
      throw new Error("test/strict-smoke-runner.mjs must not be discovered by run-offline.mjs");
    }
    if (!discovered.includes("test/strict-smoke-runner.test.mjs")) {
      throw new Error("test/strict-smoke-runner.test.mjs must be discovered by run-offline.mjs");
    }
  });

  await check("strict-bootstrap-codes-parity", "opt-in", async () => {
    const data = loadBootstrapConstants(root);
    const { phases, codes, adapters, deadlines } = data;
    const storeOutcomePhases = new Set(data.storeOutcomePhases);
    const storePhases = new Set(data.storePhases);
    const postAdmissionPhases = new Set([...storeOutcomePhases].filter((p) => !storePhases.has(p)));

    if (!sameKeySet(phases, adapters)) {
      throw new Error(`_ADAPTERS keys [${adapters.join(", ")}] != PHASES [${phases.join(", ")}]`);
    }
    if (!sameKeySet(phases, deadlines)) {
      throw new Error(`_DEADLINES keys [${deadlines.join(", ")}] != PHASES [${phases.join(", ")}]`);
    }

    const statusMod = await import(pathToFileURL(path.join(root, "lib/strict-bootstrap-status.mjs")).href);
    for (const phase of phases) {
      for (const code of [...codes, "store-outcome-unknown"]) {
        for (const cleanup of CLEANUP_STATES) {
          const allowCode = code !== "store-outcome-unknown" || storeOutcomePhases.has(phase);
          const allowCleanup =
            (phase !== "preflight" || cleanup === "not-started" || cleanup === "unproven") &&
            (cleanup !== "not-started" || phase === "preflight" || phase === "directories") &&
            !(code === "store-outcome-unknown" && postAdmissionPhases.has(phase) && cleanup === "stopped") &&
            (phase !== "stop" || cleanup === "unproven" || (code === "store-outcome-unknown" && cleanup === "retained"));
          const expectedValid = allowCode && allowCleanup;
          const text = statusMod.renderBootstrapRefusal({
            version: 1,
            strictState: "unverified",
            phase,
            code,
            cleanup,
          });
          if (typeof text !== "string") {
            throw new Error(`non-string refusal text for ${phase}/${code}/${cleanup}`);
          }
          if (expectedValid && !text.startsWith("The launcher could not finish ")) {
            throw new Error(`expected valid refusal text for ${phase}/${code}/${cleanup}`);
          }
          if (!expectedValid && !text.startsWith("Launcher status could not be read.")) {
            throw new Error(`expected invalid refusal rejection for ${phase}/${code}/${cleanup}`);
          }
        }
      }
    }
  });

  await check("strict-non-reaping-poll-guard", "opt-in", () => {
    for (const rel of ["lib/strict-launcher-console.py", "lib/strict-launcher-readiness.py"]) {
      const src = readUtf8(root, rel);
      if (src.includes(".poll(")) {
        throw new Error(`${rel} contains .poll(`);
      }
    }
  });

  await check("strict-mutant-target-drift", "opt-in", () => {
    const failures = [];
    for (const m of mutants) {
      const filePath = path.join(root, m.file);
      const testPath = path.join(root, m.testFile);
      if (!fs.existsSync(filePath)) {
        failures.push(`${m.id}: missing target file ${m.file}`);
        continue;
      }
      if (!fs.existsSync(testPath)) {
        failures.push(`${m.id}: missing test file ${m.testFile}`);
        continue;
      }
      const src = fs.readFileSync(targetRealCheck(root, m.file) ?? filePath, "utf8");
      const count = countOccurrences(src, m.old);
      const expected = m.matchCount ?? 1;
      if (count !== expected) {
        failures.push(`${m.id}: expected ${expected} match(es) in ${m.file}, found ${count}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`${failures.join("; ")} — update STRICT_MUTANTS`);
    }
  });

  const failed = checks.filter((c) => !c.ok).length;
  return {
    strictState: "unverified",
    scope,
    ok: failed === 0,
    total: checks.length,
    passed: checks.length - failed,
    failed,
    checks,
  };
}

function targetRealCheck(root, rel) {
  const checked = validateTargetPath(root, rel);
  return checked.ok ? checked.targetPath : null;
}

function validateTargetPath(baseDir, relPath) {
  if (typeof relPath !== "string" || !relPath || path.isAbsolute(relPath)) {
    return { ok: false, reason: `refusing invalid target path: ${relPath}` };
  }
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    return { ok: false, reason: `refusing unsafe target path: ${relPath}` };
  }
  let baseReal;
  try {
    baseReal = fs.realpathSync(baseDir);
  } catch (err) {
    return { ok: false, reason: `cannot resolve temp root: ${err.message}` };
  }
  let cur = baseDir;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { ok: false, missing: true, reason: `missing ${relPath}` };
      }
      return { ok: false, reason: `cannot stat target ${relPath}: ${err.message}` };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `refusing symlinked target: ${relPath}` };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      return { ok: false, reason: `refusing non-directory segment in target: ${relPath}` };
    }
    if (isLast && !stat.isFile()) {
      return { ok: false, reason: `refusing non-regular target: ${relPath}` };
    }
  }
  let targetReal;
  try {
    targetReal = fs.realpathSync(cur);
  } catch (err) {
    return { ok: false, reason: `cannot resolve target ${relPath}: ${err.message}` };
  }
  const prefix = baseReal.endsWith(path.sep) ? baseReal : baseReal + path.sep;
  if (!targetReal.startsWith(prefix)) {
    return { ok: false, reason: `refusing symlinked target outside temp root: ${relPath}` };
  }
  return { ok: true, targetPath: cur };
}

function copyRepoIntoTemp(root, { entries = REPO_COPY_ENTRIES } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-smoke-"));
  try {
    const work = path.join(tmp, "repo");
    fs.mkdirSync(work, { mode: 0o700 });
    const filter = (src) => {
      const base = path.basename(src);
      return base !== ".git" && base !== "node_modules";
    };
    for (const entry of entries) {
      const src = path.join(root, entry);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, path.join(work, entry), { recursive: true, verbatimSymlinks: true, filter });
    }
    return { tmp, work };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

export function makeTestEnv(execPath, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const name of STRIPPED_ENV_VARS) {
    for (const key of Object.keys(env)) {
      if (key === name || key.toUpperCase() === name) {
        delete env[key];
      }
    }
  }
  const binDir = path.dirname(execPath);
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const sep = path.delimiter;
  env[pathKey] = env[pathKey] ? `${binDir}${sep}${env[pathKey]}` : binDir;
  return env;
}

/**
 * Parse Node `--test-reporter=tap` stdout into summary counters and classified failures.
 * Only failures backed by `ERR_ASSERTION` / `AssertionError` without syntax or import
 * errors count as assertion failures.
 */
export function parseTapOutput(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  const summary = { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 };
  const seenSummary = new Set();
  for (const line of lines) {
    const m = /^# (tests|pass|fail|skipped|cancelled|todo) (\d+)$/.exec(line);
    if (m) {
      summary[m[1]] = Number(m[2]);
      seenSummary.add(m[1]);
    }
  }
  const summaryComplete = ["tests", "pass", "fail", "skipped", "cancelled"].every((k) => seenSummary.has(k));

  const assertionFailures = [];
  const otherFailures = [];
  const seenAssertion = new Set();

  for (let i = 0; i < lines.length; i++) {
    const notOk = /^(\s*)not ok\s+\d+(?:\s*-\s*(.*?))?\s*$/.exec(lines[i]);
    if (!notOk) continue;
    const rawName = (notOk[2] ?? "").trim() || "(unnamed test)";
    const name = rawName.replace(/\s+#\s+.*$/, "").trim() || rawName;
    let yamlText = "";
    let j = i + 1;
    const openYaml = j < lines.length ? /^(\s+)---$/.exec(lines[j]) : null;
    if (openYaml) {
      const yamlIndent = openYaml[1];
      const closeYaml = `${yamlIndent}...`;
      const yamlLines = [];
      j++;
      while (j < lines.length && lines[j] !== closeYaml) {
        yamlLines.push(lines[j]);
        j++;
      }
      yamlText = yamlLines.join("\n");
      i = j;
    }
    const isSubtestsFailed = /^\s+failureType:\s*['"]?subtestsFailed['"]?\s*$/m.test(yamlText);
    if (isSubtestsFailed) continue;

    const isSyntaxOrImport = SYNTAX_OR_IMPORT_RE.test(yamlText);
    const hasAssertionCode =
      /^\s+code:\s*['"]?ERR_ASSERTION['"]?\s*$/m.test(yamlText) ||
      /^\s+name:\s*['"]?AssertionError['"]?\s*$/m.test(yamlText) ||
      /^\s+error:\s*['"]?AssertionError\b/m.test(yamlText);

    if (hasAssertionCode && !isSyntaxOrImport) {
      if (!seenAssertion.has(name)) {
        seenAssertion.add(name);
        assertionFailures.push({ name, yaml: yamlText });
      }
    } else {
      const errMatch = /^\s+error:\s*(.+)$/m.exec(yamlText);
      const codeMatch = /^\s+code:\s*(.+)$/m.exec(yamlText);
      const detail = errMatch?.[1]?.trim() || codeMatch?.[1]?.trim() || (isSyntaxOrImport ? "syntax/import error" : "");
      otherFailures.push({ name, isSyntaxOrImport, detail });
    }
  }

  const summaryTotal = summary.pass + summary.fail + summary.skipped + summary.cancelled + summary.todo;
  const summaryCoherent =
    summaryComplete &&
    summary.tests > 0 &&
    summary.fail > 0 &&
    summary.cancelled === 0 &&
    summaryTotal === summary.tests;

  return { summary, summaryComplete, summaryCoherent, assertionFailures, otherFailures };
}

function summarizeStderr(stderr) {
  const text = String(stderr ?? "").trim();
  if (!text) return "";
  const firstMeaningful = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  return firstMeaningful.slice(0, 200);
}

const pendingKills = new WeakMap();

function isProcessGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function sendSignalToGroup(child, sig) {
  if (!child) return;
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch (err) {
      if (err && err.code === "ESRCH") return;
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(sig);
    } catch {
      // Already exited.
    }
  }
}

function destroyChildPipes(child) {
  try { child?.stdout?.destroy(); } catch {}
  try { child?.stderr?.destroy(); } catch {}
}

function killChildGroup(child) {
  if (!child) return Promise.resolve();
  const existing = pendingKills.get(child);
  if (existing) return existing;

  const isPosixGroup = process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0;
  const promise = new Promise((resolve) => {
    if (!isPosixGroup) {
      if (child.exitCode !== null || child.signalCode !== null) {
        destroyChildPipes(child);
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalate);
        clearTimeout(cap);
        destroyChildPipes(child);
        resolve();
      };
      child.once("close", finish);
      sendSignalToGroup(child, "SIGTERM");
      const escalate = setTimeout(() => sendSignalToGroup(child, "SIGKILL"), KILL_GRACE_MS);
      const cap = setTimeout(finish, KILL_GRACE_MS + 1500);
      return;
    }

    const pgid = child.pid;
    if (!isProcessGroupAlive(pgid) && (child.exitCode !== null || child.signalCode !== null)) {
      destroyChildPipes(child);
      resolve();
      return;
    }

    sendSignalToGroup(child, "SIGTERM");
    let killed = false;
    const graceDeadline = performance.now() + KILL_GRACE_MS;
    const capDeadline = graceDeadline + 1500;

    const poll = () => {
      const groupAlive = isProcessGroupAlive(pgid);
      const leaderDone = child.exitCode !== null || child.signalCode !== null;
      if (!groupAlive && leaderDone) {
        destroyChildPipes(child);
        resolve();
        return;
      }
      const now = performance.now();
      if (!killed && now >= graceDeadline) {
        killed = true;
        sendSignalToGroup(child, "SIGKILL");
      }
      if (now >= capDeadline) {
        if (!killed) sendSignalToGroup(child, "SIGKILL");
        destroyChildPipes(child);
        resolve();
        return;
      }
      setTimeout(poll, 25);
    };
    setTimeout(poll, 25);
  });

  pendingKills.set(child, promise);
  return promise;
}

function runNodeTestProcess(execPath, testFile, { cwd, env, timeoutMs, activeChildren, stoppingPromises, shouldAbort }) {
  return new Promise((resolve) => {
    if (shouldAbort()) {
      resolve({ aborted: true, exitCode: null, signal: null, timedOut: false, error: null, stdout: "", stderr: "" });
      return;
    }
    const child = spawn(execPath, ["--test", "--test-reporter=tap", testFile], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    activeChildren.add(child);

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let spawnError = null;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      const stopPromise = killChildGroup(child);
      stoppingPromises.add(stopPromise);
    }, timeoutMs);

    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const mustStop = timedOut || shouldAbort();
      const finalize = () => {
        activeChildren.delete(child);
        resolve({
          aborted: shouldAbort(),
          exitCode,
          signal,
          timedOut,
          error: spawnError,
          stdout,
          stderr,
        });
      };
      if (mustStop) {
        const stopPromise = killChildGroup(child);
        stoppingPromises.add(stopPromise);
        void stopPromise.then(finalize);
      } else {
        finalize();
      }
    };

    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stdoutBytes += buf.length;
        stdout += buf.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stderrBytes += buf.length;
        stderr += buf.toString("utf8");
      }
    });
    child.once("error", (err) => {
      spawnError = err;
    });
    child.once("close", (code, sig) => finish(code, sig));
  });
}

/**
 * Run selected mutants inside a disposable copy of `root`.
 * Runs each unique `testFile`'s unmutated baseline first so a broken or all-skipped
 * baseline is never misreported as a killed or survived mutant.
 */
export async function runMutantSmoke(
  root,
  {
    mutants = STRICT_MUTANTS,
    execPath = process.execPath,
    platform = process.platform,
    timeoutMs = DEFAULT_MUTANT_TIMEOUT_MS,
    env = process.env,
    handleSignals = true,
    copyEntries = REPO_COPY_ENTRIES,
  } = {},
) {
  const runEnv = makeTestEnv(execPath, env);
  const runnable = mutants.filter((m) => !(m.linuxOnly && platform !== "linux"));
  const results = [];
  const baselines = new Map();
  const activeChildren = new Set();
  const stoppingPromises = new Set();

  let interruptedSignal = null;
  const onSignal = (sig) => {
    if (interruptedSignal) return;
    interruptedSignal = sig;
    for (const child of [...activeChildren]) {
      stoppingPromises.add(killChildGroup(child));
    }
  };
  if (handleSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  let tmp = null;
  let work = null;
  try {
    if (runnable.length > 0) {
      ({ tmp, work } = copyRepoIntoTemp(root, { entries: copyEntries }));
    }

    // Run each unique baseline once before mutating anything.
    const uniqueTestFiles = [...new Set(runnable.map((m) => m.testFile))];
    for (const testFile of uniqueTestFiles) {
      if (interruptedSignal) break;
      const start = performance.now();
      const proc = await runNodeTestProcess(execPath, testFile, {
        cwd: work,
        env: runEnv,
        timeoutMs,
        activeChildren,
        stoppingPromises,
        shouldAbort: () => interruptedSignal !== null,
      });
      const durationMs = Math.round(performance.now() - start);
      if (proc.aborted) break;
      const parsed = parseTapOutput(proc.stdout);
      const { tests, pass, skipped } = parsed.summary;
      if (proc.timedOut) {
        baselines.set(testFile, { status: "failed", ok: false, exitCode: proc.exitCode, durationMs, error: "timeout" });
      } else if (proc.error) {
        baselines.set(testFile, { status: "failed", ok: false, exitCode: proc.exitCode, durationMs, error: proc.error.message });
      } else if (proc.signal !== null || proc.exitCode !== 0) {
        baselines.set(testFile, {
          status: "failed",
          ok: false,
          exitCode: proc.exitCode,
          signal: proc.signal,
          durationMs,
          error: summarizeStderr(proc.stderr) || undefined,
        });
      } else if (tests === 0 || (pass === 0 && skipped > 0)) {
        baselines.set(testFile, {
          status: "all-skipped",
          ok: false,
          exitCode: 0,
          tests,
          pass,
          skipped,
          durationMs,
        });
      } else {
        baselines.set(testFile, {
          status: "passed",
          ok: true,
          exitCode: 0,
          tests,
          pass,
          skipped,
          durationMs,
        });
      }
    }

    for (const m of mutants) {
      if (interruptedSignal) break;
      if (m.linuxOnly && platform !== "linux") {
        results.push({ id: m.id, group: m.group, status: "skipped", reason: "linux-only", durationMs: 0 });
        continue;
      }
      const baseline = baselines.get(m.testFile);
      if (baseline?.status === "all-skipped") {
        results.push({
          id: m.id,
          group: m.group,
          status: "baseline-skipped",
          testFile: m.testFile,
          baselineTests: baseline.tests,
          baselineSkipped: baseline.skipped,
          durationMs: 0,
        });
        continue;
      }
      if (!baseline?.ok) {
        results.push({
          id: m.id,
          group: m.group,
          status: "baseline-failed",
          testFile: m.testFile,
          baselineStatus: baseline?.exitCode ?? null,
          reason: baseline?.error,
          durationMs: 0,
        });
        continue;
      }

      const start = performance.now();
      const targetCheck = validateTargetPath(work, m.file);
      if (!targetCheck.ok) {
        if (targetCheck.missing) {
          results.push({ id: m.id, group: m.group, status: "drift", reason: targetCheck.reason, durationMs: 0 });
        } else {
          results.push({ id: m.id, group: m.group, status: "error", reason: targetCheck.reason, durationMs: 0 });
        }
        continue;
      }
      const targetPath = targetCheck.targetPath;
      const orig = fs.readFileSync(targetPath, "utf8");
      const count = countOccurrences(orig, m.old);
      const expected = m.matchCount ?? 1;
      if (count !== expected) {
        results.push({
          id: m.id,
          group: m.group,
          status: "drift",
          reason: `expected ${expected} match(es), found ${count} — update STRICT_MUTANTS`,
          durationMs: 0,
        });
        continue;
      }

      try {
        const mutated = expected === 1 ? orig.replace(m.old, () => m.replacement) : orig.replaceAll(m.old, () => m.replacement);
        fs.writeFileSync(targetPath, mutated, "utf8");
        const proc = await runNodeTestProcess(execPath, m.testFile, {
          cwd: work,
          env: runEnv,
          timeoutMs,
          activeChildren,
          stoppingPromises,
          shouldAbort: () => interruptedSignal !== null,
        });
        const durationMs = Math.round(performance.now() - start);
        if (proc.aborted) break;
        if (proc.timedOut) {
          results.push({ id: m.id, group: m.group, status: "error", reason: "timeout", durationMs });
        } else if (proc.error) {
          results.push({ id: m.id, group: m.group, status: "error", reason: proc.error.message, durationMs });
        } else if (proc.signal !== null) {
          results.push({ id: m.id, group: m.group, status: "error", reason: `signal ${proc.signal}`, durationMs });
        } else if (proc.exitCode === 0) {
          results.push({ id: m.id, group: m.group, status: "survived", durationMs });
        } else {
          const parsed = parseTapOutput(proc.stdout);
          const hasSyntaxInStderr = SYNTAX_OR_IMPORT_RE.test(proc.stderr);
          if (
            parsed.summaryComplete &&
            parsed.summaryCoherent &&
            parsed.otherFailures.length === 0 &&
            parsed.assertionFailures.length > 0 &&
            !hasSyntaxInStderr
          ) {
            results.push({
              id: m.id,
              group: m.group,
              status: "killed",
              exitCode: proc.exitCode,
              failedTests: parsed.assertionFailures.map((f) => f.name),
              durationMs,
            });
          } else {
            const firstOther = parsed.otherFailures[0];
            let detail;
            if (firstOther) {
              const prefix = parsed.assertionFailures.length > 0 ? "mixed failure — " : "";
              detail = `${prefix}non-assertion failure in "${firstOther.name}"${firstOther.detail ? `: ${firstOther.detail}` : ""}`;
            } else if (!parsed.summaryComplete) {
              detail = `incomplete TAP summary (exit ${proc.exitCode})`;
            } else if (!parsed.summaryCoherent) {
              const s = parsed.summary;
              detail = `incoherent TAP summary (tests=${s.tests}, fail=${s.fail}, cancelled=${s.cancelled})`;
            } else {
              detail =
                (hasSyntaxInStderr ? summarizeStderr(proc.stderr) : "") ||
                summarizeStderr(proc.stderr) ||
                `nonzero exit (${proc.exitCode}) without assertion failure`;
            }
            results.push({
              id: m.id,
              group: m.group,
              status: "error",
              exitCode: proc.exitCode,
              reason: detail,
              durationMs,
            });
          }
        }
      } finally {
        if (validateTargetPath(work, m.file).ok) {
          fs.writeFileSync(targetPath, orig, "utf8");
        }
      }
    }
  } finally {
    for (const child of [...activeChildren]) {
      stoppingPromises.add(killChildGroup(child));
    }
    if (stoppingPromises.size > 0) {
      await Promise.all([...stoppingPromises]);
    }
    if (handleSignals) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    if (tmp) {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  const countBy = (status) => results.filter((r) => r.status === status).length;
  const killed = countBy("killed");
  const survived = countBy("survived");
  const skipped = countBy("skipped");
  const drift = countBy("drift");
  const baselineFailed = countBy("baseline-failed");
  const baselineSkipped = countBy("baseline-skipped");
  const errors = countBy("error");
  return {
    strictState: "unverified",
    ok:
      interruptedSignal === null &&
      survived === 0 &&
      drift === 0 &&
      baselineFailed === 0 &&
      baselineSkipped === 0 &&
      errors === 0,
    ...(interruptedSignal ? { interrupted: interruptedSignal } : {}),
    total: results.length,
    killed,
    survived,
    skipped,
    drift,
    baselineFailed,
    baselineSkipped,
    errors,
    baselines: Object.fromEntries(baselines),
    results,
  };
}

export async function runSmokeSuite(
  root,
  { runContracts = true, contractScope = "all", runMutants = true, mutants = STRICT_MUTANTS, ...mutantOpts } = {},
) {
  const start = performance.now();
  const contracts = runContracts ? await runContractChecks(root, { mutants, scope: contractScope }) : null;
  const mutantReport = runMutants ? await runMutantSmoke(root, { mutants, ...mutantOpts }) : null;
  const ok = (contracts ? contracts.ok : true) && (mutantReport ? mutantReport.ok : true);
  return {
    strictState: "unverified",
    ok,
    ...(mutantReport?.interrupted ? { interrupted: mutantReport.interrupted } : {}),
    durationMs: Math.round(performance.now() - start),
    contracts,
    mutants: mutantReport,
  };
}

function parseCliArgs(argv) {
  const opts = {
    list: false,
    contracts: false,
    defaultContracts: false,
    mutants: false,
    json: false,
    help: false,
    groups: [],
    ids: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "--contracts") opts.contracts = true;
    else if (arg === "--default-contracts") opts.defaultContracts = true;
    else if (arg === "--mutants") opts.mutants = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--group") {
      if (i + 1 >= argv.length) throw new Error("--group requires a value");
      opts.groups.push(argv[++i]);
    } else if (arg === "--mutant") {
      if (i + 1 >= argv.length) throw new Error("--mutant requires a value");
      opts.ids.push(argv[++i]);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function selectMutants(opts) {
  const unknownGroups = opts.groups.filter((g) => !STRICT_MUTANT_GROUPS.includes(g));
  if (unknownGroups.length > 0) {
    throw new Error(`unknown group(s): ${unknownGroups.join(", ")} (valid: ${STRICT_MUTANT_GROUPS.join(", ")})`);
  }
  const allIds = new Set(STRICT_MUTANTS.map((m) => m.id));
  const unknownIds = opts.ids.filter((id) => !allIds.has(id));
  if (unknownIds.length > 0) {
    throw new Error(`unknown mutant(s): ${unknownIds.join(", ")}`);
  }
  if (opts.groups.length === 0 && opts.ids.length === 0) {
    return STRICT_MUTANTS;
  }
  const groupSet = new Set(opts.groups);
  const idSet = new Set(opts.ids);
  return STRICT_MUTANTS.filter((m) => groupSet.has(m.group) || idSet.has(m.id));
}

function formatHuman(report) {
  const lines = [`strict-smoke-runner (strictState: ${report.strictState})`];
  if (report.contracts) {
    lines.push(`Contracts (${report.contracts.scope}): ${report.contracts.passed}/${report.contracts.total} passed`);
    for (const c of report.contracts.checks) {
      lines.push(`  ${c.ok ? "PASS" : "FAIL"} ${c.id}${c.error ? ` — ${c.error}` : ""}`);
    }
  }
  if (report.mutants) {
    const m = report.mutants;
    lines.push(
      `Mutants: ${m.killed} killed, ${m.survived} survived, ${m.skipped} skipped, ${m.drift} drift, ${m.baselineFailed} baseline-failed, ${m.baselineSkipped} baseline-skipped, ${m.errors} error`,
    );
    for (const r of m.results) {
      const detail =
        r.status === "killed" && r.failedTests?.length
          ? ` — caught by "${r.failedTests[0]}"${r.failedTests.length > 1 ? ` (+${r.failedTests.length - 1} more)` : ""}`
          : r.reason
            ? ` — ${r.reason}`
            : "";
      lines.push(`  ${r.status.toUpperCase().padEnd(16)} ${r.id} (${r.group}, ${r.durationMs}ms)${detail}`);
    }
    if (m.interrupted) {
      lines.push(`Interrupted by ${m.interrupted}`);
    }
  }
  lines.push(`Overall: ${report.ok ? "PASS" : "FAIL"} (${report.durationMs}ms)`);
  return lines.join("\n");
}

function usageText() {
  return [
    "Usage: node test/strict-smoke-runner.mjs [options]",
    "",
    "Opt-in offline mutant and contract-drift smoke runner for the strict tier (sts-pue1).",
    "Strict status remains unverified.",
    "",
    "Options:",
    "  --list                List configured mutant groups and IDs",
    "  --contracts           Run all cross-module contract checks (default + opt-in)",
    "  --default-contracts   Run only default-safe contract checks (no source-text checks)",
    "  --mutants             Run only mutation smoke checks (in a temp copy)",
    "  --group <name>        Filter mutants by group (repeatable)",
    "  --mutant <id>         Filter mutants by ID (repeatable)",
    "  --json                Emit structured JSON output",
    "  --help, -h            Show this help",
  ].join("\n");
}

async function main(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`strict-smoke-runner: ${err.message}\n${usageText()}`);
    return 2;
  }
  if (opts.help) {
    console.log(usageText());
    return 0;
  }
  let selected;
  try {
    selected = selectMutants(opts);
  } catch (err) {
    console.error(`strict-smoke-runner: ${err.message}`);
    return 2;
  }
  const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  if (opts.list) {
    const payload = {
      strictState: "unverified",
      groups: STRICT_MUTANT_GROUPS,
      mutants: selected.map(({ id, group, file, testFile, linuxOnly }) => ({ id, group, file, testFile, linuxOnly })),
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Groups: ${payload.groups.join(", ")}`);
      for (const m of payload.mutants) {
        console.log(`  ${m.id} (${m.group}${m.linuxOnly ? ", linux" : ""}) -> ${m.file}`);
      }
    }
    return 0;
  }
  const bothDefault = !opts.contracts && !opts.defaultContracts && !opts.mutants;
  const runContracts = bothDefault || opts.contracts || opts.defaultContracts;
  const contractScope = opts.defaultContracts && !opts.contracts && !bothDefault ? "default" : "all";
  const runMutants = bothDefault || opts.mutants;
  const report = await runSmokeSuite(root, { runContracts, contractScope, runMutants, mutants: selected });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHuman(report));
  }
  if (report.interrupted === "SIGINT") return 130;
  if (report.interrupted === "SIGTERM") return 143;
  return report.ok ? 0 : 1;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
