import fs from "node:fs";
import { matchesStoreMount } from "./strict-store-mount.mjs";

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

// The same check runs before access and after mkdir or publication.
const RECOVERY = "Could not verify the store. A write may already have completed. Do not manually move or copy the store. Verify its state through outside-host recovery before retrying.";

function disallowedMessage(refused, operation) {
  if (operation === "create") {
    return `strict stores refuse ${refused}. No store directory was created. For a new strict setup, choose a directory on ext4 (for example inside your Linux/WSL filesystem, separate from any future Windows-side anti-rollback anchor).`;
  }
  return `strict stores refuse ${refused}. ${RECOVERY}`;
}

function changedMessage(operation) {
  if (operation === "create") {
    return "strict store directory changed while it was checked. No store directory was created.";
  }
  return `strict store directory changed while it was checked. ${RECOVERY}`;
}

function unavailableMessage(operation) {
  if (operation === "create") {
    return "strict store filesystem is unavailable. No store directory was created. Verify the target path is on a readable ext4 filesystem before creating a new strict store.";
  }
  return `strict store filesystem is unavailable. ${RECOVERY}`;
}

// The filesystem type mountinfo names for one open descriptor: exactly one
// mnt_id line in its fdinfo, exactly one mountinfo row with that id, and a
// plain type name after the " - " separator. Anything else is null. The
// benchmark fixture (test/live/strict-benchmark-root.mjs) uses this parser too.
export function parseMountType(fdInfo, mountInfo) {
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

// One observation through one descriptor: the directory is opened once with
// O_NOFOLLOW, and both the statfs magic (through /proc/self/fd/<fd>) and the
// mountinfo type (through that fd's mnt_id) describe that same open directory.
// The descriptor is closed on every path. Throws when the directory can't be
// opened or statfs fails; mountType is null when mountinfo can't settle it.
function withStoreDirectory(directory, inspect) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    return inspect(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function observeStoreFilesystem(directory) {
  return withStoreDirectory(directory, fd => {
    const { type } = fs.statfsSync(`/proc/self/fd/${fd}`);
    let mountType = null;
    try {
      mountType = parseMountType(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"), fs.readFileSync("/proc/self/mountinfo", "utf8"));
    } catch { /* stays null */ }
    const { dev, ino } = fs.fstatSync(fd);
    return { type, mountType, dev, ino };
  });
}

// F5 preflight only. Host configuration and adapter integration remain open.
// The earlier lstat and the host expectation are both mandatory. Never infer
// the latter from a path, a project file or the observed mountinfo row.
export function verifyExpectedStoreMount(directory, identity, expected) {
  try {
    return withStoreDirectory(directory, fd => {
      const link = `/proc/self/fd/${fd}`;
      const { dev, ino } = fs.fstatSync(fd);
      if (identity?.dev !== dev || identity?.ino !== ino ||
          fs.statfsSync(link).type !== EXT4_MAGIC || fs.readlinkSync(link) !== directory) return false;
      const fdInfo = fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
      const mountInfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
      return matchesStoreMount({ directory, dev, fdInfo, mountInfo }, expected);
    });
  } catch {
    return false;
  }
}

const UNAVAILABLE = Symbol("unavailable");

// What the store refuses, for the copy, null for ext4, or UNAVAILABLE when
// mountinfo can't name the ext4-magic mount. Unknown types are refused.
function refusedFilesystem(type, mountType) {
  if (type !== EXT4_MAGIC) {
    return `${REFUSED_FILESYSTEMS.get(type) ?? `an unrecognized filesystem (0x${type.toString(16)})`} (${ONLY})`;
  }
  if (mountType === null) return UNAVAILABLE;
  return mountType === "ext4" ? null : `${mountType} (${ONLY})`;
}

// `operation` is "create" (before mkdir) or "open" (access and every recheck),
// and picks the copy. `identity`, when given, is the caller's earlier lstat of `directory`: the
// observed descriptor must be that same directory (dev and ino), or the check
// refuses, so the ownership check and the filesystem check describe one inode.
export function requireStoreFilesystem(directory, options) {
  const operation = options && typeof options === "object" ? options.operation : undefined;
  if (operation !== "create" && operation !== "open") {
    throw Error("strict store filesystem check requires create or open operation");
  }
  const identity = options.identity;
  let type, mountType, dev, ino;
  try {
    ({ type, mountType, dev, ino } = observeStoreFilesystem(directory));
  } catch {
    throw Error(unavailableMessage(operation));
  }
  if (identity !== undefined && (identity?.dev !== dev || identity?.ino !== ino)) {
    throw Error(changedMessage(operation));
  }
  if (!Number.isInteger(type)) throw Error(unavailableMessage(operation));
  // f_type is unsigned; a 32-bit signed field sign-extends CIFS and SMB2 (sts-cqmf).
  const refused = refusedFilesystem(type >>> 0, mountType);
  if (refused === UNAVAILABLE) throw Error(unavailableMessage(operation));
  if (refused) throw Error(disallowedMessage(refused, operation));
}
