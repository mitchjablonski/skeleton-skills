// F5 (sts-pob6). Match a single snapshot of Linux mountinfo against an
// independently supplied host policy. Do not learn that policy from the store.
import fs from "node:fs";
import { EXT4_MAGIC } from "./strict-storage-filesystem.mjs";
import path from "node:path";

const absolute = value => typeof value === "string" && value.startsWith("/") &&
  !/[\0\uFFFD]/.test(value) && path.posix.resolve(value) === value;
const contains = (root, file) => root === "/" || file === root || file.startsWith(root + "/");

function decode(field) {
  // The kernel quotes whitespace and backslashes. Decode once, so a literal
  // backslash followed by octal digits cannot become a path separator.
  if (/\\(?!040|011|012|134)/.test(field)) return null;
  return field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

function deviceNumber(dev) {
  if (!Number.isSafeInteger(dev) || dev < 0) return null;
  const n = BigInt(dev);
  const major = ((n >> 8n) & 0xfffn) | ((n >> 32n) & 0xfffff000n);
  const minor = (n & 0xffn) | ((n >> 12n) & 0xffffff00n);
  return String(major) + ":" + String(minor);
}

function validTarget(directory, expected) {
  return absolute(directory) && absolute(expected?.mountPoint) && expected.type === "ext4" &&
    typeof expected.source === "string" && expected.source.length > 0 && !/[\0\uFFFD]/.test(expected.source) &&
    contains(expected.mountPoint, directory);
}

export function matchesStoreMount(observed, expected) {
  if (!validTarget(observed?.directory, expected)) return false;
  const { directory, dev, fdInfo, mountInfo } = observed;
  if (typeof fdInfo !== "string" || typeof mountInfo !== "string") return false;
  const ids = fdInfo.split("\n").filter(line => line.startsWith("mnt_id:"));
  if (ids.length !== 1) return false;
  const id = /^mnt_id:[ \t]*([0-9]+)$/.exec(ids[0])?.[1];
  if (!id) return false;

  let matched = false;
  const seen = new Set();
  for (const line of mountInfo.replace(/\n$/, "").split("\n")) {
    const fields = line.split(" ");
    const dash = fields.indexOf("-", 6);
    if (dash < 6 || fields.length !== dash + 4 || fields.includes("") ||
        !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1]) ||
        !/^\d+:\d+$/.test(fields[2]) || seen.has(fields[0])) return false;
    seen.add(fields[0]);
    const point = decode(fields[4]);
    if (!absolute(point)) return false;
    // No mounts below the store, even when they use a different device.
    if (point !== directory && contains(directory, point)) return false;
    if (point === expected.mountPoint) {
      // A second row here either repeats a seen mount ID or differs from the descriptor.
      if (fields[0] !== id || fields[2] !== deviceNumber(dev) ||
          fields[3] !== "/" || fields[dash + 1] !== expected.type ||
          decode(fields[dash + 2]) !== expected.source) return false;
      matched = true;
    } else if (point.length > expected.mountPoint.length && contains(point, directory)) {
      // A more specific mount covers the store. Unrelated aliases such as
      // /mnt/wslg/distro on the same device do not cover it and are fine.
      return false;
    }
  }
  return matched;
}

function withStoreDirectory(directory, inspect) {
  let fd;
  try {
    fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    return inspect(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// F5 preflight only. Host configuration and adapter integration remain open.
// The earlier lstat and the host expectation are both mandatory. Never infer
// the latter from a path, a project file or the observed mountinfo row.
export function verifyExpectedStoreMount(directory, identity, expected) {
  try {
    if (!validTarget(directory, expected) ||
        !Number.isSafeInteger(identity?.dev) || identity.dev < 0 ||
        !Number.isSafeInteger(identity.ino) || identity.ino < 0) return false;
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
