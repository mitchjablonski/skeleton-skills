// #99 / #78: human-facing status and recovery copy for managed version
// publication (docs/strict-publication.md).
//
// PROPOSAL, wired into nothing. It turns one outcome from the host publication
// store (lib/strict-publication-store.mjs) into what the launcher's control
// window shows, plus a minimal notice for the agent's untrusted terminal. The
// store returns outcome objects for resolve, recover and begin. Opening or
// enrolling a store throws instead; the host is expected to map those failures
// to the fixed FAILURE_REASONS below, inspecting the store where one error can
// mean several things (an existing directory can be a full, partial or empty
// enrollment). No host does that mapping yet.
//
// Rules this copy keeps (tests snapshot every string and enforce these):
//   - Never claims containment, safety, a human review or decision, delivery
//     or durability. Every status carries NO_CLAIM.
//   - An unavailable result never means "absent". After begin it means the
//     outcome is unknown: retrying the exact request returns the recorded
//     outcome, and recovery may finish an earlier request instead.
//   - An unavailable result after recover means recovery didn't finish and may
//     have partly progressed, not that it refused cleanly.
//   - A pending publication blocks reads: new reads are refused (not queued)
//     until recovery finishes it.
//   - A lost key is permanent: there is no backup or rotation yet. The copy
//     never suggests re-enrolling over an existing store, deleting the key or
//     the lock, or editing current.json or the journal, and it never shows a
//     path. Removing a store is left to an outside-host procedure.
//   - Pointers are validated with parseStrictPublicationPointer for the exact
//     project. Anything else is reported as an unreadable outcome.
//   - The agent notice only says to wait.

import { parseStrictPublicationPointer } from "./strict-publication.mjs";
import { CONTROL_TAB } from "./strict-decision-codes.mjs";

const freeze = Object.freeze;

export const PUBLICATION_OPERATIONS = freeze(["resolve", "recover", "begin", "open", "enroll"]);
export const FAILURE_REASONS = freeze({
  open: freeze(["lock-held", "not-found", "key-missing", "key-invalid", "directory-unsafe", "journal-missing",
    "journal-unauthenticated", "records-conflict", "unsupported-platform", "unreadable"]),
  enroll: freeze(["lock-held", "store-exists", "directory-unsafe", "unsupported-platform", "unreadable"]),
});

export const NO_CLAIM = "Strict status remains unverified: this is the host's account of its own publication records, not proof that the boundary held.";
const AGENT_WAIT = "Publication is handled outside this session. Wait for the person at the launcher.";
const KEEP = "Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock.";
const BUSY = "Another host operation may still be using the store. Try again shortly.";
const LOCK_STALE = "If no host operation is running, the lock may be left from a crash; that needs inspection from outside the session. Don't delete the lock from here.";

const version = (pointer) => `version ${pointer.outputVersion.slice(0, 12)} (sequence ${pointer.sequence})`;

// `current` is set only from a verified selection. `target` is the version a
// begin outcome names (pending or an exact historical retry); it is never the
// current selection.
function status(state, title, summary, next, { current = null, target = null } = {}) {
  return freeze({ state, title, summary, next, current, target, agentNotice: AGENT_WAIT, note: NO_CLAIM });
}

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const SHAPES = { // the exact own data keys each operation's outcome may have, by kind
  resolve: { selection: ["kind", "current"], unavailable: ["kind"] },
  recover: { selection: ["kind", "current"], unavailable: ["kind"] },
  begin: { pending: ["kind", "next"], completed: ["kind", "next"], unavailable: ["kind"] },
  open: { failed: ["kind", "reason"] },
  enroll: { failed: ["kind", "reason"] },
};

/** A plain object with exactly the expected own data properties, copied once; otherwise null. */
function record(operation, value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const kind = Object.hasOwn(descriptors, "kind") && Object.hasOwn(descriptors.kind, "value") ? descriptors.kind.value : null;
  const keys = typeof kind === "string" && Object.hasOwn(SHAPES[operation], kind) ? SHAPES[operation][kind] : null;
  if (!keys || Reflect.ownKeys(descriptors).length !== keys.length) return null;
  const copy = {};
  for (const key of keys) {
    const d = Object.hasOwn(descriptors, key) ? descriptors[key] : null;
    if (!d?.enumerable || !Object.hasOwn(d, "value")) return null;
    copy[key] = d.value;
  }
  return copy;
}

const UNREADABLE = () => status("unreadable", "Publication status unreadable",
  "The host returned a publication outcome this page doesn't recognize, so no version is shown as current.",
  KEEP);

function selection(projectId, outcome) {
  if (outcome.current === null) {
    return status("empty", "Nothing published yet",
      "No publication has been recorded for this project.",
      `Publish a version from ${CONTROL_TAB} when one is ready.`);
  }
  const current = parseStrictPublicationPointer(outcome.current, projectId);
  if (!current) return UNREADABLE();
  return status("published", "Current version",
    `As of this check, the current published output is ${version(current)}. It passed the host's version check.`,
    "Readers get this exact version through the host until a later publication replaces it. Don't read the managed directory directly.",
    { current });
}

const FAILURES = {
  open: {
    "lock-held": ["Publication store busy", `The store's lock is held, so it couldn't be opened. ${BUSY}`, LOCK_STALE],
    "not-found": ["No publication store found",
      "There is no publication store where this project's should be. The project may never have been enrolled, or its store may have moved.",
      "Check from outside the session whether this project was enrolled before. Enroll it only if it never was."],
    "key-missing": ["Publication key missing",
      "This project's publication key is missing, so its publication records can't be verified. A lost key can't be recovered, and there is no backup or rotation yet.",
      `Don't enroll this project again: that would abandon its publication history. ${KEEP}`],
    "key-invalid": ["Publication key not usable",
      "The publication key isn't a plain file of the right size with one link and the expected owner and permissions, or it changed while being read, so the host refuses to use it. A symbolic link counts as unusable.",
      KEEP],
    "directory-unsafe": ["Publication store not trusted",
      "The store's directory, or a directory above it, isn't a plain directory with the expected owner and permissions (a symbolic link counts as unsafe), so the host refuses to use it.",
      `Inspect it from outside the session. ${KEEP}`],
    "journal-missing": ["Publication journal missing",
      "The publication journal is missing, so the host can't tell which versions were published.",
      `Don't enroll this project again. ${KEEP}`],
    "journal-unauthenticated": ["Publication journal failed verification",
      "The publication journal doesn't verify with this project's key. It may have been changed or damaged, or it may belong to a different key.",
      `Treat its contents as untrusted. ${KEEP}`],
    "records-conflict": ["Publication records disagree",
      "The current version and the publication journal disagree in a way the host can't repair, so publishing and reading are refused.",
      KEEP],
    "unsupported-platform": ["Publication not supported here",
      "Managed publication needs a Linux host filesystem, so this host can't open the store.",
      "Open the store from a supported Linux host."],
    unreadable: ["Publication store unreadable",
      "The host couldn't read the publication store, so no version is shown as current.",
      KEEP],
  },
  enroll: {
    "lock-held": ["Enrollment interrupted",
      "Another host operation took the store's lock while enrollment was creating the store, so the store directory now exists but enrollment didn't finish.",
      "Open the store to see its status before trying anything else. Don't delete the lock from here."],
    "store-exists": ["Store already exists",
      "A publication store directory already exists for this project. It may be a complete enrollment, a partial one, or an empty directory. Enrollment never replaces it.",
      "Open the existing store: its status says whether it can be used. Anything beyond that is an outside-host inspection, never done from this window."],
    "directory-unsafe": ["Enrollment refused",
      "The store's directory, or a directory above it, isn't a plain directory with the expected owner and permissions (a symbolic link counts as unsafe), so the host refused to create a key there.",
      "Correct it from outside the session; changing ownership or permissions won't fix a symbolic link or a file. If the store directory was already created, enrollment is refused from then on; open it to see its status."],
    "unsupported-platform": ["Publication not supported here",
      "Managed publication needs a Linux host filesystem, so this host can't enroll the project.",
      "Enroll from a supported Linux host."],
    unreadable: ["Enrollment failed",
      "Enrollment failed before the host could confirm a usable store. It may have stopped partway.",
      "Open the store to see its status before trying anything else. If a store directory was created, leave it as it is for inspection from outside the session, and don't delete the key or the lock."],
  },
};

/**
 * One store outcome -> { state, title, summary, next, current, agentNotice, note }.
 * `next` is for the control window only; `agentNotice` is all the agent sees.
 */
export function publicationStatus(projectId, operation, outcome) {
  try {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) || !PUBLICATION_OPERATIONS.includes(operation)) return UNREADABLE();
    const o = record(operation, outcome); // read once: later checks use this copy
    if (!o) return UNREADABLE();
    if (operation === "open" || operation === "enroll") {
      if (!FAILURE_REASONS[operation].includes(o.reason)) return UNREADABLE();
      return status(`${operation}-${o.reason}`, ...FAILURES[operation][o.reason]);
    }
    if (operation === "resolve" || operation === "recover") {
      if (o.kind === "selection") return selection(projectId, o);
      return operation === "resolve"
        ? status("unavailable", "No verified current version",
          "The host couldn't confirm a current version. Another operation may be using the store, a publication may be unfinished, a stored version may have failed the host's check, or the records may disagree.",
          `Try again shortly. If it persists and storage may have failed, have storage checked from outside the session first; then run recovery from ${CONTROL_TAB}. ${KEEP}`)
        : status("recovery-incomplete", "Recovery didn't finish",
          "Recovery stopped before the host could confirm a current version. It may have partly progressed: the current version may already have changed. Another operation may be using the store, a check may have failed, or the records may disagree.",
          `If this may be a storage error, have storage checked from outside the session before retrying recovery: a later successful write doesn't prove an earlier one landed. Otherwise check the status again shortly, then retry recovery. ${KEEP}`);
    }
    // begin
    if (o.kind === "unavailable") {
      return status("outcome-unknown", "Publication outcome unknown",
        "The host can't confirm whether this request was recorded. It may have been. Another publication may also be unfinished.",
        "Retry this exact request, with the same request ID, once the cause is fixed. If it was recorded, the retry returns that. If the retry keeps failing, the request may have been refused for good; check the status before preparing a new request. Recovery finishes whichever publication is recorded, which may be an earlier request rather than this one.");
    }
    const target = parseStrictPublicationPointer(o.next, projectId);
    if (!target) return UNREADABLE();
    return o.kind === "pending"
      ? status("pending", "Publication recorded, not finished",
        `Publishing ${version(target)} is recorded but not finished. New reads are refused until recovery finishes it.`,
        `Run recovery from ${CONTROL_TAB} to finish it.`, { target })
      : status("already-published", "Already published",
        `This exact request was already published as ${version(target)}. Nothing new was recorded.`,
        "Nothing to do. A later publication may since have replaced it; check the current version.", { target });
  } catch {
    return UNREADABLE();
  }
}
