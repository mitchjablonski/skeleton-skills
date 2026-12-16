// X11 offline entry format. The outside host owns lookup, the private
// directory, file identity, locking and durability. Never use a record's
// own context or instance as the expected binding.
import fs from "node:fs";
import { canonicalAnchorJson, parseAnchorHead, serializeAnchorHead } from "./strict-anchor-head.mjs";

const FORMAT = "skel/strict-anti-rollback/entry/v1";
export const MAX_ANCHOR_ENTRY_BYTES = 8192;
const refuse = () => { throw Error("invalid anchor entry"); };

export function validContext(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ANCHOR_ENTRY_BYTES &&
    !/[\0\uD800-\uDFFF]/u.test(value);
}

// Same arguments as coordinator.writeEntry. Context keys are opaque, not
// paths. Keep the existing canonical head text even for retired entries.
export function serializeAnchorEntry(contextKey, entry) {
  if (!entry || Object.getPrototypeOf(entry) !== Object.prototype || Reflect.ownKeys(entry).length !== 3)
    refuse();
  for (const key of ["status", "instanceId", "head"]) {
    const descriptor = Object.getOwnPropertyDescriptor(entry, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) refuse();
  }
  const { status, instanceId, head } = entry;
  if (!validContext(contextKey) || !["live", "retired"].includes(status) ||
      typeof instanceId !== "string" || !/^[a-f0-9]{64}$/.test(instanceId)) refuse();
  const text = typeof head === "string" ? serializeAnchorHead(parseAnchorHead(head)) : serializeAnchorHead(head);
  const bytes = Buffer.from(canonicalAnchorJson({ format: FORMAT, contextKey, instanceId, status, head: text }));
  if (bytes.length > MAX_ANCHOR_ENTRY_BYTES) refuse();
  return bytes;
}

// No "absent" result for malformed input. Check the precise byte encoding
// before returning an immutable entry for the existing verification table.
export function parseAnchorEntry(bytes, expected) {
  try {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ANCHOR_ENTRY_BYTES) refuse();
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const { contextKey, instanceId, kind } = expected;
    if (raw.format !== FORMAT || raw.contextKey !== contextKey || raw.instanceId !== instanceId) refuse();
    const head = parseAnchorHead(raw.head);
    if (head.kind !== kind) refuse();
    const entry = Object.freeze({ status: raw.status, instanceId, head });
    if (!bytes.equals(serializeAnchorEntry(contextKey, entry))) refuse();
    return entry;
  } catch { refuse(); }
}

// The caller pins and retains the descriptor. Positional reads leave its
// offset alone. These consistency checks cannot replace the anchor lock.
export function readAnchorEntry(fd, expected) {
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n ||
        before.size > BigInt(MAX_ANCHOR_ENTRY_BYTES)) refuse();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = fs.readSync(fd, bytes, size, bytes.length - size, size);
      if (!n) break;
      size += n;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (size !== Number(before.size) || !after.isFile() ||
        ["dev", "ino", "size", "nlink", "mode", "uid", "gid", "mtimeNs", "ctimeNs"]
          .some(key => before[key] !== after[key])) refuse();
    return parseAnchorEntry(bytes.subarray(0, size), expected);
  } catch { refuse(); }
}
