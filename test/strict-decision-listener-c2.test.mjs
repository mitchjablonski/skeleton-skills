// #77/C2 offline slices (sts-b1w7): a client that sends no Fetch Metadata, and
// a name whose answers flip mid-session. Loopback only, raw HTTP, a
// fixture-owned in-process resolver stub; no real DNS, browser or network.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDecisionListener, MAC_HEADER, REQUEST_HEADER, TAB_HEADER } from "../lib/strict-decision-listener.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";

const linux = process.platform === "linux";
const lt = (name, fn) => test(name, { skip: !linux && "capture needs Linux" }, fn);
const REQ = "Q".repeat(43);

function realCapture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-listener-c2-"));
  const root = path.join(base, "root"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.js"), "const a = 1;\n// SKEL[1] step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n");
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return JSON.parse(JSON.stringify(captureStrictManifest(fd, [{ path: "a.js", mode: "fenced" }]))); }
  finally { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true }); }
}
const bindingFor = (cap) => ({ protocolVersion: 2, projectId: "example-project", sessionId: "example-session",
  reviewRoundId: "example-round", phase: "scaffold", reviewVersion: cap.shapeVersion, captureVersion: cap.captureVersion,
  approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false });

/**
 * One raw HTTP/1.1 exchange: exactly the given header lines, nothing added,
 * so a missing header is really missing. Returns { status, headers, body }.
 */
function raw(address, port, { method = "GET", target = "/", headers = [], body = "" } = {}) {
  const lines = [`${method} ${target} HTTP/1.1`, ...headers.map(([k, v]) => `${k}: ${v}`), "connection: close"];
  if (body) lines.push(`content-length: ${Buffer.byteLength(body)}`);
  const text = `${lines.join("\r\n")}\r\n\r\n${body}`;
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, address, () => sock.end(text));
    const chunks = [];
    sock.on("data", (d) => chunks.push(d));
    sock.on("error", reject);
    sock.on("close", () => {
      const out = Buffer.concat(chunks).toString("utf8");
      const [head, ...rest] = out.split("\r\n\r\n");
      const [statusLine, ...headerLines] = head.split("\r\n");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(statusLine)?.[1] ?? 0);
      const parsed = Object.fromEntries(headerLines.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
      resolve({ status, headers: parsed, body: rest.join("\r\n\r\n") });
    });
  });
}

async function setup(t, onListenerRequest = null) {
  const cap = realCapture();
  const log = [];
  const l = createDecisionListener({ provider: { read: () => ({ binding: bindingFor(cap), capture: cap }) },
    observe: (e) => { log.push(e); onListenerRequest?.(e); } });
  const { origin } = await l.start();
  t.after(() => l.close());
  const port = Number(new URL(origin).port);
  const host = `127.0.0.1:${port}`;
  const nonceOf = (u) => new URL(u).hash.slice(3);
  const doc = [["host", host], ["sec-fetch-site", "none"], ["sec-fetch-mode", "navigate"], ["sec-fetch-dest", "document"]];
  const api = [["host", host], ["sec-fetch-site", "same-origin"], ["sec-fetch-mode", "cors"], ["sec-fetch-dest", "empty"]];
  const bindWith = (headers, nonce) => raw("127.0.0.1", port, { method: "POST", target: "/api/bind",
    headers: [...headers, ["content-type", "application/json"]], body: JSON.stringify({ nonce }) });
  const viewWith = (headers, tab) => raw("127.0.0.1", port, { target: "/api/view", headers: [...headers, [TAB_HEADER, tab], [REQUEST_HEADER, REQ]] });
  return { l, log, port, host, origin, nonceOf, doc, api, bindWith, viewWith };
}

// (1) An old browser, or any raw client, that sends no Sec-Fetch-* header.
lt("C2: a request without any Fetch Metadata is refused on every route, binds nothing and revokes nothing", async (t) => {
  const s = await setup(t);
  const nonce = s.nonceOf(s.l.mintNavigation());
  const bare = [["host", s.host]]; // exactly what a pre-Fetch-Metadata client sends besides its body headers
  const before = s.log.length;

  const shell = await raw("127.0.0.1", s.port, { headers: bare });
  assert.equal(shell.status, 403, "document");
  assert.doesNotMatch(shell.body, /<script|strict-decision-app/, "neither the shell nor any script is served");
  assert.equal((await raw("127.0.0.1", s.port, { target: "/assets/strict-decision-app.mjs", headers: bare })).status, 403, "asset");
  assert.equal((await raw("127.0.0.1", s.port, { method: "OPTIONS", target: "/api/bind", headers: bare })).status, 403, "preflight");

  // A bind that is otherwise exactly right: exact Origin, JSON, fresh nonce.
  const refusedBind = await s.bindWith([...bare, ["origin", s.origin]], nonce);
  assert.equal(refusedBind.status, 403, "bind");
  assert.doesNotMatch(refusedBind.body, /"tab"|"key"/, "no tab binding or view key is issued");
  for (const e of s.log.slice(before)) assert.equal(e.code, "fetch-metadata", `${e.method} ${e.url}`);

  // The refused bind consumed nothing: the same nonce still binds for a real page.
  const bound = await s.bindWith([...s.api, ["origin", s.origin]], nonce);
  assert.equal(bound.status, 200, "the nonce was not consumed");
  const { tab } = JSON.parse(bound.body);

  // A view read with the live tab but no Fetch Metadata: refused, unauthenticated, and the tab stays live.
  const refusedView = await s.viewWith(bare, tab);
  assert.equal(refusedView.status, 403);
  assert.equal(refusedView.headers[MAC_HEADER], undefined, "no MAC on the refusal");
  assert.equal(s.log.at(-1).code, "fetch-metadata");
  assert.equal((await s.viewWith(s.api, tab)).status, 200, "the live tab was not revoked");
});

lt("C2: a document request with only Sec-Fetch-Site none, missing Mode and Dest, is refused", async (t) => {
  const s = await setup(t);
  for (const headers of [[["host", s.host], ["sec-fetch-site", "none"]],
    [["host", s.host], ["sec-fetch-site", "none"], ["sec-fetch-mode", "navigate"]],
    [["host", s.host], ["sec-fetch-site", "none"], ["sec-fetch-dest", "document"]]]) {
    const r = await raw("127.0.0.1", s.port, { headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(s.log.at(-1).code, "document-site");
  }
  assert.equal((await raw("127.0.0.1", s.port, { headers: s.doc })).status, 200, "control: full document metadata gets the shell");
});

// (2) A name whose answers flip mid-session. The fixture-owned stub stands in
// for the browser's resolver; the client dials what the stub returns and sends
// the name as Host and Origin, as a browser on that name would. The listener
// itself resolves nothing: it compares Host and Origin as strings.
function createFlippingResolver(name, answers) {
  let index = 0;
  const calls = [];
  return {
    calls,
    flip() { index = Math.min(index + 1, answers.length - 1); },
    resolve(query) {
      calls.push(query);
      if (query !== name) throw new Error("unknown name");
      return answers[index];
    },
  };
}

async function sameOriginAttacker(t, port) {
  // Another loopback address on the listener's own port: same scheme, name and
  // port, so a browser would treat both answers as one origin.
  const seen = [];
  const server = net.createServer((sock) => {
    sock.on("data", (d) => { seen.push(d.toString("latin1").split("\r\n")[0]); sock.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nhi"); });
    sock.on("error", () => {});
  });
  try { await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.2", resolve); }); }
  catch (e) { return { skip: e.code }; }
  t.after(() => new Promise((r) => server.close(r)));
  return { seen };
}

lt("C2: a name flipped to the listener mid-session is refused on Host for the document, bind and view; nothing is bound or revoked", async (t) => {
  const s = await setup(t);
  const attacker = await sameOriginAttacker(t, s.port);
  if (attacker.skip) return t.skip(`127.0.0.2:${s.port} unavailable (${attacker.skip})`);
  const NAME = "rebind.test";
  const resolver = createFlippingResolver(NAME, ["127.0.0.2", "127.0.0.1"]);
  const named = [["host", `${NAME}:${s.port}`]];
  const fetchNamed = (opts) => raw(resolver.resolve(NAME), s.port, opts);

  // A live tab, bound through the literal origin.
  const legit = JSON.parse((await s.bindWith([...s.api, ["origin", s.origin]], s.nonceOf(s.l.mintNavigation()))).body).tab;
  const before = s.log.length;

  // First load: the name answers with the other address, which serves the page.
  assert.equal((await fetchNamed({ headers: [...named, ["sec-fetch-site", "none"], ["sec-fetch-mode", "navigate"], ["sec-fetch-dest", "document"]] })).status, 200);
  assert.equal(attacker.seen.length, 1);
  assert.equal(s.log.length, before, "the listener saw nothing before the flip");

  // Mid-session the name flips to the listener. The page's origin is unchanged,
  // so its requests are same-origin to the browser and carry the name.
  resolver.flip();
  const sameOrigin = [...named, ["sec-fetch-site", "same-origin"], ["sec-fetch-mode", "cors"], ["sec-fetch-dest", "empty"]];
  const doc = await fetchNamed({ headers: [...named, ["sec-fetch-site", "none"], ["sec-fetch-mode", "navigate"], ["sec-fetch-dest", "document"]] });
  // The view and state reads carry the live tab, as if the name's page had obtained it.
  const view = await fetchNamed({ target: "/api/view", headers: [...sameOrigin, [TAB_HEADER, legit], [REQUEST_HEADER, REQ]] });
  const state = await fetchNamed({ target: "/api/state", headers: [...sameOrigin, [TAB_HEADER, legit], [REQUEST_HEADER, REQ]] });
  assert.equal((await s.viewWith(s.api, legit)).status, 200, "the live tab still reads through the literal origin");
  const pending = s.nonceOf(s.l.mintNavigation()); // a fresh, unconsumed nonce (this revokes the earlier tab)
  const bind = await fetchNamed({ method: "POST", target: "/api/bind", headers: [...sameOrigin, ["origin", `http://${NAME}:${s.port}`], ["content-type", "application/json"]],
    body: JSON.stringify({ nonce: pending }) });
  for (const [what, r] of [["document", doc], ["bind", bind], ["view", view], ["state", state]]) {
    assert.equal(r.status, 421, what);
    assert.equal(r.headers[MAC_HEADER], undefined, `${what}: no MAC`);
    assert.doesNotMatch(r.body, /"tab"|"key"|<script/, `${what}: nothing usable`);
  }
  assert.equal(attacker.seen.length, 1, "after the flip every request reached the listener");
  const after = s.log.slice(before).filter((e) => e.status !== 200); // drop the literal-origin control read
  assert.equal(after.length, 4);
  for (const e of after) assert.equal(e.code, "host", `${e.method} ${e.url}`);
  assert.deepEqual(resolver.calls, [NAME, NAME, NAME, NAME, NAME]);

  // The refused bind consumed nothing: the pending nonce still binds through the literal origin.
  const bound = await s.bindWith([...s.api, ["origin", s.origin]], pending);
  assert.equal(bound.status, 200, "the nonce survived the flipped bind");
  assert.equal((await s.viewWith(s.api, JSON.parse(bound.body).tab)).status, 200, "and its tab reads the view");
});

lt("C2: a name that answers loopback first and then flips away never gets served", async (t) => {
  const s = await setup(t);
  const attacker = await sameOriginAttacker(t, s.port);
  if (attacker.skip) return t.skip(`127.0.0.2:${s.port} unavailable (${attacker.skip})`);
  const NAME = "rebind.test";
  const resolver = createFlippingResolver(NAME, ["127.0.0.1", "127.0.0.2"]);
  const nonce = s.nonceOf(s.l.mintNavigation());
  const docHeaders = [["host", `${NAME}:${s.port}`], ["sec-fetch-site", "none"], ["sec-fetch-mode", "navigate"], ["sec-fetch-dest", "document"]];
  const first = await raw(resolver.resolve(NAME), s.port, { headers: docHeaders });
  assert.equal(first.status, 421, "the first load on the name is refused");
  assert.doesNotMatch(first.body, /strict-decision-app/);
  resolver.flip();
  assert.equal((await raw(resolver.resolve(NAME), s.port, { headers: docHeaders })).status, 200, "the other address answers after the flip");
  assert.deepEqual(s.log.map((e) => e.code), ["host"], "the listener served nothing to the name");
  assert.equal((await s.bindWith([...s.api, ["origin", s.origin]], nonce)).status, 200, "the nonce is still unconsumed");
});

lt("C2: a client that dials the literal address but carries the name as Origin cannot bind", async (t) => {
  const s = await setup(t);
  const nonce = s.nonceOf(s.l.mintNavigation());
  for (const origin of [`http://rebind.test:${s.port}`, `http://localhost:${s.port}`, `http://127.0.0.2:${s.port}`, "null"]) {
    const r = await s.bindWith([...s.api, ["origin", origin]], nonce);
    assert.equal(r.status, 403, origin);
    assert.equal(s.log.at(-1).code, "origin", origin);
  }
  assert.equal((await s.bindWith([...s.api, ["origin", s.origin]], nonce)).status, 200, "control: the exact origin binds the same nonce");
});
