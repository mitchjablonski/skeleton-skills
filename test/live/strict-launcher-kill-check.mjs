// What a fresh host finds after strict-launcher-kill-probe.py killed the launcher.
// It reads the session, then tries to continue on a disposable copy of it.
import fs from 'node:fs';
import path from 'node:path';
import { captureStrictManifest } from '../../lib/strict-capture.mjs';
import { openCaptureStore } from '../../lib/strict-capture-store.mjs';
import { prepareDurableHistory } from '../../lib/strict-directories.mjs';
import { enumerateStrictManifest, STRICT_ENUMERATION_POLICY_IDENTITY } from '../../lib/strict-enumeration.mjs';
import { openStrictHostFinalization } from '../../lib/strict-host-finalization.mjs';
import { openStrictStopReceiptStore } from '../../lib/strict-stop-receipt-store.mjs';

const [directory, copy] = process.argv.slice(2);
const read = (...parts) => JSON.parse(fs.readFileSync(path.join(directory, ...parts), 'utf8'));
const code = action => { try { action(); return null; } catch (error) { return error.code ?? 'unknown'; } };
const { context, current, authority: { state, journal } } = read('history', 'authority', 'human-authority.json');
const stop = read('stop-evidence', 'stop-evidence.json');
const names = fs.readdirSync(directory, { recursive: true });
const captures = fs.readdirSync(path.join(directory, 'history', 'captures')).map(name => name.match(/^([a-f0-9]{64})\.json$/)[1]);
const found = {
  approvals: journal.filter(entry => entry.result.kind === 'committed').length, phase: state.phase,
  approvedCaptureVersion: state.approvedCaptureVersion, admissions: current.admissions,
  activeGeneration: stop.activeGeneration, receipts: stop.receipts.length, retired: stop.retiredGenerations.length,
  otherCaptures: captures.filter(version => version !== state.approvedCaptureVersion),
  requestRetained: names.includes('stop-evidence-1.request'),
  locks: names.filter(name => /lock$/.test(name)), published: names.filter(name => name.startsWith('managed-')),
};

// Even a host that wrongly captured the leftover stage could not finalize it without a receipt.
fs.cpSync(directory, copy, { recursive: true });
const paths = prepareDurableHistory(path.join(copy, 'history'));
const stage = fs.openSync(path.join(copy, 'stage-first'), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
const { captureVersion } = openCaptureStore(paths.captures).put(captureStrictManifest(stage, enumerateStrictManifest(stage).manifest));
const stopContext = { ...context, reviewRoundId: state.reviewRoundId }, stopDirectory = path.join(copy, 'stop-evidence');
const finalization = code(() => openStrictHostFinalization({ authorityDirectory: paths.authority, captureDirectory: paths.captures,
  stopDirectory, context: stopContext, generationSequence: 1, captureChain: [state.approvedCaptureVersion, captureVersion],
  fills: [{ path: 'plan.js', fenceId: '1' }], coveragePolicyVersion: STRICT_ENUMERATION_POLICY_IDENTITY }).completion('fixture-finalize'));
const nextGeneration = code(() => openStrictStopReceiptStore(stopDirectory, stopContext).registerGeneration(2));
const [receipt] = stop.receipts;
process.stdout.write(JSON.stringify({ ...found, stageCaptureVersion: captureVersion, finalization, nextGeneration,
  receipt: receipt && { finalCaptureVersion: receipt.finalCaptureVersion, stopEvidenceVersion: receipt.stopEvidenceVersion,
    generationSequence: receipt.generationSequence } }) + '\n');
