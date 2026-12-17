// #78 C10/C16: vectors for lib/strict-evidence-verifier.mjs, written from the
// wire format agreed on #76 (7757209025, 7757258022) and not from the signer
// (sts-psa3). Keys are disposable, and the encoder below is deliberately its
// own; only the round trip uses the signer. Nothing here is wired into the CLI;
// strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { KeyObject, generateKeyPairSync, sign } from "node:crypto";
import { EVIDENCE_ERROR_CODES, verifyRuntimeEvidence } from "../lib/strict-evidence-verifier.mjs";
import { createEvidenceHost, createEvidenceSigner } from "../lib/strict-evidence-signer.mjs";
import { EVIDENCE_REASONS, classifyEvidence, projectStrictStatus, strictStatus } from "../lib/strict-status.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const DOMAIN = "skel/strict-runtime-evidence/v1\0";
const NOW = Date.parse("2026-12-16T12:00:00.000Z"), MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const GEN = "a1".repeat(32), OLD_GEN = "b2".repeat(32), CHALLENGE = "c3".repeat(32), OLD_CHALLENGE = "d4".repeat(32);
const WANT = { publicKey, projectId: "project-1", sessionId: "session-1", launchGeneration: GEN, challenge: CHALLENGE, issuedAt: NOW - 2_000, floor: 6, now: NOW };
const COMMON = { format: "skel/strict-runtime-evidence/v1", projectId: "project-1", sessionId: "session-1", launchGeneration: GEN, sequence: 7, challenge: CHALLENGE, observedAt: iso(NOW - 1_000), expiresAt: iso(NOW + 30_000) };
const ACTIVE = { ...COMMON, kind: "active", enforcementProfile: "fixture-profile", revision: 0 };
const KINDS = { active: ACTIVE, unverified: { ...COMMON, kind: "unverified", reason: "state-diverged" }, ended: { ...COMMON, kind: "ended" }, unsupported: { ...COMMON, kind: "unsupported" } };

/** Flat objects only: sorted keys, no whitespace. */
const encode = (o) => `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`).join(",")}}`;
const sealBytes = (bytes, { key = privateKey, domain = DOMAIN } = {}) =>
  ({ payload: Buffer.from(bytes).toString("base64"), signature: sign(null, Buffer.concat([Buffer.from(domain), Buffer.from(bytes)]), key).toString("base64") });
const seal = (payload, how) => sealBytes(encode(payload), how);
const refuses = (envelope, want, code, label) => {
  let error;
  try { verifyRuntimeEvidence(envelope, want); } catch (e) { error = e; }
  assert.ok(error, `${label}: accepted`);
  assert.equal(error.code, code, label);
  assert.ok(EVIDENCE_ERROR_CODES.includes(code), label);
  assert.equal(error.message, `strict evidence refused: ${code}`, label);
  assert.equal(error.cause, undefined, label);
};
/** A payload change must be refused whatever the kind. */
const everyKind = (change, want, code, label) => {
  for (const [kind, payload] of Object.entries(KINDS)) refuses(seal({ ...payload, ...change }), { ...WANT, ...want }, code, `${label} (${kind})`);
};

test("a valid record of each kind verifies, frozen and unchanged", () => {
  for (const [kind, payload] of Object.entries(KINDS)) {
    const out = verifyRuntimeEvidence(seal(payload), WANT);
    assert.deepEqual({ ...out }, payload, kind);
    assert.ok(Object.isFrozen(out), kind);
  }
  for (const reason of EVIDENCE_REASONS) assert.equal(verifyRuntimeEvidence(seal({ ...KINDS.unverified, reason }), WANT).reason, reason);
  assert.equal(verifyRuntimeEvidence(Object.assign(Object.create(null), seal(ACTIVE)), WANT).kind, "active", "null prototype");
  assert.equal(verifyRuntimeEvidence(seal({ ...ACTIVE, sequence: 1 }), { ...WANT, floor: 0 }).sequence, 1, "first of a generation");
});

test("forged, altered, other-key and other-domain signatures are refused before parsing", () => {
  const good = seal(ACTIVE);
  const bits = (text, i) => { const b = Buffer.from(text, "base64"); b[i] ^= 1; return b.toString("base64"); };
  // Ed25519 malleability: S + L is the same scalar, and must not verify.
  const L = 2n ** 252n + 27742317777372353535851937790883648493n, sig = Buffer.from(good.signature, "base64");
  const s = BigInt(`0x${Buffer.from(sig.subarray(32)).reverse().toString("hex")}`) + L;
  const malleated = Buffer.concat([sig.subarray(0, 32), Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse()]).toString("base64");
  const cases = {
    "another key": seal(ACTIVE, { key: other.privateKey }),
    "no domain": seal(ACTIVE, { domain: "" }),
    "domain without NUL": seal(ACTIVE, { domain: DOMAIN.slice(0, -1) }),
    "other version": seal(ACTIVE, { domain: "skel/strict-runtime-evidence/v2\0" }),
    "flipped payload": { ...good, payload: bits(good.payload, 5) },
    "flipped signature": { ...good, signature: bits(good.signature, 0) },
    "zero signature": { ...good, signature: Buffer.alloc(64).toString("base64") },
    "malleated signature": { ...good, signature: malleated },
    "ended relabelled active": { ...seal(KINDS.ended), payload: good.payload },
    "unparseable and unsigned": { ...sealBytes("not json"), signature: good.signature },
  };
  for (const [name, envelope] of Object.entries(cases)) refuses(envelope, WANT, "signature-invalid", name);
});

test("generation, project, session and challenge mismatches refuse for every kind", () => {
  everyKind({ launchGeneration: OLD_GEN }, {}, "generation-mismatch", "old generation");
  everyKind({ projectId: "project-2" }, {}, "project-mismatch", "other project");
  everyKind({ sessionId: "session-2" }, {}, "session-mismatch", "other session");
  everyKind({ challenge: OLD_CHALLENGE }, {}, "challenge-mismatch", "replayed challenge");
});

test("the sequence must be above the caller's floor, which the verifier never advances", () => {
  everyKind({ sequence: 6 }, {}, "sequence-replayed", "at the floor");
  everyKind({ sequence: 5 }, {}, "sequence-replayed", "below the floor");
  const envelope = seal(ACTIVE), want = Object.freeze({ ...WANT });
  // Stateless: the same record passes again until the host raises the floor.
  for (let i = 0; i < 2; i++) assert.equal(verifyRuntimeEvidence(envelope, want).sequence, 7);
  assert.equal(want.floor, 6);
  refuses(envelope, { ...WANT, floor: 7 }, "sequence-replayed", "host advanced the floor");
});

test("times: expiry, lifetime, future and before-challenge limits, at and just past each", () => {
  const ok = (change, want) => assert.ok(verifyRuntimeEvidence(seal({ ...ACTIVE, ...change }), { ...WANT, ...want }));
  ok({ expiresAt: iso(NOW + 1) });
  everyKind({ expiresAt: iso(NOW) }, {}, "evidence-expired", "expires now");
  everyKind({ expiresAt: iso(NOW - 1) }, {}, "evidence-expired", "expired");
  ok({ observedAt: iso(NOW) });
  everyKind({ observedAt: iso(NOW + 1) }, {}, "time-invalid", "observed in the future");
  ok({ observedAt: iso(WANT.issuedAt) });
  everyKind({ observedAt: iso(NOW - 2_001) }, {}, "observed-before-challenge", "observed before the challenge");
  ok({ expiresAt: iso(NOW - 1_000 + 10 * MIN) });
  everyKind({ expiresAt: iso(NOW - 999 + 10 * MIN) }, {}, "time-invalid", "lifetime over 10 minutes");
  everyKind({ expiresAt: COMMON.observedAt }, {}, "time-invalid", "no lifetime");
  for (const bad of ["2026-12-16T11:59:59Z", "2026-12-16T11:59:59.000+00:00", "2026-02-30T12:00:00.000Z", "tomorrow", "", NOW, null])
    for (const key of ["observedAt", "expiresAt"]) everyKind({ [key]: bad }, {}, "time-invalid", `${key} ${bad}`);
});

test("a validly signed payload with the wrong keys or values is refused", () => {
  const bad = (payload, label) => refuses(seal(payload), WANT, "payload-invalid", label);
  for (const [kind, payload] of Object.entries(KINDS)) {
    for (const key of Object.keys(payload)) { const { [key]: _, ...rest } = payload; bad(rest, `${kind} without ${key}`); bad({ ...rest, extra: 1 }, `${kind} with ${key} swapped for another key`); }
    for (const key of ["extra", "__proto__", "requested", "alg"]) refuses(sealBytes(encode({ ...payload, zz: 1 }).replace('"zz"', `"${key}"`)), WANT, "payload-invalid", `${kind} with ${key}`);
    for (const kind2 of ["Active", "toString", "", null, ["active"]]) bad({ ...payload, kind: kind2 }, `${kind} as ${kind2}`);
  }
  for (const kind of ["ended", "unsupported", "unverified"]) bad({ ...ACTIVE, kind }, `active keys as ${kind}`);
  bad({ ...KINDS.ended, kind: "active" }, "ended keys as active");
  bad({ ...KINDS.unverified, reason: "evidence-mismatch" }, "a reason only the status module gives");
  bad({ ...ACTIVE, format: "skel/strict-runtime-evidence/v2" }, "format");
  for (const sequence of [0, -1, 7.5, "7", 2 ** 53, null]) bad({ ...ACTIVE, sequence }, `sequence ${sequence}`);
  for (const revision of [-1, 0.5, "0", 2 ** 53, null]) bad({ ...ACTIVE, revision }, `revision ${revision}`);
  for (const key of ["launchGeneration", "challenge"])
    for (const v of [GEN.toUpperCase(), GEN.slice(2), `${GEN}a1`, `${GEN}\n`, 7]) bad({ ...ACTIVE, [key]: v }, `${key} ${v}`);
  for (const key of ["projectId", "sessionId", "enforcementProfile"])
    for (const v of ["", "  ", "a\nb", "a\u0000", "a\u007f", "a\u0085", "\ud800", "x".repeat(257), "é".repeat(129), 7, null]) bad({ ...ACTIVE, [key]: v }, `${key} ${JSON.stringify(v)}`);
  assert.ok(verifyRuntimeEvidence(seal({ ...ACTIVE, enforcementProfile: "é".repeat(128) }), WANT), "exactly 256 UTF-8 bytes");
});

test("non-canonical JSON is refused even when validly signed", () => {
  const text = encode(ACTIVE);
  const cases = {
    whitespace: text.replace(",", ", "), "trailing newline": `${text}\n`, BOM: `﻿${text}`,
    "key order": JSON.stringify(ACTIVE), "duplicate key": text.replace('"kind":"active"', '"kind":"ended","kind":"active"'),
    "repeated equal key": text.replace('"revision":0', '"revision":0,"revision":0'), "escaped character": text.replace("project-1", "\\u0070roject-1"),
    "1.0 form": text.replace('"sequence":7', '"sequence":7.0'), "negative zero": text.replace('"revision":0', '"revision":-0'),
    array: `[${text}]`, null: "null", string: '"active"', "not JSON": "{",
  };
  for (const [name, bytes] of Object.entries(cases)) { assert.notEqual(bytes, text, name); refuses(sealBytes(bytes), WANT, "payload-invalid", name); }
  refuses(sealBytes(Buffer.concat([Buffer.from(text.slice(0, -1)), Buffer.from([0xff]), Buffer.from("}")])), WANT, "payload-invalid", "invalid UTF-8");
});

test("envelope shape, base64 and size limits", () => {
  const good = seal(ACTIVE), bad = (envelope, label, code = "envelope-invalid") => refuses(envelope, WANT, code, label);
  const trap = new Proxy({}, { getPrototypeOf() { throw new Error("leak-me"); } });
  const getter = { payload: good.payload, get signature() { return good.signature; } };
  for (const [name, e] of Object.entries({ null: null, undefined: undefined, string: JSON.stringify(good), array: [good.payload, good.signature], trap, getter, "other prototype": Object.assign(Object.create({}), good),
    "missing signature": { payload: good.payload }, "extra key": { ...good, alg: "none" }, "symbol key": { ...good, [Symbol("x")]: 1 },
    inherited: Object.create(good), "inherited signature": Object.assign(Object.create({ signature: good.signature }), { payload: good.payload, x: 1 }), "bytes payload": { ...good, payload: Buffer.from(good.payload) } })) bad(e, name);
  const unpadded = sealBytes("ab"); // "YWI="
  for (const payload of ["", "YWI", "YWJ=", "YWI=\n", " YWI=", "YW-_", "YWI=YWI="]) bad({ ...unpadded, payload }, `payload ${JSON.stringify(payload)}`);
  for (const signature of ["", good.signature.replace(/=+$/, ""), `${good.signature}\n`, Buffer.alloc(63).toString("base64"), Buffer.alloc(65).toString("base64")]) bad({ ...good, signature }, "signature encoding or length");
  // No valid payload is this large, so the next check's code shows where each limit sits.
  refuses(sealBytes(Buffer.alloc(4096, 97)), WANT, "payload-invalid", "4096-byte payload passes the size check");
  bad(sealBytes(Buffer.alloc(4097, 97)), "4097-byte payload", "payload-size");
  const sized = (bytes) => ({ payload: "A".repeat(bytes - 88 - '{"payload":"","signature":""}'.length), signature: good.signature });
  for (const [bytes, code] of [[8192, "envelope-invalid"], [8193, "envelope-size"]]) {
    assert.equal(Buffer.byteLength(JSON.stringify(sized(bytes))), bytes);
    bad(sized(bytes), `${bytes}-byte envelope`, code);
  }
});

test("expectations must be complete, own and well formed, and only an Ed25519 public key is used", () => {
  const good = seal(ACTIVE), bad = (want, label) => refuses(good, want, "expectations-invalid", label);
  for (const key of Object.keys(WANT)) { const { [key]: value, ...rest } = WANT; bad(rest, `no ${key}`); bad(Object.assign(Object.create({ [key]: value }), rest), `inherited ${key}`); bad(Object.defineProperty({ ...rest }, key, { get: () => value, enumerable: true }), `getter ${key}`); }
  for (const want of [undefined, null, "x", Object.create(WANT)]) bad(want, "options");
  const keys = { private: privateKey, pem: publicKey.export({ type: "spki", format: "pem" }), lookalike: { type: "public", asymmetricKeyType: "ed25519" },
    ed448: generateKeyPairSync("ed448").publicKey, x25519: generateKeyPairSync("x25519").publicKey, p256: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey, rsa: generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey };
  for (const [name, key] of Object.entries(keys)) bad({ ...WANT, publicKey: key }, name);
  for (const key of ["issuedAt", "floor", "now"]) for (const v of [NaN, Infinity, -1, 1.5, "7", null]) bad({ ...WANT, [key]: v }, `${key} ${v}`);
  bad({ ...WANT, launchGeneration: GEN.toUpperCase() }, "generation form");
  // Passes the type checks, so verify() itself throws.
  const fake = Object.create(KeyObject.prototype, { type: { value: "public" }, asymmetricKeyType: { value: "ed25519" } });
  refuses(good, { ...WANT, publicKey: fake }, "signature-invalid", "fake key object");
});

test("refusals leak no payload content", () => {
  const hostile = "leak-me", shown = [];
  for (const change of [{ projectId: hostile }, { sessionId: hostile }, { kind: hostile }, { observedAt: hostile }, { [hostile]: hostile }])
    try { verifyRuntimeEvidence(seal({ ...ACTIVE, ...change }), WANT); } catch (e) { shown.push(`${e}${e.stack}${JSON.stringify(e)}`); }
  assert.equal(shown.length, 5);
  for (const text of shown) assert.ok(!text.includes(hostile));
});

test("a Proxy can't rewrite, rebuild or imitate a refusal", () => {
  let nested;
  try { verifyRuntimeEvidence(null, WANT); } catch (e) { nested = e; }
  assert.ok(Object.isFrozen(nested));
  const tricks = {
    rewrite: () => { nested.message = "leak-me"; return nested; },
    rebuild: () => Object.assign(new nested.constructor("leak-me"), { code: "leak-me" }),
    imitate: () => Object.create(Object.getPrototypeOf(nested), { code: { value: "leak-me" }, message: { value: "leak-me" } }),
  };
  for (const [name, make] of Object.entries(tricks)) {
    const trap = () => { throw make(); };
    refuses(new Proxy({}, { getPrototypeOf: trap }), WANT, "envelope-invalid", name);
    refuses(seal(ACTIVE), new Proxy({}, { getOwnPropertyDescriptor: trap }), "expectations-invalid", name);
  }
});

// ---- end to end with the status module ----

const CONTEXT = { projectId: "project-1", sessionId: "session-1", now: NOW, requested: true, supportedProfiles: ["fixture-profile"] };
const statusOf = (envelope, want = WANT, context = CONTEXT) => strictStatus({ ...context, verifier: { verify: () => verifyRuntimeEvidence(envelope, want) } });

test("end to end: an earlier generation of the same session never becomes active", async () => {
  const old = { ...ACTIVE, launchGeneration: OLD_GEN };
  // The hole this closes: the status module alone can't tell the generations apart.
  assert.equal(classifyEvidence(old, CONTEXT).state, "active");
  assert.equal((await statusOf(seal(old), { ...WANT, launchGeneration: OLD_GEN })).state, "active", "valid in its own generation");
  for (const [kind, payload] of Object.entries(KINDS)) {
    const status = await statusOf(seal({ ...payload, launchGeneration: OLD_GEN }));
    assert.deepEqual([status.state, status.reason, status.privilegedActions], ["unverified", "evidence-unreadable", "refused"], kind);
  }
});

test("end to end: each verified kind keeps its meaning, and a held snapshot still goes stale", async () => {
  const seen = {};
  for (const [kind, payload] of Object.entries(KINDS)) { const s = await statusOf(seal(payload)); seen[kind] = s.reason ?? s.state; }
  assert.deepEqual(seen, { active: "active", unverified: "state-diverged", ended: "ended", unsupported: "unsupported" });
  const held = verifyRuntimeEvidence(seal(ACTIVE), WANT);
  assert.equal(classifyEvidence(held, { ...CONTEXT, now: NOW + 30_000 }).reason, "evidence-stale");
});

test("round trip: the real signer and host from #557, through this verifier and classifyEvidence", () => {
  const ids = { projectId: "project-1", sessionId: "session-1" }, floors = [];
  const extra = { active: { enforcementProfile: "fixture-profile", revision: 3 }, unverified: { reason: "state-diverged" } };
  const launch = () => {
    const host = createEvidenceHost({ ...ids, verifyRuntimeEvidence: (envelope, pins) => { floors.push(pins.floor); return verifyRuntimeEvidence(envelope, pins); } });
    host.pinPublicKey(publicKey);
    return { host, signer: createEvidenceSigner({ privateKey, ...ids, launchGeneration: host.launchGeneration }) };
  };
  const respond = (signer, { challenge, issuedAt }, kind) => signer.sign({ kind, challenge, observedAt: iso(issuedAt), expiresAt: iso(issuedAt + MIN), ...extra[kind] });
  const { host, signer } = launch(), earlier = launch();
  const accept = (kind) => {
    const envelope = respond(signer, host.issue(), kind), out = host.accept(envelope);
    const status = classifyEvidence(out, { ...CONTEXT, now: Date.parse(out.observedAt) });
    assert.equal(status.reason ?? status.state, { unverified: "state-diverged" }[kind] ?? kind);
    return envelope;
  };
  const first = accept("active");
  accept("unverified"); accept("unsupported");
  assert.deepEqual(floors, [0, 1, 2], "each acceptance advances the floor");

  // Well above the floor, so only the generation is wrong.
  for (let i = 0; i < 4; i++) respond(earlier.signer, host.issue(), "active");
  const bad = {
    altered: ["signature-invalid", (good) => ({ ...good, payload: first.payload })],
    replayed: ["challenge-mismatch", () => first],
    "old generation": ["generation-mismatch", (_, pending) => respond(earlier.signer, pending, "active")],
  };
  for (const [name, [code, make]] of Object.entries(bad)) {
    const pending = host.issue(), good = respond(signer, pending, "active"), calls = floors.length;
    assert.throws(() => host.accept(make(good, pending)), { code }, name);
    assert.throws(() => host.accept(good), TypeError, `${name}: the failure used up the challenge`);
    assert.deepEqual(floors.slice(calls), [3], `${name}: the good record never reached the verifier`);
  }
  accept("ended");
  assert.equal(floors.at(-1), 3, "no refusal moved the floor");
  assert.throws(() => host.issue(), TypeError, "ended is terminal");
});

test("no activation: no profile is supported by default, the CLI doesn't import the verifier, and it reads nothing", async () => {
  const { supportedProfiles, ...bare } = CONTEXT;
  assert.equal((await statusOf(seal(ACTIVE), WANT, bare)).reason, "profile-unsupported");
  assert.equal((await projectStrictStatus("/x")).state, "unsupported");
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
  for (const f of fs.readdirSync(new URL("../bin/", import.meta.url))) assert.doesNotMatch(read(`bin/${f}`), /strict-evidence-verifier/, f);
  assert.doesNotMatch(read("lib/strict-status.mjs").replace(/^\s*\/\/.*$/gm, ""), /strict-evidence-verifier/);
  const src = read("lib/strict-evidence-verifier.mjs");
  assert.deepEqual([...src.matchAll(/^import .* from "(.+)";$/gm)].map((m) => m[1]), ["node:crypto", "./strict-anchor-head.mjs", "./strict-status.mjs"]);
  assert.doesNotMatch(src, /process\.|import\(|require\(|Date\.now|^let /m);
});
