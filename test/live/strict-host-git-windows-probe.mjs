// #79 X15, native Windows only. Fixed disposable fixtures, no operator session.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const git = "C:/Program Files/Git/cmd/git.exe";
const moduleURL = new URL("../../lib/source-set.mjs", import.meta.url).href;
const discovery = [
  'import { discoverSource } from ' + JSON.stringify(moduleURL) + ';',
  'const r = discoverSource(process.argv[1], { withIgnored: true });',
  'console.log(JSON.stringify({ mode:r.mode, eligible:[...r.eligible].sort(), nested:r.nested, ignored:r.ignored }));',
].join("\n");
const names = ["fsmonitor", "clean", "smudge", "pre-commit"];
const expected = ["", "nested/"].flatMap(prefix =>
  [".gitattributes", ".gitignore", "filtered.js", "tracked.js", "untracked.js"].map(file => prefix + file)).sort();
const slash = p => p.replaceAll("\\", "/");

function fixture(root, scope, report) {
  const home = path.join(root, scope);
  const tree = path.join(home, "source tree");
  const nested = path.join(tree, "nested");
  const helpers = path.join(home, "helpers");
  const markers = path.join(home, "markers");
  for (const p of [home, tree, nested, helpers, markers]) fs.mkdirSync(p);
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: [path.dirname(git), path.join(process.env.SystemRoot, "System32")].join(";"),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, TEMP: home, TMP: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", TZ: "UTC",
    X15_MARKERS: slash(markers), X15_HELPERS: slash(helpers),
  };
  function run(exe, args) {
    const r = spawnSync(exe, args, { cwd: home, env, windowsHide: true, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"], timeout: 30000, maxBuffer: 256 * 1024 });
    // A forced stop can leave a descendant using the directory. Keep it
    // for inspection instead of racing that process during cleanup.
    if (r.error || r.status === null) cleanupUncertain = true;
    if (r.error || r.status !== 0) throw Error(path.basename(exe) + " " + (r.error?.code ?? "exit " + r.status));
    return r.stdout;
  }
  const g = (repo, ...args) => run(git, ["-C", repo, ...args]);
  const discover = () => JSON.parse(run(process.execPath, ["--input-type=module", "-e", discovery, tree]));
  report.git = run(git, ["--version"]).trim();
  assert.match(report.git, /\.windows\./);
  assert.equal(run("git", ["--version"]).trim(), report.git);
  for (const name of names) {
    const tail = name === "fsmonitor" ? 'printf "token\\000"' : name === "pre-commit" ? "exit 0" : "/bin/cat";
    fs.writeFileSync(path.join(helpers, name), '#!/bin/sh\nprintf x >> "$X15_MARKERS/' + name + '" || exit 1\n' + tail + '\n');
  }
  for (const repo of [tree, nested]) {
    g(repo, "init", "--quiet", "--template=");
    for (const name of ["tracked", "filtered", "untracked", "ignored"]) {
      fs.writeFileSync(path.join(repo, name + ".js"), "export const " + name + " = 1;\n");
    }
    fs.writeFileSync(path.join(repo, ".gitattributes"), "filtered.js filter=probe\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.js\n");
    g(repo, "-c", "core.fsmonitor=false", "add", "tracked.js", "filtered.js", ".gitattributes", ".gitignore");
  }
  const baseline = discover();
  for (const repo of scope === "local" ? [tree, nested] : [tree]) {
    for (const [key, value] of Object.entries({
      "core.fsmonitor": slash(path.join(helpers, "fsmonitor")), "core.hooksPath": slash(helpers),
      "filter.probe.clean": '"$X15_HELPERS/clean"', "filter.probe.smudge": '"$X15_HELPERS/smudge"',
      "filter.probe.required": "true",
    })) g(repo, "config", "--" + scope, key, value);
  }
  const result = report[scope] = { controls: {} };
  for (const [label, repo] of [["root", tree], ["nested", nested]]) {
    g(repo, "status", "--porcelain");
    fs.writeFileSync(path.join(repo, "filtered.js"), "export const filtered = 2;\n");
    g(repo, "add", "filtered.js");
    g(repo, "-c", "user.name=Probe", "-c", "user.email=probe@example.invalid",
      "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "fixture");
    fs.unlinkSync(path.join(repo, "filtered.js"));
    g(repo, "checkout-index", "--force", "filtered.js");
    result.controls[label] = fs.readdirSync(markers).sort();
    assert.deepEqual(result.controls[label], [...names].sort());
    for (const name of names) fs.unlinkSync(path.join(markers, name));
  }
  const observed = discover();
  result.executedDuringDiscovery = fs.readdirSync(markers);
  assert.deepEqual(result.executedDuringDiscovery, []);
  assert.deepEqual(observed, baseline);
  assert.equal(observed.mode, "git");
  assert.deepEqual(observed.eligible, expected);
  assert.deepEqual(observed.nested, ["nested"]);
  assert.equal(observed.ignored.count, 2);
  result.matchesNeutralAndExpected = true;
}

const report = { ok: false, strictState: "unverified", node: process.version };
let scratch, cleanupUncertain = false;
try {
  if (process.platform !== "win32" || process.argv.length !== 3 || process.argv[2] !== "--native-windows")
    throw Error("requires Windows and --native-windows");
  const parent = fs.realpathSync.native(os.tmpdir());
  if (!/^[A-Za-z]:\\/.test(parent)) throw Error("requires native drive");
  scratch = fs.mkdtempSync(path.join(parent, "skel-x15-"));
  if (path.dirname(scratch) !== parent || fs.realpathSync.native(scratch) !== scratch) throw Error("scratch mismatch");
  for (const scope of ["global", "local"]) fixture(scratch, scope, report);
  report.ok = true;
} catch (error) {
  report.error = error.code ?? error.message;
} finally {
  if (scratch) {
    try {
      if (cleanupUncertain || fs.realpathSync.native(scratch) !== scratch || fs.lstatSync(scratch).isSymbolicLink()) throw Error();
      fs.rmSync(scratch, { recursive: true, maxRetries: 3 });
      report.cleaned = !fs.existsSync(scratch);
    } catch { report.cleaned = false; }
    if (!report.cleaned) { report.ok = false; report.retainedScratch = scratch; }
  }
}
console.log(JSON.stringify(report));
process.exitCode = report.ok ? 0 : 1;
