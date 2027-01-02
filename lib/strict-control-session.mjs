// One host-owned console per generation. The caller owns the PTY, private
// command channel, challenge pipes, synchronous writers and lifetime bound.
import { randomUUID } from "node:crypto";
import { createControlInput } from "./strict-control-input.mjs";
import { createControlConsole, CONSOLE_COPY } from "./strict-control-console.mjs";

export function createControlSession({ authority, write, newRequestId = randomUUID, approvalOnly = false, onEnd }) {
  if (typeof write !== "function") throw new TypeError("terminal writer required");
  if (onEnd !== undefined && typeof onEnd !== "function") throw new TypeError("invalid end reporter");
  const input = createControlInput();
  const control = createControlConsole({ authority, newRequestId, approvalOnly, stopsAgent: onEnd !== undefined });
  let ended = false;
  let closed = false, pending = Promise.resolve(), queued = 0, commands = 0;

  // A state read and a typed decision share a one-request-at-a-time channel.
  // Bound retained input even when the authority stalls. Any failed operation
  // poisons the queue, so a later observation cannot hide the failure.
  function schedule(operation) {
    if (closed || queued >= 16) {
      closed = true;
      throw new Error("control session unavailable");
    }
    queued++;
    pending = pending.then(() => {
      if (!closed) return operation();
    }).finally(() => { queued--; });
    return pending;
  }

  return Object.freeze({
    banner: control.banner,
    async push(chunk) {
      if (closed) throw new Error("control session unavailable");
      try {
        const events = input.push(chunk);
        if (!events.length) return;
        // Decide at submission, not after the previous operation settles.
        // Never keep a second decision or a pre-submitted yes for later.
        const line = events.length === 1 && events[0].type === "line" ? events[0].text : null;
        const busy = commands > 0 && line !== null && !/^ *(help|status)( |$)/i.test(line);
        commands++;
        await schedule(async () => {
          if (busy) {
            control.cancelConfirmation();
            write(CONSOLE_COPY.busy + "\r\n");
            return;
          }
          const lines = await control.handle(line);
          // Before the text, so a terminal that stopped reading can't hold it back.
          if (!closed && !ended && onEnd && control.ended()) {
            ended = true;
            onEnd();
          }
          if (!closed && lines.length) write(lines.map(item => `${item}\r\n`).join(""));
        }).finally(() => { commands--; });
      } catch (error) {
        closed = true;
        throw error;
      }
    },
    // The host supplies a complete challenge only after EOF on its private pipe.
    async observe(challenge, report) {
      if (!Buffer.isBuffer(challenge) || challenge.length !== 32 || typeof report !== "function") {
        closed = true;
        throw new TypeError("invalid control observation");
      }
      const hex = challenge.toString("hex");
      await schedule(async () => {
        const state = await authority.state();
        if (!closed) report({ challenge: hex, state });
      });
    },
    async end() {
      closed = true;
      await pending;
      return input.end();
    },
  });
}
