import fs from "node:fs";

// Durable strict store adapters admit ext4 only (decision F1,
// docs/strict-filesystem-boundary.md): the statfs magic must be EXT4_MAGIC
// and, because that magic is shared by ext2 and ext3, the mountinfo entry of
// the mount holding the directory must name ext4. Everything else is refused,
// including any type this file doesn't name. A future Tier A Windows-side
// anti-rollback anchor on DrvFS (docs/strict-anti-rollback.md) must use its
// own dedicated anchor adapter rather than reusing or exempting these
// durable store adapters.
const EXT4_MAGIC = 0xef53; // EXT4_SUPER_MAGIC (also ext2/ext3)
// Names for refusal copy only; the allowlist above decides. Linux UAPI
// include/uapi/linux/magic.h constants.
const REFUSED_FILESYSTEMS = new Map([
  [0x01021997, "9p/DrvFS"], // V9FS_MAGIC (WSL2 reports Windows-backed DrvFS as 9p)
  [0x6969, "NFS"],          // NFS_SUPER_MAGIC
  [0x517b, "SMB"],          // SMB_SUPER_MAGIC
  [0xff534d42, "CIFS/SMB"], // CIFS_SUPER_MAGIC
  [0xfe534d42, "SMB2"],     // SMB2_SUPER_MAGIC
  [0x65735546, "FUSE"],     // FUSE_SUPER_MAGIC
  [0x01021994, "tmpfs"],    // TMPFS_MAGIC
  [0x58465342, "XFS"],      // XFS_SUPER_MAGIC (F1: only after it is measured)
  [0x9123683e, "Btrfs"],    // BTRFS_SUPER_MAGIC (F1: only after it is measured)
  [0x794c7630, "overlayfs"], // OVERLAYFS_SUPER_MAGIC
]);
const ONLY = "only ext4 is allowed";

// The filesystem type mountinfo names for the mount holding `directory`,
// found through the open descriptor's mnt_id, or null when it can't be read.
export function mountFilesystemType(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NONBLOCK);
    const ids = [...fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").matchAll(/^mnt_id:[ \t]*([0-9]+)$/gm)];
    if (ids.length !== 1) return null;
    const rows = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(row => row.startsWith(ids[0][1] + " "));
    if (rows.length !== 1) return null;
    const fields = rows[0].split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator < 6 || fields.length < separator + 4) return null;
    return /^[A-Za-z0-9._-]{1,64}$/.test(fields[separator + 1]) ? fields[separator + 1] : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// What the store refuses, for the copy, or null for ext4. Unknown types are refused.
function refusedFilesystem(directory, type) {
  if (type !== EXT4_MAGIC) {
    return `${REFUSED_FILESYSTEMS.get(type) ?? `an unrecognized filesystem (0x${type.toString(16)})`} (${ONLY})`;
  }
  const mounted = mountFilesystemType(directory);
  if (mounted === null) throw Error("strict store filesystem is unavailable");
  return mounted === "ext4" ? null : `${mounted} (${ONLY})`;
}

export function requireStoreFilesystem(directory) {
  let type;
  try {
    type = fs.statfsSync(directory).type;
  } catch {
    throw Error("strict store filesystem is unavailable");
  }
  if (!Number.isInteger(type)) throw Error("strict store filesystem is unavailable");
  // f_type is unsigned; a 32-bit signed field sign-extends CIFS and SMB2 (sts-cqmf).
  const refused = refusedFilesystem(directory, type >>> 0);
  if (refused) throw Error(`strict stores refuse ${refused}`);
}
