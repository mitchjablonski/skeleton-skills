import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reportPairedTrials } from './live/strict-phase-paired-report.mjs';
import { reportTrial } from './live/strict-phase-report.mjs';
import { createPhaseSink } from './live/strict-phase-log.mjs';

const HOST = ['launch', 'ack', 'confirm', 'stop', 'restart', 'cleanup'];
const scope = 'synthetic-contained-restart';
function trial(trialId = 'trial-1', condition = 'idle', value = 1, changes = {}) {
  return { trialId, condition, sha: 'a'.repeat(40), dataset: 'b'.repeat(64), environment: 'c'.repeat(64), scope,
    report: { strictState: 'unverified', status: 'diagnostic', scope,
      hostMs: Object.fromEntries(HOST.map(phase => [phase, value])), promptMs: value * 10, restartPromptMs: value * 2 }, ...changes };
}
const manifest = trials => ({ schemaVersion: 1, trials });
const paired = n => manifest(Array.from({ length: n }, (_, i) => [trial(`t${i}`, 'idle', i + 1), trial(`t${i}`, 'cpu-load', i + 3)]).flat());

test('generated healthy marker reports survive JSON round-trip into paired aggregation', () => {
  for (const interactive of [false, true]) {
    const fixtureScope = interactive ? 'interactive-cli-local-fixture' : scope;
    function generatedReport(multiplier) {
      let now = 2n ** 55n;
      const lines = [];
      const sink = createPhaseSink({ write: line => lines.push(line), clock: () => now });
      function span(phase, milliseconds) {
        sink.mark(phase, 'start');
        now += BigInt(milliseconds * multiplier) * 1000000n;
        sink.mark(phase, 'end');
      }
      const prompt = () => span('prompt', 100);
      for (let i = 0; i < 7; i++) prompt();
      span('launch', 1); prompt(); prompt();
      span('ack', 2); span('confirm', 3);
      if (interactive) prompt();
      span('stop', 4);
      sink.mark('restart', 'start');
      now += BigInt(5 * multiplier) * 1000000n;
      prompt();
      sink.mark('restart', 'end');
      prompt();
      if (interactive) prompt();
      span('cleanup', 6);
      return reportTrial(lines.join(''), { strictState: 'unverified', scope: fixtureScope, ok: true,
        code: interactive ? 'real-seat-interactive-restart-passed' : 'real-seat-contained-restart-passed' });
    }
    const input = manifest(['idle', 'cpu-load'].map((condition, i) => trial('generated', condition, 1,
      { scope: fixtureScope, report: generatedReport(i + 1) })));
    const result = reportPairedTrials(JSON.parse(JSON.stringify(input)));
    assert.equal(result.counts.healthyPairs, 1);
    for (const [index, phase] of HOST.entries()) {
      assert.equal(result.groups[0].hostMs[phase].idle.median, index + 1);
      assert.equal(result.groups[0].hostMs[phase].deltaCpuLoadMinusIdle.median, index + 1);
    }
    assert.equal(result.groups[0].operatorWaitMs.total.idle.median, interactive ? 1300 : 1100);
    assert.equal(result.groups[0].operatorWaitMs.insideRestart.idle.median, 100);
  }
});

test('sub-threshold contexts never pool their samples to publish p95', () => {
  const input = paired(20);
  input.trials.push(...paired(20).trials.map(record => ({ ...record,
    trialId: `other-${record.trialId}`, environment: 'e'.repeat(64) })));
  const result = reportPairedTrials(input);
  assert.equal(result.counts.healthyPairs, 40);
  assert.equal(result.groups.length, 2);
  for (const group of result.groups) {
    assert.equal(group.matchedHealthyTrials, 20);
    for (const metric of [...Object.values(group.hostMs), ...Object.values(group.operatorWaitMs)]) {
      for (const distribution of Object.values(metric)) {
        assert.equal(distribution.n, 20);
        assert.equal(Object.hasOwn(distribution, 'p95'), false);
        assert.equal(Object.hasOwn(distribution, 'p99'), false);
      }
    }
  }
});

test('every unsuccessful outcome from the phase reader stays outside healthy samples', () => {
  const outcomes = [
    ['real-seat-timeout', 'timeout'], ['real-seat-interrupted', 'interrupted'],
    ['wslg-owned-window-lost', 'window-lost'], ['protected-control-terminal-lost', 'terminal-lost'],
    ['protected-operator-approval-refused', 'refused'], ['protected-operator-approval-outcome-unknown', 'outcome-unknown'],
    ['unrecognized-private-code', 'unsuccessful'],
  ];
  const records = outcomes.flatMap(([code], index) => [trial(`failed-${index}`, 'idle', 1,
    { report: reportTrial('', { strictState: 'unverified', scope, ok: false, code }) }), trial(`failed-${index}`, 'cpu-load')]);
  const result = reportPairedTrials(manifest(records));
  assert.equal(result.counts.excludedPairs, outcomes.length);
  assert.equal(result.counts.healthyPairs, 0);
  assert.deepEqual(result.groups, []);
  for (const [, status] of outcomes) assert.equal(result.counts.byCondition.idle.statuses[status], 1);
});
test('pairs by trial ID despite ordering and separates host time, operator wait and paired deltas', () => {
  const input = manifest([trial('b', 'cpu-load', 7), trial('a', 'idle', 2), trial('b', 'idle', 3), trial('a', 'cpu-load', 1)]);
  const result = reportPairedTrials(input);
  assert.equal(result.strictState, 'unverified');
  assert.equal(result.counts.healthyPairs, 2);
  const group = result.groups[0];
  assert.deepEqual(group.hostMs.restart, { idle: { n: 2, median: 2.5, max: 3 }, cpuLoad: { n: 2, median: 4, max: 7 },
    deltaCpuLoadMinusIdle: { n: 2, median: 1.5, max: 4 } });
  assert.equal(group.operatorWaitMs.total.idle.median, 25);
  assert.equal(group.operatorWaitMs.insideRestart.idle.median, 5);
  assert.equal(group.hostMs.launch.idle.median, 2.5);
  assert.deepEqual(reportPairedTrials(manifest([...input.trials].reverse())), result);
});

test('failures, refusals, unmatched IDs and marker counts remain visible outside distributions', () => {
  const failed = reportTrial('', { strictState: 'unverified', scope, ok: false, code: 'real-seat-timeout' });
  const refused = { strictState: 'unverified', status: 'refused', aborts: { prompt: { refused: 1 } }, unpaired: { cleanup: 1 } };
  const result = reportPairedTrials(manifest([trial('ok'), trial('ok', 'cpu-load'),
    trial('failure', 'idle', 1, { report: failed }), trial('failure', 'cpu-load'),
    trial('refusal', 'cpu-load', 1, { report: refused }), trial('missing')]));
  assert.equal(result.counts.trials, 6);
  assert.equal(result.counts.trialIds, 4);
  assert.equal(result.counts.matchedPairs, 2);
  assert.equal(result.counts.excludedPairs, 1);
  assert.equal(result.counts.unpairedTrials, 2);
  assert.equal(result.counts.healthyPairs, 1);
  assert.equal(result.counts.byCondition.idle.statuses.timeout, 1);
  assert.equal(result.counts.byCondition['cpu-load'].statuses.refused, 1);
  assert.deepEqual(result.counts.byCondition['cpu-load'].aborts, { prompt: { refused: 1 } });
  assert.deepEqual(result.counts.byCondition['cpu-load'].unpaired, { cleanup: 1 });
  assert.equal(result.groups[0].hostMs.launch.idle.n, 1);
});

test('every provenance mismatch excludes its pair; distinct matched contexts stay separate', () => {
  for (const [key, value] of [['sha', 'd'.repeat(40)], ['dataset', 'd'.repeat(64)],
    ['environment', 'd'.repeat(64)], ['scope', 'interactive-cli-local-fixture']]) {
    const load = trial('same', 'cpu-load', 1, { [key]: value });
    if (key === 'scope') load.report.scope = value;
    const result = reportPairedTrials(manifest([trial('same'), load]));
    assert.equal(result.counts.metadataMismatchPairs, 1, key);
    assert.equal(result.counts.healthyPairs, 0, key);
    assert.deepEqual(result.groups, []);
  }
  const input = paired(1);
  input.trials.push(trial('other', 'idle', 5, { environment: 'e'.repeat(64) }),
    trial('other', 'cpu-load', 6, { environment: 'e'.repeat(64) }));
  assert.equal(reportPairedTrials(input).groups.length, 2);
});

test('nearest-rank p95 starts at 30 matched healthy pairs and p99 starts at 1000', () => {
  for (const n of [0, 1, 29, 30, 999, 1000]) {
    const result = reportPairedTrials(paired(n));
    if (!n) { assert.deepEqual(result.groups, []); continue; }
    const stats = result.groups[0].hostMs.ack.idle;
    assert.equal(stats.n, n);
    assert.equal(stats.median, (n + 1) / 2);
    assert.equal(stats.max, n);
    assert.equal(Object.hasOwn(stats, 'p95'), n >= 30);
    assert.equal(Object.hasOwn(stats, 'p99'), n >= 1000);
    if (n >= 30) assert.equal(stats.p95, Math.ceil(n * 0.95));
    if (n >= 1000) assert.equal(stats.p99, 990);
  }
  const input = paired(30);
  input.trials[0].report = { strictState: 'unverified', status: 'invalid-markers' };
  assert.equal(Object.hasOwn(reportPairedTrials(input).groups[0].hostMs.ack.idle, 'p95'), false);
});

test('rejects duplicate IDs per condition and malformed evidence without partial summaries', () => {
  const bad = [null, {}, { schemaVersion: 2, trials: [] }, manifest([trial(), trial()]),
    manifest([trial('x', 'other')]), manifest([trial('x', 'idle', 1, { sha: 'short' })]),
    manifest([trial('x', 'idle', 1, { dataset: 'freeform-private-value' })]),
    manifest([trial('x', 'idle', 1, { notes: 'private' })]), manifest([trial('x', 'idle', -1)]),
    manifest([trial('x', 'idle', NaN)]), manifest([trial('x', 'idle', Infinity)]),
    manifest([trial('x', 'idle', Number.MAX_SAFE_INTEGER)]),
    manifest([trial('x', 'idle', 1, { report: { strictState: 'supported', status: 'refused' } })]),
    manifest([trial('x', 'idle', 1, { report: { strictState: 'unverified', status: 'private-status' } })]),
    manifest([trial('x', 'idle', 1, { report: { strictState: 'unverified', status: 'timeout', unpaired: { private: 1 } } })]),
    manifest([trial('x', 'idle', 1, { report: { strictState: 'unverified', status: 'timeout', aborts: { ack: { failed: -1 } } } })])];
  bad.push(manifest([trial('large-a', 'idle', 1, { report: { strictState: 'unverified', status: 'timeout', unpaired: { ack: Number.MAX_SAFE_INTEGER } } }),
    trial('large-b', 'idle', 1, { report: { strictState: 'unverified', status: 'timeout', unpaired: { ack: 1 } } })]));
  const missing = trial(); delete missing.report.hostMs.confirm; bad.push(manifest([missing]));
  const wait = trial(); wait.report.restartPromptMs = 100; bad.push(manifest([wait]));
  const injected = trial(); injected.report.private = 'secret'; bad.push(manifest([injected]));
  for (const input of bad) assert.throws(() => reportPairedTrials(input), /^Error: invalid-input$/);
});

test('CLI emits only fixed errors and never echoes input paths, trial IDs or unknown fields', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-paired-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./live/strict-phase-paired-report.mjs', import.meta.url));
  const file = path.join(dir, 'private-file.json');
  const run = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  for (const content of ['not json private', JSON.stringify(manifest([trial('private-trial', 'idle', 1, { private: 'secret' })]))]) {
    fs.writeFileSync(file, content);
    const child = run([file]);
    assert.equal(child.status, 2);
    assert.equal(child.stderr, '');
    assert.deepEqual(JSON.parse(child.stdout), { strictState: 'unverified', status: 'invalid-input' });
  }
  fs.writeFileSync(file, JSON.stringify(manifest([trial('private-trial'), trial('private-trial', 'cpu-load')])));
  const child = run([file]);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  assert.ok(!child.stdout.includes('private'));
  for (const args of [[], [path.join(dir, 'absent')], [file, 'extra']]) {
    assert.equal(run(args).status, 2);
  }
});
