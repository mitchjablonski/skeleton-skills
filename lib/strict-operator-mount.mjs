// F5 (sts-fujl), outside host only. Never provision the operator's file.
// A candidate snapshot is not authorization. Only an independently confirmed,
// durably recorded digest can authorize a subsequent store check.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { configurationMountIsSeparate, validTarget, verifyExpectedStoreMount } from "./strict-store-mount.mjs";

const MAX = 4096;
const same = (a, b) => ["dev", "ino", "mode", "uid", "gid", "size", "nlink", "mtimeNs", "ctimeNs"]
  .every(key => a[key] === b[key]);

// Also used to validate the exact policy embedded in a private receipt.
export function parseMountPolicyBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX) return null;
  const { mountPoint, type, source } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const expected = Object.freeze({ mountPoint, type, source });
  // Exact bytes reject unknown, duplicate, reordered and missing keys, BOM,
  // alternate encodings, trailing data and whitespace beyond the final LF.
  if (!validTarget(mountPoint, expected) ||
      !bytes.equals(Buffer.from(JSON.stringify(expected) + "\n"))) return null;
  return Object.freeze({ expected, sha256: createHash("sha256").update(bytes).digest("hex") });
}

// Inputs come from the final host launch plan. List every existing writable
// bind source, including the host home used for /home/agent. StoreParent is
// the existing parent of the intended history root, even on first enrollment.
export function readOperatorMountPolicy(plan) {
  if (process.platform !== "linux") return null;
  const pins = [];
  try {
    const uid = process.geteuid(), gid = process.getegid();
    if (!uid || !gid || !Array.isArray(plan?.writableBinds) ||
        !plan.writableBinds.includes(plan.agentHome)) return null;
    // Even a read-only project can expose private history to the agent.
    const writable = new Set([plan.project, plan.scratch, ...plan.writableBinds]);
    const excluded = new Set([plan.storeParent, ...writable, "/tmp", "/var/tmp", "/dev/shm"]);
    const parts = ["", "etc", "skeleton-skills", String(uid), "store-mount.json"];
    const location = parts.join("/");
    for (const dir of excluded) {
      if (typeof dir !== "string" || !dir.startsWith("/") || dir === "/" || /[\0\uFFFD\uD800-\uDFFF]/u.test(dir) ||
          location === dir || location.startsWith(dir + "/") || path.resolve(dir) !== dir || fs.realpathSync(dir) !== dir ||
          !fs.lstatSync(dir).isDirectory()) return null;
    }

    let name = "/";
    for (const part of parts) {
      const file = part === parts.at(-1);
      const parent = pins.at(-1);
      name = path.join(name, part);
      const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      const fd = fs.openSync(parent ? "/proc/self/fd/" + parent.fd + "/" + part : "/",
        file ? flags : flags | fs.constants.O_DIRECTORY);
      const pin = { fd, name };
      pins.push(pin);
      const info = pin.info = fs.fstatSync(fd, { bigint: true });
      if (info.uid !== 0n || (info.mode & 0o022n)) return null;
      if (file) {
        if (!info.isFile() || info.nlink !== 1n || info.gid !== BigInt(gid) ||
            ![0o440n, 0o640n].includes(info.mode & 0o7777n) ||
            info.size <= 0n || info.size > BigInt(MAX)) return null;
      } else if (!info.isDirectory()) return null;
    }

    const { fd, info } = pins.at(-1);
    const fdInfo = fs.readFileSync("/proc/self/fdinfo/" + fd, "utf8");
    const mountInfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    const paths = { excluded, storeParent: plan.storeParent, writable };
    if (!configurationMountIsSeparate(name, Number(info.dev), fdInfo, mountInfo, paths)) return null;
    const bytes = Buffer.alloc(MAX + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== Number(info.size)) return null;
    for (const pin of pins) {
      if (fs.readlinkSync("/proc/self/fd/" + pin.fd) !== pin.name ||
          !same(pin.info, fs.fstatSync(pin.fd, { bigint: true })) ||
          !same(pin.info, fs.lstatSync(pin.name, { bigint: true }))) return null;
    }
    return parseMountPolicyBytes(bytes.subarray(0, count));
  } catch {
    return null;
  } finally {
    let failed = false;
    for (const { fd } of pins.reverse()) {
      try { fs.closeSync(fd); } catch { failed = true; }
    }
    if (failed) return null;
  }
}

// Re-read on every check. A missing or changed approval never adopts the
// new snapshot. Display and confirmation belong to the trusted operator path.
export function verifyOperatorStoreMount(plan, confirmedSha256, directory, identity) {
  if (typeof directory !== "string" || typeof plan?.storeParent !== "string" ||
      (directory !== plan.storeParent && !directory.startsWith(plan.storeParent + "/"))) return false;
  if (typeof confirmedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(confirmedSha256)) return false;
  const policy = readOperatorMountPolicy(plan);
  return policy !== null && policy.sha256 === confirmedSha256 &&
    verifyExpectedStoreMount(directory, identity, policy.expected);
}
