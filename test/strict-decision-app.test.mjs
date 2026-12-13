// #99 / #77: runs the prototype decision-page app against a scoped fake DOM
// and a stubbed fetch. No browser, listener or network.
// The listener test only scans the app's source; this one executes it, for
// the recovery copy in docs/strict-decision-page.md (R6 and R7).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { buildStrictCaptureViewModel } from "../lib/strict-capture-view-model.mjs";
import { createDecisionListener } from "../lib/strict-decision-listener.mjs";
import { capturePrefix, CONTROL_TAB } from "../lib/strict-decision-codes.mjs";
import http from "node:http";
import { completeView, renderClock, renderTrial } from "./live/strict-render-gap.mjs";

const APP = new URL("../lib/strict-decision-app.mjs", import.meta.url);
const NONCE = "A".repeat(43);
const TAB = "T".repeat(43);
// The per-bind view key the listener would return; tests MAC replies with it.
const KEY = randomBytes(32);
const macOf = (key, status, tab, request, text, path = "/api/view") => createHmac("sha256", key)
  .update(`${status}\n${path}\n${tab}\n${request}\n`).update(text).digest("base64url");
const REOPEN = "Reopen the decision page from the terminal tab showing the SKELETON STRICT CONTROL banner.";
const CONNECTION_FAILED = "The connection to the decision page failed, so nothing is shown and Re-read is held. "
  + `This page can't tell whether the service stopped or restarted. ${REOPEN}`;
const MALFORMED = "The stored capture was malformed, so nothing is shown. Re-read to try again.";
const UNAVAILABLE = "The stored capture can't be shown right now. Re-read to try again.";

function fakeDocument() {
  const node = (tag) => {
    const n = {
      tag, attrs: {}, children: [], parent: null, listeners: {}, disabled: false, hidden: false,
      setAttribute(k, v) { n.attrs[k] = String(v); },
      hasAttribute(k) { return Object.hasOwn(n.attrs, k); },
      // Only the [attr] selectors the app uses.
      querySelectorAll(sel) {
        const attr = /^\[([a-z-]+)\]$/.exec(sel)?.[1];
        if (!attr) throw new Error(`unsupported selector ${sel}`);
        const out = [];
        const walk = (x) => { for (const c of x.children) { if (Object.hasOwn(c.attrs, attr)) out.push(c); walk(c); } };
        walk(n);
        return out;
      },
      append(...kids) { for (const k of kids) { k.parent = n; n.children.push(k); } },
      replaceChildren(...kids) { for (const c of n.children) c.parent = null; n.children = []; n.append(...kids); },
      remove() { if (n.parent) n.parent.children = n.parent.children.filter((c) => c !== n); n.parent = null; },
      addEventListener(type, fn) { (n.listeners[type] ??= []).push(fn); },
      click() { for (const fn of n.listeners.click ?? []) fn(); },
      get textContent() { return n.tag === "#text" ? n.text : n.children.map((c) => c.textContent).join(""); },
      set textContent(text) { n.replaceChildren(Object.assign(node("#text"), { text: String(text) })); },
    };
    return n;
  };
  const ids = Object.fromEntries(["status", "window-phrase", "view", "decide"].map((id) => [id, node("div")]));
  ids.reread = node("button");
  return {
    ids,
    createElement: node,
    createTextNode: (text) => Object.assign(node("#text"), { text: String(text) }),
    getElementById: (id) => ids[id] ?? null,
  };
}

// Startup and Re-read finish after WebCrypto and, for listener tests, HTTP.
// Wait for the page to leave its initial/loading state, including error states.
// Each test still checks the specific outcome it expects.
async function waitForView({ ids, calls }) {
  const deadline = performance.now() + 5000;
  while (!ids.status.textContent || ids.status.textContent === "Loading the stored capture…") {
    if (performance.now() >= deadline) {
      assert.fail("View did not finish. Status " + JSON.stringify(ids.status.textContent) +
        ", view requests " + calls.filter(c => c.url === "/api/view").length);
    }
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

// A held button should send nothing. Keep the observation window for those
// negative assertions because no subsequent status change is expected.
const flushHeldClick = async () => {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    for (let j = 0; j < 5; j += 1) await new Promise((resolve) => setImmediate(resolve));
  }
};
// An authenticated listener reply: the fetch stub MACs it for the tab and request nonce the request sent.
const authed = (status, text, { key = KEY, macFor = macOf } = {}) => ({ scripted: true, status, text, key, macFor });
const json = (status, body) => authed(status, JSON.stringify(body));
// A reply from whoever holds the port, without the view key.
const stranger = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
// Every response the stub returns, with its MAC, so a test can replay one later.
const sentResponses = [];
const asResponse = (reply, tab, request) => {
  if (!reply?.scripted) return reply;
  const mac = reply.macFor(reply.key, reply.status, tab, request, reply.text);
  sentResponses.push({ status: reply.status, text: reply.text, mac, request });
  return new Response(reply.text, { status: reply.status, headers: { "x-skel-mac": mac } });
};
// Replays the last authenticated response byte for byte, MAC included, and
// also hands back that load's nonce, so a page that took its nonce from the
// response instead of from what it sent would verify the replay.
const replayLast = () => {
  const last = sentResponses.at(-1);
  return new Response(last.text, { status: last.status, headers: { "x-skel-mac": last.mac, "x-skel-req": last.request } });
};
let run = 0;
const restoring = new WeakSet();

/** Import a fresh copy of the app with stubbed globals; viewReplies answers each GET /api/view in turn. */
async function openPage(t, viewReplies, { hash = `#n=${NONCE}`, transport = null } = {}) {
  const doc = fakeDocument();
  const calls = [];
  if (!restoring.has(t)) {
    // Save the real globals once per test, before any page stubs them.
    restoring.add(t);
    const saved = Object.fromEntries(["document", "location", "history", "fetch", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "innerHeight", "ResizeObserver"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    t.after(() => {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
    });
  }
  const define = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  define("document", doc);
  define("location", { hash });
  define("history", { replaceState: (...args) => calls.push({ history: args }) });
  define("fetch", async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", tab: init.headers?.["x-skel-tab"], request: init.headers?.["x-skel-req"] });
    if (transport) return transport(url, init);
    if (url === "/api/bind") return { status: 200, ok: true, json: async () => ({ tab: TAB, key: KEY.toString("base64url") }) };
    if (url !== "/api/view") throw new Error(`unexpected fetch ${url}`);
    const reply = viewReplies.shift();
    if (!reply) throw new Error("no scripted view reply");
    return asResponse(await reply(), init.headers?.["x-skel-tab"], init.headers?.["x-skel-req"]);
  });
  await import(`${APP.href}?run=${run += 1}`);
  await waitForView({ ids: doc.ids, calls });
  return { doc, ids: doc.ids, calls, views: () => calls.filter((c) => c.url === "/api/view").length };
}

const rejectNetwork = () => Promise.reject(new TypeError("Failed to fetch"));
const all = (n, out = []) => { out.push(n); for (const c of n.children) all(c, out); return out; };
const pageText = (ids) => Object.values(ids).map((n) => n.textContent).join("\n");

test("R7: a network failure shows the reopen copy, clears the page and holds Re-read", async (t) => {
  const page = await openPage(t, [rejectNetwork]);
  assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
  assert.equal(page.ids.reread.disabled, true);
  assert.equal(page.ids.view.children.length, 0);
  assert.equal(page.ids.decide.children.length, 0);
  assert.equal(page.ids["window-phrase"].hidden, true);
  page.ids.reread.click();
  await flushHeldClick();
  assert.equal(page.views(), 1, "a held Re-read sends nothing");
});

test("R7: a body cut off by the network is a connection failure, not a malformed capture", async (t) => {
  const page = await openPage(t, [() => ({ status: 200, ok: true, headers: new Headers(), arrayBuffer: () => Promise.reject(new TypeError("network error")) })]);
  assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
  assert.equal(page.ids.reread.disabled, true);
});

test("R7: the listener stopping after an earlier load still gives the reopen copy", async (t) => {
  const page = await openPage(t, [() => json(503, {}), rejectNetwork]);
  assert.equal(page.ids.status.textContent, UNAVAILABLE);
  assert.equal(page.ids.reread.disabled, false);
  page.ids.reread.click();
  await waitForView(page);
  assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
  assert.equal(page.ids.reread.disabled, true);
  page.ids.reread.click();
  await flushHeldClick();
  assert.equal(page.views(), 2, "nothing is sent after the connection failed");
});

/** A real stored capture of one fenced file, as the listener would serve it. */
function servedBody(names = ["a.js"]) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-decision-app-"));
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  for (const name of names) fs.writeFileSync(path.join(root, name), "const a = 1;\n// SKEL[1] step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let capture;
  try { capture = JSON.parse(JSON.stringify(captureStrictManifest(fd, names.map((name) => ({ path: name, mode: "fenced" }))))); }
  finally { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true }); }
  const binding = { protocolVersion: 2, projectId: "example-project", sessionId: "example-session",
    reviewRoundId: "example-round", phase: "scaffold", reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
    approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false };
  const served = {
    view: buildStrictCaptureViewModel({ binding, capture }),
    codes: { approve: { code: "K7M2-QX9D", revision: 3, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion } },
    codesDropped: false,
    windowPhrase: "amber river stone",
  };
  // The listener's inputs, kept out of the served JSON.
  return Object.defineProperties(served, { binding: { value: binding }, capture: { value: capture } });
}

test("R7: a connection failure after a rendered capture removes the capture, codes and window phrase",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const page = await openPage(t, [() => json(200, servedBody()), rejectNetwork]);
    assert.match(page.ids.status.textContent, /^Showing stored capture [0-9a-f]{12}… for review round example-round\.$/);
    assert.ok(page.ids.view.children.length > 0, "the capture rendered");
    assert.ok(page.ids.decide.children.length > 0, "the decision panel rendered");
    assert.equal(page.ids["window-phrase"].hidden, false);
    assert.equal(page.ids.reread.disabled, false);
    page.ids.reread.click();
    await waitForView(page);
    assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
    assert.equal(page.ids.view.children.length, 0);
    assert.equal(page.ids.decide.children.length, 0);
    assert.equal(page.ids["window-phrase"].hidden, true);
    assert.equal(page.ids["window-phrase"].textContent, "");
    assert.equal(page.ids.reread.disabled, true);
  });

test("Re-read shows only a loading status while the next capture is pending",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const body = servedBody();
    let sendReply;
    const pending = new Promise((resolve) => { sendReply = resolve; });
    const page = await openPage(t, [() => json(200, body), () => pending]);
    assert.ok(page.ids.view.children.length > 0);
    assert.ok(page.ids.decide.children.length > 0);
    assert.equal(page.ids["window-phrase"].hidden, false);

    page.ids.reread.click();
    assert.equal(page.views(), 2);
    assert.equal(page.ids.view.children.length, 0);
    assert.equal(page.ids.decide.children.length, 0);
    assert.equal(page.ids["window-phrase"].hidden, true);
    assert.equal(page.ids["window-phrase"].textContent, "");
    assert.equal(page.ids.reread.disabled, true);
    assert.equal(page.ids.status.textContent, "Loading the stored capture…");

    let finished = false;
    const ready = waitForView(page).then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false, "a pending view is not ready");
    sendReply(json(200, body));
    await ready;
    assert.ok(page.ids.view.children.length > 0);
    assert.ok(page.ids.decide.children.length > 0);
    assert.equal(page.ids["window-phrase"].hidden, false);
    assert.equal(page.ids.reread.disabled, false);
    assert.match(page.ids.status.textContent, /^Showing stored capture /);
  });

test("a malformed body or capture still offers Re-read", async (t) => {
  for (const reply of [
    () => authed(200, "{not json"),
    () => json(200, { view: { not: "a capture" } }),
  ]) {
    const page = await openPage(t, [reply, () => json(503, {})]);
    assert.equal(page.ids.status.textContent, MALFORMED);
    assert.equal(page.ids.reread.disabled, false);
    assert.equal(page.ids.view.children.length, 0);
    page.ids.reread.click();
    await waitForView(page);
    assert.equal(page.views(), 2, "Re-read asks again");
    assert.equal(page.ids.status.textContent, UNAVAILABLE);
  }
});

test("a refused tab binding still drops the tab and sends the human to the control window", async (t) => {
  const page = await openPage(t, [() => json(403, {})]);
  assert.equal(page.ids.status.textContent, `This tab is no longer the live decision page. ${REOPEN}`);
  assert.equal(page.ids.reread.disabled, true);
});

test("R6: a reload after unavailable or a lost connection offers no retry and keeps no intent", async (t) => {
  for (const first of [() => json(503, {}), rejectNetwork]) {
    const before = await openPage(t, [first]);
    const reloaded = await openPage(t, [() => json(503, {})]);
    for (const page of [before, reloaded]) {
      const buttons = all(page.ids.decide).concat(all(page.ids.view)).filter((n) => n.tag === "button");
      assert.deepEqual(buttons, [], "no action buttons outside Re-read");
      assert.doesNotMatch(pageText(page.ids), /\bretry\b|original answer|kept/i);
    }
  }
});

test("the nonce leaves history before any request, and a missing link sends nothing", async (t) => {
  const page = await openPage(t, [() => json(503, {})]);
  assert.deepEqual(page.calls[0], { history: [null, "", "/"] });
  const bare = await openPage(t, [], { hash: "" });
  assert.equal(bare.ids.status.textContent, `This page has no fresh link. ${REOPEN}`);
  assert.equal(bare.calls.filter((c) => c.url).length, 0);
});

/** A scripted window: frames run on flush(); element rects are set per test. */
function fakeWindow() {
  const frames = new Map(), listeners = [], resizers = [];
  let next = 1;
  const define = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  define("requestAnimationFrame", (fn) => { frames.set(next, fn); return next++; });
  define("cancelAnimationFrame", (id) => { frames.delete(id); });
  define("addEventListener", (type, fn, opts) => listeners.push({ type, fn, opts }));
  define("removeEventListener", (type, fn) => {
    const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
    if (i >= 0) listeners.splice(i, 1);
  });
  define("innerHeight", 800);
  define("ResizeObserver", class { constructor(fn) { this.fn = fn; this.targets = []; this.connected = true; resizers.push(this); }
    observe(t) { this.targets.push(t); } disconnect() { this.connected = false; } });
  return {
    frames, listeners, resizers,
    flush() { const run = [...frames.values()]; frames.clear(); for (const fn of run) fn(); },
    fire(type) { for (const l of [...listeners]) if (l.type === type) l.fn(); },
  };
}
const viewedText = (ids) => all(ids.decide).find((n) => n.attrs?.class === "viewed-count")?.textContent;
const lastLines = (ids) => all(ids.view).filter((n) => n.attrs?.["data-capture-file"] !== undefined)
  .map((section) => all(section).filter((n) => n.attrs?.["data-line"]).at(-1));
const at = (node, top, height = 20) => { node.getBoundingClientRect = () => ({ top, bottom: top + height, height }); };
const COUNT = (n, m) => `Files whose last line has been fully on screen: ${n} of ${m}.`;

test("C3: the count rechecks geometry on scroll, so a line uncovered from under the panel counts",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    if (!restoring.has(t)) await openPage(t, [() => json(503, {})]); // saves real globals first
    const win = fakeWindow();
    const body = servedBody(["a.js", "b.js"]);
    // Rects must exist before the first frame runs: give every node a default off-screen rect.
    const page = await openPage(t, [() => json(200, body), () => json(200, body)]);
    const [a, b] = lastLines(page.ids);
    at(page.ids.decide, 0, 120);
    at(a, 2000); at(b, 2000);
    win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"));
    const counterNode = all(page.ids.decide).find((n) => n.attrs?.class === "viewed-count");
    assert.equal(counterNode.attrs["aria-live"], "off");
    for (const type of ["scroll", "resize"]) {
      const l = win.listeners.find((x) => x.type === type);
      assert.deepEqual(l.opts, { passive: true, capture: true }, type);
    }
    assert.deepEqual(win.resizers[0].targets, [page.ids.decide], "a panel resize rechecks");

    at(b, 100);                       // fully inside the window but under the panel
    win.fire("scroll"); win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"), "under the panel doesn't count");
    at(b, 790);                       // cut off by the bottom of the window
    win.fire("scroll"); win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"), "partly visible doesn't count");
    at(b, 300, 0);                    // not laid out (hidden): no box to see
    win.fire("scroll"); win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"), "a zero-height line doesn't count");
    at(b, 300, 1000);                 // a wrapped last line taller than the window
    win.fire("scroll"); win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"), "a too-tall last line never counts");
    at(b, 110);
    win.fire("scroll"); win.fire("scroll");
    assert.equal(win.frames.size, 1, "one check per frame");
    const textBefore = counterNode.children[0];
    win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"));
    assert.equal(counterNode.children[0], textBefore, "an unchanged count isn't rewritten");
    at(page.ids.decide, 0, 100);      // the panel shrinks and uncovers b, which stays put
    win.resizers[0].fn(); win.flush();
    assert.equal(viewedText(page.ids), COUNT(1, "2 files"), "uncovered by the panel shrinking counts");
    at(a, 400); win.fire("scroll"); win.flush();
    assert.equal(viewedText(page.ids), COUNT(2, "2 files"));
    at(a, 5000); win.fire("scroll"); win.flush();
    assert.equal(viewedText(page.ids), COUNT(2, "2 files"), "scrolling away keeps a file counted");

    page.ids.reread.click();
    await waitForView(page);
    assert.equal(win.resizers[0].connected, false, "Re-read stops the old count");
    assert.equal(win.listeners.length, 2, "only the new count's scroll and resize listeners remain");
    const [a2, b2] = lastLines(page.ids);
    at(a2, 2000); at(b2, 2000);
    win.flush();
    assert.equal(viewedText(page.ids), COUNT(0, "2 files"), "a new capture starts a new count");
  });

test("C3: a failed Re-read after a render stops the file count",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    if (!restoring.has(t)) await openPage(t, [() => json(503, {})]);
    const win = fakeWindow();
    const page = await openPage(t, [() => json(200, servedBody()), () => json(503, {})]);
    const [a] = lastLines(page.ids);
    at(page.ids.decide, 0, 120); at(a, 300);
    win.flush();
    assert.equal(viewedText(page.ids), COUNT(1, "1 file"), "a file already on screen counts without scrolling");
    at(a, 2000);
    win.fire("scroll");
    assert.equal(win.listeners.length, 2);
    page.ids.reread.click();
    await waitForView(page);
    assert.equal(page.ids.status.textContent, UNAVAILABLE);
    assert.equal(win.listeners.length, 0);
    assert.equal(win.frames.size, 0, "a pending check is cancelled");
    assert.equal(win.resizers[0].connected, false);
    assert.equal(viewedText(page.ids), undefined);
  });

test("C3: without frames or listeners the page says it can't tell, and claims no count",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    if (!restoring.has(t)) await openPage(t, [() => json(503, {})]);
    delete globalThis.requestAnimationFrame;
    const page = await openPage(t, [() => json(200, servedBody())]);
    assert.equal(viewedText(page.ids), "This page can't tell which files you've scrolled through.");
  });

test("notes toggle: selecting #notes-some holds the approve code with .code-held and #notes-none restores it",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const body = servedBody();
    const page = await openPage(t, [() => json(200, body)]);
    const byId = (id) => all(page.ids.decide).find((n) => n.attrs?.id === id);
    const byClass = (cls) => all(page.ids.decide).filter((n) => (n.attrs?.class ?? "").split(" ").includes(cls));
    const notesSome = byId("notes-some");
    const notesNone = byId("notes-none");
    const slot = all(page.ids.decide).find((n) => n.attrs?.["data-slot"] === "approve");
    assert.ok(notesSome && notesNone && slot);
    assert.equal(slot.children.length, 0);
    assert.equal(byClass("decision-code").length, 0);
    assert.equal(byClass("code-held").length, 0);

    const change = (input) => {
      assert.ok((input.listeners.change ?? []).length > 0);
      for (const fn of input.listeners.change) fn();
    };

    change(notesSome);
    assert.equal(byClass("code-held").length, 1);
    assert.equal(byClass("code-held")[0].textContent,
      "Send or copy your notes on the review page first. No approve code is shown while you have notes on this version.");
    assert.equal(byClass("decision-code").length, 0);
    assert.equal(all(page.ids.decide).filter((n) => n.attrs?.["data-code-action"] === "approve").length, 0);
    assert.equal(all(page.ids.decide).filter((n) => n.tag === "button").length, 0);
    assert.ok(!page.ids.decide.textContent.includes(body.codes.approve.code));

    change(notesNone);
    assert.equal(byClass("code-held").length, 0);
    assert.equal(byClass("decision-code").length, 1);
    assert.equal(byClass("decision-code")[0].textContent, `approve ${body.codes.approve.code}`);
    assert.equal(all(page.ids.decide).filter((n) => n.attrs?.["data-code-action"] === "approve").length, 1);

    change(notesSome);
    assert.equal(byClass("code-held").length, 1);
    assert.equal(byClass("decision-code").length, 0);
    assert.ok(!page.ids.decide.textContent.includes(body.codes.approve.code));
  });

// --- #77/C14: response authentication ------------------------------------------

test("C14: a view without a valid MAC is a connection failure, whatever it says", async (t) => {
  const body = { view: { not: "checked before the MAC" }, codes: {}, codesDropped: false };
  const text = JSON.stringify(body);
  const otherKey = randomBytes(32);
  const cases = {
    "no MAC, 200 view": () => stranger(200, body),
    "no MAC, 503 (the Firefox watcher reply)": () => stranger(503, { error: "unavailable" }),
    "no MAC, 403": () => stranger(403, { error: "tab-binding" }),
    "malformed MAC": () => stranger(200, body, { "x-skel-mac": "not-a-mac" }),
    "MAC under another key": () => authed(200, text, { key: otherKey }),
    "MAC over the body only": () => authed(200, text, { macFor: (key, _s, _t, _r, x) => createHmac("sha256", key).update(x).digest("base64url") }),
    "MAC for another tab": () => authed(200, text, { macFor: (key, status, _t, request, x) => macOf(key, status, "U".repeat(43), request, x) }),
    "MAC for another status": () => authed(503, text, { macFor: (key, _s, tab, request, x) => macOf(key, 200, tab, request, x) }),
    "MAC for another request nonce": () => authed(200, text, { macFor: (key, status, tab, _r, x) => macOf(key, status, tab, "R".repeat(43), x) }),
    "MAC without the request nonce": () => authed(200, text, { macFor: (key, status, tab, _r, x) => createHmac("sha256", key).update(`${status}\n/api/view\n${tab}\n`).update(x).digest("base64url") }),
    "MAC for /api/state (a state answer passed off as a view answer)": () => authed(200, text, { macFor: (key, status, tab, request, x) => macOf(key, status, tab, request, x, "/api/state") }),
    "MAC without the path": () => authed(200, text, { macFor: (key, status, tab, request, x) => createHmac("sha256", key).update(`${status}\n${tab}\n${request}\n`).update(x).digest("base64url") }),
  };
  for (const [name, reply] of Object.entries(cases)) {
    const page = await openPage(t, [reply]);
    assert.equal(page.ids.status.textContent, CONNECTION_FAILED, name);
    assert.equal(page.ids.reread.disabled, true, name);
    assert.equal(page.ids.view.children.length, 0, name);
    assert.equal(page.ids.decide.children.length, 0, name);
    page.ids.reread.click();
    await flushHeldClick();
    assert.equal(page.views(), 1, `${name}: a held Re-read sends nothing`);
  }
});

test("C14: the page sends neither the view key nor anything derived from it", async (t) => {
  const page = await openPage(t, [() => json(503, {})]);
  const sent = JSON.stringify(page.calls);
  assert.doesNotMatch(sent, new RegExp(KEY.toString("base64url")));
  assert.equal(page.ids.status.textContent, UNAVAILABLE, "an authenticated 503 still offers Re-read");
});

/** Real HTTP to 127.0.0.1:port with the headers a browser would send for these calls. */
function forwardTo(port) {
  const host = `127.0.0.1:${port}`;
  return (url, init = {}) => new Promise((resolve, reject) => {
    const headers = { host, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", ...init.headers };
    if (init.method === "POST") headers.origin = `http://${host}`;
    const r = http.request({ host: "127.0.0.1", port, method: init.method ?? "GET", path: url, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode,
        headers: Object.entries(res.headers).filter(([, v]) => typeof v === "string") })));
    });
    r.on("error", () => reject(new TypeError("Failed to fetch")));
    if (init.body !== undefined) r.write(init.body);
    r.end();
  });
}

test("C14: after the listener stops, a fake server on the old port answering the resent view leaves the page in R7",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const served = servedBody();
    const listener = createDecisionListener({ provider: { read: () => ({ binding: served.binding, capture: served.capture }) } });
    const { origin } = await listener.start();
    t.after(() => listener.close()); // also on an early assertion failure, so the run can exit
    const port = Number(new URL(origin).port);
    const hash = new URL(listener.mintNavigation()).hash;
    const page = await openPage(t, [], { hash, transport: forwardTo(port) });
    assert.match(page.ids.status.textContent, /^Showing stored capture /, "the real listener's view renders");
    assert.equal(page.ids.reread.disabled, false);
    await listener.close();

    // Whoever takes the freed port sees the resent request, including the tab header,
    // and answers with a well-formed view of its own.
    const seen = [];
    const fake = http.createServer((req, res) => {
      seen.push({ url: req.url, tab: req.headers["x-skel-tab"] });
      const text = JSON.stringify({ view: served.view, codes: served.codes, codesDropped: false });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-skel-mac": "A".repeat(43) });
      res.end(text);
    });
    await new Promise((resolve, reject) => { fake.once("error", reject); fake.listen(port, "127.0.0.1", resolve); });
    t.after(() => new Promise((resolve) => { fake.closeAllConnections?.(); fake.close(() => resolve()); }));

    page.ids.reread.click();
    await waitForView(page);
    assert.equal(seen.length, 1, "the fake server answered the page's request");
    assert.match(seen[0].tab, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
    assert.equal(page.ids.reread.disabled, true);
    assert.equal(page.ids.view.children.length, 0);
    assert.equal(page.ids.decide.children.length, 0);
    page.ids.reread.click();
    await flushHeldClick();
    assert.equal(seen.length, 1, "a held Re-read sends nothing");
  });

test("sts-sj8i and sts-tij9: the page names the control tab by its banner and shows the shared capture prefix",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const body = servedBody();
    const page = await openPage(t, [() => json(200, body)]);
    assert.equal(page.ids.status.textContent,
      `Showing stored capture ${capturePrefix(body.binding.captureVersion)} for review round example-round.`);
    assert.equal(CONTROL_TAB, "the terminal tab showing the SKELETON STRICT CONTROL banner");
    const warning = all(page.ids.decide).find((n) => (n.attrs?.class ?? "").split(" ").includes("code-warning"));
    assert.ok(warning.textContent.startsWith(`Type a code only in ${CONTROL_TAB}, the one that started the launcher.`));
    assert.match(warning.textContent, /doesn't prove which tab it is/);
    assert.match(warning.textContent, /If confirmation is missing, stop\. The decision may already be recorded\. Do not enter the code again\./);
    assert.doesNotMatch(warning.textContent, /nothing is decided unless/i);
    const notesNone = all(page.ids.decide).find((n) => n.attrs?.id === "notes-none");
    for (const fn of notesNone.listeners.change) fn();
    assert.ok(page.ids.decide.textContent.includes(`To approve this snapshot, type in ${CONTROL_TAB}:`));
    assert.doesNotMatch(pageText(page.ids), /window titled|STRICT CONTROL window/);
  });

test("sts-sj8i: the rendered reshape code names the control tab",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const base = servedBody();
    const { capture } = base;
    const binding = { ...base.binding, phase: "fill",
      approvedVersion: capture.shapeVersion, approvedCaptureVersion: capture.captureVersion };
    const body = {
      view: buildStrictCaptureViewModel({ binding, capture }),
      codes: { reshape: { code: "R4ZN-8WQK", revision: 3, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion } },
      codesDropped: false,
      windowPhrase: "amber river stone",
    };
    const page = await openPage(t, [() => json(200, body)]);
    const byId = (id) => all(page.ids.decide).find((n) => n.attrs?.id === id);
    const show = byId("show-reshape");
    assert.ok(show, "the reshape panel rendered");
    show.click();
    const ack = byId("reshape-ack");
    ack.checked = true;
    for (const fn of ack.listeners.change) fn();
    assert.ok(page.ids.decide.textContent.includes(`To reshape, type in ${CONTROL_TAB}:`));
    assert.ok(page.ids.decide.textContent.includes("R4ZN-8WQK"));
    assert.doesNotMatch(pageText(page.ids), /window titled|STRICT CONTROL window|control window/);
  });

test("sts-tij9: the page has no capture slice of its own", () => {
  const source = fs.readFileSync(new URL("../lib/strict-decision-app.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\.slice\(0, 12\)/);
});

test("C14: the request nonce is 32 bytes from crypto.getRandomValues, never Math.random",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const source = fs.readFileSync(APP, "utf8");
    assert.doesNotMatch(source, /Math\.random/, "the app never calls Math.random");
    const webcrypto = globalThis.crypto;
    const real = webcrypto.getRandomValues;
    const drawn = [];
    webcrypto.getRandomValues = function (array) {
      const out = real.call(this, array);
      drawn.push(Buffer.from(out));
      return out;
    };
    const realRandom = Math.random;
    let mathRandomCalls = 0;
    Math.random = () => { mathRandomCalls += 1; return realRandom(); };
    t.after(() => { delete webcrypto.getRandomValues; Math.random = realRandom; });
    const page = await openPage(t, [() => json(200, servedBody())]);
    assert.match(page.ids.status.textContent, /^Showing stored capture /);
    const [request] = page.calls.filter((c) => c.url === "/api/view").map((c) => c.request);
    const fromCrypto = drawn.filter((b) => b.length === 32).map((b) => b.toString("base64url"));
    assert.ok(fromCrypto.includes(request), "the sent nonce is the bytes crypto.getRandomValues returned");
    assert.equal(mathRandomCalls, 0, "Math.random is never consulted");
  });

test("C14: each load sends a fresh request nonce, and an authenticated view replayed from an earlier load goes to R7",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const page = await openPage(t, [() => json(200, servedBody()), replayLast]);
    assert.match(page.ids.status.textContent, /^Showing stored capture /, "the first load's authenticated view renders");
    page.ids.reread.click();
    await waitForView(page);
    const requests = page.calls.filter((c) => c.url === "/api/view").map((c) => c.request);
    assert.equal(requests.length, 2);
    for (const request of requests) assert.match(request, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(requests[0], requests[1], "a fresh nonce per load");
    assert.equal(sentResponses.at(-1).request, requests[0], "the replay carries the first load's nonce back");
    assert.equal(page.ids.status.textContent, CONNECTION_FAILED, "the replayed response doesn't verify for the new load");
    assert.equal(page.ids.reread.disabled, true);
    assert.equal(page.ids.view.children.length, 0);
    assert.equal(page.ids.decide.children.length, 0);
  });

// sts-p09u: a lost historical outcome (docs/strict-decision-page.md, R3 and
// R6). Through the real listener and the real app: the page shows the current
// capture with the unknown-outcome copy and its safe next step, never a code,
// and never says how the earlier decision ended.
const { LOST_OUTCOME_REASONS, lostOutcomeCopy } = await import("../lib/strict-decision-codes.mjs");
// A settled claim about an earlier decision, or the console's Recorded line.
const SETTLED = /\b(approved|denied|rejected|reshaped|succeeded)\b|Recorded:/i;
function assertLostOutcome(page, reason) {
  assert.equal(page.ids.status.textContent, lostOutcomeCopy({ reason }), reason);
  assert.match(page.ids.status.textContent, /^An earlier decision's outcome is unknown\./);
  assert.ok(page.ids.view.children.length > 0, "the current capture still renders");
  assert.equal(page.ids.decide.children.length, 0, "no decision panel");
  const nodes = all(page.ids.decide).concat(all(page.ids.view), all(page.ids.status));
  assert.deepEqual(nodes.filter((n) => n.tag === "button" || n.tag === "input"), [], "no action control besides Re-read");
  assert.ok(!nodes.some((n) => n.attrs?.["data-code-action"] !== undefined || n.attrs?.class === "decision-code"), "no code block");
  assert.doesNotMatch(`${page.ids.status.textContent}\n${page.ids.decide.textContent}`, SETTLED);
  assert.doesNotMatch(pageText(page.ids), /K7M2-QX9D/, "the provider's code is never shown");
  assert.equal(page.ids.reread.disabled, false, "Re-read stays the recovery action");
}

test("sts-p09u: through the real listener, each lost-outcome reason shows the unknown state, its next step and no code",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    const served = servedBody();
    let outcome;
    const listener = createDecisionListener({ provider: { read: () => ({ binding: served.binding, capture: served.capture,
      codes: served.codes, ...(outcome === undefined ? {} : { outcome }) }) } });
    const { origin } = await listener.start();
    t.after(() => listener.close());
    const port = Number(new URL(origin).port);
    const open = () => openPage(t, [], { hash: new URL(listener.mintNavigation()).hash, transport: forwardTo(port) });

    // Before: a decision is offered.
    const before = await open();
    assert.match(before.ids.status.textContent, /^Showing stored capture /);
    assert.ok(all(before.ids.decide).some((n) => n.attrs?.class === "notes-declaration"), "the approve choice is offered");

    // The page reloads after that decision, whose outcome record is now
    // missing or unreadable; then the store reports the outcome as unknown;
    // then history names a request the store no longer holds.
    for (const reason of LOST_OUTCOME_REASONS) {
      outcome = { state: "unknown", reason };
      assertLostOutcome(await open(), reason);
    }
    // A Re-read in an open tab reaches the same state.
    outcome = undefined;
    const tab = await open();
    assert.ok(tab.ids.decide.children.length > 0);
    outcome = { state: "unknown", reason: "outcome-unknown" };
    tab.ids.reread.click();
    await waitForView(tab);
    assertLostOutcome(tab, "outcome-unknown");
  });

test("sts-p09u: the page withholds codes the body still carries, and treats any outcome field as unknown",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
  const body = servedBody();
  for (const [outcome, reason] of [
    [{ state: "unknown", reason: "request-missing" }, "request-missing"],
    // A provider can't settle a historical outcome through this field.
    [{ state: "approved", reason: "outcome-unknown" }, "unrecognized"],
    [{ state: "unknown", reason: "approved" }, "unrecognized"],
    [{ state: "unknown", reason: "outcome-unknown", extra: 1 }, "unrecognized"],
    ["approved", "unrecognized"],
    [null, "unrecognized"],
  ]) {
    const page = await openPage(t, [() => json(200, { ...body, outcome })]);
    assertLostOutcome(page, reason);
  }
});

test("headless render clock needs one successful served read and its current completed navigation", () => {
  const served = { method: "GET", url: "/api/view", status: 200, code: null };
  function trial({ requests = [served], signals = 1, early = false, current = true, available = true,
    elapsed = 1_234_567n } = {}) {
    let time = 0n;
    const clock = renderClock(() => time);
    clock.observe({ ...served, url: "/api/state" });
    if (early) clock.complete();
    for (const req of requests) clock.observe(req);
    time = elapsed;
    for (let i = 0; i < signals; i++) clock.complete();
    return clock.sample({ isCurrent: () => current, takeView: () => available });
  }
  assert.equal(trial(), 1.234567);
  for (const change of [{ status: 403 }, { status: 503 }, { method: "POST" }, { code: "error" }])
    assert.equal(trial({ requests: [{ ...served, ...change }] }), null);
  for (const opts of [{ requests: [] }, { requests: [served, served] }, { signals: 0 }, { signals: 2 },
    { early: true }, { current: false }, { available: false }, { elapsed: -1n }, { elapsed: 15_000_000_000n }])
    assert.equal(trial(opts), null);
});

test("headless render observation rejects a stale, incomplete or already revealed page", () => {
  const expected = { paths: ["a", "b"], lines: 2, lastLine: "last", phrase: "phrase",
    status: "ready", version: "version", round: "round" };
  function check(overrides = {}) {
    const state = { ...expected, ...overrides };
    const label = (textContent, value) => ({ textContent, nextElementSibling: { textContent: value } });
    const view = { querySelectorAll: selector => ({
      "[data-capture-identity] dt": [label("Review round", state.round),
        label("Raw capture version (bound and recomputed by the host)", state.version)],
      "[data-capture-file]": state.paths.map(name => ({
        querySelector: key => key === "h3 .path" && { textContent: name },
        querySelectorAll: key => key === "[data-capture-source] .line-text" &&
          Array.from({ length: state.lines }, () => ({ textContent: state.lastLine })),
      })),
    })[selector] };
    return completeView({
      getElementById: id => ({
        "window-phrase": { textContent: state.phrase, hidden: state.hidden }, status: { textContent: state.status },
      })[id],
      querySelector: key => ({
        "#view [data-strict-capture]": view, "#decide #notes-none": true,
        "#decide #notes-some": !state.incomplete, "#decide .decision-code": state.revealed,
      })[key],
    }, expected);
  }
  assert.equal(check(), true);
  for (const change of [{ version: "old" }, { round: "other" }, { phrase: "" }, { hidden: true },
    { status: "lost" }, { incomplete: true }, { revealed: true }, { paths: ["a"] },
    { paths: ["a", "c"] }, { lines: 1 }, { lastLine: "truncated" }]) assert.equal(check(change), false);
});

test("headless render fixture accepts only pinned, fixed-size synthetic trials", async () => {
  const pin = ["--chrome-sha256", "a".repeat(64)];
  assert.deepEqual(await renderTrial([...pin, "--files", "1"], AbortSignal.abort()),
    { strictState: "unverified", ok: false, code: "interrupted" });
  for (const args of [[], ["--chrome-sha256", "bad", "--files", "1"], [...pin, "--files", "2"],
    [...pin, "--files", "1", "--no-sandbox"], [...pin, "--url", "32"]])
    assert.deepEqual(await renderTrial(args), { strictState: "unverified", ok: false, code: "invalid-input" });
});
