// #77 prototype protected decision listener: request checks over raw HTTP.
// Loopback only, ephemeral port, mock provider; nothing installed or persisted.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { createDecisionListener, DECISION_LISTENER_CSP, MAC_HEADER, REQUEST_HEADER, TAB_HEADER } from "../lib/strict-decision-listener.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { parseStrictCaptureViewModel } from "../lib/strict-capture-view-dom.mjs";

const linux = process.platform === "linux";
const REQ = "Q".repeat(43);
const lt = (name, fn) => test(name, { skip: !linux && "capture needs Linux" }, fn);

function realCapture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-listener-"));
  const root = path.join(base, "root"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.js"), "const a = 1;\n// SKEL[1] <b>step</b>\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return JSON.parse(JSON.stringify(captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }]))); }
  finally { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true }); }
}
const bindingFor = (cap) => ({ protocolVersion: 2, projectId: "example-project", sessionId: "example-session",
  reviewRoundId: "example-round", phase: "scaffold", reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion,
  approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false });

async function setup(t, opts = {}) {
  const cap = realCapture();
  let clock = 1_000_000;
  const provider = opts.provider ?? { read: () => ({ binding: bindingFor(cap), capture: cap }) };
  const l = createDecisionListener({ provider, now: () => clock, observe: opts.observe });
  const { origin } = await l.start();
  t.after(() => l.close());
  const port = Number(new URL(origin).port);
  const host = `127.0.0.1:${port}`;
  const req = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: url, headers: { host, ...headers }, agent: false }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
  const doc = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  // The page sends a fresh request nonce per load; tests use a fixed one unless they vary it.
  const api = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", [REQUEST_HEADER]: REQ };
  const post = { ...api, origin, "content-type": "application/json" };
  const nonceOf = (u) => new URL(u).hash.slice(3);
  const bind = async (nonce) => req("POST", "/api/bind", post, JSON.stringify({ nonce }));
  return { l, cap, origin, port, host, req, doc, api, post, nonceOf, bind, tick: (ms) => { clock += ms; } };
}

lt("document needs exact Host and Sec-Fetch-Site none/navigate/document; responses carry the strict headers", async (t) => {
  const s = await setup(t);
  const ok = await s.req("GET", "/", s.doc);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["content-security-policy"], DECISION_LISTENER_CSP);
  assert.equal(ok.headers["x-frame-options"], "DENY");
  assert.equal(ok.headers["cache-control"], "no-store");
  assert.equal(ok.headers["referrer-policy"], "no-referrer");
  assert.equal(ok.headers["cross-origin-resource-policy"], "same-origin");
  assert.match(ok.text, /src="\/assets\/strict-decision-app\.mjs"/);
  assert.doesNotMatch(ok.text, /<script>(?!<)/, "no inline script");
  for (const site of ["same-origin", "same-site", "cross-site"]) assert.equal((await s.req("GET", "/", { ...s.doc, "sec-fetch-site": site })).status, 403, site);
  assert.equal((await s.req("GET", "/", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 403, "missing site");
  assert.equal((await s.req("GET", "/", { ...s.doc, "sec-fetch-dest": "iframe" })).status, 403, "framed");
  for (const host of [`localhost:${s.port}`, `0.0.0.0:${s.port}`, `[::1]:${s.port}`, "127.0.0.1", `127.0.0.2:${s.port}`, `evil.example:${s.port}`])
    assert.equal((await s.req("GET", "/", { ...s.doc, host })).status, 421, host);
});

lt("only fixed assets, same-origin with the right destination", async (t) => {
  const s = await setup(t);
  const a = await s.req("GET", "/assets/strict-capture-view-dom.mjs", { ...s.api, "sec-fetch-dest": "script" });
  assert.equal(a.status, 200);
  assert.equal(a.text, fs.readFileSync(new URL("../lib/strict-capture-view-dom.mjs", import.meta.url), "utf8"));
  assert.match(a.headers["content-type"], /^text\/javascript/);
  assert.equal((await s.req("GET", "/assets/strict-decision.css", { ...s.api, "sec-fetch-dest": "style" })).status, 200);
  assert.equal((await s.req("GET", "/assets/strict-capture-view-dom.mjs", { ...s.api, "sec-fetch-dest": "style" })).status, 403);
  assert.equal((await s.req("GET", "/assets/strict-capture-view-dom.mjs", { ...s.api, "sec-fetch-site": "same-site", "sec-fetch-dest": "script" })).status, 403);
  for (const p of ["/assets/strict-capture.mjs", "/assets/../lib/strict-capture.mjs", "/assets/%2e%2e/package.json", "/lib/strict-protocol.mjs", "/assets/strict-decision-app.mjs?x", "/.skeleton/serve.json"])
    assert.equal((await s.req("GET", p, { ...s.api, "sec-fetch-dest": "script" })).status, 404, p);
});

lt("bind: exact Origin, JSON only, one-time unexpired nonce; minting again revokes earlier nonces and tabs", async (t) => {
  const s = await setup(t);
  const n1 = s.nonceOf(s.l.mintNavigation());
  const { origin: _o, ...noOrigin } = s.post;
  assert.equal((await s.req("POST", "/api/bind", noOrigin, JSON.stringify({ nonce: n1 }))).status, 403, "no origin");
  for (const origin of [`http://localhost:${s.port}`, `http://127.0.0.1:${s.port + 1}`, "null", `https://127.0.0.1:${s.port}`])
    assert.equal((await s.req("POST", "/api/bind", { ...s.post, origin }, JSON.stringify({ nonce: n1 }))).status, 403, origin);
  for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"])
    assert.equal((await s.req("POST", "/api/bind", { ...s.post, "content-type": ct }, JSON.stringify({ nonce: n1 }))).status, 415, ct);
  assert.equal((await s.req("POST", "/api/bind", s.post, JSON.stringify({ nonce: n1, extra: 1 }))).status, 400);
  assert.equal((await s.req("POST", "/api/bind", { ...s.post, "sec-fetch-site": "same-site" }, JSON.stringify({ nonce: n1 }))).status, 403);
  const ok = await s.bind(n1);
  assert.equal(ok.status, 200);
  const tab = JSON.parse(ok.text).tab;
  assert.match(tab, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await s.bind(n1)).status, 403, "reused nonce");
  assert.equal((await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab })).status, 200);
  const n2 = s.nonceOf(s.l.mintNavigation());
  assert.equal((await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab })).status, 403, "reopen revokes the old tab");
  const n3 = s.nonceOf(s.l.mintNavigation());
  assert.equal((await s.bind(n2)).status, 403, "superseded nonce");
  s.tick(2 * 60 * 1000);
  assert.equal((await s.bind(n3)).status, 403, "expired nonce");
});

lt("oversized bind body is cut off and the nonce stays bindable", async (t) => {
  const s = await setup(t);
  const nonce = s.nonceOf(s.l.mintNavigation());
  const padded = JSON.stringify({ nonce }) + " ".repeat(2048); // valid JSON, only too big
  const r = await s.req("POST", "/api/bind", s.post, padded).catch((e) => ({ error: e.code }));
  assert.ok(r.error || r.status >= 400, JSON.stringify(r));
  assert.equal((await s.bind(nonce)).status, 200, "the cut-off request did not consume the nonce");
});

lt("non-ASCII tab or nonce values are refused without crashing the listener", async (t) => {
  const s = await setup(t);
  const nonce = s.nonceOf(s.l.mintNavigation());
  const bad = "\u00e9".repeat(43);
  const a = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: Buffer.from(bad).toString("latin1") });
  assert.equal(a.status, 403);
  assert.equal((await s.req("POST", "/api/bind", s.post, JSON.stringify({ nonce: bad }))).status, 403);
  assert.equal((await s.bind(nonce)).status, 200, "listener still alive and the real nonce still valid");
});

lt("a cookie bomb (~700 KiB of cookies set by another 127.0.0.1 origin) does not take the page down", async (t) => {
  const s = await setup(t);
  const cookie = Array.from({ length: 180 }, (_, i) => `c${i}=${"x".repeat(3990)}`).join("; ");
  const r = await s.req("GET", "/", { ...s.doc, cookie });
  assert.equal(r.status, 200);
  const tab = JSON.parse((await s.req("POST", "/api/bind", { ...s.post, cookie }, JSON.stringify({ nonce: s.nonceOf(s.l.mintNavigation()) }))).text).tab;
  assert.equal((await s.req("GET", "/api/view", { ...s.api, cookie, [TAB_HEADER]: tab })).status, 200);
});

lt("a refused document gets a static script-free reopen page, not JSON", async (t) => {
  const s = await setup(t);
  const r = await s.req("GET", "/", { ...s.doc, "sec-fetch-site": "same-origin" }); // e.g. a reload
  assert.equal(r.status, 403);
  assert.match(r.headers["content-type"], /^text\/html/);
  assert.match(r.text, /Reopen the decision page/);
  // #446 nit: the refused page names the control tab by its banner, not as a window.
  assert.ok(r.text.includes("This page can only be opened from the terminal tab showing the SKELETON STRICT CONTROL banner."));
  assert.doesNotMatch(r.text, /control window|window titled/);
  assert.doesNotMatch(r.text, /<script|<link|src=|href=/i);
  assert.equal(r.headers["content-security-policy"], DECISION_LISTENER_CSP);
});

lt("raw protocol edge cases: duplicate Host, HTTP/1.0, absolute-form targets", async (t) => {
  const s = await setup(t);
  const raw = (text) => new Promise((resolve) => {
    const sock = net.connect(s.port, "127.0.0.1", () => sock.end(text));
    let out = ""; sock.on("data", (d) => { out += d; }); sock.on("close", () => resolve(out)); sock.on("error", () => resolve(out));
  });
  const meta = "sec-fetch-site: none\r\nsec-fetch-mode: navigate\r\nsec-fetch-dest: document\r\nconnection: close\r\n";
  assert.match(await raw(`GET / HTTP/1.1\r\nhost: ${s.host}\r\nhost: evil.example:1\r\n${meta}\r\n`), /^HTTP\/1\.1 (421|400)/);
  assert.match(await raw(`GET / HTTP/1.1\r\nhost: evil.example:1\r\nhost: ${s.host}\r\n${meta}\r\n`), /^HTTP\/1\.1 (421|400)/);
  assert.match(await raw(`GET / HTTP/1.0\r\nhost: ${s.host}\r\n${meta}\r\n`), /^HTTP\/1\.1 505/);
  assert.match(await raw(`GET http://${s.host}/ HTTP/1.1\r\nhost: ${s.host}\r\n${meta}\r\n`), /^HTTP\/1\.1 (4\d\d)/);
  assert.match(await raw(`GET / HTTP/1.1\r\nhost: ${s.host}\r\n${meta}\r\n`), /^HTTP\/1\.1 200/, "control: a clean request still works");
});

lt("view/state need the live tab binding; the model is a valid browser view model", async (t) => {
  const s = await setup(t);
  assert.equal((await s.req("GET", "/api/view", s.api)).status, 403, "no binding");
  assert.equal((await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: "A".repeat(43) })).status, 403, "forged");
  const tab = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text).tab;
  const v = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab });
  assert.equal(v.status, 200);
  const body = JSON.parse(v.text);
  assert.deepEqual(Object.keys(body), ["view", "codes", "codesDropped"]);
  assert.deepEqual(body.codes, {});
  assert.equal(body.codesDropped, false);
  const model = parseStrictCaptureViewModel(body.view);
  assert.equal(model.shown.captureVersion, s.cap.captureVersion);
  const st = JSON.parse((await s.req("GET", "/api/state", { ...s.api, [TAB_HEADER]: tab })).text);
  assert.deepEqual(Object.keys(st), ["binding"]);
  assert.equal((await s.req("GET", "/api/view", { "sec-fetch-site": "same-site", [TAB_HEADER]: tab })).status, 403, "same-site");
  assert.equal((await s.req("GET", "/api/view", { [TAB_HEADER]: tab })).status, 403, "no fetch metadata");
});

lt("a provider failure or mismatched pair refuses with a code and leaks nothing", async (t) => {
  let mode = "throw";
  const cap = realCapture();
  const s = await setup(t, { provider: { read: () => {
    if (mode === "throw") throw new Error("/secret/path leaked");
    return { binding: { ...bindingFor(cap), captureVersion: "0".repeat(64) }, capture: cap };
  } } });
  const tab = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text).tab;
  const a = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab });
  assert.deepEqual([a.status, JSON.parse(a.text)], [503, { error: "unavailable" }]);
  mode = "pair";
  const b = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab });
  assert.deepEqual([b.status, JSON.parse(b.text)], [503, { error: "VIEW_PAIR" }]);
});

lt("window navigation observes a finished matching view exactly once", async (t) => {
  const s = await setup(t);
  const binding = bindingFor(s.cap);
  assert.throws(() => s.l.mintWindowNavigation({ ...binding, extra: true }), TypeError);
  const navigation = s.l.mintWindowNavigation(binding);
  assert.ok(Object.isFrozen(navigation));
  binding.reviewRoundId = "changed-after-mint";
  assert.equal(navigation.takeView(), false);
  assert.equal(navigation.isCurrent(), false);

  const bound = await s.bind(s.nonceOf(navigation.url));
  assert.equal(bound.status, 200);
  const headers = { ...s.api, [TAB_HEADER]: JSON.parse(bound.text).tab };
  assert.equal(navigation.takeView(), false);
  assert.equal((await s.req("GET", "/api/state", headers)).status, 200);
  assert.equal(navigation.takeView(), false);
  assert.equal((await s.req("GET", "/api/view", headers)).status, 200);
  assert.equal(navigation.takeView(), true);
  assert.equal(navigation.isCurrent(), true);
  assert.equal(navigation.takeView(), false);
  assert.equal((await s.req("GET", "/api/view", headers)).status, 200);
  assert.equal(navigation.takeView(), false);
});

lt("the window phrase is delivered only with its selected capture", async (t) => {
  const cap = realCapture();
  const binding = bindingFor(cap);
  let provided = binding;
  const s = await setup(t, { provider: { read: () => ({ binding: provided, capture: cap }) } });
  const phrase = "amber harbor cedar";
  assert.throws(() => s.l.mintWindowNavigation(binding, { windowPhrase: "bad format" }), TypeError);
  const selected = s.l.mintWindowNavigation(binding, { windowPhrase: phrase });
  assert.ok(!selected.url.includes(phrase));
  const shell = await s.req("GET", "/", s.doc);
  assert.match(shell.text, /id="window-phrase" hidden/);
  assert.ok(!shell.text.includes(phrase));
  const bind = async (url) => {
    const res = await s.bind(s.nonceOf(url));
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes(phrase));
    return { ...s.api, [TAB_HEADER]: JSON.parse(res.text).tab };
  };
  const headers = await bind(selected.url);
  const read = async (route, tab = headers) => {
    const res = await s.req("GET", route, tab);
    assert.equal(res.status, 200);
    return JSON.parse(res.text);
  };
  assert.equal((await read("/api/state")).windowPhrase, undefined);
  assert.equal((await read("/api/view")).windowPhrase, phrase);
  provided = { ...binding, reviewRoundId: "another-round" };
  assert.equal((await read("/api/view")).windowPhrase, undefined);
  provided = binding;
  const replacementPhrase = "copper forest robin";
  const replacement = s.l.mintWindowNavigation(binding, { windowPhrase: replacementPhrase });
  const replacementHeaders = await bind(replacement.url);
  const replaced = await s.req("GET", "/api/view", headers);
  assert.equal(replaced.status, 403);
  assert.equal(JSON.parse(replaced.text).windowPhrase, undefined);
  assert.equal((await read("/api/view", replacementHeaders)).windowPhrase, replacementPhrase);
  const plainHeaders = await bind(s.l.mintNavigation());
  assert.equal((await read("/api/view", plainHeaders)).windowPhrase, undefined);
});

lt("sts-tij9 review: the window check binds the full capture version, not the 12-character prefix", async (t) => {
  const cap = realCapture();
  const binding = bindingFor(cap);
  const s = await setup(t, { provider: { read: () => ({ binding, capture: cap }) } });
  const flip = (c) => (c === "0" ? "1" : "0");
  const tail = binding.captureVersion.slice(12);
  // Same first 12 characters as the served capture; one character differs after them.
  const lookalike = { ...binding,
    captureVersion: binding.captureVersion.slice(0, 12) + flip(tail[0]) + tail.slice(1) };
  assert.notEqual(lookalike.captureVersion, binding.captureVersion);
  assert.equal(lookalike.captureVersion.slice(0, 12), binding.captureVersion.slice(0, 12));
  const phrase = "amber harbor cedar";
  const navigation = s.l.mintWindowNavigation(lookalike, { windowPhrase: phrase });
  // sts-sj8i: the shell names the control tab by its banner, never as a titled window.
  const shell = await s.req("GET", "/", s.doc);
  assert.ok(shell.text.includes("type it only in the terminal tab showing the SKELETON STRICT CONTROL banner."));
  assert.doesNotMatch(shell.text, /control window|window titled/);
  const bound = await s.bind(s.nonceOf(navigation.url));
  assert.equal(bound.status, 200);
  const headers = { ...s.api, [TAB_HEADER]: JSON.parse(bound.text).tab };
  const view = await s.req("GET", "/api/view", headers);
  assert.equal(view.status, 200, "the served capture itself renders");
  assert.equal(JSON.parse(view.text).windowPhrase, undefined, "no phrase for a prefix-only match");
  assert.ok(!view.text.includes(phrase));
  assert.equal(navigation.takeView(), false);
  assert.equal(navigation.isCurrent(), false);
});

lt("#446 nit: a capture version differing only in its last character is not the selected capture", async (t) => {
  const cap = realCapture();
  const binding = bindingFor(cap);
  const s = await setup(t, { provider: { read: () => ({ binding, capture: cap }) } });
  const last = binding.captureVersion.at(-1);
  // Every character but the last matches, so any prefix-length shortcut passes it.
  const lookalike = { ...binding, captureVersion: binding.captureVersion.slice(0, -1) + (last === "0" ? "1" : "0") };
  assert.notEqual(lookalike.captureVersion, binding.captureVersion);
  assert.equal(lookalike.captureVersion.length, binding.captureVersion.length);
  const phrase = "amber harbor cedar";
  const navigation = s.l.mintWindowNavigation(lookalike, { windowPhrase: phrase });
  const bound = await s.bind(s.nonceOf(navigation.url));
  assert.equal(bound.status, 200);
  const headers = { ...s.api, [TAB_HEADER]: JSON.parse(bound.text).tab };
  const view = await s.req("GET", "/api/view", headers);
  assert.equal(view.status, 200, "the served capture itself renders");
  assert.equal(JSON.parse(view.text).windowPhrase, undefined, "no phrase for an all-but-last match");
  assert.ok(!view.text.includes(phrase));
  assert.equal(navigation.takeView(), false);
  assert.equal(navigation.isCurrent(), false);
});

lt("new mismatched or failed views clear an untaken window observation", async (t) => {
  const cap = realCapture();
  const binding = bindingFor(cap);
  let providedBinding = binding;
  const s = await setup(t, { provider: { read() {
    if (!providedBinding) throw new Error("provider unavailable");
    return { binding: providedBinding, capture: cap };
  } } });
  const navigation = s.l.mintWindowNavigation(binding);
  const bound = await s.bind(s.nonceOf(navigation.url));
  assert.equal(bound.status, 200);
  const headers = { ...s.api, [TAB_HEADER]: JSON.parse(bound.text).tab };
  const getView = () => s.req("GET", "/api/view", headers);

  assert.equal((await getView()).status, 200);
  providedBinding = { ...binding, reviewRoundId: "another-round" };
  assert.equal((await getView()).status, 200);
  assert.equal(navigation.takeView(), false);
  assert.equal(navigation.isCurrent(), false);

  providedBinding = binding;
  assert.equal((await getView()).status, 200);
  providedBinding = null;
  assert.equal((await getView()).status, 503);
  assert.equal(navigation.takeView(), false);
});

lt("a superseded response cannot count, and closing invalidates a finished observation", async (t) => {
  let replacement;
  let supersedeOnFinish = true;
  const s = await setup(t, { observe({ url, status }) {
    if (url === "/api/view" && status === 200 && supersedeOnFinish) {
      supersedeOnFinish = false;
      replacement = s.l.mintWindowNavigation(bindingFor(s.cap));
    }
  } });
  const navigation = s.l.mintWindowNavigation(bindingFor(s.cap));
  const requestView = async (window) => {
    const bound = await s.bind(s.nonceOf(window.url));
    assert.equal(bound.status, 200);
    return s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: JSON.parse(bound.text).tab });
  };
  assert.equal((await requestView(navigation)).status, 200);
  assert.equal(navigation.takeView(), false);
  assert.equal(replacement.takeView(), false);
  assert.equal((await requestView(replacement)).status, 200);
  await s.l.close();
  assert.equal(replacement.takeView(), false);
  assert.throws(() => s.l.mintWindowNavigation(bindingFor(s.cap)), /listener not started/);
});

lt("no decision routes, no preflight, no CORS headers, cookies grant nothing", async (t) => {
  const s = await setup(t);
  const tab = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text).tab;
  for (const p of ["/api/approve", "/api/decision", "/api/reshape", "/api/finalize", "/api/recapture", "/api/intent", "/api/submit"])
    assert.equal((await s.req("POST", p, { ...s.post, [TAB_HEADER]: tab }, "{}")).status, 404, p);
  const pre = await s.req("OPTIONS", "/api/bind", { ...s.api, origin: s.origin, "access-control-request-method": "POST" });
  assert.equal(pre.status, 405);
  for (const m of ["PUT", "DELETE", "PATCH"]) assert.equal((await s.req(m, "/api/view", { ...s.api, [TAB_HEADER]: tab })).status, 405, m);
  const responses = [pre, await s.req("GET", "/", s.doc), await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab, origin: "http://evil.example" })];
  for (const r of responses) for (const k of Object.keys(r.headers)) assert.doesNotMatch(k, /^access-control-/);
  assert.equal((await s.req("GET", "/api/view", { ...s.api, cookie: `tab=${tab}` })).status, 403, "cookie is not a binding");
});

test("listener and app are prototypes: only the unattached launcher worker in lib/bin imports them; app has no storage or sinks", () => {
  const lib = new URL("../lib/", import.meta.url);
  // test/strict-launcher-listener.test.mjs pins that nothing reaches the worker.
  const own = new Set(["strict-decision-listener.mjs", "strict-decision-app.mjs", "strict-launcher-listener-worker.mjs"]);
  for (const f of fs.readdirSync(lib).filter((n) => !own.has(n)))
    assert.doesNotMatch(fs.readFileSync(new URL(f, lib), "utf8"), /strict-decision-(listener|app)/, f);
  for (const f of fs.readdirSync(new URL("../bin/", import.meta.url)))
    assert.doesNotMatch(fs.readFileSync(new URL(`../bin/${f}`, import.meta.url), "utf8"), /strict-decision-(listener|app)/, f);
  const app = fs.readFileSync(new URL("strict-decision-app.mjs", lib), "utf8").replace(/^\s*\/\/.*$/gm, "");
  for (const bad of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /localStorage/, /sessionStorage/, /document\.cookie/, /eval\(/, /new Function/, /\/api\/(approve|decision|reshape|finalize|recapture|submit)/])
    assert.doesNotMatch(app, bad);
  const imports = [...app.matchAll(/^import [\s\S]*? from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["./strict-capture-view-dom.mjs", "./strict-decision-codes.mjs"]);
});

// ---- H3 proposal: codes travel with the capture they bind (prototype) ----
const CODE = "K7M2-QX9D";
lt("codes are served in the same response as the capture they bind; mismatched codes are dropped, the capture still shows", async (t) => {
  const cap = realCapture();
  let codes = null;
  const s = await setup(t, { provider: { read: () => ({ binding: bindingFor(cap), capture: cap, codes }) } });
  const tab = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text).tab;
  const get = async () => s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab });
  codes = { approve: { code: CODE, revision: 3, reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion } };
  const ok = await get();
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text).codes, codes);
  assert.equal(JSON.parse(ok.text).codesDropped, false);
  const bad = [
    { approve: { ...codes.approve, captureVersion: "0".repeat(64) } },           // another capture
    { reshape: { ...codes.approve } },                                             // not allowed in scaffold
    { approve: { ...codes.approve, code: "k7m2-qx9d" } },                          // not canonical
    { approve: { ...codes.approve, code: "K7M2QX9D" } },
    { approve: { ...codes.approve, extra: 1 } },
    { approve: { ...codes.approve, revision: -1 } },
    { finalize: { ...codes.approve } },                                            // finalize is out of v1
  ];
  // approve while notes are pending is dropped too

  for (const [i, c] of bad.entries()) {
    codes = c;
    const r = await get();
    const body = JSON.parse(r.text);
    assert.equal(r.status, 200, `case ${i}`);
    assert.deepEqual([body.codes, body.codesDropped], [{}, true], `case ${i}`);
    parseStrictCaptureViewModel(body.view); // the capture itself is still served
  }
});

// sts-p09u: an earlier decision whose outcome is unknown withholds every code.
lt("a lost historical outcome is served as unknown, and the listener withholds valid codes beside it", async (t) => {
  const cap = realCapture();
  const codes = { approve: { code: CODE, revision: 3, reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion } };
  let outcome;
  const s = await setup(t, { provider: { read: () => ({ binding: bindingFor(cap), capture: cap, codes, ...(outcome === undefined ? {} : { outcome }) }) } });
  const tab = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text).tab;
  const get = async () => { const r = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: tab }); assert.equal(r.status, 200); return JSON.parse(r.text); };
  const none = await get();
  assert.deepEqual(none.codes, codes);
  assert.equal(Object.hasOwn(none, "outcome"), false, "no outcome field unless the provider reports one");
  for (const [sent, reason] of [
    [{ state: "unknown", reason: "record-unreadable" }, "record-unreadable"],
    [{ state: "unknown", reason: "outcome-unknown" }, "outcome-unknown"],
    [{ state: "unknown", reason: "request-missing" }, "request-missing"],
    [{ state: "approved", reason: "outcome-unknown" }, "unrecognized"],
    [{ state: "unknown" }, "unrecognized"],
    [null, "unrecognized"],
  ]) {
    outcome = sent;
    const body = await get();
    assert.deepEqual(body.outcome, { state: "unknown", reason }, JSON.stringify(sent));
    assert.deepEqual([body.codes, body.codesDropped], [{}, false], "codes withheld, not reported as mismatched");
    parseStrictCaptureViewModel(body.view); // the current capture is still served
  }
});

// --- #77/C14: response authentication and close() ---------------------------------

// Computed independently of the listener: HMAC-SHA256(key, "<status>\n<path>\n<tab>\n<request>\n" + body).
const expectedMac = (key, status, tab, text, request = REQ, path = "/api/view") => createHmac("sha256", Buffer.from(key, "base64url"))
  .update(`${status}\n${path}\n${tab}\n${request}\n`).update(Buffer.from(text, "utf8")).digest("base64url");

lt("C14: bind returns a view key; every view-route response carries a MAC over status, path, tab and the exact body", async (t) => {
  let fail = false;
  const cap = realCapture();
  const s = await setup(t, { provider: { read: () => {
    if (fail) throw Object.assign(new Error("x"), { code: "VIEW_UNAVAILABLE" });
    return { binding: bindingFor(cap), capture: cap };
  } } });
  const first = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text);
  assert.deepEqual(Object.keys(first).sort(), ["key", "tab"]);
  assert.match(first.key, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.key, first.tab);
  for (const route of ["/api/view", "/api/state"]) {
    const r = await s.req("GET", route, { ...s.api, [TAB_HEADER]: first.tab });
    assert.equal(r.status, 200, route);
    assert.equal(r.headers[MAC_HEADER], expectedMac(first.key, 200, first.tab, r.text, REQ, route), route);
    // The MAC names the route, so a /api/state answer can't pass as a /api/view answer (or back).
    const other = route === "/api/view" ? "/api/state" : "/api/view";
    assert.notEqual(r.headers[MAC_HEADER], expectedMac(first.key, 200, first.tab, r.text, REQ, other), `${route} MAC names its path`);
    assert.notEqual(r.headers[MAC_HEADER], createHmac("sha256", Buffer.from(first.key, "base64url")).update(r.text).digest("base64url"),
      "the MAC covers more than the body");
  }
  fail = true;
  const unavailable = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: first.tab });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers[MAC_HEADER], expectedMac(first.key, 503, first.tab, unavailable.text));
  fail = false;

  // A replaced tab gets a refusal its own page can authenticate, and no other tab's key verifies it.
  const second = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text);
  assert.notEqual(second.key, first.key);
  const revoked = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: first.tab });
  assert.equal(revoked.status, 403);
  assert.equal(revoked.headers[MAC_HEADER], expectedMac(first.key, 403, first.tab, revoked.text));
  assert.notEqual(revoked.headers[MAC_HEADER], expectedMac(second.key, 403, first.tab, revoked.text));
  // A malformed tab gets no MAC at all.
  const junk = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: "junk" });
  assert.equal(junk.status, 403);
  assert.equal(junk.headers[MAC_HEADER], undefined);
  // The bind response itself is the only place the key travels; it is never echoed.
  const live = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: second.tab });
  assert.doesNotMatch(live.text + JSON.stringify(live.headers), new RegExp(second.key));
});

lt("C14: start() after close() rejects the old tab and the old nonce, and the old key verifies nothing", async (t) => {
  const s = await setup(t);
  // A nonce mint revokes the live tab, so each survivor gets its own close/start cycle.
  const restart = async () => {
    await s.l.close();
    const { origin } = await s.l.start();
    const port = Number(new URL(origin).port);
    const host = `127.0.0.1:${port}`;
    const req = (method, url, headers, body) => new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method, path: url, headers: { host, ...headers }, agent: false }, (res) => {
        const chunks = []; res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
      r.on("error", reject);
      if (body !== undefined) r.write(body);
      r.end();
    });
    return { origin, req };
  };
  const bound = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text);
  const first = await restart();
  const view = await first.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: bound.tab });
  assert.equal(view.status, 403, "the old tab is not live after a restart");
  assert.notEqual(view.headers[MAC_HEADER], expectedMac(bound.key, 403, bound.tab, view.text), "the old key verifies nothing");

  const pending = s.nonceOf(s.l.mintNavigation()); // minted on the restarted listener, never bound
  const second = await restart();
  const rebind = await second.req("POST", "/api/bind", { ...s.api, origin: second.origin, "content-type": "application/json" },
    JSON.stringify({ nonce: pending }));
  assert.equal(rebind.status, 403, "no nonce minted before close() binds after it");
  assert.equal(JSON.parse(rebind.text).error, "nonce");
});

lt("C14: the MAC covers the per-load request nonce; a bad or missing nonce gets no MAC, and the nonce is never echoed", async (t) => {
  const s = await setup(t);
  const bound = JSON.parse((await s.bind(s.nonceOf(s.l.mintNavigation()))).text);
  const at = (request) => s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: bound.tab, [REQUEST_HEADER]: request });
  const first = await at("a".repeat(43)), second = await at("b".repeat(43));
  assert.equal(first.status, 200);
  assert.equal(first.text, second.text, "same state, same body");
  assert.equal(first.headers[MAC_HEADER], expectedMac(bound.key, 200, bound.tab, first.text, "a".repeat(43)));
  assert.equal(second.headers[MAC_HEADER], expectedMac(bound.key, 200, bound.tab, second.text, "b".repeat(43)));
  assert.notEqual(first.headers[MAC_HEADER], second.headers[MAC_HEADER], "a response from one load doesn't verify for another");
  for (const r of [first, second]) {
    assert.doesNotMatch(JSON.stringify(r.headers) + r.text, /aaaaaaaaaa|bbbbbbbbbb/, "the nonce is not echoed");
  }
  for (const bad of [undefined, "short", "!".repeat(43), "a".repeat(44)]) {
    const headers = { ...s.api, [TAB_HEADER]: bound.tab };
    if (bad === undefined) delete headers[REQUEST_HEADER]; else headers[REQUEST_HEADER] = bad;
    const r = await s.req("GET", "/api/view", headers);
    assert.equal(r.status, 400, String(bad));
    assert.equal(JSON.parse(r.text).error, "request-nonce");
    assert.equal(r.headers[MAC_HEADER], undefined, String(bad));
  }
  // A replaced tab's refusal is MACed only together with a well-formed nonce.
  s.l.mintNavigation();
  const revoked = await s.req("GET", "/api/view", { ...s.api, [TAB_HEADER]: bound.tab, [REQUEST_HEADER]: "short" });
  assert.equal(revoked.status, 403);
  assert.equal(revoked.headers[MAC_HEADER], undefined);
});
