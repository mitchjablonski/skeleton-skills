// #75: the publish request's id, and the helper's check of it before any store opens.
// The Python adapter must match the same vector.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strictPublishRequestId } from "../lib/strict-publish-request.mjs";

const { request, requestId } = JSON.parse(fs.readFileSync(new URL("./fixtures/strict-publish-request-vector.json", import.meta.url), "utf8"));
const HELPER = fileURLToPath(new URL("../lib/strict-launcher-publish-helper.mjs", import.meta.url));
const [first, second] = request.fills, [approved, middle, final] = request.captureChain;
const context = change => ({ context: { ...request.context, ...change } });
// One change for each bound field. Each keeps the shape the helper accepts.
const CHANGES = {
  projectId: context({ projectId: "other" }),
  sessionId: context({ sessionId: "other" }),
  reviewRoundId: context({ reviewRoundId: "other" }),
  generationSequence: { generationSequence: 13 },
  "approved capture": { captureChain: ["0".repeat(64), middle, final] },
  "intermediate capture": { captureChain: [approved, "0".repeat(64), final] },
  "final capture": { captureChain: [approved, middle, "0".repeat(64)] },
  "capture order": { captureChain: [middle, approved, final] },
  "fill path": { fills: [{ ...first, path: "other.js" }, second] },
  "path normalization": { fills: [{ ...first, path: first.path.normalize("NFC") }, second] },
  fenceId: { fills: [first, { ...second, fenceId: "3" }] },
  "fill order": { fills: [second, first] },
  coveragePolicyVersion: { coveragePolicyVersion: "0".repeat(64) },
  publicationId: { publicationId: "publication:other" },
};

test("the id matches the vector shared with the adapter", () => {
  assert.equal(strictPublishRequestId(request), requestId);
  assert.match(requestId, /^publish-request:[a-f0-9]{64}$/);
});

test("every bound field changes the id, and no two field lists share one", () => {
  const ids = Object.values(CHANGES).map(change => strictPublishRequestId({ ...request, ...change }));
  // Text moved across a field boundary, and a fill moved into the next one.
  for (const fills of [[{ path: "ab", fenceId: "c" }], [{ path: "a", fenceId: "bc" }], [{ path: "a", fenceId: "b" }, { path: "c", fenceId: "d" }],
    [{ path: "a\0b", fenceId: "c" }], [{ path: "a", fenceId: "b\0c" }]]) ids.push(strictPublishRequestId({ ...request, fills }));
  assert.equal(new Set([strictPublishRequestId(request), ...ids]).size, ids.length + 1);
  for (const path of ["\ud800", "a\udc00"]) assert.throws(() => strictPublishRequestId({ ...request, fills: [{ path, fenceId: "1" }] }), TypeError);
});

test("the helper refuses a request that doesn't match its id before it opens any store", () => {
  const missing = path.join(os.tmpdir(), "skel-publish-request-missing");
  const sent = { step: "publish", ...request, requestId };
  for (const name of ["authority", "capture", "stop", "output", "publication"]) sent[`${name}Directory`] = path.join(missing, name);
  const run = change => {
    const result = spawnSync(process.execPath, [HELPER], { input: JSON.stringify({ ...sent, ...change }), encoding: "utf8", env: {}, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  // No store exists, so a request that passes the check stops at the first one it opens.
  assert.equal(run({}), "publication-refused");
  assert.equal(run({ outputDirectory: path.join(missing, "elsewhere") }), "publication-refused", "directories are not bound");
  for (const [name, change] of Object.entries(CHANGES)) assert.equal(run(change), "request-mismatch", name);
  for (const other of ["publish-1", requestId.slice("publish-request:".length), requestId.toUpperCase().replace("PUBLISH-REQUEST", "publish-request")]) {
    assert.equal(run({ requestId: other }), "request-mismatch", other);
  }
  assert.equal(run({ fills: [{ path: "\ud800", fenceId: "1" }, second] }), "invalid");
});
