import { test } from "node:test";
import assert from "node:assert/strict";
import { FAILURE_REASONS, NO_CLAIM, PUBLICATION_OPERATIONS, publicationStatus } from "../lib/strict-publication-status.mjs";

const PROJECT = "example-project";
const pointer = (sequence = 3, digit = "a") => ({ projectId: PROJECT, publicationId: `pub-${sequence}`, sequence, outputVersion: digit.repeat(64) });
const WAIT = "Publication is handled outside this session. Wait for the person at the launcher.";
const text = (s) => `${s.title} ${s.summary} ${s.next}`;
// The copy with every negated instruction ("Don't ... .") removed: what's left is what it tells you to do.
const positive = (s) => text(s).replace(/\b[Dd]on't [^.]*\./g, "");
const label = (op, outcome, i) => `${op} #${i}`;

// Every outcome the presenter accepts, plus malformed ones.
const CASES = [
  ...["resolve", "recover"].flatMap((op) => [
    [op, { kind: "selection", current: null }],
    [op, { kind: "selection", current: pointer() }],
    [op, { kind: "unavailable" }],
  ]),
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
  ["begin", { kind: "completed", next: { ...pointer(), outputVersion: "z".repeat(64) } }], ["begin", { kind: "created", next: pointer() }],
  ["begin", { kind: "selection", current: pointer() }],
  ["open", { kind: "failed", reason: "already-enrolled" }], ["enroll", { kind: "failed", reason: "key-missing" }],
  ["open", { kind: "failed", reason: "toString" }], ["open", { kind: "unavailable" }],
  ["publish", { kind: "unavailable" }], ["begin", { get kind() { throw Error("hostile"); } }],
];

test("every state carries the no-claim note and the agent sees only the wait notice", () => {
  for (const [i, [op, outcome]] of [...CASES, ...MALFORMED].entries()) {
    const s = publicationStatus(PROJECT, op, outcome);
    assert.equal(s.note, NO_CLAIM, label(op, outcome, i));
    assert.equal(s.agentNotice, WAIT);
    assert.ok(Object.isFrozen(s));
  }
  assert.deepEqual(PUBLICATION_OPERATIONS, ["resolve", "recover", "begin", "open", "enroll"]);
});

test("malformed or unexpected outcomes are unreadable and show no version", () => {
  for (const [i, [op, outcome]] of MALFORMED.entries()) {
    const s = publicationStatus(PROJECT, op, outcome);
    assert.equal(s.state, "unreadable", label(op, outcome, i));
    assert.equal(s.current, null);
  }
});

test("each accepted outcome has its own state", () => {
  const states = CASES.map(([op, o]) => publicationStatus(PROJECT, op, o).state);
  assert.deepEqual(states, [
    "empty", "published", "unavailable", "empty", "published", "recovery-refused",
    "pending", "already-published", "outcome-unknown",
    "open-key-missing", "open-custody-unsafe", "open-journal-missing", "open-requires-recovery", "open-unreadable",
    "enroll-already-enrolled", "enroll-partial-enrollment", "enroll-custody-unsafe", "enroll-unreadable",
  ]);
});

test("the version shown is the validated pointer's", () => {
  const s = publicationStatus(PROJECT, "resolve", { kind: "selection", current: pointer(7, "c") });
  assert.match(s.summary, /version cccccccccccc \(sequence 7\)/);
  assert.deepEqual(s.current, pointer(7, "c"));
  assert.ok(Object.isFrozen(s.current));
  const p = publicationStatus(PROJECT, "begin", { kind: "pending", next: pointer(8, "d") });
  assert.match(p.summary, /version dddddddddddd \(sequence 8\)/);
  assert.match(p.summary, /New reads wait until it completes/);
});

test("an unknown begin outcome never says nothing was recorded, and never suggests a different publication", () => {
  const s = publicationStatus(PROJECT, "begin", { kind: "unavailable" });
  assert.match(s.summary, /may have been/);
  assert.doesNotMatch(text(s), /\b(not (created|recorded|published)|nothing was|no publication was|was not)\b/i);
  assert.match(s.next, /Don't start a different publication/);
  assert.match(s.next, /recovery/);
});

test("copy never claims containment, safety or a human decision", () => {
  for (const [op, outcome] of [...CASES, ...MALFORMED]) {
    const t = text(publicationStatus(PROJECT, op, outcome));
    assert.doesNotMatch(t, /\b(safe|secure|contained|containment|protected|approved|guarantee[sd]?|delivered)\b/i, t);
  }
});

test("copy never suggests re-enrolling, deleting the key or editing records, and shows no path", () => {
  for (const [op, outcome] of [...CASES, ...MALFORMED]) {
    const s = publicationStatus(PROJECT, op, outcome);
    const t = positive(s);
    assert.doesNotMatch(t, /\b(delete|remove|regenerate|rotate|replace) (the |its )?(publication )?key\b/i, t);
    assert.doesNotMatch(t, /\b(edit|change|fix|rewrite|delete) (current\.json|the journal)\b/i, t);
    assert.doesNotMatch(t, /\b(restore|recover) (it|the key)|from (a |the )?backup|\bbackup (copy|of)/i, t);
    if (!["enroll-partial-enrollment", "enroll-custody-unsafe"].includes(s.state)) assert.doesNotMatch(t, /\b(re-?enroll|enroll(ing)? (this project )?again)\b/i, t);
    assert.doesNotMatch(text(s), /\/|\\|publication-key|\.publication-lock|publication-journal/, text(s));
  }
});

test("key loss is permanent and the copy forbids enrolling again", () => {
  const s = publicationStatus(PROJECT, "open", { kind: "failed", reason: "key-missing" });
  assert.match(s.summary, /can't be recovered: there is no backup or rotation yet/);
  assert.match(s.next, /^Don't enroll this project again/);
  assert.match(s.next, /don't delete the key/);
  for (const reason of ["journal-missing"]) {
    assert.match(publicationStatus(PROJECT, "open", { kind: "failed", reason }).next, /^Don't enroll this project again/);
  }
});

test("only a partial enrollment or a fixed directory leads to enrolling again", () => {
  for (const [op, outcome] of CASES) {
    const s = publicationStatus(PROJECT, op, outcome);
    const suggests = /\benroll(ing)? again\b/i.test(positive(s));
    assert.equal(suggests, ["enroll-partial-enrollment", "enroll-custody-unsafe"].includes(s.state), s.state);
  }
  assert.match(publicationStatus(PROJECT, "enroll", { kind: "failed", reason: "partial-enrollment" }).next,
    /Only an empty, never-used store may be removed/);
});
