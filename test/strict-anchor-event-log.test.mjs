// #99/X11: file-backed recovery event log on disposable ext4 directories.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { anchorHeadOf, serializeAnchorHead } from "../lib/strict-anchor-head.mjs";
import { createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";
import { createAnchorRecovery } from "../lib/strict-anchor-recovery.mjs";
import { MAX_ANCHOR_EVENT_LOG_BYTES, contextEvents, parseAnchorEventLog, serializeAnchorEventLog } from "../lib/strict-anchor-event-log.mjs";
import { createAnchorEventLog, openAnchorFileStore } from "../lib/strict-anchor-file-store.mjs";
import { anchorDirectory, anchorStoreTest } from "./strict-anchor-file-fixture.mjs";

const ID = "a".repeat(64), T1 = "1".repeat(64), LOG = "c".repeat(64), CTX = "proj/s1";
const authority = n => ({ journal: Array.from({ length: n }, (_, i) => ({ intent: { requestId: `r${i}` } })) });
const text = n => serializeAnchorHead(anchorHeadOf("authority", authority(n)));
const CANCEL = { type: "cancel-pending", instanceId: ID, token: T1, at: 1 };
const RETIRE = { type: "retire", instanceId: ID, head: text(0), at: 1 };
const REANCHOR = { type: "reanchor", instanceId: ID, code: "rollback-detected", from: text(3), to: text(1), at: 1 };
const ADOPT = { ...REANCHOR, type: "adopt", code: "anchor-missing", from: null };
const FAST = { fsyncSync() {} }; // for setup and checks that are not about durability
const open = (dir, io = FAST, over = {}) => openAnchorFileStore(dir, { contextKey: CTX, kind: "authority", eventLogId: LOG, ...over }, io);
const events = dir => { const s = open(dir); return s.withLock(() => s.readEvents(CTX)); };
const retire = store => createAnchorRecovery(store, { now: () => 1 }).retireContext({ contextKey: CTX });
const reanchor = (store, confirm = () => true) => createAnchorRecovery(store, { now: () => 1 }).reanchor({ kind: "authority", instanceId: ID, contextKey: CTX,
  snapshot: { state: "valid", record: authority(1) }, confirm, prove() {} });
const code = value => error => { assert.equal(error.code, value, error.stack); return true; };
function provision(t, n, pending = false) {
  const dir = anchorDirectory(t), s = open(dir);
  createAnchorEventLog(dir, LOG, FAST);
  s.withLock(() => {
    if (pending) s.writePending(CTX, { instanceId: ID, token: T1, initialHead: text(0) });
    s.writeEntry(CTX, { status: "live", instanceId: ID, head: anchorHeadOf("authority", authority(n)) });
  });
  return dir;
}
const status = dir => { const s = open(dir); return s.withLock(() => [s.readEntry(ID).status, s.readEntry(ID).head.prefixes.journal.count, s.readPending(CTX) !== null]); };

test("the format accepts only exact events, and no prefix or single changed byte of a log parses", () => {
  const all = [CANCEL, RETIRE, REANCHOR, ADOPT].map(event => ({ contextKey: CTX, event }));
  const bytes = serializeAnchorEventLog(LOG, all);
  assert.deepEqual(parseAnchorEventLog(bytes, LOG), all);
  for (let n = 0; n < bytes.length; n++) {
    assert.throws(() => parseAnchorEventLog(bytes.subarray(0, n), LOG), undefined, `prefix ${n}`);
    const changed = Buffer.from(bytes); changed[n] ^= 1;
    assert.throws(() => parseAnchorEventLog(changed, LOG), undefined, `byte ${n}`);
  }
  assert.throws(() => parseAnchorEventLog(Buffer.concat([bytes, Buffer.from("\n")]), LOG));
  assert.throws(() => parseAnchorEventLog(bytes, ID), /invalid anchor event log/);
  for (const event of [null, {}, { ...RETIRE, type: "other" }, { type: "toString", instanceId: ID, at: 1 }, { ...CANCEL, type: ["cancel-pending"] }, { ...RETIRE, extra: 1 }, { ...RETIRE, at: -1 }, { ...RETIRE, head: "{}" },
    { ...RETIRE, instanceId: "x" }, { ...CANCEL, token: undefined }, { ...REANCHOR, from: null }, { ...ADOPT, from: text(0) }, { ...REANCHOR, code: "store-missing" }]) {
    assert.throws(() => serializeAnchorEventLog(LOG, [{ contextKey: CTX, event }]), undefined, JSON.stringify(event));
  }
  assert.throws(() => serializeAnchorEventLog(LOG, [{ contextKey: "", event: RETIRE }]), /invalid anchor event/);
  assert.throws(() => serializeAnchorEventLog(LOG, [{ contextKey: CTX, event: RETIRE, extra: 1 }]), /invalid anchor event record/);
  // Same content as the context's previous event, other contexts aside.
  const list = [CANCEL, { ...CANCEL, at: 2 }, { ...CANCEL, token: LOG }, RETIRE, CANCEL].map(event => ({ contextKey: CTX, event }));
  list.splice(1, 0, { contextKey: "other", event: RETIRE });
  assert.deepEqual(contextEvents(list, CTX).map(event => event.repeats), [false, true, false, false, false]);
});

anchorStoreTest("the log is opt-in, created once, and kept per context", t => {
  const dir = provision(t, 2);
  assert.throws(() => createAnchorRecovery(open(dir, FAST, { eventLogId: undefined }), { now: () => 1 }), /lacks checkEvents/);
  const before = fs.readFileSync(path.join(dir, "events"));
  for (const id of [LOG, ID]) assert.throws(() => createAnchorEventLog(dir, id), code("ANCHOR_REFUSED"));
  assert.deepEqual(fs.readFileSync(path.join(dir, "events")), before);
  const s = open(dir);
  for (const call of [() => s.readEvents(CTX), () => s.appendEvent(CTX, RETIRE)]) assert.throws(call, code("ANCHOR_REFUSED")); // no lock
  s.withLock(() => {
    for (const call of [() => s.readEvents("x"), () => s.appendEvent("x", RETIRE), () => s.appendEvent(CTX, { type: "x" })]) assert.throws(call, code("ANCHOR_REFUSED"));
  });
  retire(s);
  assert.deepEqual(events(dir), [{ ...RETIRE, head: text(2), repeats: false }]);
  const other = open(dir, FAST, { contextKey: "other" });
  assert.deepEqual(other.withLock(() => other.readEvents("other")), []);
});

// A valid log of another context's events, with exactly `free` bytes left.
const size = list => serializeAnchorEventLog(LOG, list).length;
function logWithRoom(free) {
  const record = n => ({ contextKey: "c".repeat(n), event: RETIRE }), target = MAX_ANCHOR_EVENT_LOG_BYTES - free;
  const each = size([record(8000), record(8000)]) - size([record(8000)]), small = each - 8000;
  const list = Array(Math.floor((target - size([])) / each) - 1).fill(record(8000));
  list.push(record(4000));
  for (let left = target - size(list); left > 0; left = target - size(list)) list.push(record(Math.min(left > each ? 4000 : 8000, left - small)));
  assert.equal(size(list), target);
  return serializeAnchorEventLog(LOG, list);
}

anchorStoreTest("every event of an operation must fit before anything changes", t => {
  const room = list => size([RETIRE, ...list].map(event => ({ contextKey: CTX, event }))) - size([{ contextKey: CTX, event: RETIRE }]);
  for (const [run, setup, need, changed] of [[retire, [0, true], room([CANCEL, RETIRE]), ["retired", 0, false]],
    [reanchor, [3, false], room([REANCHOR]), ["live", 1, false]]]) {
    const dir = provision(t, ...setup), file = path.join(dir, "events"), before = status(dir);
    for (const free of [need - 1, room([CANCEL]), 0]) {
      const bytes = logWithRoom(Math.min(free, need - 1)); fs.writeFileSync(file, bytes);
      for (let i = 0; i < 2; i++) assert.throws(() => run(open(dir)), code("ANCHOR_REFUSED"), `${free} of ${need}`);
      assert.deepEqual(status(dir), before);
      assert.ok(fs.readFileSync(file).equals(bytes));
    }
    fs.writeFileSync(file, logWithRoom(need));
    run(open(dir));
    assert.deepEqual(status(dir), changed);
    assert.equal(fs.statSync(file).size, MAX_ANCHOR_EVENT_LOG_BYTES);
  }
});

anchorStoreTest("re-anchor checks the log before asking the human, and again before writing", t => {
  for (const early of [true, false]) {
    const dir = provision(t, 3), file = path.join(dir, "events"); let asked = 0;
    if (early) fs.unlinkSync(file);
    assert.throws(() => reanchor(open(dir), () => { asked++; fs.unlinkSync(file); return true; }), code("ANCHOR_REFUSED"));
    assert.equal(asked, early ? 0 : 1);
    assert.deepEqual(status(dir), ["live", 3, false]);
  }
});

anchorStoreTest("a missing, damaged, swapped or full log refuses recovery, changes nothing and is never repaired", t => {
  const file = dir => path.join(dir, "events");
  const damage = {
    missing: dir => fs.unlinkSync(file(dir)), empty: dir => fs.writeFileSync(file(dir), ""),
    truncated: dir => fs.truncateSync(file(dir), fs.statSync(file(dir)).size - 1),
    recreated: dir => { fs.unlinkSync(file(dir)); createAnchorEventLog(dir, T1, FAST); },
    symlink: dir => { fs.renameSync(file(dir), `${dir}-log`); fs.symlinkSync(`${dir}-log`, file(dir)); },
    mode: dir => fs.chmodSync(file(dir), 0o640),
    full: dir => fs.writeFileSync(file(dir), logWithRoom(0)),
  };
  const bytes = dir => { try { return fs.readFileSync(file(dir), "latin1"); } catch { return null; } };
  for (const [name, hurt] of Object.entries(damage)) {
    const dir = provision(t, 3, true); hurt(dir);
    const before = [bytes(dir), status(dir)];
    assert.throws(() => retire(open(dir)), code("ANCHOR_REFUSED"), name);
    if (name === "full") assert.deepEqual(events(dir), []);
    else assert.throws(() => events(dir), code("ANCHOR_REFUSED"), name);
    assert.deepEqual([bytes(dir), status(dir)], before, name);
    // Ordinary reads don't use the log.
    assert.deepEqual(createAnchorCoordinator(open(dir)).verifyRead({ kind: "authority", instanceId: ID, contextKey: CTX,
      snapshot: { state: "valid", record: authority(3) }, locked: true, prove() {} }), { action: "accept" }, name);
    assert.throws(() => reanchor(open(dir)), code("ANCHOR_REFUSED"), name);
    assert.equal(status(dir)[1], 3, name);
  }
});

// Stops at the nth sync or rename: that call and every later one fails. A rename
// may or may not have happened. The lock is then cleared, as the host would.
function stopAt(n, renamed) {
  let calls = 0;
  const io = { stopped: false, fsyncSync: step(() => {}), renameSync: step(fs.renameSync, renamed) };
  function step(real, effect = false) {
    return (...args) => {
      const first = !io.stopped && ++calls === n;
      if (first) io.stopped = true;
      if (!io.stopped || (first && effect)) real(...args);
      if (io.stopped) throw Error("stopped");
    };
  }
  return io;
}

anchorStoreTest("recovery stopped at any sync or rename: the event comes first, and a re-run finishes without losing it", t => {
  const rows = [["retire", retire, [0, true], ["cancel-pending", "retire"], ["retired", 0, false]],
    ["re-anchor", reanchor, [3, false], ["reanchor"], ["live", 1, false]]];
  for (const [name, run, setup, types, done] of rows) for (const renamed of [false, true]) {
    let repeated = 0;
    for (let n = 1; ; n++) {
      const dir = provision(t, ...setup), io = stopAt(n, renamed), label = `${name} ${n} ${renamed}`;
      try { run(open(dir, io)); } catch (error) { assert.ok(io.stopped, error.stack); }
      if (!io.stopped) { assert.ok(n > 10, label); break; }
      fs.rmSync(path.join(dir, ".anchor-lock"), { recursive: true, force: true });
      const [entry, at, pending] = status(dir), seen = events(dir).map(event => event.type);
      if (setup[1] && !pending) assert.ok(seen.includes("cancel-pending"), label);
      if (entry === "retired") assert.ok(seen.includes("retire"), label);
      if (at === 1) assert.ok(seen.includes("reanchor"), label);
      run(open(dir));
      assert.deepEqual(status(dir), done, label);
      const after = events(dir);
      assert.deepEqual(after.filter(event => !event.repeats).map(event => event.type), types, label);
      assert.ok(after.length >= seen.length && after.length <= types.length + 1, label);
      repeated += after.length - types.length;
    }
    assert.ok(repeated > 0, `${name}: some stops record an event twice`);
  }
});

anchorStoreTest("an event whose sync fails is an unknown outcome and stops the write it describes", t => {
  const dir = provision(t, 2), s = open(dir); let armed = false, calls = 0;
  const failing = open(dir, { fsyncSync() { if (armed && ++calls === 2) throw Error("EIO"); } }); // 1: temp file, 2: directory
  assert.throws(() => retire({ ...failing, appendEvent(...args) { armed = true; try { failing.appendEvent(...args); } finally { armed = false; } } }),
    code("ANCHOR_OUTCOME_UNKNOWN"));
  assert.deepEqual(status(dir), ["live", 2, false]);
  assert.equal(s.withLock(() => s.readEvents(CTX)).length, 1);
});
