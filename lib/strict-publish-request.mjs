// #75: the publish request's id (sts-rvsyl R1). The id is a digest of everything the
// request asks for, so one id can't stand for two requests. The authority keeps the id
// with the final output. That makes inputs the intent doesn't hold (the generation, the
// fills and the intermediate captures) part of an exact retry, even once the stop
// receipt is gone.
// Encoding: each field is its UTF-8 byte length (4 bytes, big-endian), then the bytes.
// Fields in order: tag, projectId, sessionId, reviewRoundId, generationSequence, number of
// captures, each capture, number of fills, each fill's path and fenceId,
// coveragePolicyVersion, publicationId. Numbers are decimal text. Text is not normalized.
// The store directories are not part of it. strict-launcher-publish.py computes the same id.
import { createHash } from "node:crypto";

const TAG = "skel/strict-publish-request/v1";
const PREFIX = "publish-request:";

/** The id of a request whose shape is already checked. Throws on text that has no UTF-8 form. */
export function strictPublishRequestId({ context, generationSequence, captureChain, fills, coveragePolicyVersion, publicationId }) {
  const hash = createHash("sha256");
  for (const field of [
    TAG,
    context.projectId,
    context.sessionId,
    context.reviewRoundId,
    String(generationSequence),
    String(captureChain.length), ...captureChain,
    String(fills.length), ...fills.flatMap(fill => [fill.path, fill.fenceId]),
    coveragePolicyVersion,
    publicationId,
  ]) {
    // A lone surrogate would encode as U+FFFD, the same bytes as another text.
    if (typeof field !== "string" || !field.isWellFormed()) throw new TypeError("publish request text");
    const bytes = Buffer.from(field, "utf8"), size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    hash.update(size).update(bytes);
  }
  return PREFIX + hash.digest("hex");
}
