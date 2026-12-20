// Opt-in offline mutant and contract-drift smoke runner for the strict tier (sts-pue1).
// Deliberately NOT named *.test.mjs so default `npm test` (test/run-offline.mjs)
// never discovers or slows down on mutation runs.
//
// Strict status remains `unverified`: passing this offline smoke suite proves
// only that selected contract checks agree and selected deliberate regressions
// are caught by the existing offline test files in a disposable copy.
import { spawnSync } from "node:child_process";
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
    old: "if accept() is not True:",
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

/** Run fast, side-effect-free cross-module contract checks against `root`. */
export async function runContractChecks(root, { mutants = STRICT_MUTANTS } = {}) {
  const checks = [];
  async function check(id, fn) {
    const start = performance.now();
    try {
      await fn();
      checks.push({ id, ok: true, durationMs: Math.round(performance.now() - start) });
    } catch (err) {
      checks.push({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - start),
      });
    }
  }

  await check("strict-bootstrap-codes-parity", async () => {
    const plan = readUtf8(root, "lib/strict-bootstrap-plan.py");
    const launcher = readUtf8(root, "lib/strict-launcher.py");
    const phases = parsePyStringTuple(plan, "PHASES");
    const codes = parsePyStringTuple(plan, "_CODES");
    const storePhases = new Set(parsePyStringTuple(plan, "_STORE_PHASES"));
    const adapters = parsePyDictBody(launcher, "_ADAPTERS");
    const deadlines = parsePyDictBody(launcher, "_DEADLINES");

    if (!sameKeySet(phases, [...adapters.keys()])) {
      throw new Error(`_ADAPTERS keys [${[...adapters.keys()].join(", ")}] != PHASES [${phases.join(", ")}]`);
    }
    if (!sameKeySet(phases, [...deadlines.keys()])) {
      throw new Error(`_DEADLINES keys [${[...deadlines.keys()].join(", ")}] != PHASES [${phases.join(", ")}]`);
    }

    const statusMod = await import(pathToFileURL(path.join(root, "lib/strict-bootstrap-status.mjs")).href);
    for (const phase of phases) {
      for (const code of [...codes, "store-outcome-unknown"]) {
        for (const cleanup of CLEANUP_STATES) {
          const allowCode = code !== "store-outcome-unknown" || storePhases.has(phase);
          const allowCleanup =
            (phase !== "preflight" || cleanup === "not-started" || cleanup === "unproven") &&
            (cleanup !== "not-started" || phase === "preflight" || phase === "directories") &&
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

  await check("strict-launcher-slots-unattached", () => {
    const plan = readUtf8(root, "lib/strict-bootstrap-plan.py");
    const launcher = readUtf8(root, "lib/strict-launcher.py");
    const phases = parsePyStringTuple(plan, "PHASES");
    const adapters = parsePyDictBody(launcher, "_ADAPTERS");
    const expected = new Map([
      ["preflight", "_PREFLIGHT"],
      ["directories", "_DIRECTORIES"],
    ]);
    for (const phase of phases) {
      const want = expected.get(phase) ?? "None";
      const got = adapters.get(phase);
      if (got !== want) {
        throw new Error(`_ADAPTERS["${phase}"] is ${got}, expected ${want}`);
      }
    }
  });

  await check("strict-non-reaping-poll-guard", () => {
    for (const rel of ["lib/strict-launcher-console.py", "lib/strict-launcher-readiness.py"]) {
      const src = readUtf8(root, rel);
      if (src.includes(".poll(")) {
        throw new Error(`${rel} contains .poll(`);
      }
    }
  });

  await check("strict-isolation-allowlist-parity", () => {
    const skel = readUtf8(root, "bin/skel.mjs");
    const pkg = readUtf8(root, "package.json");
    for (const [rel, text] of [["bin/skel.mjs", skel], ["package.json", pkg]]) {
      for (const forbidden of ["strict-launcher-", "strict-pinned-exec"]) {
        if (text.includes(forbidden)) {
          throw new Error(`${rel} references ${forbidden}`);
        }
      }
    }
    const statusSrc = readUtf8(root, "lib/strict-status.mjs");
    if (!statusSrc.includes('"unverified"')) {
      throw new Error("lib/strict-status.mjs missing unverified state");
    }
  });

  await check("strict-offline-runner-exclusion", () => {
    const discovered = discoverOfflineTests(root);
    if (discovered.includes("test/strict-smoke-runner.mjs")) {
      throw new Error("test/strict-smoke-runner.mjs must not be discovered by run-offline.mjs");
    }
    if (!discovered.includes("test/strict-smoke-runner.test.mjs")) {
      throw new Error("test/strict-smoke-runner.test.mjs must be discovered by run-offline.mjs");
    }
  });

  await check("strict-mutant-target-drift", () => {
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
      const src = fs.readFileSync(filePath, "utf8");
      const count = countOccurrences(src, m.old);
      const expected = m.matchCount ?? 1;
      if (count !== expected) {
        failures.push(`${m.id}: expected ${expected} match(es) in ${m.file}, found ${count}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(failures.join("; "));
    }
  });

  const failed = checks.filter((c) => !c.ok).length;
  return {
    strictState: "unverified",
    ok: failed === 0,
    total: checks.length,
    passed: checks.length - failed,
    failed,
    checks,
  };
}

function copyRepoIntoTemp(root) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strict-smoke-"));
  const work = path.join(tmp, "repo");
  fs.mkdirSync(work, { mode: 0o700 });
  const filter = (src) => {
    const base = path.basename(src);
    return base !== ".git" && base !== "node_modules";
  };
  for (const entry of REPO_COPY_ENTRIES) {
    const src = path.join(root, entry);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(work, entry), { recursive: true, filter });
  }
  return { tmp, work };
}

function makeTestEnv(execPath, baseEnv) {
  const env = { ...baseEnv };
  delete env.NODE_TEST_CONTEXT;
  const binDir = path.dirname(execPath);
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const sep = path.delimiter;
  env[pathKey] = env[pathKey] ? `${binDir}${sep}${env[pathKey]}` : binDir;
  return env;
}

/**
 * Run selected mutants inside a disposable copy of `root`.
 * Runs each unique `testFile`'s unmutated baseline first so a broken baseline
 * is never misreported as a killed mutant.
 */
export function runMutantSmoke(
  root,
  {
    mutants = STRICT_MUTANTS,
    execPath = process.execPath,
    platform = process.platform,
    timeoutMs = DEFAULT_MUTANT_TIMEOUT_MS,
    env = process.env,
  } = {},
) {
  const runEnv = makeTestEnv(execPath, env);
  const runnable = mutants.filter((m) => !(m.linuxOnly && platform !== "linux"));
  const results = [];
  const baselines = new Map();

  let tmp = null;
  let work = null;
  try {
    if (runnable.length > 0) {
      ({ tmp, work } = copyRepoIntoTemp(root));
    }

    // Run each unique baseline once before mutating anything.
    const uniqueTestFiles = [...new Set(runnable.map((m) => m.testFile))];
    for (const testFile of uniqueTestFiles) {
      const start = performance.now();
      const proc = spawnSync(execPath, ["--test", testFile], {
        cwd: work,
        env: runEnv,
        encoding: "utf8",
        timeout: timeoutMs,
      });
      const ok = !proc.error && proc.status === 0;
      baselines.set(testFile, {
        ok,
        status: proc.status,
        durationMs: Math.round(performance.now() - start),
        error: proc.error ? proc.error.message : undefined,
      });
    }

    for (const m of mutants) {
      if (m.linuxOnly && platform !== "linux") {
        results.push({ id: m.id, group: m.group, status: "skipped", reason: "linux-only", durationMs: 0 });
        continue;
      }
      const baseline = baselines.get(m.testFile);
      if (!baseline?.ok) {
        results.push({
          id: m.id,
          group: m.group,
          status: "baseline-failed",
          testFile: m.testFile,
          baselineStatus: baseline?.status ?? null,
          durationMs: 0,
        });
        continue;
      }

      const start = performance.now();
      const targetPath = path.join(work, m.file);
      if (!fs.existsSync(targetPath)) {
        results.push({ id: m.id, group: m.group, status: "drift", reason: `missing ${m.file}`, durationMs: 0 });
        continue;
      }
      const orig = fs.readFileSync(targetPath, "utf8");
      const count = countOccurrences(orig, m.old);
      const expected = m.matchCount ?? 1;
      if (count !== expected) {
        results.push({
          id: m.id,
          group: m.group,
          status: "drift",
          reason: `expected ${expected} match(es), found ${count}`,
          durationMs: 0,
        });
        continue;
      }

      try {
        const mutated = expected === 1 ? orig.replace(m.old, () => m.replacement) : orig.replaceAll(m.old, () => m.replacement);
        fs.writeFileSync(targetPath, mutated, "utf8");
        const proc = spawnSync(execPath, ["--test", m.testFile], {
          cwd: work,
          env: runEnv,
          encoding: "utf8",
          timeout: timeoutMs,
        });
        const durationMs = Math.round(performance.now() - start);
        if (proc.error && proc.error.code === "ETIMEDOUT") {
          results.push({ id: m.id, group: m.group, status: "killed", reason: "timeout", durationMs });
        } else if (proc.error) {
          results.push({ id: m.id, group: m.group, status: "error", reason: proc.error.message, durationMs });
        } else if (proc.status !== 0) {
          results.push({ id: m.id, group: m.group, status: "killed", exitCode: proc.status, durationMs });
        } else {
          results.push({ id: m.id, group: m.group, status: "survived", durationMs });
        }
      } finally {
        fs.writeFileSync(targetPath, orig, "utf8");
      }
    }
  } finally {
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
  const errors = countBy("error");
  return {
    strictState: "unverified",
    ok: survived === 0 && drift === 0 && baselineFailed === 0 && errors === 0,
    total: results.length,
    killed,
    survived,
    skipped,
    drift,
    baselineFailed,
    errors,
    baselines: Object.fromEntries(baselines),
    results,
  };
}

export async function runSmokeSuite(root, { runContracts = true, runMutants = true, mutants = STRICT_MUTANTS, ...mutantOpts } = {}) {
  const start = performance.now();
  const contracts = runContracts ? await runContractChecks(root, { mutants }) : null;
  const mutantReport = runMutants ? runMutantSmoke(root, { mutants, ...mutantOpts }) : null;
  const ok = (contracts ? contracts.ok : true) && (mutantReport ? mutantReport.ok : true);
  return {
    strictState: "unverified",
    ok,
    durationMs: Math.round(performance.now() - start),
    contracts,
    mutants: mutantReport,
  };
}

function parseCliArgs(argv) {
  const opts = {
    list: false,
    contracts: false,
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
    lines.push(`Contracts: ${report.contracts.passed}/${report.contracts.total} passed`);
    for (const c of report.contracts.checks) {
      lines.push(`  ${c.ok ? "PASS" : "FAIL"} ${c.id}${c.error ? ` — ${c.error}` : ""}`);
    }
  }
  if (report.mutants) {
    const m = report.mutants;
    lines.push(`Mutants: ${m.killed} killed, ${m.survived} survived, ${m.skipped} skipped, ${m.drift} drift, ${m.baselineFailed} baseline-failed, ${m.errors} error`);
    for (const r of m.results) {
      lines.push(`  ${r.status.toUpperCase().padEnd(15)} ${r.id} (${r.group}, ${r.durationMs}ms)${r.reason ? ` — ${r.reason}` : ""}`);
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
    "  --list            List configured mutant groups and IDs",
    "  --contracts       Run only cross-module contract checks",
    "  --mutants         Run only mutation smoke checks (in a temp copy)",
    "  --group <name>    Filter mutants by group (repeatable)",
    "  --mutant <id>     Filter mutants by ID (repeatable)",
    "  --json            Emit structured JSON output",
    "  --help, -h        Show this help",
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
  const bothDefault = !opts.contracts && !opts.mutants;
  const runContracts = bothDefault || opts.contracts;
  const runMutants = bothDefault || opts.mutants;
  const report = await runSmokeSuite(root, { runContracts, runMutants, mutants: selected });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHuman(report));
  }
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
