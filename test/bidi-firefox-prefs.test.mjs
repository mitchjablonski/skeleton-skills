// Offline check of the fresh-profile prefs the Firefox live harnesses write
// (#79/C14): B22r's Firefox resend allowance depends on the pinned
// network.http.request.max-attempts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { firefoxUserJs } from "./live/bidi-firefox.mjs";
import { runListenerStopRow, withinResendAllowance } from "./live/strict-listener-stop-row.mjs";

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

test("B22 exception evidence omits raw requests and private navigation details", async () => {
  const result = await runListenerStopRow({
    newPage: async () => ({ goto(url) { throw new Error("navigation failed: " + url); } }),
    read() { throw new Error("unexpected read"); },
  });
  assert.deepEqual(result, { ok: false, evidence: { watcherMode: "503", error: "listener-stop-row-failed",
    watcherBind: "not-started", connections: [], requestCount: 0 } });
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
