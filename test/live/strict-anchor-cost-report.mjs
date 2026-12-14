// X8 diagnostic only. Raw durations and comparisons stay in integer nanoseconds.
// Lifted from #474 cd30cc3 test/live/strict-phase-paired-report.mjs, with
// baseline/protected arms and a common 1,000-pair reporting floor for D3.
function statistics(values, upperRank) {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  if (!n) return { n };
  const middle = Math.floor(n / 2);
  const result = { n, median: n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted[n - 1] };
  if (n >= 30) result.p95 = sorted[Math.ceil(n * 0.95) - 1];
  if (n >= 1000) result.p99 = sorted[Math.ceil(n * 0.99) - 1];
  // Fixed design only. P[Binomial(1000, p) < rank] >= .95 for IID draws.
  if (n === 1000 && upperRank) result.upper95IfIID = sorted[upperRank - 1];
  return result;
}
function comparison(pairs) {
  const baseline = pairs.map(pair => pair.baseline.ns);
  const protectedNs = pairs.map(pair => pair.protected.ns);
  return { baseline: statistics(baseline), protected: statistics(protectedNs),
    added: statistics(protectedNs.map((value, index) => value - baseline[index]), 996) };
}

export const firstArm = id => id % 2 ? "baseline" : "protected";
const duration = ns => Number.isSafeInteger(ns) && ns >= 0;
const complete = (arm, id) => arm?.id === id && arm.ok === true && duration(arm.ns);

// One predeclared stratum only. No overall verdict or production eligibility.
// The disposable pointer fixture never supplies trusted submit or control data.
export function summarizeCost({ requested, attempts, cleanupVerified, sampling }) {
  const pairs = attempts.filter((row, i) => row?.first === firstArm(i + 1)
    && complete(row.baseline, i + 1) && complete(row.protected, i + 1));
  const costs = comparison(pairs);
  const trusted = pairs.filter(row => complete(row.submit, row.baseline.id));
  const controls = pairs.filter(row => complete(row.control, row.baseline.id)
    && row.control.timedOut !== true);
  const submit = statistics(trusted.map(row => row.submit.ns), 962);
  const control = statistics(controls.map(row => row.control.ns));
  // Even a failed or unpaired attempt can carry timeout evidence.
  const observed = attempts.filter(row => row?.control?.timedOut === true || duration(row?.control?.ns));
  const timeouts = observed.length ? observed.filter(row =>
    row.control.timedOut === true || row.control.ns > 1_000_000_000).length : null;
  const valid = sampling === "iid" && cleanupVerified === true && requested === 1000 && attempts.length === requested
    && pairs.length === requested && submit.n === requested && control.n === requested && timeouts === 0;
  return { unit: "ns", estimate: "nearest-rank", ...costs, submit, control, timeouts,
    addedWithinLimit: valid ? costs.added.upper95IfIID <= 100_000_000 : null,
    submitWithinLimit: valid ? submit.upper95IfIID <= 250_000_000 : null, inconclusive: !valid };
}
