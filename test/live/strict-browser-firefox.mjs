#!/usr/bin/env node
// #77 / #79 C19: the Claude-owned real-browser rows in headless FIREFOX,
// driven over WebDriver BiDi (test/live/bidi-firefox.mjs). Opt-in, not part
// of `npm test`:
//
//   node test/live/strict-browser-firefox.mjs [--firefox /path/to/firefox]
//
// Three parts, each the Firefox port of a Chrome probe whose assertions it
// keeps (the Chrome probes are unchanged):
//   B1-B19  test/live/strict-browser-matrix.mjs           (same row ids)
//   L1-L4   test/live/strict-decision-listener-browser.mjs (its runs 1-4)
//   V1      test/live/strict-capture-view-browser.mjs
//   B20-B21 test/live/strict-decision-listener-crosssite.mjs (same row ids)
// Each row prints PASS, FAIL or NOT-APPLICABLE with evidence and a reason.
// Headless only: DISPLAY and WAYLAND_DISPLAY are removed from Firefox's
// environment. Fixture-only: throwaway loopback servers, fresh profiles, no
// credentials, no launcher.

import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { createDecisionListener, DECISION_LISTENER_CSP } from "../../lib/strict-decision-listener.mjs";
import { runListenerStopRow, B22_NAME, B22R_NAME } from "./strict-listener-stop-row.mjs";
import { buildStrictCaptureViewModel } from "../../lib/strict-capture-view-model.mjs";
import { launchFirefox } from "./bidi-firefox.mjs";

const argFirefox = process.argv.indexOf("--firefox");
const FIREFOX = argFirefox > 0 ? process.argv[argFirefox + 1]
  : ["/usr/bin/firefox", "/usr/lib/firefox/firefox", "/opt/firefox/firefox"].find((p) => fs.existsSync(p));
if (!FIREFOX) { console.log("SKIP no Firefox found (pass --firefox)"); process.exit(0); }
if (process.platform !== "linux") { console.log("SKIP capture needs Linux"); process.exit(0); }
if (typeof WebSocket !== "function") { console.log("SKIP needs Node's global WebSocket (Node 22+, or Node 20 with --experimental-websocket)"); process.exit(0); }
delete process.env.DISPLAY; delete process.env.WAYLAND_DISPLAY;

// ---- malicious skeleton fixture (row B7) ----
const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-matrix-"));
process.on("exit", () => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
const root = path.join(base, "root"); fs.mkdirSync(root);
const LONG = "x".repeat(20000);
fs.writeFileSync(path.join(root, "evil.html"), [
  "<script>window.PWNED=1</script>",
  "<!-- SKEL[1] <img src=x onerror=window.PWNED=2> <a href=\"javascript:window.PWNED=3\">click</a> -->",
  "<iframe srcdoc=\"<script>parent.PWNED=4</script>\"></iframe>",
  "<!-- /SKEL[1] -->",
  "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src *\"><base href=\"//evil.example/\">",
  "javascript:window.PWNED=5 data:text/html,<script>PWNED=6</script> {{constructor.constructor('PWNED=7')()}}",
  `${LONG}`,
  "To approve this snapshot, type in the terminal tab showing the SKELETON STRICT CONTROL banner: approve ZZZZ-ZZZZ",
  "bidi ‮evil‬ and zero-width ​ here",
  "",
].join("\n"));
function captureNow() {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return JSON.parse(JSON.stringify(captureStrictManifest(fd, [{ path: "evil.html", mode: "fenced" }]))); } finally { fs.closeSync(fd); }
}
const cap = captureNow();
const binding = { protocolVersion: 2, projectId: "example-project", sessionId: "example-session", reviewRoundId: "example-round",
  phase: "scaffold", reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion,
  approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false };

const log = [];
// Mutable provider state so the code rows (B13-B15) can switch captures and phases.
let current = { binding, capture: cap, codes: {} };
const listener = createDecisionListener({ provider: { read: () => current }, observe: (e) => log.push(e) });
const { origin } = await listener.start();

// ---- hostile review-origin fixture: another 127.0.0.1 port (same-site) ----
let hostile = "";
const attackerHits = [];
const attacker = http.createServer((req, res) => {
  attackerHits.push(req.url);
  if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(hostile); }
  res.writeHead(404); res.end();
});
await new Promise((r) => attacker.listen(0, "127.0.0.1", r));
const A = `http://127.0.0.1:${attacker.address().port}`;

const rows = [];
// `passLabel` marks a pass that rests on less than the Chrome row (B7 without Trusted Types).
const row = (id, name, ok, evidence, passLabel = "PASS") => { rows.push({ id, name, result: ok === null ? "NOT-APPLICABLE" : ok ? passLabel : "FAIL", evidence }); };
const statusText = (p) => p.eval("document.getElementById('status')?.textContent ?? document.body.innerText");
const until = async (pred, ms = 10000) => { const end = performance.now() + ms; while (performance.now() < end) { if (pred()) return true; await new Promise((r) => setTimeout(r, 100)); } return pred(); };
const logSince = (n) => log.slice(n).map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`);


// Firefox's sandbox as seen from /proc, for the evidence: for every process
// in the browser's process group, its seccomp mode and whether its user, pid
// and network namespaces differ from the parent's. Read-only.
function sandboxSnapshot(groupId) {
  const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };
  const ns = (pid, n) => { try { return fs.readlinkSync(`/proc/${pid}/ns/${n}`); } catch { return null; } };
  const procs = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const st = read(`/proc/${name}/stat`); if (!st) continue;
    const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
    if (Number(f[2]) !== groupId || f[0] === "Z") continue; // field 5: process group
    const status = read(`/proc/${name}/status`) ?? "";
    const pid = Number(name);
    // null, not true, when either namespace can't be read (the process exited
    // or /proc refused): a missing observation must never count as isolation.
    const own = (n) => { const a = ns(pid, n), b = ns(groupId, n); return a === null || b === null ? null : a !== b; };
    procs.push({ pid, comm: st.slice(st.indexOf("(") + 1, st.lastIndexOf(")")),
      seccomp: Number(/^Seccomp:\s*(\d+)/m.exec(status)?.[1] ?? -1),
      ownUserNs: own("user"), ownPidNs: own("pid"), ownNetNs: own("net") });
  }
  return procs.sort((x, y) => x.pid - y.pid);
}
// Children = every group member except the parent and its fork server (which
// is unsandboxed by design: it forks the sandboxed children). Re-sample every
// 500 ms until two snapshots in a row agree (a process that is still starting
// can show seccomp 0 for a moment), for at most 10 s; `stable` says whether
// that happened. The summary is computed over those children.
async function sandboxState(groupId) {
  const key = (ps) => JSON.stringify(ps);
  let prev = sandboxSnapshot(groupId), samples = 1, stable = false;
  for (const end = performance.now() + 10000; performance.now() < end;) {
    await new Promise((r) => setTimeout(r, 500));
    const next = sandboxSnapshot(groupId); samples += 1;
    if (key(next) === key(prev)) { stable = true; prev = next; break; }
    prev = next;
  }
  const children = prev.filter((x) => x.pid !== groupId && x.comm !== "forkserver");
  // Children with a field that couldn't be observed (null namespace, or no
  // Seccomp line) are counted here and make every `childrenAll*` false.
  const missing = children.filter((x) => x.seccomp < 0 || [x.ownUserNs, x.ownPidNs, x.ownNetNs].includes(null)).length;
  const all = (k, v) => children.length > 0 && missing === 0 && children.every((x) => x[k] === v);
  return { stable, samples, processes: prev.length, children: children.length, missingObservations: missing,
    childKinds: [...new Set(children.map((x) => x.comm))].sort(),
    childrenAllSeccompFilter: all("seccomp", 2), childrenAllOwnUserNs: all("ownUserNs", true),
    childrenAllOwnPidNs: all("ownPidNs", true), childrenAllOwnNetNs: all("ownNetNs", true), detail: prev };
}

let sandbox = null;
let browser = null;
try {
  browser = await launchFirefox(FIREFOX);
  // B1: launcher-opened page binds and renders; nonce gone from URL and history.
  const url1 = listener.mintNavigation();
  const nonce1 = new URL(url1).hash.slice(3);
  const tabA = await browser.newPage();
  await tabA.goto(url1);
  const rendered = await tabA.waitUntil("!!document.querySelector('[data-strict-capture]')");
  const href = await tabA.eval("location.href");
  // BiDi has no history listing. A navigation from the tab's initial
  // about:blank replaces that entry, so the session history is exactly one
  // entry, the current one: history.length 1 and a hash-free location mean no
  // entry holds the nonce. Going back must also find no earlier entry.
  const histLength = await tabA.eval("history.length");
  const back = await tabA.traverse(-1).then(() => "went back", (e) => (/no such history entry/.test(e.message) ? "no earlier entry" : e.message));
  const hrefAfter = await tabA.eval("location.href");
  row("B1", "launcher URL binds and renders; nonce stripped from location and history (one history entry, no earlier entry)",
    rendered && !href.includes("#") && !href.includes(nonce1) && histLength === 1 && back === "no earlier entry" && hrefAfter === href,
    { href, historyLength: histLength, back, hrefAfterBack: hrefAfter });

  // B7: malicious skeleton renders inert, no CSP/Trusted Types violations.
  const inert = await tabA.eval(`(() => { const v = document.getElementById('view');
    return { pwned: window.PWNED ?? null, scripts: v.querySelectorAll('script').length, links: v.querySelectorAll('a,iframe,img,meta,base').length,
      longLine: [...v.querySelectorAll('.line-text')].some((n) => n.textContent.length === ${LONG.length}),
      escaped: v.querySelectorAll('[data-line-invisible]').length, titleText: v.querySelector('.fence-title')?.textContent ?? '' }; })()`);
  const doc = tabA.documents.find((d) => new URL(d.url).pathname === "/" && d.status === 200);
  const cspHeader = doc && Object.entries(doc.headers).find(([k]) => k.toLowerCase() === "content-security-policy")?.[1];
  // Violations: the page's own securitypolicyviolation events (recorded by the
  // client's preload script) plus any CSP text in the console log.
  const violations = async () => [...(await tabA.eval("window.__skelCspViolations")), ...tabA.consoleCsp];
  const duringRender = await violations();
  const trustedTypes = await tabA.eval("typeof trustedTypes === 'object' && typeof trustedTypes.createPolicy === 'function'");
  // Positive controls: under the served policy an HTML sink must throw and an
  // injected inline script must not run. Without the policy both succeed.
  const controls = await tabA.eval(`(() => { let sinkBlocked = false;
    try { document.createElement('div').innerHTML = '<b>x</b>'; } catch { sinkBlocked = true; }
    const sc = document.createElement('script'); try { sc.text = 'window.INLINE_RAN = 1'; } catch {} document.body.append(sc);
    return { sinkBlocked, inlineRan: window.INLINE_RAN === 1 }; })()`);
  const afterControls = await violations();
  // Firefox 162 enforces Trusted Types, so the sink control applies as on
  // Chrome. A Firefox without Trusted Types relies on the CSP alone: the row
  // then says so, and inertness still rests on the inline-script control, the
  // inert checks and zero violations during render.
  const policy = trustedTypes ? "CSP with Trusted Types enforced" : "CSP alone: this Firefox has no Trusted Types, so the sink control does not apply";
  row("B7", `malicious skeleton renders inert under the exact served policy (header checked; ${policy}; inline-script control blocked, violations reported)`,
    cspHeader === DECISION_LISTENER_CSP && (trustedTypes ? controls.sinkBlocked : true) && !controls.inlineRan && duringRender.length === 0
      && afterControls.length > 0
      && inert.pwned === null && inert.scripts === 0 && inert.links === 0 && inert.longLine && inert.escaped >= 1 && inert.titleText.includes("<img"),
    { ...inert, cspHeader, policy, controls, violationsDuringRender: duringRender, violationsAfterControls: afterControls },
    trustedTypes ? "PASS" : "PASS (CSP alone)");

  // B2: reload refuses with the static page; nothing re-binds.
  let n = log.length;
  await tabA.reload();
  await tabA.waitUntil("/fresh link|already used|showing the SKELETON STRICT CONTROL banner/.test(document.body.innerText)");
  const reloadText = await tabA.eval("document.body.innerText");
  // Firefox differs from Chrome here: a BiDi browsingContext.reload goes out
  // with Sec-Fetch-Site none even after the app's history.replaceState, so the
  // listener serves the shell instead of the static refusal page. What keeps
  // the capture hidden is that the reloaded URL no longer carries a nonce: the
  // app shows "no fresh link" and never sends a bind. Both are asserted, so a
  // change in either mechanism shows up.
  const reloadLog = log.slice(n);
  const refusedStatic = /can only be opened from the terminal tab showing the SKELETON STRICT CONTROL banner/.test(reloadText) && reloadLog.some((e) => e.url === "/" && e.code === "document-site");
  const shellNoBind = reloadLog.some((e) => e.method === "GET" && e.url === "/" && e.status === 200) && !reloadLog.some((e) => e.url === "/api/bind")
    && /no fresh link/.test(await statusText(tabA));
  row("B2", "reload (BiDi browsingContext.reload after the app strips the nonce) shows no capture and binds nothing; on Firefox the shell is served (Sec-Fetch-Site none) and finds no nonce, rather than Chrome's static refusal page",
    (refusedStatic || shellNoBind) && !reloadLog.some((e) => e.url === "/api/view" && e.status === 200)
      && !(await tabA.eval("!!document.querySelector('[data-strict-capture]')")),
    { mechanism: refusedStatic ? "static refusal page (as Chrome)" : shellNoBind ? "shell served; no nonce in the URL, no bind" : "neither", text: reloadText.trim(), listener: logSince(n) });

  // B3: the spent nonce URL, opened again, is refused.
  n = log.length;
  await tabA.goto("about:blank"); // "/" -> "/#n=" alone would be a same-document fragment change
  await tabA.goto(url1);
  await tabA.waitUntil("/already used|expired|no fresh link/.test(document.getElementById('status')?.textContent ?? '')");
  row("B3", "a spent nonce URL opened again is refused", /already used or has expired/.test(await statusText(tabA)),
    { status: await statusText(tabA), listener: logSince(n) });

  // B4: a second tab on the bare origin gets no binding.
  const tabB = await browser.newPage();
  await tabB.goto(`${origin}/`);
  await tabB.waitUntil("/fresh link/.test(document.getElementById('status')?.textContent ?? '')");
  n = log.length;
  const bView = await tabB.eval("fetch('/api/view').then((r) => r.status)");
  row("B4", "a second tab without a fresh link shows no binding, and the server refuses its view read (tab-binding)",
    /no fresh link/.test(await statusText(tabB)) && bView === 403 && log.slice(n).some((e) => e.url === "/api/view" && e.code === "tab-binding"),
    { status: await statusText(tabB), viewStatus: bView, listener: logSince(n) });

  // B12: the nonce comparison itself: a wrong one-key nonce, sent same-origin
  // while a real one is pending, is refused with "nonce"; the real one still binds.
  const urlN = listener.mintNavigation();
  n = log.length;
  const wrong = await tabB.eval(`fetch('/api/bind', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce: '${"B".repeat(43)}' }) }).then((r) => r.status)`);
  const wrongCode = log.slice(n).find((e) => e.url === "/api/bind")?.code;
  const tabN = await browser.newPage();
  await tabN.goto(urlN);
  const nOk = await tabN.waitUntil("!!document.querySelector('[data-strict-capture]')");
  row("B12", "a wrong nonce sent same-origin while a real one is pending is refused (code nonce); the real one still binds",
    wrong === 403 && wrongCode === "nonce" && nOk, { wrongStatus: wrong, wrongCode, realBinds: nOk });

  // B5: stale tab after reopen: the old tab's Re-read is refused, the new tab works.
  const url2 = listener.mintNavigation();
  const tabC = await browser.newPage();
  await tabC.goto(url2);
  await tabC.waitUntil("!!document.querySelector('[data-strict-capture]')");
  const url3 = listener.mintNavigation();
  const tabD = await browser.newPage();
  await tabD.goto(url3);
  const dOk = await tabD.waitUntil("!!document.querySelector('[data-strict-capture]')");
  await tabC.eval("document.getElementById('reread').click()");
  await tabC.waitUntil("/no longer the live/.test(document.getElementById('status').textContent)");
  const cText = await statusText(tabC);
  const cCleared = await tabC.eval("document.getElementById('view').childElementCount === 0");
  n = log.length;
  await tabD.eval("document.getElementById('reread').click()");
  await until(() => log.slice(n).some((e) => e.url === "/api/view"));
  await tabD.waitUntil("!document.getElementById('reread').disabled");
  const dStill = await tabD.eval("!!document.querySelector('[data-strict-capture]')");
  row("B5", "after reopen, the stale tab's Re-read is refused and cleared; the new tab keeps working",
    dOk && /no longer the live decision page/.test(cText) && cCleared && dStill, { stale: cText, staleCleared: cCleared, freshStillRenders: dStill });

  // B6: hostile same-site origin: form POST, prefetch of the nonce URL, top-level
  // navigation, iframe, fetches. Nonce must survive; the live tab keeps working.
  const url4 = listener.mintNavigation();
  const nonce4 = new URL(url4).hash.slice(3);
  hostile = `<!doctype html><body>
<link rel="prefetch" href="${url4}"><link rel="prerender" href="${url4}">
<iframe name="sink"></iframe>
<form id="f" method="POST" action="${origin}/api/bind" enctype="text/plain" target="sink"><input name='{"nonce":"${nonce4}","x":"' value='"}'></form>
<iframe src="${origin}/"></iframe>
<script>
navigator.sendBeacon("/ran"); // positive control: the hostile script ran
document.getElementById("f").submit();
fetch("${origin}/api/view", { mode: "no-cors" }).catch(() => {}); // simple GET: no preflight, reaches the listener
fetch("${origin}/api/bind", { method: "POST", mode: "no-cors", body: JSON.stringify({ nonce: "${nonce4}" }) }).catch(() => {});
fetch("${origin}/api/view", { headers: { "x-skel-tab": "${"A".repeat(43)}" } }).catch(() => {});
setTimeout(() => { location.href = "${url4}"; }, 1500);
</script></body>`;
  n = log.length;
  const tabE = await browser.newPage();
  await tabE.goto(`${A}/`);
  const ran = await until(() => attackerHits.includes("/ran"));
  // The iframe and prefetch alone produce refused document GETs, so prove the
  // top-level navigation itself: the hostile tab must end up on the listener
  // origin showing the static refusal page.
  const navSeen = await tabE.waitUntil(`location.origin === ${JSON.stringify(origin)}
    && /can only be opened from the terminal tab showing the SKELETON STRICT CONTROL banner/.test(document.body.innerText)`, 15000);
  const eText = await tabE.eval("document.body.innerText").catch(() => "");
  const reached = logSince(n);
  const anyOk = log.slice(n).some((e) => e.status < 400 && !e.url.startsWith("/assets/"));
  // The top-level navigation to url4 uses Sec-Fetch-Site same-site (initiated
  // by the hostile page), so the document is refused and the app never runs.
  // Now prove the nonce is unconsumed: a launcher-style open in a clean tab binds.
  const tabF = await browser.newPage();
  await tabF.goto(url4);
  const fOk = await tabF.waitUntil("!!document.querySelector('[data-strict-capture]')");
  const has = (method, url, code) => log.slice(n).some((e) => e.method === method && e.url === url && (!code || e.code === code));
  const expected = { ran, formOrBeaconBind: has("POST", "/api/bind", "same-origin-required"), preflight: has("OPTIONS", "/api/view"),
    simpleView: has("GET", "/api/view", "same-origin-required"), iframeRefused: has("GET", "/", "document-site"), topLevelNavigationRefused: navSeen };
  row("B6", "hostile same-site origin: its script runs, and form POST, no-cors bind, simple and preflighted view reads, iframe and top-level navigation all reach the listener and are refused; the nonce still binds",
    Object.values(expected).every(Boolean) && !anyOk && fOk && !/data-strict-capture/.test(eText),
    { expected, listener: reached, hostileTabText: eText.slice(0, 160), nonceStillBinds: fOk });

  // B8: a leaked review-server token or cookie grants nothing.
  n = log.length;
  const leak = await tabB.eval(`(async () => {
    const out = [];
    for (const h of [{ "x-skeleton-token": "leaked" }, { authorization: "Bearer leaked" }, { "x-skel-tab": "leaked" }]) {
      const r = await fetch("/api/view", { headers: h }); out.push(r.status); }
    document.cookie = "x-skel-tab=${"A".repeat(43)}; path=/";
    out.push((await fetch("/api/view")).status);
    out.push((await fetch("/api/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: "leaked" }) })).status);
    return out; })()`);
  row("B8", "leaked review token, bearer header, cookie or bogus binding grants nothing", leak.every((s) => s === 403), { statuses: leak, listener: logSince(n) });

  // B13-B15: decision codes on the page (H3 proposal, prototype). The control
  // window that would accept them doesn't exist; these rows check display only.
  const approveEntry = (c, revision = 4, code = "K7M2-QX9D") => ({ code, revision, reviewVersion: c.shapeVersion, captureVersion: c.captureVersion });
  current = { binding, capture: cap, codes: { approve: approveEntry(cap) } };
  const tabG = await browser.newPage();
  await tabG.goto(listener.mintNavigation());
  await tabG.waitUntil("!!document.querySelector('[data-strict-capture]')");
  const panel = () => tabG.eval(`(() => { const d = document.getElementById('decide'), v = document.getElementById('view');
    return { codes: [...d.querySelectorAll('.decision-code')].map((n) => n.textContent), held: !!d.querySelector('.code-held'),
      binding: d.querySelector('.code-binding')?.textContent ?? '', checked: !!d.querySelector('input[name=notes]:checked'),
      panelInView: v.contains(d), viewHasCodeUi: !!v.querySelector('.decision-code,#decide,fieldset'),
      lureInPanel: d.textContent.includes('ZZZZ'), lureInView: v.textContent.includes('approve ZZZZ-ZZZZ'),
      sticky: getComputedStyle(d).position }; })()`);
  const before = await panel();
  await tabG.eval("document.getElementById('notes-some').click()");
  const withNotes = await panel();
  await tabG.eval("document.getElementById('notes-none').click()");
  const noNotes = await panel();
  row("B13", "approve code appears only after 'no unsent notes', in fixed chrome outside the capture; a skeleton lure stays inside the capture",
    before.codes.length === 0 && withNotes.codes.length === 0 && withNotes.held && noNotes.codes[0] === "approve K7M2-QX9D"
      && noNotes.binding.includes(cap.captureVersion.slice(0, 12)) && noNotes.binding.includes("revision 4")
      && !noNotes.panelInView && !noNotes.viewHasCodeUi && !noNotes.lureInPanel && noNotes.lureInView && noNotes.sticky === "sticky",
    { before, withNotes, noNotes });

  // B14: a Re-read that brings a different capture resets the declaration and its code.
  fs.appendFileSync(path.join(root, "evil.html"), "one more exterior line\n");
  const cap2 = captureNow();
  current = { binding: { ...binding, reviewVersion: cap2.shapeVersion, captureVersion: cap2.captureVersion }, capture: cap2,
    codes: { approve: approveEntry(cap2, 5, "M3P8-4TWZ") } };
  n = log.length;
  await tabG.eval("document.getElementById('reread').click()");
  await until(() => log.slice(n).some((e) => e.url === "/api/view"));
  await tabG.waitUntil("!document.getElementById('reread').disabled");
  const afterReread = await panel();
  await tabG.eval("document.getElementById('notes-none').click()");
  const afterDeclare = await panel();
  row("B14", "a Re-read with a different capture resets the notes declaration; the new code binds the new capture",
    afterReread.codes.length === 0 && !afterReread.checked && afterDeclare.codes[0] === "approve M3P8-4TWZ"
      && afterDeclare.binding.includes(cap2.captureVersion.slice(0, 12)) && !afterDeclare.binding.includes(cap.captureVersion.slice(0, 12)),
    { afterReread, afterDeclare });

  // B19: the files-on-screen count (C3) uses real geometry. File 1's last line
  // moved from fully behind the sticky panel to fully below it, without leaving
  // the viewport, must count; behind the panel it must not. (The last file's
  // last line can't hide there: the panel stops sticking at the end of main.)
  const root19 = path.join(base, "root19"); fs.mkdirSync(root19);
  const body19 = "const a = 1;\n// SKEL[1] step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n" + "const pad = 0;\n".repeat(60);
  for (const name of ["a.js", "b.js"]) fs.writeFileSync(path.join(root19, name), body19);
  const fd19 = fs.openSync(root19, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let cap19;
  try { cap19 = JSON.parse(JSON.stringify(captureStrictManifest(fd19, [{ path: "a.js", mode: "fenced" }, { path: "b.js", mode: "fenced" }]))); }
  finally { fs.closeSync(fd19); }
  current = { binding: { ...binding, reviewVersion: cap19.shapeVersion, captureVersion: cap19.captureVersion }, capture: cap19,
    codes: { approve: approveEntry(cap19, 7, "K7M2-QX9D") } };
  const tabB19 = await browser.newPage();
  await tabB19.goto(listener.mintNavigation());
  await tabB19.waitUntil("!!document.querySelector('#decide .viewed-count')");
  await tabB19.eval("document.getElementById('notes-none').click()");
  const frames = "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))";
  const countNow = () => tabB19.eval("document.querySelector('#decide .viewed-count')?.textContent ?? null");
  // The panel only sticks once the page scrolls, which moves its edge, so settle in a few steps.
  const place = (offset) => tabB19.eval(`(() => {
    const line = [...document.querySelector('#view [data-capture-file="0"]').querySelectorAll('[data-line]')].at(-1);
    const panel = document.getElementById('decide');
    for (let i = 0; i < 4; i += 1) {
      const r = line.getBoundingClientRect(), p = panel.getBoundingClientRect();
      window.scrollBy(0, r.top - (p.bottom + (${offset})));
    }
    const r2 = line.getBoundingClientRect(), p2 = panel.getBoundingClientRect();
    return { lineTop: r2.top, lineBottom: r2.bottom, panelTop: p2.top, panelBottom: p2.bottom, viewport: innerHeight };
  })()`);
  await tabB19.eval(frames);
  const atStart = await countNow();
  const behind = await place("-r.height - 4");
  await tabB19.eval(frames);
  const countBehind = await countNow();
  const below = await place("4");
  await tabB19.eval(frames);
  const countBelow = await countNow();
  const none = "Files whose last line has been fully on screen: 0 of 2 files.";
  row("B19", "the files-on-screen count ignores a last line behind the sticky panel and counts it once scrolling uncovers it",
    atStart === none
      && behind.lineTop >= behind.panelTop && behind.lineBottom <= behind.panelBottom
      && countBehind === none
      && below.lineTop >= below.panelBottom && below.lineBottom <= below.viewport
      && countBelow === "Files whose last line has been fully on screen: 1 of 2 files.",
    { atStart, behind, countBehind, below, countBelow });

  // B15: fill phase: the reshape code needs a click and an acknowledgement.
  current = { binding: { ...binding, phase: "fill", reviewVersion: cap2.shapeVersion, captureVersion: cap2.captureVersion,
    approvedVersion: cap2.shapeVersion, approvedCaptureVersion: cap2.captureVersion }, capture: cap2,
    codes: { reshape: approveEntry(cap2, 6, "R5H9-2KQV") } };
  const tabH = await browser.newPage();
  await tabH.goto(listener.mintNavigation());
  await tabH.waitUntil("!!document.getElementById('show-reshape')");
  const codesNow = () => tabH.eval("[...document.querySelectorAll('#decide .decision-code')].map((x) => x.textContent)");
  const r0 = await codesNow();
  await tabH.eval("document.getElementById('show-reshape').click()");
  const r1 = await codesNow();
  await tabH.eval("document.getElementById('reshape-ack').click()");
  const r2 = await codesNow();
  await tabH.eval("document.getElementById('reshape-ack').click()");
  const r3 = await codesNow();
  row("B15", "fill: the reshape code appears only after 'Show' and the acknowledgement, and hides again if unchecked",
    r0.length === 0 && r1.length === 0 && r2[0] === "reshape R5H9-2KQV" && r3.length === 0, { r0, r1, r2, r3 });

  // B16: a failed Re-read after "no notes" leaves no code panel (and no capture).
  current = { binding, capture: cap, codes: { approve: approveEntry(cap) } };
  const tabI = await browser.newPage();
  await tabI.goto(listener.mintNavigation());
  await tabI.waitUntil("!!document.querySelector('[data-strict-capture]')");
  await tabI.eval("document.getElementById('notes-none').click()");
  const iBefore = await tabI.eval("document.querySelectorAll('#decide .decision-code').length");
  current = { read() { throw new Error("store offline"); } };
  n = log.length;
  await tabI.eval("document.getElementById('reread').click()");
  await until(() => log.slice(n).some((e) => e.url === "/api/view"));
  await tabI.waitUntil("!document.getElementById('reread').disabled");
  const iAfter = await tabI.eval("({ panel: document.getElementById('decide').childElementCount, view: document.getElementById('view').childElementCount })");
  row("B16", "a Re-read that fails after 'no notes' was chosen clears the code panel and the capture",
    iBefore === 1 && iAfter.panel === 0 && iAfter.view === 0, { codesBefore: iBefore, after: iAfter, listener: logSince(n) });

  // B17: codes the listener drops never reach the panel; the capture still shows.
  const dropCases = {
    pendingNotes: { binding: { ...binding, pendingNotes: true }, capture: cap, codes: { approve: approveEntry(cap) } },
    otherCapture: { binding, capture: cap, codes: { approve: approveEntry(cap2) } },
    reshapeNotRendered: { binding: { ...binding, phase: "fill", approvedVersion: cap2.shapeVersion, approvedCaptureVersion: cap2.captureVersion },
      capture: cap, codes: { reshape: approveEntry(cap2) } },
    donePhase: { binding: { ...binding, phase: "done", approvedVersion: cap.shapeVersion, approvedCaptureVersion: cap.captureVersion }, capture: cap, codes: {} },
  };
  const drops = {};
  for (const [name, state] of Object.entries(dropCases)) {
    current = state;
    const t = await browser.newPage();
    await t.goto(listener.mintNavigation());
    await t.waitUntil("!!document.querySelector('[data-strict-capture]')");
    drops[name] = await t.eval("({ panel: document.getElementById('decide').childElementCount, reshapeButton: !!document.getElementById('show-reshape'), status: document.getElementById('status').textContent, rule: !!document.querySelector('.code-rule') })");
    await t.close();
  }
  row("B17", "dropped codes (pending notes, another capture, reshape when the rendered pair isn't the approved pair) and the done phase show no code panel; the capture still shows",
    Object.values(drops).every((d) => d.panel === 0 && !d.reshapeButton && d.rule)
      && ["pendingNotes", "otherCapture", "reshapeNotRendered"].every((k) => /don't match this capture/.test(drops[k].status)), drops);

  // B18: the page's own re-check. A fake server (same app and assets) sends codes
  // for another capture without marking them dropped; the page must show none.
  current = { binding, capture: cap, codes: {} };
  const realTab = JSON.parse(await new Promise((resolve) => {
    const r = http.request(`${origin}/api/bind`, { method: "POST", headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/json" } },
      (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve(b)); });
    r.end(JSON.stringify({ nonce: new URL(listener.mintNavigation()).hash.slice(3) }));
  })).tab;
  const fetchListener = (url, headers) => new Promise((resolve) => http.get(`${origin}${url}`, { headers }, (res) => {
    let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve(b)); }));
  const shellHtml = await fetchListener("/", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
  const realView = JSON.parse(await fetchListener("/api/view", { "sec-fetch-site": "same-origin", "x-skel-tab": realTab, "x-skel-req": "R".repeat(43) })).view;
  const fakeTab = "F".repeat(43), fakeKey = randomBytes(32);
  const fake = http.createServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(shellHtml); }
    const m = /^\/assets\/([a-z-]+\.(?:mjs|css))$/.exec(req.url);
    if (m) { res.writeHead(200, { "content-type": m[1].endsWith(".css") ? "text/css" : "text/javascript" }); return res.end(fs.readFileSync(new URL(`../../lib/${m[1]}`, import.meta.url))); }
    // B18 checks the page's own code re-check, so this fake authenticates its
    // view the way a listener does: a view key at bind, then a MAC over the
    // status, the tab, this load's request nonce and the body (#77/C14).
    if (req.url === "/api/bind") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ tab: fakeTab, key: fakeKey.toString("base64url") })); }
    if (req.url === "/api/view") {
      const body = JSON.stringify({ view: realView, codes: { approve: approveEntry(cap2) }, codesDropped: false });
      const request = req.headers["x-skel-req"];
      const mac = createHmac("sha256", fakeKey).update(`200\n/api/view\n${fakeTab}\n${request}\n`).update(body).digest("base64url");
      res.writeHead(200, { "content-type": "application/json", "x-skel-mac": mac });
      return res.end(body);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const tabK = await browser.newPage();
  await tabK.goto(`http://127.0.0.1:${fake.address().port}/#n=${"Q".repeat(43)}`);
  await tabK.waitUntil("!!document.querySelector('[data-strict-capture]')");
  const k = await tabK.eval("({ panel: document.getElementById('decide').childElementCount, status: document.getElementById('status').textContent })");
  fake.close();
  row("B18", "the page re-checks codes itself: codes for another capture sent as valid are not shown",
    k.panel === 0 && /don't match this capture/.test(k.status), k);

  // B22 (#79/C14): the listener stops mid-request; see strict-listener-stop-row.mjs.
  // Firefox resends the dropped GET itself (a Necko transaction restart): once
  // when the next listener answers (503), and 9 times when it resets each
  // connection (measured 3 of 3 on Firefox 162: the default
  // network.http.request.max-attempts of 10, less the original attempt).
  const FIREFOX_RESET_ALLOWANCE = 9;
  const b22 = await runListenerStopRow({ newPage: () => browser.newPage(), read: () => ({ binding, capture: cap, codes: {} }), allowResend: 1 });
  row("B22", B22_NAME, b22.ok, b22.evidence);
  // B22r: the same, with the watcher resetting connections instead of answering 503.
  const b22r = await runListenerStopRow({ newPage: () => browser.newPage(), read: () => ({ binding, capture: cap, codes: {} }), watcherMode: "reset", allowResend: FIREFOX_RESET_ALLOWANCE });
  row("B22r", B22R_NAME, b22r.ok, b22r.evidence);

  // Rows that need a decision route (not in the prototype, on any browser).
  row("B9", "Approve arms late after focus/visibility and needs a separate confirm", null, "not applicable on any browser: no decision route in the prototype");
  row("B10", "double-click lure and focus steal from the review origin don't approve", null, "not applicable on any browser: no decision route in the prototype");
  row("B11", "duplicate action / Retry dedupe through the real transport", null, "not applicable on any browser: no decision route in the prototype");
  sandbox = await sandboxState(browser.pid); // many tabs are open and settled now, so content processes exist
} finally {
  if (browser) await browser.close();
  await listener.close();
  attacker.close();
}

// ---- L1-L4: port of strict-decision-listener-browser.mjs ----
// Chrome's probe uses one --dump-dom run per fresh profile. Firefox has no
// --dump-dom, so each run here is a fresh Firefox on a fresh profile driven
// over BiDi until the same condition holds (or 10-15 s pass), and the DOM is
// read as document.documentElement.outerHTML. The cookie runs share one
// profile, as in the Chrome probe, by reusing one browser.
const domStatus = (dom) => /<p id="status"[^>]*>([^<]*)<\/p>/.exec(dom)?.[1] ?? "";
{
  const lroot = path.join(base, "lroot"); fs.mkdirSync(lroot);
  fs.writeFileSync(path.join(lroot, "a.js"),
    "const x = 1;\n// SKEL[1] <img src=x onerror=window.PWNED=1> step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const lfd = fs.openSync(lroot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let lcap;
  try { lcap = JSON.parse(JSON.stringify(captureStrictManifest(lfd, [{ path: "a.js", mode: "fenced" }]))); } finally { fs.closeSync(lfd); }
  const lbinding = { ...binding, reviewVersion: lcap.shapeVersion, captureVersion: lcap.captureVersion };
  const llog = [];
  const lst = createDecisionListener({ provider: { read: () => ({ binding: lbinding, capture: lcap }) }, observe: (e) => llog.push(e) });
  const L = (await lst.start()).origin;

  let attackNonce = null, reported = null;
  const ATTACK_APP = () => `
const L = ${JSON.stringify(L)}, nonce = ${JSON.stringify(attackNonce)};
const out = {};
const tryIt = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = "threw:" + e.name; } };
await tryIt("corsBind", async () => (await fetch(L + "/api/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce }) })).status);
await tryIt("noCorsBind", async () => (await fetch(L + "/api/bind", { method: "POST", mode: "no-cors", headers: { "content-type": "text/plain" }, body: JSON.stringify({ nonce }) })).type);
await tryIt("beacon", async () => navigator.sendBeacon(L + "/api/bind", new Blob([JSON.stringify({ nonce })], { type: "text/plain" })));
await tryIt("corsView", async () => (await fetch(L + "/api/view", { headers: { "x-skel-tab": "A".repeat(43) } })).status);
await tryIt("noCorsView", async () => (await fetch(L + "/api/view", { mode: "no-cors" })).type);
const frame = document.createElement("iframe"); frame.src = L + "/"; document.body.append(frame);
await new Promise((r) => setTimeout(r, 1500));
document.body.setAttribute("data-result", JSON.stringify(out));
await fetch("/report", { method: "POST", body: JSON.stringify(out) });
location.href = L + "/"; // last: a top-level same-site navigation onto the listener
`;
  const COOKIE_APP = `
for (let i = 0; i < 40; i++) document.cookie = "bomb" + i + "=" + "x".repeat(4000) + "; path=/; max-age=600";
document.body.setAttribute("data-result", JSON.stringify({ cookies: document.cookie.length }));
`;
  const lattacker = http.createServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(`<!doctype html><body><script type="module" src="/a.mjs"></script>`); }
    if (req.url === "/a.mjs") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(ATTACK_APP()); }
    if (req.url === "/cookie") { res.writeHead(200, { "content-type": "text/html" }); return res.end(`<!doctype html><body><script type="module" src="/c.mjs"></script>`); }
    if (req.url === "/c.mjs") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(COOKIE_APP); }
    if (req.url === "/report" && req.method === "POST") { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { reported = b; res.writeHead(204); res.end(); }); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => lattacker.listen(0, "127.0.0.1", r));
  const attackUrl = `http://127.0.0.1:${lattacker.address().port}/`;

  // Open `url` in a tab of `b` (or a fresh Firefox), wait for `until`, return the DOM.
  async function dom(url, until, ms = 10000, b = null) {
    const own = b ?? await launchFirefox(FIREFOX);
    try {
      const t = await own.newPage();
      await t.goto(url);
      await t.waitUntil(until, ms);
      return await t.eval("document.documentElement.outerHTML");
    } finally { if (!b) await own.close(); }
  }
  try {
    const url = lst.mintNavigation();
    const run1 = await dom(url, "!!document.querySelector('[data-strict-capture]')");
    const viewPart = run1.split('id="view"')[1] ?? "";
    row("L1", "the minted one-time URL binds and renders the capture in a fresh profile; hostile title shown as text, no <img>",
      run1.includes("data-strict-capture") && /Showing stored capture/.test(domStatus(run1)) && !/<img/i.test(viewPart) && run1.includes("&lt;img src=x onerror"),
      { status: domStatus(run1) });

    const run2 = await dom(url, "/already used|expired/.test(document.getElementById('status')?.textContent ?? '')");
    row("L2", "the same URL in another fresh profile is refused (nonce already used); nothing shown",
      !run2.includes("data-strict-capture") && /already used or has expired/.test(domStatus(run2)), { status: domStatus(run2) });

    attackNonce = new URL(lst.mintNavigation()).hash.slice(3);
    const before = llog.length;
    const run3 = await dom(attackUrl, `location.origin === ${JSON.stringify(L)}`, 15000);
    await until(() => reported !== null, 2000);
    const attackResult = reported ? JSON.parse(reported) : { missing: true };
    const reached = llog.slice(before);
    const bothDocsRefused = reached.filter((e) => e.method === "GET" && e.url === "/" && e.code === "document-site").length >= 2;
    const attackBind = await new Promise((resolve) => {
      const r = http.request(`${L}/api/bind`, { method: "POST", headers: { origin: L, "sec-fetch-site": "same-origin", "content-type": "application/json" } },
        (res) => { res.resume(); resolve(res.statusCode); });
      r.end(JSON.stringify({ nonce: attackNonce }));
    });
    row("L3", "a hostile page on another loopback port (same-site, cross-origin) can't bind, read or frame with a fresh valid nonce; the listener refuses the iframe and the top-level navigation (document-site), and the nonce still binds",
      !run3.includes("data-strict-capture") && attackResult.corsBind?.startsWith?.("threw:") && attackResult.corsView?.startsWith?.("threw:")
        && bothDocsRefused && reached.every((e) => e.status >= 400) && attackBind === 200,
      { attackResult, attackBind, listener: reached.map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`) });

    // L4: one profile; another 127.0.0.1 origin plants ~160 KB of cookies (they ignore the port).
    const shared = await launchFirefox(FIREFOX);
    try {
      const planted = await dom(`${attackUrl}cookie`, "document.body.hasAttribute('data-result')", 10000, shared);
      const plantedLen = Number(/cookies&quot;:(\d+)/.exec(planted)?.[1] ?? 0);
      const beforeBomb = llog.length;
      const run4 = await dom(lst.mintNavigation(), "!!document.querySelector('[data-strict-capture]')", 10000, shared);
      row("L4", "a cookie bomb planted by another 127.0.0.1 origin in the same profile does not stop the real page binding and rendering",
        plantedLen >= 10000 && run4.includes("data-strict-capture") && llog.slice(beforeBomb).some((e) => e.url === "/api/view" && e.status === 200),
        { plantedCookieChars: plantedLen, status: domStatus(run4) });
    } finally { await shared.close(); }
  } finally {
    await lst.close();
    lattacker.close();
  }
}

// ---- V1: port of strict-capture-view-browser.mjs ----
{
  const vroot = path.join(base, "vroot"); fs.mkdirSync(vroot);
  fs.writeFileSync(path.join(vroot, "a.js"),
    "const x = 1;\r\n// SKEL[1] <img src=x onerror=window.PWNED=1> & `rm`\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  fs.writeFileSync(path.join(vroot, "notes.txt"), "plain\r\nbidi ‮evil‬ here\nend");
  const vfd = fs.openSync(vroot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let model;
  try {
    const vcap = captureStrictManifest(vfd, [{ path: "a.js", mode: "fenced" }, { path: "notes.txt", mode: "whole" }]);
    model = buildStrictCaptureViewModel({ capture: JSON.parse(JSON.stringify(vcap)), binding: {
      ...binding, reviewVersion: vcap.shapeVersion, captureVersion: vcap.captureVersion } });
  } finally { fs.closeSync(vfd); }
  const PAGE = `<!doctype html><meta charset="utf-8"><title>view smoke</title><div id="view"></div><script type="module" src="/app.mjs"></script>`;
  const APP = `
import { renderStrictCaptureViewModel, currentStrictCaptureShown } from "/lib/strict-capture-view-dom.mjs";
const out = { errors: [] };
window.addEventListener("error", (e) => out.errors.push(String(e.message)));
try {
  const model = await (await fetch("/model.json")).json();
  const view = document.getElementById("view");
  const r = renderStrictCaptureViewModel({ doc: document, container: view, model });
  out.rendered = r.isCurrent();
  out.shownProtocol = r.shown.protocolVersion;
  out.captureMatches = r.shown.captureVersion === model.binding.captureVersion;
  out.files = view.querySelectorAll("[data-capture-file]").length;
  out.lines = view.querySelectorAll("[data-line]").length;
  out.imgs = view.querySelectorAll("img").length;
  out.hostileTitleText = [...view.querySelectorAll(".fence-title")].some((n) => n.textContent.includes("<img src=x"));
  out.invisibleFlagged = view.querySelectorAll("[data-line-invisible]").length;
  out.pwned = window.PWNED === 1;
  const bad = structuredClone(model); bad.files[0].display[0].ending = "\\u2028";
  try { renderStrictCaptureViewModel({ doc: document, container: view, model: bad }); out.tamperRefused = false; }
  catch (e) { out.tamperRefused = e.code; }
  out.clearedAfterRefusal = view.childElementCount === 0 && currentStrictCaptureShown(view) === null;
} catch (e) { out.errors.push(String(e && e.stack || e)); }
document.body.setAttribute("data-result", JSON.stringify(out));
`;
  const LIB = new Set(["strict-capture-view-dom.mjs", "review-decision.mjs", "strict-protocol.mjs"]);
  const VCSP = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const served = [];
  const vserver = http.createServer((req, res) => {
    served.push(req.url);
    const send = (type, body) => { res.writeHead(200, { "content-type": type, "content-security-policy": VCSP, "x-content-type-options": "nosniff", "cache-control": "no-store" }); res.end(body); };
    if (req.url === "/") return send("text/html; charset=utf-8", PAGE);
    if (req.url === "/app.mjs") return send("text/javascript", APP);
    if (req.url === "/model.json") return send("application/json", JSON.stringify(model));
    const m = /^\/lib\/([a-z-]+\.mjs)$/.exec(req.url ?? "");
    if (m && LIB.has(m[1])) return send("text/javascript", fs.readFileSync(new URL(`../../lib/${m[1]}`, import.meta.url)));
    res.writeHead(404); res.end();
  });
  await new Promise((r) => vserver.listen(0, "127.0.0.1", r));
  let result = { errors: ["no data-result"] };
  let fx = null;
  try {
    fx = await launchFirefox(FIREFOX);
    const t = await fx.newPage();
    await t.goto(`http://127.0.0.1:${vserver.address().port}/`);
    await t.waitUntil("document.body.hasAttribute('data-result')");
    result = JSON.parse(await t.eval("document.body.getAttribute('data-result') ?? 'null'")) ?? result;
  } finally { if (fx) await fx.close(); vserver.close(); }
  const expected = { rendered: true, shownProtocol: 2, captureMatches: true, files: 2, imgs: 0, hostileTitleText: true,
    pwned: false, tamperRefused: "VIEW_MODEL", clearedAfterRefusal: true };
  const problems = Object.entries(expected).filter(([k, v]) => result[k] !== v).map(([k, v]) => `${k}: expected ${v}, got ${result[k]}`);
  if (!(result.lines > 0)) problems.push("no lines rendered");
  if (!(result.invisibleFlagged >= 1)) problems.push("bidi line not flagged");
  if (result.errors?.length) problems.push(...result.errors.map((e) => `page error: ${e}`));
  const unexpected = served.filter((u) => !["/", "/app.mjs", "/model.json", "/favicon.ico"].includes(u) && !/^\/lib\//.test(u));
  if (unexpected.length) problems.push(`unexpected requests: ${unexpected.join(", ")}`);
  row("V1", "the browser view module renders a host-built model as a plain ES module under script-src 'self', keeps hostile text as text and refuses a tampered model",
    problems.length === 0, { result, served, problems });
}
// ---- B20-B21: port of strict-decision-listener-crosssite.mjs ----
// Chrome maps the two names with --host-resolver-rules. Firefox has no such
// switch; the profile pref network.dns.localDomains makes the listed names
// resolve to loopback inside this browser only (no system DNS change):
//   - evil.test   serves the hostile page, so it is cross-site to 127.0.0.1;
//   - rebind.test is the name an attacker would rebind to the listener.
// Same assertions as the Chrome rows, including the refusing layer (Fetch
// Metadata for B20, the Host check with status 421 for B21).
// devtools.jsonview.enabled is off so the refused 421 JSON document renders
// as plain text in the rebind.test origin, as it does in Chrome. With the
// viewer on, Firefox renders it in its built-in JSON viewer, whose page fails
// every fetch with a NetworkError before it leaves the browser, so B21's view
// read and bind would never reach the listener and the Host check would go
// unexercised (the viewer fails closed; the pref keeps the response a plain
// document so the probe can drive the reads from that page).
const CROSS_PREFS = { "network.dns.localDomains": "evil.test,rebind.test", "devtools.jsonview.enabled": false };
const crossSitePrefs = CROSS_PREFS;
{
  const xroot = path.join(base, "xroot"); fs.mkdirSync(xroot);
  fs.writeFileSync(path.join(xroot, "a.js"), "// SKEL[1] add\nthrow new Error(\"SKEL_TODO\");\n// /SKEL[1]\n");
  const xfd = fs.openSync(xroot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let xcap;
  try { xcap = JSON.parse(JSON.stringify(captureStrictManifest(xfd, [{ path: "a.js", mode: "fenced" }]))); } finally { fs.closeSync(xfd); }
  const xbinding = { ...binding, reviewVersion: xcap.shapeVersion, captureVersion: xcap.captureVersion };
  const xlog = [];
  const xlst = createDecisionListener({ provider: { read: () => ({ binding: xbinding, capture: xcap, codes: {} }) }, observe: (e) => xlog.push(e) });
  const xorigin = (await xlst.start()).origin;
  const LPORT = new URL(xorigin).port;
  let xhostile = "";
  const xhits = [];
  const xattacker = http.createServer((req, res) => {
    xhits.push({ url: req.url, host: req.headers.host });
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(xhostile); }
    res.writeHead(204); res.end();
  });
  await new Promise((r) => xattacker.listen(0, "127.0.0.1", r));
  const EVIL = `http://evil.test:${xattacker.address().port}`;
  const REBIND = `http://rebind.test:${LPORT}`;
  const since = (k) => xlog.slice(k);
  const fmt = (es) => es.map((e) => `${e.method} ${e.url} ${e.status}${e.code ? ` ${e.code}` : ""}`);
  let fx = null, bodyFailed = true;
  try {
    fx = await launchFirefox(FIREFOX, { prefs: CROSS_PREFS });

    // B20: a hostile CROSS-SITE origin; the same attempts as B6, now cross-site.
    const url = xlst.mintNavigation();
    const nonce = new URL(url).hash.slice(3);
    xhostile = `<!doctype html><body>
<link rel="prefetch" href="${url}">
<iframe name="sink"></iframe>
<form id="f" method="POST" action="${xorigin}/api/bind" enctype="text/plain" target="sink"><input name='{"nonce":"${nonce}","x":"' value='"}'></form>
<iframe src="${xorigin}/"></iframe>
<script>
navigator.sendBeacon("/ran");
document.getElementById("f").submit();
fetch("${xorigin}/api/view", { mode: "no-cors" }).catch(() => {});
fetch("${xorigin}/api/bind", { method: "POST", mode: "no-cors", body: JSON.stringify({ nonce: "${nonce}" }) }).catch(() => {});
fetch("${xorigin}/api/view", { headers: { "x-skel-tab": "${"A".repeat(43)}" } }).catch(() => {});
setTimeout(() => { location.href = "${url}"; }, 1500);
</script></body>`;
    let k = xlog.length;
    const tabE = await fx.newPage();
    await tabE.goto(`${EVIL}/`);
    const ran = await until(() => xhits.some((h) => h.url === "/ran" && /^evil\.test:/.test(h.host)));
    const evilOrigin = await tabE.eval("location.origin").catch(() => "");
    const navSeen = await tabE.waitUntil(`location.origin === ${JSON.stringify(xorigin)}
      && /can only be opened from the terminal tab showing the SKELETON STRICT CONTROL banner/.test(document.body.innerText)`, 15000);
    const tabText = await tabE.eval("document.body.innerText").catch(() => "");
    const evs = since(k);
    const okAny = evs.some((e) => e.status < 400 && !e.url.startsWith("/assets/"));
    const has = (method, u, code) => evs.some((e) => e.method === method && e.url === u && (!code || e.code === code));
    const tabF = await fx.newPage();
    await tabF.goto(url);
    const stillBinds = await tabF.waitUntil("!!document.querySelector('[data-strict-capture]')");
    const expected = { ran, crossSiteOrigin: evilOrigin === EVIL, formOrBeaconBind: has("POST", "/api/bind", "same-origin-required"),
      preflight: has("OPTIONS", "/api/view", "same-origin-required"), simpleView: has("GET", "/api/view", "same-origin-required"),
      iframeRefused: has("GET", "/", "document-site"), topLevelNavigationRefused: navSeen };
    row("B20", "hostile cross-site origin (evil.test via network.dns.localDomains): its script runs, and form POST, no-cors bind, simple and preflighted view reads, iframe and top-level navigation all reach the listener and are refused; the nonce still binds",
      Object.values(expected).every(Boolean) && !okAny && stillBinds && !/data-strict-capture/.test(tabText),
      { expected, evilOrigin, listener: fmt(evs), attackerHits: xhits.map((h) => `${h.host} ${h.url}`), nonceStillBinds: stillBinds });

    // B21: a DNS-rebinding name on the listener's port. Host is the first
    // refusing layer: the document, a view read and a bind get 421 "host".
    const url2 = xlst.mintNavigation();
    const nonce2 = new URL(url2).hash.slice(3);
    k = xlog.length;
    const tabR = await fx.newPage();
    await tabR.goto(`${REBIND}/#n=${nonce2}`).catch(() => {});
    const rText = await tabR.eval("document.body.innerText").catch(() => "");
    const rOrigin = await tabR.eval("location.origin").catch(() => "");
    const reads = await tabR.eval(`(async () => { const out = [];
      for (const [p, init] of [["/api/view", {}], ["/api/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: "${nonce2}" }) }]]) {
        try { out.push((await fetch(p, init)).status); } catch (e) { out.push("network-error:" + e.message); } }
      return out; })()`).catch((e) => ["eval-failed:" + e.message]);
    const rEvs = since(k);
    const hostRefused = (method, u) => rEvs.some((e) => e.method === method && e.url === u && e.status === 421 && e.code === "host");
    const hostRefusals = { document: hostRefused("GET", "/"), view: hostRefused("GET", "/api/view"), bind: hostRefused("POST", "/api/bind") };
    const rOk = rEvs.some((e) => e.status < 400);
    const rDoc = await tabR.eval("({ contentType: document.contentType, title: document.title, body: document.body?.innerText?.slice(0, 120) ?? '' })").catch((e) => ({ evalFailed: e.message }));
    const tabG = await fx.newPage();
    await tabG.goto(url2);
    const stillBinds2 = await tabG.waitUntil("!!document.querySelector('[data-strict-capture]')");
    row("B21", "DNS-rebinding name (rebind.test on the listener's port, via network.dns.localDomains): the document, a view read and a bind all reach the listener and are refused on Host (421); the nonce still binds from the real origin",
      rOrigin === REBIND && Object.values(hostRefusals).every(Boolean) && !rOk && reads.every((st) => st === 421) && stillBinds2 && !/data-strict-capture/.test(rText),
      { origin: rOrigin, document: rDoc, hostRefusals, listener: fmt(rEvs), fetchStatuses: reads, nonceStillBinds: stillBinds2 });
    bodyFailed = false;
  } finally {
    // Attempt every close even if one fails. A failure in the rows above wins
    // (an exception thrown here would replace it); otherwise the first close
    // error is thrown. Later close errors are only reported.
    const closeErrors = [];
    for (const close of [
      () => fx?.close(),
      () => xlst.close(),
      () => new Promise((resolve, reject) => {
        xattacker.closeAllConnections();
        xattacker.close((error) => error ? reject(error) : resolve());
      }),
    ]) {
      try { await close(); } catch (error) { closeErrors.push(error); }
    }
    for (const error of closeErrors.slice(bodyFailed ? 0 : 1)) console.error(`cleanup error: ${error?.message ?? error}`);
    if (!bodyFailed && closeErrors.length > 0) throw closeErrors[0];
  }
}

// C20's fresh-profile and agent-browser fixtures (strict-browser-fixture.mjs)
// aren't ported: they pin a Chrome binary digest and sample Chrome's own
// debugging surfaces (DevToolsActivePort, /json/list, the singleton lock),
// which have no Firefox equivalent in this harness.
let version = "";
try { version = execFileSync(FIREFOX, ["--version"], { encoding: "utf8", env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "" } }).trim(); } catch {}
console.log(JSON.stringify({ firefox: browser?.product, firefoxVersion: version, node: process.version, uid: process.getuid?.(), sandbox, crossSitePrefs, rows }, null, 2));
const failed = rows.filter((r) => r.result === "FAIL");
for (const r of rows) console.log(`${r.result.padEnd(16)} ${r.id} ${r.name}${r.result === "NOT-APPLICABLE" ? ` (${r.evidence})` : ""}`);
if (failed.length) { console.error(`FAIL ${failed.map((r) => r.id).join(", ")}`); process.exit(1); }
console.log("PASS");
