// Disabled host adapter. The launcher supplies validated enrollment and owns
// descriptor provenance. Its supervisor must prove physical stop before recovery.
import fs from 'node:fs';
import { types } from 'node:util';
import { openingFrame } from './strict-approval-offer.mjs';
import { openCaptureStore } from './strict-capture-store.mjs';
import { openHumanAuthorityHistory, openHumanAuthorityStore, openPinnedHumanAuthorityStore, readPinnedApproval } from './strict-human-authority-store.mjs';
import { createHumanCommandServer } from './strict-human-channel.mjs';
import { reopenSelectedHistory } from './strict-protected-history.mjs';

const RECOVERY_INPUT_BYTES = 1024;
const RECOVERY_INPUT_TIMEOUT_MS = 1000;
const unavailable = Object.freeze({ kind: 'rejected', code: 'unavailable' });

// Authority side only. The host reserves this inherited pipe for one launch
// and owns its lifetime. Do not pass an fd supplied by a command or the page.

function privateWriter(fd) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(fd) || fd <= 2 ||
      !fs.fstatSync(fd).isFIFO() || !/^pipe:\[\d+\]$/.test(fs.readlinkSync('/proc/self/fd/' + fd))) return false;
  const info = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
  const flags = /^flags:\s+([0-7]+)$/m.exec(info);
  if (!flags) return false;
  const mode = Number.parseInt(flags[1], 8);
  return (mode & 3) === fs.constants.O_WRONLY && (mode & fs.constants.O_NONBLOCK) !== 0;
}

// Before accepting commands, with the checked enrollment for this attachment.
// Fail closed without retry. The launcher must never wait for a frame on false.
export function writeOpeningApproval(fd, enrollment, uncertain) {
  try {
    if (uncertain !== false || !privateWriter(fd)) return false;
    const { authorityDirectory, expectedContext, captureDirectory, authorityInstanceId, binding } = enrollment;
    const entry = readPinnedApproval(authorityDirectory, expectedContext,
      { captureStore: openCaptureStore(captureDirectory) }, authorityInstanceId, binding);
    if (!entry) return false;
    const frame = openingFrame(binding, entry.code);
    return frame !== null && fs.writeSync(fd, frame) === frame.length;
  } catch { return false; }
}

// The trusted host owns the nonblocking writer. A broken stream is terminal
// for decisions, but never changes a command that was already committed.
function listenerUpdates(endpoint, writer) {
  const { publish, close } = writer;
  if ([publish, close].some(fn => typeof fn !== 'function' || types.isAsyncFunction(fn))) throw Error();
  let closed = false, uncertain = false;
  function stop() {
    if (closed) return;
    closed = true;
    // The host owns physical teardown. Never destroy the command socket
    // here: a committed decision may still need its reply.
    try { Reflect.apply(close, writer, []); } catch { /* stays closed */ }
  }
  function committed(binding) {
    if (closed) return;
    if (binding !== null) {
      try {
        const sent = Reflect.apply(publish, writer, [binding]);
        if (sent === true) return;
        if (types.isPromise(sent)) Promise.prototype.then.call(sent, () => {}, () => {});
      } catch { /* close below */ }
    }
    stop();
  }
  function guard(authority) {
    const command = name => args => {
      if (closed && name !== 'state' && name !== 'endSession') return unavailable;
      // `unavailable` may hide a write that failed halfway, and the binding needn't show
      // it. No later success proves that write, so this is never cleared.
      let known = false, result;
      try {
        result = authority[name](args);
        known = result.code !== 'unavailable';
      } finally {
        if (!known) uncertain = true;
      }
      if (result.code === 'unavailable' || result.code === 'session-ended'
          || result.kind === 'admissions-revoked' || result.admissions === 'revoked') stop();
      return result;
    };
    return Object.freeze({
      verifyAndCommit: command('verifyAndCommit'), recapture: command('recapture'),
      endSession: command('endSession'), state: command('state'),
    });
  }
  endpoint.once('close', stop);
  return { committed, guard, stop, uncertain: () => uncertain };
}

// A skeleton has no fill stop receipt. Permanent revocation would leave
// its enrollment open with no way to prove an end. Fix the command set
// at attachment, including while the approval reply is in flight.
function approvalCommands(authority) {
  const refuse = ({ requestId }) => ({ kind: 'rejected', code: 'invalid-transition', requestId });
  return Object.freeze({
    state: authority.state,
    recapture: authority.recapture,
    verifyAndCommit: args => args.action === 'approve' ? authority.verifyAndCommit(args) : refuse(args),
    endSession: refuse,
  });
}

// Recheck at attachment, even after a successful history phase. The host
// owns this unshared endpoint and excludes other writers through startup.
// Only the observer and optional listener writer are supplied by the host.
// Never accept storage paths, entropy, timing or I/O overrides from a command.
export function serveSelectedAuthority(endpoint, plan, selection, observeUnderLock, writer, opening) {
  let updates;
  try {
    if (writer !== undefined) updates = listenerUpdates(endpoint, writer);
    if (typeof observeUnderLock !== 'function' || types.isAsyncFunction(observeUnderLock)) throw Error();
    const selected = reopenSelectedHistory(plan, selection);
    if (selected.status !== 'history-checked') throw Error();
    const { authorityDirectory, captureDirectory, expectedContext, authorityInstanceId } = selected.enrollment;
    const authority = openPinnedHumanAuthorityStore(authorityDirectory, expectedContext, {
      observeUnderLock, captureStore: openCaptureStore(captureDirectory),
    }, authorityInstanceId, updates?.committed);
    const commands = updates ? updates.guard(authority) : authority;
    // Finish the optional one-shot handoff before accepting terminal requests.
    if (opening !== undefined && (!updates || selected.enrollment.binding.phase !== 'skeleton' ||
        !writeOpeningApproval(opening.fd, selected.enrollment, opening.uncertain))) throw Error();
    const server = createHumanCommandServer(endpoint,
      selected.enrollment.binding.phase === 'skeleton' ? approvalCommands(commands) : commands);
    return Object.freeze({
      close() { updates?.stop(); server.close(); },
      binding: selected.enrollment.binding,
      // Whether any command that reached the store has an unknown outcome. Only tracked with a writer.
      uncertain: () => updates?.uncertain() ?? true,
    });
  } catch {
    updates?.stop();
    endpoint.destroy();
    throw Error('authority child unavailable');
  }
}

/** Attach the existing server only after successfully opening the selected enrollment. */
export function serveHumanAuthorityChild(endpoint, enrollment, protectedEffects) {
  try {
    const { authorityDirectory, captureDirectory, expectedContext } = enrollment;
    const captureStore = openCaptureStore(captureDirectory);
    const authority = openHumanAuthorityStore(authorityDirectory, expectedContext, {
      ...protectedEffects,
      captureStore,
    });
    return createHumanCommandServer(endpoint, authority);
  } catch {
    endpoint.destroy();
    throw Error('authority child unavailable');
  }
}

/** One retained request on a distinct binary input that this recovery leaf owns. */
export async function recoverHumanAuthorityChild(input, enrollment) {
  const deadline = setTimeout(() => input.destroy(Error('recovery input expired')), RECOVERY_INPUT_TIMEOUT_MS);
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || size + chunk.length > RECOVERY_INPUT_BYTES) return unavailable;
      chunks.push(chunk);
      size += chunk.length;
    }

    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
    const request = JSON.parse(text);
    if (Object.keys(request).length !== 2 || !Object.hasOwn(request, 'operation') || !Object.hasOwn(request, 'args')
        || JSON.stringify(request) !== text) return unavailable;

    const { authorityDirectory, captureDirectory, expectedContext } = enrollment;
    const captureStore = openCaptureStore(captureDirectory);
    const history = openHumanAuthorityHistory(authorityDirectory, expectedContext, { captureStore });
    return history.lookup(request.operation, request.args);
  } catch {
    return unavailable;
  } finally {
    clearTimeout(deadline);
    input.destroy();
  }
}
