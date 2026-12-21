// Private startup frame for one approval run. No storage or command capability
// in the receiver. Only the owning launcher can establish pipe provenance.
import { types } from "node:util";
import { authorityBinding } from "./strict-authority-binding.mjs";
import { parseStrictCaptureBinding } from "./strict-capture-view-dom.mjs";
import { DECISION_CODE_RE, parseDecisionCodes } from "./strict-decision-codes.mjs";
import { parseAuthorityState } from "./strict-protocol.mjs";

const PIPE_BUF = 4096; // Linux atomic pipe write

function skeleton(value) {
  const state = types.isProxy(value) ? null : parseAuthorityState(value);
  return state?.protocolVersion === 2 && state.phase === "skeleton" &&
    !Object.is(state.revision, -0) ? authorityBinding(state) : null;
}

// The wire carries one copy of the revision and digests, inside the binding.
export function openingFrame(value, code) {
  const binding = skeleton(value);
  if (!binding || typeof code !== "string" || !DECISION_CODE_RE.test(code)) return null;
  const frame = Buffer.from(JSON.stringify({ schema: "strict-approval-offer/v1", binding, code }) + "\n");
  return frame.length <= PIPE_BUF ? frame : null;
}

// Consume one complete line from the private authority pipe before navigation.
// The caller must invalidate on *every* commit (even the same revision can
// exhaust attempts), lost update, retirement or pipe close.
export function openApprovalOffer(frame, expected) {
  try {
    if (!Buffer.isBuffer(frame) || frame.length > PIPE_BUF) return null;
    const first = skeleton(expected);
    if (!first) return null;
    const { code } = JSON.parse(frame.toString("utf8"));
    const canonical = openingFrame(first, code);
    if (!canonical || !canonical.equals(frame)) return null;
    const { revision, reviewVersion, captureVersion } = first;
    let entry = Object.freeze({ code, revision, reviewVersion, captureVersion });
    function invalidate() { entry = null; }
    function read(current, page, uncertain) {
      if (!entry) return null;
      const state = skeleton(current);
      const binding = types.isProxy(page) ? null : parseStrictCaptureBinding(page);
      if (uncertain !== false || !state || !binding || binding.phase !== "scaffold" ||
          Object.keys(first).some(key => state[key] !== first[key] ||
            (key !== "revision" && key !== "phase" && binding[key] !== first[key]))) {
        invalidate();
        return null;
      }
      // The page must establish the notes declaration independently. A code
      // can never clear pendingNotes or supply an answer about a lost reply.
      return parseDecisionCodes({ approve: entry }, { binding });
    }
    return Object.freeze({ read, invalidate });
  } catch { return null; }
}
