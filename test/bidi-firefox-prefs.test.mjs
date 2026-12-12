// Offline check of the fresh-profile prefs the Firefox live harnesses write
// (#79/C14): B22r's Firefox resend allowance depends on the pinned
// network.http.request.max-attempts. The stop row's own offline tests are in
// test/strict-listener-stop-row.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { firefoxUserJs } from "./live/bidi-firefox.mjs";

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
