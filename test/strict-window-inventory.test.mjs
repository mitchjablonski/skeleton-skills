// #79: a failed decision-window inventory names its cause with a fixed label.
// Nothing here opens a display: the seat and the query process are stubs,
// except where small local processes stand in for each spawnSync outcome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { bindDecisionWindows, queryFailure } from "./live/strict-wslg-window.mjs";

const MATCHED = "seat-metadata-matched";
const TREE = 'xwininfo: Window id: 0x1 (the root window)\n  Root window id: 0x1 (the root window)\n     0x400005 "Skeleton decision (prototype)": ()\n';

/** A seat whose recheck() returns each listed code in turn, then repeats the last. */
function seat(...codes) {
  let calls = 0;
  return { recheck: () => codes[Math.min(calls++, codes.length - 1)] };
}

const ok = (stdout) => () => ({ status: 0, signal: null, stdout });
const bind = (spawn, s = seat(MATCHED)) => bindDecisionWindows(s, {}, { spawn });

// Real local processes: Linux only, like the X11 inventory itself.
test("#79: each spawnSync outcome maps to one fixed cause", { skip: process.platform !== "linux" && "Linux-only process outcomes" }, () => {
  const options = { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 300, killSignal: "SIGKILL", maxBuffer: 1024 };
  assert.equal(queryFailure(spawnSync("/bin/sleep", ["5"], options)), "query-timeout");
  assert.equal(queryFailure(spawnSync("/usr/bin/yes", [], options)), "query-output-too-large");
  assert.equal(queryFailure(spawnSync("/nonexistent-xwininfo", [], options)), "query-spawn-failed");
  assert.equal(queryFailure(spawnSync("/bin/sh", ["-c", "kill -TERM $$"], options)), "query-signaled");
  assert.equal(queryFailure(spawnSync("/bin/false", [], options)), "query-exit-nonzero");
  assert.equal(queryFailure(spawnSync("/bin/true", [], options)), null);
});

test("#79: a readable tree lists decision windows and reports no failure", () => {
  const windows = bind(ok(TREE));
  assert.deepEqual(windows.decisionWindows(), ["0x400005"]);
  assert.equal(windows.inventoryFailure(), null);
});

test("#79: an inventory failure is null with its cause", () => {
  const cases = [
    [bind(() => ({ error: { code: "ETIMEDOUT" }, status: null, signal: "SIGKILL" })), "query-timeout"],
    [bind(() => ({ status: 1, signal: null, stdout: "" })), "query-exit-nonzero"],
    [bind(ok("xwininfo: unable to open display\n")), "tree-malformed"],
    // An error refuses even beside a zero status and a well-formed tree.
    [bind(() => ({ error: { code: "ENOBUFS" }, status: 0, signal: null, stdout: TREE })), "query-output-too-large"],
    [bind(ok(""), seat("seat-changed")), "seat-changed-before-query"],
    [bind(ok(TREE), seat(MATCHED, "seat-changed")), "seat-changed-after-query"],
  ];
  for (const [windows, cause] of cases) {
    assert.equal(windows.decisionWindows(), null, cause);
    assert.equal(windows.inventoryFailure(), cause);
  }
});

test("#79: a seat change before the query starts nothing", () => {
  let spawned = 0;
  const windows = bind(() => { spawned++; return { status: 0, stdout: TREE }; }, seat("seat-changed"));
  assert.equal(windows.decisionWindows(), null);
  assert.equal(spawned, 0);
});

test("#79: the cause describes only the latest inventory", () => {
  let fail = true;
  const windows = bind(() => (fail ? { status: 1, signal: null, stdout: "" } : { status: 0, signal: null, stdout: TREE }));
  assert.equal(windows.decisionWindows(), null);
  assert.equal(windows.inventoryFailure(), "query-exit-nonzero");
  fail = false;
  assert.deepEqual(windows.decisionWindows(), ["0x400005"]);
  assert.equal(windows.inventoryFailure(), null);
  // A failed window-claim query in find() doesn't relabel the inventory.
  fail = true;
  assert.equal(windows.decisionWindows(), null);
  fail = false;
  windows.decisionWindows();
  const spawn = (file) => (file.endsWith("xprop") ? { error: { code: "ETIMEDOUT" } } : { status: 0, signal: null, stdout: TREE });
  const finder = bind(spawn);
  assert.equal(finder.find(4242), null);
  assert.equal(finder.inventoryFailure(), null);
});

test("#79: every inventory cause fits the Python wrapper's result packet", () => {
  const causes = ["query-timeout", "query-output-too-large", "query-spawn-failed", "query-signaled",
    "query-exit-nonzero", "tree-malformed", "seat-changed-before-query", "seat-changed-after-query", "unknown"];
  for (const cause of causes) {
    for (const code of [`wslg-window-inventory-unavailable-${cause}`, `wslg-window-teardown-unproven-inventory-unavailable-${cause}`]) {
      assert.match(`${code}\n`, /^[a-z][a-z0-9-]{0,95}\n$/);
    }
  }
});
