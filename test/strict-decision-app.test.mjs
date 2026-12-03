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
    const saved = Object.fromEntries(["document", "location", "history", "fetch", "IntersectionObserver"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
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

/** A scripted IntersectionObserver: show(target) reports it on screen. */
function fakeObservers() {
  const live = [];
  class FakeObserver {
    constructor(callback, options) { this.callback = callback; this.options = options; this.targets = []; this.connected = true; live.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.connected = false; }
  }
  Object.defineProperty(globalThis, "IntersectionObserver", { value: FakeObserver, configurable: true, writable: true });
  return {
    live,
    show(observer, target, { isIntersecting = true, intersectionRatio = 1, top = 100 } = {}) {
      observer.callback([{ target, isIntersecting, intersectionRatio, boundingClientRect: { top } }]);
    },
  };
}
const viewedText = (ids) => all(ids.decide).find((n) => n.attrs?.class === "viewed-count")?.textContent;

test("C3: the approve choice shows how many files were scrolled to their end, and resets per capture",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    if (!restoring.has(t)) await openPage(t, [() => json(503, {})]); // saves real globals first
    const io = fakeObservers();
    const body = servedBody(["a.js", "b.js"]);
    const page = await openPage(t, [() => json(200, body), () => json(200, body)]);
    assert.equal(viewedText(page.ids), "Files whose last line has been fully on screen: 0 of 2 files.");
    const [first] = io.live;
    assert.equal(first.targets.length, 2, "one target per file");
    for (const target of first.targets) assert.ok(target.attrs["data-line"], "each target is a file's line");
    const lastLines = all(page.ids.view).filter((n) => n.attrs?.["data-capture-file"] !== undefined)
      .map((section) => all(section).filter((n) => n.attrs?.["data-line"]).at(-1));
    assert.equal(lastLines.length, 2);
    assert.deepEqual(first.targets, lastLines, "each target is its file's last line");
    assert.deepEqual(first.options, { threshold: 1 });
    const none = "Files whose last line has been fully on screen: 0 of 2 files.";
    const counterNode = all(page.ids.decide).find((n) => n.attrs?.class === "viewed-count");
    assert.equal(counterNode.attrs["aria-live"], "off");
    const textBefore = counterNode.children[0];
    io.show(first, first.targets[1], { isIntersecting: false });
    assert.equal(viewedText(page.ids), none, "off screen doesn't count");
    assert.equal(counterNode.children[0], textBefore, "an unchanged count isn't rewritten");
    io.show(first, first.targets[1], { intersectionRatio: 0.5 });
    assert.equal(viewedText(page.ids), none, "a partly visible last line doesn't count");
    page.ids.decide.getBoundingClientRect = () => ({ bottom: 120 });
    io.show(first, first.targets[1], { top: 80 });
    assert.equal(viewedText(page.ids), none, "a line under the sticky panel doesn't count");
    io.show(first, first.targets[1], { top: 130 });
    assert.equal(viewedText(page.ids), "Files whose last line has been fully on screen: 1 of 2 files.", "fully below the panel counts");
    delete page.ids.decide.getBoundingClientRect;
    io.show(first, first.targets[1]);
    io.show(first, first.targets[1]);
    assert.equal(viewedText(page.ids), "Files whose last line has been fully on screen: 1 of 2 files.");
    io.show(first, first.targets[0]);
    assert.equal(viewedText(page.ids), "Files whose last line has been fully on screen: 2 of 2 files.");

    page.ids.reread.click();
    await settle();
    assert.equal(first.connected, false, "Re-read disconnects the old count");
    assert.equal(viewedText(page.ids), "Files whose last line has been fully on screen: 0 of 2 files.");
    io.show(first, first.targets[0]);
    assert.equal(viewedText(page.ids), "Files whose last line has been fully on screen: 0 of 2 files.", "a stale observer can't count");
  });

test("C3: without IntersectionObserver the page says it can't tell, and claims no count",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    if (!restoring.has(t)) await openPage(t, [() => json(503, {})]);
    delete globalThis.IntersectionObserver;
    const page = await openPage(t, [() => json(200, servedBody())]);
    assert.equal(viewedText(page.ids), "This page can't tell which files you've scrolled through.");
  });

test("C3: a failed Re-read after a render disconnects the file count",
  { skip: process.platform !== "linux" && "capture needs Linux" }, async (t) => {
    if (!restoring.has(t)) await openPage(t, [() => json(503, {})]);
    const io = fakeObservers();
    const page = await openPage(t, [() => json(200, servedBody()), () => json(503, {})]);
    const [first] = io.live;
    assert.equal(first.connected, true);
    page.ids.reread.click();
    await settle();
    assert.equal(page.ids.status.textContent, UNAVAILABLE);
    assert.equal(first.connected, false);
    assert.equal(viewedText(page.ids), undefined);
  });
