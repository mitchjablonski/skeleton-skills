// #77: browser app for the PROTOTYPE protected decision page.
// Served only by lib/strict-decision-listener.mjs from its own origin. Wired
// into nothing. The page never sends a decision: under the H3 proposal
// (docs/strict-human-channel.md, not adopted) it shows authority-issued codes
// that the human types into the launcher control window. No production
// launcher exists; only the opt-in WSLg operator witness (test/live) has
// such a terminal.
//
// Flow: read the one-time nonce from the URL fragment, strip it from history
// at once, exchange it with POST /api/bind for an in-memory tab binding, then
// GET { view, codes } and render the capture text-only. Codes are shown only
// in the fixed panel outside the capture, only for the capture this tab
// rendered, and the approve code only after "I have no unsent notes". Every
// load rebuilds the panel, so a declaration never carries over to another
// capture. Re-read is a GET that changes nothing. The binding lives only in
// this module's memory: no cookies, storage or URL.
//
// Response authentication (#77/C14): /api/bind also returns a view key that
// this page imports as a non-extractable WebCrypto key and never sends. Every
// /api/view response must carry x-skel-mac, an HMAC-SHA256 under that key over
// "<status>\n/api/view\n<tab>\n<request>\n" and the exact body bytes, where <request> is
// a fresh random nonce this load sent as x-skel-req, so a response recorded
// from an earlier load never verifies again. Anything else, including a
// well-formed view from whoever holds the port after the listener stopped, is
// treated as a connection failure (R7): nothing shown, Re-read held.

import { renderStrictCaptureViewModel, clearStrictCaptureView, isWindowPhrase } from "./strict-capture-view-dom.mjs";
import { parseDecisionCodes, parseLostOutcome, lostOutcomeCopy, commandFor, bindingLine, capturePrefix, CONTROL_TAB } from "./strict-decision-codes.mjs";

const TAB_HEADER = "x-skel-tab";
const MAC_HEADER = "x-skel-mac";
const REQUEST_HEADER = "x-skel-req";
const VIEW_PATH = "/api/view"; // the only route this page reads; the MAC names it
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const statusEl = document.getElementById("status");
const windowPhraseEl = document.getElementById("window-phrase");
const view = document.getElementById("view");
const decide = document.getElementById("decide");
const reread = document.getElementById("reread");
let tab = null;
let viewKey = null; // CryptoKey for response MACs; never sent, never stored
let loadSeq = 0; // only the newest load may touch the page

const say = (text) => { statusEl.textContent = text; };
const REOPEN = `Reopen the decision page from ${CONTROL_TAB}.`;
// R7 (docs/strict-decision-page.md): a network failure can mean the listener
// stopped and a new one runs elsewhere. The page can't tell, so it shows
// nothing, holds Re-read and sends the human back to the launcher's control tab.
const CONNECTION_FAILED = `The connection to the decision page failed, so nothing is shown and Re-read is held. This page can't tell whether the service stopped or restarted. ${REOPEN}`;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) e.append(typeof k === "string" ? document.createTextNode(k) : k);
  return e;
}

const codeBlock = (action, entry, lead) => el("div", { class: "code-block", "data-code-action": action },
  el("p", {}, lead),
  el("p", {}, el("code", { class: "decision-code" }, commandFor(action, entry))),
  el("p", { class: "code-binding" }, bindingLine(entry, action)));

// The spec's "you've viewed n of m files" (docs/strict-decision-page.md, C3),
// next to the approve choice. A file counts once its whole last line has been
// on screen below the sticky decision panel. That shows the end was in view,
// not that it was read, so the copy says only that. A last line taller than
// the visible area never counts: the count errs low, never high.
// Geometry is rechecked on scroll, window resize and panel resize (one check
// per frame), so a line uncovered by scrolling or by the panel shrinking counts.
let stopViewed = null;
function stopViewedCount() { stopViewed?.(); stopViewed = null; }
const files = (n) => (n === 1 ? "1 file" : `${n} files`);
function viewedCount() {
  stopViewedCount();
  const sections = [...view.querySelectorAll("[data-capture-file]")];
  if (sections.length === 0) return [];
  // aria-live off: #decide announces changes, and a scroll counter shouldn't.
  const counter = el("p", { class: "viewed-count", "aria-live": "off" });
  if (typeof requestAnimationFrame !== "function" || typeof addEventListener !== "function") {
    counter.textContent = "This page can't tell which files you've scrolled through.";
    return [counter];
  }
  // Every file has at least one display line (lib/strict-capture.mjs).
  const ends = sections.map((section) => [...section.querySelectorAll("[data-line]")].at(-1));
  const seen = new Set();
  const update = () => { counter.textContent = `Files whose last line has been fully on screen: ${seen.size} of ${files(sections.length)}.`; };
  let frame = 0;
  const check = () => {
    frame = 0;
    const top = decide.getBoundingClientRect().bottom, bottom = innerHeight, before = seen.size;
    ends.forEach((end, i) => {
      if (seen.has(i)) return; // counted once; no need to measure again
      const r = end.getBoundingClientRect();
      if (r.height > 0 && r.top >= top && r.bottom <= bottom) seen.add(i);
    });
    if (seen.size !== before) update();
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(check); };
  const opts = { passive: true, capture: true };
  addEventListener("scroll", schedule, opts);
  addEventListener("resize", schedule, opts);
  const resized = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  resized?.observe(decide);
  stopViewed = () => {
    removeEventListener("scroll", schedule, opts);
    removeEventListener("resize", schedule, opts);
    resized?.disconnect();
    if (frame) cancelAnimationFrame(frame);
  };
  update();
  schedule();
  return [counter];
}

/** Rebuild the decision panel from scratch for one rendered capture. */
function renderDecide(codes) {
  stopViewedCount();
  decide.replaceChildren();
  if (Object.keys(codes).length === 0) return;
  decide.append(el("p", { class: "code-warning" },
    `Type a code only in ${CONTROL_TAB}, the one that started the launcher. A banner or tab title can be printed by `
    + "anything writing to a terminal, so it doesn't prove which tab it is. Never paste a code into the agent's terminal "
    + "or into review feedback. If confirmation is missing, stop. The decision may already be recorded. "
    + "Do not enter the code again."));

  if (codes.approve) {
    const slot = el("div", { class: "code-slot", "data-slot": "approve" });
    const choice = (value, label) => {
      const id = `notes-${value}`;
      const input = el("input", { type: "radio", name: "notes", id, value });
      input.addEventListener("change", () => {
        slot.replaceChildren(value === "none"
          ? codeBlock("approve", codes.approve, `To approve this snapshot, type in ${CONTROL_TAB}:`)
          : el("p", { class: "code-held" }, "Send or copy your notes on the review page first. No approve code is shown while you have notes on this version."));
      });
      return el("label", { for: id }, input, ` ${label}`);
    };
    decide.append(...viewedCount(), el("fieldset", { class: "notes-declaration" },
      el("legend", {}, "Before approving"),
      choice("none", "I have no unsent notes on this version"),
      choice("some", "I have notes on this version")), slot);
  }

  if (codes.reshape) {
    const slot = el("div", { class: "code-slot", "data-slot": "reshape" });
    const show = el("button", { type: "button", id: "show-reshape" }, "Show the reshape code");
    show.addEventListener("click", () => {
      show.remove();
      const ack = el("input", { type: "checkbox", id: "reshape-ack" });
      const codeHolder = el("div");
      ack.addEventListener("change", () => {
        codeHolder.replaceChildren(...(ack.checked ? [codeBlock("reshape", codes.reshape, `To reshape, type in ${CONTROL_TAB}:`)] : []));
      });
      slot.replaceChildren(el("label", { for: "reshape-ack" }, ack,
        " I understand reshape discards the current fill and starts a new review round of the skeleton."), codeHolder);
    });
    decide.append(show, slot);
  }
}

function showWindowPhrase(value) {
  const show = isWindowPhrase(value);
  windowPhraseEl.textContent = show ? `Window phrase — ${value}` : "";
  windowPhraseEl.hidden = !show;
}

// 43 base64url characters carry 32 bytes.
const fromBase64url = (text) => Uint8Array.from(atob(`${text.replace(/-/g, "+").replace(/_/g, "/")}=`), (c) => c.charCodeAt(0));

const toBase64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
// A fresh 32-byte nonce for each load, so every load has its own MAC input.
const freshRequest = () => toBase64url(crypto.getRandomValues(new Uint8Array(32)));

/** Whether bytes are this listener's answer to this exact request: a valid MAC under the in-memory key. */
async function authentic(res, bytes, key, sentTab, request) {
  const mac = res.headers?.get?.(MAC_HEADER);
  if (!key || typeof sentTab !== "string" || !TOKEN_RE.test(request ?? "") || typeof mac !== "string" || !TOKEN_RE.test(mac)) return false;
  const prefix = new TextEncoder().encode(`${res.status}\n${VIEW_PATH}\n${sentTab}\n${request}\n`);
  const message = new Uint8Array(prefix.length + bytes.length);
  message.set(prefix);
  message.set(bytes, prefix.length);
  try { return await crypto.subtle.verify("HMAC", key, fromBase64url(mac), message); }
  catch { return false; }
}

function clearAll() { stopViewedCount(); clearStrictCaptureView(view); decide.replaceChildren(); showWindowPhrase(); }

async function load() {
  const seq = ++loadSeq;
  reread.disabled = true;
  clearAll();
  say("Loading the stored capture…");
  const connectionFailed = () => { tab = null; viewKey = null; clearAll(); say(CONNECTION_FAILED); };
  const sentTab = tab, key = viewKey, request = freshRequest();
  let res, bytes;
  try {
    res = await fetch(VIEW_PATH, { headers: { [TAB_HEADER]: sentTab, [REQUEST_HEADER]: request }, cache: "no-store", credentials: "omit" });
    // A body cut off by the network is a connection failure.
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    if (seq === loadSeq) connectionFailed();
    return;
  }
  if (seq !== loadSeq) return; // a newer load owns the page
  // Nothing in an unauthenticated response is trusted, not even its status:
  // a 503 from a stranger must not re-enable Re-read.
  const ok = await authentic(res, bytes, key, sentTab, request);
  if (seq !== loadSeq) return;
  if (!ok) { connectionFailed(); return; }
  try {
    if (res.status === 403) { tab = null; viewKey = null; clearAll(); say(`This tab is no longer the live decision page. ${REOPEN}`); return; }
    if (!res.ok) { clearAll(); say("The stored capture can't be shown right now. Re-read to try again."); reread.disabled = false; return; }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const r = renderStrictCaptureViewModel({ doc: document, container: view, model: body?.view });
    // sts-p09u: an earlier decision's outcome is unknown (R3, R6). The page
    // shows the current capture, no code even if one was sent, and the safe
    // next step. It never says how that decision ended.
    const lost = parseLostOutcome(body?.outcome);
    // Codes must bind the capture just rendered; otherwise none are shown.
    const codes = parseDecisionCodes(body?.codes, { binding: r.binding });
    if (lost) say(lostOutcomeCopy(lost));
    else if (!codes || body?.codesDropped === true) say("The service sent decision codes that don't match this capture, so none are shown. Re-read to try again.");
    else {
      renderDecide(codes);
      say(`Showing stored capture ${capturePrefix(r.shown.captureVersion)} for review round ${r.binding.reviewRoundId}.`);
    }
    showWindowPhrase(body?.windowPhrase);
  } catch {
    if (seq !== loadSeq) return;
    clearAll();
    say("The stored capture was malformed, so nothing is shown. Re-read to try again.");
  }
  reread.disabled = tab === null;
}

async function start() {
  const m = /^#n=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  history.replaceState(null, "", "/"); // the nonce never stays in history
  if (!m) { say(`This page has no fresh link. ${REOPEN}`); return; }
  try {
    const res = await fetch("/api/bind", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: m[1] }), cache: "no-store", credentials: "omit" });
    if (!res.ok) { say(`This link was already used or has expired. ${REOPEN}`); return; }
    const body = await res.json();
    if (!TOKEN_RE.test(body?.tab ?? "") || !TOKEN_RE.test(body?.key ?? "")) throw new Error("bad bind");
    viewKey = await crypto.subtle.importKey("raw", fromBase64url(body.key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    tab = body.tab;
  } catch { say(`The decision page couldn't start. ${REOPEN}`); return; }
  reread.addEventListener("click", () => { if (tab) load(); });
  await load();
}

start();
