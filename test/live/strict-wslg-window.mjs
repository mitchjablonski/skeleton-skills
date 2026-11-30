import { spawnSync } from "node:child_process";
import os from "node:os";

const TITLE = "Skeleton decision (prototype)";
const XWININFO = "/usr/bin/xwininfo";
const XPROP = "/usr/bin/xprop";
export const WSLG_ENV = Object.freeze({ DISPLAY: ":0", XAUTHORITY: "/dev/null" });

export function parseDecisionWindows(tree) {
  const ids = [];
  for (const [, id, title] of tree.matchAll(/^\s*(0x[0-9a-f]+)\s+"([^"\r\n]*)"/gmi)) {
    if (title.startsWith(TITLE)) ids.push(id);
  }
  return ids;
}

export function matchesWindowClaim(properties, geometry, pid, hostname) {
  const claims = [...properties.matchAll(/^_NET_WM_PID\(CARDINAL\) = ([1-9]\d*)\s*$/gm)];
  const machines = [...properties.matchAll(/^WM_CLIENT_MACHINE\(STRING\) = "([^"\r\n]+)"\s*$/gm)];
  return claims.length === 1 && Number(claims[0][1]) === pid
    && machines.length === 1 && machines[0][1] === hostname
    && /^\s*Map State: IsViewable\s*$/m.test(geometry);
}

/**
 * Why a query produced no usable output (#79), as a fixed label: the seat
 * binding changed around it, the query timed out, overflowed its output cap,
 * couldn't start, was killed by a signal or exited non-zero, or its output
 * wasn't a window tree. Diagnostic only; every cause still yields null.
 */
export function queryFailure(result) {
  const code = result.error?.code;
  if (code === "ETIMEDOUT") return "query-timeout";
  if (code === "ENOBUFS") return "query-output-too-large";
  if (result.error) return "query-spawn-failed";
  if (result.signal) return "query-signaled";
  if (result.status !== 0) return "query-exit-nonzero";
  return null;
}

// Only the attested launcher calls this, and only with a current seat binding.
// Empty output for a failed connection never counts as proof of absence.
export function bindDecisionWindows(seat, environment, { spawn = spawnSync } = {}) {
  let failure = null, queryCause = null;
  const query = (file, args) => {
    if (seat.recheck() !== "seat-metadata-matched") return (queryCause = "seat-changed-before-query"), null;
    const result = spawn(file, args, {
      env: { ...environment, LC_ALL: "C", PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
      timeout: 800, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
    });
    const cause = queryFailure(result);
    if (cause) return (queryCause = cause), null;
    if (seat.recheck() !== "seat-metadata-matched") return (queryCause = "seat-changed-after-query"), null;
    return result.stdout;
  };
  const decisionWindows = () => {
    failure = null;
    const tree = query(XWININFO, ["-root", "-tree"]);
    if (tree === null) return (failure = queryCause), null;
    if (!/^\s*Root window id: 0x[0-9a-f]+\b/m.test(tree)) return (failure = "tree-malformed"), null;
    return parseDecisionWindows(tree);
  };
  return Object.freeze({
    decisionWindows,
    /** The fixed cause of the last decisionWindows() null, otherwise null. */
    inventoryFailure: () => failure,
    find(pid, expected) {
      const ids = decisionWindows();
      if (ids?.length !== 1 || (expected && ids[0] !== expected)) return null;
      const [id] = ids;
      const properties = query(XPROP, ["-id", id, "_NET_WM_PID", "WM_CLIENT_MACHINE"]);
      const geometry = query(XWININFO, ["-id", id]);
      return properties && geometry && matchesWindowClaim(properties, geometry, pid, os.hostname()) ? id : null;
    },
  });
}
