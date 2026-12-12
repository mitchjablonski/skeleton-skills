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

export function requireStoreFilesystem(directory) {
  let type;
  try {
    type = fs.statfsSync(directory).type;
  } catch {
    throw Error("strict store filesystem is unavailable");
  }
  if (!Number.isInteger(type)) throw Error("strict store filesystem is unavailable");
  const refused = REFUSED_FILESYSTEMS.get(type >>> 0);
  if (refused) throw Error(`strict stores refuse ${refused}`);
}
