// #99/X11: the coordinator's injected anchor store over a private ext4
// directory. Wired into nothing and used on disposable files only. Not here:
// the Windows-side location (D2), production wiring. Strict stays unverified.
//
// One handle serves one store: the host supplies { contextKey, kind }, because
// readEntry receives only an instance ID and an entry's own context or kind is
// never the expected binding. Handles for other stores share the directory and
// its lock.
//
// Lock order: take the anchor lock last, inside any store lock. It is
// fail-fast, never waited on or expired. A leftover lock needs outside-host
// reconciliation.
//
// null means only "no such name in the locked directory listing". Anything
// else that is not a valid entry throws and is never rewritten.
import { createHash } from "node:crypto";
import { ANCHOR_HEAD_KINDS, canonicalAnchorJson, parseAnchorHead } from "./strict-anchor-head.mjs";
import { MAX_ANCHOR_ENTRY_BYTES, parseAnchorEntry, serializeAnchorEntry, validContext } from "./strict-anchor-entry.mjs";
import { MAX_ANCHOR_EVENT_LOG_BYTES, contextEvents, parseAnchorEventLog, serializeAnchorEventLog } from "./strict-anchor-event-log.mjs";
import { isInitialAnchorHead } from "./strict-anchor-verify.mjs";
import { anchorEntryDirectory } from "./strict-authority-file.mjs";

const PENDING_FORMAT = "skel/strict-anti-rollback/pending/v1";
const NAME_DOMAIN = "skel/strict-anti-rollback/context-name/v1\0";
const NAME = /^(?:entry-[0-9a-f]{64}-[0-9a-f]{64}|pending-[0-9a-f]{64}|events)$/;
const EVENT_LOG = "events";
const HEX64 = /^[0-9a-f]{64}$/;

// ANCHOR_LOCKED           another holder, or a leftover lock
// ANCHOR_LOCK_FAILED      the lock could not be established
// ANCHOR_REFUSED          invalid input, or an unsafe, corrupt or mismatched file
// ANCHOR_WRITE_FAILED     the write stopped before it could change the entry
// ANCHOR_OUTCOME_UNKNOWN  the change may or may not be in place or durable.
//   After a real I/O error the host must stop and check storage health first. A
//   later read or sync here may succeed and proves nothing.
export class StrictAnchorStoreError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = "StrictAnchorStoreError";
    this.code = code;
  }
}
const refuse = (message, cause) => { throw new StrictAnchorStoreError("ANCHOR_REFUSED", message, cause); };
function guarded(fn) {
  try { return fn(); } catch (error) {
    if (error instanceof StrictAnchorStoreError) throw error;
    return refuse("anchor entry refused", error);
  }
}
const digestId = value => typeof value === "string" && HEX64.test(value) ? value : refuse("invalid anchor digest");

/** Create the private directory. An existing one is refused. */
export function createAnchorDirectory(directory, storageOperations) {
  anchorEntryDirectory(directory, MAX_ANCHOR_ENTRY_BYTES, storageOperations).initialize();
}

// One directory's lock, and whether this caller holds it.
function directoryLock(files) {
  let held = false;
  return {
    held: () => held,
    withLock(fn) {
      let release, result;
      try { release = files.acquireLock(); } catch (cause) {
        throw cause.code === "EEXIST" ? new StrictAnchorStoreError("ANCHOR_LOCKED", "anchor lock held", cause)
          : new StrictAnchorStoreError("ANCHOR_LOCK_FAILED", "anchor lock unavailable", cause);
      }
      held = true;
      try { result = fn(); } catch (error) {
        held = false;
        try { release(); } catch { /* the first error decides; a leftover lock refuses the next caller */ }
        throw error;
      }
      held = false;
      try { release(); } catch (cause) {
        throw new StrictAnchorStoreError("ANCHOR_OUTCOME_UNKNOWN", "anchor lock release failed", cause);
      }
      return result;
    },
  };
}

function change(step) {
  let attempted = false;
  try { step(() => { attempted = true; }); } catch (cause) {
    throw attempted ? new StrictAnchorStoreError("ANCHOR_OUTCOME_UNKNOWN", "anchor write outcome is unknown", cause)
      : new StrictAnchorStoreError("ANCHOR_WRITE_FAILED", "anchor write failed, entry unchanged", cause);
  }
}

/**
 * Create the empty event log, once, when the directory is provisioned. The host
 * chooses the random ID and stores it outside the directory first: opening with
 * it is how a missing, recreated or swapped log is told from a new one. Never
 * reuse an ID: a new empty log under the old one would be accepted. An
 * existing log is refused, never replaced.
 */
export function createAnchorEventLog(directory, eventLogId, storageOperations) {
  const files = anchorEntryDirectory(directory, MAX_ANCHOR_EVENT_LOG_BYTES, storageOperations);
  const bytes = guarded(() => serializeAnchorEventLog(eventLogId, []));
  directoryLock(files).withLock(() => {
    guarded(() => { if (files.names().includes(EVENT_LOG)) refuse("anchor event log exists"); });
    change(attempt => files.replace(EVENT_LOG, bytes, attempt));
  });
}

/** With eventLogId the store also has checkEvents, appendEvent and readEvents, for recovery. */
export function openAnchorFileStore(directory, { contextKey, kind, eventLogId } = {}, storageOperations) {
  if (!validContext(contextKey) || !ANCHOR_HEAD_KINDS.includes(kind)) refuse("invalid anchor binding");
  const files = anchorEntryDirectory(directory, MAX_ANCHOR_ENTRY_BYTES, storageOperations);
  // The context only ever reaches a name hashed. Instance IDs are already digests.
  const context = createHash("sha256").update(NAME_DOMAIN).update(contextKey).digest("hex");
  const entryPrefix = `entry-${context}-`, pendingName = `pending-${context}`;
  const lock = directoryLock(files);
  const logFiles = anchorEntryDirectory(directory, MAX_ANCHOR_EVENT_LOG_BYTES, storageOperations);

  function names() {
    if (!lock.held()) refuse("anchor lock is not held");
    const found = files.names();
    if (!found.every(name => NAME.test(name))) refuse("unexpected anchor directory entry");
    return found;
  }
  const requireContext = value => { if (value !== contextKey) refuse("anchor context mismatch"); };

  function entryIn(found, instanceId) {
    const name = entryPrefix + digestId(instanceId);
    const matches = found.filter(item => item.startsWith("entry-") && item.endsWith(`-${instanceId}`));
    if (matches.some(item => item !== name)) refuse("anchor entry belongs to another context");
    return matches.length ? parseAnchorEntry(files.read(name), { contextKey, instanceId, kind }) : null;
  }

  function pendingBytes({ instanceId, token, initialHead }) {
    const head = parseAnchorHead(initialHead);
    if (head.kind !== kind || !isInitialAnchorHead(head)) refuse("invalid pending enrollment head");
    const bytes = Buffer.from(canonicalAnchorJson({ format: PENDING_FORMAT, contextKey,
      instanceId: digestId(instanceId), token: digestId(token), initialHead }));
    if (bytes.length > MAX_ANCHOR_ENTRY_BYTES) refuse("pending enrollment too large");
    return bytes;
  }
  function pendingNow() {
    if (!names().includes(pendingName)) return null;
    const bytes = files.read(pendingName), { instanceId, token, initialHead } = JSON.parse(bytes.toString("utf8"));
    const pending = Object.freeze({ instanceId, token, initialHead });
    // Re-encoding covers the format, the context, extra fields and the encoding.
    if (!pendingBytes(pending).equals(bytes)) refuse("invalid pending enrollment");
    return pending;
  }

  function eventRecords() {
    if (!names().includes(EVENT_LOG)) refuse("anchor event log is missing");
    return parseAnchorEventLog(logFiles.read(EVENT_LOG), eventLogId);
  }
  const extendedLog = (key, events) => guarded(() => {
    requireContext(key);
    return serializeAnchorEventLog(eventLogId, [...eventRecords(), ...events.map(event => ({ contextKey, event }))]);
  });
  const eventMethods = eventLogId === undefined ? {} : {
    checkEvents(key, events) { extendedLog(key, events); },
    appendEvent(key, event) {
      const bytes = extendedLog(key, [event]);
      change(attempt => logFiles.replace(EVENT_LOG, bytes, attempt));
    },
    readEvents: key => guarded(() => { requireContext(key); return contextEvents(eventRecords(), contextKey); }),
  };

  return Object.freeze({
    ...eventMethods,
    withLock: lock.withLock,
    readEntry: instanceId => guarded(() => entryIn(names(), instanceId)),
    readPending: key => guarded(() => { requireContext(key); return pendingNow(); }),
    readLiveEntries: key => guarded(() => {
      requireContext(key);
      const found = names();
      return found.filter(name => name.startsWith(entryPrefix))
        .map(name => entryIn(found, name.slice(entryPrefix.length))).filter(entry => entry.status === "live");
    }),
    writeEntry(key, entry) {
      const bytes = guarded(() => {
        requireContext(key);
        const data = serializeAnchorEntry(contextKey, entry);
        parseAnchorEntry(data, { contextKey, instanceId: entry.instanceId, kind });
        // Reading the current entry first means a corrupt one is never replaced.
        if (entryIn(names(), entry.instanceId)?.status === "retired") refuse("anchor instance is retired");
        return data;
      });
      change(attempt => files.replace(entryPrefix + entry.instanceId, bytes, attempt));
    },
    writePending(key, pending) {
      const bytes = guarded(() => {
        requireContext(key);
        if (pendingNow()) refuse("pending enrollment exists");
        return pendingBytes(pending);
      });
      change(attempt => files.replace(pendingName, bytes, attempt));
    },
    clearPending(key, pending) {
      guarded(() => {
        requireContext(key);
        const current = pendingNow();
        if (!current || !pendingBytes(current).equals(pendingBytes(pending))) refuse("pending enrollment differs");
      });
      change(attempt => files.remove(pendingName, attempt));
    },
  });
}
