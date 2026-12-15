// Spend meter for the C9 live probe (#79, sts-utdp). Every paid `claude -p`
// call goes through `meteredCall`: before the call, the cumulative estimated
// spend plus a per-call reserve must fit under the cap, or the call is refused;
// after it, the reported usage is priced and added. The total lives in a
// ledger file outside the repo, so restarting the probe can't reset it.
// Fail closed: missing usage, or a call that started and never recorded its
// cost (a crash), locks the ledger. Only a human deleting or editing the
// ledger unlocks it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CAP_USD = 5;
export const DEFAULT_RESERVE_USD = 0.5;
// USD per million tokens, the highest current list rate in each family
// (Opus 5 / 4.x, Sonnet 4.6, Haiku 4.5). An unknown model gets the ceiling
// (Fable 5 / 5.1). Cache writes are priced at the 1 h rate, 2x input; cache
// reads at 0.1x input.
export const PRICES = [
  { match: /haiku/i, input: 1, output: 5 },
  { match: /sonnet/i, input: 3, output: 15 },
  { match: /opus/i, input: 5, output: 25 },
];
export const CEILING = { input: 10, output: 50 };

export function defaultLedgerPath(env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "skeleton-skills", "c9-spend-ledger.json");
}

const rate = (model) => PRICES.find((p) => p.match.test(String(model ?? ""))) ?? CEILING;
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);

/** Estimated USD for one call's result event, or null when usage is missing. */
export function priceResult(result, model) {
  const u = result?.usage;
  const tokens = [u?.input_tokens, u?.output_tokens, u?.cache_creation_input_tokens ?? 0, u?.cache_read_input_tokens ?? 0].map(num);
  if (tokens.includes(null)) return null;
  const usd = (r, [i, o, cw, cr]) => (i * r.input + o * r.output + cw * r.input * 2 + cr * r.input * 0.1) / 1e6;
  // Take the highest of: all usage at the reported model's rate, the CLI's
  // per-model usage at each model's rate, and the CLI's own cost figure.
  const perModel = Object.entries(result.modelUsage ?? {}).reduce((sum, [m, mu]) =>
    sum + usd(rate(m), [mu?.inputTokens, mu?.outputTokens, mu?.cacheCreationInputTokens, mu?.cacheReadInputTokens].map((v) => num(v) ?? 0)), 0);
  return Math.max(usd(rate(model), tokens), perModel, num(result.total_cost_usd) ?? 0);
}

export function openMeter({ ledgerPath = defaultLedgerPath(), capUsd = DEFAULT_CAP_USD, reserveUsd = DEFAULT_RESERVE_USD, repoRoot } = {}) {
  if (!(capUsd > 0 && capUsd <= DEFAULT_CAP_USD)) throw new Error(`cap must be in (0, ${DEFAULT_CAP_USD}]`);
  if (!(reserveUsd > 0 && reserveUsd <= capUsd)) throw new Error("reserve must be in (0, cap]");
  const abs = path.resolve(ledgerPath);
  if (repoRoot && !path.relative(path.resolve(repoRoot), abs).startsWith("..")) throw new Error("the spend ledger must live outside the repo");
  const load = () => {
    try { return JSON.parse(fs.readFileSync(abs, "utf8")); }
    catch (err) { if (err.code === "ENOENT") return { version: 1, capUsd, spentUsd: 0, calls: [], pending: null, locked: null }; throw err; }
  };
  const save = (l) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    const tmp = `${abs}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(l, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, abs);
  };
  const cap = (l) => Math.min(capUsd, l.capUsd ?? capUsd);
  const summary = () => { const l = load(); return { ledger: abs, capUsd: cap(l), spentUsd: l.spentUsd, reserveUsd, calls: l.calls.length, locked: l.locked }; };

  /** Refuse (null) or reserve a call; the ledger records it as pending. */
  function before(label) {
    const l = load();
    if (l.pending && !l.locked) { l.spentUsd += l.pending.reserveUsd; l.locked = `call "${l.pending.label}" started and never recorded its usage`; save(l); }
    if (l.locked) return { refused: `ledger locked: ${l.locked}` };
    if (l.spentUsd + reserveUsd > cap(l)) return { refused: `cap: spent $${l.spentUsd.toFixed(4)} + reserve $${reserveUsd} > cap $${cap(l)}` };
    l.pending = { label, reserveUsd, at: new Date().toISOString() };
    save(l);
    return { refused: null };
  }
  /** Record the priced call; missing usage charges the reserve and locks. */
  function after(label, result, model) {
    const l = load();
    const usd = priceResult(result, model);
    l.pending = null;
    if (usd === null) {
      l.spentUsd += reserveUsd;
      l.locked = `call "${label}" reported no usage`;
    } else {
      l.spentUsd += usd;
      if (l.spentUsd > cap(l)) l.locked = `spend $${l.spentUsd.toFixed(4)} passed the cap`;
    }
    l.calls.push({ label, usd: usd ?? reserveUsd, metered: usd !== null, at: new Date().toISOString() });
    save(l);
    return { usd, stop: l.locked };
  }
  /** call() must resolve to { result, model }: the result event and the model id. */
  async function meteredCall(label, call) {
    const gate = before(label);
    if (gate.refused) return { refused: gate.refused };
    const out = await call();
    const { usd, stop } = after(label, out?.result, out?.model);
    return { ...out, usd, stop };
  }
  return { before, after, meteredCall, summary, reserveUsd };
}
