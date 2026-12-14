// F5 (sts-pob6). Match a single snapshot of Linux mountinfo against an
// independently supplied host policy. Do not learn that policy from the store.
import fs from "node:fs";
import { EXT4_MAGIC } from "./strict-storage-filesystem.mjs";
import path from "node:path";

const absolute = value => typeof value === "string" && value.startsWith("/") &&
  !/[\0\uFFFD\uD800-\uDFFF]/u.test(value) && path.posix.resolve(value) === value;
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

export function validTarget(directory, expected) {
  return absolute(directory) && absolute(expected?.mountPoint) && expected.type === "ext4" &&
    typeof expected.source === "string" && expected.source.length > 0 && !/[\0\uFFFD\uD800-\uDFFF]/u.test(expected.source) &&
    contains(expected.mountPoint, directory);
}

function descriptorMountId(fdInfo) {
  const ids = fdInfo.split("\n").filter(line => line.startsWith("mnt_id:"));
  if (ids.length !== 1) return false;
  const id = /^mnt_id:[ \t]*([0-9]+)$/.exec(ids[0])?.[1];
  return id;
}

function mountRows(mountInfo) {
  const rows = [];
  const seen = new Set();
  for (const line of mountInfo.replace(/\n$/, "").split("\n")) {
    const fields = line.split(" ");
    const dash = fields.indexOf("-", 6);
    if (dash < 6 || fields.length !== dash + 4 || fields.includes("") ||
        !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1]) ||
        !/^\d+:\d+$/.test(fields[2]) || seen.has(fields[0])) return null;
    seen.add(fields[0]);
    const point = decode(fields[4]);
    if (!absolute(point)) return null;
    rows.push({ point, fields, dash });
  }
  return rows;
}

const overlaps = (a, b) => contains(a, b) || contains(b, a);

// A writable source can expose history through a mount above or below either
// tree. Disjoint siblings on one mount are fine. Different mounts of the same
// device may alias even when their roots and pathnames look unrelated.
function historyIsSeparate(rows, storeParent, writable) {
  if (!absolute(storeParent) || !(writable instanceof Set) || !writable.size) return false;
  for (const dir of writable) if (!absolute(dir) || overlaps(storeParent, dir)) return false;
  const historyMounts = new Map();
  for (const { point, fields } of rows) {
    if (!overlaps(point, storeParent)) continue;
    const [id, , device] = fields;
    // Multiple intersecting mounts of a device cannot all be the same mount
    // as a writable source. Keep the ambiguity independent of row order.
    historyMounts.set(device, historyMounts.has(device) ? null : id);
  }
  for (const { point, fields } of rows) {
    const [id, , device] = fields;
    if (!historyMounts.has(device) || historyMounts.get(device) === id) continue;
    for (const dir of writable) if (overlaps(point, dir)) return false;
  }
  return true;
}

// Keep host configuration on the root mount. An alias of that filesystem
// inside or above an excluded host tree might expose a policy ancestor.
export function configurationMountIsSeparate(name, dev, fdInfo, mountInfo, paths) {
  const { excluded, storeParent, writable } = paths ?? {};
  if (!absolute(name) || typeof fdInfo !== "string" || typeof mountInfo !== "string" ||
      !(excluded instanceof Set) || !excluded.size) return false;
  const rows = mountRows(mountInfo);
  if (!rows || !historyIsSeparate(rows, storeParent, writable)) return false;
  const roots = rows.filter(row => row.point === "/");
  if (roots.length !== 1) return false;
  const { fields } = roots[0];
  if (fields[0] !== descriptorMountId(fdInfo) || fields[2] !== deviceNumber(dev) || fields[3] !== "/") return false;
  for (const row of rows) {
    if (row.point === "/") continue;
    if (contains(row.point, name)) return false;
    if (row.fields[2] !== fields[2]) continue;
    for (const dir of excluded) if (overlaps(row.point, dir)) return false;
  }
  return true;
}

export function matchesStoreMount(observed, expected) {
  if (!validTarget(observed?.directory, expected)) return false;
  const { directory, dev, fdInfo, mountInfo } = observed;
  if (typeof fdInfo !== "string" || typeof mountInfo !== "string") return false;
  const id = descriptorMountId(fdInfo), rows = mountRows(mountInfo);
  if (!id || !rows) return false;
  let matched = false;
  for (const { point, fields, dash } of rows) {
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
