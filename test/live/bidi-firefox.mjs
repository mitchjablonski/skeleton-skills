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
  // Pinned, not left to the default: B22r's Firefox allowance (9 resends of a
  // dropped request) is this value less the original attempt, so a lower
  // future default must not silently widen what B22r accepts.
  "network.http.request.max-attempts": 10,
};

/** The user.js text for a fresh profile: the fixed prefs plus `prefs`. */
export function firefoxUserJs(prefs = {}) {
  return Object.entries({ ...PREFS, ...prefs }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join("");
}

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

/**
 * Launch headless Firefox on a fresh profile (or `profile`, kept on close) and
 * open a BiDi session. DISPLAY and WAYLAND_DISPLAY are removed from its
 * environment so it can only run headless. `prefs` adds probe-specific
 * prefs to a fresh profile's user.js (callers record them in their evidence).
 */
export async function launchFirefox(firefox, { profile: keepProfile = null, timeoutMs = 30000, prefs = {} } = {}) {
  if (typeof WebSocket !== "function") throw new Error("global WebSocket missing: use Node 22+ or --experimental-websocket");
  // One temp root per launch holds the fresh profile and Firefox's own TMPDIR
  // (it repacks a built-in add-on as a ~4 MB tmp-*.xpi there); cleanup removes
  // the root. A kept profile lives outside it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-bidi-"));
  const tmp = path.join(root, "tmp"); fs.mkdirSync(tmp, { mode: 0o700 });
  const profile = keepProfile ?? path.join(root, "profile");
  if (!keepProfile) fs.mkdirSync(profile, { mode: 0o700 });
  if (!keepProfile) fs.writeFileSync(path.join(profile, "user.js"), firefoxUserJs(prefs));
  const env = { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1", TMPDIR: tmp };
  delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
  // Firefox runs in its own process group (detached), so cleanup can signal
  // the parent and its content processes together through the group id.
  let proc;
  try {
    proc = spawn(firefox, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port=0", "about:blank"],
      { stdio: ["ignore", "ignore", "pipe"], env, detached: true });
  } catch (e) { removeDir(root); throw e; }
  // Signal the group only while /proc still shows a live member of it, so an
  // emptied group is never signalled. This doesn't rule out pid reuse: if the
  // number now leads an unrelated group, that group still matches.
  const groupAlive = () => fs.readdirSync("/proc").some((n) => {
    if (!/^\d+$/.test(n)) return false;
    try {
      const st = fs.readFileSync(`/proc/${n}/stat`, "utf8"), f = st.slice(st.lastIndexOf(")") + 2).split(" ");
      return Number(f[2]) === proc.pid && f[0] !== "Z" && f[0] !== "X";
    } catch { return false; }
  });
  const killGroup = (sig) => { if (!proc.pid || !groupAlive()) return; try { process.kill(-proc.pid, sig); } catch { /* group already gone */ } };
  // The probe died first (a throw or a signal): don't leave the group, the profile or the temp files behind.
  const onExit = () => { killGroup("SIGKILL"); removeDir(root); };
  if (proc.pid) process.once("exit", onExit);
  // A signalled probe would skip "exit" handlers; turn the usual signals into an exit.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) if (process.listenerCount(sig) === 0) process.once(sig, () => process.exit(128 + os.constants.signals[sig]));
  let stderr = "", cleaned = null;
  const cleanupProc = () => cleaned ??= (async () => {
    if (proc.pid) {
      killGroup("SIGTERM");
      if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise((r) => {
          const t = setTimeout(r, 5000);
          proc.once("exit", () => { clearTimeout(t); r(); });
        });
      }
      await new Promise((r) => setTimeout(r, 250)); // let content processes see the TERM
      killGroup("SIGKILL"); // whatever is left in the group, parent or content processes
      process.removeListener("exit", onExit);
    }
    if (!removeDir(root)) console.error(`warning: could not remove ${root}`);
  })();
  const exited = new Promise((resolve) => {
    proc.once("error", (e) => resolve(e));
    proc.once("exit", (code, sig) => resolve(new Error(`firefox exited (${code ?? sig}): ${stderr.slice(-400)}`)));
  });

  let ws, id = 0, dead = null;
  const pending = new Map(), listeners = new Set();
  const failAll = (err) => { dead ??= err; for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err); } pending.clear(); };
  // Everything from the listening line to an open socket shares one deadline;
  // any failure on the way (a throw, a socket error, a close before open, the
  // child exiting) kills the process group and removes the profile.
  try {
    const deadline = performance.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - performance.now());
    const wsUrl = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no BiDi listening line within ${timeoutMs} ms: ${stderr.slice(-400)}`)), remaining());
      proc.stderr.on("data", (c) => {
        stderr += c.toString("utf8");
        if (stderr.length > 65536) stderr = stderr.slice(-32768);
        const m = LISTENING.exec(stderr);
        if (m) { clearTimeout(t); resolve(m[1]); }
      });
      exited.then((e) => { clearTimeout(t); reject(e); });
    });
    if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(wsUrl)) throw new Error(`unexpected BiDi endpoint ${wsUrl}`);
    ws = new WebSocket(`${wsUrl}/session`);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`BiDi handshake with ${wsUrl} timed out`)), remaining());
      const done = (f) => (v) => { clearTimeout(t); f(v); };
      ws.addEventListener("open", done(resolve), { once: true });
      ws.addEventListener("error", done(() => reject(new Error(`BiDi connect to ${wsUrl} failed`))), { once: true });
      ws.addEventListener("close", done(() => reject(new Error(`BiDi socket to ${wsUrl} closed before opening`))), { once: true });
      exited.then(done(reject));
    });
  } catch (e) {
    try { ws?.close(); } catch {}
    await cleanupProc();
    throw e;
  }
  exited.then((e) => failAll(e));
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
        const end = performance.now() + ms;
        while (performance.now() < end) { if (await page.eval(expression).catch(() => false)) return true; await new Promise((r) => setTimeout(r, 100)); }
        return false;
      },
      async close() { try { await send("browsingContext.close", { context }); } catch {} },
    };
    return page;
  }

  return { send, on, newPage, close, product, profile, pid: proc.pid };
}
