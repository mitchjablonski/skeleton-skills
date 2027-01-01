// #75: one-shot Node side of the launcher's publish step (sts-rvsyl R1). Outside host only.
// Not attached: no launcher phase runs it yet. It composes the merged stores and adds no
// policy. The host supplies every directory, including the managed root, and the exact
// request. Each step is idempotent, so the host settles an uncertain outcome by sending
// the identical request again. Nothing here completes a publication it wasn't asked for.
// Order (docs/strict-chained-run.md): refuse early on a publication store needing recovery,
// install and verify the version, record the final output in the authority under the same
// intent, journal the intent, then replace `current`, sync it and record completion.
// Retry identity: the request id is a digest of the whole request except its directories
// (strict-publish-request.mjs). A request whose id doesn't match is refused before any store
// opens, and the authority refuses another id once it holds a final output. Until the
// authority records the final output, the completion evidence is rebuilt from the
// generation's durable finalization receipt and the predecessor is the settled `current`:
// a crash before that record leaves `current` unmoved, and the project's lease keeps other
// publishers out. Afterwards both are read back from the recorded intent. An ordinary stop
// leaves no finalization receipt, so it can never publish. Not checked here: whether the
// session's work was based on an older published version. That belongs to the launcher
// order (R4).
// Input: one JSON request on stdin. Output: one word, or { published, previous } on success.
// No path or store error leaves this process.
import fs from "node:fs";
import path from "node:path";
import { types } from "node:util";
import { humanAuthorityFile } from "./strict-authority-file.mjs";
import { openCaptureStore } from "./strict-capture-store.mjs";
import { openStrictHostFinalization } from "./strict-host-finalization.mjs";
import { createStrictOutputManifest } from "./strict-output-manifest.mjs";
import { openStrictOutputStore } from "./strict-output-store.mjs";
import { openStrictProtectedPublicationStore } from "./strict-protected-publication.mjs";
import { strictPublishRequestId } from "./strict-publish-request.mjs";
import { deriveRoundHistoryFromAuthority } from "./strict-round-history.mjs";

const MAX_REQUEST_BYTES = 64 * 1024;
const DIRECTORIES = ["authorityDirectory", "captureDirectory", "stopDirectory", "outputDirectory", "publicationDirectory"];
const KEYS = ["step", ...DIRECTORIES, "context", "generationSequence", "captureChain", "fills", "coveragePolicyVersion",
  "requestId", "publicationId"];
const POINTER = ["projectId", "publicationId", "sequence", "outputVersion"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const LOCK = /^\.[a-z]+-lock$/;

class Refusal extends Error {
  // wrapped: a store threw, so a lock left by a killed writer may be the cause.
  constructor(word, wrapped = false) { super(word); this.word = word; this.wrapped = wrapped; }
}
const require = (ok, word = "invalid") => { if (!ok) throw new Refusal(word); };

/** Exactly these own enumerable data keys of a plain object. */
function exact(value, keys) {
  require(value !== null && typeof value === "object" && !Array.isArray(value) && !types.isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype);
  const own = Reflect.ownKeys(value);
  require(own.length === keys.length && keys.every(key => own.includes(key)));
  return value;
}
const id = value => typeof value === "string" && ID.test(value);
const digest = value => typeof value === "string" && DIGEST.test(value);
const count = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
// Pointers compare field by field: key order is not part of a pointer's identity.
const samePointer = (left, right) => left === null || right === null ? left === right
  : POINTER.every(name => left[name] === right[name]);
const absolute = value => typeof value === "string" && value.length <= 4096 && path.isAbsolute(value)
  && !value.includes("\0") && path.normalize(value) === value && value !== "/" && !value.endsWith("/");

function parse(request) {
  exact(request, KEYS);
  require(request.step === "publish");
  require(DIRECTORIES.every(name => absolute(request[name])));
  require(new Set(DIRECTORIES.map(name => request[name])).size === DIRECTORIES.length);
  const context = exact(request.context, ["projectId", "sessionId", "reviewRoundId"]);
  require(Object.values(context).every(id));
  require(count(request.generationSequence) && id(request.requestId) && id(request.publicationId));
  require(digest(request.coveragePolicyVersion));
  const chain = request.captureChain;
  require(Array.isArray(chain) && chain.length >= 2 && chain.length <= 65 && chain.every(digest));
  require(Array.isArray(request.fills) && request.fills.length === chain.length - 1);
  for (const fill of request.fills) {
    exact(fill, ["path", "fenceId"]);
    require(typeof fill.path === "string" && fill.path.length > 0 && typeof fill.fenceId === "string" && fill.fenceId.length > 0);
    require(fill.path.isWellFormed() && fill.fenceId.isWellFormed());
  }
  require(request.requestId === strictPublishRequestId(request), "request-mismatch");
  return request;
}

function publish(request) {
  const { context, captureDirectory, authorityDirectory } = request;
  // Opening refuses a store whose journal and `current` disagree, before anything is written.
  let publication;
  try {
    publication = openStrictProtectedPublicationStore(request.publicationDirectory, {
      projectId: context.projectId, outputDirectory: request.outputDirectory,
      lookupEnrollment: value => value.projectId === context.projectId && value.sessionId === context.sessionId
        ? { authorityDirectory, captureDirectory } : null,
    });
  } catch { throw new Refusal("publication-refused", true); }

  const captures = openCaptureStore(captureDirectory);
  const approved = captures.get(request.captureChain[0]);
  const final = captures.get(request.captureChain.at(-1));
  const record = humanAuthorityFile(authorityDirectory).readUnlocked();
  require(record, "authority-refused");
  const history = deriveRoundHistoryFromAuthority(record.authority, record.context);
  require(history, "authority-refused");
  const host = openStrictHostFinalization({
    authorityDirectory, captureDirectory, stopDirectory: request.stopDirectory, context: { ...context },
    generationSequence: request.generationSequence, captureChain: [...request.captureChain],
    fills: request.fills.map(fill => ({ ...fill })), coveragePolicyVersion: request.coveragePolicyVersion,
  });
  // An authority that already holds this request's final output answers the retry itself,
  // without a current stop receipt or a fresh look at `current`. Its record() still compares
  // the whole intent, and the id covers what the intent leaves out. A final output for
  // another request means this session is done.
  const recorded = record.finalOutput ?? null;
  require(recorded === null || recorded.requestId === request.requestId, "authority-refused");
  let completionEvidenceVersion, previous;
  if (recorded) {
    ({ completionEvidenceVersion, previous } = recorded);
  } else {
    try { completionEvidenceVersion = host.completion(request.requestId).completionEvidenceVersion; }
    catch { throw new Refusal("not-final", true); }
    const seen = publication.resolve();
    require(seen.kind === "selection", "publication-refused");
    previous = seen.current ?? null;
  }
  // In POINTER order, so the intent is the same however a store spelled it.
  previous = previous === null ? null : Object.fromEntries(POINTER.map(name => [name, previous[name]]));
  const { outputVersion } = createStrictOutputManifest(final, request.coveragePolicyVersion);
  const intent = {
    requestId: request.requestId, sessionId: context.sessionId, reviewRoundId: context.reviewRoundId,
    approvedVersion: approved.shapeVersion, approvedCaptureVersion: approved.captureVersion,
    finalCaptureVersion: final.captureVersion, coveragePolicyVersion: request.coveragePolicyVersion,
    completionEvidenceVersion, roundHistoryVersion: history.roundHistoryVersion,
    previous,
    next: { projectId: context.projectId, publicationId: request.publicationId,
      sequence: (previous?.sequence ?? 0) + 1, outputVersion },
  };
  let installed;
  try { installed = openStrictOutputStore(request.outputDirectory).put(final, request.coveragePolicyVersion); }
  catch { throw new Refusal("output-refused", true); }
  require(installed?.outputVersion === outputVersion, "output-refused");

  // Then the authority records the final output under this same intent, before any journal entry.
  require(host.record(intent) === true, "authority-refused");

  const begun = publication.begin(intent);
  require(begun.kind === "pending" || begun.kind === "completed", "publication-refused");
  const settled = begun.kind === "completed" ? begun : publication.recover();
  const current = settled.kind === "completed" ? settled.next : settled.current;
  require((settled.kind === "selection" || settled.kind === "completed")
    && samePointer(current ?? null, intent.next), "unsettled");
  return { published: { ...intent.next }, previous: previous && { ...previous } };
}

function readRequest() {
  const chunks = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(16 * 1024);
    const read = fs.readSync(0, chunk, 0, chunk.length, null);
    if (read === 0) break;
    total += read;
    require(total <= MAX_REQUEST_BYTES);
    chunks.push(chunk.subarray(0, read));
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Refusal("invalid"); }
}

/** A writer that died holding a store lock leaves it. Only an operator may clear it. */
function leftoverLock(request) {
  try {
    return DIRECTORIES.some(name => fs.readdirSync(request[name], { withFileTypes: true })
      .some(entry => entry.isDirectory() && LOCK.test(entry.name)));
  } catch { return false; }
}

let reply, request = null;
try {
  request = parse(readRequest());
  reply = publish(request);
} catch (error) {
  // A refusal names its step. Anything else may be failing storage: the host must not
  // assume nothing was written, and retries the identical request after inspection.
  const refused = error instanceof Refusal;
  reply = (!refused || error.wrapped) && request && leftoverLock(request) ? "locked"
    : refused ? error.word : "storage-error";
}
process.stdout.write(JSON.stringify(reply));
