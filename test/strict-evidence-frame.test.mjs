// #76/#78 C10/C16: vectors for lib/strict-evidence-frame.mjs. Expected bytes are
// written out here, not produced by the codec. Keys are disposable.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { EVIDENCE_FRAME_ERROR_CODES, createEvidenceFrameDecoder, encodeEvidenceFrame } from "../lib/strict-evidence-frame.mjs";
import { createEvidenceHost, createEvidenceSigner } from "../lib/strict-evidence-signer.mjs";
import { verifyRuntimeEvidence } from "../lib/strict-evidence-verifier.mjs";

const GEN = "a1".repeat(32), CHALLENGE = "c3".repeat(32), FORMAT = "skel/strict-evidence-channel/v1";
const KEY64 = `${"A".repeat(43)}=`, SIG64 = `${"A".repeat(86)}==`;
const MESSAGES = {
  key: { format: FORMAT, kind: "key", launchGeneration: GEN, publicKey: KEY64 },
  request: { format: FORMAT, kind: "request", projectId: "project-1", sessionId: "séance", launchGeneration: GEN, challenge: CHALLENGE },
  reply: { payload: "e30=", signature: SIG64 },
};
const TEXT = {
  key: `{"format":"${FORMAT}","kind":"key","launchGeneration":"${GEN}","publicKey":"${KEY64}"}`,
  request: `{"challenge":"${CHALLENGE}","format":"${FORMAT}","kind":"request","launchGeneration":"${GEN}","projectId":"project-1","sessionId":"séance"}`,
  reply: `{"payload":"e30=","signature":"${SIG64}"}`,
};
const HEADER = { key: "000000ca", request: "00000110", reply: "00000079" };
const bytesOf = (hex, text) => Buffer.concat([Buffer.from(hex, "hex"), Buffer.from(text)]);
const VECTOR = Object.fromEntries(Object.keys(TEXT).map((kind) => [kind, bytesOf(HEADER[kind], TEXT[kind])]));
const frame = (body) => { const b = Buffer.from(body); return bytesOf(b.length.toString(16).padStart(8, "0"), b); };
/** A decoder whose next frame must be `kind`. */
const expecting = (kind) => {
  const decoder = createEvidenceFrameDecoder(kind === "request" ? "signer" : "host");
  if (kind === "reply") assert.equal(decoder.push(VECTOR.key).kind, "key");
  return decoder;
};
const throwsCode = (run, code, label) => {
  let error;
  try { run(); } catch (e) { error = e; }
  assert.ok(error, `${label}: accepted`);
  assert.equal(error.code, code, label);
  assert.ok(EVIDENCE_FRAME_ERROR_CODES.includes(code), label);
  assert.equal(error.message, `strict evidence frame refused: ${code}`, label);
  assert.ok(Object.isFrozen(error), label);
};
/** The bytes are refused, and nothing revives the decoder. */
const refuses = (kind, bytes, code, label) => {
  const decoder = expecting(kind);
  throwsCode(() => decoder.push(bytes), code, label);
  for (const again of [VECTOR[kind], Buffer.alloc(0)]) throwsCode(() => decoder.push(again), "decoder-closed", `${label}, then push`);
  throwsCode(() => decoder.end(), "decoder-closed", `${label}, then end`);
};

test("fixed vectors: each kind encodes to and decodes from the exact bytes", () => {
  for (const [kind, message] of Object.entries(MESSAGES)) {
    assert.equal(encodeEvidenceFrame(kind, message).toString("hex"), VECTOR[kind].toString("hex"), kind);
    const decoder = expecting(kind), out = decoder.push(VECTOR[kind]);
    assert.deepEqual(out, message, kind);
    assert.ok(Object.isFrozen(out), kind);
    assert.equal(decoder.end(), undefined);
    throwsCode(() => decoder.push(VECTOR[kind]), "decoder-closed", `${kind} after end`);
  }
});

test("every split position, and one byte at a time, gives the same message", () => {
  for (const [kind, message] of Object.entries(MESSAGES)) {
    const bytes = VECTOR[kind];
    for (let i = 0; i <= bytes.length; i++) {
      const decoder = expecting(kind), out = [decoder.push(bytes.subarray(0, i)), decoder.push(bytes.subarray(i))];
      assert.deepEqual(out, i === bytes.length ? [message, null] : [null, message], `${kind} split at ${i}`);
      decoder.end();
    }
    const decoder = expecting(kind);
    for (let i = 0; i < bytes.length - 1; i++) assert.equal(decoder.push(bytes.subarray(i, i + 1)), null);
    assert.deepEqual(decoder.push(new Uint8Array(bytes.subarray(-1))), message, kind);
  }
});

test("a chunk is copied, so reusing its memory changes nothing", () => {
  const decoder = expecting("key"), chunk = Buffer.from(VECTOR.key.subarray(0, 100));
  decoder.push(chunk); chunk.fill(0);
  assert.deepEqual(decoder.push(VECTOR.key.subarray(100)), MESSAGES.key);
});

test("the end of the stream inside a frame is a refusal, at every position", () => {
  for (const kind of Object.keys(VECTOR)) for (let i = 1; i < VECTOR[kind].length; i++) {
    const decoder = expecting(kind);
    decoder.push(VECTOR[kind].subarray(0, i));
    throwsCode(() => decoder.end(), "incomplete-frame", `${kind} cut at ${i}`);
    throwsCode(() => decoder.push(VECTOR[kind].subarray(i)), "decoder-closed", `${kind} resumed at ${i}`);
  }
});

test("lengths 0, 1, 8192 and 8193, with a bad length refused on its header alone", (t) => {
  for (const kind of Object.keys(VECTOR)) {
    for (const hex of ["00000000", "00002001", "01000000", "ffffffff"]) refuses(kind, Buffer.from(hex, "hex"), "frame-size", `${kind} ${hex}`);
    refuses(kind, bytesOf("00000001", "1"), "message-invalid", `${kind}, 1 byte`);
    const decoder = expecting(kind);
    assert.equal(decoder.push(bytesOf("00002000", "x".repeat(8191))), null, `${kind}, 8192 is an allowed length`);
    throwsCode(() => decoder.push(Buffer.from("x")), "message-invalid", `${kind}, 8192 bytes`);
  }
  const decoder = expecting("request"), alloc = t.mock.method(Buffer, "alloc");
  throwsCode(() => decoder.push(Buffer.from("00002001", "hex")), "frame-size", "8193");
  assert.equal(alloc.mock.callCount(), 0, "nothing allocated for a refused length");
  throwsCode(() => encodeEvidenceFrame("reply", { ...MESSAGES.reply, payload: "A".repeat(8192) }), "frame-size", "encode");
});

test("order and direction: one key first, then replies; requests only to the signer", () => {
  refuses("key", VECTOR.reply, "message-invalid", "reply before the key");
  refuses("key", VECTOR.request, "message-invalid", "request to the host");
  refuses("reply", VECTOR.key, "message-invalid", "second key");
  refuses("reply", VECTOR.request, "message-invalid", "request after the key");
  refuses("request", VECTOR.key, "message-invalid", "key to the signer");
  refuses("request", VECTOR.reply, "message-invalid", "reply to the signer");
  for (const kind of ["reply", "request"]) { const decoder = expecting(kind); for (let i = 0; i < 3; i++) assert.deepEqual(decoder.push(VECTOR[kind]), MESSAGES[kind]); }
});

test("bytes after a frame in one chunk refuse, and that frame is not delivered", () => {
  for (const kind of Object.keys(VECTOR))
    for (const extra of [Buffer.from([0]), VECTOR.reply]) refuses(kind, Buffer.concat([VECTOR[kind], extra]), "trailing-data", kind);
});

test("non-canonical bytes, wrong fields and wrong values refuse for every kind", () => {
  for (const [kind, text] of Object.entries(TEXT)) {
    const first = text.slice(1, text.indexOf(",") + 1);
    const bodies = {
      "duplicate key": `{${first}${text.slice(1)}`, whitespace: text.replace(":", ": "), "trailing newline": `${text}\n`, "second value": `${text}{}`, BOM: `\ufeff${text}`,
      escape: text.replace("e", "\\u0065"), "key order": `{${text.slice(first.length + 1, -1)},${first.slice(0, -1)}}`, array: `[${text}]`, null: "null", "not JSON": "{", deep: "[".repeat(8192),
      "unknown field": text.replace(/}$/, ',"zz":1}'), "__proto__ field": text.replace("{", '{"__proto__":1,'), "missing field": `{${text.slice(first.length + 1)}`,
      "swapped field": text.replace(/,"[A-Za-z]+":("[^"]*")}$/, ',"zz":$1}'), "invalid UTF-8": Buffer.concat([Buffer.from(text.slice(0, -2)), Buffer.from([0xff]), Buffer.from('"}')]),
    };
    for (const [name, body] of Object.entries(bodies)) { assert.notEqual(String(body), text, name); refuses(kind, frame(body), "message-invalid", `${kind}: ${name}`); }
  }
  const values = {
    format: ["skel/strict-evidence-channel/v2", null], kind: ["Key", "toString", null], launchGeneration: [GEN.toUpperCase(), GEN.slice(2), 7], challenge: [`${CHALLENGE}\n`, null],
    projectId: ["", " ", "a\nb", "x".repeat(257), 7], sessionId: ["", "a\u0085", null], payload: ["", "e30", 7], signature: [KEY64, SIG64.slice(0, -2), null],
    publicKey: [KEY64.slice(0, -1), `${"A".repeat(42)}B=`, Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64"), [KEY64], null],
  };
  for (const [kind, message] of Object.entries(MESSAGES)) for (const key of Object.keys(message)) for (const value of values[key]) {
    const changed = { ...message, [key]: value }, label = `${kind} ${key} ${JSON.stringify(value)}`;
    refuses(kind, frame(JSON.stringify(Object.fromEntries(Object.entries(changed).sort(([a], [b]) => (a < b ? -1 : 1))))), "message-invalid", label);
    throwsCode(() => encodeEvidenceFrame(kind, changed), "message-invalid", `encode ${label}`);
  }
});

test("bad arguments: a chunk that isn't bytes closes the decoder, and unknown sides and kinds throw", () => {
  for (const chunk of ["x", null, undefined, [0], new ArrayBuffer(4), new Uint16Array(2)]) refuses("key", chunk, "chunk-invalid", String(chunk));
  for (const side of [undefined, "agent", "key"]) assert.throws(() => createEvidenceFrameDecoder(side), TypeError);
  for (const kind of [undefined, "ended", "toString"]) assert.throws(() => encodeEvidenceFrame(kind, MESSAGES.key), TypeError);
});

test("a real signed exchange passes through frames and the verifier", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519"), ids = { projectId: "project-1", sessionId: "session-1" };
  const host = createEvidenceHost({ ...ids, verifyRuntimeEvidence }), { launchGeneration } = host;
  host.pinPublicKey(publicKey);
  const toSigner = createEvidenceFrameDecoder("signer"), toHost = expecting("reply");
  const { challenge } = host.issue(), now = Date.now();
  const request = toSigner.push(encodeEvidenceFrame("request", { format: FORMAT, kind: "request", ...ids, launchGeneration, challenge }));
  const time = (ms) => new Date(now + ms).toISOString();
  const reply = createEvidenceSigner({ privateKey, ...ids, launchGeneration }).sign({ kind: "unsupported", challenge: request.challenge, observedAt: time(0), expiresAt: time(60_000) });
  assert.equal(host.accept(toHost.push(encodeEvidenceFrame("reply", reply))).kind, "unsupported");
});

test("pure and unwired: only these imports, and nothing in bin uses it", () => {
  const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8"), src = read("lib/strict-evidence-frame.mjs");
  assert.deepEqual([...src.matchAll(/^import .* from "(.+)";$/gm)].map((m) => m[1]), ["node:util", "./strict-anchor-head.mjs", "./strict-evidence-verifier.mjs"]);
  assert.doesNotMatch(src, /process\.|import\(|require\(|Date\.|setTimeout|^let /m);
  for (const f of fs.readdirSync(new URL("../bin/", import.meta.url))) assert.doesNotMatch(read(`bin/${f}`), /strict-evidence-frame/, f);
});
