// Authority side only. The host reserves this inherited pipe for one launch
// and owns its lifetime. Do not pass an fd supplied by a command or the page.
import fs from "node:fs";
import { openingFrame } from "./strict-approval-offer.mjs";
import { openCaptureStore } from "./strict-capture-store.mjs";
import { readPinnedApproval } from "./strict-human-authority-store.mjs";

function privateWriter(fd) {
  if (process.platform !== "linux" || !Number.isSafeInteger(fd) || fd <= 2 ||
      !fs.fstatSync(fd).isFIFO() || !/^pipe:\[\d+\]$/.test(fs.readlinkSync("/proc/self/fd/" + fd))) return false;
  const info = fs.readFileSync("/proc/self/fdinfo/" + fd, "utf8");
  const flags = /^flags:\s+([0-7]+)$/m.exec(info);
  if (!flags) return false;
  const mode = Number.parseInt(flags[1], 8);
  return (mode & 3) === fs.constants.O_WRONLY && (mode & fs.constants.O_NONBLOCK) !== 0;
}

// Before accepting commands, with the checked enrollment for this attachment.
// Fail closed without retry. The launcher must never wait for a frame on false.
export function writeOpeningApproval(fd, enrollment, uncertain) {
  try {
    if (uncertain !== false || !privateWriter(fd)) return false;
    const { authorityDirectory, expectedContext, captureDirectory, authorityInstanceId, binding } = enrollment;
    const entry = readPinnedApproval(authorityDirectory, expectedContext,
      { captureStore: openCaptureStore(captureDirectory) }, authorityInstanceId, binding);
    if (!entry) return false;
    const frame = openingFrame(binding, entry.code);
    return frame !== null && fs.writeSync(fd, frame) === frame.length;
  } catch { return false; }
}
