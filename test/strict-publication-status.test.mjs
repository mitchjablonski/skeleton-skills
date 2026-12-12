import { test } from "node:test";
import assert from "node:assert/strict";
import { FAILURE_REASONS, NO_CLAIM, PUBLICATION_OPERATIONS, publicationStatus } from "../lib/strict-publication-status.mjs";

const PROJECT = "example-project";
const pointer = (sequence = 3, digit = "a") => ({ projectId: PROJECT, publicationId: `pub-${sequence}`, sequence, outputVersion: digit.repeat(64) });
const WAIT = "Publication is handled outside this session. Wait for the person at the launcher.";
const text = (s) => `${s.title} ${s.summary} ${s.next}`;

// The exact copy for every state is the reviewed spec: any wording change must
// update this table, and the rule checks below run over every state as well.
const COPY = {
  "empty": ["Nothing published yet",
    "No publication has been recorded for this project.",
    "Publish a version from the terminal tab showing the SKELETON STRICT CONTROL banner when one is ready."],
  "published": ["Current version",
    "As of this check, the current published output is version aaaaaaaaaaaa (sequence 3). It passed the host's version check.",
    "Readers get this exact version through the host until a later publication replaces it. Don't read the managed directory directly."],
  "unavailable": ["No verified current version",
    "The host couldn't confirm a current version. Another operation may be using the store, a publication may be unfinished, a stored version may have failed the host's check, or the records may disagree.",
    "Try again shortly. If it persists and storage may have failed, have storage checked from outside the session first; then run recovery from the terminal tab showing the SKELETON STRICT CONTROL banner. Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "recovery-incomplete": ["Recovery didn't finish",
    "Recovery stopped before the host could confirm a current version. It may have partly progressed: the current version may already have changed. Another operation may be using the store, a check may have failed, or the records may disagree.",
    "If this may be a storage error, have storage checked from outside the session before retrying recovery: a later successful write doesn't prove an earlier one landed. Otherwise check the status again shortly, then retry recovery. Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "pending": ["Publication recorded, not finished",
    "Publishing version bbbbbbbbbbbb (sequence 4) is recorded but not finished. New reads are refused until recovery finishes it.",
    "Run recovery from the terminal tab showing the SKELETON STRICT CONTROL banner to finish it."],
  "already-published": ["Already published",
    "This exact request was already published as version bbbbbbbbbbbb (sequence 4). Nothing new was recorded.",
    "Nothing to do. A later publication may since have replaced it; check the current version."],
  "outcome-unknown": ["Publication outcome unknown",
    "The host can't confirm whether this request was recorded. It may have been. Another publication may also be unfinished.",
    "Retry this exact request, with the same request ID, once the cause is fixed. If it was recorded, the retry returns that. If the retry keeps failing, the request may have been refused for good; check the status before preparing a new request. Recovery finishes whichever publication is recorded, which may be an earlier request rather than this one."],
  "open-lock-held": ["Publication store busy",
    "The store's lock is held, so it couldn't be opened. Another host operation may still be using the store. Try again shortly.",
    "If no host operation is running, the lock may be left from a crash; that needs inspection from outside the session. Don't delete the lock from here."],
  "open-not-found": ["No publication store found",
    "There is no publication store where this project's should be. The project may never have been enrolled, or its store may have moved.",
    "Check from outside the session whether this project was enrolled before. Enroll it only if it never was."],
  "open-key-missing": ["Publication key missing",
    "This project's publication key is missing, so its publication records can't be verified. A lost key can't be recovered, and there is no backup or rotation yet.",
    "Don't enroll this project again: that would abandon its publication history. Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "open-key-invalid": ["Publication key not usable",
    "The publication key isn't a plain file of the right size with one link and the expected owner and permissions, or it changed while being read, so the host refuses to use it. A symbolic link counts as unusable.",
    "Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "open-directory-unsafe": ["Publication store not trusted",
    "The store's directory, or a directory above it, isn't a plain directory with the expected owner and permissions (a symbolic link counts as unsafe), so the host refuses to use it.",
    "Inspect it from outside the session. Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "open-journal-missing": ["Publication journal missing",
    "The publication journal is missing, so the host can't tell which versions were published.",
    "Don't enroll this project again. Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "open-journal-unauthenticated": ["Publication journal failed verification",
    "The publication journal doesn't verify with this project's key. It may have been changed or damaged, or it may belong to a different key.",
    "Treat its contents as untrusted. Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "open-records-conflict": ["Publication records disagree",
    "The current version and the publication journal disagree in a way the host can't repair, so publishing and reading are refused.",
    "Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "open-unsupported-platform": ["Publication not supported here",
    "Managed publication needs a Linux host filesystem, so this host can't open the store.",
    "Open the store from a supported Linux host."],
  "open-unreadable": ["Publication store unreadable",
    "The host couldn't read the publication store, so no version is shown as current.",
    "Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."],
  "enroll-lock-held": ["Enrollment interrupted",
    "Another host operation took the store's lock while enrollment was creating the store, so the store directory now exists but enrollment didn't finish.",
    "Open the store to see its status before trying anything else. Don't delete the lock from here."],
  "enroll-store-exists": ["Store already exists",
    "A publication store directory already exists for this project. It may be a complete enrollment, a partial one, or an empty directory. Enrollment never replaces it.",
    "Open the existing store: its status says whether it can be used. Anything beyond that is an outside-host inspection, never done from this window."],
  "enroll-directory-unsafe": ["Enrollment refused",
    "The store's directory, or a directory above it, isn't a plain directory with the expected owner and permissions (a symbolic link counts as unsafe), so the host refused to create a key there.",
    "Correct it from outside the session; changing ownership or permissions won't fix a symbolic link or a file. If the store directory was already created, enrollment is refused from then on; open it to see its status."],
  "enroll-unsupported-platform": ["Publication not supported here",
    "Managed publication needs a Linux host filesystem, so this host can't enroll the project.",
    "Enroll from a supported Linux host."],
  "enroll-unreadable": ["Enrollment failed",
    "Enrollment failed before the host could confirm a usable store. It may have stopped partway.",
    "Open the store to see its status before trying anything else. If a store directory was created, leave it as it is for inspection from outside the session, and don't delete the key or the lock."],
  "unreadable": ["Publication status unreadable",
    "The host returned a publication outcome this page doesn't recognize, so no version is shown as current.",
    "Leave the store as it is for inspection from outside the session. Don't edit current.json or the journal, and don't delete the key or the lock."]
};

// Every outcome the presenter accepts, in COPY order, plus malformed ones.
const CASES = [
  ["resolve", { kind: "selection", current: null }],
  ["resolve", { kind: "selection", current: pointer(3, "a") }],
  ["resolve", { kind: "unavailable" }],
  ["recover", { kind: "unavailable" }],
  ["begin", { kind: "pending", next: pointer(4, "b") }],
  ["begin", { kind: "completed", next: pointer(4, "b") }],
  ["begin", { kind: "unavailable" }],
  ...Object.entries(FAILURE_REASONS).flatMap(([op, reasons]) => reasons.map((reason) => [op, { kind: "failed", reason }])),
];
const MALFORMED = [
  ["resolve", null], ["resolve", "selection"], ["resolve", { kind: "pending", next: pointer() }],
  ["recover", { kind: "selection", current: { ...pointer(), projectId: "other-project" } }],
  ["recover", { kind: "selection", current: { ...pointer(), outputVersion: "A".repeat(64) } }],
  ["recover", { kind: "selection", current: { ...pointer(), sequence: 0 } }],
  ["recover", { kind: "selection", current: { ...pointer(), extra: 1 } }],
  ["begin", { kind: "pending", next: null }],
  ["begin", { kind: "pending", next: { ...pointer(), projectId: "other-project" } }],
  ["begin", { kind: "completed", next: { ...pointer(), outputVersion: "z".repeat(64) } }],
  ["begin", { kind: "created", next: pointer() }], ["begin", { kind: "selection", current: pointer() }],
  ["open", { kind: "failed", reason: "store-exists" }], ["enroll", { kind: "failed", reason: "key-missing" }],
  ["open", { kind: "failed", reason: "toString" }], ["open", { kind: "unavailable" }],
  ["publish", { kind: "unavailable" }], [{ toString: () => "resolve" }, { kind: "unavailable" }], [["recover"], { kind: "unavailable" }], ["begin", { get kind() { throw Error("hostile"); } }],
  ["resolve", { kind: "unavailable", extra: 1 }], ["begin", { kind: "unavailable", next: pointer() }],
  ["resolve", Object.assign(["unavailable"], { kind: "unavailable" })],
  ["resolve", Object.assign(Object.create({ inherited: 1 }), { kind: "unavailable" })],
  ["open", { kind: "failed" }], ["recover", { kind: "selection" }],
  ["begin", { kind: "pending", get next() { return pointer(); } }],
  ["resolve", Object.defineProperty({ kind: "selection" }, "current", { value: null, enumerable: false })],
];
const ALL = [...CASES, ...MALFORMED];
const statusOf = ([op, outcome]) => publicationStatus(PROJECT, op, outcome);

test("every accepted outcome shows exactly the reviewed copy", () => {
  const shown = Object.fromEntries([...CASES, MALFORMED[0]].map((c) => { const s = statusOf(c); return [s.state, [s.title, s.summary, s.next]]; }));
  assert.deepEqual(shown, COPY);
  assert.deepEqual(PUBLICATION_OPERATIONS, ["resolve", "recover", "begin", "open", "enroll"]);
});

test("every state carries the no-claim note and the agent sees only the wait notice", () => {
  for (const [i, c] of ALL.entries()) {
    const s = statusOf(c);
    assert.equal(s.note, NO_CLAIM, `case ${i}`);
    assert.equal(s.agentNotice, WAIT, `case ${i}`);
    assert.ok(Object.isFrozen(s));
  }
});

test("malformed or unexpected outcomes are unreadable and show no version", () => {
  for (const [i, c] of MALFORMED.entries()) {
    const s = statusOf(c);
    assert.equal(s.state, "unreadable", `case ${i}`);
    assert.equal(s.current, null);
  }
});

test("only a verified selection sets current; a begin outcome names its target separately", () => {
  const s = publicationStatus(PROJECT, "resolve", { kind: "selection", current: pointer(7, "c") });
  assert.match(s.summary, /version cccccccccccc \(sequence 7\)/);
  assert.deepEqual(s.current, pointer(7, "c"));
  assert.equal(s.target, null);
  assert.ok(Object.isFrozen(s.current));
  for (const kind of ["pending", "completed"]) {
    const b = publicationStatus(PROJECT, "begin", { kind, next: pointer(8, "d") });
    assert.match(b.summary, /version dddddddddddd \(sequence 8\)/);
    assert.equal(b.current, null, kind);
    assert.deepEqual(b.target, pointer(8, "d"));
    assert.ok(Object.isFrozen(b.target));
  }
  for (const c of [...CASES, ...MALFORMED]) {
    const st = statusOf(c);
    assert.equal(st.current !== null, st.state === "published", st.state);
    assert.equal(st.target !== null, ["pending", "already-published"].includes(st.state), st.state);
  }
});

test("an invalid project ID is unreadable for every outcome, including ones with no pointer", () => {
  for (const id of [null, undefined, "", "../escape", "a b", "-lead", 7, "x".repeat(257)]) {
    for (const [op, outcome] of CASES) assert.equal(publicationStatus(id, op, outcome).state, "unreadable", `${String(id)} ${op}`);
  }
  assert.equal(publicationStatus("x".repeat(256), "resolve", { kind: "selection", current: null }).state, "empty");
});

test("an outcome is read once, as a plain record with exactly its kind's keys", () => {
  let reads = 0;
  const flipping = { next: pointer(), get kind() { reads += 1; return reads === 1 ? "pending" : "completed"; } };
  assert.equal(publicationStatus(PROJECT, "begin", flipping).state, "unreadable", "accessor kind refused");
  let nextReads = 0;
  const target = pointer();
  const counted = new Proxy({ kind: "pending", next: target }, {
    getOwnPropertyDescriptor(t, k) { if (k === "next") nextReads += 1; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  const viaProxy = publicationStatus(PROJECT, "begin", counted);
  assert.equal(viaProxy.state, "pending");
  assert.equal(nextReads, 1, "the descriptor is read once and copied");
  assert.equal(publicationStatus(PROJECT, "resolve", Object.freeze({ kind: "unavailable" })).state, "unavailable");
  assert.equal(publicationStatus(PROJECT, "resolve", Object.assign(Object.create(null), { kind: "unavailable" })).state, "unavailable");
});

const UNKNOWN = ["unavailable", "recovery-incomplete", "outcome-unknown", "open-unreadable", "enroll-unreadable", "unreadable"];
test("an unknown or unavailable outcome is never reported as absent", () => {
  for (const c of ALL) {
    const s = statusOf(c);
    if (!UNKNOWN.includes(s.state)) continue;
    assert.doesNotMatch(text(s), /\b(nothing (was |has been )?(published|recorded|created)|no (publication|version) (was|has been|exists)|absent|(doesn't|does not) exist|(not|never|wasn't|weren't|didn't|hasn't) (been )?(created|recorded|published|record|publish))\b/i, s.state);
  }
  assert.match(publicationStatus(PROJECT, "begin", { kind: "unavailable" }).next, /same request ID/);
  const unknown = publicationStatus(PROJECT, "begin", { kind: "unavailable" });
  for (const clause of clauses(unknown.next)) {
    if (/^check the status before preparing a new request/i.test(clause)) continue;
    assert.doesNotMatch(clause, /\b(new|fresh|different|another) (publication|request)( ID)?\b/i, clause);
  }
  assert.match(unknown.next, /may have been refused for good/);
  assert.match(publicationStatus(PROJECT, "begin", { kind: "completed", next: pointer() }).next, /A later publication may since have replaced it/);
  assert.match(publicationStatus(PROJECT, "recover", { kind: "unavailable" }).summary, /may have partly progressed/);
});

test("a failed recovery or unavailable read never says to retry before a possible storage error is checked", () => {
  for (const op of ["resolve", "recover"]) {
    const s = publicationStatus(PROJECT, op, { kind: "unavailable" });
    assert.match(s.next, /have storage checked from outside the session (first|before retrying recovery)/, op);
    const storage = s.next.indexOf("storage"), retry = s.next.search(/run recovery|retrying recovery/);
    assert.ok(storage >= 0 && storage < retry, `${op}: the storage check comes before any retry`);
  }
});

test("a pending publication refuses new reads; it doesn't queue them or finish by itself", () => {
  const s = publicationStatus(PROJECT, "begin", { kind: "pending", next: pointer(4, "b") });
  assert.match(s.summary, /New reads are refused until recovery finishes it\./);
  assert.doesNotMatch(text(s), /\b(wait|queued?|meanwhile|automatically|in the background|on its own|by itself)\b/i);
  assert.match(s.next, /Run recovery/);
});

test("copy never claims containment, safety, review, delivery or durability", () => {
  for (const c of ALL) {
    const t = text(statusOf(c));
    assert.doesNotMatch(t, /\b(safe|secure|contained|containment|protected|approved|reviewed|accepted|guarantee[sd]?|delivered|durabl[ey]|committed|boundary held)\b/i, t);
  }
});

// Each instruction clause: split on sentence ends and on ", and" / ";" / ":".
// A negation covers only its own clause: "Don't wait, then delete the key" splits at ", then".
const clauses = (t) => t.split(/(?<=[.;:])\s+|,\s+(?:and|then|or|but)\s+|\s+then\s+/).map((x) => x.trim()).filter(Boolean);
const negated = (clause) => /^(Don't|don't|Never|never)\b[^,]*$/.test(clause) || /\bnever done\b/.test(clause);
test("no clause tells the person to re-enroll an existing store, delete the key or lock, edit records or restore a backup", () => {
  for (const c of ALL) {
    const s = statusOf(c);
    for (const clause of clauses(`${s.summary} ${s.next}`)) {
      if (negated(clause)) continue;
      assert.doesNotMatch(clause, /\b(delete|remove|regenerate|rotate|replace|reset|discard|clear|break|force|unlock)\b.*\b(key|lock|journal|current\.json|store)\b/i, `${s.state}: ${clause}`);
      assert.doesNotMatch(clause, /\b(edit|change|rewrite)\b.*\b(current\.json|journal)\b/i, `${s.state}: ${clause}`);
      assert.doesNotMatch(clause, /\b(restore|recover) (it|the key)|from (a |the )?backup/i, `${s.state}: ${clause}`);
      if (s.state !== "open-not-found") assert.doesNotMatch(clause, /\b(re-?enroll|enroll (it|this project)( again)?)\b/i, `${s.state}: ${clause}`);
    }
    assert.doesNotMatch(text(s), /\/|\\|publication-key|\.publication-lock|publication-journal/, s.state);
  }
});

test("only a project that was never enrolled is told to enroll, and only after checking", () => {
  const s = publicationStatus(PROJECT, "open", { kind: "failed", reason: "not-found" });
  assert.match(s.next, /^Check from outside the session whether this project was enrolled before\. Enroll it only if it never was\.$/);
  for (const reason of ["key-missing", "journal-missing"]) {
    assert.match(publicationStatus(PROJECT, "open", { kind: "failed", reason }).next, /^Don't enroll this project again/);
  }
});
