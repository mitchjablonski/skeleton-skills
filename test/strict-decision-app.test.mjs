// #99 / #77: runs the prototype decision-page app against a scoped fake DOM
// and a stubbed fetch. No browser, listener or network.
// The listener test only scans the app's source; this one executes it, for
// the recovery copy in docs/strict-decision-page.md (R6 and R7).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { buildStrictCaptureViewModel } from "../lib/strict-capture-view-model.mjs";

const APP = new URL("../lib/strict-decision-app.mjs", import.meta.url);
const NONCE = "A".repeat(43);
const TAB = "tab-binding-for-tests";
const REOPEN = "Reopen the decision page from the launcher's control window.";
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

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
let run = 0;
const restoring = new WeakSet();

/** Import a fresh copy of the app with stubbed globals; viewReplies answers each GET /api/view in turn. */
async function openPage(t, viewReplies, { hash = `#n=${NONCE}` } = {}) {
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
    calls.push({ url, method: init.method ?? "GET", tab: init.headers?.["x-skel-tab"] });
    if (url === "/api/bind") return json(200, { tab: TAB });
    if (url !== "/api/view") throw new Error(`unexpected fetch ${url}`);
    const reply = viewReplies.shift();
    if (!reply) throw new Error("no scripted view reply");
    return reply();
  });
  await import(`${APP.href}?run=${run += 1}`);
  await settle();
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
  await settle();
  assert.equal(page.views(), 1, "a held Re-read sends nothing");
});

test("R7: a body cut off by the network is a connection failure, not a malformed capture", async (t) => {
  const page = await openPage(t, [() => ({ status: 200, ok: true, json: () => Promise.reject(new TypeError("network error")) })]);
  assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
  assert.equal(page.ids.reread.disabled, true);
});

test("R7: the listener stopping after an earlier load still gives the reopen copy", async (t) => {
  const page = await openPage(t, [() => json(503, {}), rejectNetwork]);
  assert.equal(page.ids.status.textContent, UNAVAILABLE);
  assert.equal(page.ids.reread.disabled, false);
  page.ids.reread.click();
  await settle();
  assert.equal(page.ids.status.textContent, CONNECTION_FAILED);
  assert.equal(page.ids.reread.disabled, true);
  page.ids.reread.click();
  await settle();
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
  return {
    view: buildStrictCaptureViewModel({ binding, capture }),
    codes: { approve: { code: "K7M2-QX9D", revision: 3, reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion } },
    codesDropped: false,
    windowPhrase: "amber river stone",
  };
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
    await settle();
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

    sendReply(json(200, body));
    await settle();
    assert.ok(page.ids.view.children.length > 0);
    assert.ok(page.ids.decide.children.length > 0);
    assert.equal(page.ids["window-phrase"].hidden, false);
    assert.equal(page.ids.reread.disabled, false);
    assert.match(page.ids.status.textContent, /^Showing stored capture /);
  });

test("a malformed body or capture still offers Re-read", async (t) => {
  for (const reply of [
    () => ({ status: 200, ok: true, json: () => Promise.reject(new SyntaxError("Unexpected token")) }),
    () => json(200, { view: { not: "a capture" } }),
  ]) {
    const page = await openPage(t, [reply, () => json(503, {})]);
    assert.equal(page.ids.status.textContent, MALFORMED);
    assert.equal(page.ids.reread.disabled, false);
    assert.equal(page.ids.view.children.length, 0);
    page.ids.reread.click();
    await settle();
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
    await settle();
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
    await settle();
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
