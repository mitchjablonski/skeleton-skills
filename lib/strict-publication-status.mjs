// #99 / #78: human-facing status and recovery copy for managed version
// publication (docs/strict-publication.md).
//
// PROPOSAL, wired into nothing. It turns one outcome from the host publication
// store (lib/strict-publication-store.mjs) into what the launcher's control
// window shows, plus a minimal notice for the agent's untrusted terminal. The
// store returns outcome objects for resolve, recover and begin. Opening or
// enrolling a store throws instead; the host is expected to map those failures
// to the fixed FAILURE_REASONS below. No host does that mapping yet.
//
// Rules this copy keeps (tests enforce them):
//   - Never claims containment, safety, a human decision or delivery. Every
//     status carries NO_CLAIM.
//   - An unavailable result after begin is unknown: the intent may or may not
//     have been recorded. The copy never says "nothing was published" or "not
//     created", and it never suggests starting a different publication.
//   - A lost key is permanent: there is no backup or rotation yet. The copy
//     never suggests re-enrolling, deleting the key, or editing current.json or
//     the journal, and it never shows a path.
//   - Pointers are validated with parseStrictPublicationPointer for the exact
//     project. Anything else is reported as an unreadable outcome.
//   - The agent notice only says to wait.

import { parseStrictPublicationPointer } from "./strict-publication.mjs";

const freeze = Object.freeze;

export const PUBLICATION_OPERATIONS = freeze(["resolve", "recover", "begin", "open", "enroll"]);
export const FAILURE_REASONS = freeze({
  open: freeze(["key-missing", "custody-unsafe", "journal-missing", "requires-recovery", "unreadable"]),
  enroll: freeze(["already-enrolled", "partial-enrollment", "custody-unsafe", "unreadable"]),
});

export const NO_CLAIM = "Strict status remains unverified: this is the host's account of its own publication records, not proof that the boundary held.";
const AGENT_WAIT = "Publication is handled outside this session. Wait for the person at the launcher.";
const KEEP = "Keep the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key.";

const short = (pointer) => pointer.outputVersion.slice(0, 12);
const version = (pointer) => `version ${short(pointer)} (sequence ${pointer.sequence})`;

function status(state, title, summary, next, current = null) {
  return freeze({ state, title, summary, next, current, agentNotice: AGENT_WAIT, note: NO_CLAIM });
}

const UNREADABLE = () => status("unreadable", "Publication status unreadable",
  "The host returned a publication outcome this page doesn't recognize, so nothing is shown as current.",
  KEEP);

function selection(projectId, outcome) {
  if (outcome.current === null) {
    return status("empty", "Nothing published yet",
      "This project has no published version. The host verified that the store is empty.",
      "Publish a version from the launcher's control window when a reviewed version is ready.");
  }
  const current = parseStrictPublicationPointer(outcome.current, projectId);
  if (!current) return UNREADABLE();
  return status("published", "Current version",
    `The current published output is ${version(current)}. The host verified this version before showing it.`,
    "Readers get this exact version through the host. Don't read the managed directory directly.", current);
}

const FAILURES = {
  open: {
    "key-missing": ["Publication key missing",
      "This project's publication key is missing, so its publication records can't be verified. A lost key can't be recovered: there is no backup or rotation yet.",
      `Don't enroll this project again: that would abandon its publication history. ${KEEP}`],
    "custody-unsafe": ["Publication key not trusted",
      "The publication key or its directory has unexpected ownership or permissions, so the host refuses to use it.",
      `Inspect the ownership and permissions from outside the session. ${KEEP}`],
    "journal-missing": ["Publication journal missing",
      "The publication journal is missing, so the host can't tell which versions were published.",
      `Don't enroll this project again. ${KEEP}`],
    "requires-recovery": ["Publication records disagree",
      "The current version and the publication journal don't agree in a way the host can repair, so publishing and reading are refused.",
      KEEP],
    unreadable: ["Publication store unreadable",
      "The host couldn't read the publication store, so nothing is shown as current.",
      KEEP],
  },
  enroll: {
    "already-enrolled": ["Already enrolled",
      "This project already has a publication store. Enrollment never replaces an existing key.",
      "Open the existing store instead. If it can't be opened, its status says why."],
    "partial-enrollment": ["Enrollment didn't finish",
      "Enrollment stopped partway, so the store exists but can't be used, and enrolling again is refused.",
      "Inspect the store from outside the session. Only an empty, never-used store may be removed before enrolling again."],
    "custody-unsafe": ["Enrollment refused",
      "The store's directory has unexpected ownership or permissions, so the host refused to create a key there.",
      "Fix the directory's ownership and permissions from outside the session, then enroll again."],
    unreadable: ["Enrollment failed",
      "Enrollment failed before the host could confirm a usable store.",
      "Check the store's status before trying again: enrollment may have stopped partway."],
  },
};

/**
 * One store outcome -> { state, title, summary, next, current, agentNotice, note }.
 * `next` is for the control window only; `agentNotice` is all the agent sees.
 */
export function publicationStatus(projectId, operation, outcome) {
  try {
    if (!PUBLICATION_OPERATIONS.includes(operation) || outcome === null || typeof outcome !== "object") return UNREADABLE();
    if (operation === "open" || operation === "enroll") {
      const reason = outcome.kind === "failed" ? outcome.reason : null;
      if (!FAILURE_REASONS[operation].includes(reason)) return UNREADABLE();
      return status(`${operation}-${reason}`, ...FAILURES[operation][reason]);
    }
    if (operation === "resolve" || operation === "recover") {
      if (outcome.kind === "selection") return selection(projectId, outcome);
      if (outcome.kind !== "unavailable") return UNREADABLE();
      return operation === "resolve"
        ? status("unavailable", "No verified current version",
          "The host couldn't verify a current version. A publication may be unfinished, or the records may disagree.",
          `Run recovery from the launcher's control window. ${KEEP}`)
        : status("recovery-refused", "Recovery refused",
          "The host couldn't finish or confirm the recorded publication, so nothing is shown as current.",
          KEEP);
    }
    // begin
    if (outcome.kind === "unavailable") {
      return status("outcome-unknown", "Publication outcome unknown",
        "The host can't confirm whether this publication was recorded. It may have been.",
        "Don't start a different publication. Run recovery from the launcher's control window: it finishes the recorded request if there is one, or refuses.");
    }
    const next = outcome.kind === "pending" || outcome.kind === "completed"
      ? parseStrictPublicationPointer(outcome.next, projectId) : null;
    if (!next) return UNREADABLE();
    return outcome.kind === "pending"
      ? status("pending", "Publication recorded, not finished",
        `Publishing ${version(next)} is recorded but not finished. New reads wait until it completes; readers already pinned to the previous version can finish.`,
        "Run recovery from the launcher's control window to finish it.", next)
      : status("already-published", "Already published",
        `This exact request was already published as ${version(next)}. Nothing new was recorded.`,
        "Nothing to do. Readers get this version through the host unless a later one replaced it.", next);
  } catch {
    return UNREADABLE();
  }
}
