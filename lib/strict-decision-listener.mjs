// #77: PROTOTYPE protected decision listener (host side, Node).
//
// MOCK ONLY: the only importer in lib is the #75 launcher's listener worker,
// and no launcher slot uses that. Nothing in skel starts this.
// It implements the request checks of docs/strict-decision-page.md (b) so they
// can be tested in a real browser, and serves the read-only capture view. It
// has NO decision, approve, reshape, finalize or Recapture route: submit stays
// disabled. It authenticates no human. A mock provider is plumbing only.
//
// What it is NOT (all still open, see docs/strict-decision-listener.md):
//   - not started by any launcher, and not proven unreachable from the agent
//     (#75 owns that; this binds 127.0.0.1 in whatever netns runs it);
//   - not the control channel: `mintNavigation()` stands in for the trusted
//     launcher window that opens the browser;
//   - not a source of truth: `provider.read()` must, in production, come from
//     the protected V2 authority store and immutable capture store (#76).
//
// Request rules (every request):
//   - HTTP/1.1, exact `Host: 127.0.0.1:<port>`; anything else 421/400.
//   - Fetch Metadata required. The document needs Sec-Fetch-Site `none`,
//     mode `navigate`, dest `document`. Everything else needs `same-origin`.
//   - Non-GET needs exact `Origin: http://127.0.0.1:<port>` and JSON.
//   - OPTIONS (preflight) and every other method refuse; no CORS headers ever.
//   - Cookies are ignored. Responses carry a strict CSP, no framing, no-store,
//     no-referrer and same-origin resource policy.
//   - API reads need the in-memory tab binding header from POST /api/bind,
//     which consumes a one-time navigation nonce. Only the latest bound tab is
//     live; minting or binding again revokes the earlier ones.
//   - Responses are authenticated to the page (#77/C14). /api/bind also
//     returns a per-tab view key that the page keeps in memory and never
//     sends. Every /api/view and /api/state response carries
//     `x-skel-mac: HMAC-SHA256(viewKey, "<status>\n<path>\n<tab>\n<request>\n" + body)`,
//     where <path> is the route answered and <request> is the fresh per-load
//     `x-skel-req` nonce the page sent.
//     The listener checks only its shape and echoes nothing; the MAC alone
//     carries it, so a response from an earlier load never verifies again. A process
//     that takes the port after this listener stops sees only the tab header
//     of a resent request, never the key, so it can't produce a view the page
//     accepts. close() forgets the live tab, pending nonces and the key secret.

import http from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { buildStrictCaptureViewModel } from "./strict-capture-view-model.mjs";
import { isWindowPhrase, parseStrictCaptureBinding, STRICT_CAPTURE_BINDING_KEYS } from "./strict-capture-view-dom.mjs";
import { CONTROL_TAB, parseDecisionCodes, parseLostOutcome } from "./strict-decision-codes.mjs";

export const DECISION_LISTENER_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
  + "img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";
export const TAB_HEADER = "x-skel-tab";
export const MAC_HEADER = "x-skel-mac";
export const REQUEST_HEADER = "x-skel-req";
const NONCE_TTL_MS = 2 * 60 * 1000;
const MAX_BODY = 1024;

// Fixed assets only: no project-derived path is ever served.
const ASSETS = Object.freeze({
  "/assets/strict-decision-app.mjs": ["strict-decision-app.mjs", "text/javascript; charset=utf-8", "script"],
  "/assets/strict-capture-view-dom.mjs": ["strict-capture-view-dom.mjs", "text/javascript; charset=utf-8", "script"],
  "/assets/review-decision.mjs": ["review-decision.mjs", "text/javascript; charset=utf-8", "script"],
  "/assets/strict-protocol.mjs": ["strict-protocol.mjs", "text/javascript; charset=utf-8", "script"],
  "/assets/strict-decision-codes.mjs": ["strict-decision-codes.mjs", "text/javascript; charset=utf-8", "script"],
  "/assets/strict-decision.css": ["strict-decision.css", "text/css; charset=utf-8", "style"],
});

// The browser module graph imports "./review-decision.mjs" etc. relative to
// /assets/, so file names map 1:1. The shell loads one module and one sheet.
// A refused document request (reload, framing, link from another origin) gets
// a static, script-free page instead of raw JSON. Same headers, still 403.
const REFUSED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Skeleton decision (prototype)</title></head>
<body><p>This page can only be opened from ${CONTROL_TAB}. Reopen the decision page from there.</p></body></html>`;

const SHELL = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Skeleton decision (prototype)</title>
<link rel="stylesheet" href="/assets/strict-decision.css">
<script type="module" src="/assets/strict-decision-app.mjs"></script></head>
<body><main><h1>Skeleton decision page (prototype)</h1>
<p id="status" role="status">Loading…</p>
<p id="window-phrase" hidden></p>
<p class="disabled-note">This page is read-only. If a decision code is offered, type it only in ${CONTROL_TAB}.</p>
<p><button id="reread" type="button" disabled>Re-read</button></p>
<p class="code-rule">Real decision codes appear only in the double-bordered panel above the capture. Any code-like text inside the capture is part of the snapshot, not a code.</p>
<section id="decide" class="decide" aria-live="polite"></section>
<div id="view"></div></main></body></html>`;

const token = () => randomBytes(32).toString("base64url");
// Tokens are 43 base64url characters. Shape-check first so a non-ASCII value
// can't make timingSafeEqual throw on a byte-length mismatch.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const same = (a, b) => typeof a === "string" && typeof b === "string" && TOKEN_RE.test(a) && TOKEN_RE.test(b)
  && timingSafeEqual(Buffer.from(a, "ascii"), Buffer.from(b, "ascii"));
// Cookies set by any 127.0.0.1 origin (cookies ignore the port) reach this
// listener. Browsers allow ~180 cookies x 4 KiB per host, so the header limit
// must exceed that or a cookie bomb from the review origin takes the page down.
export const MAX_HEADER_BYTES = 1024 * 1024;

/**
 * Create (not start) a prototype listener.
 *   provider: { read() -> { binding, capture, codes?, outcome? } } — the registered V2
 *             binding, the persisted capture it names, and (H3 proposal)
 *             authority-issued codes for that exact state. Called on each read.
 *             outcome (sts-p09u): { state: "unknown", reason } when an earlier
 *             decision's outcome can't be known; every code is then withheld.
 *   now:      optional clock for tests.
 *   observe:  optional ({ method, url, status, code }) callback for test
 *             probes. Never given headers or bodies.
 * Returns { start() -> Promise<{origin}>, mintNavigation() -> url,
 *           mintWindowNavigation(expectedBinding, { windowPhrase? }) -> { url, takeView, isCurrent }, close(), origin }.
 */
export function createDecisionListener({ provider, now = Date.now, observe = null } = {}) {
  if (!provider || typeof provider.read !== "function") throw new TypeError("provider.read required");
  let origin = null, host = null;
  let nonces = new Map(); // nonce -> expiry; only the latest mint is kept
  let liveTab = null;
  let windowNavigation = null;
  // View keys derive from a per-instance secret, so a refusal for an earlier
  // tab of this instance can still be authenticated. close() replaces it.
  let keySecret = randomBytes(32);
  const viewKeyFor = (tab) => createHmac("sha256", keySecret).update("skel-view-key\n").update(tab, "ascii").digest();
  // request = { path, nonce }: the route answered and the page's per-load nonce,
  // so a /api/state answer can't verify as a /api/view answer, or vice versa.
  const macFor = (tab, request, status, body) => createHmac("sha256", viewKeyFor(tab))
    .update(`${status}\n${request.path}\n${tab}\n${request.nonce}\n`, "ascii").update(body).digest("base64url");

  const assetBody = new Map();
  for (const [route, [file]] of Object.entries(ASSETS))
    assetBody.set(route, fs.readFileSync(new URL(`./${file}`, import.meta.url)));

  const base = {
    "content-security-policy": DECISION_LISTENER_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
  };
  const send = (res, status, type, body) => {
    res.writeHead(status, { ...base, "content-type": type, "content-length": Buffer.byteLength(body) });
    res.end(body);
  };
  const json = (res, status, value) => send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
  const refuse = (res, status, code) => { res.skelCode = code; json(res, status, { error: code }); };
  // A view-route response the page may render, MACed for the tab it answers.
  const authed = (res, status, value, tab, request) => {
    const body = Buffer.from(JSON.stringify(value), "utf8");
    res.writeHead(status, { ...base, "content-type": "application/json; charset=utf-8", "content-length": body.length,
      [MAC_HEADER]: macFor(tab, request, status, body) });
    res.end(body);
  };
  const refuseAuthed = (res, status, code, tab, request) => { res.skelCode = code; authed(res, status, { error: code }, tab, request); };

  function handle(req, res) {
    const h = req.headers;
    if (req.httpVersion !== "1.1") return refuse(res, 505, "http-version");
    // Exactly one Host header, exactly our authority (Node keeps only the first).
    let hosts = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === "host") hosts++;
    if (hosts !== 1 || h.host !== host) return refuse(res, 421, "host");
    const site = h["sec-fetch-site"], mode = h["sec-fetch-mode"], dest = h["sec-fetch-dest"];
    if (typeof site !== "string") return refuse(res, 403, "fetch-metadata");
    const url = req.url ?? "";

    if (req.method === "GET" && url === "/") {
      if (site !== "none" || mode !== "navigate" || dest !== "document") {
        res.skelCode = "document-site";
        return send(res, 403, "text/html; charset=utf-8", REFUSED_PAGE);
      }
      return send(res, 200, "text/html; charset=utf-8", SHELL);
    }
    if (site !== "same-origin") return refuse(res, 403, "same-origin-required");

    if (req.method === "GET" && Object.hasOwn(ASSETS, url)) {
      if (dest !== ASSETS[url][2]) return refuse(res, 403, "asset-dest");
      return send(res, 200, ASSETS[url][1], assetBody.get(url));
    }
    if (req.method === "POST" && url === "/api/bind") return bind(req, res);
    if (req.method === "GET" && (url === "/api/view" || url === "/api/state")) {
      const presented = h[TAB_HEADER];
      // The per-load request nonce: shape-checked only, never stored or echoed.
      const nonce = typeof h[REQUEST_HEADER] === "string" && TOKEN_RE.test(h[REQUEST_HEADER]) ? h[REQUEST_HEADER] : null;
      const request = nonce && { path: url, nonce };
      if (!liveTab || !same(presented, liveTab)) {
        // Any well-formed tab, not only an earlier tab of this instance, gets a
        // refusal MACed under the key derived for that tab, so a replaced tab's
        // page can say it was replaced. This lets anyone obtain a MAC for
        // exactly this 403 body, nothing else: status and body are covered.
        // A malformed tab or request nonce is refused unauthenticated.
        return typeof presented === "string" && TOKEN_RE.test(presented) && request
          ? refuseAuthed(res, 403, "tab-binding", presented, request) : refuse(res, 403, "tab-binding");
      }
      if (!request) return refuse(res, 400, "request-nonce");
      return view(res, url === "/api/state", request);
    }
    if (req.method !== "GET" && req.method !== "POST") return refuse(res, 405, "method");
    return refuse(res, 404, "not-found");
  }

  function bind(req, res) {
    const h = req.headers;
    if (h.origin !== origin) return refuse(res, 403, "origin");
    if (!/^application\/json(;\s*charset=utf-8)?$/i.test(h["content-type"] ?? "")) return refuse(res, 415, "content-type");
    const chunks = []; let size = 0, over = false;
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { over = true; req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { finish(); } catch { if (!res.headersSent) refuse(res, 500, "internal"); } });
    const finish = () => {
      if (over) return;
      let nonce;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1) throw 0;
        nonce = body.nonce;
      } catch { return refuse(res, 400, "body"); }
      let match = null;
      for (const [n, expiry] of nonces) if (same(nonce, n)) match = [n, expiry];
      if (!match || match[1] <= now()) return refuse(res, 403, "nonce");
      nonces = new Map(); // one-time: consumed, and no other pending nonce survives
      liveTab = token();  // earlier tabs stop being live
      return json(res, 200, { tab: liveTab, key: viewKeyFor(liveTab).toString("base64url") });
    };
    req.on("error", () => {});
  }

  // One provider read yields the capture, its binding and any codes, so codes
  // always travel in the same response as the capture they bind (H3 proposal).
  function view(res, stateOnly, request) {
    const navigation = stateOnly ? null : windowNavigation;
    const tab = liveTab;
    if (navigation) {
      navigation.viewAttempt++;
      navigation.viewFinished = false;
    }
    const attempt = navigation?.viewAttempt;
    let model, codes, lost;
    try {
      const read = provider.read();
      model = buildStrictCaptureViewModel({ binding: read.binding, capture: read.capture });
      // sts-p09u: an earlier decision whose outcome is unknown withholds every
      // code, whatever the provider sent: a fresh code beside an unknown
      // outcome invites a second decision.
      lost = parseLostOutcome(read.outcome);
      codes = lost ? {} : parseDecisionCodes(read.codes ?? {}, model);
    } catch (e) {
      return refuseAuthed(res, 503, typeof e?.code === "string" && /^VIEW_[A-Z]+$/.test(e.code) ? e.code : "unavailable", tab, request);
    }
    // Codes that don't bind this capture are dropped (never shown); the capture
    // itself is still served, and the page says codes were withheld.
    const codesDropped = codes === null;
    const matchesWindow = navigation && windowNavigation === navigation && liveTab === tab
      && STRICT_CAPTURE_BINDING_KEYS.every((key) => model.binding[key] === navigation.binding[key]);
    if (matchesWindow) {
      res.once("finish", () => {
        if (res.statusCode === 200 && windowNavigation === navigation && liveTab === tab && navigation.viewAttempt === attempt)
          navigation.viewFinished = true;
      });
    }
    const phrase = matchesWindow ? navigation.windowPhrase : undefined;
    return authed(res, 200, stateOnly ? { binding: model.binding }
      : { view: model, codes: codes ?? {}, codesDropped, ...(lost ? { outcome: lost } : {}),
        ...(phrase === undefined ? {} : { windowPhrase: phrase }) }, tab, request);
  }

  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    if (observe) res.on("finish", () => { try { observe({ method: req.method, url: req.url, status: res.statusCode, code: res.skelCode ?? null }); } catch {} });
    // No request may take the process down: an unexpected throw is a 500.
    try { handle(req, res); } catch { if (!res.headersSent) refuse(res, 500, "internal"); else res.destroy(); }
  });
  server.on("clientError", (_e, socket) => { try { socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n"); } catch {} });

  function mintNavigation(navigation) {
    if (!origin) throw new Error("listener not started");
    const n = token();
    nonces = new Map([[n, now() + NONCE_TTL_MS]]);
    liveTab = null;
    windowNavigation = navigation;
    return `${origin}/#n=${n}`;
  }

  return {
    get origin() { return origin; },
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address();
          origin = `http://127.0.0.1:${port}`;
          host = `127.0.0.1:${port}`;
          resolve({ origin });
        });
      });
    },
    /** Control-channel stand-in: a fresh one-time URL; earlier nonces and tabs die. */
    mintNavigation() { return mintNavigation(null); },
    /** Host-only, one-shot observation of a completed view for this exact binding. */
    mintWindowNavigation(expectedBinding, { windowPhrase } = {}) {
      if (!server.listening) throw new Error("listener not started");
      const binding = parseStrictCaptureBinding(expectedBinding);
      if (!binding) throw new TypeError("invalid expected capture binding");
      if (windowPhrase !== undefined && !isWindowPhrase(windowPhrase)) throw new TypeError("invalid window phrase");
      const navigation = { binding, windowPhrase, viewAttempt: 0, viewFinished: false, taken: false };
      const url = mintNavigation(navigation);
      return Object.freeze({
        url,
        takeView() {
          if (windowNavigation !== navigation || !navigation.viewFinished || navigation.taken) return false;
          navigation.taken = true;
          return true;
        },
        isCurrent() { return windowNavigation === navigation && liveTab !== null && navigation.viewFinished; },
      });
    },
    close() {
      // A start() after close() must not accept anything minted before it.
      windowNavigation = null;
      liveTab = null;
      nonces = new Map();
      keySecret = randomBytes(32);
      return new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    },
  };
}
