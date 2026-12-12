// Scratch roots for tests that need an admitted strict store. Decision F1
// (docs/strict-filesystem-boundary.md) admits ext4 only, and some hosts keep
// /tmp on tmpfs, so these tests never assume os.tmpdir() is ext4.
//
// The root is SKEL_TEST_STORE_ROOT when set, otherwise os.tmpdir() when it is
// ext4, otherwise /var/tmp when that is ext4. Nothing falls back to a
// filesystem the stores refuse. With no ext4 root, tests registered with
// storeTest skip with a reason naming the variable, except under CI (CI or
// GITHUB_ACTIONS set), where they fail with that reason, so a runner that
// lost ext4 can't skip the F1 suite quietly. Tests that need no real store
// (parsers, mocks, injected seams) use plain node:test and always run.
import test from 'node:test';
import os from 'node:os';
import { observeStoreFilesystem } from '../lib/strict-storage-filesystem.mjs';

export function isExt4(dir) {
  try {
    const { type, mountType } = observeStoreFilesystem(dir);
    return Number.isInteger(type) && (type >>> 0) === 0xef53 && mountType === 'ext4';
  } catch {
    return false;
  }
}

const truthy = (value) => value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';

/**
 * The root choice, with the host injected: { root, skip, fail }. root is a
 * directory or null; skip and fail are false or the reason. Exported for tests.
 */
export function chooseStoreRoot({ platform = process.platform, env = process.env, tmpdir = os.tmpdir(), ext4 = isExt4 } = {}) {
  // Stores are Linux-only and their tests already skip elsewhere.
  if (platform !== 'linux') return { root: tmpdir, skip: false, fail: false };
  const none = (reason) => truthy(env.CI) || truthy(env.GITHUB_ACTIONS)
    ? { root: null, skip: false, fail: `${reason}. CI requires an ext4 store root` }
    : { root: null, skip: reason, fail: false };
  const override = env.SKEL_TEST_STORE_ROOT;
  if (override !== undefined) {
    return ext4(override) ? { root: override, skip: false, fail: false }
      : none(`SKEL_TEST_STORE_ROOT (${override}) is not an ext4 directory; strict stores admit ext4 only (F1)`);
  }
  for (const root of [tmpdir, '/var/tmp']) if (ext4(root)) return { root, skip: false, fail: false };
  return none('no ext4 scratch root (os.tmpdir() and /var/tmp are not ext4); set SKEL_TEST_STORE_ROOT to an ext4 directory. Strict stores admit ext4 only (F1)');
}

const chosen = chooseStoreRoot();

/** false, or the reason store tests skip on this host. */
export const STORE_ROOT_SKIP = chosen.skip;

/** The ext4 scratch root. Throws when there is none (the tests using it skip or fail first). */
export function storeRoot() {
  if (chosen.root === null) throw new Error(chosen.skip || chosen.fail);
  return chosen.root;
}

/**
 * node:test's test() for tests that need an admitted store: skipped with the
 * reason when there is no ext4 root, or failed with it under CI.
 */
export function storeTest(name, options, fn) {
  if (typeof options === 'function') [options, fn] = [{}, options];
  if (options?.skip || (!chosen.skip && !chosen.fail)) return test(name, options, fn);
  if (chosen.fail) return test(name, options, () => { throw new Error(chosen.fail); });
  return test(name, { ...options, skip: chosen.skip }, fn);
}
