// Host side of strict-live-recapture-probe.py: answers one JSON request per line.
// With a stage descriptor it binds the stage before the generation starts.
// Without one it can only use the stores, like a host that restarted.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createAuthorityStore, openAuthorityStore } from '../../lib/strict-authority-store.mjs';
import { captureStrictManifest } from '../../lib/strict-capture.mjs';
import { createCaptureStore, openCaptureStore } from '../../lib/strict-capture-store.mjs';
import { enumerateStrictManifest } from '../../lib/strict-enumeration.mjs';
import { createRecaptureCoordinator } from '../../lib/strict-recapture-coordinator.mjs';
import { createStrictStopReceiptStore } from '../../lib/strict-stop-receipt-store.mjs';
import { bindStage, recaptureAfterStop, stageHolders } from '../fixtures/strict-recapture-after-stop.mjs';

const [directory, sessionId, stageFd] = process.argv.slice(2);
const [authority, captures, stopDirectory] = ['authority', 'captures', 'stop'].map(name => path.join(directory, name));
const context = { projectId: 'live-recapture', sessionId, reviewRoundId: 'round' };
const fd = stageFd === undefined ? null : Number(stageFd);
const stageHandle = fd === null ? null : bindStage(fd, { ...context, generationSequence: 1 });
const stores = () => ({ authorityStore: openAuthorityStore(authority), captureStore: openCaptureStore(captures) });

const operations = {
  prepare({ approvedBefore }) {
    const reviewed = captureStrictManifest(fd, enumerateStrictManifest(fd).manifest);
    createCaptureStore(captures).put(reviewed);
    const pair = { reviewVersion: reviewed.shapeVersion, captureVersion: reviewed.captureVersion };
    const first = { ...context, reviewRoundId: approvedBefore ? 'earlier-round' : context.reviewRoundId };
    createAuthorityStore(authority, { ...first, protocolVersion: 2, phase: 'skeleton', revision: 0, ...pair,
      approvedVersion: null, approvedCaptureVersion: null });
    let revision = 0;
    for (const action of approvedBefore ? ['approve', 'reshape'] : []) {
      const result = stores().authorityStore.submit({ ...first, protocolVersion: 2, requestId: `earlier-${action}`, action,
        expectedRevision: revision, ...pair }, { contentVersion: pair.reviewVersion, captureVersion: pair.captureVersion,
        nextReviewRoundId: action === 'reshape' ? context.reviewRoundId : null, completionVerified: false });
      if (result.kind !== 'committed') throw Error(`earlier ${action} refused`);
      revision = result.revision;
    }
    createStrictStopReceiptStore(stopDirectory, context).registerGeneration(1);
    return { context, pair, revision };
  },
  holders: () => stageHolders(fs.readlinkSync(`/proc/self/fd/${fd}`)),
  recapture({ intent, retirement, observation, loseReply }) {
    const { authorityStore, captureStore } = stores();
    const lossy = { submit(...args) { authorityStore.submit(...args); throw Error('lost reply'); } };
    return recaptureAfterStop({ stopDirectory, retirement, readQuiescence: () => observation, stageHandle,
      authorityStore: loseReply ? lossy : authorityStore, captureStore, intent });
  },
  retry: ({ intent }) => createRecaptureCoordinator(stores()).retry(intent),
  // The facts are injected: a mock approval or completion, never a human's.
  submit: ({ intent }) => stores().authorityStore.submit(intent, { contentVersion: intent.reviewVersion,
    captureVersion: intent.captureVersion, nextReviewRoundId: null, completionVerified: intent.action === 'finalize' }),
  files: ({ captureVersion }) => Object.fromEntries(stores().captureStore.get(captureVersion).files
    .map(file => [file.path, [file.text, file.unixMode]])),
};
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { operation, ...request } = JSON.parse(line);
  process.stdout.write(JSON.stringify(operations[operation](request)) + '\n');
}
