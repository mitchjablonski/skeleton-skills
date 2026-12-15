// Offline tests for the B22 stop row (#79/C14): the resend allowance, the
// verdict's call site, and the exception evidence, which must never carry a
// URL, #n= nonce, header value or tab token.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { connectionDetail, errorShape, withinResendAllowance } from "./live/strict-listener-stop-row.mjs";

const STOP_ROW = new URL("./live/strict-listener-stop-row.mjs", import.meta.url);

// Every test that runs the row does so in a child process that must exit on
// its own within a bounded time (sts-h0t2 review). A leaked watcher worker,
// listener, socket or timer keeps the child alive: it is killed and the test
// fails, instead of leaving this file's process hanging. The child writes
// its findings as JSON on stdout; the assertions stay here. A file, not
// --input-type=module: eval workers inherit that flag, and the watcher's
// source is CommonJS.
const CHILD_TIMEOUT_MS = 20000;
async function inChild(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b22-row-"));
  const script = path.join(dir, "child.mjs");
  fs.writeFileSync(script, `import { runListenerStopRow } from ${JSON.stringify(STOP_ROW.href)};\n${body}`);
  try {
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(process.execPath, [script], { timeout: CHILD_TIMEOUT_MS, killSignal: "SIGKILL" },
        (error, stdout, stderr) => error
          ? reject(new Error(`B22 child ${error.killed ? `still running after ${CHILD_TIMEOUT_MS} ms (a leaked handle)` : `exited ${error.code}`}: ${stderr.slice(0, 400)}`))
          : resolve({ stdout, stderr }));
    });
    assert.equal(stderr, "", "the child reported no error (including B22 cleanup errors)");
    return JSON.parse(stdout);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("B22 requires one matching request per allowed watcher connection", () => {
  const get = { id: 1, method: "GET", url: "/api/view", tab: "same" };
  assert.equal(withinResendAllowance([], [], null, 0), true);
  assert.equal(withinResendAllowance([1], [get], "same", 1), true);
  assert.equal(withinResendAllowance([1], [], "same", 1), false);
  assert.equal(withinResendAllowance([1], [get], "same", 0), false);
  assert.equal(withinResendAllowance([1], [get], "other", 1), false);
  assert.equal(withinResendAllowance([1, 2], [get, get], "same", 9), false);
  assert.equal(withinResendAllowance([1, 2], [{ ...get, id: 2 }, get], "same", 9), true);
});

test("B22 resend allowance: each field of the dropped request must match", () => {
  const get = { id: 1, method: "GET", url: "/api/view", tab: "same" };
  // Only the dropped GET counts as a resend.
  assert.equal(withinResendAllowance([1], [{ ...get, method: "POST" }], "same", 1), false, "method");
  assert.equal(withinResendAllowance([1], [{ ...get, method: "HEAD" }], "same", 1), false, "method");
  // Only /api/view, exactly.
  assert.equal(withinResendAllowance([1], [{ ...get, url: "/api/state" }], "same", 1), false, "url");
  assert.equal(withinResendAllowance([1], [{ ...get, url: "/api/view?x=1" }], "same", 1), false, "url");
  // A missing dropped tab matches nothing, not even a request without a tab.
  assert.equal(withinResendAllowance([1], [{ ...get, tab: null }], null, 1), false, "null tab");
  assert.equal(withinResendAllowance([1], [{ ...get, tab: undefined }], undefined, 1), false, "undefined tab");
  // An early connection that sent no request can't be classified as a resend.
  assert.equal(withinResendAllowance([1], [], "same", 1), false, "connection without a request");
  assert.equal(withinResendAllowance([1, 2], [get], "same", 2), false, "one of two connections without a request");
  assert.equal(withinResendAllowance([1], [{ ...get, id: 2 }], "same", 1), false, "request from another connection");
});

test("B22 verdict calls withinResendAllowance on the early connections and requests", () => {
  const source = fs.readFileSync(STOP_ROW, "utf8");
  assert.match(source, /\n\s*resendWithinAllowance: withinResendAllowance\(earlyIds, earlyRequests, droppedTab, allowResend\),\n/);
  assert.match(source, /const earlyRequests = requests\.filter\(\(r\) => r\.phase === 0\);/);
  assert.match(source, /if \(m\.connection === 0\) earlyIds\.push\(m\.id\);/);
  assert.match(source, /return \{ ok: Object\.values\(checks\)\.every\(Boolean\),/);
  assert.equal(source.match(/resendWithinAllowance:/g).length, 1);
});

test("B22 exception evidence omits raw requests and private navigation details", async () => {
  const { result, navigated } = await inChild(`
let navigated = null;
const result = await runListenerStopRow({
  newPage: async () => ({ goto(url) { navigated = url; throw new Error("navigation failed: " + url); } }),
  read() { throw new Error("unexpected read"); },
});
process.stdout.write(JSON.stringify({ result, navigated }));
`);
  assert.deepEqual(result, { ok: false, evidence: { watcherMode: "503", error: "listener-stop-row-failed",
    step: "navigate", errorName: "Error", errorCode: null, watcherBind: "not-started", connections: [],
    connectionCounts: { "before-r7": 0, "after-r7": 0, "after-held-click": 0 }, connectionDetail: [], requestCount: 0 } });
  const nonce = new URL(navigated).hash.slice(1);
  assert.match(nonce, /^n=.+/);
  const text = JSON.stringify(result);
  for (const secret of [navigated, nonce, nonce.slice(2), new URL(navigated).host]) assert.ok(!text.includes(secret), secret);
});

test("B22 exception evidence keeps the step, error name and code, but never a token or #n= value", async () => {
  const TOKEN = "Tk".repeat(21) + "Z", NONCE = "Nn".repeat(21) + "Q";
  const { result, shaped } = await inChild(`
const TOKEN = ${JSON.stringify(TOKEN)}, NONCE = ${JSON.stringify(NONCE)};
const secretError = Object.assign(new TypeError(\`bad tab \${TOKEN} at http://127.0.0.1:1/#n=\${NONCE}\`),
  { code: "ERR_SKEL_TEST", stack: \`\${TOKEN}\\n#n=\${NONCE}\` });
const result = await runListenerStopRow({ newPage: async () => { throw secretError; }, read() { throw new Error("unexpected read"); } });
// A thrown error whose name and code carry the secrets records neither.
const shaped = await runListenerStopRow({
  newPage: async () => { throw Object.assign(new Error("x"), { name: TOKEN, code: \`#n=\${NONCE}\` }); },
  read() { throw new Error("unexpected read"); },
});
process.stdout.write(JSON.stringify({ result, shaped }));
`);
  assert.equal(result.ok, false);
  assert.equal(result.evidence.step, "open-tab");
  assert.equal(result.evidence.errorName, "TypeError");
  assert.equal(result.evidence.errorCode, "ERR_SKEL_TEST");
  const text = JSON.stringify(result);
  for (const secret of [TOKEN, NONCE, `#n=${NONCE}`, "bad tab", "127.0.0.1:1"]) assert.ok(!text.includes(secret), secret);

  // A thrown error whose name and code carry the secrets records neither.
  assert.equal(shaped.evidence.errorName, "unrecognized");
  assert.equal(shaped.evidence.errorCode, "unrecognized");
  for (const secret of [TOKEN, NONCE]) assert.ok(!JSON.stringify(shaped).includes(secret), secret);

  // A name or code that isn't shaped like one is replaced, not recorded.
  for (const error of [{ name: TOKEN, code: TOKEN }, { name: `#n=${NONCE}`, code: `x-skel-tab: ${TOKEN}` }, { name: "A".repeat(43), code: "A".repeat(43) }]) {
    assert.deepEqual(errorShape(error), { name: "unrecognized", code: "unrecognized" });
  }
  assert.deepEqual(errorShape("plain string"), { name: null, code: null });
  assert.deepEqual(errorShape(Object.assign(new Error("x"), { code: "ECONNRESET" })), { name: "Error", code: "ECONNRESET" });
});

test("errorShape: the character set and short caps refuse token-like names and codes", () => {
  const TOKEN = "Tk".repeat(21) + "Z";
  // A 20-character token prefix, a short mixed-case code and a hyphenated code are all refused.
  for (const code of [TOKEN.slice(0, 20), "ERR_" + TOKEN.slice(0, 16), "Econnreset", "E-CONN", "ERR_SKEL-TEST", "err_skel"]) {
    assert.equal(errorShape({ code }).code, "unrecognized", code);
  }
  // Names of 41 and 42 characters, and anything past 24, are refused.
  for (const name of ["A" + "a".repeat(40), "A" + "a".repeat(41), "A" + "a".repeat(24), TOKEN]) {
    assert.equal(errorShape({ name }).name, "unrecognized", name.length);
  }
  assert.equal(errorShape({ name: "A" + "a".repeat(23) }).name, "A" + "a".repeat(23), "24 letters is the cap");
  for (const code of ["ERR_INVALID_URL", "ECONNRESET", "EADDRINUSE", "EPIPE", "ABORT_ERR", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]) {
    assert.equal(errorShape({ code }).code, code);
  }
  for (const code of ["E", "EA", "ERR_", "E" + "A".repeat(16), "ERR_" + "A".repeat(41), "NOTE", "UND_ERR_", "UND_ERR_" + "A".repeat(41),
    "UND_ERR_SOCKET1", "UND_ERR_" + TOKEN.slice(0, 20), "ABORT_ERRX", "abort_err"]) {
    assert.equal(errorShape({ code }).code, "unrecognized", code);
  }
});

test("the exception path builds connectionDetail through the helper, never from raw records", () => {
  const source = fs.readFileSync(STOP_ROW, "utf8");
  const handler = source.slice(source.indexOf("} catch (error) {"), source.indexOf("} finally {", source.indexOf("} catch (error) {")));
  assert.ok(handler.length > 0);
  assert.match(handler, /\bconnectionDetail: connectionDetail\(connectionRecords, requests, stopAtMs\),/);
  assert.equal(handler.match(/connectionRecords/g).length, 1, "raw records reach the evidence only through the helper");
  assert.doesNotMatch(handler, /\brequests\.(map|filter|slice)\b|\.\.\.(c|r|requests|connectionRecords)\b|connectionLog/);
});

test("connectionDetail carries only phase, timing and a request count, never a tab, URL or port", () => {
  const TAB = "Tb".repeat(21) + "X";
  const records = [{ id: 1, phase: "before-r7", at: 1050, port: 41234, tab: TAB, url: "/api/view#n=" + TAB },
    { id: 2, phase: "after-r7", at: 1200, port: 41235 }];
  const requests = [{ id: 1, phase: 0, at: 1060, port: 41234, method: "GET", url: "/api/view?t=" + TAB, tab: TAB },
    { id: 1, phase: 0, at: 1070, port: 41234, method: "GET", url: "/api/view", tab: TAB }];
  const detail = connectionDetail(records, requests, 1000);
  assert.deepEqual(detail, [{ phase: "before-r7", atMs: 50, requests: 2 }, { phase: "after-r7", atMs: 200, requests: 0 }]);
  for (const entry of detail) assert.deepEqual(Object.keys(entry), ["phase", "atMs", "requests"]);
  const text = JSON.stringify(detail);
  for (const secret of [TAB, "/api/view", "41234", "41235", "#n="]) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(connectionDetail(records.slice(0, 1), [], 0), [{ phase: "before-r7", atMs: null, requests: 0 }]);
});

// sts-h0t2: the watcher worker and the diagnostics subscription exist before
// the listener starts. A refused start must still return sanitized evidence
// with its step and release both, and a second run must finish. The runs
// happen in a child process that ends on its own: a leaked worker, socket or
// timer keeps it alive past the timeout.
const START_CHILD = `
import diagnostics from "node:diagnostics_channel";
import http from "node:http";
const TOKEN = "Tk".repeat(21) + "Z";
// A real refused bind: the listener tries a port this process already holds.
const busy = http.createServer();
await new Promise((r) => busy.listen(0, "127.0.0.1", r));
const busyPort = busy.address().port;
let closes = 0;
const refusedListener = () => {
  const server = http.createServer();
  return {
    start: () => new Promise((resolve, reject) => {
      server.once("error", (e) => reject(Object.assign(e, { message: e.message + " http://127.0.0.1:" + busyPort + "/#n=" + TOKEN + " x-skel-tab: " + TOKEN })));
      server.listen(busyPort, "127.0.0.1", () => resolve({ origin: "http://127.0.0.1:" + server.address().port }));
    }),
    mintNavigation() { throw new Error("not started"); },
    close() { closes++; return new Promise((r) => server.close(() => r())); },
  };
};
const unexpected = () => { throw new Error("unexpected"); };
const refused = await runListenerStopRow({ newPage: unexpected, read: unexpected, createListener: refusedListener });
const thrown = await runListenerStopRow({ newPage: unexpected, read: unexpected, createListener: () => { throw new TypeError("factory " + TOKEN); } });
const subscribed = diagnostics.hasSubscribers("http.server.request.start");
// A second run, with the real listener, still finishes.
const second = await runListenerStopRow({ newPage: async () => { throw new Error("no browser"); }, read: unexpected });
await new Promise((r) => busy.close(r));
process.stdout.write(JSON.stringify({ refused, thrown, second, subscribed, closes, busyPort, TOKEN }));
`;

test("B22: a refused listener start returns sanitized evidence, releases the watcher and subscription, and a second run finishes", async () => {
  const { refused, thrown, second, subscribed, closes, busyPort, TOKEN } = await inChild(START_CHILD);
  const failed = (step, errorName, errorCode) => ({ ok: false, evidence: { watcherMode: "503", error: "listener-stop-row-failed",
    step, errorName, errorCode, watcherBind: "not-started", connections: [],
    connectionCounts: { "before-r7": 0, "after-r7": 0, "after-held-click": 0 }, connectionDetail: [], requestCount: 0 } });
  assert.deepEqual(refused, failed("listener-start", "Error", "EADDRINUSE"));
  assert.deepEqual(thrown, failed("listener-start", "TypeError", null));
  assert.deepEqual(second, failed("open-tab", "Error", null));
  assert.equal(closes, 1, "the refused listener was closed");
  assert.equal(subscribed, false, "the diagnostics subscription was released");
  const text = JSON.stringify({ refused, thrown });
  for (const secret of [TOKEN, "#n=", "x-skel-tab", "http://", `:${busyPort}`, "listen ", "factory"]) assert.ok(!text.includes(secret), secret);
});

const CONNECTION_CHILD = `
import http from "node:http";
const TOKEN = "Tk".repeat(21) + "Z", NONCE = "Nn".repeat(21) + "Q";
const free = http.createServer();
await new Promise((r) => free.listen(0, "127.0.0.1", r));
const port = free.address().port;
await new Promise((r) => free.close(r));
let provider = null;
const listener = (options) => { provider = options.provider; return {
  start: async () => ({ origin: \`http://127.0.0.1:\${port}\` }),
  mintNavigation: () => \`http://127.0.0.1:\${port}/#n=\${NONCE}\`,
  close: async () => {},
}; };
// After the stop the watcher holds the old port: one GET /api/view reaches
// it before the R7 copy, then the wait for the copy fails.
const viewAtWatcher = () => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path: "/api/view", agent: false, headers: { "x-skel-tab": TOKEN } }, (res) => {
    res.resume(); res.on("end", () => resolve(res.statusCode));
  }).on("error", reject);
});
let waits = 0, status = null;
const page = { goto: async () => {}, eval: async (expr) => { if (expr.includes("reread').click()")) provider.read(); return true; },
  waitUntil: async () => {
    if (waits++ === 0) return true; // rendered
    status = await viewAtWatcher();
    await new Promise((r) => setTimeout(r, 300)); // let the watcher's reports arrive
    throw new Error(\`no R7 at http://127.0.0.1:\${port}/#n=\${NONCE} x-skel-tab: \${TOKEN}\`);
  } };
const result = await runListenerStopRow({ newPage: async () => page, read: () => ({}), createListener: listener, keepAliveWaitMs: 0, quietMs: 0 });
process.stdout.write(JSON.stringify({ result, status, port, TOKEN, NONCE }));
`;

test("B22 exception evidence counts a real watcher connection when the row fails after the stop", async () => {
  const { result, status, port, TOKEN, NONCE } = await inChild(CONNECTION_CHILD);
  assert.equal(status, 503);
  assert.equal(result.ok, false);
  const { evidence } = result;
  assert.equal(evidence.step, "wait-r7");
  assert.equal(evidence.watcherBind, "bound");
  assert.deepEqual(evidence.connections, ["before-r7"]);
  assert.deepEqual(evidence.connectionCounts, { "before-r7": 1, "after-r7": 0, "after-held-click": 0 });
  assert.equal(evidence.requestCount, 1);
  assert.equal(evidence.connectionDetail.length, 1);
  assert.equal(evidence.connectionDetail[0].phase, "before-r7");
  assert.equal(evidence.connectionDetail[0].requests, 1);
  assert.ok(Number.isInteger(evidence.connectionDetail[0].atMs) && evidence.connectionDetail[0].atMs >= 0);
  const text = JSON.stringify(result);
  for (const secret of [TOKEN, NONCE, "#n=", "/api/view", "x-skel-tab", `:${port}`, "no R7"]) assert.ok(!text.includes(secret), secret);
});

test("B22 stop-row timestamps use a monotonic clock immune to wall-clock jumps (sts-dtvh)", async () => {
  const { result, status } = await inChild(
    `const realNow = Date.now;\nDate.now = () => realNow() + 60000;\n${CONNECTION_CHILD}`,
  );
  assert.equal(status, 503);
  assert.equal(result.ok, false);
  const { evidence } = result;
  assert.equal(evidence.connectionDetail.length, 1);
  assert.ok(Number.isInteger(evidence.connectionDetail[0].atMs));
  assert.ok(evidence.connectionDetail[0].atMs >= 0);
  assert.ok(evidence.connectionDetail[0].atMs < 60000);
});

test("B22 listener stop-row source uses no Date.now() calls (sts-dtvh)", () => {
  const source = fs.readFileSync(STOP_ROW, "utf8");
  assert.doesNotMatch(source, /\bDate\.now\s*\(/);
});
