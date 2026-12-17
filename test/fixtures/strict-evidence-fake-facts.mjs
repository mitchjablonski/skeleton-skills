// FAKE facts for the lifecycle fixture. Nothing is observed. It has no `active`
// entry on purpose: that stays unreachable until every fact has a real source.
const FAKE_FACTS = Object.freeze([{ kind: "unverified", reason: "launcher-absent" }, { kind: "unsupported" }, { kind: "ended" }]);

/** Each sample() returns the next fake fact. The requester has no say in it. */
export function createFakeFactSource() {
  let next = 0;
  return Object.freeze({ sample: () => ({ ...FAKE_FACTS[Math.min(next++, FAKE_FACTS.length - 1)] }) });
}

/** Fake wall clock: the system monotonic clock from a fixed date, so both
 * processes agree. Some WSL hosts step the real one back by seconds, and the
 * evidence host then refuses the reply, as it should. */
export const fakeNow = () => Date.UTC(2026, 11, 16) + Number(process.hrtime.bigint() / 1_000_000n);
