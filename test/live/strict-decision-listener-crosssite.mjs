#!/usr/bin/env node
// #77/C2 browser rows (Claude-owned) for what B6 can't show: a real cross-site
// origin and a DNS-rebinding name, in real headless Chrome over a private CDP
// pipe. Chrome's --host-resolver-rules maps two names to 127.0.0.1 inside this
// browser only (no system DNS change):
//   - evil.test   serves the hostile page, so it is cross-site to 127.0.0.1;
//   - rebind.test is the name an attacker would rebind to the listener, so a
//     tab on http://rebind.test:<listener port>/ is what rebinding produces.
// Opt-in, not part of `npm test`:
//
//   node test/live/strict-decision-listener-crosssite.mjs [--chrome /path/to/chrome]
//
// Fixture-only: throwaway loopback servers, a fresh browser profile, headless
// (no display variables are used), no credentials, no launcher. Not covered:
// a real resolver flipping answers mid-session (the browser connects with the
// attacker's name either way, which is what the listener must refuse), and an
// old browser without Fetch Metadata.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { createDecisionListener } from "../../lib/strict-decision-listener.mjs";
import { launchChrome } from "./cdp-pipe.mjs";

const argChrome = process.argv.indexOf("--chrome");
const CHROME = argChrome > 0 ? process.argv[argChrome + 1]
  : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => fs.existsSync(p));
if (!CHROME) { console.log("SKIP no Chrome/Chromium found (pass --chrome)"); process.exit(0); }
if (process.platform !== "linux") { console.log("SKIP capture needs Linux"); process.exit(0); }

const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-crosssite-"));
const root = path.join(base, "root"); fs.mkdirSync(root);
fs.writeFileSync(path.join(root, "a.js"), "// SKEL[1] add\nthrow new Error(\"SKEL_TODO\");\n// /SKEL[1]\n");
const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
const cap = JSON.parse(JSON.stringify(captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }]))); fs.closeSync(fd);
const binding = { protocolVersion: 2, projectId: "example-project", sessionId: "example-session", reviewRoundId: "example-round",
  phase: "scaffold", reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion,
  approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false };
const log = [];
const listener = createDecisionListener({ provider: { read: () => ({ binding, capture: cap, codes: {} }) }, observe: (e) => log.push(e) });
const { origin } = await listener.start();
const LPORT = new URL(origin).port;

let hostile = "";
const attackerHits = [];
const attacker = http.createServer((req, res) => {
  attackerHits.push({ url: req.url, host: req.headers.host });
  if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(hostile); }
  res.writeHead(204); res.end();
});
await new Promise((r) => attacker.listen(0, "127.0.0.1", r));
const EVIL = `http://evil.test:${attacker.address().port}`;
const REBIND = `http://rebind.test:${LPORT}`;

const rows = [];
const row = (id, name, ok, evidence) => { rows.push({ id, name, result: ok ? "PASS" : "FAIL", evidence }); };
const until = async (pred, ms = 10000) => { const end = performance.now() + ms; while (performance.now() < end) { if (pred()) return true; await new Promise((r) => setTimeout(r, 100)); } return pred(); };
const since = (n) => log.slice(n);
const fmt = (es) => es.map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`);
const resolverRules = "--host-resolver-rules=MAP evil.test 127.0.0.1, MAP rebind.test 127.0.0.1";

let browser = null;
try {
  try { browser = await launchChrome(CHROME, { extraArgs: [resolverRules] }); }
  catch { browser = await launchChrome(CHROME, { sandbox: false, extraArgs: [resolverRules] }); }

  // B20: a hostile CROSS-SITE origin (evil.test, mapped to 127.0.0.1 in this
  // browser only). The same attempts as B6, now with Sec-Fetch-Site cross-site.
  const url = listener.mintNavigation();
  const nonce = new URL(url).hash.slice(3);
  hostile = `<!doctype html><body>
<link rel="prefetch" href="${url}">
<iframe name="sink"></iframe>
<form id="f" method="POST" action="${origin}/api/bind" enctype="text/plain" target="sink"><input name='{"nonce":"${nonce}","x":"' value='"}'></form>
<iframe src="${origin}/"></iframe>
<script>
navigator.sendBeacon("/ran");
document.getElementById("f").submit();
fetch("${origin}/api/view", { mode: "no-cors" }).catch(() => {});
fetch("${origin}/api/bind", { method: "POST", mode: "no-cors", body: JSON.stringify({ nonce: "${nonce}" }) }).catch(() => {});
fetch("${origin}/api/view", { headers: { "x-skel-tab": "${"A".repeat(43)}" } }).catch(() => {});
setTimeout(() => { location.href = "${url}"; }, 1500);
</script></body>`;
  let n = log.length;
  const tabE = await browser.newPage();
  await tabE.goto(`${EVIL}/`);
  const ran = await until(() => attackerHits.some((h) => h.url === "/ran" && /^evil\.test:/.test(h.host)));
  const evilOrigin = await tabE.eval("location.origin").catch(() => "");
  const navSeen = await tabE.waitUntil(`location.origin === ${JSON.stringify(origin)}
    && /can only be opened from the terminal tab showing the SKELETON STRICT CONTROL banner/.test(document.body.innerText)`, 15000);
  const tabText = await tabE.eval("document.body.innerText").catch(() => "");
  const evs = since(n);
  const okAny = evs.some((e) => e.status < 400 && !e.url.startsWith("/assets/"));
  const has = (method, u, code) => evs.some((e) => e.method === method && e.url === u && (!code || e.code === code));
  const tabF = await browser.newPage();
  await tabF.goto(url);
  const stillBinds = await tabF.waitUntil("!!document.querySelector('[data-strict-capture]')");
  // Pin the refusing layer to Fetch Metadata (as B6 does): the Origin check,
  // tab binding and method checks behind it would refuse these too, so a bare
  // "refused" can't show that Sec-Fetch-Site cross-site is what stops them.
  const expected = { ran, crossSiteOrigin: evilOrigin === EVIL, formOrBeaconBind: has("POST", "/api/bind", "same-origin-required"),
    preflight: has("OPTIONS", "/api/view", "same-origin-required"), simpleView: has("GET", "/api/view", "same-origin-required"),
    iframeRefused: has("GET", "/", "document-site"), topLevelNavigationRefused: navSeen };
  row("B20", "hostile cross-site origin (evil.test): its script runs, and form POST, no-cors bind, simple and preflighted view reads, iframe and top-level navigation all reach the listener and are refused; the nonce still binds",
    Object.values(expected).every(Boolean) && !okAny && stillBinds && !/data-strict-capture/.test(tabText),
    { expected, listener: fmt(evs), nonceStillBinds: stillBinds });

  // B21: a DNS-rebinding name. Host is the first refusing layer, not the only
  // one: http://rebind.test isn't a trustworthy origin, so Chrome sends no
  // Sec-Fetch-* headers and the missing-Fetch-Metadata check would refuse too. A tab whose origin is rebind.test:<listener port>
  // reaches the listener's socket, as a rebound name would. The listener's exact
  // Host check must refuse the document, its scripts' reads and a bind, and an
  // unconsumed nonce must still bind afterwards from the real origin.
  const url2 = listener.mintNavigation();
  const nonce2 = new URL(url2).hash.slice(3);
  n = log.length;
  const tabR = await browser.newPage();
  await tabR.goto(`${REBIND}/#n=${nonce2}`);
  const rText = await tabR.eval("document.body.innerText").catch(() => "");
  const rOrigin = await tabR.eval("location.origin").catch(() => "");
  // The refused document runs no listener app, so drive the reads from the
  // rebinding origin with a same-origin fetch (as an attacker page would).
  const reads = await tabR.eval(`(async () => { const out = [];
    for (const [p, init] of [["/api/view", {}], ["/api/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: "${nonce2}" }) }]]) {
      try { out.push((await fetch(p, init)).status); } catch { out.push("network-error"); } }
    return out; })()`).catch((e) => ["eval-failed:" + e.message]);
  const rEvs = since(n);
  // Chrome retries once after a 421, so count by request, not by log entry.
  const hostRefused = (method, u) => rEvs.some((e) =>
    e.method === method && e.url === u && e.status === 421 && e.code === "host");
  const hostRefusals = { document: hostRefused("GET", "/"), view: hostRefused("GET", "/api/view"), bind: hostRefused("POST", "/api/bind") };
  const rOk = rEvs.some((e) => e.status < 400);
  const tabG = await browser.newPage();
  await tabG.goto(url2);
  const stillBinds2 = await tabG.waitUntil("!!document.querySelector('[data-strict-capture]')");
  row("B21", "DNS-rebinding name (rebind.test on the listener's port): the document, a view read and a bind all reach the listener and are refused on Host; the nonce still binds from the real origin",
    rOrigin === REBIND && Object.values(hostRefusals).every(Boolean) && !rOk && reads.every((s) => s === 421) && stillBinds2 && !/data-strict-capture/.test(rText),
    { origin: rOrigin, hostRefusals, listener: fmt(rEvs), fetchStatuses: reads, nonceStillBinds: stillBinds2 });
} finally {
  if (browser) await browser.close();
  await listener.close();
  attacker.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}

console.log(JSON.stringify({ chrome: browser?.product, chromeSandbox: browser?.sandbox, node: process.version, rows }, null, 2));
const failed = rows.filter((r) => r.result === "FAIL");
for (const r of rows) console.log(`${r.result.padEnd(6)} ${r.id} ${r.name}`);
if (failed.length) { console.error(`FAIL ${failed.map((r) => r.id).join(", ")}`); process.exit(1); }
console.log("PASS");
