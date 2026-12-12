import fs from "node:fs";

// Linux UAPI include/uapi/linux/magic.h constants.
// Durable strict store adapters refuse 9p/DrvFS, NFS, SMB/CIFS, and FUSE by
// filesystem type. A future Tier A Windows-side anti-rollback anchor on DrvFS
// (docs/strict-anti-rollback.md) must use its own dedicated anchor adapter
// rather than reusing or exempting these durable store adapters.
const REFUSED_FILESYSTEMS = new Map([
  [0x01021997, "9p/DrvFS"], // V9FS_MAGIC (WSL2 reports Windows-backed DrvFS as 9p)
  [0x6969, "NFS"],          // NFS_SUPER_MAGIC
  [0x517b, "SMB"],          // SMB_SUPER_MAGIC
  [0xff534d42, "CIFS/SMB"], // CIFS_SUPER_MAGIC
  [0xfe534d42, "SMB2"],     // SMB2_SUPER_MAGIC
  [0x65735546, "FUSE"],     // FUSE_SUPER_MAGIC
]);

function disallowedMessage(refused, operation) {
  if (operation === "create") {
    return `strict stores refuse ${refused}. No store directory was created. For a new strict setup, choose a Linux-native local filesystem directory (for example inside your Linux/WSL filesystem, separate from any future Windows-side anti-rollback anchor).`;
  }
  return `strict stores refuse ${refused}. Existing records were left untouched. Do not manually move or copy an enrolled store; leave it in place and run deliberate outside-host recovery (separate from any future Windows-side anti-rollback anchor).`;
}

function unavailableMessage(operation) {
  if (operation === "create") {
    return "strict store filesystem is unavailable. No store directory was created. Verify the target path is on a readable Linux-native local filesystem before creating a new strict store.";
  }
  return "strict store filesystem is unavailable. Existing records were left untouched. Do not manually move or copy an enrolled store; verify filesystem health and run deliberate outside-host recovery.";
}

export function requireStoreFilesystem(directory, options) {
  const operation = options && typeof options === "object" ? options.operation : undefined;
  if (operation !== "create" && operation !== "open") {
    throw Error("strict store filesystem check requires create or open operation");
  }
  let type;
  try {
    type = fs.statfsSync(directory).type;
  } catch {
    throw Error(unavailableMessage(operation));
  }
  if (!Number.isInteger(type)) throw Error(unavailableMessage(operation));
  const refused = REFUSED_FILESYSTEMS.get(type);
  if (refused) throw Error(disallowedMessage(refused, operation));
}
