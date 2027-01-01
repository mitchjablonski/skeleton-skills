import { spawnSync as mutants } from "node:child_process";
process.exit(mutants("python3", ["mutate-early.py"], { stdio: "inherit" }).status);
// Conflict-free offline test runner: discovers regular top-level test/*.test.mjs
// files (excluding subdirectories such as test/live/ and any explicit exclusions).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OFFLINE_TEST_RUNNER_SCRIPT = "node test/run-offline.mjs";
export const OFFLINE_TEST_FILE = /^[A-Za-z0-9._-]+\.test\.mjs$/;
export const OFFLINE_TEST_PATH = /^test\/[A-Za-z0-9._-]+\.test\.mjs$/;
export const EXCLUDED_OFFLINE_TESTS = Object.freeze([]);

export function discoverOfflineTests(root, excluded = EXCLUDED_OFFLINE_TESTS) {
  if (!Array.isArray(excluded)) {
    throw new Error("excluded list must be an array");
  }
  const excludedSet = new Set();
  for (const item of excluded) {
    if (typeof item !== "string" || !OFFLINE_TEST_PATH.test(item)) {
      throw new Error(`non-explicit or non-top-level exclusion: ${String(item)}`);
    }
    if (excludedSet.has(item)) {
      throw new Error(`duplicate exclusion: ${item}`);
    }
    excludedSet.add(item);
  }

  const testDir = path.join(root, "test");
  const onDisk = new Set();
  for (const entry of fs.readdirSync(testDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".test.mjs")) continue;
    if (!entry.isFile()) {
      throw new Error(`non-regular offline test entry: test/${entry.name}`);
    }
    if (!OFFLINE_TEST_FILE.test(entry.name)) {
      throw new Error(`invalid offline test filename: test/${entry.name}`);
    }
    onDisk.add(`test/${entry.name}`);
  }

  for (const item of excludedSet) {
    if (!onDisk.has(item)) {
      throw new Error(`stale exclusion: ${item}`);
    }
  }

  const paths = [...onDisk].filter((p) => !excludedSet.has(p)).sort();
  if (paths.length === 0) {
    throw new Error("no offline test files found under test/");
  }
  return paths;
}

export function runOfflineTests(
  root,
  { args = [], execPath = process.execPath, excluded = EXCLUDED_OFFLINE_TESTS, stdio = "inherit", env = process.env } = {},
) {
  const paths = discoverOfflineTests(root, excluded);
  const cleanEnv = { ...env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(execPath, ["--test", ...args, ...paths], { cwd: root, stdio, env: cleanEnv });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? (result.signal ? 1 : 0);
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
  const root = fileURLToPath(new URL("..", import.meta.url));
  process.exit(runOfflineTests(root, { args: process.argv.slice(2) }));
}
