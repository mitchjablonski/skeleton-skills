// #79: the real-seat launcher names which teardown proof was missing. Nothing
// here opens a display, a browser or a seat: the browser and the window
// inventory are stubs and the clock is simulated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { windowTeardownUnproven } from "./live/strict-real-seat-launcher.mjs";

/** A simulated clock: each wait advances it, so no test actually sleeps. */
function clock() {
  let t = 0;
  return { now: () => t, wait: async (ms) => { t += ms; } };
}

/** An inventory that returns each listed observation in turn, then repeats the last. */
function inventory(...observations) {
  let calls = 0;
  return {
    get calls() { return calls; },
    decisionWindows: () => observations[Math.min(calls++, observations.length - 1)],
  };
}

const exited = { exit: 0 };

test("#79: no browser launched means nothing to prove gone", async () => {
  const windows = inventory(null);
  assert.equal(await windowTeardownUnproven(undefined, windows, clock()), null);
  assert.equal(windows.calls, 0);
});

test("#79: an exited browser with no decision windows is proven torn down", async () => {
  assert.equal(await windowTeardownUnproven(exited, inventory([]), clock()), null);
  // A window that closes inside the deadline is still proven.
  assert.equal(await windowTeardownUnproven(exited, inventory([7], [7], []), clock()), null);
  // A non-zero or signal exit is still an exit.
  assert.equal(await windowTeardownUnproven({ exit: "SIGTERM" }, inventory([]), clock()), null);
});

test("#79: a browser that never exited is reported as such, without reading the inventory", async () => {
  const windows = inventory([]);
  assert.equal(await windowTeardownUnproven({ exit: null }, windows, clock()), "browser-running");
  assert.equal(windows.calls, 0);
});

test("#79: an unreadable inventory is distinct from a window that stayed", async () => {
  assert.equal(await windowTeardownUnproven(exited, inventory(null), clock()), "inventory-unavailable");
  // Losing the inventory while a window is still listed reports the loss.
  assert.equal(await windowTeardownUnproven(exited, inventory([7], null), clock()), "inventory-unavailable");
});

test("#79: a window still mapped at the deadline is reported, after polling for the whole window", async () => {
  const time = clock();
  const windows = inventory([7]);
  assert.equal(await windowTeardownUnproven(exited, windows, { ...time, timeout: 2000 }), "window-remained");
  assert.ok(time.now() >= 2000, "it waited out the deadline");
  assert.ok(windows.calls >= 40, "it kept polling the inventory");
});

test("#79: every cause is a fixed label the Python wrapper accepts", async () => {
  const causes = [
    await windowTeardownUnproven({ exit: null }, inventory([]), clock()),
    await windowTeardownUnproven(exited, inventory(null), clock()),
    await windowTeardownUnproven(exited, inventory([7]), clock()),
  ];
  for (const cause of causes) {
    // strict-real-seat-launcher.py accepts only this result packet shape.
    assert.match(`wslg-window-teardown-unproven-${cause}\n`, /^[a-z][a-z0-9-]{0,95}\n$/);
  }
  assert.equal(new Set(causes).size, 3);
});
