// #79/C14 row B22, shared by the Chrome (strict-browser-matrix.mjs) and
// Firefox (strict-browser-firefox.mjs) live harnesses: the listener stops in
// the middle of a Re-read. Opt-in, not part of `npm test`.
//
// A bound tab clicks Re-read. When that /api/view request reaches the
// listener, the provider read closes the listener: closeAllConnections drops
// the in-flight request before any response byte, and the port stops
// listening (a stopped process). The page must show the R7 copy, clear the
// capture and the code panel, and hold Re-read.
//
// To see retries, a watcher starts listening on the stopped listener's port
// once the R7 copy is on screen, standing in for whatever listens there next.
// For the next few seconds, and after a click on the held Re-read, nothing may
// reach it, and the listener itself must have seen exactly one bind. A page
// that retries on a fetch error (the mutant) reaches the watcher and fails.
// A connection-level replay by the browser itself, which would happen before
// the watcher starts, is out of scope: it would hit a closed port.
// Then a new listener on a new port serves a fresh tab with current state
// (docs/strict-decision-page.md, "Listener stopped mid-request").

import http from "node:http";
import { createDecisionListener } from "../../lib/strict-decision-listener.mjs";

export const B22_NAME = "listener stops mid-request (during Re-read): the old tab shows the R7 reopen copy, clears the capture and holds Re-read; nothing retries (a watcher on the old port sees no request, also after a click on the held Re-read) and the listener saw one bind; a new listener serves a fresh tab";

const R7 = "The connection to the decision page failed, so nothing is shown and Re-read is held. This page can't tell whether the service stopped or restarted. Reopen the decision page from the launcher's control window.";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `newPage()` returns a harness page ({ goto, eval, waitUntil, close }). Returns { ok, evidence }. */
export async function runListenerStopRow({ newPage, read, quietMs = 4000 }) {
  const log = [];
  let stopNext = false, stopped = null, stopAt = null;
  let lst = null;
  lst = createDecisionListener({
    provider: { read: () => {
      if (stopNext) { stopNext = false; stopAt = log.length; stopped = lst.close(); } // drops this very request
      return read();
    } },
    observe: (e) => log.push(e),
  });
  const { origin } = await lst.start();
  const port = Number(new URL(origin).port);
  const watcherHits = [];
  let watcher = null, fresh = null;
  try {
    const tab = await newPage();
    await tab.goto(lst.mintNavigation());
    const rendered = await tab.waitUntil("!!document.querySelector('[data-strict-capture]') && !document.getElementById('reread').disabled");

    stopNext = true;
    await tab.eval("document.getElementById('reread').click()");
    const r7Shown = await tab.waitUntil(`document.getElementById('status')?.textContent === ${JSON.stringify(R7)}`, 15000);
    if (stopped) await stopped;

    // The successor on the old port: any request now is a retry.
    watcher = http.createServer((req, res) => { watcherHits.push(`${req.method} ${req.url}`); res.writeHead(503); res.end(); });
    await new Promise((resolve, reject) => { watcher.once("error", reject); watcher.listen(port, "127.0.0.1", resolve); });
    await sleep(quietMs);
    const state = () => tab.eval(`(() => ({ status: document.getElementById('status')?.textContent ?? null,
      rereadDisabled: document.getElementById('reread').disabled,
      view: document.getElementById('view').childElementCount, panel: document.getElementById('decide').childElementCount }))()`);
    const afterQuiet = await state();
    await tab.eval("document.getElementById('reread').click()"); // held: must send nothing
    await sleep(1500);
    const afterClick = await state();

    // The new tab, through a new listener on a new port, shows current state.
    fresh = createDecisionListener({ provider: { read } });
    await fresh.start();
    const tab2 = await newPage();
    await tab2.goto(fresh.mintNavigation());
    const freshRenders = await tab2.waitUntil("!!document.querySelector('[data-strict-capture]')");

    const binds = log.filter((e) => e.method === "POST" && e.url === "/api/bind");
    const held = (s) => s.status === R7 && s.rereadDisabled === true && s.view === 0 && s.panel === 0;
    const checks = { rendered, stoppedMidRequest: stopAt !== null, r7Shown, heldAfterQuiet: held(afterQuiet), heldAfterClick: held(afterClick),
      noRetry: watcherHits.length === 0, oneBind: binds.length === 1 && binds[0].status === 200,
      noViewAnsweredAfterStop: log.slice(stopAt ?? 0).length === 0, freshRenders };
    return { ok: Object.values(checks).every(Boolean),
      evidence: { checks, afterQuiet, afterClick, watcherHits, listener: log.map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`) } };
  } finally {
    const errors = [];
    for (const close of [() => lst.close(), () => fresh?.close(),
      () => watcher && new Promise((resolve) => { watcher.closeAllConnections(); watcher.close(() => resolve()); })]) {
      try { await close(); } catch (e) { errors.push(e); }
    }
    if (errors.length) console.error(`B22 cleanup: ${errors.map((e) => e?.message ?? e).join("; ")}`);
  }
}
