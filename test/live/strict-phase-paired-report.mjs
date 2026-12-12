// Offline aggregation only: provenance is operator-supplied, never authenticated.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const HOST = ['launch', 'ack', 'confirm', 'stop', 'restart', 'cleanup'];
const PHASES = [...HOST, 'prompt'];
const REASONS = ['timeout', 'refused', 'cancelled', 'lost', 'failed'];
const SCOPES = ['synthetic-contained-restart', 'interactive-cli-local-fixture'];
const STATUSES = ['diagnostic', 'refused', 'timeout', 'interrupted', 'window-lost',
  'terminal-lost', 'outcome-unknown', 'unsuccessful', 'invalid-result', 'invalid-markers', 'invalid-input'];
const CONDITIONS = ['idle', 'cpu-load'];
const META = ['sha', 'dataset', 'environment', 'scope'];
const invalid = () => { throw new Error('invalid-input'); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function keys(value, required, optional = []) {
  if (!object(value) || required.some(key => !Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => ![...required, ...optional].includes(key))) invalid();
}
const duration = value => typeof value === 'number' && Number.isFinite(value) &&
  value >= 0 && value <= Number.MAX_SAFE_INTEGER / 16;
const count = value => Number.isSafeInteger(value) && value >= 0;
const sumCounts = (a, b) => { const total = a + b; if (!count(total)) invalid(); return total; };
function phaseCounts(value, nested = false) {
  keys(value, [], PHASES);
  for (const item of Object.values(value)) {
    if (nested) {
      keys(item, [], REASONS);
      if (!Object.values(item).every(count)) invalid();
    } else if (!count(item)) invalid();
  }
}
function validateTrial(trial) {
  keys(trial, ['trialId', 'condition', ...META, 'report']);
  if (typeof trial.trialId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(trial.trialId) ||
      !CONDITIONS.includes(trial.condition) || !SCOPES.includes(trial.scope) ||
      typeof trial.sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(trial.sha) ||
      !['dataset', 'environment'].every(key => typeof trial[key] === 'string' && /^[a-f0-9]{64}$/.test(trial[key]))) invalid();
  const report = trial.report;
  if (!object(report) || report.strictState !== 'unverified' || !STATUSES.includes(report.status)) invalid();
  if (report.status === 'diagnostic') {
    keys(report, ['strictState', 'status', 'scope', 'hostMs', 'promptMs', 'restartPromptMs']);
    keys(report.hostMs, HOST);
    if (report.scope !== trial.scope || !Object.values(report.hostMs).every(duration) ||
        !duration(report.promptMs) || !duration(report.restartPromptMs) || report.restartPromptMs > report.promptMs) invalid();
  } else {
    keys(report, ['strictState', 'status'], ['aborts', 'unpaired']);
    if (Object.hasOwn(report, 'aborts')) phaseCounts(report.aborts, true);
    if (Object.hasOwn(report, 'unpaired')) phaseCounts(report.unpaired);
  }
}
function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  const middle = Math.floor(n / 2);
  const result = { n, median: n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted[n - 1] };
  // Nearest-rank tails. Suppression is based on matched healthy pairs only.
  if (n >= 30) result.p95 = sorted[Math.ceil(n * 0.95) - 1];
  if (n >= 1000) result.p99 = sorted[Math.ceil(n * 0.99) - 1];
  return result;
}
function comparison(pairs, read) {
  const idle = pairs.map(pair => read(pair.idle.report));
  const cpuLoad = pairs.map(pair => read(pair['cpu-load'].report));
  return { idle: statistics(idle), cpuLoad: statistics(cpuLoad),
    deltaCpuLoadMinusIdle: statistics(cpuLoad.map((value, index) => value - idle[index])) };
}
const contextKey = trial => JSON.stringify(META.map(key => trial[key]));
function outcomeCounts() {
  return { trials: 0, statuses: Object.fromEntries(STATUSES.map(status => [status, 0])), aborts: {}, unpaired: {} };
}
function addCounts(target, report) {
  target.trials++;
  target.statuses[report.status]++;
  for (const [phase, n] of Object.entries(report.unpaired ?? {})) target.unpaired[phase] = sumCounts(target.unpaired[phase] ?? 0, n);
  for (const [phase, reasons] of Object.entries(report.aborts ?? {})) {
    target.aborts[phase] ??= {};
    for (const [reason, n] of Object.entries(reasons)) target.aborts[phase][reason] = sumCounts(target.aborts[phase][reason] ?? 0, n);
  }
}

/** Match each trialId once; no retry selection or pairing by array position. */
export function reportPairedTrials(input) {
  keys(input, ['schemaVersion', 'trials']);
  if (input.schemaVersion !== 1 || !Array.isArray(input.trials)) invalid();
  const trials = new Map(), groups = new Map();
  const counts = { trials: input.trials.length, trialIds: 0, unpairedTrials: 0, metadataMismatchPairs: 0,
    matchedPairs: 0, excludedPairs: 0, healthyPairs: 0,
    byCondition: Object.fromEntries(CONDITIONS.map(condition => [condition, outcomeCounts()])) };
  for (const trial of input.trials) {
    validateTrial(trial);
    const pair = trials.get(trial.trialId) ?? {};
    if (Object.hasOwn(pair, trial.condition)) invalid();
    pair[trial.condition] = trial;
    trials.set(trial.trialId, pair);
    addCounts(counts.byCondition[trial.condition], trial.report);
  }
  counts.trialIds = trials.size;
  for (const pair of trials.values()) {
    if (!pair.idle || !pair['cpu-load']) { counts.unpairedTrials++; continue; }
    if (contextKey(pair.idle) !== contextKey(pair['cpu-load'])) { counts.metadataMismatchPairs++; continue; }
    counts.matchedPairs++;
    const key = contextKey(pair.idle);
    if (!groups.has(key)) groups.set(key, { trial: pair.idle, pairs: [],
      counts: { matchedPairs: 0, excludedPairs: 0,
        excludedByCondition: Object.fromEntries(CONDITIONS.map(condition => [condition, outcomeCounts()])) } });
    const group = groups.get(key);
    group.counts.matchedPairs++;
    if (CONDITIONS.some(condition => pair[condition].report.status !== 'diagnostic')) {
      counts.excludedPairs++;
      group.counts.excludedPairs++;
      for (const condition of CONDITIONS) addCounts(group.counts.excludedByCondition[condition], pair[condition].report);
      continue;
    }
    counts.healthyPairs++;
    group.pairs.push(pair);
  }
  return { schemaVersion: 1, strictState: 'unverified', status: 'diagnostic', counts,
    groups: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => ({
      ...Object.fromEntries(META.map(key => [key, group.trial[key]])),
      counts: group.counts,
      matchedHealthyTrials: group.pairs.length,
      ...(group.pairs.length ? {
        hostMs: Object.fromEntries(HOST.map(phase => [phase, comparison(group.pairs, report => report.hostMs[phase])])),
        operatorWaitMs: { total: comparison(group.pairs, report => report.promptMs),
          insideRestart: comparison(group.pairs, report => report.restartPromptMs) },
      } : {}),
    })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) invalid();
    console.log(JSON.stringify(reportPairedTrials(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')))));
  } catch {
    console.log(JSON.stringify({ strictState: 'unverified', status: 'invalid-input' }));
    process.exitCode = 2;
  }
}
