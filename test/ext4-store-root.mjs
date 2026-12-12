// Scratch roots for tests that need an admitted strict store. Decision F1
// (docs/strict-filesystem-boundary.md) admits ext4 only, and some hosts keep
// /tmp on tmpfs, so these tests never assume os.tmpdir() is ext4.
//
// The root is SKEL_TEST_STORE_ROOT when set, otherwise os.tmpdir() when it is
// ext4, otherwise /var/tmp when that is ext4. With no ext4 root, tests that
// use storeTest skip with a reason naming the variable; nothing falls back to
// a filesystem the stores refuse. Tests of the refusal itself use tmpfs or
// mocks on purpose and don't need this.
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

function choose() {
  // Stores are Linux-only and their tests already skip elsewhere.
  if (process.platform !== 'linux') return { root: os.tmpdir(), skip: false };
  const override = process.env.SKEL_TEST_STORE_ROOT;
  if (override !== undefined) {
    return isExt4(override) ? { root: override, skip: false }
      : { root: null, skip: `SKEL_TEST_STORE_ROOT (${override}) is not an ext4 directory; strict stores admit ext4 only (F1)` };
  }
  for (const root of [os.tmpdir(), '/var/tmp']) if (isExt4(root)) return { root, skip: false };
  return { root: null, skip: 'no ext4 scratch root (os.tmpdir() and /var/tmp are not ext4); set SKEL_TEST_STORE_ROOT to an ext4 directory. Strict stores admit ext4 only (F1)' };
}

const chosen = choose();

/** false, or the reason store tests skip on this host. */
export const STORE_ROOT_SKIP = chosen.skip;

/** The ext4 scratch root. Throws when there is none (the tests using it skip first). */
export function storeRoot() {
  if (chosen.root === null) throw new Error(STORE_ROOT_SKIP);
  return chosen.root;
}

/** node:test's test(), skipped with STORE_ROOT_SKIP when there is no ext4 root. */
export function storeTest(name, options, fn) {
  if (typeof options === 'function') [options, fn] = [{}, options];
  if (!STORE_ROOT_SKIP || options?.skip) return test(name, options, fn);
  return test(name, { ...options, skip: STORE_ROOT_SKIP }, fn);
}
