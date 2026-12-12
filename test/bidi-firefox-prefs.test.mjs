// Offline check of the fresh-profile prefs the Firefox live harnesses write
// (#79/C14): B22r's Firefox resend allowance depends on the pinned
// network.http.request.max-attempts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { firefoxUserJs } from "./live/bidi-firefox.mjs";
import { errorShape, runListenerStopRow, withinResendAllowance } from "./live/strict-listener-stop-row.mjs";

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

test("fresh Firefox profiles pin network.http.request.max-attempts to 10", () => {
  const lines = firefoxUserJs().split("\n");
  assert.ok(lines.includes('user_pref("network.http.request.max-attempts", 10);'));
  assert.equal(lines.filter((l) => l.includes("network.http.request.max-attempts")).length, 1);
});

test("probe prefs are added to the fixed set, and each line is a user_pref call", () => {
  const text = firefoxUserJs({ "network.dns.localDomains": "a.test" });
  assert.match(text, /^user_pref\("network\.dns\.localDomains", "a\.test"\);$/m);
  assert.match(text, /^user_pref\("network\.http\.request\.max-attempts", 10\);$/m);
  for (const line of text.split("\n").filter(Boolean)) assert.match(line, /^user_pref\("[^"]+", .+\);$/);
});
