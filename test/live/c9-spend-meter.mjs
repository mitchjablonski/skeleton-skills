// Spend meter for the C9 live probe (#79, sts-utdp). Every paid `claude -p`
// call goes through `meteredCall` while this process holds the run lock.
// Before a call: spent + reserve must not pass cap - margin (margin = the
// reserve), or the call is refused. The call runs with --max-budget-usd equal
// to the reserve, so if one call overruns its budget by up to one more reserve,
// the total still stays within the cap. After the call, the reported usage is
// priced and added.
//
// The ledger has one fixed path outside the repo. It must be created once with
// --init-spend-ledger, and a missing, malformed or inconsistent ledger refuses.
// Deleting the ledger therefore stops the run; it does not reset the budget.
// Fail closed: missing usage, missing total_cost_usd, fast mode, spend past the
// cap, or a call that never recorded its cost locks the ledger. Only a human
// can unlock it, by editing the file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_CAP_USD = 5;
export const DEFAULT_RESERVE_USD = 0.5;
// USD per million tokens: the highest current list rate in each family
// (Opus 5 / 4.x, Sonnet 4.6, Haiku 4.5). An unknown model gets the ceiling
// (Fable 5 / 5.1). Cache writes are priced at 2x input (the 1 h rate) and cache
// reads at 0.1x input. Fast mode is priced at 2x, and it also locks the ledger.
export const PRICES = [
  { match: /haiku/i, input: 1, output: 5 },
  { match: /sonnet/i, input: 3, output: 15 },
  { match: /opus/i, input: 5, output: 25 },
];
export const CEILING = { input: 10, output: 50 };
const LABEL_RE = /^S[1-4]-run[1-9]-t[12]$/;
const micro = (usd) => Math.round(usd * 1e6);

/** The one ledger path. It comes from the passwd home, not $HOME or $XDG_STATE_HOME. */
export function fixedLedgerPath() {
  return path.join(os.userInfo().homedir, ".local", "state", "skeleton-skills", "c9-spend-ledger.json");
}

/** Refuse routes this price table doesn't cover (Bedrock, Vertex, Foundry). */
export function providerRefusal(env = process.env, settings = {}) {
  for (const k of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID"]) {
    if (env[k] || settings?.env?.[k]) return `non-Anthropic-API route: ${k} is set`;
  }
  return null;
}

const rate = (model) => PRICES.find((p) => p.match.test(String(model ?? ""))) ?? CEILING;
const tok = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
const usd = (r, [i, o, cw, cr]) => (i * r.input + o * r.output + cw * r.input * 2 + cr * r.input * 0.1) / 1e6;

/** Estimated USD for one call's result event, or null when usage is missing or malformed. */
export function priceResult(result, model) {
  const u = result?.usage;
  const tokens = [u?.input_tokens, u?.output_tokens, u?.cache_creation_input_tokens ?? 0, u?.cache_read_input_tokens ?? 0].map(tok);
  const reported = tok(result?.total_cost_usd);
  if (tokens.includes(null) || reported === null) return null;
  let perModel = 0;
  for (const [m, mu] of Object.entries(result.modelUsage ?? {})) {
    const t = [mu?.inputTokens, mu?.outputTokens, mu?.cacheCreationInputTokens ?? 0, mu?.cacheReadInputTokens ?? 0].map(tok);
    if (t.includes(null)) return null;
    perModel += usd(rate(m), t);
  }
  const fast = u.speed === "fast" ? 2 : 1;
  return Math.max(usd(rate(model), tokens) * fast, perModel * fast, reported);
}

const KEYS = "calls,capUsd,lockReason,locked,pending,spentUsd,version";
const fin = (v) => typeof v === "number" && Number.isFinite(v);
const exact = (o, keys) => o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join() === keys;
/** The ledger, or a thrown error: only this exact schema, with consistent totals, is accepted. */
export function validateLedger(l) {
  const bad = (why) => { throw new Error(`spend ledger rejected: ${why}`); };
  if (!exact(l, KEYS)) bad("unknown or missing keys");
  if (l.version !== 1) bad("version");
  if (!fin(l.spentUsd) || l.spentUsd < 0) bad("spentUsd");
  if (!fin(l.capUsd) || !(l.capUsd > 0 && l.capUsd <= MAX_CAP_USD)) bad("capUsd");
  if (typeof l.locked !== "boolean") bad("locked");
  if (l.locked ? typeof l.lockReason !== "string" || !l.lockReason : l.lockReason !== null) bad("lockReason");
  if (!Array.isArray(l.calls)) bad("calls");
  for (const c of l.calls) {
    if (!exact(c, "at,id,metered,usd") || typeof c.id !== "string" || !fin(c.usd) || c.usd < 0 || typeof c.metered !== "boolean" || typeof c.at !== "string") bad("call entry");
  }
  if (l.pending !== null && (!exact(l.pending, "at,id,reserveUsd") || typeof l.pending.id !== "string" || !fin(l.pending.reserveUsd) || l.pending.reserveUsd <= 0 || typeof l.pending.at !== "string")) bad("pending");
  if (Math.abs(micro(l.calls.reduce((s, c) => s + c.usd, 0)) - micro(l.spentUsd)) > l.calls.length) bad("spentUsd doesn't match the calls");
  return l;
}

/** Inside the repo, by real path: `<repo>/..x` and symlinks back into it count as inside. */
function insideRepo(file, repoRoot) {
  let dir = path.resolve(path.dirname(file));
  const rest = [path.basename(file)];
  while (!fs.existsSync(dir)) { rest.unshift(path.basename(dir)); dir = path.dirname(dir); }
  const real = path.join(fs.realpathSync(dir), ...rest);
  const rel = path.relative(fs.realpathSync(repoRoot), real);
  return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
}

export function openMeter({ ledgerPath = fixedLedgerPath(), repoRoot, reserveUsd = DEFAULT_RESERVE_USD } = {}) {
  if (!fin(reserveUsd) || !(reserveUsd > 0 && reserveUsd <= MAX_CAP_USD / 2)) throw new Error(`reserve must be in (0, ${MAX_CAP_USD / 2}]`);
  const abs = path.resolve(ledgerPath);
  if (repoRoot && insideRepo(abs, repoRoot)) throw new Error("the spend ledger must live outside the repo");
  const lockPath = `${abs}.lock`;
  let held = false;

  const load = () => {
    if (fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("spend ledger rejected: a symlink");
    let text;
    try { text = fs.readFileSync(abs, "utf8"); }
    catch (err) { throw new Error(err.code === "ENOENT" ? "no spend ledger: create it once with --init-spend-ledger" : `spend ledger unreadable: ${err.code}`); }
    let l;
    try { l = JSON.parse(text); } catch { throw new Error("spend ledger rejected: not JSON"); }
    return validateLedger(l);
  };
  const save = (l) => {
    validateLedger(l);
    const tmp = `${abs}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(l, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, abs);
  };
  const lock = (l, reason) => { if (!l.locked) { l.locked = true; l.lockReason = reason; } };

  /** One-time creation; refuses if the ledger or the run lock exists. Each init is logged. */
  function init(capUsd) {
    if (!fin(capUsd) || !(capUsd > 0 && capUsd <= MAX_CAP_USD)) throw new Error(`cap must be in (0, ${MAX_CAP_USD}]`);
    if (fs.lstatSync(lockPath, { throwIfNoEntry: false })) throw new Error(`spend ledger lock held (${lockPath}); init refused`);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(abs, "wx", 0o600); // EEXIST refuses
    fs.appendFileSync(`${abs}.init.log`, `${new Date().toISOString()} init capUsd=${capUsd} pid=${process.pid}\n`, { mode: 0o600 });
    const l = { version: 1, capUsd, spentUsd: 0, calls: [], pending: null, locked: false, lockReason: null };
    try { fs.writeFileSync(fd, `${JSON.stringify(validateLedger(l), null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  /** Exclusive run lock for the whole run. A held or stale lock refuses; a human clears a stale one. */
  function acquire() {
    load();
    try { fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 }); }
    catch (err) { throw new Error(err.code === "EEXIST" ? `spend ledger lock held (${lockPath}); if no run is active, a human removes it` : `spend ledger lock: ${err.code}`); }
    held = true;
  }
  function release() { if (held) { held = false; try { fs.unlinkSync(lockPath); } catch {} } }
  function summary() {
    try { const l = load(); return { ledger: abs, capUsd: l.capUsd, spentUsd: l.spentUsd, reserveUsd, calls: l.calls.length, locked: l.locked, lockReason: l.lockReason }; }
    catch (err) { return { ledger: abs, error: err.message }; }
  }

  /** Refuse ({refused}) or reserve a call; the ledger records it as pending. */
  function before(id) {
    if (!held) return { refused: "the spend ledger lock isn't held" };
    if (!LABEL_RE.test(id)) return { refused: "bad call id" };
    let l;
    try { l = load(); } catch (err) { return { refused: err.message }; }
    if (l.pending) {
      l.calls.push({ id: l.pending.id, usd: l.pending.reserveUsd, metered: false, at: new Date().toISOString() });
      l.spentUsd += l.pending.reserveUsd;
      l.pending = null;
      lock(l, `call ${l.calls.at(-1).id} started and never recorded its usage`);
      save(l);
    }
    if (l.locked) return { refused: `ledger locked: ${l.lockReason}` };
    // A restarted run can't re-charge or re-sample a call the ledger already has.
    if (l.calls.some((c) => c.id === id)) return { refused: `call id ${id} already in the ledger` };
    if (micro(l.spentUsd) + 2 * micro(reserveUsd) > micro(l.capUsd)) return { refused: `cap: spent $${l.spentUsd.toFixed(4)} + reserve $${reserveUsd} + margin $${reserveUsd} > cap $${l.capUsd}` };
    l.pending = { id, reserveUsd, at: new Date().toISOString() };
    save(l);
    return { refused: null };
  }
  /** Record the priced call. Missing usage charges the reserve and locks. */
  function after(id, result, model) {
    const l = load();
    const cost = priceResult(result, model);
    l.pending = null;
    l.calls.push({ id, usd: cost ?? reserveUsd, metered: cost !== null, at: new Date().toISOString() });
    l.spentUsd += cost ?? reserveUsd;
    if (cost === null) lock(l, `call ${id} reported no usage or no total_cost_usd`);
    else if (result.usage.speed === "fast") lock(l, `call ${id} ran in fast mode`);
    if (micro(l.spentUsd) > micro(l.capUsd)) lock(l, `spend $${l.spentUsd.toFixed(4)} passed the cap`);
    save(l);
    return { usd: cost, stop: l.locked ? l.lockReason : null };
  }
  /** call() must resolve to { result, model }: the result event and the model id. */
  async function meteredCall(id, call) {
    const gate = before(id);
    if (gate.refused) return { refused: gate.refused };
    const out = await call();
    const { usd: cost, stop } = after(id, out?.result, out?.model);
    return { ...out, usd: cost, stop };
  }
  return { init, acquire, release, before, after, meteredCall, summary, reserveUsd, ledgerPath: abs };
}
