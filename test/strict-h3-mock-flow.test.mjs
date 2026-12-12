// #77/#79: end-to-end H3 PROTOTYPE flow with a MOCK authority (test fixture):
// real captures -> listener /api/view codes (derived by the real codec) ->
// page-side code check -> human types the code into the real console ->
// mock authority verifies with the same codec. Proves the three pieces agree;
// proves nothing about the real adapter, isolation or human authentication.
import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
// Tests that need no real store run on every host (sts-ibcl).
import { test as plainTest } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createDecisionListener, REQUEST_HEADER, TAB_HEADER } from "../lib/strict-decision-listener.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { createCaptureStore, openCaptureStore } from "../lib/strict-capture-store.mjs";
import { buildStrictCaptureViewModel } from "../lib/strict-capture-view-model.mjs";
import { parseStrictCaptureViewModel, StrictCaptureViewError } from "../lib/strict-capture-view-dom.mjs";
import { parseDecisionCodes } from "../lib/strict-decision-codes.mjs";
import { createControlConsole, normalizeCode, CONSOLE_COPY as C } from "../lib/strict-control-console.mjs";
import { normalizeHumanCode } from "../lib/strict-human-command.mjs";
import { verifyStrictFillTransition, StrictFillTransitionError } from "../lib/strict-fill-transition.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { createStrictOutputManifest, verifyStrictOutputTree } from "../lib/strict-output-manifest.mjs";
import { createMockH3Authority } from "./fixtures/strict-h3-mock-authority.mjs";

const lt = (name, fn) => test(name, { skip: process.platform !== "linux" && "capture needs Linux" }, fn);
const KEY = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex"); // public fixture key
const PAGE_PHASE = { skeleton: "scaffold", fill: "fill", finalized: "done" };

function captureOf(text) {
  const base = fs.mkdtempSync(path.join(storeRoot(), "skel-h3-"));
  const root = path.join(base, "root"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.js"), text);
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return JSON.parse(JSON.stringify(captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }]))); }
  finally { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true }); }
}
const pairOf = (cap) => ({ reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion });
const bindingOf = (s) => ({
  protocolVersion: 2,
  projectId: s.projectId,
  sessionId: s.sessionId,
  reviewRoundId: s.reviewRoundId,
  phase: PAGE_PHASE[s.phase],
  reviewVersion: s.reviewVersion,
  captureVersion: s.captureVersion,
  approvedVersion: s.approvedVersion,
  approvedCaptureVersion: s.approvedCaptureVersion,
  pendingNotes: false,
});

function writeWorkspaceFiles(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    fs.chmodSync(full, 0o644);
  }
}

function captureWorkspace(rootDir, manifest) {
  const fd = fs.openSync(rootDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return captureStrictManifest(fd, manifest); }
  finally { fs.closeSync(fd); }
}

async function startMockFlow(t, { authority, read }) {
  const listener = createDecisionListener({ provider: { read } });
  const { origin } = await listener.start();
  t.after(() => listener.close());
  const host = new URL(origin).host;
  const req = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request(`${origin}${url}`, { method, headers: { host, ...headers }, agent: false }, (res) => {
      let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, text: b }));
    });
    r.on("error", reject); if (body !== undefined) r.write(body); r.end();
  });
  const nonce = new URL(listener.mintNavigation()).hash.slice(3);
  const bound = await req("POST", "/api/bind", { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" }, JSON.stringify({ nonce }));
  const tab = JSON.parse(bound.text).tab;
  const rawView = () => req("GET", "/api/view", { "sec-fetch-site": "same-origin", [TAB_HEADER]: tab, [REQUEST_HEADER]: "R".repeat(43) });
  // What the page does: fetch, validate the view, then check the codes against the rendered binding.
  const page = async () => {
    const r = await rawView();
    assert.equal(r.status, 200);
    const body = JSON.parse(r.text);
    const model = parseStrictCaptureViewModel(body.view);
    const codes = parseDecisionCodes(body.codes, model);
    assert.ok(codes, "page accepts the codes for the capture it renders");
    return { model, codes, dropped: body.codesDropped };
  };
  let n = 0;
  const con = createControlConsole({ authority, newRequestId: () => `req-${++n}` });
  return { authority, page, rawView, con };
}

async function setup(t) {
  const caps = new Map();
  const remember = (cap) => { caps.set(cap.captureVersion, cap); return cap; };
  const capA = remember(captureOf("const a = 1;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n"));
  const authority = createMockH3Authority({ projectId: "example-project", sessionId: "example-session", pair: pairOf(capA), key: KEY });
  const flow = await startMockFlow(t, {
    authority,
    read: () => {
      const s = authority.authorityState();
      return { binding: bindingOf(s), capture: caps.get(s.captureVersion), codes: authority.issueCodes() };
    },
  });
  return { ...flow, remember };
}

lt("approve: the code the page shows is accepted by the console and the authority", async (t) => {
  const { authority, page, con } = await setup(t);
  const { codes, model } = await page();
  assert.equal(model.binding.phase, "scaffold");
  // the human types it lowercase with a space: same canonical code
  const typed = codes.approve.code.toLowerCase().replace("-", " ");
  const out = await con.handle(`approve ${typed}`);
  assert.match(out[0], /^Recorded: approve · shape [0-9a-f]{12}… · capture [0-9a-f]{12}… · revision 1 · 2026-11-14T00:00:00.000Z\.$/);
  assert.equal(authority.authorityState().phase, "fill");
  assert.equal(authority.lastWireCode(), codes.approve.code, "the console sends the canonical code, not the typed spelling");
});

lt("reshape: after approve the page shows a reshape code bound to the approved pair; typing it rotates the round", async (t) => {
  const { authority, page, con, remember } = await setup(t);
  const round1Approve = (await page()).codes.approve.code;
  await con.handle(`approve ${round1Approve}`);
  const fill = await page();
  assert.deepEqual(Object.keys(fill.codes), ["reshape"]);
  assert.equal(fill.codes.reshape.captureVersion, fill.model.binding.approvedCaptureVersion);
  // The host's reshape facts bring a new selected pair; the reply echoes the OLD approved pair.
  const capB = remember(captureOf("const a = 3;\n// SKEL[1] step one, reshaped\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n"));
  authority.stageCapture(pairOf(capB));
  const out = await con.handle(`reshape ${fill.codes.reshape.code}`);
  assert.match(out[0], new RegExp(`^Recorded: reshape · shape ${fill.codes.reshape.reviewVersion.slice(0, 12)}… · capture ${fill.codes.reshape.captureVersion.slice(0, 12)}…`));
  const s = authority.authorityState();
  assert.deepEqual([s.phase, s.reviewRoundId, s.captureVersion], ["skeleton", "round-2", capB.captureVersion]);
  const again = await page();
  assert.equal(again.model.binding.reviewRoundId, "round-2");
  assert.notEqual(again.codes.approve.code, round1Approve, "a new round never reuses the old approve code");
});

lt("a code from an older snapshot is a mismatch after a changed recapture; the new page code works", async (t) => {
  const { authority, page, con, remember } = await setup(t);
  const old = (await page()).codes.approve.code;
  const capB = remember(captureOf("const a = 2;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n"));
  authority.stageCapture(pairOf(capB));
  await con.handle("recapture");
  assert.match((await con.handle("yes"))[0], /new snapshot is under review · .* revision 1\./);
  assert.equal(authority.authorityState().revision, 1, "a changed recapture advances the revision");
  const stale = await con.handle(`approve ${old}`);
  assert.match(stale[0], /doesn't match the snapshot under review now/);
  const fresh = (await page()).codes.approve.code;
  assert.notEqual(fresh, old);
  assert.match((await con.handle(`approve ${fresh}`))[0], /^Recorded: approve/);
});

lt("a lost reply after commit: retry returns the journaled answer and commits only once", async (t) => {
  const { authority, page, con } = await setup(t);
  const code = (await page()).codes.approve.code;
  authority.loseNextReply();
  assert.deepEqual(await con.handle(`approve ${code}`), [C.unknownOutcome]);
  assert.deepEqual(await con.handle(`approve ${code}`), [C.keptBlocksNew]);
  await con.handle("retry");
  assert.match((await con.handle("yes"))[0], /^Recorded: approve · .* revision 1 /);
  assert.equal(authority.authorityState().revision, 1, "committed once");
});

lt("five wrong codes lock the round; recapture keeps the lock (candidate-no-recapture-reset-v1); only a new session unlocks", async (t) => {
  const { authority, page, con, remember } = await setup(t);
  const real = (await page()).codes.approve.code;
  const wrong = real.startsWith("0") ? "1111-1111" : "0000-0000";
  for (let i = 0; i < 4; i++) assert.match((await con.handle(`approve ${wrong}`))[0], /doesn't match/);
  // An unchanged recapture keeps the count: the fifth failure still locks.
  await con.handle("recapture"); assert.match((await con.handle("yes"))[0], /unchanged · revision 0\./);
  assert.equal(authority.authorityState().revision, 0, "an unchanged recapture keeps the revision");
  assert.match((await con.handle(`approve ${wrong}`))[0], /doesn't match/);
  assert.deepEqual(await con.handle(`approve ${real}`), [C.locked["new-session"]]);
  // A changed recapture keeps the lock too, and the page's fresh code is still refused.
  const capB = remember(captureOf("const a = 9;\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n"));
  authority.stageCapture(pairOf(capB));
  await con.handle("recapture"); assert.match((await con.handle("yes"))[0], /new snapshot/);
  assert.deepEqual(await con.handle(`approve ${(await page()).codes.approve.code}`), [C.locked["new-session"]]);
});

plainTest("console and codec normalise admitted code spellings identically", () => {
  const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/strict-human-code-vectors.json", import.meta.url), "utf8")).codeVectors;
  for (const v of vectors) {
    for (const spelling of [v.code, v.code.toLowerCase(), v.code.replace("-", ""), v.code.replace("-", " "), v.code.replaceAll("1", "l").replaceAll("0", "o")])
      assert.equal(normalizeCode(spelling), normalizeHumanCode(spelling), spelling);
  }
});

lt("the listener drops codes that don't bind the rendered capture, including a reshape code while a filled body is shown", async (t) => {
  const { authority, page, con, remember } = await setup(t);
  // Skeleton phase, approve allowed: an approve code carrying another capture's pair is dropped for its pair.
  authority.overrideCodes((s) => ({ approve: { code: "K7M2-QX9D", revision: s.revision, reviewVersion: s.reviewVersion, captureVersion: "0".repeat(64) } }));
  assert.deepEqual([(await page()).codes, (await page()).dropped], [{}, true]);
  authority.overrideCodes(null);
  await con.handle(`approve ${(await page()).codes.approve.code}`);
  // Fill, rendered pair == approved pair, reshape allowed: a reshape code with the wrong pair is dropped too.
  authority.overrideCodes((s) => ({ reshape: { code: "K7M2-QX9D", revision: s.revision, reviewVersion: s.approvedVersion, captureVersion: "0".repeat(64) } }));
  assert.equal((await page()).dropped, true);
  authority.overrideCodes(null);
  assert.deepEqual(Object.keys((await page()).codes), ["reshape"], "the honest reshape code is accepted");
  // A filled-body capture is selected in fill: it differs from the approved pair.
  const filled = remember(captureOf("const a = 1;\n// SKEL[1] step one\nreturn 42;\n// /SKEL[1]\n"));
  authority.selectInFill(pairOf(filled));
  const honest = await page();
  assert.deepEqual([honest.codes, honest.dropped], [{}, false], "the mock itself offers no reshape code here");
  // A misbehaving issuer offers one anyway: the listener must drop it.
  authority.overrideCodes((s) => ({ reshape: { code: "K7M2-QX9D", revision: s.revision, reviewVersion: s.approvedVersion, captureVersion: s.approvedCaptureVersion } }));
  const forced = await page();
  assert.deepEqual([forced.codes, forced.dropped], [{}, true]);
});

lt("journal identity includes the operation; a lost end reply retries exactly; nothing changes after the session ends", async (t) => {
  const { authority, page, con } = await setup(t);
  const code = (await page()).codes.approve.code;
  const wrong = code.startsWith("0") ? "1111-1111" : "0000-0000";
  const first = await authority.verifyAndCommit({ action: "approve", code: wrong, requestId: "x-1" });
  assert.equal(first.kind, "mismatch");
  // Cross-operation reuse of an id is refused and never replaces the original entry.
  assert.deepEqual(await authority.endSession({ requestId: "x-1" }), { requestId: "x-1", kind: "rejected", code: "request-reused" });
  assert.deepEqual(await authority.recapture({ requestId: "x-1" }), { requestId: "x-1", kind: "rejected", code: "request-reused" });
  assert.deepEqual(await authority.verifyAndCommit({ action: "approve", code: wrong, requestId: "x-1" }), first, "original entry kept");
  // Recapture and end carry no action/code, so only the operation tells their identities apart.
  const rec = await authority.recapture({ requestId: "y-1" });
  assert.equal(rec.kind, "recaptured");
  assert.deepEqual(await authority.endSession({ requestId: "y-1" }), { requestId: "y-1", kind: "rejected", code: "request-reused" });
  // A lost end reply, retried with the SAME id, returns the journaled answer without executing again.
  authority.loseNextReply();
  await assert.rejects(authority.endSession({ requestId: "e-1" }), /reply lost/);
  assert.equal(authority.endEffects(), 1);
  assert.deepEqual(await authority.endSession({ requestId: "e-1" }), { requestId: "e-1", kind: "admissions-revoked", at: "2026-11-14T00:00:00.000Z" });
  assert.equal(authority.endEffects(), 1, "the exact retry came from the journal");
  // Through the console: closing decisions again reports them closed, and status shows it.
  await con.handle("end");
  assert.match((await con.handle("yes"))[0], /New decisions are now closed/);
  assert.match((await con.handle("status")).join(" "), /New decisions are closed for this session/);
  // After closure: no recapture effects (revision, selected capture, counters) and no decisions.
  const before = authority.authorityState();
  assert.deepEqual(await authority.recapture({ requestId: "x-2" }), { requestId: "x-2", kind: "rejected", code: "session-ended" });
  assert.equal((await authority.verifyAndCommit({ action: "approve", code, requestId: "x-3" })).code, "session-ended");
  assert.deepEqual(authority.authorityState(), before, "nothing mutated after end");
});

lt("reshape starts a new round with fresh attempt counters", async (t) => {
  const { page, con } = await setup(t);
  await con.handle(`approve ${(await page()).codes.approve.code}`);
  const reshape = (await page()).codes.reshape.code;
  const wrong = reshape.startsWith("0") ? "1111-1111" : "0000-0000";
  assert.equal((await con.handle(`reshape ${wrong}`))[2], "4 attempts left in this review round.");
  assert.equal((await con.handle(`reshape ${wrong}`))[2], "3 attempts left in this review round.");
  assert.match((await con.handle(`reshape ${reshape}`))[0], /^Recorded: reshape/);
  const fresh = (await page()).codes.approve.code;
  const wrong2 = fresh.startsWith("0") ? "1111-1111" : "0000-0000";
  assert.equal((await con.handle(`approve ${wrong2}`))[2], "4 attempts left in this review round.");
});

// C13 / #77 / #79:
// - docs/strict-decision-page.md C2 and #79 "Edits between steps": a later
//   workspace edit does not change the capture named by approval.
// - docs/strict-capture.md ("Captured data and identity"): captureVersion binds
//   exact file bytes and metadata (shapeVersion alone is not exact-byte approval).
const C13_FILES_A = Object.freeze({
  "a.js": "const header = 'A';\n// SKEL[1] step one\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n",
  "keep.js": "const keep = 'A';\n// SKEL[2] keep step\nthrow Error('SKEL_TODO');\n// /SKEL[2]\n",
  "notes.txt": "notes for version A\n",
  "same.js": "// SKEL[3] same\nreturn 'AAAA';\n// /SKEL[3]\n",
});
const C13_MANIFEST_A = Object.freeze([
  { path: "a.js", mode: "fenced" },
  { path: "keep.js", mode: "fenced" },
  { path: "notes.txt", mode: "whole" },
  { path: "same.js", mode: "fenced" },
]);
const C13_MANIFEST_B = Object.freeze([
  { path: "a.js", mode: "fenced" },
  { path: "extra.js", mode: "fenced" },
  { path: "notes-renamed.txt", mode: "whole" },
  { path: "same.js", mode: "fenced" },
]);

function mutateWorkspaceToB(workDir) {
  // 1. Edit a.js (content/length change)
  writeWorkspaceFiles(workDir, {
    "a.js": "const header = 'B-edited';\n// SKEL[1] step one B\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n",
    // 2. Add a new marker file extra.js
    "extra.js": "// SKEL[9] hostile extra\nthrow Error('SKEL_TODO');\n// /SKEL[9]\n",
  });
  // 3. Delete keep.js
  fs.unlinkSync(path.join(workDir, "keep.js"));
  // 4. Rename notes.txt -> notes-renamed.txt
  fs.renameSync(path.join(workDir, "notes.txt"), path.join(workDir, "notes-renamed.txt"));
  // 5. Same-size byte change in-place on same.js (exact same UTF-8 byte length)
  const sameB = "// SKEL[3] same\nreturn 'BBBB';\n// /SKEL[3]\n";
  assert.equal(Buffer.byteLength(sameB, "utf8"), Buffer.byteLength(C13_FILES_A["same.js"], "utf8"));
  const sameFd = fs.openSync(path.join(workDir, "same.js"), "r+");
  try {
    const buf = Buffer.from(sameB, "utf8");
    const written = fs.writeSync(sameFd, buf, 0, buf.length, 0);
    assert.equal(written, buf.length);
  } finally {
    fs.closeSync(sameFd);
  }
}

lt("C13: approval binds stored capture A while the workspace changes to B", async (t) => {
  const base = fs.mkdtempSync(path.join(storeRoot(), "skel-h3-c13-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.chmodSync(base, 0o700);

  const workDir = path.join(base, "workspace");
  fs.mkdirSync(workDir, { mode: 0o700 });
  fs.chmodSync(workDir, 0o700);
  writeWorkspaceFiles(workDir, C13_FILES_A);

  // 1. Capture & store version A under a pinned O_DIRECTORY|O_NOFOLLOW fd.
  const capA = captureWorkspace(workDir, C13_MANIFEST_A);
  const captureStore = createCaptureStore(path.join(base, "captures"));
  captureStore.put(capA);

  const authority = createMockH3Authority({
    projectId: "example-project",
    sessionId: "example-session",
    pair: pairOf(capA),
    key: KEY,
  });
  // The test provider chooses stored bytes. The listener validates the capture
  // pair and the codes it receives, as required by C2 and C3.
  const { page, con } = await startMockFlow(t, {
    authority,
    read: () => {
      const s = authority.authorityState();
      return { binding: bindingOf(s), capture: captureStore.get(s.captureVersion), codes: authority.issueCodes() };
    },
  });

  const initialView = await page();
  assert.equal(initialView.model.shown.captureVersion, capA.captureVersion);
  assert.equal(initialView.codes.approve.captureVersion, capA.captureVersion);

  // 2. Mutate workspace to B after capture across all 5 mutation kinds.
  mutateWorkspaceToB(workDir);
  const capB = captureWorkspace(workDir, C13_MANIFEST_B);
  assert.notEqual(capB.captureVersion, capA.captureVersion);
  assert.notEqual(capB.shapeVersion, capA.shapeVersion);

  // Isolated copy identical to A except for the in-place same-size byte edit on same.js.
  const isoDir = path.join(base, "iso-same-size");
  fs.mkdirSync(isoDir, { mode: 0o700 });
  fs.chmodSync(isoDir, 0o700);
  writeWorkspaceFiles(isoDir, C13_FILES_A);
  const sameB = "// SKEL[3] same\nreturn 'BBBB';\n// /SKEL[3]\n";
  const isoFd = fs.openSync(path.join(isoDir, "same.js"), "r+");
  try {
    const buf = Buffer.from(sameB, "utf8");
    fs.writeSync(isoFd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(isoFd);
  }
  const capSameOnly = captureWorkspace(isoDir, C13_MANIFEST_A);
  assert.equal(capSameOnly.shapeVersion, capA.shapeVersion);
  assert.notEqual(capSameOnly.captureVersion, capA.captureVersion);
  assert.equal(
    capSameOnly.files.find((f) => f.path === "same.js").byteLength,
    capA.files.find((f) => f.path === "same.js").byteLength,
  );
  assert.notEqual(
    capSameOnly.files.find((f) => f.path === "same.js").rawSha256,
    capA.files.find((f) => f.path === "same.js").rawSha256,
  );

  // 3. C3: the served view and codes match the provider's stored capture A.
  const viewWhileB = await page();
  assert.equal(viewWhileB.model.binding.reviewVersion, capA.shapeVersion);
  assert.equal(viewWhileB.model.binding.captureVersion, capA.captureVersion);
  assert.equal(viewWhileB.model.shown.reviewVersion, capA.shapeVersion);
  assert.equal(viewWhileB.model.shown.captureVersion, capA.captureVersion);
  assert.deepEqual(viewWhileB.model.files.map((f) => f.path), ["a.js", "keep.js", "notes.txt", "same.js"]);
  for (const viewFile of viewWhileB.model.files) {
    const orig = capA.files.find((f) => f.path === viewFile.path);
    assert.ok(orig, viewFile.path);
    assert.equal(viewFile.rawSha256, orig.rawSha256, `${viewFile.path} digest matches A`);
    assert.equal(viewFile.display.map((l) => l.text + l.ending).join(""), orig.text, `${viewFile.path} bytes match A`);
  }
  assert.equal(viewWhileB.codes.approve.reviewVersion, capA.shapeVersion);
  assert.equal(viewWhileB.codes.approve.captureVersion, capA.captureVersion);

  // C2: approve while the workspace holds B and check the committed capture identity.
  const reply = await con.handle(`approve ${viewWhileB.codes.approve.code}`);
  assert.match(reply[0], new RegExp(`^Recorded: approve · shape ${capA.shapeVersion.slice(0, 12)}… · capture ${capA.captureVersion.slice(0, 12)}… · revision 1 `));
  const state = authority.authorityState();
  assert.equal(state.phase, "fill");
  assert.equal(state.approvedVersion, capA.shapeVersion);
  assert.equal(state.approvedCaptureVersion, capA.captureVersion);
  assert.notEqual(state.approvedCaptureVersion, capB.captureVersion);

  // Reopen A by its approved identity for the fill-transition check below.
  const storedA = openCaptureStore(captureStore.directory).get(state.approvedCaptureVersion);
  assert.deepEqual(storedA, capA);

  // An in-store swapped capture JSON (capB written at capA's key) is refused by openCaptureStore.get().
  const swappedDir = path.join(base, "swapped-store");
  const swappedStore = createCaptureStore(swappedDir);
  swappedStore.put(capA);
  const swappedFile = path.join(swappedDir, `${capA.captureVersion}.json`);
  fs.writeFileSync(swappedFile, JSON.stringify(capB) + "\n", "utf8");
  fs.chmodSync(swappedFile, 0o600);
  assert.equal(fs.statSync(swappedFile).nlink, 1);
  assert.throws(() => openCaptureStore(swappedDir).get(capA.captureVersion), /capture identity mismatch/);

  // Create capAFill from A's exteriors with filled fence body in a.js.
  const fillDir = path.join(base, "fill-a");
  fs.mkdirSync(fillDir, { mode: 0o700 });
  fs.chmodSync(fillDir, 0o700);
  const filledAjs = "const header = 'A';\n// SKEL[1] step one\nreturn 'filled-from-A';\n// /SKEL[1]\n";
  writeWorkspaceFiles(fillDir, { ...C13_FILES_A, "a.js": filledAjs });
  const capAFill = captureWorkspace(fillDir, C13_MANIFEST_A);

  const transition = verifyStrictFillTransition(storedA, capAFill, "a.js", "1");
  assert.equal(transition.previousCaptureVersion, storedA.captureVersion);
  assert.equal(transition.nextCaptureVersion, capAFill.captureVersion);
  assert.equal(transition.shapeVersion, capA.shapeVersion);
  assert.equal(transition.path, "a.js");
  assert.equal(transition.fenceId, "1");

  const output = createStrictOutputManifest(capAFill, STRICT_ENUMERATION_POLICY_IDENTITY);
  assert.deepEqual(
    output.manifest.files.map((f) => ({ path: f.path, rawSha256: f.rawSha256 })),
    capAFill.files.map((f) => ({ path: f.path, rawSha256: f.rawSha256 })),
  );
  const fillFd = fs.openSync(fillDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    assert.deepEqual(verifyStrictOutputTree(fillFd, output.outputVersion), output);
  } finally {
    fs.closeSync(fillFd);
  }

  // Downstream fill refuses capB (B's members/exteriors) and same-size fence-body edit capSameOnly,
  // and verifyStrictOutputTree refuses the mutated workspace B against A's output identity.
  const workFd = fs.openSync(workDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    assert.throws(() => verifyStrictOutputTree(workFd, output.outputVersion), /managed output does not match/);
  } finally {
    fs.closeSync(workFd);
  }
  assert.throws(
    () => verifyStrictFillTransition(storedA, capB, "a.js", "1"),
    (e) => e instanceof StrictFillTransitionError && e.code === "FILL_MEMBERS",
  );
  assert.throws(
    () => verifyStrictFillTransition(storedA, capSameOnly, "a.js", "1"),
    (e) => e instanceof StrictFillTransitionError && e.code === "FILL_OTHER_FENCE",
  );
});

lt("C13: hostile page and swapped-code refusals reject A/B cross-pairings and commit only the bound capture", async (t) => {
  const base = fs.mkdtempSync(path.join(storeRoot(), "skel-h3-c13-hostile-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.chmodSync(base, 0o700);

  const dirA = path.join(base, "ws-a");
  const dirB = path.join(base, "ws-b");
  const dirSameShape = path.join(base, "ws-same-shape");
  fs.mkdirSync(dirA, { mode: 0o700 });
  fs.mkdirSync(dirB, { mode: 0o700 });
  fs.mkdirSync(dirSameShape, { mode: 0o700 });
  fs.chmodSync(dirA, 0o700);
  fs.chmodSync(dirB, 0o700);
  fs.chmodSync(dirSameShape, 0o700);
  writeWorkspaceFiles(dirA, C13_FILES_A);
  writeWorkspaceFiles(dirB, C13_FILES_A);
  mutateWorkspaceToB(dirB);
  writeWorkspaceFiles(dirSameShape, { ...C13_FILES_A, "same.js": "// SKEL[3] same\nreturn 'BBBB';\n// /SKEL[3]\n" });

  const capA = captureWorkspace(dirA, C13_MANIFEST_A);
  const capB = captureWorkspace(dirB, C13_MANIFEST_B);
  const capSameShape = captureWorkspace(dirSameShape, C13_MANIFEST_A);
  assert.equal(capSameShape.shapeVersion, capA.shapeVersion);
  assert.notEqual(capSameShape.captureVersion, capA.captureVersion);
  const captureStore = createCaptureStore(path.join(base, "captures"));
  captureStore.put(capA);

  const authorityA = createMockH3Authority({ projectId: "example-project", sessionId: "example-session", pair: pairOf(capA), key: KEY });
  const authorityB = createMockH3Authority({ projectId: "example-project", sessionId: "example-session", pair: pairOf(capB), key: KEY });
  const authoritySameShape = createMockH3Authority({ projectId: "example-project", sessionId: "example-session", pair: pairOf(capSameShape), key: KEY });
  const bindingA = bindingOf(authorityA.authorityState());
  const bindingB = bindingOf(authorityB.authorityState());
  const modelA = buildStrictCaptureViewModel({ binding: bindingA, capture: capA });
  const modelB = buildStrictCaptureViewModel({ binding: bindingB, capture: capB });
  const codesA = authorityA.issueCodes();
  const codesB = authorityB.issueCodes();
  const codesSameShape = authoritySameShape.issueCodes();
  assert.notEqual(codesA.approve.code, codesB.approve.code);
  assert.notEqual(codesA.approve.code, codesSameShape.approve.code);

  // 4a. Hostile page showing B (or same-shape different-capture capSameShape) while pairing/submitting A's codes:
  assert.equal(parseDecisionCodes(codesA, modelB), null);
  assert.throws(
    () => buildStrictCaptureViewModel({ binding: bindingA, capture: capB }),
    (e) => e instanceof StrictCaptureViewError && e.code === "VIEW_PAIR",
  );
  assert.throws(
    () => buildStrictCaptureViewModel({ binding: bindingA, capture: capSameShape }),
    (e) => e instanceof StrictCaptureViewError && e.code === "VIEW_PAIR",
  );

  let mode = "normal";
  const authority = createMockH3Authority({ projectId: "example-project", sessionId: "example-session", pair: pairOf(capA), key: KEY });
  const { page, rawView, con } = await startMockFlow(t, {
    authority,
    read: () => {
      const s = authority.authorityState();
      if (mode === "pair-mismatch") return { binding: bindingA, capture: capB, codes: codesA };
      if (mode === "same-shape-mismatch") return { binding: bindingA, capture: capSameShape, codes: codesA };
      if (mode === "codes-mismatch-on-b") return { binding: bindingB, capture: capB, codes: codesA };
      return { binding: bindingOf(s), capture: captureStore.get(s.captureVersion), codes: authority.issueCodes() };
    },
  });

  mode = "pair-mismatch";
  const pairErr = await rawView();
  assert.equal(pairErr.status, 503);
  assert.equal(JSON.parse(pairErr.text).error, "VIEW_PAIR");

  mode = "same-shape-mismatch";
  const sameShapeErr = await rawView();
  assert.equal(sameShapeErr.status, 503);
  assert.equal(JSON.parse(sameShapeErr.text).error, "VIEW_PAIR");

  mode = "codes-mismatch-on-b";
  const droppedOnB = await rawView();
  assert.equal(droppedOnB.status, 200);
  const droppedBody = JSON.parse(droppedOnB.text);
  assert.deepEqual(droppedBody.codes, {});
  assert.equal(droppedBody.codesDropped, true);

  // 4b. Hostile page showing A while submitting/pairing codes derived for B or same-shape capSameShape:
  mode = "normal";
  assert.equal(parseDecisionCodes(codesB, modelA), null);
  assert.equal(parseDecisionCodes(codesSameShape, modelA), null);
  authority.overrideCodes(() => codesB);
  const droppedOnA = JSON.parse((await rawView()).text);
  assert.equal(droppedOnA.view.shown.captureVersion, capA.captureVersion);
  assert.deepEqual(droppedOnA.codes, {});
  assert.equal(droppedOnA.codesDropped, true);
  authority.overrideCodes(() => codesSameShape);
  const droppedSameShapeOnA = JSON.parse((await rawView()).text);
  assert.equal(droppedSameShapeOnA.view.shown.captureVersion, capA.captureVersion);
  assert.deepEqual(droppedSameShapeOnA.codes, {});
  assert.equal(droppedSameShapeOnA.codesDropped, true);
  authority.overrideCodes(null);

  // Typing codesB.approve.code or codesSameShape.approve.code while authority holds A returns mismatch and mutates nothing.
  const mismatchBOnA = await con.handle(`approve ${codesB.approve.code}`);
  assert.match(mismatchBOnA[0], /doesn't match the snapshot under review now/);
  const mismatchSameShapeOnA = await con.handle(`approve ${codesSameShape.approve.code}`);
  assert.match(mismatchSameShapeOnA[0], /doesn't match the snapshot under review now/);
  assert.deepEqual(
    [authority.authorityState().revision, authority.authorityState().phase, authority.authorityState().reviewVersion, authority.authorityState().captureVersion, authority.authorityState().approvedCaptureVersion],
    [0, "skeleton", capA.shapeVersion, capA.captureVersion, null],
  );

  // The successful console control commits the pair held by authorityA.
  const conA = createControlConsole({ authority: authorityA, newRequestId: () => "only-a-1" });
  const commitA = await conA.handle(`approve ${codesA.approve.code}`);
  assert.match(commitA[0], new RegExp(`^Recorded: approve · shape ${capA.shapeVersion.slice(0, 12)}… · capture ${capA.captureVersion.slice(0, 12)}…`));
  assert.equal(authorityA.authorityState().approvedVersion, capA.shapeVersion);
  assert.equal(authorityA.authorityState().approvedCaptureVersion, capA.captureVersion);
  assert.notEqual(authorityA.authorityState().approvedCaptureVersion, capB.captureVersion);

  // C4 and #79 "Hostile review page": after recapture, stale A codes refuse.
  // The protected view shows B and approval from its new code names B.
  captureStore.put(capB);
  authority.stageCapture(pairOf(capB));
  await con.handle("recapture");
  assert.match((await con.handle("yes"))[0], /new snapshot is under review/);

  const staleAOnB = await con.handle(`approve ${codesA.approve.code}`);
  assert.match(staleAOnB[0], /doesn't match the snapshot under review now/);
  assert.equal(authority.authorityState().phase, "skeleton");
  assert.equal(authority.authorityState().approvedCaptureVersion, null);

  const viewB = await page();
  assert.equal(viewB.model.shown.captureVersion, capB.captureVersion);
  assert.equal(viewB.codes.approve.captureVersion, capB.captureVersion);
  const commitB = await con.handle(`approve ${viewB.codes.approve.code}`);
  assert.match(commitB[0], new RegExp(`^Recorded: approve · shape ${capB.shapeVersion.slice(0, 12)}… · capture ${capB.captureVersion.slice(0, 12)}…`));
  assert.equal(authority.authorityState().approvedVersion, capB.shapeVersion);
  assert.equal(authority.authorityState().approvedCaptureVersion, capB.captureVersion);
});
