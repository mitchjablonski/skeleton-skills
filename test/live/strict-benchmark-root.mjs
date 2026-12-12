// Fixture metadata only. Neither an admission check nor proof of durability.
import fs from "node:fs";

export function mountType(fdInfo, mountInfo) {
  const ids = [...fdInfo.matchAll(/^mnt_id:[ \t]*([0-9]+)$/gm)];
  if (ids.length !== 1) return null;
  const rows = mountInfo.split("\n").filter(row => row.startsWith(ids[0][1] + " "));
  if (rows.length !== 1) return null;
  const fields = rows[0].split(" ");
  const separator = fields.indexOf("-", 6);
  if (separator < 6 || fields.length < separator + 4) return null;
  const type = fields[separator + 1];
  return /^[A-Za-z0-9._-]{1,64}$/.test(type) ? type : null;
}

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
    observed.mountType = mountType(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"),
      fs.readFileSync("/proc/self/mountinfo", "utf8"));
  } catch { /* Missing observations remain explicit. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return observed;
}
