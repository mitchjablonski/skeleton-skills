// #99/X11: tier-independent anti-rollback anchor core. The disabled host
// adapters reuse instance IDs. No production rollback anchor is installed.
//
// Implements the parts of docs/strict-anti-rollback.md that the open decisions
// D1-D4 do not change: per-store instance IDs, store heads (an append-only
// prefix plus a small state component) and the ordered comparison of an
// anchored head against a store's current record. Where the anchor lives, how
// often it is written, enrollment and re-anchor confirmation are NOT here.
//
// Pure functions over records the store's own parser already validated: no
// I/O, no locks, no durability. A "later" verdict is only a candidate for
// roll-forward; the caller still owes the durability and lock steps in the
// design's "Durable roll-forward". Nothing here authenticates a store against
// a same-uid writer (Tier A limit). Strict stays unverified.

import { createHash, createHmac } from "node:crypto";

export const ANCHOR_HEAD_FORMAT = "skel/strict-anti-rollback/head/v1";
export const ANCHOR_HEAD_KINDS = Object.freeze(["human", "authority", "stop", "journal"]);
export const MAX_ANCHOR_HEAD_BYTES = 4096;

const DOMAIN = Object.freeze({
  human: "skel/strict-anti-rollback/human-instance/v1\0",
  authority: "skel/strict-anti-rollback/authority-instance/v1\0",
  stop: "skel/strict-anti-rollback/stop-instance/v1\0",
  journal: "skel/strict-anti-rollback/journal-instance/v1\0",
  prefix: "skel/strict-anti-rollback/prefix/v1\0",
  value: "skel/strict-anti-rollback/state-value/v1\0",
});
const PREFIXES = Object.freeze({
  human: ["commands"], authority: ["journal"], stop: ["receipts", "retirements"], journal: ["entries"],
});
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_UNITS = 1 << 20;

/** Canonical JSON: sorted keys, plain data only. Throws on anything else. */
export function canonicalAnchorJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw Error("non-finite number in anchored value");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + Array.from(value, canonicalAnchorJson).join(",") + "]";
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw Error("non-plain object in anchored value");
    const keys = Object.keys(value).sort();
    return "{" + keys.map(key => {
      if (value[key] === undefined) throw Error("undefined in anchored value");
      return JSON.stringify(key) + ":" + canonicalAnchorJson(value[key]);
    }).join(",") + "}";
  }
  throw Error("unsupported value in anchored value");
}

function sha256(...parts) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
}
function nonceHex(nonce) {
  if (Buffer.isBuffer(nonce) && nonce.length === 32) return nonce.toString("hex");
  if (typeof nonce === "string" && HEX64.test(nonce)) return nonce;
  throw Error("enrollment nonce must be 32 bytes");
}
function requireObject(value, what) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error(`missing ${what}`);
  return value;
}
function requireList(value, what) {
  if (!Array.isArray(value) || value.length > MAX_UNITS) throw Error(`invalid ${what}`);
  return value;
}

// --- Instance IDs -----------------------------------------------------------

/** Human authority record: the digest of `initial` (first epoch key + epochId). */
export function humanRecordInstanceId(record) {
  return sha256(DOMAIN.human, canonicalAnchorJson(requireObject(requireObject(record, "record").initial, "initial")));
}

/** Standalone authority record: `initialState` plus the enrollment nonce.
 * The nonce field does not exist in today's format; the caller supplies it
 * until the separate format bump lands. */
export function authorityInstanceId(record, nonce) {
  const initialState = requireObject(requireObject(record, "record").initialState, "initialState");
  return sha256(DOMAIN.authority, canonicalAnchorJson(initialState), "\0", nonceHex(nonce));
}

/** Stop receipt store: its creation `context` plus the enrollment nonce. */
export function stopStoreInstanceId(record, nonce) {
  const context = requireObject(requireObject(record, "record").context, "context");
  return sha256(DOMAIN.stop, canonicalAnchorJson(context), "\0", nonceHex(nonce));
}

/** Publication journal: HMAC over projectId with the per-project key, so it is
 * independent of the journal format and stable across the 1-to-2 reseal. */
export function journalInstanceId(projectKey, projectId) {
  if (!Buffer.isBuffer(projectKey) || projectKey.length !== 32) throw Error("invalid publication journal key");
  if (typeof projectId !== "string" || projectId.length === 0 || projectId.includes("\0")) throw Error("invalid projectId");
  return createHmac("sha256", projectKey).update(DOMAIN.journal).update(projectId).digest("hex");
}

// --- Heads ------------------------------------------------------------------

function prefixDigest(kind, name, units, count) {
  const hash = createHash("sha256").update(DOMAIN.prefix).update(`${kind}\0${name}\0`);
  for (let index = 0; index < count; index++) {
    // Length-prefix each unit so unit boundaries cannot be shifted.
    const bytes = Buffer.from(canonicalAnchorJson(units[index]), "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return hash.digest("hex");
}
function valueDigest(kind, name, value) {
  return sha256(DOMAIN.value, `${kind}\0${name}\0`, canonicalAnchorJson(value));
}
function unitsOf(kind, record) {
  requireObject(record, "record");
  switch (kind) {
    case "human": return { commands: requireList(record.commands, "commands") };
    case "authority": return { journal: requireList(record.journal, "journal") };
    case "stop": return {
      receipts: requireList(record.receipts, "receipts"),
      // v1 stop stores written before retirements omit the field.
      retirements: record.retiredGenerations === undefined ? [] : requireList(record.retiredGenerations, "retiredGenerations"),
    };
    case "journal": return { entries: requireList(record.entries, "entries") };
    default: throw Error("unknown anchor head kind");
  }
}
function stateOf(kind, record) {
  switch (kind) {
    case "human": return {
      policy: valueDigest(kind, "policy", requireObject(record.policy, "policy")),
      finalOutput: record.finalOutput === undefined || record.finalOutput === null
        ? null : valueDigest(kind, "finalOutput", record.finalOutput),
    };
    case "authority": return {};
    case "stop": {
      const generation = record.highestGeneration;
      if (!Number.isSafeInteger(generation) || generation < 0) throw Error("invalid highestGeneration");
      return { highestGeneration: generation };
    }
    case "journal": return { pending: record.pending === undefined || record.pending === null
      ? null : valueDigest(kind, "intent", record.pending) };
    default: throw Error("unknown anchor head kind");
  }
}

/** The head of a validated store record. */
export function anchorHeadOf(kind, record) {
  if (!ANCHOR_HEAD_KINDS.includes(kind)) throw Error("unknown anchor head kind");
  const units = unitsOf(kind, record), prefixes = {};
  for (const name of PREFIXES[kind]) {
    prefixes[name] = Object.freeze({ count: units[name].length, digest: prefixDigest(kind, name, units[name], units[name].length) });
  }
  return Object.freeze({ format: ANCHOR_HEAD_FORMAT, kind, prefixes: Object.freeze(prefixes), state: Object.freeze(stateOf(kind, record)) });
}

// --- Serialization ----------------------------------------------------------

export function serializeAnchorHead(head) {
  const text = canonicalAnchorJson(parseAnchorHeadValue(head));
  if (Buffer.byteLength(text) > MAX_ANCHOR_HEAD_BYTES) throw Error("anchor head too large");
  return text;
}

/** Parse stored head text. Corrupt, oversized or non-canonical text throws. */
export function parseAnchorHead(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_ANCHOR_HEAD_BYTES) throw Error("invalid anchor head");
  let value;
  try { value = JSON.parse(text); } catch { throw Error("invalid anchor head"); }
  const head = parseAnchorHeadValue(value);
  if (canonicalAnchorJson(head) !== text) throw Error("noncanonical anchor head");
  return head;
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}
function parseAnchorHeadValue(value) {
  const bad = () => { throw Error("invalid anchor head"); };
  if (!exactKeys(value, ["format", "kind", "prefixes", "state"]) || value.format !== ANCHOR_HEAD_FORMAT
    || !ANCHOR_HEAD_KINDS.includes(value.kind)) bad();
  const kind = value.kind, names = PREFIXES[kind];
  if (!exactKeys(value.prefixes, names)) bad();
  const prefixes = {};
  for (const name of names) {
    const p = value.prefixes[name];
    if (!exactKeys(p, ["count", "digest"]) || !Number.isSafeInteger(p.count) || p.count < 0 || p.count > MAX_UNITS
      || typeof p.digest !== "string" || !HEX64.test(p.digest)) bad();
    prefixes[name] = Object.freeze({ count: p.count, digest: p.digest });
  }
  const optionalDigest = (v) => v === null || (typeof v === "string" && HEX64.test(v));
  const s = value.state;
  let state;
  if (kind === "human") {
    if (!exactKeys(s, ["policy", "finalOutput"]) || typeof s.policy !== "string" || !HEX64.test(s.policy)
      || !optionalDigest(s.finalOutput)) bad();
    state = { policy: s.policy, finalOutput: s.finalOutput };
  }
  else if (kind === "authority") { if (!exactKeys(s, [])) bad(); state = {}; }
  else if (kind === "stop") {
    if (!exactKeys(s, ["highestGeneration"]) || !Number.isSafeInteger(s.highestGeneration) || s.highestGeneration < 0) bad();
    state = { highestGeneration: s.highestGeneration };
  } else { if (!exactKeys(s, ["pending"]) || !optionalDigest(s.pending)) bad(); state = { pending: s.pending }; }
  return Object.freeze({ format: ANCHOR_HEAD_FORMAT, kind, prefixes: Object.freeze(prefixes), state: Object.freeze(state) });
}

// --- Ordered comparison -----------------------------------------------------

function comparePrefix(kind, name, anchored, units) {
  if (units.length < anchored.count) return "behind";
  if (prefixDigest(kind, name, units, anchored.count) !== anchored.digest) return "diverged";
  return units.length === anchored.count ? "same" : "ahead";
}

/**
 * Compare an anchored head with a store's current validated record.
 * Returns { order, reason }:
 *  - order "equal": the store is exactly at the anchored point.
 *  - order "later": the store is strictly after it (a roll-forward candidate).
 *  - order "refuse": the store is behind, diverged or incomparable; the caller
 *    refuses `rollback-detected`. `reason` names which component.
 * The anchored head is re-validated; an invalid one throws.
 */
export function compareAnchorHead(anchoredHead, record) {
  const anchored = parseAnchorHeadValue(anchoredHead), kind = anchored.kind;
  const units = unitsOf(kind, record), current = stateOf(kind, record);
  const prefix = {};
  for (const name of PREFIXES[kind]) prefix[name] = comparePrefix(kind, name, anchored.prefixes[name], units[name]);
  const refuse = reason => Object.freeze({ order: "refuse", reason });
  const verdict = moved => Object.freeze({ order: moved ? "later" : "equal", reason: null });

  if (kind === "authority") {
    const p = prefix.journal;
    return p === "behind" || p === "diverged" ? refuse(`journal-${p}`) : verdict(p === "ahead");
  }

  if (kind === "human") {
    const p = prefix.commands;
    if (p === "behind" || p === "diverged") return refuse(`commands-${p}`);
    if (current.policy !== anchored.state.policy) return refuse("policy-mismatch");
    const a = anchored.state.finalOutput, c = current.finalOutput;
    // (n, unset) < (n, F) < (m > n, F); once set, F never changes.
    if (a !== null && c === null) return refuse("finalOutput-behind");
    if (a !== null && c !== a) return refuse("finalOutput-diverged");
    return verdict(p === "ahead" || (a === null && c !== null));
  }

  if (kind === "stop") {
    // Componentwise: at or after in every component, strictly after in one.
    const generation = current.highestGeneration - anchored.state.highestGeneration;
    const components = [prefix.receipts, prefix.retirements, generation < 0 ? "behind" : generation > 0 ? "ahead" : "same"];
    if (components.includes("diverged")) {
      return refuse(prefix.receipts === "diverged" ? "receipts-diverged" : "retirements-diverged");
    }
    if (components.includes("behind")) {
      if (components.includes("ahead")) return refuse("incomparable");
      return refuse(generation < 0 ? "generation-behind" : prefix.receipts === "behind" ? "receipts-behind" : "retirements-behind");
    }
    return verdict(components.includes("ahead"));
  }

  // journal: (n, none) < (n, P) < (n + 1 with entry[n] exactly P, none) < ...
  const p = prefix.entries, a = anchored.state.pending, n = anchored.prefixes.entries.count;
  if (p === "behind" || p === "diverged") return refuse(`entries-${p}`);
  if (a === null) return verdict(p === "ahead" || current.pending !== null);
  if (p === "same") {
    if (current.pending === null) return refuse("pending-behind");
    return current.pending === a ? verdict(false) : refuse("pending-mismatch");
  }
  // The anchored pending intent must have completed as exactly entry[n].
  return valueDigest(kind, "intent", units.entries[n]) === a ? verdict(true) : refuse("pending-mismatch");
}
