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
// In the same provider read the row closes the old listening socket, binds a
// watcher on the old port, and only then drops the in-flight request, so the
// port is never free when the browser sees the drop. The watcher stands in
// for whatever listens there next. (A host-qualified listen() binds a tick
// later, after the handler has finished: under load a browser's immediate
// retry beat it. So the watcher binds 127.0.0.1 in a worker thread while the
// provider read blocks on Atomics.wait.) Any retry therefore reaches the
// watcher and is answered with an unauthenticated 503: an immediate
// page-level retry, a timed one, or a resend by the browser itself. The
// watcher counts TCP connections, each tagged as before or after the R7 copy
// showed, or after a click on the held Re-read.
//
// B22 judges the page: it passes only if the page made exactly one
// /api/view fetch (the Re-read), shows the R7 copy, and keeps Re-read held
// after the quiet window and after a click. The page's fetches are counted by
// wrapping its global fetch. Connections the browser makes on its own are
// recorded as `browserResend` (watcher connections beyond the page's extra
// fetches), a diagnostic, not a failure. The listener itself must have seen
// exactly one bind. If the old port can't be bound (EADDRINUSE: the listener
// didn't really stop), the row fails.
// Then a new listener on a new port serves a fresh tab with current state
// (docs/strict-decision-page.md, "Listener stopped mid-request").
//
// Firefox 162 resends the dropped GET once on a new connection (a Necko
// transaction restart, gone with network.http.request.max-attempts = 1), and
// the resend, with its x-skel-tab header, reaches whatever listens on the old
// port next. Since #433 the page rejects any /api/view response without the
// tab's MAC as R7, so the resend's 503 no longer changes the page; before
// #433 it replaced the R7 copy and the row failed in Firefox.
//
// Keep-alive: the Re-read is sent only after the listener's keep-alive
// timeout (Node's default 5 s) has closed idle connections, so it travels on
// a fresh connection. A request that dies on a reused keep-alive connection
// may be resent once by the browser as a transport retry; that case is out of
// scope here.

import http from "node:http";
import { Worker } from "node:worker_threads";
import { createDecisionListener } from "../../lib/strict-decision-listener.mjs";

export const B22_NAME = "listener stops mid-request (during Re-read): the old tab shows the R7 reopen copy, clears the capture and holds Re-read; the page fetched exactly once, so it never retried (a watcher bound on the old port at the moment of the stop records any connection the browser makes on its own as browserResend) and the listener saw one bind; a new listener serves a fresh tab";

const R7 = "The connection to the decision page failed, so nothing is shown and Re-read is held. This page can't tell whether the service stopped or restarted. Reopen the decision page from the launcher's control window.";
const BIND_ERRORS = ["error", "EADDRINUSE", "EACCES"];
// The watcher: binds 127.0.0.1:<old port> when asked, answers 503, and reports
// every TCP connection and request, tagged with the phase in shared[1].
const WATCHER_SOURCE = `
const http = require("node:http");
const { parentPort, workerData: { shared } } = require("node:worker_threads");
const server = http.createServer((req, res) => {
  parentPort.postMessage({ request: { phase: Atomics.load(shared, 1), line: req.method + " " + req.url + (req.headers["x-skel-tab"] ? " (with tab header)" : "") } });
  res.writeHead(503); res.end();
});
server.on("connection", () => parentPort.postMessage({ connection: Atomics.load(shared, 1) }));
const settle = (state, code) => { Atomics.store(shared, 2, code); Atomics.store(shared, 0, state); Atomics.notify(shared, 0); };
server.once("error", (e) => settle(3, ["EADDRINUSE", "EACCES"].indexOf(e.code) + 1));
parentPort.on("message", (m) => {
  if (m.bind) server.listen(m.bind, "127.0.0.1", () => settle(2, 0));
  if (m.close) { server.closeAllConnections(); server.close(() => process.exit(0)); if (!server.listening) process.exit(0); }
});`;
// Counts the page's own /api/view fetches (the page calls the global fetch), so
// the evidence tells a page retry (two fetches before the copy) from a browser
// transport resend (one fetch, but a connection at the watcher).
const COUNT_FETCHES = "(() => { if (window.__skelViewFetches !== undefined) return true; window.__skelViewFetches = 0; const f = window.fetch; window.fetch = function (u) { if (String(u).includes('/api/view')) window.__skelViewFetches++; return f.apply(this, arguments); }; return true; })()";
const KEEP_ALIVE_WAIT_MS = 6000; // > Node's default server keepAliveTimeout (5000 ms)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `newPage()` returns a harness page ({ goto, eval, waitUntil, close }). Returns { ok, evidence }. */
export async function runListenerStopRow({ newPage, read, quietMs = 4000 }) {
  const log = [];
  let stopNext = false, stopped = null, stopAt = null, port = 0;
  // Shared with the watcher worker: [state, phase, bindError]; state 0 = idle,
  // 1 = bind requested, 2 = bound, 3 = bind failed.
  const PHASES = ["before-r7", "after-r7", "after-held-click"];
  const shared = new Int32Array(new SharedArrayBuffer(12));
  const connections = [], requests = [];
  let watcherBind = "not-started", watcherExit = null, fresh = null;
  const watcher = new Worker(WATCHER_SOURCE, { eval: true, workerData: { shared } });
  watcher.on("message", (m) => { if (m.connection !== undefined) connections.push(PHASES[m.connection]);
    if (m.request) requests.push(`${PHASES[m.request.phase]} ${m.request.line}`); });
  watcherExit = new Promise((resolve) => watcher.once("exit", resolve));
  let lst = null;
  const stopNow = () => {
    // 1. Close the listening socket only: the in-flight request stays open.
    const realCloseAll = http.Server.prototype.closeAllConnections;
    let server = null;
    http.Server.prototype.closeAllConnections = function () { server = this; };
    try { stopped = lst.close(); } finally { http.Server.prototype.closeAllConnections = realCloseAll; }
    // 2. Bind the watcher on the old port before anything reaches the browser.
    Atomics.store(shared, 0, 1); Atomics.notify(shared, 0);
    watcher.postMessage({ bind: port });
    Atomics.wait(shared, 0, 1, 3000);
    const state = Atomics.load(shared, 0);
    watcherBind = state === 2 ? "bound" : state === 3 ? (BIND_ERRORS[Atomics.load(shared, 2)] ?? "error") : "timeout";
    // 3. Drop the in-flight request before any response byte.
    if (server) realCloseAll.call(server);
  };
  lst = createDecisionListener({
    provider: { read: () => {
      if (stopNext) { stopNext = false; stopAt = log.length; stopNow(); }
      return read();
    } },
    observe: (e) => log.push(e),
  });
  const { origin } = await lst.start();
  port = Number(new URL(origin).port);
  try {
    const tab = await newPage();
    await tab.goto(lst.mintNavigation());
    const rendered = await tab.waitUntil("!!document.querySelector('[data-strict-capture]') && !document.getElementById('reread').disabled");

    await tab.eval(COUNT_FETCHES);
    await sleep(KEEP_ALIVE_WAIT_MS); // idle keep-alive sockets close: the Re-read opens a fresh connection
    stopNext = true;
    await tab.eval("document.getElementById('reread').click()");
    const r7Shown = await tab.waitUntil(`document.getElementById('status')?.textContent === ${JSON.stringify(R7)}`, 15000);
    if (stopped) await stopped;
    Atomics.store(shared, 1, 1); // after-r7
    await sleep(quietMs);
    const state = () => tab.eval(`(() => ({ status: document.getElementById('status')?.textContent ?? null,
      rereadDisabled: document.getElementById('reread').disabled,
      view: document.getElementById('view').childElementCount, panel: document.getElementById('decide').childElementCount }))()`);
    const afterQuiet = await state();
    const pageFetchesBeforeClick = await tab.eval("window.__skelViewFetches");
    Atomics.store(shared, 1, 2); // after-held-click
    await tab.eval("document.getElementById('reread').click()"); // held: must send nothing
    await sleep(1500);
    const afterClick = await state();
    const pageFetchesTotal = await tab.eval("window.__skelViewFetches");

    // The new tab, through a new listener on a new port, shows current state.
    fresh = createDecisionListener({ provider: { read } });
    await fresh.start();
    const tab2 = await newPage();
    await tab2.goto(fresh.mintNavigation());
    const freshRenders = await tab2.waitUntil("!!document.querySelector('[data-strict-capture]')");

    const binds = log.filter((e) => e.method === "POST" && e.url === "/api/bind");
    const held = (s) => s.status === R7 && s.rereadDisabled === true && s.view === 0 && s.panel === 0;
    const checks = { rendered, stoppedMidRequest: stopAt !== null, oldPortRebound: watcherBind === "bound", r7Shown,
      heldAfterQuiet: held(afterQuiet), heldAfterClick: held(afterClick), onePageFetch: pageFetchesTotal === 1,
      oneBind: binds.length === 1 && binds[0].status === 200, noViewAnsweredAfterStop: stopAt !== null && log.slice(stopAt).length === 0,
      freshRenders };
    return { ok: Object.values(checks).every(Boolean),
      evidence: { port, checks, watcherBind, connections, requests, pageFetchesBeforeClick, pageFetchesTotal,
        browserResend: Math.max(0, connections.length - Math.max(0, (pageFetchesTotal ?? 1) - 1)), afterQuiet, afterClick,
        listener: log.map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`) } };
  } catch (error) {
    return { ok: false, evidence: { error: String(error?.message ?? error).slice(0, 200), connections, requests } };
  } finally {
    const errors = [];
    for (const close of [() => lst.close(), () => fresh?.close(),
      async () => { watcher.postMessage({ close: true }); const t = setTimeout(() => watcher.terminate(), 3000); await watcherExit; clearTimeout(t); }]) {
      try { await close(); } catch (e) { errors.push(e); }
    }
    if (errors.length) console.error(`B22 cleanup: ${errors.map((e) => e?.message ?? e).join("; ")}`);
  }
}
