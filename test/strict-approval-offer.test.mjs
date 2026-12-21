import { test } from "node:test";
import assert from "node:assert/strict";
import { openApprovalOffer, openingFrame } from "../lib/strict-approval-offer.mjs";

const state = Object.freeze({
  protocolVersion: 2, phase: "skeleton", projectId: "p", sessionId: "s", reviewRoundId: "r",
  revision: 7, reviewVersion: "a".repeat(64), captureVersion: "b".repeat(64),
  approvedVersion: null, approvedCaptureVersion: null,
});
const { revision, ...rest } = state;
const page = Object.freeze({ ...rest, phase: "scaffold", pendingNotes: false });
const code = "K7M2-QX9D";
const frame = openingFrame(state, code);
const open = () => openApprovalOffer(frame, state);

test("a private opening offer needs the exact startup selection and an independent notes declaration", () => {
  const offer = open();
  assert.equal(JSON.stringify(offer), "{}");
  assert.equal(offer.read(state, { ...page, pendingNotes: true }, false), null);
  const codes = offer.read(state, page, false);
  assert.deepEqual(codes, { approve: { code, revision, reviewVersion: state.reviewVersion,
    captureVersion: state.captureVersion } });
  assert.ok(Object.isFrozen(codes) && Object.isFrozen(codes.approve));
  assert.equal(offer.read(state, { ...page, pendingNotes: true }, false), null);
  // Even a mismatch at the same revision can consume the last attempt.
  offer.invalidate();
  offer.invalidate();
  assert.equal(offer.read(state, page, false), null);
});

test("uncertainty or a different state permanently withdraws an offer", () => {
  for (const unknown of [true, undefined, null, 0, "false"]) {
    const offer = open();
    assert.equal(offer.read(state, page, unknown), null);
    assert.equal(offer.read(state, page, false), null);
  }
  for (const key of Object.keys(state)) {
    const changed = { ...state, [key]: typeof state[key] === "number" ? state[key] + 1 :
      key.endsWith("Id") ? "another" : "c".repeat(64) };
    assert.equal(openApprovalOffer(frame, changed), null, key);
    const offer = open();
    assert.equal(offer.read(changed, page, false), null, key);
    assert.equal(offer.read(state, page, false), null, key);
  }
  let invoked = false;
  const accessor = { ...page, get pendingNotes() { invoked = true; return false; } };
  for (const bad of [accessor, new Proxy(page, {}), { ...page, [Symbol()]: true },
    { ...page, phase: "fill" }, { ...page, pendingNotes: 0 },
    { ...page, projectId: "other" }, { ...page, sessionId: "other" }, { ...page, reviewRoundId: "other" },
    { ...page, captureVersion: "d".repeat(64) }, { ...page, reviewVersion: "d".repeat(64) },
    { ...page, revision }, null]) {
    const offer = open();
    assert.equal(offer.read(state, bad, false), null);
    assert.equal(offer.read(state, page, false), null);
  }
  assert.equal(invoked, false);
});

test("only one complete bounded frame in the private format can open an offer", () => {
  const wire = JSON.parse(frame);
  const line = value => Buffer.from(JSON.stringify(value) + "\n");
  for (const bad of [null, frame.toString(), frame.subarray(0, -1), Buffer.alloc(4097),
    Buffer.concat([frame, frame]), line({ ...wire, extra: "host-only" }),
    line({ ...wire, schema: "other" }), line({ ...wire, code: "bad" }),
    line({ ...wire, binding: { ...wire.binding, revision: revision + 1 } }),
    Buffer.from(frame.toString().replace('"code":', '"code":"0000-0000","code":'))]) {
    assert.equal(openApprovalOffer(bad, state), null);
  }
  for (const bad of [{ ...state, revision: -0 }, { ...state, phase: "fill",
    approvedVersion: state.reviewVersion, approvedCaptureVersion: state.captureVersion },
    { ...state, pendingNotes: false }, new Proxy(state, {})]) {
    assert.equal(openingFrame(bad, code), null);
  }
});
