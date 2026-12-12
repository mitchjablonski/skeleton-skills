// Offline tests for the B22 stop row (#79/C14): the resend allowance, the
// verdict's call site, and the exception evidence, which must never carry a
// URL, #n= nonce, header value or tab token.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { connectionDetail, errorShape, runListenerStopRow, withinResendAllowance } from "./live/strict-listener-stop-row.mjs";

const STOP_ROW = new URL("./live/strict-listener-stop-row.mjs", import.meta.url);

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
  let navigated = null;
  const result = await runListenerStopRow({
    newPage: async () => ({ goto(url) { navigated = url; throw new Error("navigation failed: " + url); } }),
    read() { throw new Error("unexpected read"); },
  });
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
  const secretError = Object.assign(new TypeError(`bad tab ${TOKEN} at http://127.0.0.1:1/#n=${NONCE}`),
    { code: "ERR_SKEL_TEST", stack: `${TOKEN}\n#n=${NONCE}` });
  const result = await runListenerStopRow({
    newPage: async () => { throw secretError; },
    read() { throw new Error("unexpected read"); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.evidence.step, "open-tab");
  assert.equal(result.evidence.errorName, "TypeError");
  assert.equal(result.evidence.errorCode, "ERR_SKEL_TEST");
  const text = JSON.stringify(result);
  for (const secret of [TOKEN, NONCE, `#n=${NONCE}`, "bad tab", "127.0.0.1:1"]) assert.ok(!text.includes(secret), secret);

  // A thrown error whose name and code carry the secrets records neither.
  const shaped = await runListenerStopRow({
    newPage: async () => { throw Object.assign(new Error("x"), { name: TOKEN, code: `#n=${NONCE}` }); },
    read() { throw new Error("unexpected read"); },
  });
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
