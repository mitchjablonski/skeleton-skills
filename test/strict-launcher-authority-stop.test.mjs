// #75: the real agent, stop and restart phases over the authority, and its receipt store.
// The harness says what is real here. Strict stays unverified.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { checkEndedHistory, checkProtectedStopReceipt, reopenSelectedHistory } from "../lib/strict-protected-history.mjs";
import { FILL, authority } from "./fixtures/strict-launcher-authority.mjs";
import { ROOT, test } from "./fixtures/strict-launcher-history.mjs";

test("the real agent phase starts nothing unless the lease is still held, also after a restart", t => {
  const f = authority(t), stops = f.stops();
  assert.deepEqual(f.launch(String.raw`${FILL}
result = [attempt(refuse_in=1), attempt(), attempt(restarts=1), attempt(change_in=1), attempt(restarts=1, change_in=2)]`),
  [[["agent", "evidence-invalid", "stopped"], 1, "closed", null], [null, 1, "closed", null], [null, 2, "closed", null],
    [["agent", "evidence-invalid", "retained"], 0, "open", true], [["agent", "evidence-invalid", "retained"], 1, "open", true]]);
  // The launches refused before registration left no gap, and every stopped one its tombstone.
  const { highestGeneration, activeGeneration, retiredGenerations, receipts } = stops.read();
  assert.deepEqual([highestGeneration, activeGeneration, receipts], [4, null, []]);
  assert.deepEqual(retiredGenerations.map(r => [r.generationSequence, r.retirementKind, r.quiescenceKind, r.wrapperExit.code]),
    [1, 2, 3, 4].map(n => [n, "checkpoint-restart", "non-finalizing-graceful", 0]));
});

test("an authority that never answers holds a finalizing stop for a third of its time at most", t => {
  const f = authority(t), stops = f.stops();
  // It revokes, then hangs instead of saying what it settled.
  f.worker(`const write = fs.writeSync; mock.method(fs, "writeSync", (fd, text) => {
    if (fd === 0 && text.includes('"history":')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    return write(fd, text); });`);
  const [[found, started, lease], times] = f.launch(String.raw`${FILL}
result = [attempt(restarts=1, ending="both", stays=True), times]`);
  // The authority had to be killed, so its exit proves nothing about what it left.
  assert.deepEqual([found, started, lease], [["stop", "store-outcome-unknown", "unproven"], 1, "open"]);
  const [[begun, left], [killed, exit]] = [times.stop, times.killed], waited = killed - begun;
  assert.equal(exit, null); // The agent was running until then.
  assert.ok(waited > left / 3 - 1 && waited < left / 2, `waited ${waited} of ${left}`);
  // The stop's share is two thirds of what was left, not of the whole phase.
  assert.ok(times.proof > 0 && times.proof <= (left - waited) * 2 / 3 + 0.1, `${times.proof} after ${waited} of ${left}`);
  const { highestGeneration, activeGeneration, receipts, retiredGenerations } = stops.read();
  assert.deepEqual([highestGeneration, activeGeneration, receipts, retiredGenerations], [1, 1, [], []]);
  assert.deepEqual([fs.readdirSync(stops.requests), times.captured], [[], undefined]);
});

test("a stop finalizes only for a confirmed end and a revoked authority together, and only once", t => {
  const run = (ending, { fault = "", ...how } = {}) => {
    const f = authority(t), stops = f.stops();
    if (fault) fs.writeFileSync(f.extra.stops.worker, fs.readFileSync(f.extra.stops.worker, "utf8").replace("await import", `${fault}\nawait import`));
    const args = Object.entries(how).map(([name, value]) => `, ${name}=${value ? "True" : "False"}`).join("");
    const [found, started, lease] = f.launch(String.raw`${FILL}
result = attempt(restarts=1, ending=${ending ? JSON.stringify(ending) : "None"}${args})`);
    const { highestGeneration, activeGeneration, receipts, retiredGenerations } = stops.read();
    return { f, stops, found, started, lease, receipts, requests: fs.readdirSync(stops.requests).length,
      generations: [highestGeneration, activeGeneration, receipts.length, retiredGenerations.length] };
  };
  const done = run("both");
  // The lease stays open, so the launcher can't call this clean, though the receipt is there.
  // After a stop that succeeded, it calls any release that failed "unproven".
  assert.deepEqual([done.found, done.started, done.lease], [["stop", "store-outcome-unknown", "unproven"], 1, "open"]);
  assert.deepEqual([done.generations, done.requests], [[1, null, 1, 0], 1]);
  const [receipt] = done.receipts;
  assert.deepEqual([receipt.stopKind, receipt.generationSequence, receipt.members.map(m => m.role)],
    ["finalization-graceful", 1, ["init", "worker"]]);
  assert.notEqual(receipt.finalCaptureVersion, done.f.pin.captureVersion);
  assert.match(JSON.stringify(done.f.captures.get(receipt.finalCaptureVersion)), /completed/);
  const kept = fs.readFileSync(path.join(done.stops.requests, fs.readdirSync(done.stops.requests)[0]));
  const { instance } = done.f.extra.stops;
  assert.equal(kept.subarray(0, 65).toString(), instance + "\n");
  assert.equal(checkProtectedStopReceipt(done.f.plan, instance, kept.subarray(65)), "history-checked");

  const nothing = [1, 1, 0, 0]; // Still active: an operator decides.
  // These stops fail, so teardown decides: "retained" once every exit is proven. The authority's isn't
  // if it settled something other than what was asked.
  for (const [ending, how, generations = nothing, requests = 0, cleanup = "retained"] of [
    ["frame", {}, nothing, 0, "unproven"], ["revoked", {}, nothing, 0, "unproven"], ["partial", {}],
    ["both", { no_client: true }], ["both", { other_capture: true }],
    // The launcher owns the capture's worker too: none is left behind, and nothing is recorded.
    ["both", { slow_capture: true }],
    // The slot is taken before the reply is lost. No writer starts.
    ["both", { fault: 'const write = fs.writeSync; mock.method(fs, "writeSync", (fd, text) => { if (fd === 1 && text.includes("retained")) process.exit(1); return write(fd, text); });' },
      nothing, 1],
    // The launcher owns that writer, so none is left behind when it returns.
    ["both", { slow_writer: true }, nothing, 1],
  ]) {
    const name = `${ending} ${Object.keys(how)}`, got = run(ending, how);
    assert.deepEqual([got.found, got.started, got.lease], [["stop", "store-outcome-unknown", cleanup], 1, "open"], name);
    assert.deepEqual([got.generations, got.requests], [generations, requests], name);
  }
  // The control: nobody ended it, so it restarts.
  const plain = run(null);
  assert.deepEqual([plain.found, plain.started, plain.lease, plain.generations, plain.requests], [null, 2, "closed", [2, null, 0, 2], 0]);
});

test("an ended session retires only when asked for as ended, and a live one never does", t => {
  const python = use => authority(t).launch(String.raw`
def use(c, made, console):
    ${use}
assert launch(use, cleanup="unproven") == "opened"
result = None`);
  const end = 'assert console.call("endSession", requestId="end")["kind"] == "admissions-revoked"';
  authority(t).launch(String.raw`
def use(c, made, console):
    ${end}
    found = made["retire"](10, ended=True)
    assert found == {"schema": "strict-launcher-ended-authority/v1", "settled": True, "binding": D["binding"], "code": None}, found
    assert made["process"].returncode == 0
    plain = made["retire"](10)
    assert (plain["settled"], plain["binding"], plain["schema"]) == (False, None, "strict-launcher-authority-retirement/v1"), plain
# "unproven" would mean that teardown did not take the ended answer. Only the lease is left.
assert launch(use, cleanup="retained") == "opened" and record()["status"] == "open", record()
result = None`);
  python(String.raw`found = made["retire"](10, ended=True)
    assert (found["settled"], found["binding"], found["code"]) == (False, None, "history-unsettled"), found`);
  python(end);
  // The two checks never share an answer, so neither can pass for the other.
  const f = authority(t), both = () => [reopenSelectedHistory(f.plan, f.pin).status, checkEndedHistory(f.plan, f.pin)];
  assert.deepEqual(both(), ["history-checked", "history-reconciliation-required"]);
  f.launch(String.raw`
def use(c, made, console):
    ${end}
assert launch(use, cleanup="unproven") == "opened"
result = None`);
  assert.deepEqual(both(), ["history-reconciliation-required", "history-ended"]);
});

test("a launch claims the next receipt generation once, and never one that is already active", t => {
  const f = authority(t), stops = f.stops();
  const python = body => f.launch(String.raw`
open_stops = runpy.run_path("lib/strict-launcher-stop-store.py")["open_stop_store"]
retirement = runpy.run_path("lib/strict-supervisor-handoff.py")
def opened(**changes):
    return open_stops(D["node"]["path"], D["plan"], {**D["binding"], **changes.pop("selection", {})},
                      changes.pop("instance", D["stops"]["instance"]), worker=D["stops"]["worker"])
def refused(call, *args):
    try:
        return call(*args)
    except Exception as error:
        return type(error).__name__
def observed(store, **changes):
    member = retirement["FinalizationMember"]
    proof = retirement["FinalizationProof"](None, "12345678-1234-4234-8234-123456789abc", "pid:[123]", 1, 40, 2,
                                            (member("init", 41, 3), member("worker", 42, 4)))
    return {**retirement["generation_retirement"](store.context, store.sequence or 1, "graceful", proof, 143, 5), **changes}
${body}`);
  const before = stops.read();
  // Not the pinned store, another round, or nothing registered: nothing is written.
  assert.deepEqual(python(String.raw`
result = [refused(opened(instance="0" * 64).register, 20), refused(opened(selection={"reviewRoundId": "other"}).register, 20),
          refused(lambda: (lambda s: s.retire(observed(s), 20))(opened())), refused(opened().register, 0), refused(opened().register, -1)]`),
  ["StopUnproven", "StopUnproven", false, "RuntimeError", "RuntimeError"]);
  assert.deepEqual(stops.read(), before);
  // One claim per launch, and only its own generation can be retired.
  assert.deepEqual(python(String.raw`
store = opened()
result = [store.register(20), refused(store.register, 20), refused(store.retire, observed(store, generationSequence=2), 20)]`),
  [1, "RuntimeError", false]);
  const stale = stops.read();
  assert.equal(stale.activeGeneration, 1);
  // registerGeneration(1) would accept this stale record as its own. A fresh launch must not.
  assert.deepEqual(stops.handle.registerGeneration(1), { generationSequence: 1, active: true });
  assert.equal(python("result = refused(opened().register, 20)"), "StopUnproven");
  assert.deepEqual(stops.read(), stale);
  // Nor can a launch with another store's pin retire it.
  assert.equal(python(String.raw`
store = opened(instance="0" * 64)
store.sequence = 1
result = refused(store.retire, observed(store), 20)`), "StopUnproven");
  assert.deepEqual(stops.read(), stale);
  // Once it is settled, the next number follows the stored highest one.
  assert.deepEqual(python(String.raw`
store = opened()
store.sequence = 1
done = store.retire(observed(store), 20)
after = opened()
result = [done, after.register(20), refused(after.retire, observed(after, members=[]), 20)]`),
  [true, 2, "StopUnproven"]);
  const last = stops.read();
  assert.deepEqual([last.highestGeneration, last.activeGeneration, last.retiredGenerations.length], [2, 2, 1]);
  assert.equal(last.retiredGenerations[0].wrapperExit.code, 143);
});

test("the stop store waits for the phase's time, and a late reply is unknown and never asked for again", t => {
  // The claim is written at once. Only its reply takes 3 s, far longer than the patched fixed limit.
  const claim = call => {
    const f = authority(t), stops = f.stops(), { worker } = f.extra.stops;
    fs.writeFileSync(worker, fs.readFileSync(worker, "utf8").replace("await import", `const write = fs.writeSync;
mock.method(fs, "writeSync", (fd, text) => { if (fd === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); return write(fd, text); });
await import`));
    const result = f.launch(String.raw`
opened = runpy.run_path("lib/strict-launcher-stop-store.py")["open_stop_store"]
reply = opened.__globals__["_host_reply"]
fixed, reply.__globals__["_WRITER_SECONDS"] = reply.__globals__["_WRITER_SECONDS"], 1
store = opened(D["node"]["path"], D["plan"], D["binding"], D["stops"]["instance"], worker=D["stops"]["worker"])
def ask(call, *args):
    try:
        return call(*args)
    except Exception as error:
        return type(error).__name__
def unlimited():
    return reply(D["node"]["path"], store._worker, [], json.dumps({"operation": "claim", "plan": D["plan"],
                 "context": store.context, "instanceId": D["stops"]["instance"]}).encode())
def double(**methods):
    """A helper process with other methods, in this copy of the handoff only."""
    Double = type("Double", (subprocess.Popen,), methods)
    reply.__globals__["subprocess"] = type("Patched", (), {**vars(subprocess), "Popen": Double})
def left():
    """What the launcher still has to account for. Its own methods end it."""
    (process,) = store.helpers
    running = subprocess.Popen.poll(process) is None
    process.kill()
    return [running, subprocess.Popen.wait(process, 30)]
def stuck():
    """Killed, but not gone within the second it gets, as in a disk sync."""
    def wait(self, timeout=None):
        raise subprocess.TimeoutExpired("helper", timeout)
    double(wait=wait)
    try:
        store.register(1)
    except Exception as error:
        return [str(error), left()[1]]
def interrupted():
    """A signal right after the fork, before anyone has the handle."""
    class Deadline(BaseException):
        pass
    def expire(*_):
        raise Deadline
    def begin(self, *args, **options):
        subprocess.Popen.__init__(self, *args, **options)
        os.kill(os.getpid(), signal.SIGALRM)
    previous = signal.signal(signal.SIGALRM, expire)
    double(__init__=begin)
    try:
        store.register(40)
    except Deadline:
        return left()
    finally:
        signal.signal(signal.SIGALRM, previous)
result = [fixed, ${call}, len(store.helpers)]`);
    return [result, stops.read().activeGeneration];
  };
  assert.deepEqual(claim("ask(store.register, 40), ask(store.register, 40)"), [[5, 1, "RuntimeError", 0], 1]);
  assert.deepEqual(claim("ask(store.register, 1), ask(store.register, 40)")[0], [5, "StopUnproven", "RuntimeError", 0]);
  // Until its exit is proven, the launcher still has the helper to account for.
  assert.deepEqual(claim("stuck()")[0], [5, ["stop-writer-cleanup-unproven", -9], 1]);
  assert.deepEqual(claim("interrupted()")[0], [5, [true, -9], 1]);
  // Called without a limit, as the receipt writer does, it keeps the fixed one.
  assert.deepEqual(claim("ask(unlimited)")[0], [5, "StopUnproven", 0]);
  const callers = fs.readdirSync(path.join(ROOT, "lib")).filter(name => name.endsWith(".py") &&
    fs.readFileSync(path.join(ROOT, "lib", name), "utf8").includes("_host_reply(") );
  assert.deepEqual(callers, ["strict-launcher-stop-store.py", "strict-supervisor-handoff.py"]);
  assert.equal(fs.readFileSync(path.join(ROOT, "lib/strict-supervisor-handoff.py"), "utf8").split("seconds=").length, 2);
});
