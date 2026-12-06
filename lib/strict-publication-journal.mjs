// Host-owned managed publication journal. This codec produces prospective
// records; the storage transaction must persist them before exposing results.
//
// Formats (docs/strict-publication.md, "Review-round history"): format 1 is
// sealed under the v1 domain and holds only legacy intents. Format 2 is sealed
// under the v2 domain and may hold both legacy intents and intents that carry
// roundHistoryVersion. Both formats are read; every write produces format 2,
// which reseals any legacy entries. Format and domain apply to the whole
// sealed record, so a v1-domain record claiming format 2 is refused.
import { createHmac, createSecretKey, timingSafeEqual } from "node:crypto";
import { parseStrictPublicationPointer, planStrictPublicationRecovery } from "./strict-publication.mjs";

const FORMAT = 2;
const DOMAINS = Object.freeze({ 1: "skel/strict-publication-journal/v1\0", 2: "skel/strict-publication-journal/v2\0" });
const MAX_INTENTS = 1024;
export const MAX_PUBLICATION_JOURNAL_BYTES = 4 * 1024 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ID_FIELDS = ["requestId", "sessionId", "reviewRoundId"];
const DIGEST_FIELDS = ["approvedVersion", "approvedCaptureVersion", "finalCaptureVersion",
  "coveragePolicyVersion", "completionEvidenceVersion"];

export function assertStrictPublicationProjectId(projectId) {
  if (typeof projectId !== "string" || !ID.test(projectId)) throw Error("invalid publication project");
}

function fields(value, names) {
  if (value === null || typeof value !== "object") throw Error("invalid publication journal record");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw Error("invalid publication journal record");
  const properties = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(properties).length !== names.length) throw Error("invalid publication journal record");
  return Object.fromEntries(names.map(name => {
    const property = Object.hasOwn(properties, name) ? properties[name] : null;
    if (!property?.enumerable || !Object.hasOwn(property, "value")) throw Error("invalid publication journal record");
    return [name, property.value];
  }));
}

const canonical = value => JSON.stringify(value);
const same = (left, right) => canonical(left) === canonical(right);

/**
 * options.history: "forbidden" (default: only the legacy shape) or "allowed"
 * (also the shape carrying roundHistoryVersion after completionEvidenceVersion).
 */
export function readStrictPublicationIntent(value, projectId, { history = "forbidden" } = {}) {
  if (history !== "forbidden" && history !== "allowed") throw Error("invalid publication intent history option");
  const withHistory = history === "allowed" && value !== null && typeof value === "object"
    && Object.hasOwn(value, "roundHistoryVersion");
  const digests = withHistory ? [...DIGEST_FIELDS, "roundHistoryVersion"] : DIGEST_FIELDS;
  const data = fields(value, [...ID_FIELDS, ...digests, "previous", "next"]);
  for (const key of ID_FIELDS) {
    if (typeof data[key] !== "string" || !ID.test(data[key])) throw Error("invalid publication intent identity");
  }
  for (const key of digests) {
    if (typeof data[key] !== "string" || !DIGEST.test(data[key])) throw Error("invalid publication intent digest");
  }
  const previous = data.previous === null ? null : parseStrictPublicationPointer(data.previous, projectId);
  const next = parseStrictPublicationPointer(data.next, projectId);
  if ((!previous && data.previous !== null) || !next) throw Error("invalid publication intent pointer");
  return Object.freeze({ ...data, previous, next });
}

function validateTransition(projectId, completed, intent, requests, publications) {
  const plan = planStrictPublicationRecovery(projectId, {
    completed, current: completed, pending: { previous: intent.previous, next: intent.next },
  });
  if (plan.kind !== "replace-current" || requests.has(intent.requestId) || publications.has(intent.next.publicationId)) {
    throw Error("conflicting publication journal history");
  }
}

function replay(value, projectId, sealedFormat) {
  const data = fields(value, ["format", "projectId", "entries", "pending"]);
  if (data.format !== sealedFormat || data.projectId !== projectId || !Array.isArray(data.entries)
    || data.entries.length + (data.pending === null ? 0 : 1) > MAX_INTENTS) {
    throw Error("invalid publication journal history");
  }
  const options = { history: sealedFormat === 2 ? "allowed" : "forbidden" };
  const requests = new Map(), publications = new Set(), entries = [];
  let completed = null;
  for (const entry of data.entries) {
    const intent = readStrictPublicationIntent(entry, projectId, options);
    validateTransition(projectId, completed, intent, requests, publications);
    requests.set(intent.requestId, intent);
    publications.add(intent.next.publicationId);
    completed = intent.next;
    entries.push(intent);
  }
  const pending = data.pending === null ? null : readStrictPublicationIntent(data.pending, projectId, options);
  if (pending) validateTransition(projectId, completed, pending, requests, publications);
  const record = Object.freeze({ format: sealedFormat, projectId, entries: Object.freeze(entries), pending });
  return { record, requests, publications, completed };
}

/** The host supplies a dedicated project key, separate from authority codes.
 * The authenticated snapshot detects modified bytes. A trusted host is still
 * responsible for custody, durable storage, and serialization with the pointer.
 */
export function createStrictPublicationJournal(projectId, projectKey) {
  assertStrictPublicationProjectId(projectId);
  if (!Buffer.isBuffer(projectKey) || projectKey.length !== 32) throw Error("invalid publication journal key");
  const key = createSecretKey(projectKey);
  const mac = (payload, format) => createHmac("sha256", key).update(DOMAINS[format]).update(payload).digest();

  // Every write is format 2 under the v2 domain; legacy entries are resealed.
  function seal(record) {
    const payload = Buffer.from(canonical({ ...record, format: FORMAT }), "utf8");
    if (payload.length + 65 > MAX_PUBLICATION_JOURNAL_BYTES) throw Error("publication journal byte limit");
    return Buffer.concat([Buffer.from(mac(payload, FORMAT).toString("hex") + "\n"), payload]);
  }

  function open(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length <= 65 || bytes.length > MAX_PUBLICATION_JOURNAL_BYTES || bytes[64] !== 10) {
      throw Error("invalid publication journal envelope");
    }
    const tag = bytes.toString("latin1", 0, 64);
    const payload = bytes.subarray(65);
    if (!DIGEST.test(tag)) throw Error("publication journal authentication failed");
    const tagBytes = Buffer.from(tag, "hex");
    // The domain that authenticates the bytes fixes the format replay accepts.
    const sealedFormat = [2, 1].find(format => timingSafeEqual(tagBytes, mac(payload, format)));
    if (!sealedFormat) throw Error("publication journal authentication failed");
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload);
    const state = replay(JSON.parse(decoded), projectId, sealedFormat);
    if (canonical(state.record) !== decoded) throw Error("noncanonical publication journal");
    return state;
  }

  return Object.freeze({
    createEmpty() {
      return seal({ format: FORMAT, projectId, entries: [], pending: null });
    },
    // The adapter verifies the retained intent before projecting its two
    // pointers into the coordinator's readState result.
    inspect(bytes) {
      const { record, completed } = open(bytes);
      return Object.freeze({ completed, pending: record.pending });
    },
    begin(bytes, value) {
      const state = open(bytes);
      const intent = readStrictPublicationIntent(value, projectId, { history: "allowed" });
      const retained = state.requests.get(intent.requestId);
      if (retained) {
        if (!same(retained, intent)) throw Error("publication request reused");
        return Object.freeze({ kind: "completed", next: retained.next });
      }
      const pending = state.record.pending;
      if (pending) {
        if (pending.requestId !== intent.requestId) throw Error("publication already pending");
        if (!same(pending, intent)) throw Error("publication request reused");
        return Object.freeze({ kind: "pending", next: pending.next });
      }
      if (state.record.entries.length === MAX_INTENTS) throw Error("publication journal full");
      validateTransition(projectId, state.completed, intent, state.requests, state.publications);
      const nextBytes = seal({ ...state.record, pending: intent });
      return Object.freeze({ kind: "created", bytes: nextBytes, next: intent.next });
    },
    complete(bytes, requestId, syncedPointer) {
      const { record } = open(bytes);
      const next = parseStrictPublicationPointer(syncedPointer, projectId);
      if (!record.pending || record.pending.requestId !== requestId || !next || !same(record.pending.next, next)) {
        throw Error("publication completion does not match pending intent");
      }
      return seal({ ...record, entries: [...record.entries, record.pending], pending: null });
    },
  });
}
