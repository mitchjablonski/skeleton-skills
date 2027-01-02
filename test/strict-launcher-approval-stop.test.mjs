// #75: the unattached stop phase of the approval-only command, in the launcher's own
// supervisor. Strict stays unverified.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deriveHumanCode } from "../lib/strict-human-command.mjs";
import { ROOT, fixture, key, test } from "./fixtures/strict-launcher-history.mjs";

const url = name => JSON.stringify(pathToFileURL(path.join(ROOT, name)).href);
const PRELUDE = String.raw`
import socket, struct
s = runpy.run_path("lib/strict-launcher-approval-stop.py")
FIRST = D["pins"]["selection"]
def binding(**changes):
    """The ten fields an authority reports for a state."""
    state = {**{k: v for k, v in FIRST.items() if k != "authorityInstanceId"}, **changes}
    fill = state["phase"] == "fill"
    return {"protocolVersion": 2, "approvedVersion": state["reviewVersion"] if fill else None,
            "approvedCaptureVersion": state["captureVersion"] if fill else None, **state}
def settled(**changes):
    return {"schema": "strict-launcher-authority-retirement/v1", "settled": True, "binding": binding(**changes), "code": None}
class Process:
    returncode = 0
seen, removed, closes = [], [], []
def run(authority, *, history=FIRST, input=True, seconds=30):
    """What the launcher reports, and what stop published. An authority that is a dict stands in."""
    seen.clear(); removed.clear(); closes.clear()
    over = []
    def opened(c):
        c.own(lambda: "scratch", lambda value: removed.append(value) or True)
        if history is not None:
            c.publish({"selection": history, "closeAt": closes.append})
        return ok(c)
    def made(c):
        if callable(authority):
            return authority(c)
        if authority is not None:
            c.publish(authority)
        return ok(c)
    def readiness(c):
        if input:
            c.accept_input(lambda: True)
        return ok(c)
    def last(c):  # No agent: the session ends when this stand-in does.
        c.own_child(object, lambda _: None, lambda _: bool(over))
        over.append(True)
        return ok(c)
    def stop(c):
        try:
            return s["stop"](c)
        finally:
            seen.append(c._supervisor.published.get("stop"))
    result = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "history": opened, "authority": made,
        "readiness": readiness, "agent": last, "stop": stop}, {"stop": seconds})
    assert closes == ([seen[0]["selection"]] if seen[0] else []), "the lease may close at what was published, and nothing else"
    return (result and [result[k] for k in ("phase", "code", "cleanup")]), seen[0]
def fake(proof, *, opened=None, returncode=0):
    process = Process()
    process.returncode = returncode
    return {"binding": opened or binding(), "process": process, "retire": lambda seconds: proof}
def accepted(proof):
    result, published = run(fake(proof))
    state = {k: proof["binding"][k] for k in FIRST if k != "authorityInstanceId"}
    assert result is None and removed == ["scratch"], (result, removed)
    assert published == {"schema": "strict-launcher-approval-stop/v1",
                         "selection": {**state, "authorityInstanceId": FIRST["authorityInstanceId"]}}, published
def unknown(authority, label):
    found = run(authority)
    assert found == (["stop", "store-outcome-unknown", "retained"], None) and not removed, (label, found)
`;

test("the approval stop is unattached and only the unattached approval table names it", () => {
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && !["strict-launcher-approval-stop.py", "strict-launcher-approval-table.py"].includes(entry.name)) assert.ok(!fs.readFileSync(path.join(entry.parentPath ?? entry.path, entry.name), "utf8").includes("strict-launcher-approval-stop"), entry.name);
  }
});

test("it publishes the final state after an approval, a recapture or nothing", t => {
  fixture(t, { approved: false }).python(String.raw`${PRELUDE}
accepted(settled())
accepted(settled(revision=1, captureVersion="b" * 64))
accepted(settled(revision=1, phase="fill"))
accepted(settled(revision=2, captureVersion="b" * 64, reviewVersion="c" * 64, phase="fill"))
result = None`);
});

test("the authority gets only the time that this phase has left", t => {
  fixture(t, { approved: false }).python(String.raw`${PRELUDE}
given = []
for seconds in (7, 20):
    assert run({**fake(None), "retire": lambda left: given.append(left) or settled()}, seconds=seconds)[0] is None
    assert seconds - 2 < given[-1] <= seconds, (seconds, given)
result = None`);
});

test("it refuses a run that didn't open this skeleton, before it retires anything", t => {
  fixture(t, { approved: false }).python(String.raw`${PRELUDE}
asked = []
def given(**options):
    return {**fake(settled(), **options), "retire": lambda seconds: asked.append(seconds)}
def refused(authority, code, **options):
    # Without input the launcher passes on the phase's own code.
    found = run(authority, input=False, **options)
    assert found == (["stop", code, "unproven"], None) and not asked and not removed, found
refused(given(), "prerequisite-unavailable", history=None)
refused(None, "prerequisite-unavailable")
fill = {**FIRST, "phase": "fill"}
refused(given(opened=binding(phase="fill")), "evidence-invalid", history=fill)
refused(given(), "evidence-invalid", history={**FIRST, "revision": False})  # Equal to 0
refused(given(opened=binding(revision=1)), "evidence-invalid")
refused(given(opened=binding(phase="fill")), "evidence-invalid")
result = None`);
});

test("anything short of a settled, later state of the same session is unknown and keeps the files", t => {
  fixture(t, { approved: false }).python(String.raw`${PRELUDE}
good = settled(revision=1, phase="fill")
assert run(fake(good))[0] is None, "the control"
for changes in ({"settled": False}, {"settled": 1}, {"code": "late"}, {"schema": "other"}, {"extra": 1}, {"binding": None}):
    unknown(fake({**good, **changes}), changes)
unknown(fake(None), "no proof")
for returncode in (None, 1, -9, False):
    unknown(fake(good, returncode=returncode), returncode)
for changes in ({"projectId": "other"}, {"sessionId": "other"}, {"reviewRoundId": "other"}, {"revision": 0}, {"revision": True},
                {"phase": "finalized"}, {"approvedVersion": None}, {"approvedCaptureVersion": "d" * 64}, {"protocolVersion": 1},
                {"protocolVersion": 2.0}, {"extra": 1}):
    unknown(fake({**good, "binding": {**good["binding"], **changes}}), changes)
unknown(fake(settled(captureVersion="b" * 64)), "another capture at the same revision")
unknown(fake({**good, "binding": {**binding(revision=1), "approvedVersion": FIRST["reviewVersion"]}}), "a skeleton with an approval")
def late(seconds):
    time.sleep(0.01)
    raise TimeoutError
unknown({**fake(good), "retire": late}, "no answer")
assert run({**fake(good), "retire": late}, input=False)[0] == ["stop", "store-outcome-unknown", "retained"], "also when no input opened"
result = None`);
});

// The real worker opens a skeleton directly: the ordinary authority phase is for fills only.
function real(t, python) {
  const f = fixture(t, { approved: false }), worker = path.join(f.places.tools, "worker.mjs");
  fs.writeFileSync(worker, `import { mock } from "node:test";
import { mockOperatorMetadata } from ${url("test/fixtures/strict-operator-metadata.mjs")};
mockOperatorMetadata(mock, ${JSON.stringify(f.places.store)});
await import(${url("lib/strict-launcher-authority-worker.mjs")});
`);
  const { authorityInstanceId, ...state } = f.pin;
  const code = deriveHumanCode({ ...state, protocolVersion: 2, approvedVersion: null, approvedCaptureVersion: null }, "approve", key);
  f.python(String.raw`${PRELUDE}
stage = os.open(D["plan"]["project"], os.O_RDONLY | os.O_DIRECTORY)  # What the approval observes.
a = runpy.run_path("lib/strict-launcher-authority.py")
launcher = m["rehearse_launcher"].__globals__  # A busy disk can hold a sync for longer than 2 s.
launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
def authority(operation, **args):
    def phase(c):
        owned = c.own_stream(a["_Worker"], a["_Worker"].close)
        console, theirs = c.own_stream(socket.socketpair, lambda pair: all(end.close() is None for end in pair))
        updates, writer = c.own_stream(a["_open_pipe"], a["_close_both"])
        opening, sender = c.own_stream(a["_open_pipe"], a["_close_both"])  # The approval mode always hands one over.
        fds = (theirs.fileno(), writer.fileno(), stage, sender.fileno())
        owned.process = c.own_child(lambda: subprocess.Popen([D["node"]["path"], D["worker"]], stdin=owned.theirs, pass_fds=fds),
                                    owned.stop, owned.exited)
        pids.append(owned.process.pid)
        opened = owned.open({"op": "open", "plan": D["plan"], "selection": FIRST, "control": fds[0], "updates": fds[1], "project": stage, "opening": fds[3]}, 10)
        theirs.close(); writer.close(); sender.close(); owned.theirs.close()
        body = json.dumps({"version": 1, "sequence": 1, "operation": operation, "args": args}, separators=(",", ":")).encode()
        console.settimeout(10)
        console.sendall(struct.pack(">I", len(body)) + body)
        replies.append(json.loads(console.recv(4096)[4:])["result"]["kind"])
        c.publish({"binding": opened, "process": owned.process, "retire": owned.retire})
        return ok(c)
    return phase
replies = []
${python}
for pid in pids:
    assert not os.path.exists("/proc/%d" % pid)
result = None`, { worker, code });
}

test("a real authority settles at the state it opened, or at the approval it committed", t => {
  real(t, String.raw`
found, published = run(authority("verifyAndCommit", action="approve", requestId="miss", code="0000-0000"))
assert replies == ["mismatch"] and found is None and removed == ["scratch"], (replies, found)
assert published["selection"] == FIRST
found, published = run(authority("verifyAndCommit", action="approve", requestId="approve", code=D["code"]))
assert replies[1:] == ["committed"] and found is None and removed == ["scratch"], (replies, found)
assert published["selection"] == {**FIRST, "phase": "fill", "revision": 1}, published`);
});

test("the real approval authority refuses permanent end and settles unchanged", t => {
  real(t, String.raw`
found, published = run(authority("endSession", requestId="end"))
assert replies == ["rejected"] and published["selection"] == FIRST, (replies, published)
assert found is None and removed == ["scratch"], found`);
});
