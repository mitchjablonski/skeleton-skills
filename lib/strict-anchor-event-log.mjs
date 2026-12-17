// #99/X11: format of the recovery event log. Pure: the file store owns the
// file, the lock and durability. Wired into nothing. Strict stays unverified.
//
// The file is "<sha256 of body>\n<body>", with a canonical JSON body, and is
// replaced whole for each event. A partial or edited file therefore never
// parses. The digest is unkeyed: it detects damage, not forgery, and an older
// complete copy of the same log still parses.
import { createHash } from "node:crypto";
import { canonicalAnchorJson, parseAnchorHead } from "./strict-anchor-head.mjs";
import { validContext } from "./strict-anchor-entry.mjs";
import { REANCHORABLE_CODES } from "./strict-anchor-recovery.mjs";

const FORMAT = "skel/strict-anti-rollback/events/v1";
export const MAX_ANCHOR_EVENT_LOG_BYTES = 4 * 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const refuse = message => { throw Error(message); };
const hex = value => typeof value === "string" && HEX64.test(value);
const head = value => { parseAnchorHead(value); return true; };
const reanchored = { code: value => REANCHORABLE_CODES.includes(value), to: head };
const FIELDS = {
  "cancel-pending": { token: hex },
  retire: { head },
  reanchor: { ...reanchored, from: head },
  adopt: { ...reanchored, from: value => value === null },
};

function requireRecord(record) {
  const { contextKey, event } = record;
  const fields = typeof event?.type === "string" && Object.hasOwn(FIELDS, event.type) ? FIELDS[event.type] : refuse("unknown anchor event");
  const names = ["type", "instanceId", "at", ...Object.keys(fields)].sort();
  if (Object.keys(record).sort().join() !== "contextKey,event") refuse("invalid anchor event record");
  if (!validContext(contextKey) || Object.keys(event).sort().join() !== names.join() || !hex(event.instanceId)
    || !Number.isSafeInteger(event.at) || event.at < 0 || !Object.entries(fields).every(([name, ok]) => ok(event[name]))) {
    refuse("invalid anchor event");
  }
}

/** records: [{ contextKey, event }] in the order they were recorded. */
export function serializeAnchorEventLog(logId, records) {
  if (!hex(logId)) refuse("invalid anchor event log ID");
  records.forEach(requireRecord);
  const body = canonicalAnchorJson({ format: FORMAT, logId, records });
  const bytes = Buffer.from(`${createHash("sha256").update(body).digest("hex")}\n${body}`);
  if (bytes.length > MAX_ANCHOR_EVENT_LOG_BYTES) refuse("anchor event log is full");
  return bytes;
}

export function parseAnchorEventLog(bytes, logId) {
  const { records } = JSON.parse(bytes.subarray(65).toString("utf8"));
  // Re-encoding covers the digest, format, log ID, extra fields and encoding.
  if (!Array.isArray(records) || !serializeAnchorEventLog(logId, records).equals(bytes)) refuse("invalid anchor event log");
  return records;
}

/**
 * One context's events, oldest first. An event is recorded before its write, so
 * it says the write was about to happen, not that it did. `repeats` marks one
 * that equals the context's previous event except for its time: the earlier
 * attempt may have stopped before its write. It is a hint: both events are real
 * records, so a display must not call the later one a duplicate.
 */
export function contextEvents(records, contextKey) {
  const same = event => canonicalAnchorJson({ ...event, at: 0 });
  const events = records.filter(record => record.contextKey === contextKey).map(record => record.event);
  return Object.freeze(events.map((event, i) =>
    Object.freeze({ ...event, repeats: i > 0 && same(event) === same(events[i - 1]) })));
}
