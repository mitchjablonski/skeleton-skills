// Private startup frame for one approval run. No storage or command capability
// in the receiver. Only the owning launcher can establish pipe provenance.
import { types } from "node:util";
import { authorityBinding } from "./strict-authority-binding.mjs";
import { DECISION_CODE_RE, parseDecisionCodes } from "./strict-decision-codes.mjs";
import { parseAuthorityState } from "./strict-protocol.mjs";

const PIPE_BUF = 4096; // Linux atomic pipe write

function skeleton(value) {
  const state = types.isProxy(value) ? null : parseAuthorityState(value);
  return state?.protocolVersion === 2 && state.phase === "skeleton" &&
    !Object.is(state.revision, -0) ? authorityBinding(state) : null;
}

// Compare the page directly to the selected state. The page replaces revision
// with pendingNotes and calls the skeleton phase scaffold.
function matchingPage(page, first) {
  if (!page || typeof page !== "object" || types.isProxy(page) || Array.isArray(page) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(page))) return null;
  const { revision, ...snapshot } = first;
  const binding = { ...snapshot, phase: "scaffold", pendingNotes: null };
  if (Reflect.ownKeys(page).length !== Object.keys(binding).length) return null;
  for (const key of Object.keys(binding)) {
    const field = Object.getOwnPropertyDescriptor(page, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    if (key === "pendingNotes" && typeof field.value === "boolean") binding.pendingNotes = field.value;
    else if (key === "pendingNotes" || field.value !== binding[key]) return null;
  }
  return binding;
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
      const binding = matchingPage(page, first);
      if (uncertain !== false || !state || !binding ||
          Object.keys(first).some(key => state[key] !== first[key])) {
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
