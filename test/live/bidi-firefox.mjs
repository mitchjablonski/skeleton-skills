// Minimal zero-dependency WebDriver BiDi client for headless Firefox (C19).
// For opt-in live probes only; not part of `npm test`.
//
// Firefox no longer speaks CDP, so this is the Firefox counterpart of
// cdp-pipe.mjs. It starts `firefox --headless --remote-debugging-port=0` on a
// fresh profile, reads the "WebDriver BiDi listening on ws://..." line from
// stderr and talks BiDi over Node's global WebSocket (Node 22+, or Node 20
// with --experimental-websocket). Unlike the CDP pipe, the BiDi endpoint is a
// loopback TCP port, so other local processes could try to attach while the
// probe runs; Firefox accepts one session at a time and the probe holds it.
// Fixture probes only.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SEND_TIMEOUT_MS = 30000;
const LISTENING = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/;

// Fresh-profile prefs: no first-run pages, no background update, telemetry,
// Safe Browsing or captive-portal traffic. None of them touch web security
// (CSP, Fetch Metadata, cookies and same-origin rules stay at their defaults).
const PREFS = {
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "browser.startup.page": 0,
  "browser.aboutwelcome.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.healthreport.uploadEnabled": false,
  "toolkit.telemetry.enabled": false,
  "toolkit.telemetry.unified": false,
  "app.update.disabledForTesting": true,
  "app.normandy.enabled": false,
  "browser.safebrowsing.malware.enabled": false,
  "browser.safebrowsing.phishing.enabled": false,
  "browser.safebrowsing.downloads.enabled": false,
  "network.captive-portal-service.enabled": false,
  "network.connectivity-service.enabled": false,
  "extensions.update.enabled": false,
  "browser.newtabpage.enabled": false,
};

function removeDir(dir) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { /* child processes may still be exiting */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  return !fs.existsSync(dir);
}

/** Unwrap a BiDi RemoteValue (enough for the probes' JSON round trip). */
function remote(v) {
  if (!v) return undefined;
  if (v.type === "undefined") return undefined;
  if (v.type === "null") return null;
  return v.value;
}

function waitForSocket(ws, proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    const opened = () => finish();
    const failed = () => finish(new Error("Firefox BiDi connection closed before opening"));
    const timer = setTimeout(() => finish(new Error(`BiDi connection did not open within ${timeoutMs} ms`)), timeoutMs);
    function finish(error) {
      clearTimeout(timer);
      ws.removeEventListener("open", opened);
      ws.removeEventListener("error", failed);
      ws.removeEventListener("close", failed);
      proc.off("exit", failed);
      if (error) reject(error);
      else resolve();
    }
    ws.addEventListener("open", opened);
    ws.addEventListener("error", failed);
    ws.addEventListener("close", failed);
    proc.once("exit", failed);
    if (proc.exitCode !== null || proc.signalCode !== null) failed();
  });
}

/**
 * Launch headless Firefox on a fresh profile (or `profile`, kept on close) and
 * open a BiDi session. DISPLAY and WAYLAND_DISPLAY are removed from its
 * environment so it can only run headless.
 */
export async function launchFirefox(firefox, { profile: keepProfile = null, timeoutMs = 30000 } = {}) {
  if (typeof WebSocket !== "function") throw new Error("global WebSocket missing: use Node 22+ or --experimental-websocket");
  const profile = keepProfile ?? fs.mkdtempSync(path.join(os.tmpdir(), "skel-bidi-"));
  const env = { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1" };
  delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  let proc;
  try {
    if (!keepProfile) fs.writeFileSync(path.join(profile, "user.js"),
      Object.entries(PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(""));
    proc = spawn(firefox, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port=0", "about:blank"],
      { stdio: ["ignore", "ignore", "pipe"], env });
  } catch (e) { if (!keepProfile) removeDir(profile); throw e; }
  let stderr = "";
  const cleanupProc = async () => {
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => {
        const t = setTimeout(() => { proc.kill("SIGKILL"); r(); }, 5000);
        proc.once("exit", () => { clearTimeout(t); r(); });
      });
    }
    if (!keepProfile && !removeDir(profile)) console.error(`warning: could not remove ${profile}`);
  };
  let wsUrl;
  try {
    wsUrl = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no BiDi listening line within ${timeoutMs} ms: ${stderr.slice(-400)}`)), timeoutMs);
      proc.stderr.on("data", (c) => {
        stderr += c.toString("utf8");
        if (stderr.length > 65536) stderr = stderr.slice(-32768);
        const m = LISTENING.exec(stderr);
        if (m) { clearTimeout(t); resolve(m[1]); }
      });
      proc.once("error", (e) => { clearTimeout(t); reject(e); });
      proc.once("exit", (code, sig) => { clearTimeout(t); reject(new Error(`firefox exited (${code ?? sig}): ${stderr.slice(-400)}`)); });
    });
    if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(wsUrl)) throw new Error(`unexpected BiDi endpoint ${wsUrl}`);
  } catch (e) { await cleanupProc(); throw e; }

  let ws;
  try {
    ws = new WebSocket(`${wsUrl}/session`);
    await waitForSocket(ws, proc, timeoutMs);
  } catch (error) {
    try { ws?.close(); } catch {}
    await cleanupProc();
    throw error;
  }
  let id = 0, dead = null;
  const pending = new Map(), listeners = new Set();
  const failAll = (err) => { dead ??= err; for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err); } pending.clear(); };
  proc.on("exit", (code, sig) => failAll(new Error(`firefox exited (${code ?? sig})`)));
  ws.addEventListener("close", () => failAll(new Error("BiDi socket closed")));
  ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")); } catch { return; }
    if (msg.type === "event") { for (const l of listeners) l(msg); return; }
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const { resolve, reject, timer, method } = pending.get(msg.id); pending.delete(msg.id); clearTimeout(timer);
      msg.type === "error" ? reject(new Error(`BiDi ${method}: ${msg.error}: ${msg.message}`)) : resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const msg = { id: ++id, method, params };
    const timer = setTimeout(() => { pending.delete(msg.id); reject(new Error(`BiDi ${method} timed out`)); }, SEND_TIMEOUT_MS);
    pending.set(msg.id, { resolve, reject, timer, method });
    ws.send(JSON.stringify(msg));
  });
  const on = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

  // Per-context records: document responses (with headers) and CSP console text.
  const documents = new Map(), consoleCsp = new Map();
  const push = (map, ctx, v) => { if (!map.has(ctx)) map.set(ctx, []); map.get(ctx).push(v); };
  on((m) => {
    if (m.method === "network.responseCompleted" && m.params.navigation) {
      const headers = {};
      for (const h of m.params.response.headers ?? []) headers[h.name.toLowerCase()] = h.value?.value ?? "";
      push(documents, m.params.context, { url: m.params.response.url, status: m.params.response.status, headers });
    }
    if (m.method === "log.entryAdded") {
      const text = m.params.text ?? "";
      if (/Content.Security.Policy|Trusted Type/i.test(text)) push(consoleCsp, m.params.source?.context, text);
    }
  });

  async function close() {
    if (!dead) { try { await send("browser.close"); } catch {} }
    try { ws.close(); } catch {}
    await cleanupProc();
  }

  let product = "";
  try {
    const s = await send("session.new", { capabilities: {} });
    product = `${s.capabilities.browserName} ${s.capabilities.browserVersion}`;
    await send("session.subscribe", { events: ["network.responseCompleted", "log.entryAdded"] });
    // Every document records its own CSP violation events for the probes to
    // read. This runs in the page realm before page scripts; it adds one
    // read-only global and no script source, so it can't make a page less inert.
    await send("script.addPreloadScript", { functionDeclaration: `() => {
      const seen = [];
      Object.defineProperty(window, "__skelCspViolations", { value: seen });
      window.addEventListener("securitypolicyviolation", (e) => seen.push(e.effectiveDirective + " " + (e.blockedURI || "")), true);
    }` });
  } catch (e) { await close(); throw e; }

  /** Open a tab; returns helpers bound to its browsing context. */
  async function newPage() {
    const { context } = await send("browsingContext.create", { type: "tab" });
    const page = {
      context, send,
      get documents() { return documents.get(context) ?? []; },
      get consoleCsp() { return consoleCsp.get(context) ?? []; },
      async goto(url) { await send("browsingContext.navigate", { context, url, wait: "complete" }); },
      async reload() { await send("browsingContext.reload", { context, wait: "complete" }); },
      async traverse(delta) { await send("browsingContext.traverseHistory", { context, delta }); },
      /** Evaluate an expression in the page (awaiting promises); the value comes back through JSON. */
      async eval(expression) {
        const r = await send("script.evaluate", {
          expression: `(async () => { const v = await (${expression}\n); return v === undefined ? undefined : JSON.stringify(v); })()`,
          target: { context }, awaitPromise: true, resultOwnership: "none", userActivation: false });
        if (r.type === "exception") throw new Error(r.exceptionDetails?.text ?? "page exception");
        const s = remote(r.result);
        return s === undefined ? undefined : JSON.parse(s);
      },
      async waitUntil(expression, ms = 10000) {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (await page.eval(expression).catch(() => false)) return true; await new Promise((r) => setTimeout(r, 100)); }
        return false;
      },
      async close() { try { await send("browsingContext.close", { context }); } catch {} },
    };
    return page;
  }

  return { send, on, newPage, close, product, profile };
}
