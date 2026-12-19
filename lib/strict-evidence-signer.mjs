// #76 disposable offline fixture. No production launcher, key storage or I/O.
import { KeyObject, randomBytes, sign as cryptoSign } from "node:crypto";
import { types } from "node:util";
import { canonicalAnchorJson } from "./strict-anchor-head.mjs";
import { EVIDENCE_REASONS, MAX_EVIDENCE_AGE_MS, MAX_EVIDENCE_LIFETIME_MS, associateLiveEvidence } from "./strict-status.mjs";

const FORMAT = "skel/strict-runtime-evidence/v1";
const DOMAIN = Buffer.from(`${FORMAT}\0`, "utf8");
const HEX64 = /^[a-f0-9]{64}$/;
const BASE_FIELDS = ["challenge", "observedAt", "expiresAt", "kind"];
const REASONS = new Set(EVIDENCE_REASONS);
const refuse = () => { throw new TypeError("invalid strict evidence input"); };

// Snapshot own enumerable data once, without executing supplied code.
function dataRecord(value) {
  if (!value || typeof value !== "object" || types.isProxy(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field.enumerable || !Object.hasOwn(field, "value")) refuse();
    result[key] = field.value;
  }
  return result;
}

function exactFields(value, fields) {
  if (Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) refuse();
}

function text(value) {
  // Reject lone UTF-16 surrogates as well as Unicode control characters.
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cs}]/u.test(value) || Buffer.byteLength(value, "utf8") > 256) refuse();
}

function hex(value) {
  if (typeof value !== "string" || value.length !== 64 || !HEX64.test(value)) refuse();
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) refuse();
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) refuse();
  return time;
}

function checkKey(key, type) {
  if (types.isProxy(key) || !(key instanceof KeyObject) || key.type !== type ||
      key.asymmetricKeyType !== "ed25519") refuse();
}

/** Longest allowed exchange, from issuing a challenge to accepting its reply. */
export const MAX_EVIDENCE_EXCHANGE_MS = 30_000;

/**
 * One outside supervisor lifetime. The trusted synchronous verifier must
 * authenticate and validate every field before returning the decoded payload.
 * No caller can restore the generation, outstanding challenge or sequence floor.
 * The generation is minted first, so the signer can bind to it before its public
 * key exists. The key is then pinned once; until then nothing is issued.
 *
 * Freshness is elapsed time on this process's steady clock, from issuance. The
 * wall clock decides nothing. `exchangeMs` and `maxAgeMs` can only tighten the
 * limits. The host vouches for its latest accepted result only, until it ages
 * out, any accept() is refused or the host closes. A missing, non-finite or
 * backward reading closes the host. The steady clock may stop during suspend:
 * see docs/strict-evidence-fixture.md before any production use.
 */
export function createEvidenceHost(options) {
  const config = { exchangeMs: MAX_EVIDENCE_EXCHANGE_MS, maxAgeMs: MAX_EVIDENCE_AGE_MS, ...dataRecord(options) };
  exactFields(config, ["projectId", "sessionId", "verifyRuntimeEvidence", "exchangeMs", "maxAgeMs"]);
  const { projectId, sessionId, verifyRuntimeEvidence, exchangeMs, maxAgeMs } = config;
  for (const [ms, max] of [[exchangeMs, MAX_EVIDENCE_EXCHANGE_MS], [maxAgeMs, MAX_EVIDENCE_AGE_MS]])
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > max) refuse();
  text(projectId); text(sessionId);
  if (typeof verifyRuntimeEvidence !== "function") refuse();
  const launchGeneration = randomBytes(32).toString("hex");
  let publicKey, pending, held, floor = 0, closed = false, checking = false, lastReading = -Infinity;
  const close = () => { closed = true; pending = held = undefined; };
  const steadyNow = () => {
    let reading;
    try { reading = performance.now(); } catch {}
    if (!Number.isFinite(reading) || reading < lastReading) { close(); refuse(); }
    return (lastReading = reading);
  };
  return Object.freeze({
    launchGeneration,
    pinPublicKey(key) {
      if (closed || publicKey) refuse();
      checkKey(key, "public");
      publicKey = key;
    },
    issue() {
      if (closed || checking || !publicKey) refuse();
      // A new request supersedes a lost response, even if issuance fails.
      pending = undefined;
      const issuedAt = steadyNow(), challenge = randomBytes(32).toString("hex");
      pending = { challenge, issuedAt };
      return Object.freeze({ challenge }); // The steady reading never leaves the host.
    },
    accept(envelope) {
      held = undefined; // No refusal leaves an earlier result in force.
      if (closed || checking || !pending) refuse();
      const { challenge, issuedAt } = pending;
      pending = undefined;
      checking = true;
      try {
        const late = () => !(steadyNow() - issuedAt < exchangeMs);
        if (late()) refuse();
        const pins = Object.freeze({ publicKey, projectId, sessionId, launchGeneration, challenge, floor });
        const result = dataRecord(verifyRuntimeEvidence(envelope, pins));
        // Keep the state transition bound to this host even on a verifier API mistake.
        // late() again: the time spent verifying counts.
        if (closed || late() || result.projectId !== projectId || result.sessionId !== sessionId ||
            result.launchGeneration !== launchGeneration || result.challenge !== challenge ||
            !Number.isSafeInteger(result.sequence) || result.sequence <= floor ||
            !["active", "ended", "unsupported", "unverified"].includes(result.kind)) refuse();
        floor = result.sequence;
        closed = result.kind === "ended";
        Object.freeze(result);
        associateLiveEvidence(result, () => {
          try { return held === result ? steadyNow() - issuedAt : NaN; } catch { return NaN; }
        }, maxAgeMs);
        if (!closed) held = result;
        return result;
      } finally {
        checking = false;
      }
    },
    close,
  });
}

/** Synchronous Ed25519 fixture. A successful ended signature retires this signer. */
export function createEvidenceSigner(options) {
  const context = dataRecord(options);
  exactFields(context, ["privateKey", "projectId", "sessionId", "launchGeneration"]);
  const { privateKey, projectId, sessionId, launchGeneration } = context;
  checkKey(privateKey, "private");
  text(projectId); text(sessionId); hex(launchGeneration);
  let sequence = 0, ended = false;
  return Object.freeze({
    sign(input) {
      if (ended || sequence >= Number.MAX_SAFE_INTEGER) refuse();
      const fields = dataRecord(input);
      const { kind, challenge, observedAt, expiresAt } = fields;
      const additions = kind === "active" ? ["enforcementProfile", "revision"] : kind === "unverified" ? ["reason"] : [];
      if (!["active", "unverified", "unsupported", "ended"].includes(kind)) refuse();
      exactFields(fields, [...BASE_FIELDS, ...additions]);
      hex(challenge);
      const observed = timestamp(observedAt), expires = timestamp(expiresAt);
      if (expires <= observed || expires - observed > MAX_EVIDENCE_LIFETIME_MS) refuse();
      const payload = { format: FORMAT, kind, projectId, sessionId, launchGeneration,
        sequence: sequence + 1, challenge, observedAt, expiresAt };
      if (kind === "active") {
        text(fields.enforcementProfile);
        if (!Number.isSafeInteger(fields.revision) || fields.revision < 0) refuse();
        payload.enforcementProfile = fields.enforcementProfile;
        payload.revision = fields.revision;
      } else if (kind === "unverified") {
        if (!REASONS.has(fields.reason)) refuse();
        payload.reason = fields.reason;
      }
      const bytes = Buffer.from(canonicalAnchorJson(payload), "utf8");
      if (bytes.length > 4096) refuse();
      const signature = cryptoSign(null, Buffer.concat([DOMAIN, bytes]), privateKey).toString("base64");
      const envelope = { payload: bytes.toString("base64"), signature };
      if (Buffer.byteLength(canonicalAnchorJson(envelope), "utf8") > 8192) refuse();
      sequence++;
      ended = kind === "ended";
      return Object.freeze(envelope);
    },
  });
}
