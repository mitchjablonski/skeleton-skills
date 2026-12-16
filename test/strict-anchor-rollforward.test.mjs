// #99/X11: coordinator roll-forward and refusal-ordering guarantees (lib/strict-anchor-head.mjs + lib/strict-anchor-coordinator.mjs, MOCK-ONLY).
// Vector numbers refer to docs/strict-anti-rollback.md "Acceptance vectors":
// vectors 4, 5, and 32 over the fake anchor store and the file store.
import assert from "node:assert/strict";
import { anchorHeadOf, humanRecordInstanceId, journalInstanceId } from "../lib/strict-anchor-head.mjs";
import { coordinatorFor, onBothStores } from "./strict-anchor-file-fixture.mjs";

const T1 = "1".repeat(64);
const AUTHORITY_ID = "a".repeat(64);
const AUTHORITY_CTX = "proj/auth";
const HUMAN_CTX = "proj/human";
const JOURNAL_CTX = "proj/journal";
const VALID_POLICY = { policyVersion: 1, roundMismatchCap: 2, sessionMismatchCap: 4, commandCap: 16, authorityCap: 8 };

const valid = record => ({ state: "valid", record });
const headCount = entry => Object.values(entry.head.prefixes)[0]?.count;

const authority = n => ({
  journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })),
});
const human = (n, finalOutput) => ({
  initial: { epoch: { epochId: "e0", keyHex: "aa" } },
  policy: VALID_POLICY,
  commands: Array.from({ length: n }, (_, i) => ({ command: { requestId: `c${i}` }, at: i })),
  ...(finalOutput === undefined ? {} : { finalOutput }),
});
const intent = (i, next = `v${i}`) => ({ requestId: `p${i}`, previous: i ? `v${i - 1}` : null, next });
const journal = (n, pending = null, overrides = {}) => ({
  format: 2,
  projectId: "proj",
  entries: Array.from({ length: n }, (_, i) => overrides[i] ?? intent(i)),
  pending,
});

function fakeAnchor() {
  const entries = new Map(), pending = new Map(), log = [];
  let locked = false;
  const inLock = name => { if (!locked) throw Error(`${name} outside the anchor lock`); };
  return {
    entries, pending, log, isLocked: () => locked,
    withLock(fn) {
      if (locked) throw Error("anchor lock is not reentrant");
      locked = true;
      try { return fn(); } finally { locked = false; }
    },
    readEntry(id) { inLock("readEntry"); return entries.get(id) ?? null; },
    readPending(ctx) { inLock("readPending"); return pending.get(ctx) ?? null; },
    readLiveEntries(ctx) { inLock("readLiveEntries"); return [...entries.values()].filter(e => e.status === "live" && e.ctx === ctx); },
    writeEntry(ctx, entry) {
      inLock("writeEntry");
      log.push(["writeEntry", entry.instanceId, headCount(entry)]);
      entries.set(entry.instanceId, { ...entry, ctx });
    },
    writePending(ctx, p) { inLock("writePending"); log.push(["writePending", p.instanceId]); pending.set(ctx, p); },
    clearPending(ctx, p) { inLock("clearPending"); assert.deepEqual(pending.get(ctx), p); log.push(["clearPending", p.instanceId]); pending.delete(ctx); },
  };
}

function enrollAndAdvance(coordinator, { kind, contextKey, instanceId, initialRecord, advanceTo }) {
  assert.deepEqual(
    coordinator.enroll({ kind, contextKey, instanceId, token: T1, initialRecord, storeAbsent: () => true, create: () => {}, prove: () => {} }),
    { action: "accept" },
  );
  if (advanceTo) {
    assert.deepEqual(
      coordinator.verifyRead({ kind, instanceId, contextKey, snapshot: valid(advanceTo), locked: true, prove: () => {} }),
      { action: "accept" },
    );
  }
}

const bothStores = onBothStores(fakeAnchor);

bothStores("human finalOutput crash rolls forward with unchanged command count (vector 4)", newAnchor => {
  const anchor = newAnchor();
  const coordinator = coordinatorFor(anchor);
  const id = humanRecordInstanceId(human(0));
  enrollAndAdvance(coordinator, {
    kind: "human",
    contextKey: HUMAN_CTX,
    instanceId: id,
    initialRecord: human(0),
    advanceTo: human(2),
  });
  assert.equal(anchor.entries.get(id).head.state.finalOutput, null);

  const F = { requestId: "fin", digest: "d1" };
  const G = { requestId: "fin", digest: "d2" };
  const withFinal = human(2, F);

  // Unlocked read sees the later point but never proves or advances.
  anchor.log.length = 0;
  let unlockedProved = false;
  assert.deepEqual(
    coordinator.verifyRead({ kind: "human", instanceId: id, contextKey: HUMAN_CTX, snapshot: valid(withFinal), locked: false, prove: () => { unlockedProved = true; } }),
    { action: "retry" },
  );
  assert.equal(unlockedProved, false);
  assert.deepEqual(anchor.log, []);

  // Failed durability proof leaves finalOutput unset in the anchor.
  assert.deepEqual(
    coordinator.verifyRead({ kind: "human", instanceId: id, contextKey: HUMAN_CTX, snapshot: valid(withFinal), locked: true, prove: () => { throw Error("EIO"); } }),
    { action: "refuse", code: "store-unsynced", reason: "roll-forward" },
  );
  assert.equal(anchor.entries.get(id).head.state.finalOutput, null);
  assert.deepEqual(anchor.log, []);

  // Locked read proves durability outside the lock before rolling forward.
  const order = [];
  assert.deepEqual(
    coordinator.verifyRead({
      kind: "human",
      instanceId: id,
      contextKey: HUMAN_CTX,
      snapshot: valid(withFinal),
      locked: true,
      prove: () => { order.push([anchor.isLocked(), anchor.log.length]); },
    }),
    { action: "accept" },
  );
  assert.deepEqual(order, [[false, 0]]);
  assert.deepEqual(anchor.log, [["writeEntry", id, 2]]);
  const expectedHead = anchorHeadOf("human", withFinal);
  assert.deepEqual(anchor.entries.get(id).head, expectedHead);
  assert.notEqual(expectedHead.state.finalOutput, null);

  // Re-reading at (2, F) accepts cleanly; restoring (2, null) or diverging F refuses.
  anchor.log.length = 0;
  assert.deepEqual(
    coordinator.verifyRead({ kind: "human", instanceId: id, contextKey: HUMAN_CTX, snapshot: valid(withFinal), locked: true, prove: () => {} }),
    { action: "accept" },
  );
  assert.deepEqual(anchor.log, []);
  assert.deepEqual(
    coordinator.verifyRead({ kind: "human", instanceId: id, contextKey: HUMAN_CTX, snapshot: valid(human(2)), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "finalOutput-behind" },
  );
  assert.deepEqual(
    coordinator.verifyRead({ kind: "human", instanceId: id, contextKey: HUMAN_CTX, snapshot: valid(human(2, G)), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "finalOutput-diverged" },
  );
  assert.deepEqual(anchor.log, []);

  // Later command with the same finalOutput still rolls forward.
  assert.deepEqual(
    coordinator.verifyRead({ kind: "human", instanceId: id, contextKey: HUMAN_CTX, snapshot: valid(human(3, F)), locked: true, prove: () => {} }),
    { action: "accept" },
  );
  assert.deepEqual(anchor.log, [["writeEntry", id, 3]]);
});

bothStores("publication journal begin and complete crashes roll forward across the coordinator (vector 5)", newAnchor => {
  const anchor = newAnchor();
  const coordinator = coordinatorFor(anchor);
  const id = journalInstanceId(Buffer.alloc(32, 7), "proj");
  enrollAndAdvance(coordinator, {
    kind: "journal",
    contextKey: JOURNAL_CTX,
    instanceId: id,
    initialRecord: journal(0),
    advanceTo: journal(2),
  });
  assert.equal(anchor.entries.get(id).head.state.pending, null);

  const P = intent(2), Q = intent(2, "other");
  const atBegin = journal(2, P);

  // Stage 1 crash: journal begin set pending P with entries.length still 2.
  anchor.log.length = 0;
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(atBegin), locked: false, prove: () => {} }),
    { action: "retry" },
  );
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(atBegin), locked: true, prove: () => { throw Error("EIO"); } }),
    { action: "refuse", code: "store-unsynced", reason: "roll-forward" },
  );
  assert.deepEqual(anchor.log, []);

  const beginOrder = [];
  assert.deepEqual(
    coordinator.verifyRead({
      kind: "journal",
      instanceId: id,
      contextKey: JOURNAL_CTX,
      snapshot: valid(atBegin),
      locked: true,
      prove: () => { beginOrder.push([anchor.isLocked(), anchor.log.length]); },
    }),
    { action: "accept" },
  );
  assert.deepEqual(beginOrder, [[false, 0]]);
  assert.deepEqual(anchor.log, [["writeEntry", id, 2]]);
  assert.deepEqual(anchor.entries.get(id).head, anchorHeadOf("journal", atBegin));
  assert.notEqual(anchor.entries.get(id).head.state.pending, null);

  // Restoring to before begin or with a different pending intent refuses.
  anchor.log.length = 0;
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(journal(2)), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "pending-behind" },
  );
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(journal(2, Q)), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "pending-mismatch" },
  );
  // Completing with a mismatched entry[2] (same requestId, different content) also refuses (vector 24).
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(journal(3, null, { 2: Q })), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "pending-mismatch" },
  );
  assert.deepEqual(anchor.log, []);

  // Stage 2 crash: complete moved pending P into entries[2] and cleared pending.
  const atComplete = journal(3);
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(atComplete), locked: false, prove: () => {} }),
    { action: "retry" },
  );
  const completeOrder = [];
  assert.deepEqual(
    coordinator.verifyRead({
      kind: "journal",
      instanceId: id,
      contextKey: JOURNAL_CTX,
      snapshot: valid(atComplete),
      locked: true,
      prove: () => { completeOrder.push([anchor.isLocked(), anchor.log.length]); },
    }),
    { action: "accept" },
  );
  assert.deepEqual(completeOrder, [[false, 0]]);
  assert.deepEqual(anchor.log, [["writeEntry", id, 3]]);
  assert.deepEqual(anchor.entries.get(id).head, anchorHeadOf("journal", atComplete));
  assert.equal(anchor.entries.get(id).head.state.pending, null);

  // Re-reading at complete accepts with zero writes; rolling back to begin refuses.
  anchor.log.length = 0;
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(atComplete), locked: true, prove: () => {} }),
    { action: "accept" },
  );
  assert.deepEqual(anchor.log, []);
  assert.deepEqual(
    coordinator.verifyRead({ kind: "journal", instanceId: id, contextKey: JOURNAL_CTX, snapshot: valid(atBegin), locked: true, prove: () => {} }),
    { action: "refuse", code: "rollback-detected", reason: "entries-behind" },
  );
});

bothStores("multi-store operation keeps first store's roll-forward when second store read refuses (vector 32)", newAnchor => {
  const F = { requestId: "fin", digest: "d1" };
  const P = intent(2);
  const humanId = humanRecordInstanceId(human(0));
  const journalId = journalInstanceId(Buffer.alloc(32, 7), "proj");

  const cases = [
    {
      name: "authority ahead count",
      first: {
        kind: "authority",
        contextKey: AUTHORITY_CTX,
        instanceId: AUTHORITY_ID,
        initial: authority(0),
        anchored: authority(2),
        durable: authority(4),
        expectedCount: 4,
      },
      second: {
        kind: "journal",
        contextKey: JOURNAL_CTX,
        instanceId: journalId,
        initial: journal(0),
        anchored: journal(2),
        failures: [
          { label: "rollback", snap: valid(journal(1)), prove: () => {}, expectedCode: "rollback-detected" },
          { label: "unsynced", snap: valid(journal(3)), prove: () => { throw Error("EIO"); }, expectedCode: "store-unsynced" },
        ],
      },
    },
    {
      name: "human finalOutput at equal command count",
      first: {
        kind: "human",
        contextKey: HUMAN_CTX,
        instanceId: humanId,
        initial: human(0),
        anchored: human(2),
        durable: human(2, F),
        expectedCount: 2,
      },
      second: {
        kind: "journal",
        contextKey: JOURNAL_CTX,
        instanceId: journalId,
        initial: journal(0),
        anchored: journal(2),
        failures: [
          { label: "rollback", snap: valid(journal(1)), prove: () => {}, expectedCode: "rollback-detected" },
          { label: "unsynced", snap: valid(journal(3)), prove: () => { throw Error("EIO"); }, expectedCode: "store-unsynced" },
        ],
      },
    },
    {
      name: "journal begin at equal entry count",
      first: {
        kind: "journal",
        contextKey: JOURNAL_CTX,
        instanceId: journalId,
        initial: journal(0),
        anchored: journal(2),
        durable: journal(2, P),
        expectedCount: 2,
      },
      second: {
        kind: "authority",
        contextKey: AUTHORITY_CTX,
        instanceId: AUTHORITY_ID,
        initial: authority(0),
        anchored: authority(2),
        failures: [
          { label: "rollback", snap: valid(authority(1)), prove: () => {}, expectedCode: "rollback-detected" },
          { label: "unsynced", snap: valid(authority(3)), prove: () => { throw Error("EIO"); }, expectedCode: "store-unsynced" },
        ],
      },
    },
  ];

  for (const c of cases) {
    for (const failure of c.second.failures) {
      const label = `${c.name} + second store ${failure.label}`;
      const anchor = newAnchor();
      const coordinator = coordinatorFor(anchor);
      enrollAndAdvance(coordinator, {
        kind: c.first.kind,
        contextKey: c.first.contextKey,
        instanceId: c.first.instanceId,
        initialRecord: c.first.initial,
        advanceTo: c.first.anchored,
      });
      enrollAndAdvance(coordinator, {
        kind: c.second.kind,
        contextKey: c.second.contextKey,
        instanceId: c.second.instanceId,
        initialRecord: c.second.initial,
        advanceTo: c.second.anchored,
      });
      anchor.log.length = 0;

      const first = coordinator.verifyRead({
        kind: c.first.kind,
        instanceId: c.first.instanceId,
        contextKey: c.first.contextKey,
        snapshot: valid(c.first.durable),
        locked: true,
        prove: () => {},
      });
      assert.deepEqual(first, { action: "accept" }, label);
      const second = coordinator.verifyRead({
        kind: c.second.kind,
        instanceId: c.second.instanceId,
        contextKey: c.second.contextKey,
        snapshot: failure.snap,
        locked: true,
        prove: failure.prove,
      });
      assert.equal(second.action, "refuse", label);
      assert.equal(second.code, failure.expectedCode, label);

      // First store keeps its single forward write (never reverted); second store stays at its anchored head.
      assert.deepEqual(anchor.log, [["writeEntry", c.first.instanceId, c.first.expectedCount]], label);
      assert.deepEqual(anchor.entries.get(c.first.instanceId).head, anchorHeadOf(c.first.kind, c.first.durable), label);
      assert.deepEqual(anchor.entries.get(c.second.instanceId).head, anchorHeadOf(c.second.kind, c.second.anchored), label);

      // Subsequent read accepts the rolled-forward durable state with zero writes; pre-roll-forward copy refuses.
      anchor.log.length = 0;
      assert.deepEqual(
        coordinator.verifyRead({
          kind: c.first.kind,
          instanceId: c.first.instanceId,
          contextKey: c.first.contextKey,
          snapshot: valid(c.first.durable),
          locked: true,
          prove: () => {},
        }),
        { action: "accept" },
        label,
      );
      assert.deepEqual(anchor.log, [], label);
      assert.equal(
        coordinator.verifyRead({
          kind: c.first.kind,
          instanceId: c.first.instanceId,
          contextKey: c.first.contextKey,
          snapshot: valid(c.first.anchored),
          locked: true,
          prove: () => {},
        }).code,
        "rollback-detected",
        `${label}: pre-roll-forward copy must still refuse`,
      );
    }
  }
});
