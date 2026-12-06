// #99: review-round history derivation (docs/strict-publication.md,
// "Review-round history (proposal)", merged as #348).
//
// MOCK-ONLY, wired into nothing yet (slice 1 of sts-uwve). Later slices bind
// roundHistoryVersion into a v3 final output and the publication journal.
//
// The history is derived only from records the existing parsers accept:
// deriveStrictRoundHistory parses a human-authority record itself, and
// deriveRoundHistoryFromAuthority takes a core record that parseAuthorityRecord
// has already validated. Only committed core entries count. Rejected entries,
// recaptures and core-free human commands (endSession, mismatch rejections)
// are ignored.
//
// Invariant relied on: approve is accepted only in `skeleton` and reshape
// only in `fill` naming the current approved pair, in a never-used round
// (strictIntentConflict, decide). So every closed round was approved exactly
// once, and a finalizable record (phase `fill`) has an approved last round.
// The derivation re-checks this and returns null if it does not hold.
//
// The record is consistency-checked, not authenticated: a coherently
// rewritten history derives a different, equally well-formed digest.
import { createHash } from "node:crypto";
import { parseAuthorityRecord } from "./strict-authority.mjs";
import { parseHumanAuthorityRecord } from "./strict-human-authority.mjs";

export const ROUND_HISTORY_DOMAIN = "skel/strict-round-history/v1\0";

const freeze = Object.freeze;

/**
 * authority: a core record returned by parseAuthorityRecord (protocol v2).
 * context: { projectId, sessionId }.
 * -> { roundHistory, roundHistoryVersion } or null when the record is not a
 *    finalizable v2 history.
 */
export function deriveRoundHistoryFromAuthority(authority, context) {
  if (!authority || authority.protocolVersion !== 2 || authority.state.phase !== "fill") return null;
  const { projectId, sessionId } = context ?? {};
  if (typeof projectId !== "string" || typeof sessionId !== "string") return null;
  const rounds = [];
  let round = authority.initialState.reviewRoundId, approved = null;
  for (const { intent, result, stateAfter } of authority.journal) {
    if (result.kind !== "committed") continue;
    if (result.action === "approve") {
      if (approved) return null;
      approved = freeze({ approvedVersion: stateAfter.approvedVersion,
        approvedCaptureVersion: stateAfter.approvedCaptureVersion, requestId: intent.requestId });
    } else if (result.action === "reshape") {
      if (!approved || intent.reviewVersion !== approved.approvedVersion
        || intent.captureVersion !== approved.approvedCaptureVersion) return null;
      rounds.push(freeze({ reviewRoundId: round, approved, closedBy: intent.requestId }));
      round = stateAfter.reviewRoundId;
      approved = null;
    }
    // A committed finalize leaves phase `finalized`, refused above.
  }
  const state = authority.state;
  if (!approved || round !== state.reviewRoundId || approved.approvedVersion !== state.approvedVersion
    || approved.approvedCaptureVersion !== state.approvedCaptureVersion) return null;
  rounds.push(freeze({ reviewRoundId: round, approved, closedBy: null }));
  const roundHistory = freeze(rounds);
  // Fixed key order throughout, so JSON.stringify is canonical.
  const body = { projectId, sessionId, roundHistory: roundHistory.map(entry => ({
    reviewRoundId: entry.reviewRoundId,
    approved: { approvedVersion: entry.approved.approvedVersion,
      approvedCaptureVersion: entry.approved.approvedCaptureVersion, requestId: entry.approved.requestId },
    closedBy: entry.closedBy,
  })) };
  const roundHistoryVersion = createHash("sha256").update(ROUND_HISTORY_DOMAIN + JSON.stringify(body), "utf8").digest("hex");
  return freeze({ roundHistory, roundHistoryVersion });
}

/** Parse a human-authority record, then derive its round history. Null on any refusal. */
export function deriveStrictRoundHistory(value) {
  const record = parseHumanAuthorityRecord(value);
  if (!record) return null;
  const authority = parseAuthorityRecord(record.authority);
  return authority ? deriveRoundHistoryFromAuthority(authority, record.context) : null;
}
