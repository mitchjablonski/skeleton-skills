// Host-only storage primitive. The trusted operator ceremony and live
// mount checks belong to its caller. No input here establishes consent.
import fs from "node:fs";
import path from "node:path";
import { lockMountPolicyFile, requireLinux } from "./strict-authority-file.mjs";
import { parseMountPolicyBytes } from "./strict-operator-mount.mjs";

const encode = value => Buffer.from(JSON.stringify(value) + "\n");
function record(root, inode, revision, candidate) {
  const policy = parseMountPolicyBytes(encode(candidate?.expected));
  if (!policy || policy.sha256 !== candidate.sha256 ||
      !Number.isSafeInteger(revision) || revision < 1) throw Error("invalid mount approval");
  return Object.freeze({ version: 1, root, inode, revision, ...policy });
}

// Call only for a V1 layout. The path and inode detect ordinary moves or
// recreation, not inode reuse or copies to a different device. Do not bind
// transient device numbers across boots. Check live mount and enrollment
// separately before use.
export function lockMountApproval(layout, { create = false } = {}, storageOperations) {
  requireLinux();
  const { root, policy } = layout;
  if (typeof create !== "boolean" || path.resolve(root) !== root ||
      policy !== path.join(root, "mount-policy-v1")) throw Error("invalid approval layout");
  const st = fs.lstatSync(root, { bigint: true });
  if (!st.isDirectory() || st.uid !== BigInt(process.geteuid()) || (st.mode & 0o7777n) !== 0o700n)
    throw Error("unsafe approval root");
  const inode = String(st.ino);
  const file = lockMountPolicyFile(policy, { create }, storageOperations);
  function read() {
    const bytes = file.read();
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const value = record(root, inode, parsed.revision, parsed);
    if (!bytes.equals(encode(value))) throw Error("invalid mount approval");
    return value;
  }
  try {
    const previous = create ? null : read();
    let attempted = false;
    return Object.freeze({
      previous,
      current: read,
      publish(candidate) {
        if (attempted) throw Error("approval already attempted");
        attempted = true;
        const next = record(root, inode, (previous?.revision ?? 0) + 1, candidate);
        const bytes = encode(next);
        file.replace(bytes);
        const stored = read();
        if (!bytes.equals(encode(stored))) throw Error("approval changed");
        return stored;
      },
      release: file.release,
    });
  } catch (error) {
    file.release();
    throw error;
  }
}
