// #75: the production selectors for console, readiness and listener. Each case starts
// from one valid set of published values and changes exactly one thing. The preflight
// record is the real adapter's, so a key it adds can't go unseen here. Not attached.
import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixture, test as historyTest } from "./fixtures/strict-launcher-history.mjs";
import { pinnedNode } from "./fixtures/pinned-node.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };

const CHECK = String.raw`
import copy, io, json, os, runpy, subprocess, sys
m = runpy.run_path("lib/strict-launcher-selectors.py")
# What the real preflight adapters publish, never a record written here: the full one for
# a fill, the approval command's own for a skeleton.
records = runpy.run_path("test/fixtures/strict-launcher-preflight-record.py")
NODE = json.loads(sys.stdin.read())
PREFLIGHT = {"fill": records["published"](NODE), "skeleton": records["approval_published"](NODE)}
class Popen(subprocess.Popen):
    def __init__(self):
        pass
class Generation:
    pass
class Context:
    phase = "listener"
    def __init__(self, published):
        self.values = published
    def published(self, phase):
        return self.values[phase]
def reader():
    r, w = os.pipe()
    os.close(w)
    return io.FileIO(r, "rb")
D = "a" * 64
def world(opens):
    selection = {"projectId": "p", "sessionId": "s", "reviewRoundId": "r", "authorityInstanceId": "b" * 64,
                 "reviewVersion": "c" * 64, "captureVersion": "d" * 64, "revision": 0, "phase": opens}
    enrollment = {"authorityInstanceId": "b" * 64, "authorityDirectory": "/h/history-v1/authority-v1",
                  "captureDirectory": "/h/history-v1/captures-v1", "expectedContext": {"projectId": "p", "sessionId": "s"}}
    binding = {**{k: selection[k] for k in m["_SELECTED"]}, "protocolVersion": 2,
               "approvedVersion": selection["reviewVersion"] if opens == "fill" else None,
               "approvedCaptureVersion": selection["captureVersion"] if opens == "fill" else None}
    authority = {"schema": "strict-launcher-authority/v1", "process": Popen(), "stage": object(), "binding": binding,
                 "updates": reader(), "retire": lambda: True}
    if opens == "skeleton":
        authority["approvalPipe"] = reader()
    generation = Generation()
    generation.enrollment, generation.authority, generation.accept_input = enrollment, authority["process"], lambda: True
    return {"preflight": copy.deepcopy(PREFLIGHT[opens]),
            "history": {"schema": "strict-launcher-history/v1", "enrollment": enrollment, "selection": selection,
                        "projectIdentity": {"path": "/p", "dev": 1, "ino": 2}, "captures": "/h/history-v1/captures-v1",
                        "lease": {}, "enrollmentIndex": "/index", "holdsLease": lambda: True,
                        **({"closeAt": lambda final: None} if opens == "skeleton" else {})},
            "authority": authority, "console": generation}
def code(choose, published):
    try:
        choose(Context(published))
        return "ok"
    except m["_Refused"] as refusal:
        return refusal.code
out = {}
for opens in ("fill", "skeleton"):
    w = world(opens)
    ctx = Context(w)
    a = w["authority"]
    console = m["_console"](opens)(ctx)
    ready = m["_readiness"](opens)(ctx)
    listen = m["_listener"](opens)(ctx)
    out[opens] = {
        "console": sorted(console), "stage": console["stage"] is a["stage"],
        "terminal": console["terminal"] == m["_CONSOLE"]["PrivateTerminal"].open,
        "readiness": sorted(ready), "same": ready["enrollment"] is w["history"]["enrollment"]
            and ready["selection"] is w["history"]["selection"] and ready["authority"] is a["process"]
            and ready["state"] is a["binding"] and ready["generation"] is w["console"],
        "listener": sorted(listen), "approval": listen.get("approval") and {**listen["approval"], "pipe": listen["approval"]["pipe"] is a["approvalPipe"],
            "state": listen["approval"]["state"] is a["binding"]},
        "listenerSame": listen["node"] is w["preflight"]["node"] and listen["updates"] is a["updates"]}
    refusals = {}
    def case(name, change, choose=m["_listener"](opens)):
        v = world(opens)
        change(v)
        refusals[name] = code(choose, v)
    for phase in ("preflight", "history", "authority", "console"):
        case("missing " + phase, lambda v, p=phase: v.pop(p))
        case("none " + phase, lambda v, p=phase: v.__setitem__(p, None))
    for phase in ("preflight", "history", "authority"):
        case("extra " + phase, lambda v, p=phase: v[p].__setitem__("extra", 1))
        case("schema " + phase, lambda v, p=phase: v[p].__setitem__("schema", "other/v1"))
    case("node extra", lambda v: v["preflight"]["node"].__setitem__("extra", 1))
    case("node digest", lambda v: v["preflight"]["node"].__setitem__("sha256", "A" * 64))
    case("node relative", lambda v: v["preflight"]["node"].__setitem__("path", "node"))
    case("node self-owned type", lambda v: v["preflight"]["node"].__setitem__("allowSelfOwned", 0))
    other = "fill" if opens == "skeleton" else "skeleton"
    # Neither command takes the other's preflight, also when only its schema is changed.
    case("other preflight", lambda v: v.__setitem__("preflight", copy.deepcopy(PREFLIGHT[other])))
    case("other preflight schema", lambda v: v["preflight"].__setitem__("schema", PREFLIGHT[other]["schema"]))
    if opens == "fill":
        case("node no version", lambda v: v["preflight"]["node"].pop("version"))
    else:
        case("node version", lambda v: v["preflight"]["node"].__setitem__("version", "v22"))
        for name in ("display", "seccomp", "runtimeReceipt"):
            case("approval with " + name, lambda v, n=name: v["preflight"].__setitem__(n, PREFLIGHT["fill"][n]))
    case("other phase", lambda v: [v[p][k].__setitem__("phase", other) for p, k in (("history", "selection"), ("authority", "binding"))])
    case("revision type", lambda v: v["history"]["selection"].__setitem__("revision", True))
    case("enrollment extra", lambda v: v["history"]["enrollment"].__setitem__("extra", 1))
    case("enrollment other instance", lambda v: v["history"]["enrollment"].__setitem__("authorityInstanceId", "e" * 64))
    case("other captures", lambda v: v["history"]["enrollment"].__setitem__("captureDirectory", "/elsewhere"))
    case("identity", lambda v: v["history"].__setitem__("projectIdentity", {"path": "/p", "dev": 1}))
    case("process type", lambda v: [v["authority"].__setitem__("process", object()), setattr(v["console"], "authority", v["authority"]["process"])])
    case("stage none", lambda v: v["authority"].__setitem__("stage", None))
    case("retire", lambda v: v["authority"].__setitem__("retire", None))
    case("updates number", lambda v: v["authority"].__setitem__("updates", v["authority"]["updates"].fileno()))
    case("updates writable", lambda v: v["authority"].__setitem__("updates", open(os.devnull, "wb", buffering=0)))
    case("updates closed", lambda v: v["authority"]["updates"].close())
    case("binding extra", lambda v: v["authority"]["binding"].__setitem__("admissions", "live"))
    case("binding other round", lambda v: v["authority"]["binding"].__setitem__("reviewRoundId", "other"))
    case("binding revision", lambda v: v["authority"]["binding"].__setitem__("revision", 1))
    case("binding revision false", lambda v: v["authority"]["binding"].__setitem__("revision", False))
    for wrong in (1, 3, "2", 2.0, True, None):
        case("binding protocol " + repr(wrong), lambda v, w=wrong: v["authority"]["binding"].__setitem__("protocolVersion", w))
    for name in ("approvedVersion", "approvedCaptureVersion"):
        for wrong in ("e" * 64, "", 0, False, None if opens == "fill" else ("c" if name == "approvedVersion" else "d") * 64):
            case("binding " + name + " " + repr(wrong), lambda v, n=name, w=wrong: v["authority"]["binding"].__setitem__(n, w))
    case("generation type", lambda v: v.__setitem__("console", object()))
    case("generation other enrollment", lambda v: setattr(v["console"], "enrollment", copy.deepcopy(v["history"]["enrollment"])))
    case("generation other authority", lambda v: setattr(v["console"], "authority", Popen()))
    case("noninteractive", lambda v: delattr(v["console"], "accept_input"))
    if opens == "skeleton":
        case("no opening", lambda v: v["authority"].pop("approvalPipe"))
        case("opening is updates", lambda v: v["authority"].__setitem__("approvalPipe", v["authority"]["updates"]))
        case("opening number", lambda v: v["authority"].__setitem__("approvalPipe", 3))
        case("no closeAt", lambda v: v["history"].pop("closeAt"))
        case("closeAt not callable", lambda v: v["history"].__setitem__("closeAt", None))
    else:
        case("opening on a fill", lambda v: v["authority"].__setitem__("approvalPipe", reader()))
        case("closeAt on a fill", lambda v: v["history"].__setitem__("closeAt", lambda final: None))
    case("console without authority", lambda v: v.pop("authority"), m["_console"](opens))
    # The console is the first to take the record, before any input is open.
    case("missing preflight for the console", lambda v: v.pop("preflight"), m["_console"](opens))
    case("other preflight for the console", lambda v: v.__setitem__("preflight", copy.deepcopy(PREFLIGHT[other])), m["_console"](opens))
    case("readiness ignores preflight", lambda v: v.pop("preflight"), m["_readiness"](opens))
    out[opens + " refusals"] = refusals
def inner(select):
    raise AssertionError("built after a refusal")
bad = world("fill")
bad.pop("history")
wrapped = m["_wrap"](inner, m["_listener"]("fill"))(Context(bad))
built = []
m["_wrap"](lambda select: lambda c: built.append(select(c)) or {"phase": c.phase, "ok": True}, m["_listener"]("fill"))(Context(world("fill")))
out["wrap"] = [wrapped, sorted(built[0])]
out["factory"] = [m["make_selected"](x) is None for x in (None, "", "Fill", "finalized", ["fill"])] + \
    [all(callable(f) for f in m["make_selected"](x)) for x in ("fill", "skeleton")]
print(json.dumps(out))
`;

test("production selectors pass on published values only, and refuse anything else by name", linux, () => {
  const node = { ...pinnedNode(), version: process.version };
  const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", CHECK],
    { cwd: ROOT, encoding: "utf8", env: {}, input: JSON.stringify(node), timeout: 60_000, killSignal: "SIGKILL" });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  const listener = ["captures", "generation", "node", "state", "updates"];
  for (const opens of ["fill", "skeleton"]) {
    const got = out[opens];
    assert.deepEqual(got.console, ["stage", "terminal"]);
    assert.equal(got.stage && got.terminal && got.same && got.listenerSame, true);
    assert.deepEqual(got.readiness, ["authority", "enrollment", "generation", "selection", "state"]);
    assert.deepEqual(got.listener, opens === "fill" ? listener : ["approval", ...listener]);
    // Declared by the approval command itself, never by a published value or a default.
    assert.deepEqual(got.approval, opens === "fill" ? null :
      { pipe: true, state: true, pendingNotes: false, uncertain: false });
    const refusals = out[`${opens} refusals`];
    assert.equal(Object.keys(refusals).filter(name => name.startsWith("binding ")).length, 20);
    for (const [name, code] of Object.entries(refusals)) {
      const expected = name.startsWith("missing ") || name.startsWith("none ") || name === "console without authority" ||
        name === "no opening" ? "prerequisite-unavailable" : name.includes("ignores") ? "ok" : "evidence-invalid";
      assert.equal(code, expected, `${opens}: ${name}`);
    }
  }
  assert.deepEqual(out.wrap, [{ phase: "listener", ok: false, code: "prerequisite-unavailable" },
    ["captures", "generation", "node", "state", "updates"]]);
  assert.deepEqual(out.factory, [true, true, true, true, true, true, true]);
});

test("the selectors take nothing from the environment, arguments or a test allowance", () => {
  const source = readFileSync(`${ROOT}lib/strict-launcher-selectors.py`, "utf8");
  for (const banned of ["os.environ", "sys.argv", "getenv", "noninteractive", "allow_self_owned", "pendingNotes\": True"]) {
    assert.equal(source.includes(banned), false, banned);
  }
  assert.equal((source.match(/"pendingNotes": False/g) ?? []).length, 1);
});

// The records of the real preflight, history and authority phases, in one launch, read by
// the selectors. On main only a fill's authority opens, so the approval command's records
// (with its opening) are checked where that authority is built.
historyTest("the selectors pass on what the real preflight, history and authority phases publish", t => {
  const f = fixture(t, { approved: true }), { tools, store } = f.places;
  const worker = path.join(tools, "worker.mjs");
  fs.writeFileSync(worker, `import { mock } from "node:test";
import { mockOperatorMetadata } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "test/fixtures/strict-operator-metadata.mjs")).href)};
mockOperatorMetadata(mock, ${JSON.stringify(store)});
await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib/strict-launcher-authority-worker.mjs")).href)});
`);
  const found = f.python(String.raw`
import socket
a = runpy.run_path("lib/strict-launcher-authority.py")
sel = runpy.run_path("lib/strict-launcher-selectors.py")
stage_console = runpy.run_path("lib/strict-protected-generation.py")["stage_console"]
RECORD = runpy.run_path("test/fixtures/strict-launcher-preflight-record.py")["published"]({**D["node"], "version": D["nodeVersion"]})
launcher = m["rehearse_launcher"].__globals__
launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
made = a["make_authority"](worker=D["worker"])
made.__globals__["_STOP_SECONDS"] = 6
kept, seen = [], {}
def real_preflight(c):
    c.publish(RECORD)
    return ok(c)
def authority(c):
    c.own(lambda: "scratch", lambda _: True)  # As the real directories phase does.
    return made(c)
def console(c):
    stage = c.published("authority")["stage"]
    generation = c.own_stream(lambda: stage_console(stage, lambda fds: kept.append(socket.socket(fileno=os.dup(fds[0]))),
                                                    refresh=True, launch_check=True), lambda g: g.close_reports() is None)
    generation.accept_input = lambda: True  # The real console attaches its gate here.
    c.publish(generation)
    return ok(c)
def readiness(c):
    for opens in ("fill", "skeleton"):
        for name in ("_console", "_readiness", "_listener"):
            try:
                seen[opens + name] = sorted(sel[name](opens)(c))
            except sel["_Refused"] as refusal:
                seen[opens + name] = refusal.code
    seen["node"] = sel["_listener"]("fill")(c)["node"] is RECORD["node"]
    return {"phase": c.phase, "ok": False, "code": "step-failed"}
settle()
try:
    outcome = m["rehearse_launcher"]({**{p: ok for p in m["PHASES"]}, "preflight": real_preflight, "directories": directories,
        "history": adapter, "authority": authority, "console": console, "readiness": readiness}, {"authority": 15})
finally:
    for end in kept:
        end.close()
result = [[outcome[k] for k in ("phase", "code", "cleanup")], seen]`, { worker, nodeVersion: process.version });
  assert.deepEqual(found, [["readiness", "step-failed", "stopped"], {
    fill_console: ["stage", "terminal"],
    fill_readiness: ["authority", "enrollment", "generation", "selection", "state"],
    fill_listener: ["captures", "generation", "node", "state", "updates"],
    // A fill's records never serve the approval command.
    skeleton_console: "evidence-invalid", skeleton_readiness: "evidence-invalid", skeleton_listener: "evidence-invalid",
    node: true }]);
});

// The same for the approval command: its own preflight, the approval history and the
// approval authority with its opening, in one skeleton launch, read by the selectors.
// Readiness reads them and refuses before input opens, so the record closes unchanged.
historyTest("the selectors pass on what the approval command's real preflight, history and authority publish", t => {
  const f = fixture(t, { approved: false }), { tools, store } = f.places;
  const worker = path.join(tools, "worker.mjs");
  fs.writeFileSync(worker, `import { mock } from "node:test";
import { mockOperatorMetadata } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "test/fixtures/strict-operator-metadata.mjs")).href)};
mockOperatorMetadata(mock, ${JSON.stringify(store)});
await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib/strict-launcher-authority-worker.mjs")).href)});
`);
  const found = f.python(String.raw`
import socket
a = runpy.run_path("lib/strict-launcher-authority.py")
sel = runpy.run_path("lib/strict-launcher-selectors.py")
listener = runpy.run_path("lib/strict-launcher-listener.py")
command = runpy.run_path("lib/strict-launcher-approve.py")
stop = runpy.run_path("lib/strict-launcher-approval-stop.py")["stop"]
stage_console = runpy.run_path("lib/strict-protected-generation.py")["stage_console"]
real_preflight = runpy.run_path("lib/strict-launcher-approval-preflight.py")["make_approval_preflight"](
    node_path=D["node"]["path"], node_sha256=D["node"]["sha256"], browser_path=D["node"]["path"],
    allow_self_owned_node=True, allow_self_owned_browser=True)
launcher = m["rehearse_launcher"].__globals__
launcher["_CALL_SECONDS"] = launcher["_Supervisor"].attempt.__kwdefaults__["seconds"] = 8
made = a["make_authority"]("skeleton", worker=D["worker"])
made.__globals__["_STOP_SECONDS"] = 6
assert adapter.__code__ is h["approval_history"].__code__ and D["opens"] == "skeleton"
kept, seen = [], {}
def authority(c):
    c.own(lambda: "scratch", lambda _: True)  # As the real directories phase does.
    return made(c)
def console(c):
    stage = c.published("authority")["stage"]
    generation = c.own_stream(lambda: stage_console(stage, lambda fds: kept.append(socket.socket(fileno=os.dup(fds[0]))),
                                                    refresh=True, launch_check=True), lambda g: g.close_reports() is None)
    generation.accept_input = lambda: True  # The real console attaches its gate here.
    c.publish(generation)
    return ok(c)
def readiness(c):
    for opens in ("fill", "skeleton"):
        for name in ("_console", "_readiness", "_listener"):
            try:
                seen[opens + name] = sorted(sel[name](opens)(c))
            except sel["_Refused"] as refusal:
                seen[opens + name] = refusal.code
    chosen, published = sel["_listener"]("skeleton")(c), c.published("authority")
    seen["node"] = chosen["node"] is c.published("preflight")["node"]
    seen["opening"] = (sorted(chosen["approval"]), chosen["approval"]["pipe"] is published["approvalPipe"],
                       chosen["approval"]["pendingNotes"], chosen["state"] is published["binding"])
    seen["taken"] = listener["_opening"](chosen["approval"], chosen["state"], chosen["updates"])
    return {"phase": c.phase, "ok": False, "code": "step-failed"}
settle()
try:
    outcome = m["rehearse_launcher"]({**{p: ok for p in command["PHASES"]}, "preflight": real_preflight,
        "directories": directories, "history": adapter, "authority": authority, "console": console,
        "readiness": readiness, "stop": stop}, {"authority": 15}, phases=command["PHASES"])
finally:
    for end in kept:
        end.close()
result = [[outcome[k] for k in ("phase", "code", "cleanup")], seen, record()["status"],
          record()["selection"] == D["pins"]["selection"]]`, { worker });
  assert.deepEqual(found, [["readiness", "step-failed", "stopped"], {
    skeleton_console: ["stage", "terminal"],
    skeleton_readiness: ["authority", "enrollment", "generation", "selection", "state"],
    skeleton_listener: ["approval", "captures", "generation", "node", "state", "updates"],
    // The approval command's records never serve a fill.
    fill_console: "evidence-invalid", fill_readiness: "evidence-invalid", fill_listener: "evidence-invalid",
    node: true, opening: [["pendingNotes", "pipe", "state", "uncertain"], true, false, true], taken: true },
    "closed", true]);
});
