// Reopens one finished chained run from its stores, in a fresh process, and
// prints what they say. Read-only. Used by strict-chained-run-probe.py.
import fs from 'node:fs';
import path from 'node:path';
import { openCaptureStore } from '../../lib/strict-capture-store.mjs';
import { prepareDurableHistory } from '../../lib/strict-directories.mjs';
import { STRICT_ENUMERATION_POLICY_IDENTITY } from '../../lib/strict-enumeration.mjs';
import { openStrictHostFinalization } from '../../lib/strict-host-finalization.mjs';
import { openStrictProtectedPublicationStore } from '../../lib/strict-protected-publication.mjs';

const directory = process.argv[2];
const read = (...parts) => JSON.parse(fs.readFileSync(path.join(directory, ...parts), 'utf8'));
const paths = prepareDurableHistory(path.join(directory, 'history'));
const { context, current, authority: { state, journal } } = read('history', 'authority', 'human-authority.json');
const stop = read('stop-evidence', 'stop-evidence.json');
const [receipt] = stop.receipts;
const stopContext = { ...context, reviewRoundId: state.reviewRoundId };
const texts = version => Object.fromEntries(openCaptureStore(paths.captures).get(version).files.map(file => [file.path, [file.text, file.unixMode]]));

let completion = null, refusal = null;
try {
  completion = openStrictHostFinalization({ authorityDirectory: paths.authority, captureDirectory: paths.captures,
    stopDirectory: path.join(directory, 'stop-evidence'), context: stopContext, generationSequence: receipt.generationSequence,
    captureChain: [state.approvedCaptureVersion, receipt.finalCaptureVersion], fills: [{ path: 'plan.js', fenceId: '1' }],
    coveragePolicyVersion: STRICT_ENUMERATION_POLICY_IDENTITY }).completion('fixture-finalize').completionEvidenceVersion;
} catch (error) { refusal = error.code ?? 'unknown'; }

const outputs = path.join(directory, 'managed-outputs'), publication = path.join(directory, 'managed-publication');
let published = null;
if (fs.existsSync(publication)) {
  const { current: selected } = openStrictProtectedPublicationStore(publication, { projectId: context.projectId, outputDirectory: outputs,
    lookupEnrollment: () => ({ authorityDirectory: paths.authority, captureDirectory: paths.captures }) }).resolve();
  const root = path.join(outputs, selected.outputVersion);
  published = { ...selected, files: Object.fromEntries(fs.readdirSync(root).map(name => [name,
    [fs.readFileSync(path.join(root, name), 'utf8'), fs.statSync(path.join(root, name)).mode & 0o7777]])) };
}
process.stdout.write(JSON.stringify({
  approvals: journal.filter(entry => entry.result.kind === 'committed' && entry.result.action === 'approve').length,
  approvedCaptureVersion: state.approvedCaptureVersion, approved: texts(state.approvedCaptureVersion), admissions: current.admissions,
  activeGeneration: stop.activeGeneration, receipts: stop.receipts.length, stopKind: receipt.stopKind, pidNs: receipt.pidNs,
  members: receipt.members.map(member => member.role), wrapperExit: receipt.wrapperExit,
  finalCaptureVersion: receipt.finalCaptureVersion, final: texts(receipt.finalCaptureVersion),
  completion, refusal, outputsExist: fs.existsSync(outputs), published }) + '\n');
