import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildStrictCapture, captureStrictManifest } from "../lib/strict-capture.mjs";
import { createStrictCompletionRecord } from "../lib/strict-completion-record.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { computeStrictFillChain } from "../lib/strict-fill-chain.mjs";

const TODO = "throw Error('SKEL_TODO');\n";
const fence = (id, text) => `// SKEL[${id}] step ${id}\n${text}// /SKEL[${id}]\n`;
const file = (path, text, unixMode = 0o644) => ({ path, mode: "fenced", unixMode, text });
const capture = files => buildStrictCapture([{ path: "README.md", mode: "whole", unixMode: 0o644, text: "notes\n" }, ...files]);
const code = fn => { try { fn(); } catch (error) { return error.code; } assert.fail("no refusal"); };

function record(chain) {
  return createStrictCompletionRecord({
    requestId: "request-1", context: { projectId: "p", sessionId: "s", reviewRoundId: "r" },
    captures: chain.captures, fills: chain.fills, coveragePolicyVersion: STRICT_ENUMERATION_POLICY_IDENTITY,
    readStopEvidence: finalCaptureVersion => ({ finalCaptureVersion, stopEvidenceVersion: "c".repeat(64) }),
  });
}

test("one fence is one step the completion record accepts", () => {
  const approved = capture([file("a.js", `x\n${fence(1, TODO)}y\n`)]);
  const final = capture([file("a.js", `x\n${fence(1, "return 1;\n")}y\n`)]);
  const chain = computeStrictFillChain(approved, final);
  assert.deepEqual(chain.fills, [{ path: "a.js", fenceId: "1" }]);
  assert.deepEqual(chain.captures.map(c => c.captureVersion), [approved.captureVersion, final.captureVersion]);
  assert.equal(record(chain).finalCaptureVersion, final.captureVersion);
});

test("several fences and files, with bodies that change the line count, in capture order", () => {
  const approved = capture([
    file("src/b.js", `${fence(1, TODO)}mid\n${fence(2, TODO)}${fence(3, "kept\n")}end\n`),
    file("a.py", `# head\n${fence("x", TODO).replaceAll("//", "#")}`),
  ]);
  const final = capture([
    file("src/b.js", `${fence(1, "one\ntwo\nthree\n")}mid\n${fence(2, "")}${fence(3, "kept\n")}end\n`),
    // Marker-like text that isn't a marker line, and one more line.
    file("a.py", `# head\n${fence("x", "s = 'SKEL[9]'  # /SKEL[9]\nreturn 2\n").replaceAll("// ", "# ").replaceAll("//", "#")}`),
  ]);
  const chain = computeStrictFillChain(approved, final);
  assert.deepEqual(chain.fills, [{ path: "a.py", fenceId: "x" }, { path: "src/b.js", fenceId: "1" }, { path: "src/b.js", fenceId: "2" }]);
  assert.equal(chain.captures.length, 4);
  assert.equal(record(chain).steps.length, 3);
  // Same output each time.
  assert.deepEqual(computeStrictFillChain(approved, final).captures.map(c => c.captureVersion),
    chain.captures.map(c => c.captureVersion));
});

test("refuses edits outside a pending fence, no change, and unfilled fences", () => {
  const approved = capture([file("a.js", `x\n${fence(1, TODO)}${fence(2, "approved\n")}y\n`)]);
  const filled = `${fence(1, "done\n")}${fence(2, "approved\n")}`;
  assert.equal(code(() => computeStrictFillChain(approved, capture([file("a.js", `x2\n${filled}y\n`)]))), "FILL_EXTERIOR");
  assert.equal(code(() => computeStrictFillChain(approved, capture([file("a.js", `x\n${fence(1, "done\n")}${fence(2, "rewritten\n")}y\n`)]))),
    "CHAIN_NOT_PENDING");
  assert.equal(code(() => computeStrictFillChain(approved, capture([file("a.js", `x\n${filled}y\n`, 0o755)]))), "FILL_MODE");
  assert.equal(code(() => computeStrictFillChain(approved, capture([file("a.js", `x\n${filled}y\n`), file("new.js", fence(9, "n\n"))]))),
    "FILL_MEMBERS");
  assert.equal(code(() => computeStrictFillChain(approved, buildStrictCapture([file("a.js", `x\n${filled}y\n`)]))), "FILL_MEMBERS");
  assert.equal(code(() => computeStrictFillChain(approved, capture([file("b.js", `x\n${filled}y\n`)]))), "FILL_MEMBERS");
  assert.equal(code(() => computeStrictFillChain(approved, approved)), "CHAIN_UNCHANGED");
  const two = capture([file("a.js", `${fence(1, TODO)}${fence(2, TODO)}`)]);
  assert.equal(code(() => computeStrictFillChain(two, capture([file("a.js", `${fence(1, "done\n")}${fence(2, TODO)}`)]))), "CHAIN_PENDING");
  // A whole file changed, and markers renamed with no body change.
  assert.equal(code(() => computeStrictFillChain(approved, buildStrictCapture([{ path: "README.md", mode: "whole", unixMode: 0o644, text: "other\n" },
    file("a.js", `x\n${filled}y\n`)]))), "FILL_WHOLE");
  assert.equal(code(() => computeStrictFillChain(two, capture([file("a.js", `${fence(3, "done\n")}${fence(2, "two\n")}`)]))), "FILL_EXTERIOR");
});

test("a filled body that adds a fence is refused", () => {
  const approved = capture([file("a.js", `${fence(1, TODO)}tail\n`)]);
  const final = capture([file("a.js", `${fence(1, "done\n")}${fence(7, "sneaked\n")}tail\n`)]);
  assert.equal(code(() => computeStrictFillChain(approved, final)), "FILL_EXTERIOR");
});

test("more steps than the limit is refused before any capture is built", () => {
  const ids = [1, 2, 3];
  const approved = capture([file("a.js", ids.map(id => fence(id, TODO)).join(""))]);
  const final = capture([file("a.js", ids.map(id => fence(id, `v${id}\n`)).join(""))]);
  assert.equal(code(() => computeStrictFillChain(approved, final, { limits: { maxSteps: 2 } })), "CHAIN_LIMIT");
  assert.equal(computeStrictFillChain(approved, final, { limits: { maxSteps: 3 } }).fills.length, 3);
  for (const maxSteps of [0, 65, true, 2.5]) assert.equal(code(() => computeStrictFillChain(approved, final, { limits: { maxSteps } })), "CHAIN_INPUT");
});

test("an in-memory capture equals the disk capture of the same files", { skip: process.platform !== "linux" }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-fill-chain-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = [file("a.js", `x\n${fence(1, TODO)}`, 0o640), { path: "README.md", mode: "whole", unixMode: 0o600, text: "notes\r\n" }];
  for (const f of files) { fs.writeFileSync(path.join(root, f.path), f.text); fs.chmodSync(path.join(root, f.path), f.unixMode); }
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    assert.deepEqual(buildStrictCapture(files), captureStrictManifest(fd, files.map(f => ({ path: f.path, mode: f.mode }))));
  } finally { fs.closeSync(fd); }
  for (const bad of [[{ ...files[0], extra: 1 }], [{ ...files[0], unixMode: true }], [{ ...files[0], path: "../x" }], [files[0], files[0]], []])
    assert.ok(code(() => buildStrictCapture(bad)));
});
