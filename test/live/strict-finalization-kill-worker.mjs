// Finalization host worker for strict-finalization-kill-probe.py.
//   DIRECTORY run POINT       runs every step, and stops for good at POINT ("none" finishes)
//   DIRECTORY continue OP...  a fresh host: does only the named operations, with the kept intent
import fs from 'node:fs';
import path from 'node:path';
import { openCaptureStore } from '../../lib/strict-capture-store.mjs';
import { prepareDurableHistory } from '../../lib/strict-directories.mjs';
import { STRICT_ENUMERATION_POLICY_IDENTITY as coveragePolicyVersion } from '../../lib/strict-enumeration.mjs';
import { openStrictHostFinalization } from '../../lib/strict-host-finalization.mjs';
import { createStrictOutputManifest } from '../../lib/strict-output-manifest.mjs';
import { createStrictOutputStore } from '../../lib/strict-output-store.mjs';
import { enrollStrictProtectedPublicationStore, openStrictProtectedPublicationStore } from '../../lib/strict-protected-publication.mjs';
import { deriveRoundHistoryFromAuthority } from '../../lib/strict-round-history.mjs';

const [directory, mode, ...names] = process.argv.slice(2);
const at = (...parts) => path.join(directory, ...parts);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function reached(point) {
  if (mode !== 'run' || names[0] !== point) return;
  fs.writeSync(1, point + '\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000); // The probe kills this process here.
  process.exit(9);
}

// Points inside a store write, and the locks that refused, are seen by wrapping this process's own fs calls.
const { renameSync, mkdirSync } = fs;
const POINTS = { 'current.json': [null, 'pointer-replaced'], 'human-authority.json': ['authority-before-rename', 'authority-after-rename'] };
fs.renameSync = (from, to) => {
  const [before, after] = POINTS[path.basename(to)] ?? [];
  if (before) reached(before);
  renameSync(from, to);
  if (after) reached(after);
};
let heldLocks = new Set();
fs.mkdirSync = (target, ...options) => {
  try { return mkdirSync(target, ...options); }
  catch (error) { if (error.code === 'EEXIST' && target.endsWith('-lock')) heldLocks.add(path.basename(target)); throw error; }
};

const paths = prepareDurableHistory(at('history'));
const { context, authority } = read(path.join(paths.authority, 'human-authority.json')), { state } = authority;
const [receipt] = read(at('stop-evidence', 'stop-evidence.json')).receipts;
const host = openStrictHostFinalization({ authorityDirectory: paths.authority, captureDirectory: paths.captures, stopDirectory: at('stop-evidence'),
  context: { ...context, reviewRoundId: state.reviewRoundId }, generationSequence: receipt.generationSequence,
  captureChain: [state.approvedCaptureVersion, receipt.finalCaptureVersion], fills: [{ path: 'plan.js', fenceId: '1' }], coveragePolicyVersion });
const publicationOptions = { projectId: context.projectId, outputDirectory: at('managed-outputs'),
  lookupEnrollment: () => ({ authorityDirectory: paths.authority, captureDirectory: paths.captures }) };

if (mode === 'run') {
  const requestId = 'fixture-finalize', final = openCaptureStore(paths.captures).get(receipt.finalCaptureVersion);
  const intent = { requestId, sessionId: context.sessionId, reviewRoundId: state.reviewRoundId, approvedVersion: state.approvedVersion,
    approvedCaptureVersion: state.approvedCaptureVersion, finalCaptureVersion: receipt.finalCaptureVersion, coveragePolicyVersion,
    completionEvidenceVersion: host.completion(requestId).completionEvidenceVersion,
    roundHistoryVersion: deriveRoundHistoryFromAuthority(authority, context).roundHistoryVersion, previous: null,
    next: { projectId: context.projectId, publicationId: 'fixture-output', sequence: 1,
      outputVersion: createStrictOutputManifest(final, coveragePolicyVersion).outputVersion } };
  fs.writeFileSync(at('intent.json'), JSON.stringify(intent), { mode: 0o600, flag: 'wx' });
  createStrictOutputStore(at('managed-outputs')).put(final, coveragePolicyVersion);
  const publication = enrollStrictProtectedPublicationStore(at('managed-publication'), publicationOptions);
  reached('output-installed');
  if (host.record(intent) !== true) throw Error('final output refused');
  reached('authority-recorded');
  if (publication.begin(intent).kind !== 'pending') throw Error('publication refused');
  reached('intent-pending');
  if (publication.recover().kind !== 'selection') throw Error('selection refused');
  reached('completion-stored');
  fs.writeSync(1, 'finished\n');
} else {
  const intent = read(at('intent.json'));
  const publication = () => openStrictProtectedPublicationStore(at('managed-publication'), publicationOptions);
  const operations = { record: () => host.record(intent) ? 'recorded' : 'refused', begin: () => publication().begin(intent).kind,
    resolve: () => publication().resolve(), recover: () => publication().recover() };
  const results = names.map(name => {
    heldLocks = new Set();
    let answer;
    try { answer = operations[name](); } catch { answer = 'threw'; }
    if (answer?.kind) answer = answer.kind === 'selection' ? answer.current && `selected ${answer.current.sequence}` : answer.kind;
    return [answer, ...heldLocks];
  });
  fs.writeSync(1, JSON.stringify(results) + '\n');
}
