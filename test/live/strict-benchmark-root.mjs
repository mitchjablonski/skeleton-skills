// Fixture metadata only. Neither an admission check nor proof of durability.
import fs from "node:fs";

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
