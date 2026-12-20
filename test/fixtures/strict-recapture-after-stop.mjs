// #99: recapture a stopped stage through the real coordinator. Test fixture
// only: no production code imports it, and it starts and stops nothing.
//
// Order, each step required before the next:
//   1. The stop store retires the exact generation. On first use it calls the
//      host's readQuiescence; later calls find the stored retirement.
//   2. The stop lock is held from here to the authority's answer. The retired
//      generation must still be the latest, and no new one can register while
//      the stage is being read.
//   3. No other process may hold the stage open when the capture starts.
//   4. The fixture captures the stage itself, through the descriptor the host
//      bound to that generation before it started. Callers can't supply a
//      capture, and the stage path is not resolved again.
//   5. The recapture coordinator publishes the capture, then asks the authority.
//
// A `recaptured` answer is never an approval. After an `unavailable` answer the
// host calls the coordinator's retry with the same intent. It must not call
// recaptureAfterStop again, which would read the stage a second time.
import fs from 'node:fs';
import path from 'node:path';
import { stopReceiptFile } from '../../lib/strict-authority-file.mjs';
import { captureStrictManifest } from '../../lib/strict-capture.mjs';
import { enumerateStrictManifest } from '../../lib/strict-enumeration.mjs';
import { createRecaptureCoordinator } from '../../lib/strict-recapture-coordinator.mjs';
import { openStrictStopReceiptRetirement } from '../../lib/strict-stop-receipt-store.mjs';

const CONTEXT_KEYS = ['projectId', 'sessionId', 'reviewRoundId'];
const refused = code => Object.freeze({ kind: 'refused', code });

/** Field 22 of /proc/PID/stat, or null once the process is gone or a zombie. Other errors throw. */
export function processStartTime(pid) {
  let stat;
  try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return null; throw error; }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return fields[0] === 'Z' ? null : fields[19];
}

/**
 * Other processes whose cwd or open files are inside the stage. Paths seen from another mount namespace
 * don't match, so files are compared by device and inode too. Processes this
 * user can't inspect are skipped, as are a writable mapping whose descriptor is closed and a thread with
 * its own descriptor table. So an empty list doesn't replace the stop proof.
 */
export function stageHolders(stage) {
  const object = (file, stat = fs.statSync) => { const { dev, ino } = stat(file, { bigint: true }); return `${dev}:${ino}`; };
  const objects = new Set([object(stage), ...fs.readdirSync(stage, { recursive: true }).map(name => object(path.join(stage, name), fs.lstatSync))]);
  const inside = link => {
    try { const target = fs.readlinkSync(link); return target === stage || target.startsWith(stage + path.sep) || objects.has(object(link)); }
    catch { return false; }
  };
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name) && Number(name) !== process.pid).filter(pid => {
    if (inside(`/proc/${pid}/cwd`)) return true;
    let fds;
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { return false; }
    return fds.some(fd => inside(`/proc/${pid}/fd/${fd}`));
  }).map(Number);
}

const GENERATION_KEYS = [...CONTEXT_KEYS, 'generationSequence'];
const stages = new WeakMap();

/**
 * Bind the stage to one generation, before that generation starts: a path to open here, or a directory
 * descriptor this process inherited. The host keeps the handle and closes it.
 */
export function bindStage(stage, generation) {
  const inherited = typeof stage === 'number';
  if (inherited && !fs.fstatSync(stage).isDirectory()) throw Error('stage descriptor is not a directory');
  const fd = inherited ? stage : fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const handle = Object.freeze({ close() { if (stages.delete(handle)) fs.closeSync(fd); } });
  stages.set(handle, { fd, generation: Object.fromEntries(GENERATION_KEYS.map(key => [key, generation[key]])) });
  return handle;
}

/**
 * -> the coordinator's answer, or { kind: 'refused', code }:
 *   context           the intent and the stopped generation name different sessions or rounds
 *   stage             the stage handle is closed, or bound to another generation
 *   teardown-unproven the stop store would not retire the generation
 *   generation        another generation has been registered since, or the store is locked or unreadable
 *   writer-alive      another process holds the stage open
 *   capture           the stage could not be captured
 */
export function recaptureAfterStop({ stopDirectory, retirement, readQuiescence, stageHandle, authorityStore, captureStore, intent }) {
  if (CONTEXT_KEYS.some(key => typeof intent?.[key] !== 'string' || intent[key] !== retirement?.[key])) return refused('context');
  const stage = stages.get(stageHandle);
  if (!stage || GENERATION_KEYS.some(key => stage.generation[key] !== retirement[key])) return refused('stage');
  const context = Object.fromEntries(CONTEXT_KEYS.map(key => [key, retirement[key]]));
  let retired;
  try { retired = openStrictStopReceiptRetirement(stopDirectory, context, { readQuiescence }).retireGeneration(retirement); }
  catch { return refused('teardown-unproven'); }

  const file = stopReceiptFile(stopDirectory, record => record);
  let release;
  try { release = file.acquireLock(); } catch { return refused('generation'); }
  try {
    try {
      // A retired generation that is still the highest can't be active.
      if (file.read().highestGeneration !== retired.generationSequence) return refused('generation');
    } catch { return refused('generation'); }
    let capture;
    try {
      // Where the bound directory is now, even if it was renamed.
      if (stageHolders(fs.readlinkSync(`/proc/self/fd/${stage.fd}`)).length) return refused('writer-alive');
      capture = captureStrictManifest(stage.fd, enumerateStrictManifest(stage.fd).manifest);
    } catch { return refused('capture'); }
    return createRecaptureCoordinator({ authorityStore, captureStore }).recapture(intent, capture);
  } finally { release(); }
}
