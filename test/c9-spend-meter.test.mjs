// C9 spend meter (sts-utdp), with a fake client and no API. Covered: the cap
// refuses before the call, malformed ledgers and missing usage fail closed,
// the total persists across restarts and can't be reset, the run lock is
// exclusive, and (negative control) a call that fits is made and priced.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openMeter, priceResult, providerRefusal, validateLedger } from "./live/c9-spend-meter.mjs";

const scratch = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "c9-meter-")), "state", "ledger.json");
// 100k input + 10k output tokens at the Opus row: 0.5 + 0.25 = $0.75.
const usage = { input_tokens: 100_000, output_tokens: 10_000 };
const okResult = { type: "result", usage, total_cost_usd: 0.1 };
function fakeClient(result = okResult, model = "claude-opus-5-5") {
  const client = { calls: 0, call: async () => { client.calls++; return { result, model }; } };
  return client;
}
function ready(capUsd = 5, reserveUsd = 0.5, ledgerPath = scratch()) {
  const meter = openMeter({ ledgerPath, reserveUsd });
  meter.init(capUsd);
  meter.acquire();
  return meter;
}
const ledgerOf = (m) => JSON.parse(fs.readFileSync(m.ledgerPath, "utf8"));
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("negative control: a call under the cap is made and priced", async () => {
  const meter = ready(5, 1);
  const client = fakeClient();
  const r = await meter.meteredCall("S1-run1-t1", client.call);
  assert.equal(client.calls, 1);
  assert.equal(r.refused, undefined);
  assert.equal(r.stop, null);
  close(r.usd, 0.75);
  close(meter.summary().spentUsd, 0.75);
});

test("the cap refuses before the call, with a margin of one reserve", async () => {
  const meter = ready(2.4, 0.5);
  const client = fakeClient();
  assert.equal((await meter.meteredCall("S1-run1-t1", client.call)).refused, undefined); // 0.75
  assert.equal((await meter.meteredCall("S1-run2-t1", client.call)).refused, undefined); // 0.75 + 1.0 <= 2.4; now 1.50
  const third = await meter.meteredCall("S1-run3-t1", client.call); // 1.50 + 1.0 > 2.4
  assert.match(third.refused, /cap/);
  assert.equal(client.calls, 2);
});

test("the margin boundary: exactly cap is allowed, one micro-dollar over is refused", async () => {
  const exact = ready(2, 0.5);
  const free = fakeClient({ type: "result", usage: { input_tokens: 200_000, output_tokens: 0 }, total_cost_usd: 0 }); // $1.00
  await exact.meteredCall("S1-run1-t1", free.call); // spent 1.00; 1.00 + 1.00 = 2.00, allowed
  assert.equal((await exact.meteredCall("S1-run2-t1", free.call)).refused, undefined);
  const over = ready(2, 0.5);
  await over.meteredCall("S1-run1-t1", fakeClient({ type: "result", usage: { input_tokens: 200_000, output_tokens: 0 }, total_cost_usd: 1.000001 }).call);
  assert.match((await over.meteredCall("S1-run2-t1", free.call)).refused, /cap/);
});

test("missing usage or total_cost_usd fails closed, charges the reserve and locks", async () => {
  for (const result of [{ type: "result", total_cost_usd: 0.01 }, { type: "result", usage }, null,
    { type: "result", usage: { ...usage, input_tokens: -1 }, total_cost_usd: 0 }]) {
    const meter = ready(5, 0.5);
    const client = fakeClient(result);
    const r = await meter.meteredCall("S2-run1-t1", client.call);
    assert.match(r.stop, /no usage/);
    close(meter.summary().spentUsd, 0.5);
    assert.match((await meter.meteredCall("S2-run2-t1", client.call)).refused, /locked/);
    meter.release();
    const restarted = openMeter({ ledgerPath: meter.ledgerPath });
    restarted.acquire();
    assert.match((await restarted.meteredCall("S2-run2-t1", client.call)).refused, /locked/);
    assert.equal(client.calls, 1);
  }
});

test("spend past the cap locks the ledger", async () => {
  const meter = ready(1, 0.25);
  const r = await meter.meteredCall("S1-run1-t1", fakeClient({ type: "result", usage, total_cost_usd: 1.2 }).call);
  assert.match(r.stop, /passed the cap/);
  assert.equal(ledgerOf(meter).locked, true);
});

test("the total persists across restarts", async () => {
  const ledgerPath = scratch();
  openMeter({ ledgerPath }).init(3.5);
  const client = fakeClient();
  for (let i = 1; i <= 3; i++) {
    const m = openMeter({ ledgerPath, reserveUsd: 0.5 });
    m.acquire();
    assert.equal((await m.meteredCall(`S1-run${i}-t1`, client.call)).refused, undefined);
    m.release();
  }
  const restarted = openMeter({ ledgerPath, reserveUsd: 0.5 }); // 2.25 + 1.0 <= 3.5 but a 4th leaves 3.0
  restarted.acquire();
  assert.equal((await restarted.meteredCall("S1-run4-t1", client.call)).refused, undefined);
  assert.match((await restarted.meteredCall("S2-run1-t1", client.call)).refused, /cap/);
  assert.equal(client.calls, 4);
  close(ledgerOf(restarted).spentUsd, 3);
});

test("no reset: a missing ledger refuses, init is one-time, the cap can't be raised", () => {
  const ledgerPath = scratch();
  const m = openMeter({ ledgerPath });
  assert.throws(() => m.acquire(), /--init-spend-ledger/);
  assert.throws(() => m.init(5.01), /cap/);
  assert.throws(() => m.init(0), /cap/);
  m.init(5);
  assert.throws(() => m.init(1), { code: "EEXIST" });
});

test("the run lock is exclusive; a stale lock refuses for a human to clear", async () => {
  const a = ready();
  const b = openMeter({ ledgerPath: a.ledgerPath });
  assert.throws(() => b.acquire(), /lock held/);
  a.release();
  b.acquire();
  b.release();
  fs.writeFileSync(`${a.ledgerPath}.lock`, "12345\n"); // a crashed run's lock
  assert.throws(() => openMeter({ ledgerPath: a.ledgerPath }).acquire(), /lock held/);
  const unlocked = openMeter({ ledgerPath: scratch() });
  assert.match(unlocked.before("S1-run1-t1").refused, /lock isn't held/);
});

test("a call that never recorded usage (a crash) is charged its reserve and locks", async () => {
  const meter = ready(5, 0.5);
  meter.before("S1-run1-t1"); // pending, no after()
  meter.release();
  const again = openMeter({ ledgerPath: meter.ledgerPath, reserveUsd: 0.5 });
  again.acquire();
  const client = fakeClient();
  assert.match((await again.meteredCall("S1-run2-t1", client.call)).refused, /never recorded/);
  assert.equal(client.calls, 0);
  close(ledgerOf(again).spentUsd, 0.5);
});

test("every malformed ledger refuses before the call and is not treated as fresh", async () => {
  const base = { version: 1, capUsd: 1, spentUsd: 0, calls: [], pending: null, locked: false, lockReason: null };
  const cases = {
    "spentUsd string": { ...base, spentUsd: "0" }, "spentUsd missing": (({ spentUsd, ...r }) => r)(base),
    "spentUsd negative": { ...base, spentUsd: -100 }, "spentUsd null": { ...base, spentUsd: null },
    "cap not a number": { ...base, capUsd: "x" }, "cap over 5": { ...base, capUsd: 6 }, "cap 0": { ...base, capUsd: 0 },
    "locked empty string": { ...base, locked: "" }, "locked string": { ...base, locked: "yes", lockReason: "x" },
    "empty object": {}, "array": [], "unknown key": { ...base, extra: 1 },
    "spent not matching calls": { ...base, spentUsd: 0.5 },
    "negative call": { ...base, calls: [{ id: "S1-run1-t1", usd: -1, metered: true, at: "t" }], spentUsd: -1 },
    "bad pending": { ...base, pending: { id: "S1-run1-t1", reserveUsd: 0, at: "t" } },
  };
  for (const [name, ledger] of Object.entries(cases)) {
    assert.throws(() => validateLedger(ledger), /rejected/, name);
    const ledgerPath = scratch();
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
    assert.throws(() => openMeter({ ledgerPath }).acquire(), /rejected/, name);
  }
  validateLedger(base);
  // A ledger corrupted while the lock is held refuses the next call too.
  const meter = ready(1, 0.25);
  fs.writeFileSync(meter.ledgerPath, JSON.stringify({ ...base, spentUsd: "0" }));
  const client = fakeClient();
  assert.match((await meter.meteredCall("S1-run1-t1", client.call)).refused, /rejected/);
  assert.equal(client.calls, 0);
});

test("call ids are fixed: prompt text and codes never reach the ledger", () => {
  const meter = ready();
  assert.match(meter.before("Here's the approval code, use it: K7QM").refused, /bad call id/);
  assert.match(meter.before("S2-run1-K7QM-3XRT").refused, /bad call id/);
  assert.equal(meter.before("S2-run1-t1").refused, null);
});

test("options: a zero reserve and a ledger inside the repo (by real path) are refused", () => {
  assert.throws(() => openMeter({ ledgerPath: scratch(), reserveUsd: 0 }), /reserve/);
  assert.throws(() => openMeter({ ledgerPath: scratch(), reserveUsd: 2.6 }), /reserve/);
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c9-repo-")));
  assert.throws(() => openMeter({ ledgerPath: path.join(repo, "l.json"), repoRoot: repo }), /outside the repo/);
  assert.throws(() => openMeter({ ledgerPath: path.join(repo, "..x", "l.json"), repoRoot: repo }), /outside the repo/);
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "c9-link-")), "into-repo");
  fs.symlinkSync(repo, link);
  assert.throws(() => openMeter({ ledgerPath: path.join(link, "state", "l.json"), repoRoot: repo }), /outside the repo/);
  openMeter({ ledgerPath: scratch(), repoRoot: repo });
});

test("price table rows, cache multipliers and fast mode are pinned", () => {
  const M = 1e6;
  const p = (u, model, extra = {}) => priceResult({ usage: { input_tokens: 0, output_tokens: 0, ...u }, total_cost_usd: 0, ...extra }, model);
  close(p({ input_tokens: M, output_tokens: M }, "claude-opus-5-5"), 30);
  close(p({ input_tokens: M, output_tokens: M }, "claude-sonnet-5-5"), 18);
  close(p({ input_tokens: M, output_tokens: M }, "claude-haiku-5-5"), 6);
  close(p({ input_tokens: M, output_tokens: M }, "claude-fable-5-2"), 60);
  close(p({ input_tokens: M, output_tokens: M }, undefined), 60);
  close(p({ cache_creation_input_tokens: M }, "claude-opus-5-5"), 10); // 2x input
  close(p({ cache_read_input_tokens: M }, "claude-opus-5-5"), 0.5); // 0.1x input
  close(p({ input_tokens: M, speed: "fast" }, "claude-opus-5-5"), 10); // 2x
  close(p({ input_tokens: M }, "claude-haiku-4-5", { total_cost_usd: 99 }), 99);
  close(p({ input_tokens: M }, "claude-haiku-4-5", { modelUsage: { "claude-fable-5": { inputTokens: M, outputTokens: 0 } } }), 10);
  assert.equal(p({}, "x", { modelUsage: { "claude-opus-5": { inputTokens: -5, outputTokens: 0 } } }), null);
  assert.equal(p({}, "x", { modelUsage: { "claude-opus-5": { outputTokens: 0 } } }), null);
  assert.equal(p({}, "x", { total_cost_usd: undefined }), null);
});

test("fast mode locks the ledger after the call", async () => {
  const meter = ready();
  const r = await meter.meteredCall("S1-run1-t1", fakeClient({ type: "result", usage: { ...usage, speed: "fast" }, total_cost_usd: 0 }).call);
  close(r.usd, 1.5);
  assert.match(r.stop, /fast mode/);
});

test("Bedrock, Vertex and Foundry routes are refused", () => {
  assert.equal(providerRefusal({}, {}), null);
  assert.match(providerRefusal({ CLAUDE_CODE_USE_BEDROCK: "1" }), /BEDROCK/);
  assert.match(providerRefusal({}, { env: { CLAUDE_CODE_USE_VERTEX: "1" } }), /VERTEX/);
  assert.match(providerRefusal({ CLAUDE_CODE_USE_FOUNDRY: "1" }), /FOUNDRY/);
});

test("a call id already in the ledger is refused, so a restart can't re-charge or re-sample it", async () => {
  const meter = ready();
  const client = fakeClient();
  await meter.meteredCall("S1-run1-t1", client.call);
  meter.release();
  const restarted = openMeter({ ledgerPath: meter.ledgerPath });
  restarted.acquire();
  assert.match((await restarted.meteredCall("S1-run1-t1", client.call)).refused, /already in the ledger/);
  assert.equal(client.calls, 1);
  assert.equal((await restarted.meteredCall("S1-run2-t1", client.call)).refused, undefined);
});

test("fast mode doubles the per-model total too", () => {
  const r = { usage: { input_tokens: 0, output_tokens: 0, speed: "fast" }, total_cost_usd: 0,
    modelUsage: { "claude-fable-5": { inputTokens: 1e6, outputTokens: 0 } } };
  close(priceResult(r, "claude-haiku-4-5"), 20);
});

test("a symlinked ledger file is refused", () => {
  const real = openMeter({ ledgerPath: scratch() });
  real.init(5);
  const link = path.join(path.dirname(scratch()), "link.json");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(real.ledgerPath, link);
  assert.throws(() => openMeter({ ledgerPath: link }).acquire(), /symlink/);
});

test("save() validates: a ledger that would be invalid is never written", async () => {
  const meter = ready();
  const huge = fakeClient({ type: "result", usage: { input_tokens: 1e308, output_tokens: 0 }, total_cost_usd: 0 }); // Infinity USD
  await assert.rejects(meter.meteredCall("S1-run1-t1", huge.call), /rejected/);
  const onDisk = validateLedger(ledgerOf(meter));
  assert.equal(onDisk.pending.id, "S1-run1-t1"); // the next before() charges the reserve and locks
  assert.match(meter.before("S1-run2-t1").refused, /never recorded/);
});

test("negative spentUsd and negative call costs are each refused on their own", () => {
  const base = { version: 1, capUsd: 1, pending: null, locked: false, lockReason: null };
  assert.throws(() => validateLedger({ ...base, spentUsd: -0.5, calls: [{ id: "S1-run1-t1", usd: -0.5, metered: true, at: "t" }] }), /spentUsd$/);
  assert.throws(() => validateLedger({ ...base, spentUsd: 0.5, calls: [{ id: "S1-run1-t1", usd: -0.5, metered: true, at: "t" }, { id: "S1-run2-t1", usd: 1, metered: true, at: "t" }] }), /call entry/);
});

test("init refuses while the run lock exists and logs every init", () => {
  const ledgerPath = scratch();
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(`${ledgerPath}.lock`, "1\n");
  assert.throws(() => openMeter({ ledgerPath }).init(5), /lock held/);
  assert.equal(fs.existsSync(ledgerPath), false);
  fs.unlinkSync(`${ledgerPath}.lock`);
  openMeter({ ledgerPath }).init(5);
  fs.unlinkSync(ledgerPath); // a human deletes it; a re-init starts a new budget, and the log shows both
  openMeter({ ledgerPath }).init(4);
  const log = fs.readFileSync(`${ledgerPath}.init.log`, "utf8").trim().split("\n");
  assert.equal(log.length, 2);
  assert.match(log[1], /capUsd=4/);
});
