// #75: the unattached publish adapter (sts-rvsyl R2), with stand-in helpers run by the
// real pinned Node. The helper itself has its own tests. Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };
const node = { path: process.execPath, sha256: createHash("sha256").update(fs.readFileSync(process.execPath)).digest("hex"),
  version: process.version, allowSelfOwned: true };

const PRELUDE = String.raw`
import contextlib, json, os, runpy, signal, sys, time
p = runpy.run_path("lib/strict-launcher-publish.py")
D = json.loads(sys.stdin.read())
V = lambda c: c * 64
selection = {"projectId": "project", "sessionId": "session", "reviewRoundId": "round", "authorityInstanceId": V("a"),
             "reviewVersion": V("b"), "captureVersion": V("c"), "revision": 1, "phase": "fill"}
enrollment = {"authorityDirectory": "/s/history-v1/authority-v1", "captureDirectory": "/s/history-v1/captures-v1"}
receipt = {"stopDirectory": "/host/stop", "generationSequence": 2, "captureChain": [V("c"), V("d")],
           "fills": [{"path": "plan.js", "fenceId": "1"}], "coveragePolicyVersion": V("e")}
class Context:
    """The parts of the launcher's context that publish uses."""
    class NotAcquired(Exception):
        pass
    def __init__(self, seconds=20, history=None):
        self.seconds, self.writing, self.starts = seconds, False, []
        self.values = {"preflight": {"node": D["node"]}, "history": history or {"selection": selection, "enrollment": enrollment}}
    def published(self, phase):
        return self.values[phase]
    def remaining(self):
        return self.seconds
    @contextlib.contextmanager
    def mutation(self):
        self.writing = True
        yield
        self.writing = False
    def own_child(self, start, stop, exited, lasting=True):
        self.starts.append(self.writing)
        return start()
def helper(body):
    """A stand-in: it notes its request, cwd, environment and pid, then runs body."""
    name = os.path.join(D["tools"], "helper-%d.mjs" % len(os.listdir(D["tools"])))
    with open(name, "w") as file:
        file.write('import fs from "node:fs";\nconst request = fs.readFileSync(0, "utf8");\n'
                   'fs.writeFileSync(%s, JSON.stringify({ request: JSON.parse(request), cwd: process.cwd(), '
                   'env: Object.keys(process.env), pid: process.pid }));\n%s\n' % (json.dumps(D["seen"]), body))
    if os.path.exists(D["seen"]):
        os.unlink(D["seen"])
    return p["make_publish"](helper=name)
def seen():
    with open(D["seen"]) as file:
        return json.load(file)
def reply(value):
    return "process.stdout.write(%s);" % json.dumps(json.dumps(value) if not isinstance(value, bytes) else value.decode())
def run(body, finalization=receipt, context=None, output="/host/output", publication="/host/publication"):
    context = context or Context()
    return helper(body)(context, finalization, output, publication), context
ids = p["publication_ids"](selection, 2)
def pointer(**changes):
    return {"projectId": "project", "publicationId": ids[1], "sequence": 1, "outputVersion": V("f"), "previous": None, **changes}
`;

function python(code) {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "skel-publish-adapter-"));
  try {
    const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", `${PRELUDE}\n${code}`], { cwd: ROOT, encoding: "utf8",
      env: {}, timeout: 120_000, input: JSON.stringify({ node, tools, seen: path.join(tools, "seen.json") }) });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  } finally {
    fs.rmSync(tools, { recursive: true, force: true });
  }
}

test("a published reply that names exactly this publication proves it, and the request is all pinned", linux, () => {
  const out = python(String.raw`
result, context = run(reply({"published": pointer()}))
got = seen()
older = {"projectId": "project", "publicationId": "publication:older", "sequence": 3, "outputVersion": V("9")}
later, _ = run(reply({"published": pointer(sequence=4, previous=older)}))
print(json.dumps({"result": result, "later": later, "starts": context.starts, "writing": context.writing, **got, "ids": ids}))`);
  assert.deepEqual(out.result, { outcome: "published", published: { projectId: "project", publicationId: out.ids[1],
    sequence: 1, outputVersion: "f".repeat(64), previous: null } });
  assert.equal(out.later.outcome, "published");
  assert.deepEqual([out.starts, out.writing, out.cwd, out.env], [[true], false, "/", []], "inside mutation, empty env, cwd /");
  assert.deepEqual(out.request, { step: "publish", authorityDirectory: "/s/history-v1/authority-v1",
    captureDirectory: "/s/history-v1/captures-v1", stopDirectory: "/host/stop", outputDirectory: "/host/output",
    publicationDirectory: "/host/publication", context: { projectId: "project", sessionId: "session", reviewRoundId: "round" },
    generationSequence: 2, captureChain: ["c".repeat(64), "d".repeat(64)], fills: [{ path: "plan.js", fenceId: "1" }],
    coveragePolicyVersion: "e".repeat(64), requestId: out.ids[0], publicationId: out.ids[1] });
  assert.match(out.ids[0], /^publish-request:[a-f0-9]{64}$/);
  assert.match(out.ids[1], /^publication:[a-f0-9]{64}$/);
});

test("the ids are the same for the same pinned state in another process, and change with the generation", linux, () => {
  const ids = () => python(String.raw`
changed = [p["publication_ids"]({**selection, name: value}, 2) for name, value in
           (("projectId", "other"), ("sessionId", "other"), ("reviewRoundId", "other"), ("authorityInstanceId", V("9")))]
print(json.dumps({"same": p["publication_ids"](dict(reversed(list(selection.items()))), 2), "next": p["publication_ids"](selection, 3),
                  "changed": changed, "unused": p["publication_ids"]({**selection, "revision": 7, "captureVersion": V("8")}, 2)}))`);
  const first = ids(), second = ids();
  assert.deepEqual(first, second, "two processes derive the same ids");
  assert.deepEqual(first.unused, first.same, "only the project, session, round, instance and generation count");
  const all = [first.same, first.next, ...first.changed].flat();
  assert.equal(new Set(all).size, all.length, "a changed generation or pin gives other ids");
});

test("each helper word is a refusal that names its step, and nothing else is", linux, () => {
  const words = ["invalid", "publication-refused", "not-final", "authority-refused", "output-refused", "unsettled", "locked", "storage-error"];
  const out = python(String.raw`
print(json.dumps([run(reply(word))[0] for word in ${JSON.stringify([...words, "published", "refused", "Locked"])}]))`);
  assert.deepEqual(out, [...words.map(word => ({ outcome: "refused", word })), ...Array(3).fill({ outcome: "unknown" })]);
});

test("any other reply, a timeout, a kill or a failed exit is an unknown outcome", linux, () => {
  const out = python(String.raw`
cases = {
  "extra field": reply({"published": pointer(extra=1)}),
  "extra key": reply({"published": pointer(), "also": 1}),
  "other publication": reply({"published": pointer(publicationId="publication:other")}),
  "other project": reply({"published": pointer(projectId="other")}),
  "skipped sequence": reply({"published": pointer(sequence=2)}),
  "bool sequence": reply({"published": pointer(sequence=True)}),
  "bad version": reply({"published": pointer(outputVersion="F" * 64)}),
  "previous of another project": reply({"published": pointer(sequence=2, previous={**pointer(sequence=1, publicationId="publication:x"), "projectId": "other"})}),
  "previous is itself": reply({"published": pointer(sequence=2, previous={k: v for k, v in pointer().items() if k != "previous"})}),
  "previous shape": reply({"published": pointer(sequence=2, previous={"sequence": 1})}),
  "no previous": reply({"published": {k: v for k, v in pointer().items() if k != "previous"}}),
  "duplicate key": 'process.stdout.write(\'{"published":1,"published":2}\');',
  "constant": 'process.stdout.write("NaN");',
  "two replies": 'process.stdout.write(\'"locked""locked"\');',
  "empty": "",
  "nonzero exit": reply("locked") + " process.exitCode = 1;",
  "killed": reply("locked") + ' process.kill(process.pid, "SIGKILL");',
  "late": "await new Promise(done => setTimeout(done, 5000));" + reply("locked"),
}
out = {}
for name, body in cases.items():
    out[name] = run(body, context=Context(seconds=1.5) if name == "late" else None)[0]
print(json.dumps(out))`);
  for (const [name, result] of Object.entries(out)) assert.deepEqual(result, { outcome: "unknown" }, name);
});

test("without a finalizing stop's receipt, or with one that doesn't fit, nothing runs", linux, () => {
  const out = python(String.raw`
body = reply({"published": pointer()})
def bad(**changes):
    return {**receipt, **changes}
cases = [None, {}, bad(extra=1), bad(generationSequence=True), bad(generationSequence=0), bad(captureChain=[V("d"), V("c")]),
         bad(captureChain=[V("c")], fills=[]), bad(fills=[]), bad(fills=[{"path": "", "fenceId": "1"}]),
         bad(stopDirectory="host/stop"), bad(coveragePolicyVersion="e"), bad(stopDirectory="/host/output")]
out = [run(body, finalization)[0] for finalization in cases]
skeleton = Context(history={"selection": {**selection, "phase": "skeleton", "revision": 0}, "enrollment": enrollment})
out.append(run(body, context=skeleton)[0])
out.append(run(body, output="relative")[0])
out.append(run(body, publication="/host/output")[0])
print(json.dumps({"out": out, "ran": os.path.exists(D["seen"])}))`);
  assert.equal(out.ran, false);
  assert.deepEqual(out.out[0], { outcome: "not-started", code: "prerequisite-unavailable" });
  for (const result of out.out.slice(1)) assert.deepEqual(result, { outcome: "not-started", code: "evidence-invalid" });
});

test("an interruption waits until the helper is reaped, and then arrives", linux, () => {
  const out = python(String.raw`
events = []
def handler(number, frame):
    events.append(["signal", os.path.exists("/proc/%d" % seen()["pid"])])
signal.signal(signal.SIGTERM, handler)
result, _ = run('process.kill(process.ppid, "SIGTERM"); await new Promise(done => setTimeout(done, 200));' + reply({"published": pointer()}))
events.append(["returned", result["outcome"]])
print(json.dumps(events))`);
  assert.deepEqual(out, [["signal", false], ["returned", "published"]]);
});

test("only the publish adapter names its helper", () => {
  const names = [];
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      const file = path.relative(ROOT, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join("/");
      if (entry.isFile() && fs.readFileSync(path.join(ROOT, file), "utf8").includes("strict-launcher-publish-helper")) names.push(file);
    }
  }
  assert.deepEqual(names.sort(), ["lib/strict-launcher-publish.py"]);
  for (const file of ["lib/strict-launcher.py", "lib/strict-launcher-approve.py"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), "utf8"), /strict-launcher-publish/, file);
  }
});

test("in a launcher store phase, the call is a durable write that the launcher sees end", linux, () => {
  const out = python(String.raw`
m = runpy.run_path("lib/strict-launcher.py")
publish, got = helper(reply({"published": pointer()})), {}
def ok(c):
    return {"phase": c.phase, "ok": True}
def preflight(c):
    c.publish({"node": D["node"]})
    return ok(c)
def history(c):
    c.publish({"selection": selection, "enrollment": enrollment})
    return ok(c)
def authority(c):  # R4 picks the phase. Any store phase may write.
    got["result"] = publish(c, receipt, "/host/output", "/host/publication")
    got["writing"] = c._supervisor.writing
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
result = m["rehearse_launcher"]({**{phase: ok for phase in m["PHASES"]}, "preflight": preflight, "history": history,
                                  "authority": authority})
print(json.dumps({**got, "result": got["result"]["outcome"], "launcher": [result[k] for k in ("phase", "code")]}))`);
  // Not store-outcome-unknown: the write ended inside mutation().
  assert.deepEqual([out.result, out.writing, out.launcher], ["published", false, ["authority", "prerequisite-unavailable"]]);
});
