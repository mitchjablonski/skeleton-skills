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
// Verdict, from the watcher's ground truth: no connection after the R7 copy
// or after the held click, in any browser; before the copy at most
// `allowResend` connections (the harness passes Chrome 0, Firefox 1), each
// carrying exactly the dropped GET /api/view with the same x-skel-tab (read
// from the listener's own request stream via diagnostics_channel). Those are
// recorded as `browserResend`. The page must show the R7 copy and keep
// Re-read held. A count of the page's own fetches (a wrapper on its global
// fetch) is supporting evidence only: XHR, a Request object or an early
// captured fetch escape it. The listener itself must have seen exactly one
// bind.
//
// watcherMode "reset" (row B22r) resets each watcher connection instead of
// answering 503, so a browser resend makes the page's fetch reject and the
// fetch-error path runs. If the old port can't be bound (EADDRINUSE: the listener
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

import diagnostics from "node:diagnostics_channel";
import http from "node:http";
import { Worker } from "node:worker_threads";
import { createDecisionListener } from "../../lib/strict-decision-listener.mjs";

export const B22_NAME = "listener stops mid-request (during Re-read): the old tab shows the R7 reopen copy, clears the capture and holds Re-read; a watcher bound on the old port at the moment of the stop, answering 503, gets no connection after the copy or after a click on the held Re-read, and before the copy at most the browser's allowance (Chrome 0, Firefox 1), each carrying exactly the dropped GET /api/view with its tab; the listener saw one bind; a new listener serves a fresh tab";
export const B22R_NAME = "B22 with the watcher resetting each connection (RST, no response) instead of answering 503, so a resend makes the page's fetch reject; same checks and per-browser allowance";

const R7 = "The connection to the decision page failed, so nothing is shown and Re-read is held. This page can't tell whether the service stopped or restarted. Reopen the decision page from the terminal tab showing the SKELETON STRICT CONTROL banner.";
const BIND_ERRORS = ["error", "EADDRINUSE", "EACCES"];
// The watcher: binds 127.0.0.1:<old port> when asked, answers 503, and reports
// every TCP connection and request, tagged with the phase in shared[1].
const WATCHER_SOURCE = `
const http = require("node:http");
const { parentPort, workerData: { shared, mode } } = require("node:worker_threads");
const nowMs = () => Number(process.hrtime.bigint() / 1000000n) + 1;
const socketIds = new WeakMap();
let nextId = 0;
const server = http.createServer((req, res) => {
  parentPort.postMessage({ request: { id: socketIds.get(req.socket), phase: Atomics.load(shared, 1), at: nowMs(), port: req.socket.remotePort, method: req.method, url: req.url, tab: req.headers["x-skel-tab"] ?? null } });
  if (mode === "reset") return req.socket.resetAndDestroy(); // RST, no response byte
  // Connection: close, so a later request can't ride this connection unseen.
  res.writeHead(503, { connection: "close" }); res.end();
});
server.on("connection", (socket) => {
  socketIds.set(socket, ++nextId);
  parentPort.postMessage({ id: nextId, connection: Atomics.load(shared, 1), at: nowMs(), port: socket.remotePort });
});
const settle = (state, code) => { Atomics.store(shared, 2, code); Atomics.store(shared, 0, state); Atomics.notify(shared, 0); };
server.once("error", (e) => settle(3, ["EADDRINUSE", "EACCES"].indexOf(e.code) + 1));
parentPort.on("message", (m) => {
  if (m.bind) server.listen(m.bind, "127.0.0.1", () => settle(2, 0));
  if (m.close) { server.closeAllConnections(); server.close(() => process.exit(0)); if (!server.listening) process.exit(0); }
});`;
// Counts the page's own /api/view fetches (the page calls the global fetch), so
// the evidence tells a page retry (two fetches before the copy) from a browser
// transport resend (one fetch, but a connection at the watcher).
// Supporting evidence only: a retry through XHR, a Request object or a fetch
// captured before this wrapper escapes it. The verdict comes from the watcher.
const COUNT_FETCHES = "(() => { if (window.__skelViewFetches !== undefined) return true; window.__skelViewFetches = 0; const f = window.fetch; window.fetch = function (u) { if (String(u).includes('/api/view')) window.__skelViewFetches++; return f.apply(this, arguments); }; return true; })()";
const KEEP_ALIVE_WAIT_MS = 6000; // > Node's default server keepAliveTimeout (5000 ms)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n) + 1;
// Exception evidence keeps only an error's name and code, and only when each
// has the shape of a JavaScript error name (letters only, at most 24) or a
// Node or system error code (ERR_ or undici's UND_ERR_ plus capitals, digits
// and underscores, Node's ABORT_ERR, or E plus 2 to 15 capitals). The protection is the narrow character set plus the
// short caps: a base64url tab token or nonce has lower case, digits or hyphens
// and is 43 characters long, so neither it nor a usable prefix of it fits.
// Messages and stacks are never recorded.
const ERROR_NAME_RE = /^[A-Z][A-Za-z]{0,23}$/;
const ERROR_CODE_RE = /^(?:ERR_[A-Z0-9_]{1,40}|UND_ERR_[A-Z_]{1,40}|ABORT_ERR|E[A-Z]{2,15})$/;
const shaped = (value, re) => value === undefined || value === null ? null
  : typeof value === "string" && re.test(value) ? value : "unrecognized";
// Per-connection exception evidence: phase, ms since the stop, and how many
// requests arrived on it. Built from fixed fields only, never a tab, URL or port.
export function connectionDetail(connectionRecords, requests, stopAtMs) {
  return connectionRecords.map((c) => ({ phase: c.phase, atMs: stopAtMs ? c.at - stopAtMs : null,
    requests: requests.filter((r) => r.id === c.id).length }));
}
export function errorShape(error) {
  return { name: shaped(error?.name, ERROR_NAME_RE), code: shaped(error?.code, ERROR_CODE_RE) };
}

// Every permitted connection needs its own matching request. A connection
// that closed before sending headers cannot be classified as a resend.
export function withinResendAllowance(ids, requests, droppedTab, allowance) {
  if (ids.length > allowance || ids.length !== requests.length) return false;
  const unmatched = new Set(ids);
  return unmatched.size === ids.length && requests.every((r) =>
    unmatched.delete(r.id) && r.method === "GET" && r.url === "/api/view"
    && typeof droppedTab === "string" && r.tab === droppedTab);
}

/**
 * `newPage()` returns a harness page ({ goto, eval, waitUntil, close }). Returns { ok, evidence }.
 * `createListener` (default createDecisionListener) and `keepAliveWaitMs` are
 * offline-test seams: the live harnesses pass neither.
 */
export async function runListenerStopRow({ newPage, read, quietMs = 4000, watcherMode = "503", allowResend = 0,
  createListener = createDecisionListener, keepAliveWaitMs = KEEP_ALIVE_WAIT_MS }) {
  if (!["503", "reset"].includes(watcherMode) || !Number.isInteger(allowResend) || allowResend < 0) throw new TypeError("B22 options");
  if (typeof createListener !== "function" || !Number.isInteger(keepAliveWaitMs) || keepAliveWaitMs < 0) throw new TypeError("B22 options");
  const log = [];
  let stopNext = false, stopped = null, stopAt = null, port = 0;
  // Shared with the watcher worker: [state, phase, bindError]; state 0 = idle,
  // 1 = bind requested, 2 = bound, 3 = bind failed.
  const PHASES = ["before-r7", "after-r7", "after-held-click"];
  const shared = new Int32Array(new SharedArrayBuffer(12));
  const connections = [], requests = [];
  let watcherBind = "not-started", watcherExit = null, fresh = null;
  const watcher = new Worker(WATCHER_SOURCE, { eval: true, workerData: { shared, mode: watcherMode } });
  const connectionLog = [], earlyIds = [], connectionRecords = [];
  let stopAtMs = 0;
  // A fixed label for the step in progress, reported if the row throws.
  let step = "listener-start";
  watcher.on("message", (m) => {
    if (m.connection === 0) earlyIds.push(m.id);
    if (m.connection !== undefined) {
      connections.push(PHASES[m.connection]);
      connectionLog.push(`${PHASES[m.connection]} +${m.at - stopAtMs}ms :${m.port}`);
      connectionRecords.push({ id: m.id, phase: PHASES[m.connection], at: m.at });
    }
    if (m.request) requests.push(m.request);
  });
  // The dropped request's tab, read from the listener's own request stream.
  let listenerHost = null, lastViewTab = null, droppedTab = null;
  const onRequest = ({ request }) => {
    if (request.headers.host === listenerHost && request.url === "/api/view") lastViewTab = request.headers["x-skel-tab"] ?? null;
  };
  diagnostics.subscribe("http.server.request.start", onRequest);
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
  // The worker and the subscription already exist, so the listener is created
  // and started inside the try: a refused start still reaches the sanitized
  // exception evidence and the finally that releases them.
  try {
    lst = createListener({
      provider: { read: () => {
        if (stopNext) { stopNext = false; stopAt = log.length; droppedTab = lastViewTab; stopAtMs = monotonicMs(); stopNow(); }
        return read();
      } },
      observe: (e) => log.push(e),
    });
    const { origin } = await lst.start();
    port = Number(new URL(origin).port);
    listenerHost = new URL(origin).host;
    step = "open-tab";
    const tab = await newPage();
    step = "navigate";
    await tab.goto(lst.mintNavigation());
    step = "wait-render";
    const rendered = await tab.waitUntil("!!document.querySelector('[data-strict-capture]') && !document.getElementById('reread').disabled");

    step = "count-fetches";
    await tab.eval(COUNT_FETCHES);
    step = "keep-alive-wait";
    await sleep(keepAliveWaitMs); // idle keep-alive sockets close: the Re-read opens a fresh connection
    stopNext = true;
    step = "click-reread";
    await tab.eval("document.getElementById('reread').click()");
    step = "wait-r7";
    const r7Shown = await tab.waitUntil(`document.getElementById('status')?.textContent === ${JSON.stringify(R7)}`, 15000);
    step = "await-stop";
    if (stopped) await stopped;
    step = "quiet";
    Atomics.store(shared, 1, 1); // after-r7
    await sleep(quietMs);
    const state = () => tab.eval(`(() => ({ status: document.getElementById('status')?.textContent ?? null,
      rereadDisabled: document.getElementById('reread').disabled,
      view: document.getElementById('view').childElementCount, panel: document.getElementById('decide').childElementCount }))()`);
    const afterQuiet = await state();
    const pageFetchesBeforeClick = await tab.eval("window.__skelViewFetches");
    step = "held-click";
    Atomics.store(shared, 1, 2); // after-held-click
    await tab.eval("document.getElementById('reread').click()"); // held: must send nothing
    await sleep(1500);
    const afterClick = await state();
    const pageFetchesTotal = await tab.eval("window.__skelViewFetches");

    // The new tab, through a new listener on a new port, shows current state.
    step = "fresh-listener";
    fresh = createListener({ provider: { read } });
    await fresh.start();
    step = "fresh-render";
    const tab2 = await newPage();
    await tab2.goto(fresh.mintNavigation());
    const freshRenders = await tab2.waitUntil("!!document.querySelector('[data-strict-capture]')");

    step = "verdict";
    const binds = log.filter((e) => e.method === "POST" && e.url === "/api/bind");
    const held = (s) => s.status === R7 && s.rereadDisabled === true && s.view === 0 && s.panel === 0;
    // The verdict is the watcher's: nothing after the R7 copy, and before it
    // at most `allowResend` connections (the browser's own resend), each
    // carrying exactly the dropped GET /api/view with the same tab.
    // Connections and requests are both counted: either alone can hide a retry.
    const earlyRequests = requests.filter((r) => r.phase === 0);
    const early = Math.max(earlyIds.length, earlyRequests.length);
    const checks = { rendered, stoppedMidRequest: stopAt !== null, oldPortRebound: watcherBind === "bound", r7Shown,
      heldAfterQuiet: held(afterQuiet), heldAfterClick: held(afterClick),
      noConnectionAfterR7: connections.every((p) => p === "before-r7") && requests.every((r) => r.phase === 0),
      resendWithinAllowance: withinResendAllowance(earlyIds, earlyRequests, droppedTab, allowResend),
      oneBind: binds.length === 1 && binds[0].status === 200, noViewAnsweredAfterStop: stopAt !== null && log.slice(stopAt).length === 0,
      freshRenders };
    const tabOf = (r) => r.tab === null ? "no tab" : r.tab === droppedTab ? "dropped request's tab" : "another tab";
    return { ok: Object.values(checks).every(Boolean),
      evidence: { watcherMode, allowResend, port, checks, watcherBind, connections,
        requests: requests.map((r) => `${PHASES[r.phase]} +${r.at - stopAtMs}ms :${r.port} ${r.method} ${r.url} (${tabOf(r)})`), connectionLog,
        browserResend: early, pageFetchesBeforeClick, pageFetchesTotal, afterQuiet, afterClick,
        listener: log.map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`) } };
  } catch (error) {
    // Raw requests carry the tab header, and browser errors can include the
    // navigation URL with its #n= nonce. So the exception path records only
    // fixed labels, a shape-checked error name and code, and per-connection
    // phase, timing and request counts: never a message, URL, header value or token.
    const counts = Object.fromEntries(PHASES.map((p) => [p, connections.filter((c) => c === p).length]));
    return { ok: false, evidence: { watcherMode, error: "listener-stop-row-failed", step, errorName: errorShape(error).name,
      errorCode: errorShape(error).code, watcherBind, connections, connectionCounts: counts,
      connectionDetail: connectionDetail(connectionRecords, requests, stopAtMs),
      requestCount: requests.length } };
  } finally {
    diagnostics.unsubscribe("http.server.request.start", onRequest);
    const errors = [];
    for (const close of [() => lst?.close(), () => fresh?.close(),
      async () => { watcher.postMessage({ close: true }); const t = setTimeout(() => watcher.terminate(), 3000); await watcherExit; clearTimeout(t); }]) {
      try { await close(); } catch (e) { errors.push(e); }
    }
    if (errors.length) console.error(`B22 cleanup: ${errors.map((e) => e?.message ?? e).join("; ")}`);
  }
}
