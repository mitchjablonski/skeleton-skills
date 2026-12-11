import fs from "node:fs";

// Linux UAPI V9FS_MAGIC. WSL2 reports Windows-backed DrvFS as 9p.
const PLAN9_FILESYSTEM = 0x01021997;

export function requireStoreFilesystem(directory) {
  let type;
  try {
    type = fs.statfsSync(directory).type;
  } catch {
    throw Error("strict store filesystem is unavailable");
  }
  if (!Number.isInteger(type)) throw Error("strict store filesystem is unavailable");
  if (type === PLAN9_FILESYSTEM) throw Error("strict stores refuse 9p/DrvFS");
}
