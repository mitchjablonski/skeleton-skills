// #79 X8 (sts-56mm): opt-in, host-only phase markers on the real-seat path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  abortReason, configurePhaseLog, createPhaseSink, markedPrompt, openPhaseLogFromEnvironment, PHASE_LOG_ENV,
  phaseAbort, phaseAbortOpen, phaseEnd, phaseLogActive, phaseLogPath, phaseMark, phaseStart,
} from './live/strict-phase-log.mjs';
import { confirmAtTerminal } from './live/strict-real-seat-rehearsal.mjs';
import { readOperatorApproval } from './live/strict-operator-terminal-input.mjs';
import { runNamespace } from './live/strict-real-seat-contained.mjs';
import { countAborts, reportTrial } from './live/strict-phase-report.mjs';
import { reportPairedTrials } from './live/strict-phase-paired-report.mjs';

function trialFixture(interactive = false) {
  let now = 2n ** 55n;
  const lines = [];
  const sink = createPhaseSink({ write: line => lines.push(line), clock: () => now });
  function pair(phase, ns) {
    sink.mark(phase, 'start');
    now += ns;
    sink.mark(phase, 'end');
  }
  const prompt = () => pair('prompt', 1000000000n);
  for (let i = 0; i < 7; i++) prompt();
  pair('launch', 4000000n);
  prompt();
  prompt();
  pair('ack', 1000001n);
  pair('confirm', 250000n);
  if (interactive) prompt();
  pair('stop', 6000000n);
  sink.mark('restart', 'start');
  now += 2000000n;
  prompt();
  now += 3000000n;
  sink.mark('restart', 'end');
  prompt();
  if (interactive) prompt();
  pair('cleanup', 9000000n);
  const result = { strictState: 'unverified', ok: true,
    scope: interactive ? 'interactive-cli-local-fixture' : 'synthetic-contained-restart',
    code: interactive ? 'real-seat-interactive-restart-passed' : 'real-seat-contained-restart-passed' };
  return { lines, result };
}

test('report uses monotonic deltas and excludes only the prompt inside restart', () => {
  for (const interactive of [false, true]) {
    const { lines, result } = trialFixture(interactive);
    assert.deepEqual(reportTrial(lines.join(''), result), {
      strictState: 'unverified', status: 'diagnostic', scope: result.scope,
      hostMs: { launch: 4, ack: 1.000001, confirm: 0.25, stop: 6, restart: 5, cleanup: 9 },
      promptMs: interactive ? 13000 : 11000, restartPromptMs: 1000,
    });
  }
});

test('refusals, timeouts, leftovers and inconsistent logs never produce healthy timings', () => {
  const { lines, result } = trialFixture();
  const log = lines.join('');
  for (const [code, status] of [
    ['real-seat-timeout', 'timeout'], ['real-seat-interrupted', 'interrupted'],
    ['wslg-owned-window-lost', 'window-lost'], ['protected-control-terminal-lost', 'terminal-lost'],
    ['protected-operator-approval-refused', 'refused'], ['unknown-private-value', 'unsuccessful'],
    ['protected-operator-approval-outcome-unknown', 'outcome-unknown'],
  ]) {
    assert.deepEqual(reportTrial(log, { ...result, ok: false, code }),
      { strictState: 'unverified', status, aborts: {}, unpaired: {} });
    assert.deepEqual(reportTrial('', { ...result, ok: false, code }), { strictState: 'unverified', status });
  }
  for (const extra of [{ leftover: ['private'] }, { code: 'other' }, { scope: 'unknown' }]) {
    assert.deepEqual(reportTrial(log, { ...result, ...extra }),
      { strictState: 'unverified', status: 'invalid-result' });
  }
  const missingWait = lines.slice();
  missingWait.splice(lines.findIndex(line => line.includes('"restart"')) + 1, 2);
  for (const bad of [log + log, log.slice(0, -1), missingWait.join(''), lines.slice(1).join(''),
    log.replace(/"t":\d+/, '"t":999999999999999999'), log.replace('"wall"', '"private"')]) {
    assert.deepEqual(reportTrial(bad, result), { strictState: 'unverified', status: 'invalid-markers' });
  }
});

test('CLI reports a timeout before any log exists and never prints input paths', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./live/strict-phase-report.mjs', import.meta.url));
  const { result } = trialFixture();
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify({ ...result, ok: false, code: 'real-seat-timeout' }));
  const child = spawnSync(process.execPath, [cli, path.join(dir, 'absent'), file], { encoding: 'utf8' });
  assert.equal(child.status, 2);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), { strictState: 'unverified', status: 'timeout' });
});

const RECORDED_LINE = 'Recorded: approve · shape 0123456789ab… · capture fedcba987654… · revision 1 · 2026-12-12T01:02:03.456Z.';
const LINE = /^\{"phase":"(launch|ack|confirm|stop|restart|cleanup|prompt)","mark":"(start|end|abort)",(?:"reason":"(timeout|refused|cancelled|lost|failed)",)?"t":\d+,"wall":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}$/;

/** A sink recording [phase, mark] pairs, installed for one test. */
function recording(t) {
  const lines = [];
  let ns = 1000n;
  configurePhaseLog(createPhaseSink({ write: (line) => lines.push(line), clock: () => (ns += 5n), wall: () => '2026-12-12T00:00:00.000Z' }));
  t.after(() => configurePhaseLog(null));
  return { lines, marks: () => lines.map((l) => { const v = JSON.parse(l); return `${v.phase}:${v.mark}${v.reason ? `:${v.reason}` : ''}`; }) };
}

function approval(options = {}) {
  const input = new EventEmitter(), output = new EventEmitter();
  Object.assign(input, { isTTY: true, isRaw: false, paused: true,
    isPaused() { return this.paused; }, pause() { this.paused = true; },
    resume() { this.paused = false; }, setRawMode(value) { this.isRaw = value; } });
  let text = '';
  Object.assign(output, { isTTY: true, write(value) { text += value; } });
  const promise = readOperatorApproval({ input, output, interactive: () => true,
    console: { banner: 'CONTROL', async handle() { return [RECORDED_LINE]; } },
    committed: () => true, timeout: 1000, ...options });
  return { promise, input, output, feed: (value) => input.emit('data', Buffer.from(value)), text: () => text };
}

test.describe('offline paired phase evidence', () => {
  const HOST = ['launch', 'ack', 'confirm', 'stop', 'restart', 'cleanup'];
  const scope = 'synthetic-contained-restart';
  function trial(trialId = 'trial-1', condition = 'idle', value = 1, changes = {}) {
    return { trialId, condition, sha: 'a'.repeat(40), dataset: 'b'.repeat(64), environment: 'c'.repeat(64), scope,
      report: { strictState: 'unverified', status: 'diagnostic', scope,
        hostMs: Object.fromEntries(HOST.map(phase => [phase, value])), promptMs: value * 10, restartPromptMs: value * 2 }, ...changes };
  }
  const manifest = trials => ({ schemaVersion: 1, trials });
  const paired = n => manifest(Array.from({ length: n }, (_, i) => [trial(`t${i}`, 'idle', i + 1), trial(`t${i}`, 'cpu-load', i + 3)]).flat());

  function selectedFixture(t) {
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'skel-phase-inputs-'));
    t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
    const {sha,scope,dataset,environment}=trial();
    const selection={schemaVersion:1,sha,scope,dataset,environment,trials:[]};
    function add(trialId,condition,changes={}) {
      const {lines,result}=trialFixture();
      const entry={trialId,condition,markers:`${trialId}-${condition}.jsonl`,result:`${trialId}-${condition}.json`};
      fs.writeFileSync(path.join(directory,entry.markers),changes.log??lines.join(''));
      fs.writeFileSync(path.join(directory,entry.result),changes.rawResult??JSON.stringify({...result,...changes.result}));
      selection.trials.push(entry);
      return entry;
    }
    return {directory,selection,add};
  }

  test('selected Windows share spellings, canonical shares and junctions refuse before any target lookup',async t=>{
    const {reportPhaseInputs}=await import('./live/strict-phase-inputs.mjs');
    const descriptor=Object.getOwnPropertyDescriptor(process,'platform');
    Object.defineProperty(process,'platform',{configurable:true,value:'win32'});
    t.after(()=>Object.defineProperty(process,'platform',descriptor));
    const {sha,scope,dataset,environment}=trial();
    const entry={trialId:'local',condition:'idle',markers:'markers.jsonl',result:'result.json'};
    const selection={schemaVersion:1,sha,scope,dataset,environment,trials:[entry]};
    const resolve=t.mock.method(fs,'realpathSync',()=>{throw Error('unexpected share lookup');});
    const stat=t.mock.method(fs,'statSync',()=>{throw Error('unexpected target lookup');});
    const lstat=t.mock.method(fs,'lstatSync',p=>({isSymbolicLink:()=>p==='C:\\private\\junction'}));
    for(const spelling of ['//private-secret-host/share/markers','/\\private-secret-host/share/markers',
      '\\/private-secret-host/share/markers','\\\\private-secret-host/share/markers','//?/C:/markers','\\\\.\\pipe\\markers']) {
      entry.markers=spelling;
      assert.throws(()=>reportPhaseInputs(selection,{directory:'C:\\private'}),/^Error: invalid-input$/);
    }
    assert.equal(lstat.mock.callCount(),0);
    entry.markers='markers.jsonl';
    assert.throws(()=>reportPhaseInputs(selection,{directory:'//private-secret-host/share'}),/^Error: invalid-input$/);
    assert.equal(resolve.mock.callCount(),0);
    entry.markers='C:\\private\\junction\\markers.jsonl';
    assert.throws(()=>reportPhaseInputs(selection,{directory:'C:\\private'}),/^Error: invalid-input$/);
    assert.ok(lstat.mock.calls.some(call=>call.arguments[0]==='C:\\private\\junction'));
    assert.equal(resolve.mock.callCount(),0,'junctions are refused by lstat, not resolved');
    entry.markers='C:\\private\\markers.jsonl';
    resolve.mock.mockImplementation(()=>'\\\\private-secret-host\\share\\markers.jsonl');
    assert.throws(()=>reportPhaseInputs(selection,{directory:'C:\\private'}),/^Error: invalid-input$/);
    assert.equal(resolve.mock.callCount(),1);
    assert.equal(stat.mock.callCount(),0,'a canonical share is rejected before stat');
  });
  test('selected private files use the existing phase reader and paired statistics without changing data',async t=>{
    const {reportPhaseInputs}=await import('./live/strict-phase-inputs.mjs');
    const {directory,selection,add}=selectedFixture(t);
    add('private-trial','idle');add('private-trial','cpu-load');
    fs.copyFileSync(path.join(directory,selection.trials[0].markers),path.join(directory,selection.trials[1].markers));
    const originals=selection.trials.map(entry=>fs.readFileSync(path.join(directory,entry.markers),'utf8'));
    const {lines,result}=trialFixture();
    const expected=reportPairedTrials(manifest(selection.trials.map(entry=>trial(entry.trialId,entry.condition,1,
      {report:reportTrial(lines.join(''),result)}))));
    assert.deepEqual(reportPhaseInputs(selection,{directory}),expected);
    // Identical independently selected content is allowed; only file identity
    // is deduplicated, not the bytes of these deterministic fixture copies.
    for(const [i,entry] of selection.trials.entries())assert.equal(fs.readFileSync(path.join(directory,entry.markers),'utf8'),originals[i]);
  });

  test('selected missing-marker failures remain visible while malformed, absent and oversized evidence has no timings',async t=>{
    const {reportPhaseInputs}=await import('./live/strict-phase-inputs.mjs');
    const {directory,selection,add}=selectedFixture(t);
    const timeout=add('timeout','idle',{result:{ok:false,code:'real-seat-timeout'}});
    fs.unlinkSync(path.join(directory,timeout.markers));add('timeout','cpu-load');
    const refused=add('refused','cpu-load',{result:{ok:false,code:'protected-operator-approval-refused'}});
    fs.unlinkSync(path.join(directory,refused.markers));
    add('json','idle',{rawResult:'private malformed result'});
    add('markers','idle',{log:'private malformed markers\n'});
    const absent=add('absent','idle');fs.unlinkSync(path.join(directory,absent.result));
    const oversized=add('large','cpu-load',{log:'x'.repeat(65537)});
    const open=t.mock.method(fs,'openSync');
    const result=reportPhaseInputs(selection,{directory});
    assert.equal(result.counts.byCondition.idle.statuses.timeout,1);
    assert.equal(result.counts.byCondition['cpu-load'].statuses.refused,1);
    assert.equal(result.counts.byCondition.idle.statuses['invalid-input'],2);
    assert.equal(result.counts.byCondition.idle.statuses['invalid-markers'],1);
    assert.equal(result.counts.byCondition['cpu-load'].statuses['invalid-input'],1);
    assert.equal(result.counts.healthyPairs,0);
    assert.equal(result.groups.length,1);
    assert.equal(result.groups[0].counts.excludedPairs,1);
    assert.equal(Object.hasOwn(result.groups[0],'hostMs'),false);
    assert.ok(!open.mock.calls.some(call=>call.arguments[0]===path.join(directory,oversized.markers)));
  });

  test('damaged files and wrong scopes exclude only their own pairs and preserve known outcomes', async t => {
    const { reportPhaseInputs } = await import('./live/strict-phase-inputs.mjs');
    const { directory, selection, add } = selectedFixture(t);
    const timeout = { ok: false, code: 'real-seat-timeout' };
    const wrongScope = { scope: 'interactive-cli-local-fixture', code: 'real-seat-interactive-restart-passed' };
    for (const [id, changes] of [
      ['healthy', {}],
      ['other-scope', { result: wrongScope }],
      ['large-result', { rawResult: JSON.stringify({ ...trialFixture().result, padding: ' '.repeat(65536) }) }],
      ['large-markers', { log: 'x'.repeat(65537), result: timeout }],
      ['bad-utf8', { log: Buffer.from([0xff]), result: timeout }],
    ]) {
      add(id, 'idle');
      add(id, 'cpu-load', changes);
    }
    const { counts, groups } = reportPhaseInputs(selection, { directory });
    assert.equal(counts.matchedPairs, 5);
    assert.equal(counts.healthyPairs, 1);
    assert.equal(counts.excludedPairs, 4);
    assert.equal(groups[0].matchedHealthyTrials, 1);
    const excluded = groups[0].counts.excludedByCondition;
    assert.equal(excluded.idle.statuses.diagnostic, 4);
    const load = excluded['cpu-load'];
    assert.equal(load.statuses['invalid-result'], 1);
    assert.equal(load.statuses['invalid-input'], 1);
    assert.equal(load.statuses.timeout, 2);
    assert.deepEqual(load.aborts, {});
    assert.deepEqual(load.unpaired, {});
  });

  test('selected evidence cannot be reused across paths or file roles',async t=>{
    const {reportPhaseInputs}=await import('./live/strict-phase-inputs.mjs');
    const {directory,selection,add}=selectedFixture(t);
    const idle=add('same','idle'),load=add('same','cpu-load'),original=load.markers;
    load.markers=`unused/../${idle.markers}`;
    assert.throws(()=>reportPhaseInputs(selection,{directory}),/^Error: invalid-input$/);

    load.markers=idle.result;
    assert.throws(()=>reportPhaseInputs(selection,{directory}),/^Error: invalid-input$/);
    load.markers=original;
    assert.equal(reportPhaseInputs(selection,{directory}).counts.healthyPairs,1);
    selection.trials.push({...load});
    assert.throws(()=>reportPhaseInputs(selection,{directory}),/^Error: invalid-input$/);
  });

  test('selected CLI prints only the sanitized summary or fixed errors, without paths, IDs or raw contents',t=>{
    const {directory,selection,add}=selectedFixture(t);
    add('private-secret-id','idle',{result:{private:'private-secret-content'}});
    add('private-secret-id','cpu-load');
    const input=path.join(directory,'private-secret-selection.json');
    const cli=fileURLToPath(new URL('./live/strict-phase-inputs.mjs',import.meta.url));
    const run=args=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:3000});
    fs.writeFileSync(input,JSON.stringify(selection));
    let child=run([input]);
    assert.equal(child.status,0);assert.equal(child.stderr,'');
    assert.equal(JSON.parse(child.stdout).counts.healthyPairs,1);
    assert.ok(!child.stdout.includes('private-secret'));
    const bad=[{...selection,trials:[]},{...selection,trials:Array(2001).fill(selection.trials[0])},
      {...selection,description:'private-secret-description'},
      {...selection,sha:'bad'}, {...selection,trials:[...selection.trials,{...selection.trials[0]}]},
      {...selection,trials:selection.trials.map(entry=>({...entry,markers:selection.trials[0].markers}))}];
    if(process.platform==='win32')bad.push({...selection,trials:selection.trials.map(entry=>({...entry,markers:'//private-secret-host/share/markers'}))});
    for(const value of bad) {
      fs.writeFileSync(input,JSON.stringify(value));child=run([input]);
      assert.equal(child.status,2);assert.equal(child.stderr,'');assert.deepEqual(JSON.parse(child.stdout),{strictState:'unverified',status:'invalid-input'});
    }
    for(const args of [[],[input,'private-secret-extra'],[path.join(directory,'private-secret-missing')]]) {
      child=run(args);assert.equal(child.status,2);assert.equal(child.stderr,'');
      assert.deepEqual(JSON.parse(child.stdout),{strictState:'unverified',status:'invalid-input'});
    }
  });

  test('selected FIFO, hardlink and symlink aliases refuse without blocking or producing healthy samples',{skip:process.platform!=='linux'},async t=>{
    const {reportPhaseInputs}=await import('./live/strict-phase-inputs.mjs');
    const {directory,selection,add}=selectedFixture(t);
    const idle=add('same','idle'),load=add('same','cpu-load');
    const link=path.join(directory,'hard-link.jsonl');fs.linkSync(path.join(directory,idle.markers),link);
    load.markers=path.basename(link);
    assert.throws(()=>reportPhaseInputs(selection,{directory}),/^Error: invalid-input$/);
    const alias=path.join(directory,'alias.jsonl');fs.symlinkSync(path.join(directory,idle.markers),alias);
    load.markers=path.basename(alias);
    assert.throws(()=>reportPhaseInputs(selection,{directory}),/^Error: invalid-input$/);
    const fifo=path.join(directory,'pipe.jsonl');
    assert.equal(spawnSync('/usr/bin/mkfifo',[fifo],{timeout:1000}).status,0);
    load.markers=path.basename(fifo);
    const input=path.join(directory,'selected.json');fs.writeFileSync(input,JSON.stringify(selection));
    const cli=fileURLToPath(new URL('./live/strict-phase-inputs.mjs',import.meta.url));
    const child=spawnSync(process.execPath,[cli,input],{encoding:'utf8',timeout:3000});
    assert.ifError(child.error);assert.equal(child.status,0);
    assert.equal(JSON.parse(child.stdout).counts.healthyPairs,0);
    assert.equal(JSON.parse(child.stdout).counts.byCondition['cpu-load'].statuses['invalid-input'],1);
  });
  test('generated healthy marker reports survive JSON round-trip into paired aggregation', () => {
    for (const interactive of [false, true]) {
      const fixtureScope = interactive ? 'interactive-cli-local-fixture' : scope;
      function generatedReport(multiplier) {
        const { lines, result } = trialFixture(interactive);
        const log = lines.join('').replace(/"t":(\d+)/g,
          (_, timestamp) => `"t":${BigInt(timestamp) * BigInt(multiplier)}`);
        return reportTrial(log, result);
      }
      const expected = generatedReport(1);
      const input = manifest(['idle', 'cpu-load'].map((condition, i) => trial('generated', condition, 1,
        { scope: fixtureScope, report: generatedReport(i + 1) })));
      const result = reportPairedTrials(JSON.parse(JSON.stringify(input)));
      assert.equal(result.counts.healthyPairs, 1);
      for (const phase of HOST) {
        assert.equal(result.groups[0].hostMs[phase].idle.median, expected.hostMs[phase]);
        assert.equal(result.groups[0].hostMs[phase].deltaCpuLoadMinusIdle.median, expected.hostMs[phase]);
      }
      assert.equal(result.groups[0].operatorWaitMs.total.idle.median, expected.promptMs);
      assert.equal(result.groups[0].operatorWaitMs.insideRestart.idle.median, expected.restartPromptMs);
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
    assert.equal(result.groups.length, 1);
    const group = result.groups[0];
    assert.equal(group.counts.matchedPairs, outcomes.length);
    assert.equal(group.counts.excludedPairs, outcomes.length);
    assert.equal(group.matchedHealthyTrials, 0);
    assert.equal(Object.hasOwn(group, 'hostMs'), false);
    assert.equal(Object.hasOwn(group, 'operatorWaitMs'), false);
    for (const [, status] of outcomes) {
      assert.equal(result.counts.byCondition.idle.statuses[status], 1);
      assert.equal(group.counts.excludedByCondition.idle.statuses[status], 1);
    }
    assert.equal(group.counts.excludedByCondition['cpu-load'].statuses.diagnostic, outcomes.length);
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

  test('matched context counts isolate exclusions and sum repeated aborts without mismatch groups', () => {
    const input = paired(1);
    input.trials.push(trial('failed', 'idle', 1, { report: { strictState: 'unverified', status: 'timeout' } }), trial('failed', 'cpu-load'));
    for (const [i, n] of [2, 3].entries()) {
      input.trials.push(trial(`other-${i}`, 'idle', 1, { environment: 'e'.repeat(64),
        report: { strictState: 'unverified', status: 'timeout', aborts: { ack: { failed: n } }, unpaired: { cleanup: n } } }),
      trial(`other-${i}`, 'cpu-load', 1, { environment: 'e'.repeat(64),
        report: { strictState: 'unverified', status: 'refused', aborts: { prompt: { refused: n } } } }));
    }
    input.trials.push(trial('mismatch'), trial('mismatch', 'cpu-load', 1, { dataset: 'd'.repeat(64) }),
      trial('missing', 'idle', 1, { environment: 'f'.repeat(64) }));
    const result = reportPairedTrials(input);
    assert.equal(result.counts.matchedPairs, 4);
    assert.equal(result.counts.excludedPairs, 3);
    assert.equal(result.counts.healthyPairs, 1);
    assert.equal(result.counts.metadataMismatchPairs, 1);
    assert.equal(result.counts.unpairedTrials, 1);
    assert.equal(result.groups.length, 2);
    const healthy = result.groups.find(group => group.environment === 'c'.repeat(64));
    assert.equal(healthy.counts.matchedPairs, 2);
    assert.equal(healthy.counts.excludedPairs, 1);
    assert.equal(healthy.hostMs.launch.idle.n, 1);
    assert.equal(healthy.counts.excludedByCondition.idle.statuses.timeout, 1);
    assert.equal(healthy.counts.excludedByCondition['cpu-load'].statuses.diagnostic, 1);
    const excluded = result.groups.find(group => group.environment === 'e'.repeat(64));
    assert.equal(excluded.counts.matchedPairs, 2);
    assert.equal(excluded.counts.excludedPairs, 2);
    assert.equal(excluded.counts.excludedByCondition.idle.statuses.timeout, 2);
    assert.equal(excluded.counts.excludedByCondition['cpu-load'].statuses.refused, 2);
    assert.deepEqual(excluded.counts.excludedByCondition.idle.aborts, { ack: { failed: 5 } });
    assert.deepEqual(excluded.counts.excludedByCondition.idle.unpaired, { cleanup: 5 });
    assert.deepEqual(excluded.counts.excludedByCondition['cpu-load'].aborts, { prompt: { refused: 5 } });
    assert.deepEqual(result.counts.byCondition.idle.aborts, { ack: { failed: 5 } });
    assert.equal(excluded.matchedHealthyTrials, 0);
    assert.equal(Object.hasOwn(excluded, 'hostMs'), false);
    assert.equal(Object.hasOwn(excluded, 'operatorWaitMs'), false);
  });

  test('skewed samples use the median and anti-correlated samples retain per-pair deltas', () => {
    const idle = [1, 10, 100], load = [30, 100, 2];
    const input = manifest(idle.flatMap((value, i) => [trial(`skew-${i}`, 'idle', value), trial(`skew-${i}`, 'cpu-load', load[i])]));
    const metric = reportPairedTrials(input).groups[0].hostMs.launch;
    assert.deepEqual(metric.idle, { n: 3, median: 10, max: 100 });
    assert.deepEqual(metric.cpuLoad, { n: 3, median: 30, max: 100 });
    assert.deepEqual(metric.deltaCpuLoadMinusIdle, { n: 3, median: 29, max: 90 });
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
    for (const trialId of ['', 'with space', 'x'.repeat(81)]) bad.push(manifest([trial(trialId)]));
    bad.push(manifest([trial('uppercase', 'idle', 1, { sha: 'A'.repeat(40) })]));
    const negative = trial(); negative.report.hostMs.launch = -0.5; bad.push(manifest([negative]));
    const scopeMismatch = trial(); scopeMismatch.report.scope = 'interactive-cli-local-fixture'; bad.push(manifest([scopeMismatch]));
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
});

test('a sink writes one fixed-field JSON line per marker and ignores anything else', () => {
  const lines = [];
  const sink = createPhaseSink({ write: (l) => lines.push(l), clock: () => 123456789012345678n, wall: () => '2026-12-12T01:02:03.004Z' });
  sink.mark('ack', 'start');
  sink.mark('approve M3P8-4TWZ', 'start');
  sink.mark('ack', 'middle');
  sink.mark('prompt', 'end');
  assert.deepEqual(lines, [
    '{"phase":"ack","mark":"start","t":123456789012345678,"wall":"2026-12-12T01:02:03.004Z"}\n',
    '{"phase":"prompt","mark":"end","t":123456789012345678,"wall":"2026-12-12T01:02:03.004Z"}\n',
  ]);
});

test('off by default: no marker is written and the approval output is unchanged', async (t) => {
  configurePhaseLog(null);
  assert.equal(phaseLogActive(), false);
  const writes = t.mock.method(fs, 'writeSync');
  const on = approval();
  on.feed('approve M3P8-4TWZ\r');
  assert.equal(await on.promise, true);
  phaseMark('cleanup', 'start');
  await markedPrompt(async () => true);
  assert.equal(writes.mock.callCount(), 0);
  const marked = recording(t);
  const again = approval();
  again.feed('approve M3P8-4TWZ\r');
  assert.equal(await again.promise, true);
  assert.equal(again.text(), on.text(), 'markers never reach the terminal');
  assert.ok(marked.lines.length > 0);
});

test('the approval prompt marks prompt open and close, then the acknowledgment', async (t) => {
  const marked = recording(t);
  const f = approval();
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, true);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:end', 'confirm:start', 'confirm:end']);
  for (const line of marked.lines) assert.match(line.trimEnd(), LINE);
  assert.ok(!marked.lines.join('').includes('M3P8'), 'no code in the log');
});

test('a refused approval closes the prompt and starts no acknowledgment', async (t) => {
  const marked = recording(t);
  const f = approval();
  f.feed('status\r');
  assert.equal(await f.promise, false);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:abort:refused']);
});

test('markedPrompt closes the prompt even when the confirmation throws', async (t) => {
  const marked = recording(t);
  await assert.rejects(markedPrompt(async () => { throw new Error('refused'); }));
  assert.equal(await markedPrompt(async () => true), true);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:abort:failed', 'prompt:start', 'prompt:end']);
});

test('restart starts at the first-worker stop and ends when the new worker runs', { timeout: 3000 }, async (t) => {
  const marked = recording(t);
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stdio = [child.stdin, child.stdout, null];
  const output = [];
  let acked;
  const marksAtAck = [];
  child.stdin.on('data', () => { marksAtAck.push(marked.marks().join(' ')); acked?.(); });
  const run = runNamespace({
    scratch: '/fixture', review: { binding: {} }, output: { write(text) { output.push(text); } }, client: null,
    control: { signal: new AbortController().signal, windowCurrent: () => true,
      confirmRestart: async () => {}, confirmRetained: async () => {} },
  }, () => child);
  for (const step of ['1', 'R', '2']) {
    const ack = new Promise((resolve) => { acked = resolve; });
    child.stdout.write(step);
    await ack;
  }
  child.stdout.end();
  child.emit('exit', 0);
  child.emit('close', 0);
  await run;
  assert.deepEqual(marked.marks(), ['stop:start', 'stop:end', 'restart:start', 'restart:end']);
  // stop opens before the answer to "1" that releases the driver's graceful stop.
  assert.deepEqual(marksAtAck, ['stop:start', 'stop:start stop:end restart:start', 'stop:start stop:end restart:start restart:end']);
  const text = output.join('');
  assert.ok(text.indexOf('The first worker stopped') < text.indexOf('A new contained worker'));
});

test('the environment sink opens an owner-only file, unsets the variable and appends', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-phase-'));
  t.after(() => { configurePhaseLog(null); fs.rmSync(dir, { recursive: true, force: true }); });
  const environment = {};
  assert.equal(openPhaseLogFromEnvironment(environment), null);
  const file = path.join(dir, 'phases.jsonl');
  const set = { [PHASE_LOG_ENV]: file, OTHER: 'kept' };
  const sink = openPhaseLogFromEnvironment(set);
  assert.deepEqual(set, { OTHER: 'kept' }, 'children never inherit the variable');
  configurePhaseLog(sink);
  phaseMark('launch', 'start');
  phaseMark('launch', 'end');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, LINE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const bad of ['relative.jsonl', `${dir}/../x.jsonl`, '/dev/shm/skel-wslg-abcdefgh/p.jsonl', '/tmp/skel-wslg-state-abcdefgh/p.jsonl']) {
    assert.equal(phaseLogPath(bad), null, bad);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: bad }));
  }
  if (process.platform === 'linux') {
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(file, link);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: link }));
    const shared = path.join(dir, 'shared.jsonl');
    fs.writeFileSync(shared, '', { mode: 0o660 });
    fs.chmodSync(shared, 0o660);
    assert.throws(() => openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: shared }));
  }
});

test('the launcher wires launch, cleanup and prompt markers, and observes the listener only when on', () => {
  const source = fs.readFileSync(new URL('./live/strict-real-seat-launcher.mjs', import.meta.url), 'utf8');
  assert.match(source, /method === "GET" && url === "\/api\/view" && status === 200\) \{\s*viewServed = true;\s*phaseEnd\("launch"\);/);
  assert.match(source, /\.\.\.\(phaseLogActive\(\) \? \{ observe \} : \{\}\)/);
  assert.match(source, /requireCode\(seat\.code, "real-seat-preflight-passed"\);\s*phaseStart\("launch"\);/);
  assert.match(source, /phaseAbortOpen\(!failed \? "failed" : signal\.aborted \? "cancelled" : abortReason\(failure\?\.label\)\);\s*phaseMark\("cleanup", "start"\);\s*try \{\s*await listener\.close\(\);/);
  assert.match(source, /confirm: \(prompt, signal = cancelled\.signal\) =>\s*markedPrompt\(\(note\) => confirmAtTerminal\(input, output, prompt, 120_000, signal, note\)\)/);
  assert.match(source, /confirmAgent: \(prompt, signal\) =>\s*markedPrompt\(\(note\) => confirmAtTerminal\(input, output, prompt, 120_000, signal, note\)\)/);
  assert.match(source, /code = "real-seat-evidence-unavailable";\s*\}\s*\/\/[^\n]*\n\s*phaseAbortOpen\(abortReason\(code\)\);/);
  assert.match(source, /configurePhaseLog\(openPhaseLogFromEnvironment\(\)\)/);
});

test('the Python wrapper marks cleanup end only when on, and refuses an unusable path', { skip: process.platform !== 'linux' }, (t) => {
  const entry = fileURLToPath(new URL('./live/strict-real-seat-launcher.py', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-phase-py-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'phases.jsonl');
  const script = `
import json, os, runpy, sys
module = runpy.run_path(sys.argv[1])
out = []
env = {}
out.append(module["open_phase_log"](env))
module["phase_mark"]("cleanup", "end")
out.append(os.path.exists(sys.argv[2]) or module["PHASE_LOG"] != {"path": None, "fd": None})
env = {"SKEL_STRICT_PHASE_LOG": sys.argv[2], "OTHER": "kept"}
out.append(module["open_phase_log"](env))
out.append(sorted(env))
module["phase_mark"]("cleanup", "end", clock=lambda: 42)
module["phase_mark"]("code M3P8", "end")
out.append(open(sys.argv[2]).read())
for bad in ["relative", "/dev/shm/skel-wslg-abcdefgh/p", sys.argv[2] + "/../x"]:
    out.append(module["open_phase_log"]({"SKEL_STRICT_PHASE_LOG": bad}))
print(json.dumps(out))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, entry, file], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const [offOk, createdWhenOff, onOk, keys, contents, ...bad] = JSON.parse(child.stdout);
  assert.equal(offOk, true);
  assert.equal(createdWhenOff, false, 'no file and no marker while off');
  assert.equal(onOk, true);
  assert.deepEqual(keys, ['OTHER']);
  assert.match(contents, /^\{"phase":"cleanup","mark":"end","t":42,"wall":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}\n$/);
  assert.deepEqual(bad, [false, false, false]);
  const source = fs.readFileSync(entry, 'utf8');
  assert.match(source, /phase_mark\("cleanup", "end"\)\n    print\(json\.dumps\(\{/);
  assert.match(source, /if PHASE_LOG\["path"\] is not None:\n(?:\s*#.*\n)?\s*environment\[PHASE_LOG_ENV\] = PHASE_LOG\["path"\]/);
  assert.match(source, /code = run\(sys\.argv\[1:\]\) if open_phase_log\(os\.environ\) else "real-seat-phase-log-invalid"/);
});

// Review of #445: refusals run in a child with a timeout, so a blocking open fails the test instead of hanging it.
const PY_ENTRY = fileURLToPath(new URL('./live/strict-real-seat-launcher.py', import.meta.url));
const NODE_SINK = new URL('./live/strict-phase-log.mjs', import.meta.url).href;

/** Unusable phase-log paths, each one existing on disk so only the check under test can refuse it. */
function refusalCases(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-phase-refuse-'));
  // A real run-directory name, so the refusal can't rest on the directory being absent.
  const runDir = fs.mkdtempSync('/tmp/skel-wslg-state-');
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(runDir, { recursive: true, force: true }); });
  const altRun = fs.mkdtempSync('/var/tmp/skel-wslg-state-');
  t.after(() => fs.rmSync(altRun, { recursive: true, force: true }));
  const altLink = path.join(dir, 'alt-link');
  fs.symlinkSync(altRun, altLink);
  const owned = path.join(dir, 'owned.jsonl');
  fs.writeFileSync(owned, '', { mode: 0o600 });
  const fifo = path.join(dir, 'fifo.jsonl');
  const made = spawnSync('/usr/bin/mkfifo', ['-m', '600', fifo]);
  assert.equal(made.status, 0, 'mkfifo');
  const link = path.join(dir, 'link.jsonl');
  fs.symlinkSync(owned, link);
  const shared = path.join(dir, 'shared.jsonl');
  fs.writeFileSync(shared, '');
  fs.chmodSync(shared, 0o660);
  const viaParent = path.join(dir, 'run-link');
  fs.symlinkSync(runDir, viaParent);
  return {
    owned,
    refused: {
      fifo,
      symlink: link,
      shared,
      runDirectory: path.join(runDir, 'phases.jsonl'),
      symlinkedParent: path.join(viaParent, 'phases.jsonl'),
      alternateDirectory: path.join(altRun, 'phases.jsonl'),
      alternateSymlink: path.join(altLink, 'phases.jsonl'),
    },
  };
}

test('the Node sink refuses a FIFO without blocking, a symlink, a shared file and run directories', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const { owned, refused } = refusalCases(t);
  const script = `
const { openPhaseLogFromEnvironment } = await import(process.argv[1]);
const out = {};
for (const [name, file] of JSON.parse(process.argv[2])) {
  try { out[name] = openPhaseLogFromEnvironment({ SKEL_STRICT_PHASE_LOG: file }) ? 'opened' : 'off'; }
  catch { out[name] = 'refused'; }
}
console.log(JSON.stringify(out));
`;
  const cases = [['owned', owned], ...Object.entries(refused)];
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, NODE_SINK, JSON.stringify(cases)],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const expected = Object.fromEntries(cases.map(([name]) => [name, name === 'owned' ? 'opened' : 'refused']));
  assert.deepEqual(JSON.parse(child.stdout), expected);
  assert.equal(fs.readdirSync(path.dirname(refused.runDirectory)).length, 0, 'nothing created in the run directory');
});

test('the Python wrapper refuses a FIFO without blocking, a symlink, a shared file and run directories', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const { owned, refused } = refusalCases(t);
  const script = `
import json, runpy, sys
module = runpy.run_path(sys.argv[1])
out = {}
for name, file in json.loads(sys.argv[2]):
    module["PHASE_LOG"].update(path=None, fd=None)
    out[name] = "opened" if module["open_phase_log"]({"SKEL_STRICT_PHASE_LOG": file}) else "refused"
    if module["PHASE_LOG"]["fd"] is not None and name != "owned":
        out[name] = "fd-left-open"
print(json.dumps(out))
`;
  const cases = [['owned', owned], ...Object.entries(refused)];
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, JSON.stringify(cases)],
    { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const expected = Object.fromEntries(cases.map(([name]) => [name, name === 'owned' ? 'opened' : 'refused']));
  assert.deepEqual(JSON.parse(child.stdout), expected);
  assert.equal(fs.readdirSync(path.dirname(refused.runDirectory)).length, 0, 'nothing created in the run directory');
});

test('the Python wrapper reports real-seat-phase-log-invalid for a FIFO instead of hanging', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const { refused } = refusalCases(t);
  const script = `
import json, runpy, sys
module = runpy.run_path(sys.argv[1])
env = {"SKEL_STRICT_PHASE_LOG": sys.argv[2]}
print(json.dumps("ran" if module["open_phase_log"](env) else "real-seat-phase-log-invalid"))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, PY_ENTRY, refused.fifo], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(JSON.parse(child.stdout), 'real-seat-phase-log-invalid');
});

test('Node and Python markers interleave on one monotonic clock', { skip: process.platform !== 'linux', timeout: 20000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skel-phase-clock-'));
  t.after(() => { configurePhaseLog(null); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'phases.jsonl');
  configurePhaseLog(openPhaseLogFromEnvironment({ [PHASE_LOG_ENV]: file }));
  const python = () => {
    const child = spawnSync('/usr/bin/python3', ['-I', '-c', `
import runpy, sys
module = runpy.run_path(sys.argv[1])
assert module["open_phase_log"]({"SKEL_STRICT_PHASE_LOG": sys.argv[2]})
module["phase_mark"]("cleanup", "end")
`, PY_ENTRY, file], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
  };
  phaseMark('launch', 'start');
  python();
  phaseMark('cleanup', 'start');
  python();
  phaseMark('launch', 'end');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l.replace(/"t":(\d+)/, '"t":"$1"')));
  assert.deepEqual(lines.map((l) => `${l.phase}:${l.mark}`),
    ['launch:start', 'cleanup:end', 'cleanup:start', 'cleanup:end', 'launch:end']);
  const ts = lines.map((l) => BigInt(l.t));
  for (let i = 1; i < ts.length; i += 1) assert.ok(ts[i] > ts[i - 1], `marker ${i} follows marker ${i - 1} on the shared clock`);
});


// sts-56mm follow-up: visible confirmation, the stop sub-phase and explicit aborts.
test('confirm runs from the commit to the echoed Recorded line, and is separate from ack', async (t) => {
  const marked = recording(t);
  const order = [];
  const f = approval({ console: { banner: 'CONTROL', async handle() { order.push(marked.marks().join(' ')); return [RECORDED_LINE]; } } });
  const write = f.output.write.bind(f.output);
  f.output.write = (value) => { if (value.startsWith('Recorded:')) order.push(marked.marks().join(' ')); write(value); };
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, true);
  assert.deepEqual(order, ['prompt:start prompt:end ack:start',
    'prompt:start prompt:end ack:start ack:end confirm:start']);
  assert.deepEqual(marked.marks().slice(-1), ['confirm:end']);
});

test('without an echo, confirm stays open until the launcher writes "Approval recorded"', async (t) => {
  const marked = recording(t);
  const f = approval({ console: { banner: 'CONTROL', async handle() { return ['Recorded: something else']; } } });
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, true);
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:end', 'confirm:start']);
  phaseEnd('confirm');
  phaseEnd('confirm');
  assert.deepEqual(marked.marks().slice(-1), ['confirm:end'], 'the first end wins');
  assert.equal(marked.marks().filter((m) => m === 'confirm:end').length, 1);
  const source = fs.readFileSync(new URL('./live/strict-real-seat-contained.mjs', import.meta.url), 'utf8');
  assert.match(source, /output\.write\("Approval recorded for the selected capture\.\\n"\);\s*phaseEnd\("confirm"\);/);
  assert.match(source, /if \(step === "1"\) phaseStart\("stop"\);\s*child\.stdin\.write\("y"\);/);
});

test('extra input while a commit is pending leaves the outcome unknown', async (t) => {
  const marked = recording(t);
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  let complete;
  const pending = new Promise((resolve) => { complete = resolve; });
  const f = approval({ console: { banner: 'CONTROL', handle() { started(); return pending; } } });
  f.feed('approve M3P8-4TWZ\r');
  await entered;
  f.feed('x');
  complete([RECORDED_LINE]);
  assert.equal(await f.promise, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!f.text().includes(RECORDED_LINE));
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']);
});

test('a terminal lost during the commit is not an operator refusal', async (t) => {
  const marked = recording(t);
  let present = true, checked = false;
  const f = approval({
    interactive: () => present,
    console: { banner: 'CONTROL', async handle() { present = false; return [RECORDED_LINE]; } },
    committed: () => { checked = true; return true; },
  });
  f.feed('approve M3P8-4TWZ\r');
  assert.equal(await f.promise, false);
  assert.equal(checked, false);
  assert.ok(!f.text().includes(RECORDED_LINE));
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:lost']);
});

test('the approval prompt and ack end with an abort class instead of an unpaired start', async (t) => {
  const cases = [
    ['timeout', (f) => {}, { timeout: 20 }, ['prompt:start', 'prompt:abort:timeout']],
    ['input lost', (f) => f.input.emit('end'), {}, ['prompt:start', 'prompt:abort:lost']],
    ['Ctrl-C', (f) => f.feed('\x03'), {}, ['prompt:start', 'prompt:abort:cancelled']],
    ['signal', (f, c) => c.abort(), {}, ['prompt:start', 'prompt:abort:cancelled']],
    ['refused line', (f) => f.feed('approve nope\r'), {}, ['prompt:start', 'prompt:abort:refused']],
    // The authority answered with a Recorded line but the launcher's check failed: the record changed.
    ['committed by the authority, launcher check failed', (f) => f.feed('approve M3P8-4TWZ\r'), { committed: () => false },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']],
    // The console kept the request: outcome unknown.
    ['not committed, request kept', (f) => f.feed('approve M3P8-4TWZ\r'), { committed: () => false,
      console: { banner: 'CONTROL', kept: () => ({ requestId: 'r' }), async handle() { return ['unknown outcome']; } } },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']],
    // The console settled it without a commit (a mismatch): a refusal.
    ['not committed, settled', (f) => f.feed('approve M3P8-4TWZ\r'), { committed: () => false,
      console: { banner: 'CONTROL', kept: () => null, async handle() { return ['Nothing was recorded.']; } } },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:refused']],
    ['commit throws', (f) => f.feed('approve M3P8-4TWZ\r'),
      { console: { banner: 'CONTROL', async handle() { throw new Error('store failed'); } } },
      ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:failed']],
  ];
  for (const [name, act, options, expected] of cases) {
    const marked = recording(t);
    const controller = new AbortController();
    const f = approval({ signal: controller.signal, ...options });
    act(f, controller);
    assert.equal(await f.promise, false, name);
    assert.deepEqual(marked.marks(), expected, name);
    for (const line of marked.lines) assert.match(line.trimEnd(), LINE, name);
    configurePhaseLog(null);
  }
});

test('yes-prompts end, or abort with the class confirmAtTerminal reports', async (t) => {
  const prompt = async (act, options = {}) => {
    const marked = recording(t);
    const input = new PassThrough(), output = new PassThrough();
    const controller = new AbortController();
    const result = markedPrompt((note) => {
      const pending = confirmAtTerminal(input, output, 'Continue?', options.timeout ?? 1000, controller.signal, note);
      act(input, controller);
      return pending;
    });
    await result;
    const marks = marked.marks();
    configurePhaseLog(null);
    return marks;
  };
  assert.deepEqual(await prompt((input) => input.write('yes\n')), ['prompt:start', 'prompt:end']);
  assert.deepEqual(await prompt((input) => input.write('no\n')), ['prompt:start', 'prompt:abort:refused']);
  assert.deepEqual(await prompt(() => {}, { timeout: 20 }), ['prompt:start', 'prompt:abort:timeout']);
  assert.deepEqual(await prompt((input) => input.emit('end')), ['prompt:start', 'prompt:abort:lost']);
  assert.deepEqual(await prompt((_, controller) => controller.abort()), ['prompt:start', 'prompt:abort:cancelled']);
});

test('a failed run aborts every open span with its class; abort reasons carry no text', (t) => {
  const marked = recording(t);
  phaseStart('launch');
  phaseStart('stop');
  phaseAbortOpen(abortReason('wslg-owned-window-lost'));
  phaseAbortOpen('lost');
  assert.deepEqual(marked.marks(), ['launch:start', 'stop:start', 'launch:abort:lost', 'stop:abort:lost']);
  for (const [code, reason] of [['real-seat-interrupted', 'cancelled'], ['real-seat-timeout', 'timeout'],
    ['protected-control-terminal-lost', 'lost'], ['protected-operator-approval-refused', 'refused'],
    ['protected-operator-approval-outcome-unknown', 'failed'],
    ['discriminating-phrase-mismatch', 'refused'], ['contained-runtime-selection-invalid', 'failed'], [undefined, 'failed']])
    assert.equal(abortReason(code), reason, code);
  phaseStart('ack');
  phaseAbort('ack', 'approve M3P8-4TWZ');
  assert.match(marked.lines.at(-1), /"reason":"failed"/);
  const lines = [];
  const sink = createPhaseSink({ write: (l) => lines.push(l), clock: () => 1n, wall: () => '2026-12-12T00:00:00.000Z' });
  sink.mark('ack', 'abort', 'M3P8-4TWZ');
  sink.mark('ack', 'abort');
  sink.mark('ack', 'end', 'timeout');
  assert.deepEqual(lines, []);
  sink.mark('ack', 'abort', 'timeout');
  assert.deepEqual(lines, ['{"phase":"ack","mark":"abort","reason":"timeout","t":1,"wall":"2026-12-12T00:00:00.000Z"}\n']);
});

test('spans started while the sink is off never write later', (t) => {
  configurePhaseLog(null);
  phaseStart('restart');
  const marked = recording(t);
  phaseEnd('restart');
  phaseAbortOpen('failed');
  assert.deepEqual(marked.lines, []);
});

test('the reader reports confirm and stop, and counts aborts per phase for unsuccessful runs', () => {
  const { lines, result } = trialFixture();
  const at = (phase, mark, reason) => `{"phase":"${phase}","mark":"${mark}",${reason ? `"reason":"${reason}",` : ''}"t":5,"wall":"2026-12-12T00:00:00.000Z"}\n`;
  // The wrapper can finish cleanup after a refusal before the launcher starts.
  assert.deepEqual(countAborts(at('cleanup', 'end')), { aborts: {}, unpaired: {} });
  assert.deepEqual(countAborts(at('cleanup', 'start')), { aborts: {}, unpaired: { cleanup: 1 } });
  const failed = at('prompt', 'start') + at('prompt', 'abort', 'timeout') + at('launch', 'start') + at('launch', 'abort', 'lost')
    + at('ack', 'start') + at('cleanup', 'start') + at('cleanup', 'end');
  assert.deepEqual(countAborts(failed), { aborts: { prompt: { timeout: 1 }, launch: { lost: 1 } }, unpaired: { ack: 1 } });
  assert.deepEqual(reportTrial(failed, { ...result, ok: false, code: 'real-seat-timeout' }),
    { strictState: 'unverified', status: 'timeout', aborts: { prompt: { timeout: 1 }, launch: { lost: 1 } }, unpaired: { ack: 1 } });
  assert.equal(countAborts(failed + '{"phase":"ack","mark":"abort","reason":"secret","t":5,"wall":"x"}\n'), null);
  assert.deepEqual(reportTrial(failed + 'junk\n', { ...result, ok: false, code: 'real-seat-timeout' }),
    { strictState: 'unverified', status: 'timeout' });
  // A successful run must carry confirm and stop; an abort inside it is invalid.
  const log = lines.join('');
  for (const phase of ['confirm', 'stop']) {
    const without = lines.filter((line) => !line.includes(`"${phase}"`)).join('');
    assert.deepEqual(reportTrial(without, result), { strictState: 'unverified', status: 'invalid-markers' }, phase);
  }
  assert.deepEqual(reportTrial(log.replace('"mark":"end"', '"mark":"abort","reason":"timeout"'), result),
    { strictState: 'unverified', status: 'invalid-markers' });
});

// #451 review follow-up.
test('a terminal that ends during the commit aborts ack as lost, never refused', async (t) => {
  const marked = recording(t);
  let release;
  const f = approval({ console: { banner: 'CONTROL', handle: () => new Promise((resolve) => { release = () => resolve([RECORDED_LINE]); }) } });
  f.feed('approve M3P8-4TWZ\r');
  await new Promise((resolve) => setImmediate(resolve));
  f.input.emit('end');
  release();
  assert.equal(await f.promise, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(marked.marks(), ['prompt:start', 'prompt:end', 'ack:start', 'ack:abort:lost']);
});

test('phaseStart writes no duplicate start for an open span', (t) => {
  const marked = recording(t);
  phaseStart('stop');
  phaseStart('stop');
  phaseEnd('stop');
  assert.deepEqual(marked.marks(), ['stop:start', 'stop:end']);
});

test('configurePhaseLog clears open spans', (t) => {
  const marked = recording(t);
  phaseStart('launch');
  configurePhaseLog(createPhaseSink({ write: (line) => marked.lines.push(line), clock: () => 9n, wall: () => '2026-12-12T00:00:00.000Z' }));
  phaseEnd('launch');
  phaseAbortOpen('failed');
  assert.deepEqual(marked.marks(), ['launch:start']);
});

test('attestation refusals abort as refused', () => {
  for (const code of ['windows-capture-not-excluded', 'operator-initiation-not-attested', 'terminal-broadcast-unconfirmed'])
    assert.equal(abortReason(code), 'refused', code);
});
