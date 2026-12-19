// Offline disposable fixture only: no launcher, trust enrollment or production wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { createSecretKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { MAX_EVIDENCE_EXCHANGE_MS, createEvidenceHost, createEvidenceSigner } from "../lib/strict-evidence-signer.mjs";
import { EVIDENCE_REASONS, MAX_EVIDENCE_AGE_MS, MAX_EVIDENCE_LIFETIME_MS, associateLiveEvidence, classifyEvidence, refusePrivileged } from "../lib/strict-status.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const FORMAT = "skel/strict-runtime-evidence/v1";
const context = () => ({ privateKey, projectId: "project", sessionId: "session", launchGeneration: "ab".repeat(32) });
const request = (changes = {}) => ({ kind: "active", challenge: "cd".repeat(32),
  observedAt: "2026-12-15T12:00:00.000Z", expiresAt: "2026-12-15T12:01:00.000Z",
  enforcementProfile: "fixture-linux", revision: 0, ...changes });
const negative = kind => ({ kind, challenge: "cd".repeat(32),
  observedAt: "2026-12-15T12:00:00.000Z", expiresAt: "2026-12-15T12:01:00.000Z" });
const decode = envelope => JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));

// Only a test double for the independently reviewed wire verifier. Check the
// signature here, but deliberately leave the host-state checks to the host.
function signedPayload(envelope, pins) {
  const bytes = Buffer.from(envelope.payload, "base64");
  const message = Buffer.concat([Buffer.from(FORMAT + "\0"), bytes]);
  assert.equal(verify(null, message, pins.publicKey, Buffer.from(envelope.signature, "base64")), true);
  return decode(envelope);
}
const hostOptions = () => ({ projectId: "project", sessionId: "session", verifyRuntimeEvidence: signedPayload });
const pinnedHost = options => {
  const host = createEvidenceHost(options);
  host.pinPublicKey(publicKey);
  return host;
};
const signerFor = host => createEvidenceSigner({ ...context(), launchGeneration: host.launchGeneration });
// The wall times are arbitrary on purpose: the host must not compare them with any clock.
const response = (signer, { challenge }, kind = "unsupported", lifetime = 30000, observed = Date.UTC(2001, 0)) => signer.sign({
  kind, challenge, observedAt: new Date(observed).toISOString(), expiresAt: new Date(observed + lifetime).toISOString(),
  ...(kind === "active" && { enforcementProfile: "fixture-linux", revision: 0 }),
});
const steadyClock = t => {
  const clock = { reading: 1000 };
  t.mock.method(performance, "now", () => { if (clock.reading === "throw") throw Error("no clock"); return clock.reading; });
  return clock;
};
const CONTEXT = { projectId: "project", sessionId: "session", requested: true, supportedProfiles: ["fixture-linux"] };

test("host pins one generation, spends challenges on failure and only advances the accepted floor", () => {
  const calls = [];
  const host = pinnedHost({ ...hostOptions(), verifyRuntimeEvidence(envelope, pins) {
    calls.push(pins);
    assert.ok(Object.isFrozen(pins));
    assert.throws(() => host.issue());
    assert.throws(() => host.accept(envelope));
    return signedPayload(envelope, pins);
  } });
  const signer = signerFor(host);
  assert.match(host.launchGeneration, /^[0-9a-f]{64}$/);
  assert.throws(() => host.accept({}));
  const first = host.issue();
  assert.ok(Object.isFrozen(first));
  const good = response(signer, first);
  const accepted = host.accept(good);
  assert.ok(Object.isFrozen(accepted));
  assert.equal(accepted.sequence, 1);
  assert.deepEqual(calls[0], { publicKey, projectId: "project", sessionId: "session",
    launchGeneration: host.launchGeneration, ...first, floor: 0 });
  assert.deepEqual(Object.keys(first), ["challenge"], "the steady reading stays in the host");
  assert.throws(() => host.accept(good));
  const lost = response(signer, host.issue());
  const replacement = host.issue();
  assert.notEqual(replacement.challenge, first.challenge);
  assert.throws(() => host.accept(lost));
  assert.throws(() => host.accept(response(signer, replacement)));
  const fresh = response(signer, host.issue());
  assert.throws(() => host.accept({ ...fresh, signature: good.signature }));
  assert.throws(() => host.accept(fresh));
  // Simulate losing the signer counter, while keeping the original generation.
  assert.throws(() => host.accept(response(signerFor(host), host.issue())));
  assert.equal(host.accept(response(signer, host.issue())).sequence, 5);
  assert.equal(host.accept(response(signer, host.issue(), "ended")).kind, "ended");
  assert.deepEqual(calls.map(p => p.floor), [0, 1, 1, 1, 1, 5]);
  assert.throws(() => host.issue());
  assert.throws(() => host.accept(good));
});

test("the host mints its generation first, then pins one public key exactly once", () => {
  const host = createEvidenceHost(hostOptions()), signer = signerFor(host);
  assert.throws(() => host.issue(), TypeError);
  assert.throws(() => host.accept({}), TypeError);
  for (const key of [undefined, null, privateKey, createSecretKey(Buffer.alloc(32)), generateKeyPairSync("x25519").publicKey,
    publicKey.export({ type: "spki", format: "pem" }), new Proxy(publicKey, {})]) assert.throws(() => host.pinPublicKey(key), TypeError);
  assert.throws(() => host.issue(), TypeError, "a refused key pins nothing");
  host.pinPublicKey(publicKey);
  for (const key of [publicKey, generateKeyPairSync("ed25519").publicKey]) assert.throws(() => host.pinPublicKey(key), TypeError);
  assert.equal(host.accept(response(signer, host.issue())).sequence, 1, "the first key stays pinned");
  const closed = createEvidenceHost(hostOptions());
  closed.close();
  assert.throws(() => closed.pinPublicKey(publicKey), TypeError);
});

test("restarting a host cannot reuse its predecessor's generation or outstanding challenge", () => {
  const old = pinnedHost(hostOptions()), fresh = pinnedHost(hostOptions());
  const signer = signerFor(old), late = response(signer, old.issue());
  old.close();
  assert.throws(() => old.accept(late));
  assert.throws(() => old.issue());
  assert.notEqual(old.launchGeneration, fresh.launchGeneration);
  assert.throws(() => fresh.accept(response(signer, fresh.issue(), "ended")));
  for (const field of ["projectId", "sessionId"]) {
    const other = createEvidenceSigner({ ...context(), launchGeneration: fresh.launchGeneration, [field]: "elsewhere" });
    assert.throws(() => fresh.accept(response(other, fresh.issue())));
  }
  assert.equal(fresh.accept(response(signerFor(fresh), fresh.issue())).sequence, 1);
  for (const extra of [{ floor: 0 }, { launchGeneration: old.launchGeneration }, { publicKey },
    { verifyRuntimeEvidence: null }, { projectId: "" }]) {
    assert.throws(() => createEvidenceHost({ ...hostOptions(), ...extra }));
  }
});

test("a missing, non-finite or backward steady reading closes the host wherever it is read", t => {
  const clock = steadyClock(t);
  for (const bad of ["throw", undefined, null, NaN, Infinity, "2000", 999]) for (const where of ["issue", "accept", "verify", "held"]) {
    clock.reading = 1000;
    let during = 1000;
    const host = pinnedHost({ ...hostOptions(), verifyRuntimeEvidence(...args) { clock.reading = during; return signedPayload(...args); } });
    const signer = signerFor(host), envelope = response(signer, host.issue(), "active"), label = `${bad} at ${where}`;
    if (where === "held") {
      const held = host.accept(envelope);
      clock.reading = bad;
      assert.equal(classifyEvidence(held, CONTEXT).reason, "evidence-stale", label);
    } else {
      if (where === "verify") during = bad; else clock.reading = bad;
      assert.throws(() => (where === "issue" ? host.issue() : host.accept(envelope)), TypeError, label);
    }
    clock.reading = during = 1001;
    assert.throws(() => host.issue(), TypeError, `${label}: a good reading later doesn't reopen it`);
  }
});

test("a reply is refused at the exchange deadline, counting the time spent verifying", t => {
  const clock = steadyClock(t);
  for (const [options, limit] of [[{}, MAX_EVIDENCE_EXCHANGE_MS], [{ exchangeMs: 50 }, 50]]) for (const [waited, verifying, ok] of
    [[limit - 1, 0, true], [0, limit - 1, true], [limit, 0, false], [0, limit, false], [limit - 1, 1, false]]) {
    let called = 0;
    const host = pinnedHost({ ...hostOptions(), ...options, verifyRuntimeEvidence(...args) { called++; clock.reading += verifying; return signedPayload(...args); } });
    const signer = signerFor(host), envelope = response(signer, host.issue()), label = `${waited} + ${verifying} of ${limit}`;
    clock.reading += waited;
    if (ok) assert.equal(host.accept(envelope).sequence, 1, label);
    else {
      assert.throws(() => host.accept(envelope), TypeError, label);
      assert.throws(() => host.accept(envelope), TypeError, `${label}: the challenge is spent`);
      assert.equal(called, waited < limit ? 1 : 0, label);
    }
  }
  for (const key of ["exchangeMs", "maxAgeMs"]) for (const bad of [0, -1, 1.5, NaN, Infinity, "50", null, undefined, (key === "maxAgeMs" ? MAX_EVIDENCE_AGE_MS : MAX_EVIDENCE_EXCHANGE_MS) + 1])
    assert.throws(() => createEvidenceHost({ ...hostOptions(), [key]: bad }), TypeError, `${key} ${bad} can't loosen the limit`);
  assert.throws(() => createEvidenceHost({ ...hostOptions(), now: () => 0 }), TypeError, "no clock option");
});

test("a held result ages from issuance, at the earliest of the signed lifetime and either age cap", t => {
  const clock = steadyClock(t), wall = t.mock.method(Date, "now", () => 0);
  for (const [lifetime, options, context, limit] of [[5000, {}, {}, 5000], [MAX_EVIDENCE_LIFETIME_MS, {}, {}, MAX_EVIDENCE_AGE_MS],
    [60000, { maxAgeMs: 2500 }, {}, 2500], [60000, {}, { maxAgeMs: 1500 }, 1500]]) {
    const host = pinnedHost({ ...hostOptions(), ...options }), signer = signerFor(host);
    const envelope = response(signer, host.issue(), "active", lifetime), issued = clock.reading;
    clock.reading += 1000; // Spent on the exchange, so it counts.
    const held = host.accept(envelope), read = () => classifyEvidence(held, { ...CONTEXT, ...context }), status = read();
    assert.deepEqual([status.state, status.evidence.validForMs, Object.hasOwn(status.evidence, "expiresAt")], ["active", limit - 1000, false]);
    assert.ok(status.summary.endsWith(`valid for at most ${Math.ceil((limit - 1000) / 1000)} more seconds.`), status.summary);
    clock.reading = issued + limit - 1;
    // Wall-clock jumps, in the clock or in what the caller passes, change nothing.
    for (const now of [0, Date.UTC(2100, 0)]) {
      wall.mock.mockImplementation(() => now);
      assert.equal(read().state, "active");
      assert.equal(refusePrivileged(status, "approve"), null);
      assert.equal(refusePrivileged(status, "approve", now), null);
    }
    clock.reading++;
    assert.equal(read().reason, "evidence-stale", `${limit}`);
    assert.match(refusePrivileged(status, "approve", 0), /has expired/, "the held status agrees");
  }
});

test("the host vouches only for its latest accepted result, and a copy gets the conservative rules", () => {
  const good = (host, signer) => host.accept(response(signer, host.issue(), "active"));
  const ends = {
    "a newer result": (host, signer) => host.accept(response(signer, host.issue())),
    "a refused reply": (host) => { host.issue(); assert.throws(() => host.accept({})); },
    "an unrequested reply": (host) => assert.throws(() => host.accept({})),
    "an accepted ended": (host, signer) => host.accept(response(signer, host.issue(), "ended")),
    "a closed host": (host) => host.close(),
  };
  for (const [name, end] of Object.entries(ends)) {
    const host = pinnedHost(hostOptions()), signer = signerFor(host), held = good(host, signer), status = classifyEvidence(held, CONTEXT);
    assert.equal(status.state, "active");
    assert.equal(classifyEvidence({ ...held }, CONTEXT).reason, "evidence-stale", "a copy is judged by the wall clock");
    assert.match(refusePrivileged({ ...status, evidence: { ...status.evidence } }, "approve"), /has expired/, "a copied status");
    end(host, signer);
    const next = pinnedHost(hostOptions());
    good(next, signerFor(next)); // A new generation doesn't revive the old result.
    assert.equal(classifyEvidence(held, CONTEXT).reason, "evidence-stale", name);
    assert.match(refusePrivileged(status, "approve"), /has expired/, name);
    assert.throws(() => associateLiveEvidence(held, () => 0, 1000), TypeError, "an association can't be replaced");
  }
  assert.throws(() => associateLiveEvidence({}, () => 0, 1000), TypeError, "not frozen");
});

test("host rejects invalid verifier results and mid-check closure", () => {
  const host = pinnedHost({ ...hostOptions(), verifyRuntimeEvidence: value => value });
  const invalidKind = { kind: "other", projectId: "project", sessionId: "session", sequence: 1,
    launchGeneration: host.launchGeneration, challenge: host.issue().challenge };
  assert.throws(() => host.accept(invalidKind));
  for (const bad of [null, Promise.resolve(), { sequence: NaN }]) {
    host.issue();
    assert.throws(() => host.accept(bad));
    assert.throws(() => host.accept(bad));
  }
  const closing = pinnedHost({ ...hostOptions(), verifyRuntimeEvidence(envelope, pins) {
    closing.close();
    return signedPayload(envelope, pins);
  } });
  assert.throws(() => closing.accept(response(signerFor(closing), closing.issue())));
  assert.throws(() => closing.issue());
});

test("signs exact canonical UTF-8 payload bytes under a single-NUL Ed25519 domain", () => {
  const signer = createEvidenceSigner(context());
  assert.ok(Object.isFrozen(signer));
  const envelope = signer.sign(request());
  assert.ok(Object.isFrozen(envelope));
  assert.deepEqual(Object.keys(envelope).sort(), ["payload", "signature"]);
  const expected = '{"challenge":"' + "cd".repeat(32) + '","enforcementProfile":"fixture-linux",' +
    '"expiresAt":"2026-12-15T12:01:00.000Z","format":"skel/strict-runtime-evidence/v1",' +
    '"kind":"active","launchGeneration":"' + "ab".repeat(32) + '","observedAt":"2026-12-15T12:00:00.000Z",' +
    '"projectId":"project","revision":0,"sequence":1,"sessionId":"session"}';
  const bytes = Buffer.from(envelope.payload, "base64");
  assert.equal(bytes.toString("utf8"), expected);
  assert.equal(envelope.payload, Buffer.from(expected, "utf8").toString("base64"));
  const message = Buffer.from(`${FORMAT}\0${expected}`, "utf8");
  const signature = Buffer.from(envelope.signature, "base64");
  assert.equal(signature.length, 64);
  assert.equal(envelope.signature, signature.toString("base64"));
  assert.match(envelope.signature, /==$/);
  assert.equal(verify(null, message, publicKey, signature), true);
  assert.equal(envelope.signature, sign(null, message, privateKey).toString("base64"));
  for (const bad of [bytes, Buffer.from(`${FORMAT}${expected}`), Buffer.from(`${FORMAT}\0\0${expected}`),
    Buffer.from(`${FORMAT}\0${expected.replace('"revision":0', '"revision":1')}`)]) {
    assert.equal(verify(null, bad, publicKey, signature), false);
  }
});

test("sequences all kinds, snapshots context, and ends permanently after a successful ended signature", () => {
  const options = context();
  const signer = createEvidenceSigner(options);
  options.projectId = "changed";
  assert.equal(decode(signer.sign(request())).projectId, "project");
  assert.throws(() => signer.sign(request({ revision: -1 })), TypeError);
  let sequence = 1;
  for (const reason of EVIDENCE_REASONS) {
    const value = decode(signer.sign({ ...negative("unverified"), reason }));
    assert.equal(value.sequence, ++sequence);
    assert.equal(value.reason, reason);
    assert.equal(Object.hasOwn(value, "revision"), false);
    assert.equal(Object.hasOwn(value, "enforcementProfile"), false);
  }
  assert.equal(decode(signer.sign(negative("unsupported"))).sequence, ++sequence);
  assert.throws(() => signer.sign({ ...negative("ended"), reason: "launcher-absent" }), TypeError);
  const ended = decode(signer.sign(negative("ended")));
  assert.equal(ended.sequence, ++sequence);
  assert.equal(ended.kind, "ended");
  assert.equal(Object.hasOwn(ended, "reason"), false);
  assert.throws(() => signer.sign(request()), TypeError);
  assert.throws(() => signer.sign(negative("ended")), TypeError);
  assert.equal(decode(createEvidenceSigner(context()).sign(request())).sequence, 1);
});

test("constructor requires an Ed25519 private KeyObject and exact plain own data", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey;
  for (const key of [null, {}, publicKey, rsa, createSecretKey(Buffer.alloc(32)),
    privateKey.export({ type: "pkcs8", format: "pem" }), new Proxy(privateKey, {})]) {
    assert.throws(() => createEvidenceSigner({ ...context(), privateKey: key }), TypeError);
  }
  for (const input of [undefined, null, [], new Date(), Object.create(context()),
    { ...context(), extra: true }, new Proxy(context(), {})]) {
    assert.throws(() => createEvidenceSigner(input), TypeError);
  }
  const getter = { ...context() };
  Object.defineProperty(getter, "projectId", { enumerable: true, get() { assert.fail("getter executed"); } });
  assert.throws(() => createEvidenceSigner(getter), TypeError);
  for (const key of Object.keys(context())) {
    const missing = context(); delete missing[key];
    assert.throws(() => createEvidenceSigner(missing), TypeError);
  }
  assert.ok(createEvidenceSigner(Object.assign(Object.create(null), context())));
});

test("plain own input rejects inherited, hidden, symbolic, accessor and unexpected fields without consuming sequence", () => {
  const signer = createEvidenceSigner(context());
  const hidden = Object.defineProperty(request(), "extra", { value: 1 });
  const symbol = { ...request(), [Symbol("extra")]: 1 };
  const getter = request();
  Object.defineProperty(getter, "kind", { enumerable: true, get() { assert.fail("getter executed"); } });
  const proxy = new Proxy(request(), { ownKeys() { assert.fail("proxy trap executed"); } });
  for (const input of [null, undefined, [], new Date(), Object.create(request()), hidden, symbol, getter, proxy,
    request({ sequence: 3 }), request({ projectId: "other" }), request({ reason: "launcher-absent" }),
    { ...negative("unsupported"), revision: 0 }, { ...negative("ended"), enforcementProfile: "fixture" },
    { ...negative("unverified"), reason: "unknown" }, negative("unverified"), negative("other")]) {
    assert.throws(() => signer.sign(input), TypeError);
  }
  for (const key of Object.keys(request())) {
    const missing = request(); delete missing[key];
    assert.throws(() => signer.sign(missing), TypeError);
  }
  assert.equal(decode(signer.sign(Object.assign(Object.create(null), request()))).sequence, 1);
});

test("validates string bytes, lower hex, canonical dates, lifetime and safe revision", () => {
  for (const value of ["", " \t", "x\ny", "x\u007fy", "x\u0085y", "\ud800", "\udfff", "x".repeat(257), "é".repeat(129), 1, {}, null]) {
    for (const key of ["projectId", "sessionId"]) {
      assert.throws(() => createEvidenceSigner({ ...context(), [key]: value }), TypeError);
    }
    assert.throws(() => createEvidenceSigner(context()).sign(request({ enforcementProfile: value })), TypeError);
  }
  for (const value of ["", "AB".repeat(32), "ab".repeat(31), "ab".repeat(32) + "\n", "g".repeat(64), Buffer.alloc(32), null]) {
    assert.throws(() => createEvidenceSigner({ ...context(), launchGeneration: value }), TypeError);
    assert.throws(() => createEvidenceSigner(context()).sign(request({ challenge: value })), TypeError);
  }
  for (const value of ["2026-12-15T12:00:00Z", "2026-12-15T12:00:00.000+00:00", "2026-02-30T12:00:00.000Z",
    "2026-12-15T24:00:00.000Z", "+010000-01-01T00:00:00.000Z", "bad", 0, null]) {
    for (const key of ["observedAt", "expiresAt"]) {
      assert.throws(() => createEvidenceSigner(context()).sign(request({ [key]: value })), TypeError);
    }
  }
  for (const delta of [-1, 0, MAX_EVIDENCE_LIFETIME_MS + 1]) {
    const expiresAt = new Date(Date.parse(request().observedAt) + delta).toISOString();
    assert.throws(() => createEvidenceSigner(context()).sign(request({ expiresAt })), TypeError);
  }
  for (const revision of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "0", null]) {
    assert.throws(() => createEvidenceSigner(context()).sign(request({ revision })), TypeError);
  }
  const signer = createEvidenceSigner({ ...context(), projectId: "é".repeat(128), sessionId: "😀".repeat(64) });
  const envelope = signer.sign(request({ enforcementProfile: "é".repeat(128), revision: Number.MAX_SAFE_INTEGER,
    expiresAt: new Date(Date.parse(request().observedAt) + MAX_EVIDENCE_LIFETIME_MS).toISOString() }));
  assert.ok(Buffer.from(envelope.payload, "base64").length <= 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= 8192);
  assert.equal(verify(null, Buffer.concat([Buffer.from(`${FORMAT}\0`), Buffer.from(envelope.payload, "base64")]),
    publicKey, Buffer.from(envelope.signature, "base64")), true);
});
