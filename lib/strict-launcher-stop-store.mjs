// #75: one-shot Node side of lib/strict-launcher-stop-store.py. Outside host only.
// The supervisor sends one frame on stdin and enforces the deadline. Anything but the
// one exact reply, a lost one included, leaves the outcome unknown. Never retried.
import fs from "node:fs";
import { withProtectedStopStore } from "./strict-protected-history.mjs";
import { claimNextStopGeneration, openStrictStopReceiptRetirement } from "./strict-stop-receipt-store.mjs";

const MAX_FRAME = 64 * 1024;
const OPERATIONS = {
  claim: ({ instanceId }, dir, context) => {
    const generationSequence = claimNextStopGeneration(dir, context, instanceId);
    return generationSequence === null ? null : { generationSequence };
  },
  // `observed` holds what the stop owner proved about the namespace it owned.
  retire: ({ observed }, dir, context) => {
    const { format, retirementKind, ...observation } = observed;
    const { bootId, pidNs, sinceTicks, outer, init, generationSequence } = observation;
    const done = openStrictStopReceiptRetirement(dir, context, { readQuiescence: () => observation })
      .retireGeneration({ format, ...context, generationSequence, bootId, pidNs, sinceTicks, outer, init, retirementKind });
    return done.retired === true ? { retiredGeneration: done.generationSequence } : null;
  },
};

try {
  const frame = fs.readFileSync(0);
  if (frame.length > MAX_FRAME) throw Error("frame too large");
  const { operation, plan, context, ...rest } = JSON.parse(frame);
  if (!Object.hasOwn(OPERATIONS, operation)) throw Error("unknown operation");
  let reply = null;
  const status = withProtectedStopStore(plan, context, (dir, own) => {
    reply = OPERATIONS[operation](rest, dir, own);
    return reply !== null;
  });
  if (status !== "history-checked") throw Error("refused");
  fs.writeSync(1, JSON.stringify(reply));
} catch {
  process.exitCode = 1; // No path or store error leaves this process.
}
