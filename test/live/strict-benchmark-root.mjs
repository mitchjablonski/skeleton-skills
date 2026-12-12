// Fixture metadata only. Neither an admission check nor proof of durability.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// The production parser (lib/strict-storage-filesystem.mjs), so the synthetic
// mountinfo tests in test/strict-benchmark-root.test.mjs cover the store check.
export { parseMountType as mountType } from "../../lib/strict-storage-filesystem.mjs";
import { parseMountType } from "../../lib/strict-storage-filesystem.mjs";

// Names such as "linux-tmp" and "mounted-workspace" describe the caller's
// choice. Collect both observations against the same open fixture directory.
export function observeFilesystem(root) {
  const observed = { mountType: null, statfsMagic: null };
  let fd;
  try {
    fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const { type } = fs.statfsSync(`/proc/self/fd/${fd}`);
      if (Number.isSafeInteger(type)) observed.statfsMagic = "0x" + type.toString(16);
    } catch { /* Keep the independent mountinfo observation. */ }
    observed.mountType = parseMountType(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"),
      fs.readFileSync("/proc/self/mountinfo", "utf8"));
  } catch { /* Missing observations remain explicit. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return observed;
}

export function allocateTemp(parent, label) {
  const realParent = fs.realpathSync(parent);
  if (!fs.statSync(realParent).isDirectory()) throw Error("fixture parent is not a directory");
  const marker = randomUUID();
  const root = fs.mkdtempSync(path.join(realParent, `.strict-perf-${label}-`));
  return { root, realParent, marker, marked: false };
}
export function cleanupOwned(temp) {
  // A marker write can fail after creating a partial file. Never recurse
  // without a completed marker, even if the partial contents happen to match.
  if (!temp.marked) {
    fs.rmdirSync(temp.root);
    return !fs.existsSync(temp.root);
  }
  const root = fs.realpathSync(temp.root);
  if (!root.startsWith(`${temp.realParent}${path.sep}`)
    || !path.basename(root).startsWith(".strict-perf-")
    || fs.readFileSync(path.join(root, ".strict-perf-owner"), "utf8") !== temp.marker) {
    throw Error("refusing to clean unexpected benchmark path");
  }
  fs.rmSync(root, { recursive: true, force: false });
  return !fs.existsSync(root);
}
