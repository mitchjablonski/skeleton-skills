// #78/C14 (sts-wlpe): read-only inspection of a retained real-seat state
// directory, for the operator checklist's Recovery section. Opt-in operator
// tool, not part of the product CLI; strict stays unverified.
//
//   node test/live/strict-state-inspect.mjs /tmp/skel-wslg-state-XXXXXXXX
//
// It prints one JSON line with fixed labels: whether the authority lock under
// history/authority is absent, held by a live process, abandoned or unknown
// (with the holder's pid), how many staged .authority-<uuid>.tmp records sit
// beside the record, and the committed record's phase and revision. It never
// creates, removes, renames or writes anything, never takes the lock, and
// never prints a decision code, key, capture content or file name. It refuses
// any path that isn't exactly /tmp/skel-wslg-state-<8 chars> as the launcher
// creates it, a symlink at any level it walks, and a directory that isn't
// private to this user. "Abandoned" means the holder process is gone; it
// doesn't prove the run's other processes stopped, so it is never permission
// to delete anything. The checks are path-based: a process running as the
// same user, or root, could swap a directory or file between a check and the
// read. Like the stores themselves, this detects misconfiguration, not a
// hostile path-swap race. The record is opened non-blocking, so a swapped-in
// FIFO can't hang it.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inspectAuthorityStore, humanAuthorityFile } from "../../lib/strict-authority-file.mjs";

export const STATE_DIRECTORY = /^\/tmp\/skel-wslg-state-[a-z0-9_]{8}$/;
const TOOL = "strict-state-inspect";
const refused = (reason) => Object.freeze({ strictState: "unverified", tool: TOOL, refused: reason });

// A real directory, not a symlink, owned by this user and closed to group and others.
function privateDirectory(dir) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) { return error.code === "ENOENT" ? "missing" : "unreadable"; }
  if (stat.isSymbolicLink()) return "symlink";
  if (!stat.isDirectory()) return "not-directory";
  if (stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0) return "not-private";
  return "ok";
}

/** Inspect a retained state directory without changing it. Returns a frozen, fixed-label report. */
export function inspectStateDirectory(directory) {
  if (process.platform !== "linux") return refused("linux-only");
  if (typeof directory !== "string" || !STATE_DIRECTORY.test(directory)) return refused("path-shape");
  const top = privateDirectory(directory);
  if (top !== "ok") return refused(`state-directory-${top}`);
  try { if (fs.realpathSync(directory) !== directory) return refused("state-directory-symlink"); }
  catch { return refused("state-directory-unreadable"); }

  const history = path.join(directory, "history"), authority = path.join(history, "authority");
  for (const [label, dir] of [["history", history], ["authority", authority]]) {
    const status = privateDirectory(dir);
    if (status === "missing") return Object.freeze({ strictState: "unverified", tool: TOOL, store: "absent" });
    if (status !== "ok") return refused(`${label}-${status}`);
  }

  let lock = "unknown", holderPid = null, stagedRecords = null;
  try {
    const inspected = inspectAuthorityStore(authority);
    lock = inspected.lock;
    holderPid = inspected.holder?.pid ?? null;
    stagedRecords = inspected.orphanTemps.length;
  } catch { /* stays unknown */ }

  // A lock-free read: the record is opened read-only and only fixed fields leave it.
  let record;
  try {
    const parsed = humanAuthorityFile(authority).read();
    const state = parsed.authority.state;
    record = Object.freeze({ status: "readable", phase: state.phase, revision: state.revision,
      admissions: parsed.current.admissions });
  } catch (error) {
    record = Object.freeze({ status: error?.code === "ENOENT" ? "absent" : "unreadable" });
  }
  return Object.freeze({ strictState: "unverified", tool: TOOL, store: "present", lock, holderPid,
    holderLive: lock === "held" ? true : lock === "abandoned" ? false : null, stagedRecords, record });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const report = args.length === 1 ? inspectStateDirectory(args[0]) : refused("usage");
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = report.refused ? 2 : 0;
}
