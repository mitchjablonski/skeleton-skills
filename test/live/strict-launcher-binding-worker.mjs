import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {enumerateStrictManifest, STRICT_ENUMERATION_POLICY_IDENTITY} from '../../lib/strict-enumeration.mjs';
import {captureStrictManifest} from '../../lib/strict-capture.mjs';
import {createCaptureStore, openCaptureStore} from '../../lib/strict-capture-store.mjs';
import {prepareDurableHistory} from '../../lib/strict-directories.mjs';
import {humanAuthorityFile} from '../../lib/strict-authority-file.mjs';
import {createHumanAuthorityStore, openHumanAuthorityStore, openHumanFinalOutputAuthority} from '../../lib/strict-human-authority-store.mjs';
import {HUMAN_AUTHORITY_POLICY} from '../../lib/strict-human-authority.mjs';
import {validateStrictCaptureWithoutPlaceholders} from '../../lib/strict-completion-content.mjs';
import {openStrictHostFinalization} from '../../lib/strict-host-finalization.mjs';
import {createStrictOutputManifest} from '../../lib/strict-output-manifest.mjs';
import {createStrictOutputStore, openStrictOutputStore} from '../../lib/strict-output-store.mjs';
import {enrollStrictProtectedPublicationStore, openStrictProtectedPublicationStore} from '../../lib/strict-protected-publication.mjs';
import {deriveRoundHistoryFromAuthority} from '../../lib/strict-round-history.mjs';
import {createStrictStopReceiptStore, openStrictStopReceiptStore} from '../../lib/strict-stop-receipt-store.mjs';
import {deriveHumanCode} from '../../lib/strict-human-command.mjs';
import {createHumanCommandClient} from '../../lib/strict-human-channel.mjs';
import {recoverHumanAuthorityChild, serveHumanAuthorityChild} from '../../lib/strict-authority-child.mjs';
import {FIXTURE_CONTEXT, FIXTURE_PLAN, materialize} from './strict-candidate-inner.mjs';
import {makeSeatFixture} from './strict-seat-metadata-fixture.mjs';
import {prepareSeatWindow} from './strict-real-seat-window.mjs';

const [role, directory, identity, fd, reportFd, extraFd, refreshReportFd, chromePin, controlFd] = process.argv.slice(2);
const authority = path.join(directory, 'authority');
const captures = path.join(directory, 'captures');
const context = {projectId: 'binding-fixture', sessionId: identity};
const enrollment = {authorityDirectory: authority, captureDirectory: captures, expectedContext: context};
const forbidden = () => { throw Error('unexpected protected callback'); };
const policy = {policyVersion: HUMAN_AUTHORITY_POLICY, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 20, authorityCap: 10};
const fixtureKey = Buffer.alloc(32, 23);
const SEAT_REFUSED = 29;
function endpoint() {
  return new net.Socket({fd: Number(fd), readable: true, writable: true});
}

// The chained mock alone gives us a nonblocking progress pipe. Record the
// first incoming bytes and the first seven store barriers, without inspecting
// the request or sending any state, timestamps or filenames.
function initialStateProgress(stream, pipe) {
  let emitting = true, left = 7;
  function mark(byte) {
    if (!emitting) return;
    try { emitting = fs.writeSync(pipe, byte) === 1; }
    catch { emitting = false; } // Losing diagnostics cannot change a store result.
  }
  stream.once('data', () => mark('R'));
  return {
    fsyncSync(file) {
      if (!emitting || !left) return fs.fsyncSync(file);
      --left;
      mark('[');
      try { fs.fsyncSync(file); }
      catch (error) { emitting = false; throw error; }
      mark(']');
    },
  };
}

function boundFixtureLifetime(stream) {
  // An endpoint closing must not end both child processes in a lost-peer case.
  setTimeout(() => { stream.destroy(); process.exitCode = 1; }, 12000);
}

function boundRestartLifetime(operator = false) {
  // Cover 510 s of operator phases plus listener startup and namespace teardown.
  // Unref'd: it ends a peer that something else keeps alive, but must not itself
  // keep a peer alive once the launcher is gone (#99).
  setTimeout(() => process.exit(1), operator ? 720_000 : 45_000).unref();
}

function seatMatched(seat) {
  try {
    return seat.binding.code === 'seat-metadata-observed'
      && seat.binding.recheck?.() === 'seat-metadata-matched';
  } catch {
    return false;
  }
}

async function runProtectedWindow(listener, binding, origin, scratch, seat) {
  const control = new net.Socket({fd: Number(controlFd), readable: true, writable: true});
  let closing = false;
  let exitStatus = 23;
  function close() {
    if (closing) return;
    closing = true;
    control.destroy();
    setTimeout(() => process.exit(exitStatus), 500);
    void listener.close().finally(() => process.exit(exitStatus));
  }
  control.on('error', close);
  control.on('end', close);
  control.on('close', close);
  // Leave time for the full restart, but also close on a stalled fixture.
  setTimeout(close, 45000);
  let window;
  let presentation;
  let busy = false;
  control.on('data', async bytes => {
    if (closing || !window || busy || bytes.length !== 1) {
      close();
      return;
    }
    busy = true;
    try {
      switch (bytes[0]) {
        case 0x70: { // p: read the comparison on the private launcher channel
          const proof = presentation?.comparison();
          if (!proof) { close(); break; }
          control.write(JSON.stringify(proof) + '\n', error => {
            if (error) close();
            else busy = false;
          });
          break;
        }
        case 0x76: { // v
          let verdict = 's';
          if (seatMatched(seat)) {
            const live = await window.isLive();
            if (seatMatched(seat)) verdict = live ? 'y' : 'n';
          }
          if (verdict === 's') exitStatus = SEAT_REFUSED;
          control.write(verdict, error => {
            if (error || verdict !== 'y') close();
            else busy = false;
          });
          break;
        }
        case 0x73: // s: replace the fixture seat before the next verification
          seat.replace();
          control.write('a', error => {
            if (error) close();
            else busy = false;
          });
          break;
        case 0x62: // b
          if (!window.stopBrowser()) close();
          break;
        case 0x64: // d
          if (!window.stopDisplay()) close();
          break;
        default:
          close();
      }
    } catch {
      close();
    }
  });
  try {
    privateFixtureDirectory(scratch);
    const {startProtectedWindow} = await import('./strict-protected-window.mjs');
    if (!seatMatched(seat)) {
      exitStatus = SEAT_REFUSED;
      close();
      return;
    }
    presentation = prepareSeatWindow({listener, binding, recheck: seat.binding.recheck});
    if (!presentation) {
      exitStatus = SEAT_REFUSED;
      close();
      return;
    }
    const selected = presentation.navigation;
    const navigation = role === 'protected-window-missing-view'
      ? {url: listener.mintNavigation(), takeView: selected.takeView}
      : selected;
    window = await startProtectedWindow({scratch, chromePin, navigation, onLoss: close});
    if (role === 'protected-window-seat-startup-loss') seat.withdraw();
    if (!seatMatched(seat)) {
      exitStatus = SEAT_REFUSED;
      close();
      return;
    }
    if (!closing) writeReport(fd, {port: Number(new URL(origin).port)});
  } catch (error) {
    if (error?.label === 'protected-window-view-missing') exitStatus = 24;
    else if (error?.label === 'browser-pin-mismatch') exitStatus = 25;
    else if (error?.code === 'display-unavailable' || error?.label === 'private-display-start-failed') exitStatus = 26;
    else if (error?.label === 'protected-browser-verification-failed' ||
      error?.label === 'browser-sandbox-unavailable' || error?.label === 'running-browser-pin-mismatch') exitStatus = 27;
    else if (error?.label === 'protected-window-not-mapped' ||
      error?.label === 'protected-window-lost-during-startup') exitStatus = 28;
    close();
  }
}

function writeReport(descriptor, value) {
  try {
    fs.writeFileSync(Number(descriptor), JSON.stringify(value));
  } finally {
    fs.closeSync(Number(descriptor));
  }
}

function privateFixtureDirectory(root) {
  assert.equal(fs.realpathSync(root), root);
  const stat = fs.lstatSync(root);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700);
}

function reopenFixtureHistory(history) {
  assert.equal(path.basename(history), 'history');
  privateFixtureDirectory(path.dirname(history));
  return prepareDurableHistory(history);
}

function captureCandidate(candidate) {
  const handle = fs.openSync(candidate, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const {manifest} = enumerateStrictManifest(handle);
    return captureStrictManifest(handle, manifest);
  } finally {
    fs.closeSync(handle);
  }
}

function finalizationResources() {
  const paths = reopenFixtureHistory(directory);
  const file = humanAuthorityFile(paths.authority);
  const release = file.acquireLock();
  try {
    const record = file.read();
    assert.deepEqual(record.context, context);
    const state = record.authority.state;
    assert.equal(state.phase, 'fill');
    return {paths, record, state, stopDirectory: path.join(path.dirname(paths.root), 'stop-evidence'),
      stopContext: {...context, reviewRoundId: state.reviewRoundId}};
  } finally {
    release();
  }
}

if (role === 'prepare-approved' || role === 'prepare-finalization') {
  privateFixtureDirectory(directory);
  const paths = prepareDurableHistory(path.join(directory, 'history'), {firstEnrollment: true});
  const candidate = path.join(directory, 'candidate');
  fs.mkdirSync(candidate, {mode: 0o700});
  fs.writeFileSync(path.join(candidate, 'context.txt'), FIXTURE_CONTEXT, {mode: 0o600, flag: 'wx'});
  const plan = role === 'prepare-finalization'
    ? FIXTURE_PLAN.replace('\ninitial\n', '\nthrow Error("SKEL_TODO");\n') : FIXTURE_PLAN;
  fs.writeFileSync(path.join(candidate, 'plan.js'), plan, {mode: 0o600, flag: 'wx'});
  const capture = captureCandidate(candidate);
  const captureStore = createCaptureStore(paths.captures);
  captureStore.put(capture);
  const state = {...context, protocolVersion: 2, reviewRoundId: 'round', phase: 'skeleton', revision: 0,
    reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion, approvedVersion: null, approvedCaptureVersion: null};
  const store = createHumanAuthorityStore(paths.authority, {state, policy}, {
    captureStore,
    observeUnderLock: () => captureCandidate(candidate),
    keyBytes: () => fixtureKey,
  });
  const args = {action: 'approve', code: deriveHumanCode(state, 'approve', fixtureKey), requestId: 'fixture-approval'};
  const committed = store.verifyAndCommit(args);
  assert.equal(committed.kind, 'committed');
  assert.equal(committed.action, 'approve');
  assert.equal(committed.revision, 1);
  assert.equal(committed.reviewVersion, capture.shapeVersion);
  assert.equal(committed.captureVersion, capture.captureVersion);
  const expected = store.state();
  assert.deepEqual(expected, {phase: 'fill', revision: committed.revision, reviewVersion: committed.reviewVersion,
    captureVersion: committed.captureVersion, admissions: 'live'});
  reopenFixtureHistory(paths.root);
  const request = {operation: 'verifyAndCommit', args};
  fs.writeFileSync(path.join(directory, 'recovery.json'), JSON.stringify({request, result: committed}), {mode: 0o600, flag: 'wx'});
  fs.writeFileSync(path.join(directory, 'expected.json'), JSON.stringify(expected), {mode: 0o600, flag: 'wx'});
} else if (role === 'materialize-approved') {
  try {
    const [destination, reviewVersion, captureVersion] = [fd, reportFd, extraFd];
    const paths = reopenFixtureHistory(directory);
    assert.equal(path.dirname(destination), path.dirname(paths.root));
    assert.match(path.basename(destination), /^stage-[A-Za-z0-9_-]+$/);
    materialize(openCaptureStore(paths.captures), {reviewVersion, captureVersion}, destination);
  } catch {
    process.exit(23);
  }
} else if (role === 'enroll-finalization') {
  const {record, state, stopDirectory, stopContext} = finalizationResources();
  const {reviewVersion, captureVersion} = JSON.parse(fd);
  assert.equal(record.current.admissions, 'live');
  assert.equal(state.approvedVersion, reviewVersion);
  assert.equal(state.approvedCaptureVersion, captureVersion);
  const stopStore = createStrictStopReceiptStore(stopDirectory, stopContext);
  assert.deepEqual(stopStore.registerGeneration(1), {generationSequence: 1, active: true});
  writeReport(reportFd, {context: stopContext, generationSequence: 1});
} else if (role === 'revoke-finalization') {
  const {paths, state, stopContext} = finalizationResources();
  const {reviewRoundId, captureVersion} = JSON.parse(fd);
  assert.equal(stopContext.reviewRoundId, reviewRoundId);
  assert.equal(state.approvedCaptureVersion, captureVersion);
  const store = openHumanAuthorityStore(paths.authority, context,
    {captureStore: openCaptureStore(paths.captures), observeUnderLock: forbidden});
  assert.equal(store.endSession({requestId: 'fixture-finalization-end'}).kind, 'admissions-revoked');
  const closed = finalizationResources();
  assert.equal(closed.stopContext.reviewRoundId, reviewRoundId);
  assert.equal(closed.state.approvedCaptureVersion, captureVersion);
  assert.equal(closed.record.current.admissions, 'revoked');
  writeReport(reportFd, {kind: 'admissions-revoked'});
} else if (role === 'retain-finalization-capture') {
  const {paths, record} = finalizationResources();
  assert.equal(record.current.admissions, 'revoked');
  const stage = Number(fd);
  try {
    const {manifest} = enumerateStrictManifest(stage);
    const capture = validateStrictCaptureWithoutPlaceholders(captureStrictManifest(stage, manifest));
    const stored = openCaptureStore(paths.captures).put(capture);
    writeReport(reportFd, {captureVersion: stored.captureVersion});
  } finally {
    fs.closeSync(stage);
  }
} else if (role === 'verify-finalization-receipt' || role === 'check-finalization-retries') {
  // The live worker publishes once. Exercise refusals and exact retries in
  // the offline integration suite, on its own fresh history and real stores.
  const checkRetries = role === 'check-finalization-retries';
  const retries = {};
  // Optional nonblocking diagnostic pipe. One atomic 5-byte frame per stage,
  // independent of the final report and its deadline. Never send store data.
  function entering(stage) {
    if (extraFd === undefined || checkRetries) return;
    const frame = Buffer.alloc(5);
    frame[0] = stage;
    frame.writeUInt32BE(Math.floor(process.uptime() * 1000), 1);
    try { fs.writeSync(Number(extraFd), frame); } catch { /* Best effort only. */ }
  }
  entering(1); // Receipt and completion evidence.
  const {paths, record, state, stopDirectory, stopContext} = finalizationResources();
  assert.equal(record.current.admissions, 'revoked');
  const {generationSequence, finalCaptureVersion, stopEvidenceVersion} = JSON.parse(fd);
  const receipt = openStrictStopReceiptStore(stopDirectory, stopContext)
    .readFinalizationReceipt({generationSequence, finalCaptureVersion});
  assert.equal(receipt.stopEvidenceVersion, stopEvidenceVersion);
  const coveragePolicyVersion = STRICT_ENUMERATION_POLICY_IDENTITY;
  const host = openStrictHostFinalization({authorityDirectory: paths.authority,
    captureDirectory: paths.captures, stopDirectory, context: stopContext, generationSequence,
    captureChain: [state.approvedCaptureVersion, finalCaptureVersion], fills: [{path: 'plan.js', fenceId: '1'}],
    coveragePolicyVersion});
  const requestId = 'fixture-finalize';
  let completion;
  try { completion = host.completion(requestId); } catch (error) {
    // No output or publication store exists yet. Report only typed refusals.
    if (!/^(?:FILL|COMPLETION)_[A-Z_]+$/.test(error?.code)) throw error;
    writeReport(reportFd, {refused: error.code});
    process.exit(0);
  }
  assert.equal(completion.stopEvidenceVersion, stopEvidenceVersion);
  const final = openCaptureStore(paths.captures).get(finalCaptureVersion);
  const plan = final.files.find(file => file.path === 'plan.js');
  assert.ok(plan.display.some(line => line.kind === 'body' && line.text === 'return 2;'));
  const {roundHistoryVersion} = deriveRoundHistoryFromAuthority(record.authority, context);
  const intent = {requestId, sessionId: context.sessionId, reviewRoundId: stopContext.reviewRoundId,
    approvedVersion: state.approvedVersion, approvedCaptureVersion: state.approvedCaptureVersion, finalCaptureVersion,
    coveragePolicyVersion, completionEvidenceVersion: completion.completionEvidenceVersion, roundHistoryVersion, previous: null,
    next: {projectId: context.projectId, publicationId: 'fixture-output', sequence: 1,
      outputVersion: createStrictOutputManifest(final, coveragePolicyVersion).outputVersion}};
  // These host-owned siblings are created after the contained fill has stopped.
  entering(2); // Output installation and publication enrollment.
  const hostDirectory = path.dirname(paths.root);
  const outputDirectory = path.join(hostDirectory, 'managed-outputs');
  const publicationDirectory = path.join(hostDirectory, 'managed-publication');
  const outputs = createStrictOutputStore(outputDirectory);
  assert.equal(outputs.put(final, coveragePolicyVersion).outputVersion, intent.next.outputVersion);
  const publicationOptions = {projectId: context.projectId, outputDirectory,
    lookupEnrollment: binding => binding.projectId === context.projectId && binding.sessionId === context.sessionId
      ? {authorityDirectory: paths.authority, captureDirectory: paths.captures} : null};
  const publication = enrollStrictProtectedPublicationStore(publicationDirectory, publicationOptions);
  if (checkRetries) {
    retries.beforeRecord = publication.begin(intent);
    retries.beforeSelection = publication.resolve();
    assert.deepEqual(retries.beforeRecord, {kind: 'unavailable'});
    assert.deepEqual(retries.beforeSelection, {kind: 'selection', current: null});
  }

  entering(3); // Authority record.
  assert.equal(host.record(intent), true);
  if (checkRetries) {
    const authority = openHumanFinalOutputAuthority(paths.authority, context, {captureDirectory: paths.captures});
    retries.reopenedCapture = authority.readFinalCapture(intent).captureVersion;
    retries.recordedAgain = host.record(intent);
    assert.equal(retries.reopenedCapture, finalCaptureVersion);
    assert.equal(retries.recordedAgain, true);
  }
  entering(4); // Pending intent.
  assert.deepEqual(publication.begin(intent), {kind: 'pending', next: intent.next});
  const reopenPublication = () => openStrictProtectedPublicationStore(publicationDirectory, publicationOptions);
  const selection = {kind: 'selection', current: intent.next};
  entering(5); // Reopen and recover.
  assert.deepEqual(reopenPublication().recover(), selection);
  entering(6); // Independent reopen and resolve.
  const reopened = reopenPublication();
  assert.deepEqual(reopened.resolve(), selection);
  if (checkRetries) {
    const repeated = reopened.begin(intent);
    assert.deepEqual(repeated, {kind: 'completed', next: intent.next});
    retries.repeatedBegin = repeated.kind;
  }
  entering(7); // Read back the selected bytes.
  const selected = openStrictOutputStore(outputDirectory).get(intent.next.outputVersion);
  assert.equal(selected.outputVersion, intent.next.outputVersion);
  assert.equal(fs.readFileSync(path.join(outputDirectory, selected.outputVersion, 'plan.js'), 'utf8'), plan.text);
  entering(8); // Final report.
  writeReport(reportFd, {finalCaptureVersion, stopEvidenceVersion, ...(checkRetries ? {retries} : {})});
} else if (['decision-listener', 'listener-missing-selected-view',
            'protected-window-listener', 'protected-window-missing-view', 'protected-window-seat-startup-loss',
            'protected-window-seat-prelaunch-loss'].includes(role)) {
  const seat = role.startsWith('protected-window-') ? makeSeatFixture() : null;
  if (role === 'protected-window-seat-prelaunch-loss') seat.withdraw();
  // Bind before opening the listener or minting a navigation. Retain this
  // same seat for window readiness and restart.
  if (seat && !seatMatched(seat)) process.exit(SEAT_REFUSED);
  const [{createDecisionListener}, {buildStrictCaptureViewModel}] = await Promise.all([
    import('../../lib/strict-decision-listener.mjs'), import('../../lib/strict-capture-view-model.mjs'),
  ]);
  const [reviewVersion, captureVersion] = [reportFd, extraFd];
  const binding = {...context, protocolVersion: 2, reviewRoundId: 'round', phase: 'fill',
    reviewVersion, captureVersion, approvedVersion: reviewVersion, approvedCaptureVersion: captureVersion,
    pendingNotes: false};
  const capture = openCaptureStore(directory).get(captureVersion);
  const model = buildStrictCaptureViewModel({binding, capture});
  // This injected loss must reach the seat refusal before listener setup.
  assert.notEqual(role, 'protected-window-seat-prelaunch-loss');
  const listener = createDecisionListener({provider: {read: () => ({binding, capture})}});
  const {origin} = await listener.start();
  const startupView = listener.mintWindowNavigation(binding);
  const navigationUrl = role === 'listener-missing-selected-view' ? listener.mintNavigation() : startupView.url;
  const nonce = new URL(navigationUrl).hash.slice(3);
  const bind = await fetch(`${origin}/api/bind`, {method: 'POST', signal: AbortSignal.timeout(1000),
    headers: {origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json'},
    body: JSON.stringify({nonce})});
  assert.equal(bind.status, 200);
  const {tab} = await bind.json();
  const view = await fetch(`${origin}/api/view`, {signal: AbortSignal.timeout(1000),
    headers: {'sec-fetch-site': 'same-origin', 'x-skel-tab': tab, 'x-skel-req': 'R'.repeat(43)}});
  assert.equal(view.status, 200);
  assert.deepEqual(await view.json(), {view: model, codes: {}, codesDropped: false});
  if (!startupView.takeView()) {
    await listener.close();
    process.exit(23);
  }
  listener.mintNavigation(); // Revoke the private startup tab.
  if (seat) {
    await runProtectedWindow(listener, binding, origin, refreshReportFd, seat);
  } else {
    writeReport(fd, {port: Number(new URL(origin).port)});
    boundRestartLifetime();
  }
} else if (role === 'invalid-listener-ready') {
  writeReport(fd, {port: '1234'});
} else if (role === 'listener-crashed-with-detached-child') {
  const [{spawn}, {once}] = await Promise.all([import('node:child_process'), import('node:events')]);
  const script = 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setTimeout(() => {}, 30000);';
  const child = spawn(process.execPath, ['--eval', script], {detached: true, stdio: ['ignore', 'pipe', 'ignore']});
  assert.equal((await once(child.stdout, 'data'))[0].toString(), 'ready');
  fs.writeFileSync('listener-scope-test-child', String(child.pid), {mode: 0o600, flag: 'wx'});
  process.kill(process.pid, 'SIGKILL');
} else if (role === 'prepare') {
  const candidate = path.join(directory, 'candidate');
  fs.mkdirSync(candidate, {mode: 0o700});
  const body = fd === 'different' ? 'different' : 'initial';
  fs.writeFileSync(path.join(candidate, 'plan.js'), `// SKEL[1] fixture\n${body}\n// /SKEL[1]\n`, {mode: 0o600});
  const capture = captureCandidate(candidate);
  const captureStore = createCaptureStore(captures);
  captureStore.put(capture);
  const expected = {phase: 'skeleton', revision: 0, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion};
  const state = {...context, ...expected, protocolVersion: 2, reviewRoundId: 'round', approvedVersion: null, approvedCaptureVersion: null};
  const store = createHumanAuthorityStore(authority, {state, policy}, {
    captureStore,
    observeUnderLock: () => captureCandidate(candidate),
    keyBytes: () => fixtureKey,
  });
  if (identity === 'revoked') assert.equal(store.endSession({requestId: 'fixture-end'}).kind, 'admissions-revoked');
  if (identity === 'recovery') {
    const args = {action: 'approve', code: deriveHumanCode(state, 'approve', fixtureKey), requestId: 'fixture-approval'};
    const result = store.verifyAndCommit(args);
    assert.equal(result.kind, 'committed');
    assert.equal(store.endSession({requestId: 'fixture-end'}).kind, 'admissions-revoked');
    const request = {operation: 'verifyAndCommit', args};
    fs.writeFileSync(path.join(directory, 'recovery.json'), JSON.stringify({request, result}), {mode: 0o600, flag: 'wx'});
  }
  fs.writeFileSync(path.join(directory, 'expected.json'), JSON.stringify({...expected, admissions: 'live'}), {mode: 0o600, flag: 'wx'});
} else if (['authority', 'managed-authority', 'operator-managed-authority'].includes(role)) {
  const stream = endpoint();
  try {
    let selected = enrollment;
    if (role !== 'authority') {
      const paths = reopenFixtureHistory(directory);
      selected = {authorityDirectory: paths.authority, captureDirectory: paths.captures, expectedContext: context};
    }
    const storageOperations = role === 'managed-authority' && extraFd !== undefined
      ? initialStateProgress(stream, Number(extraFd)) : undefined;
    serveHumanAuthorityChild(stream, selected, {observeUnderLock: forbidden, storageOperations});
    if (reportFd !== undefined) writeReport(reportFd, {kind: 'authority-ready'});
  } catch {
    process.exit(23);
  }
  if (role !== 'authority') boundRestartLifetime(role === 'operator-managed-authority');
  else boundFixtureLifetime(stream);
} else if (role === 'recover') {
  const result = await recoverHumanAuthorityChild(endpoint(), enrollment);
  fs.writeFileSync(Number(reportFd), JSON.stringify(result));
  fs.closeSync(Number(reportFd));
} else if (role === 'console') {
  const stream = endpoint();
  boundFixtureLifetime(stream);
  const client = createHumanCommandClient(stream);
  const state = await client.state();
  fs.writeFileSync(Number(reportFd), JSON.stringify(state));
  fs.closeSync(Number(reportFd));
} else if (role === 'restart-console') {
  const stream = endpoint();
  boundRestartLifetime();
  const client = createHumanCommandClient(stream);
  writeReport(reportFd, await client.state());
  const refresh = fs.createReadStream(null, {fd: Number(extraFd), highWaterMark: 33});
  let request = Buffer.alloc(0);
  for await (const bytes of refresh) {
    assert.ok(request.length + bytes.length <= 32);
    request = Buffer.concat([request, bytes]);
  }
  assert.equal(request.length, 32);
  writeReport(refreshReportFd, {challenge: request.toString('hex'), state: await client.state()});
} else {
  throw Error('unknown worker role');
}
