// #75: the publish adapter with the real helper and real stores (sts-rvsyl R2). A
// wrapper notes each request the helper reads and can kill it once the authority has
// recorded the final output. Strict stays unverified.
import { storeTest } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { publishStores } from "./fixtures/strict-publish-stores.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const test = (name, fn) => storeTest(name, { skip: process.platform !== "linux" && "the launcher is Linux only" }, fn);
const node = { path: process.execPath, sha256: createHash("sha256").update(fs.readFileSync(process.execPath)).digest("hex"),
  version: process.version, allowSelfOwned: true };
const context = { projectId: "publish-example", sessionId: "session-1", reviewRoundId: "round-1" };

// It serves the helper the request it read, and kills it right after the authority's record lands.
const wrapper = (log, kill) => `import fs from "node:fs";
const data = fs.readFileSync(0);
fs.appendFileSync(${JSON.stringify(log)}, data.toString("base64") + "\\n");
const read = fs.readSync;
let served = false;
fs.readSync = (fd, ...args) => {
  if (fd !== 0) return read(fd, ...args);
  if (served) return 0;
  served = true;
  data.copy(args[0], args[1] ?? 0);
  return data.length;
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (${kill} && String(to).endsWith("/authority/human-authority.json")) process.kill(process.pid, "SIGKILL");
};
await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib/strict-launcher-publish-helper.mjs")).href)});
`;

const PUBLISH = String.raw`
import contextlib, json, runpy, sys
p = runpy.run_path("lib/strict-launcher-publish.py")
D = json.loads(sys.stdin.read())
class Context:
    class NotAcquired(Exception):
        pass
    def __init__(self):
        self.values = {"preflight": {"node": D["node"]}, "history": D["history"]}
    def published(self, phase):
        return self.values[phase]
    def remaining(self):
        return 60
    @contextlib.contextmanager
    def mutation(self):
        yield
    def own_child(self, start, stop, exited, lasting=True):
        return start()
try:
    result = p["make_publish"](helper=D["helper"])(Context(), D["receipt"], D["output"], D["publication"])
except p["Unsettled"] as error:
    result = {"raised": True, **error.outcome}
print(json.dumps(result))`;

function stores(t) {
  const f = publishStores(t, context);
  const tools = fs.mkdtempSync(path.join(path.dirname(f.root), "skel-publish-tools-"));
  t.after(() => fs.rmSync(tools, { recursive: true, force: true }));
  const log = path.join(tools, "requests.log");
  for (const kill of [false, true]) fs.writeFileSync(path.join(tools, `helper-${kill}.mjs`), wrapper(log, kill));
  const selection = { ...context, authorityInstanceId: "a".repeat(64), reviewVersion: f.approved.shapeVersion,
    captureVersion: f.approved.captureVersion, revision: 1, phase: "fill" };
  const data = { node, history: { selection, enrollment: { authorityDirectory: f.dir("authority"), captureDirectory: f.dir("captures") } },
    receipt: { stopDirectory: f.dir("stop"), generationSequence: 1, captureChain: [f.approved.captureVersion, f.final.captureVersion],
      fills: [{ path: "file.js", fenceId: "1" }], coveragePolicyVersion: f.policy },
    output: f.dir("output"), publication: f.dir("publication") };
  // Each call is a new process, as a launcher after a crash would be.
  f.publish = (kill = false, changes = {}) => {
    const run = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", PUBLISH], { cwd: ROOT, encoding: "utf8", env: {}, timeout: 90_000,
      input: JSON.stringify({ ...data, receipt: { ...data.receipt, ...changes }, helper: path.join(tools, `helper-${kill}.mjs`) }) });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  f.requests = () => fs.readFileSync(log, "utf8").trim().split("\n");
  return f;
}

test("published, its identical retry, and a kill after the authority's record settled by the same request", t => {
  const first = stores(t);
  // Words that leave the mutation normally, because they come before the helper's first write.
  const untouched = [first.snapshot(), fs.readdirSync(first.dir("output"))];
  assert.deepEqual(first.publish(false, { generationSequence: 2 }), { outcome: "refused", word: "not-final" });
  const invalid = spawnSync(process.execPath, [path.join(ROOT, "lib/strict-launcher-publish-helper.mjs")],
    { input: JSON.stringify({ step: "publish" }), encoding: "utf8", env: {}, cwd: "/" });
  assert.equal(invalid.stdout, JSON.stringify("invalid"));
  assert.deepEqual([first.snapshot(), fs.readdirSync(first.dir("output"))], untouched);
  const done = first.publish();
  assert.equal(done.outcome, "published", JSON.stringify(done));
  assert.deepEqual([done.published.sequence, done.previous], [1, null]);
  const after = first.snapshot();
  assert.deepEqual(first.publish(), done, "the identical retry answers the same");
  assert.deepEqual(first.snapshot(), after, "and writes nothing");
  const [, request, retry] = first.requests();
  assert.equal(retry, request);
  assert.equal("previous" in JSON.parse(Buffer.from(request, "base64")), false);
  // A receipt with another generation or fill list never gets the recorded success, and the
  // identical request still does once the stop receipt is gone.
  const refused = { raised: true, outcome: "refused", word: "authority-refused" };
  assert.deepEqual(first.publish(false, { generationSequence: 2 }), refused);
  assert.deepEqual(first.publish(false, { fills: [{ path: "another-é.js", fenceId: "999" }] }), refused);
  fs.rmSync(first.dir("stop"), { recursive: true });
  assert.deepEqual(first.publish(), done);
  assert.deepEqual(first.snapshot(), after);

  const second = stores(t);
  const before = second.snapshot();
  assert.deepEqual(second.publish(true), { raised: true, outcome: "unknown" }, "a kill is never a settled refusal");
  const killed = second.snapshot();
  assert.notEqual(killed[0], before[0], "the authority recorded the final output");
  assert.deepEqual(killed.slice(1), before.slice(1), "before the journal or the pointer moved");
  // The operator clears what the killed writer left, after proving it gone.
  const locks = [];
  for (const name of ["authority", "captures", "stop", "output", "publication"]) {
    for (const entry of fs.readdirSync(second.dir(name), { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.[a-z]+-lock$/.test(entry.name)) {
        fs.rmSync(path.join(second.dir(name), entry.name), { recursive: true });
        locks.push(`${name}/${entry.name}`);
      }
    }
  }
  assert.notDeepEqual(locks, []);
  const settled = second.publish();
  assert.equal(settled.outcome, "published", JSON.stringify(settled));
  assert.deepEqual([settled.published.sequence, settled.previous], [1, null]);
  const [sent, again] = second.requests();
  assert.equal(again, sent, "the retry sends the identical request");
});
