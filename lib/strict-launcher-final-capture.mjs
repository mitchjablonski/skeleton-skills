// #75 agent host: capture the stopped stage and keep it in the capture store.
// Outside host only, not attached. strictState stays unverified.
//
// The stage is read only through the directory descriptor the host pinned
// before the agent started, inherited by number. Its path is never opened.
// The manifest is the approved capture's own path and mode list. The host
// calls this only after the stop owner latched the namespace's exit.
//
// Output, one line each on stdout:
//   {"refused":CODE}   before the store was touched; exit 23
//   P                  written just before the store write begins
//   {"captureVersion":V} after the stored copy was read back; exit 0
// Codes are fixed. Nothing the agent wrote reaches stdout or an error text.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { captureStrictManifest } from './strict-capture.mjs';
import { openCaptureStore } from './strict-capture-store.mjs';
import { enumerateStrictManifest } from './strict-enumeration.mjs';

export const FINAL_CAPTURE_CODES = Object.freeze(['FINAL_INPUT', 'FINAL_APPROVED', 'FINAL_MEMBERS', 'FINAL_SHAPE',
  'FINAL_LINK', 'FINAL_MODE', 'FINAL_CHANGED', 'FINAL_LIMIT', 'FINAL_CONTENT', 'FINAL_UNAVAILABLE']);
const VERSION = /^[0-9a-f]{64}$/;

class Refused extends Error {
  constructor(code) { super(code); this.code = code; }
}
const refuse = code => { throw new Refused(code); };

const ENUMERATION = { ENUM_TYPE: 'FINAL_LINK', ENUM_CHANGED: 'FINAL_CHANGED', ENUM_MARKERS: 'FINAL_CONTENT',
  ENUM_LIMIT: 'FINAL_LIMIT', ENUM_BYTE_LIMIT: 'FINAL_LIMIT', ENUM_NAME_LIMIT: 'FINAL_LIMIT', ENUM_PATH_LIMIT: 'FINAL_LIMIT',
  ENUM_NAME: 'FINAL_MEMBERS', ENUM_DEVICE: 'FINAL_MEMBERS' };
const CAPTURE = { CAPTURE_LINK: 'FINAL_LINK', CAPTURE_MISSING: 'FINAL_MEMBERS', CAPTURE_CHANGED: 'FINAL_CHANGED',
  CAPTURE_LIMIT: 'FINAL_LIMIT', CAPTURE_LINE_LIMIT: 'FINAL_LIMIT' };
const mapped = (table, error, otherwise) => {
  let code;
  try { code = error?.code; } catch { return otherwise; }
  return typeof code === 'string' && Object.hasOwn(table, code) ? table[code] : otherwise;
};

/**
 * Check and capture the stage. Returns the capture, before anything is stored.
 */
export function captureFinalStage(captures, approvedVersion, stageFd) {
  if (typeof captures !== 'string' || !captures.startsWith('/') || typeof approvedVersion !== 'string'
      || !VERSION.test(approvedVersion) || !Number.isSafeInteger(stageFd) || stageFd < 3) refuse('FINAL_INPUT');
  let store, approved;
  try {
    store = openCaptureStore(captures);
    approved = store.get(approvedVersion);
  } catch { refuse('FINAL_APPROVED'); }
  try { if (!fs.fstatSync(stageFd).isDirectory()) refuse('FINAL_INPUT'); }
  catch (error) { if (error instanceof Refused) throw error; refuse('FINAL_INPUT'); }
  const manifest = approved.files.map(file => ({ path: file.path, mode: file.mode }));
  let found;
  try { found = enumerateStrictManifest(stageFd); }
  catch (error) { refuse(mapped(ENUMERATION, error, 'FINAL_UNAVAILABLE')); }
  // Approved files are already in capture order, as the enumeration sorts.
  if (found.exclusions.length || found.manifest.length !== manifest.length
      || found.manifest.some((entry, n) => entry.path !== manifest[n].path)) refuse('FINAL_MEMBERS');
  if (found.manifest.some((entry, n) => entry.mode !== manifest[n].mode)) refuse('FINAL_SHAPE');
  let capture;
  try { capture = captureStrictManifest(stageFd, manifest); }
  catch (error) { refuse(mapped(CAPTURE, error, 'FINAL_CONTENT')); }
  if (capture.files.some((file, n) => file.unixMode !== approved.files[n].unixMode)) refuse('FINAL_MODE');
  return { store, capture };
}

/** `hooks` is a test seam only; the CLI passes none. */
export function runFinalCapture(args, hooks = {}) {
  const write = text => fs.writeSync(1, text);
  let store, capture;
  try {
    if (process.platform !== 'linux' || args.length !== 3 || !/^[0-9]{1,9}$/.test(args[2])) refuse('FINAL_INPUT');
    ({ store, capture } = captureFinalStage(args[0], args[1], Number(args[2])));
  } catch (error) {
    write(JSON.stringify({ refused: error instanceof Refused ? error.code : 'FINAL_UNAVAILABLE' }) + '\n');
    return 23;
  }
  hooks.beforePut?.();
  write('P\n'); // From here a failure leaves the store's outcome unknown.
  hooks.afterMarker?.();
  const stored = store.put(capture);
  hooks.afterPut?.();
  const again = store.get(stored.captureVersion);
  if (stored.captureVersion !== capture.captureVersion || JSON.stringify(again) !== JSON.stringify(capture)) return 24;
  write(JSON.stringify({ captureVersion: stored.captureVersion }) + '\n');
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let status = 24;
  try { status = runFinalCapture(process.argv.slice(2)); } catch { status = 24; }
  process.exitCode = status;
}
