// C9 spend meter (sts-utdp), with a fake client and no API: the cap refuses
// before the call, missing usage fails closed, the total survives a restart,
// and (negative control) a call that fits is made and priced.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CEILING, openMeter, priceResult } from "./live/c9-spend-meter.mjs";

const scratch = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "c9-meter-")), "state", "ledger.json");
// 100k input + 10k output tokens at the Opus row: 0.5 + 0.25 = $0.75.
const usage = { input_tokens: 100_000, output_tokens: 10_000 };
function fakeClient(result = { type: "result", usage }, model = "claude-opus-5-5") {
  const client = { calls: 0, call: async () => { client.calls++; return { result, model }; } };
  return client;
}

test("negative control: a call under the cap is made and priced", async () => {
  const meter = openMeter({ ledgerPath: scratch(), capUsd: 5, reserveUsd: 1 });
  const client = fakeClient();
  const r = await meter.meteredCall("S1", client.call);
  assert.equal(client.calls, 1);
  assert.equal(r.refused, undefined);
  assert.equal(r.stop, null);
  assert.ok(Math.abs(r.usd - 0.75) < 1e-9);
  assert.ok(Math.abs(meter.summary().spentUsd - 0.75) < 1e-9);
});

test("the cap refuses before the call is made", async () => {
  const meter = openMeter({ ledgerPath: scratch(), capUsd: 2, reserveUsd: 1 });
  const client = fakeClient();
  assert.equal((await meter.meteredCall("1", client.call)).refused, undefined); // 0.75
  assert.equal((await meter.meteredCall("2", client.call)).refused, undefined); // 1.50
  const third = await meter.meteredCall("3", client.call); // 1.50 + 1 reserve > 2
  assert.match(third.refused, /cap/);
  assert.equal(client.calls, 2);
});

test("missing usage fails closed and locks the ledger", async () => {
  const ledgerPath = scratch();
  const meter = openMeter({ ledgerPath, reserveUsd: 0.5 });
  const client = fakeClient({ type: "result", total_cost_usd: 0.01 });
  const r = await meter.meteredCall("S2", client.call);
  assert.match(r.stop, /no usage/);
  assert.equal(meter.summary().spentUsd, 0.5);
  assert.match((await meter.meteredCall("next", client.call)).refused, /locked/);
  assert.match((await openMeter({ ledgerPath }).meteredCall("restart", client.call)).refused, /locked/);
  assert.equal(client.calls, 1);
  assert.equal(priceResult(undefined, "x"), null);
  assert.equal(priceResult({ usage: { input_tokens: "9" } }, "x"), null);
});

test("the total persists across restarts and the cap can't be raised", async () => {
  const ledgerPath = scratch();
  const client = fakeClient();
  for (let i = 0; i < 4; i++) await openMeter({ ledgerPath, capUsd: 3.5, reserveUsd: 0.75 }).meteredCall(`run${i}`, client.call);
  assert.equal(client.calls, 4);
  const restarted = openMeter({ ledgerPath, capUsd: 5, reserveUsd: 0.75 });
  assert.equal(restarted.summary().capUsd, 3.5); // the ledger keeps the lower cap
  assert.match((await restarted.meteredCall("run5", client.call)).refused, /cap/);
  assert.equal(client.calls, 4);
  assert.throws(() => openMeter({ ledgerPath, capUsd: 6 }), /cap/);
});

test("a call that never recorded usage (a crash) locks the ledger on restart", async () => {
  const ledgerPath = scratch();
  openMeter({ ledgerPath }).before("crashed"); // pending, no after()
  const client = fakeClient();
  assert.match((await openMeter({ ledgerPath }).meteredCall("again", client.call)).refused, /never recorded/);
  assert.equal(client.calls, 0);
});

test("pricing is conservative and the ledger stays outside the repo", () => {
  const big = { usage: { input_tokens: 1e6, output_tokens: 0 } };
  assert.equal(priceResult(big, "claude-unknown-9"), CEILING.input);
  assert.equal(priceResult({ ...big, total_cost_usd: 99 }, "claude-haiku-4-5"), 99);
  assert.equal(priceResult({ ...big, modelUsage: { "claude-fable-5": { inputTokens: 1e6 } } }, "claude-haiku-4-5"), CEILING.input);
  const repo = path.resolve(new URL("..", import.meta.url).pathname);
  assert.throws(() => openMeter({ ledgerPath: path.join(repo, "ledger.json"), repoRoot: repo }), /outside the repo/);
});
