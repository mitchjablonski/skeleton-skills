// X8, opt-in. Only the synthetic headless page gets a debugging pipe.
// No launcher, credential, human input, decision submission or live project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { capturePrefix } from "../../lib/strict-decision-codes.mjs";
import { createDecisionListener } from "../../lib/strict-decision-listener.mjs";
import { launchChrome } from "./cdp-pipe.mjs";
import { sha256File } from "./strict-browser-fixture.mjs";

const CHROME = "/opt/google/chrome/chrome";
const PHRASE = "amber harbor cedar";
const WORLD = "skel-render-observer";
const EVENT = "skelRenderComplete";
const LINES = 64;
const LIMIT_MS = 15_000;

// Both timestamps belong to the host. The browser supplies a signal, never
// a clock. The listener's observer runs before its navigation finish handler.
export function renderClock(now = process.hrtime.bigint) {
  let start, end, invalid = false;
  return {
    observe({ method, url, status, code }) {
      if (url !== "/api/view") return;
      if (method !== "GET" || status !== 200 || code !== null || start !== undefined) invalid = true;
      else start = now();
    },
    complete() {
      if (start === undefined || end !== undefined) invalid = true;
      else end = now();
    },
    sample(navigation) {
      if (invalid || end === undefined || end < start || !navigation.isCurrent() || !navigation.takeView()) return null;
      const ms = Number(end - start) / 1e6;
      return ms < LIMIT_MS ? ms : null;
    },
  };
}

// Serialized into a fresh isolated world before navigation. No DOM writes.
export function completeView(doc, expected) {
  const view = doc.querySelector("#view [data-strict-capture]");
  const phrase = doc.getElementById("window-phrase");
  if (!view || !phrase || phrase.hidden || phrase.textContent !== expected.phrase ||
      doc.getElementById("status")?.textContent !== expected.status ||
      !doc.querySelector("#decide #notes-none") || !doc.querySelector("#decide #notes-some") ||
      doc.querySelector("#decide .decision-code")) return false;
  const identity = new Map(Array.from(view.querySelectorAll("[data-capture-identity] dt"),
    label => [label.textContent, label.nextElementSibling?.textContent]));
  if (identity.get("Raw capture version (bound and recomputed by the host)") !== expected.version ||
      identity.get("Review round") !== expected.round) return false;
  const files = [...view.querySelectorAll("[data-capture-file]")];
  return files.length === expected.paths.length && files.every((file, index) => {
    const lines = file.querySelectorAll("[data-capture-source] .line-text");
    return file.querySelector("h3 .path")?.textContent === expected.paths[index] &&
      lines.length === expected.lines && lines[lines.length - 1].textContent === expected.lastLine;
  });
}

function syntheticCapture(count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skel-render-"));
  try {
    const paths = Array.from({ length: count }, (_, i) => `fixture-${String(i).padStart(2, "0")}.txt`);
    const lines = Array.from({ length: LINES }, (_, i) => `Synthetic review line ${i + 1}`.padEnd(63, "."));
    const text = lines.join("\n");
    for (const name of paths) fs.writeFileSync(path.join(dir, name), text, { mode: 0o600, flag: "wx" });
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const capture = captureStrictManifest(fd, paths.map(path => ({ path, mode: "whole" })));
      const binding = { protocolVersion: 2, projectId: "render-fixture", sessionId: "render-session",
        reviewRoundId: "render-round", phase: "scaffold", reviewVersion: capture.shapeVersion,
        captureVersion: capture.captureVersion, approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false };
      const codes = { approve: { code: "K7M2-QX9D", revision: 1,
        reviewVersion: binding.reviewVersion, captureVersion: binding.captureVersion } };
      const expected = { paths, lines: LINES, lastLine: lines.at(-1), version: binding.captureVersion,
        round: binding.reviewRoundId, phrase: "Window phrase — " + PHRASE,
        status: `Showing stored capture ${capturePrefix(binding.captureVersion)} for review round ${binding.reviewRoundId}.` };
      return { read: () => ({ capture, binding, codes }), binding, expected, bytes: count * Buffer.byteLength(text) };
    } finally { fs.closeSync(fd); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function measure(browser, listener, fixture, clock, cancellation) {
  const page = await browser.newPage();
  const nav = listener.mintWindowNavigation(fixture.binding, { windowPhrase: PHRASE });
  const origin = new URL(nav.url).origin;
  let timer, signal;
  const completed = new Promise(resolve => { signal = resolve; });
  const cancel = () => signal(false);
  cancellation.addEventListener("abort", cancel, { once: true });
  const off = browser.on(message => {
    if (message.sessionId === page.sessionId && message.method === "Runtime.bindingCalled" &&
        message.params.name === EVENT && message.params.payload === "ready") {
      clock.complete();
      signal(true);
    }
  });
  try {
    cancellation.throwIfAborted();
    await page.send("Runtime.addBinding", { name: EVENT, executionContextName: WORLD });
    const ready = `location.origin === ${JSON.stringify(origin)} && !location.hash &&
      (${completeView})(document, ${JSON.stringify(fixture.expected)})`;
    await page.send("Page.addScriptToEvaluateOnNewDocument", { worldName: WORLD, source: `{
      const observer = new MutationObserver(() => {
        if (${ready}) { observer.disconnect(); globalThis.${EVENT}("ready"); }
      });
      observer.observe(document, { childList: true, subtree: true, attributes: true });
    }` });
    cancellation.throwIfAborted();
    timer = setTimeout(cancel, LIMIT_MS);
    const response = await page.send("Page.navigate", { url: nav.url });
    if (response.errorText || !await completed || !await page.eval(ready)) return null;
    return clock.sample(nav);
  } finally {
    clearTimeout(timer);
    cancellation.removeEventListener("abort", cancel);
    off();
    await page.close();
  }
}

export async function renderTrial(args, cancellation = new AbortController().signal) {
  const failure = code => ({ strictState: "unverified", ok: false, code });
  if (args.length !== 4 || args[0] !== "--chrome-sha256" || !/^[a-f0-9]{64}$/.test(args[1]) ||
      args[2] !== "--files" || !["1", "32"].includes(args[3])) return failure("invalid-input");
  if (cancellation.aborted) return failure("interrupted");
  if (process.platform !== "linux" || process.getuid() === 0) return failure("unsupported");
  let browser, listener, home, result;
  try {
    if (sha256File(CHROME) !== args[1]) return failure("chrome-pin-mismatch");
    const files = Number(args[3]);
    const fixture = syntheticCapture(files);
    const clock = renderClock();
    listener = createDecisionListener({ provider: { read: fixture.read }, observe: clock.observe });
    await listener.start();
    cancellation.throwIfAborted();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "skel-render-home-"));
    browser = await launchChrome(CHROME, { env: { HOME: home, TMPDIR: home, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" } });
    cancellation.throwIfAborted();
    const ms = await measure(browser, listener, fixture, clock, cancellation);
    result = ms === null ? failure("incomplete-view") : {
      strictState: "unverified", ok: true, code: "headless-dom-observed", servedToDomObservedMs: ms,
      files, bytes: fixture.bytes, lines: files * LINES, node: process.version,
      browser: browser.product, chromeSha256: args[1], freshProfile: true, sandbox: browser.sandbox,
    };
  } catch { result = failure("fixture-failed"); }
  finally {
    try { await listener?.close(); } catch { result = failure("cleanup-failed"); }
    try {
      if (browser && !await browser.close()) result = failure("cleanup-failed");
    } catch { result = failure("cleanup-failed"); }
    try {
      if (home) fs.rmSync(home, { recursive: true, force: true });
    } catch { result = failure("cleanup-failed"); }
  }
  return cancellation.aborted && result.code !== "cleanup-failed" ? failure("interrupted") : result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, interrupt);
  const result = await renderTrial(process.argv.slice(2), controller.signal);
  for (const signal of signals) process.off(signal, interrupt);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : ["invalid-input", "unsupported", "chrome-pin-mismatch"].includes(result.code) ? 2 : 1;
}
