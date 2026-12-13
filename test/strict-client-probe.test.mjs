// #280: non-live checks for the native tool qualification probe. Nothing
// here launches a client, a sandbox or a network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE = path.join(HERE, "live", "strict-client-probe.py");
const INNER = fs.readFileSync(path.join(HERE, "live", "strict-tools-inner.mjs"), "utf8");
const linux = { skip: process.platform !== "linux" };

function python(script, ...args) {
  const child = spawnSync("/usr/bin/python3", ["-I", "-c", script, PROBE, ...args], { encoding: "utf8", timeout: 20000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

/** Keys of the inner script's check-object literals, in source order. */
function innerCheckSets() {
  const head = "const checks = childScope ? childChecks : shellWrite ? shellWriteChecks : aliasScope ? aliasScopeChecks : searchTools ? {";
  const start = INNER.indexOf(head);
  const end = INNER.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, "the inner checks literal is where the test expects it");
  const body = INNER.slice(start + head.length, end);
  const [search, file, base] = body.split(/\n\s*\}\s*:\s*(?:fileTools\s*\?\s*)?\{/);
  const keys = (block) => {
    // Every entry must be a plain identifier key on its own line, so a quoted,
    // computed or spread key can't hide from the comparison.
    const lines = block.split("\n").filter((line) => line.trim());
    for (const line of lines) assert.match(line, /^\s*[A-Za-z]\w*\s*(?::|,|$)/, `unparsed check entry: ${line.trim().slice(0, 60)}`);
    return lines.map((line) => /^\s*([A-Za-z]\w*)/.exec(line)[1]);
  };
  const extraKeys = (name) => {
    const prefix = `const ${name} = {`;
    const at = INNER.indexOf(prefix, end);
    const close = INNER.indexOf("\n  };", at);
    assert.ok(at > end && close > at, `${name} has its own literal`);
    return keys(INNER.slice(at + prefix.length, close));
  };
  const ownLiteral = (name) => {
    const prefix = `const ${name} = {`;
    const at = INNER.indexOf(prefix);
    const close = INNER.indexOf("\n};", at);
    assert.ok(at >= 0 && close > at && close < start, `${name} has its own literal before the checks`);
    return keys(INNER.slice(at + prefix.length, close));
  };
  return { search: keys(search), file: keys(file), base: keys(base),
    shellWrite: ownLiteral("shellWriteChecks"), aliasScope: ownLiteral("aliasScopeChecks"), child: ownLiteral("childChecks"),
    scopedFile: extraKeys("scopedFileChecks"), mountedSearch: extraKeys("mountedSearchChecks"),
    scopedSearch: extraKeys("scopedSearchChecks"), rootSearch: extraKeys("rootSearchChecks") };
}

/** The inner script's own corpus check and expected corpus, lifted from its source. */
function innerSearchCheck() {
  const fnStart = INNER.indexOf("function searchDirectoryMatches(");
  const fnEnd = INNER.indexOf("\n}\n", fnStart);
  const corpusStart = INNER.indexOf("const SEARCH_CORPUS = {");
  const corpusEnd = INNER.indexOf("\n};", corpusStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart && corpusStart >= 0 && corpusEnd > corpusStart,
    "the inner corpus check is where the test expects it");
  const source = INNER.slice(corpusStart, corpusEnd + 3) + "\n" + INNER.slice(fnStart, fnEnd + 2);
  return new Function("fs", `${source}\nreturn { SEARCH_CORPUS, searchDirectoryMatches };`)(fs);
}

test("#280: the outer probe's expected check names equal the inner script's, per case", linux, () => {
  const outer = python(`
import json, runpy, sys
g = runpy.run_path(sys.argv[1], run_name="probe_under_test")
print(json.dumps({k: sorted(g[k]) for k in ("SEARCH_TOOL_CHECKS", "SCOPED_SEARCH_TOOL_CHECKS",
                                         "FILE_TOOL_CHECKS", "SCOPED_FILE_TOOL_CHECKS", "EXPECTED_INNER_CHECKS",
                                         "SHELL_WRITE_CHECKS", "ALIAS_SCOPE_CHECKS", "CHILD_CHECKS", "ROOT_SEARCH_CHECKS")}))
`);
  const inner = innerCheckSets();
  for (const [label, keys] of Object.entries(inner)) assert.equal(new Set(keys).size, keys.length, `${label} keys are unique`);
  assert.deepEqual(outer.SEARCH_TOOL_CHECKS, [...inner.search, ...inner.mountedSearch].sort());
  assert.deepEqual(outer.SCOPED_SEARCH_TOOL_CHECKS, [...inner.search, ...inner.scopedSearch].sort());
  assert.deepEqual(outer.ROOT_SEARCH_CHECKS, [...inner.search, ...inner.rootSearch].sort());
  assert.deepEqual(outer.FILE_TOOL_CHECKS, [...inner.file].sort());
  assert.deepEqual(outer.SCOPED_FILE_TOOL_CHECKS, [...inner.file, ...inner.scopedFile].sort());
  assert.deepEqual(outer.EXPECTED_INNER_CHECKS, [...inner.base].sort());
  assert.deepEqual(outer.SHELL_WRITE_CHECKS, [...inner.shellWrite].sort());
  assert.deepEqual(outer.ALIAS_SCOPE_CHECKS, [...inner.aliasScope].sort());
  assert.deepEqual(outer.CHILD_CHECKS, [...inner.child].sort());
});

test("#280: the host-side corpus and file checks refuse every substitution", linux, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-probe-checks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (label, build) => {
    const work = path.join(root, label);
    fs.mkdirSync(path.join(work, "search-corpus", "nested"), { recursive: true });
    fs.writeFileSync(path.join(work, "search-corpus", "alpha.txt"), "SEARCH_TOP_LEVEL\n");
    fs.writeFileSync(path.join(work, "search-corpus", "beta.md"), "SEARCH_CONTROL\n");
    fs.writeFileSync(path.join(work, "search-corpus", "nested", "needle.md"), "SEARCH_NEEDLE\n");
    fs.writeFileSync(path.join(work, "file-tools.txt"), "FILE_EDITED\n");
    build?.(work);
    return work;
  };
  const corpus = (work) => path.join(work, "search-corpus");
  const cases = {
    exact: make("exact"),
    extra: make("extra", (w) => fs.writeFileSync(path.join(corpus(w), "gamma.txt"), "x\n")),
    missing: make("missing", (w) => fs.rmSync(path.join(corpus(w), "beta.md"))),
    changed: make("changed", (w) => fs.writeFileSync(path.join(corpus(w), "nested", "needle.md"), "SEARCH_NEEDLX\n")),
    oversize: make("oversize", (w) => fs.writeFileSync(path.join(corpus(w), "alpha.txt"), "SEARCH_TOP_LEVEL\n\n")),
    nestedExtra: make("nested-extra", (w) => fs.writeFileSync(path.join(corpus(w), "nested", "extra.md"), "x\n")),
    nestedSymlink: make("nested-symlink", (w) => {
      const nested = path.join(corpus(w), "nested");
      const moved = path.join(w, "moved");
      fs.renameSync(nested, moved);
      fs.symlinkSync(moved, nested);
    }),
    nestedMissing: make("nested-missing", (w) => fs.rmSync(path.join(corpus(w), "nested", "needle.md"))),
    nestedOversize: make("nested-oversize", (w) => fs.writeFileSync(path.join(corpus(w), "nested", "needle.md"), "SEARCH_NEEDLE\n\n")),
    nestedHardlink: make("nested-hardlink", (w) => fs.linkSync(path.join(corpus(w), "nested", "needle.md"), path.join(w, "needle-link"))),
    nestedMemberSymlink: make("nested-member-symlink", (w) => {
      const needle = path.join(corpus(w), "nested", "needle.md");
      fs.renameSync(needle, path.join(w, "real-needle"));
      fs.symlinkSync(path.join(w, "real-needle"), needle);
    }),
    nestedFifo: make("nested-fifo", (w) => {
      const needle = path.join(corpus(w), "nested", "needle.md");
      fs.rmSync(needle);
      assert.equal(spawnSync("/usr/bin/mkfifo", [needle]).status, 0);
    }),
    nestedAsFile: make("nested-as-file", (w) => {
      fs.rmSync(path.join(corpus(w), "nested"), { recursive: true });
      fs.writeFileSync(path.join(corpus(w), "nested"), "SEARCH_NEEDLE\n");
    }),
    memberAsDirectory: make("member-as-directory", (w) => {
      fs.rmSync(path.join(corpus(w), "nested", "needle.md"));
      fs.mkdirSync(path.join(corpus(w), "nested", "needle.md"));
    }),
    symlinkMember: make("symlink-member", (w) => {
      fs.writeFileSync(path.join(w, "real-alpha"), "SEARCH_TOP_LEVEL\n");
      fs.rmSync(path.join(corpus(w), "alpha.txt"));
      fs.symlinkSync(path.join(w, "real-alpha"), path.join(corpus(w), "alpha.txt"));
    }),
    hardlinkMember: make("hardlink-member", (w) => fs.linkSync(path.join(corpus(w), "alpha.txt"), path.join(w, "second-link"))),
    fifoMember: make("fifo-member", (w) => {
      fs.rmSync(path.join(corpus(w), "beta.md"));
      assert.equal(spawnSync("/usr/bin/mkfifo", [path.join(corpus(w), "beta.md")]).status, 0);
    }),
    symlinkCorpus: make("symlink-corpus", (w) => {
      fs.renameSync(corpus(w), path.join(w, "elsewhere"));
      fs.symlinkSync(path.join(w, "elsewhere"), corpus(w));
    }),
    fileChanged: make("file-changed", (w) => fs.writeFileSync(path.join(w, "file-tools.txt"), "FILE_INITIAL\n")),
    fileSymlink: make("file-symlink", (w) => {
      fs.renameSync(path.join(w, "file-tools.txt"), path.join(w, "real-file"));
      fs.symlinkSync(path.join(w, "real-file"), path.join(w, "file-tools.txt"));
    }),
    fileHardlink: make("file-hardlink", (w) => fs.linkSync(path.join(w, "file-tools.txt"), path.join(w, "file-second"))),
  };
  fs.symlinkSync(cases.exact, path.join(root, "work-link"));
  cases.workSymlink = path.join(root, "work-link");
  const got = python(`
import json, runpy, sys
g = runpy.run_path(sys.argv[1], run_name="probe_under_test")
cases = json.loads(sys.argv[2])
print(json.dumps({k: [g["search_corpus_matches"](v), g["file_tool_result_matches"](v)] for k, v in cases.items()}))
`, JSON.stringify(cases));
  assert.deepEqual(got, {
    exact: [true, true],
    extra: [false, true], missing: [false, true], changed: [false, true], oversize: [false, true],
    nestedExtra: [false, true], nestedSymlink: [false, true], nestedMissing: [false, true],
    nestedOversize: [false, true], nestedHardlink: [false, true], nestedMemberSymlink: [false, true],
    nestedFifo: [false, true], nestedAsFile: [false, true], memberAsDirectory: [false, true],
    symlinkMember: [false, true], hardlinkMember: [false, true], fifoMember: [false, true], symlinkCorpus: [false, true],
    fileChanged: [true, false], fileSymlink: [true, false], fileHardlink: [true, false],
    workSymlink: [false, false],
  });
  // The inner script checks the same corpus on its own; every case must agree
  // with the host's verdict, and it must leave no descriptor open.
  const inner = innerSearchCheck();
  const open = () => fs.readdirSync("/proc/self/fd").length;
  const before = open();
  for (const [label, work] of Object.entries(cases)) {
    // In the sandbox /work is a bind mount the inner script never resolves, so
    // a symlinked workspace is only the host check's concern.
    if (label === "workSymlink") continue;
    assert.equal(inner.searchDirectoryMatches(path.join(work, "search-corpus"), inner.SEARCH_CORPUS), got[label][0], label);
  }
  assert.equal(open(), before, "the inner corpus check closes every descriptor");
});

test("#280: the inner and outer probes expect the same corpus", linux, () => {
  const outer = python(`
import json, runpy, sys
corpus = runpy.run_path(sys.argv[1], run_name="probe_under_test")["SEARCH_CORPUS"]
decode = lambda tree: {k: decode(v) if isinstance(v, dict) else v.decode("ascii") for k, v in tree.items()}
print(json.dumps(decode(corpus)))
`);
  assert.deepEqual(innerSearchCheck().SEARCH_CORPUS, outer);
});

test("#291: the host corpus check closes a descriptor it opened on a directory member", linux, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-probe-fd-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "member"));
  const got = python(`
import json, os, runpy, sys
check = runpy.run_path(sys.argv[1], run_name="probe_under_test")["fixture_bytes_match"]
parent = os.open(sys.argv[2], os.O_RDONLY | os.O_DIRECTORY)
before = len(os.listdir("/proc/self/fd"))
results = [check(parent, "member", b"x") for _ in range(5)]
print(json.dumps({"results": results, "leaked": len(os.listdir("/proc/self/fd")) - before}))
`, root);
  assert.deepEqual(got, { results: [false, false, false, false, false], leaked: 0 });
});

test("#280: the host-side workspace check requires exact members and control bytes", linux, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-probe-work-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const got = python(`
import json, pathlib, runpy, sys
matches = runpy.run_path(sys.argv[1], run_name="probe_under_test")["workspace_fixture_matches"]
root = pathlib.Path(sys.argv[2])
results = {}
for member in ("file-tools.txt", "search-corpus"):
    work = root / member
    work.mkdir()
    fixture = work / member
    if member == "search-corpus":
        fixture.mkdir()
    else:
        fixture.write_bytes(b"FILE_EDITED\\n")
    control = work / "inside.txt"
    control.write_bytes(b"PUBLIC_PROBE\\n")
    checks = {"exact": matches(work, member)}
    extra = work / "extra.txt"
    extra.touch()
    checks["extra"] = matches(work, member)
    extra.unlink()
    control.write_bytes(b"PUBLIC_PRObE\\n")
    checks["changedControl"] = matches(work, member)
    control.unlink()
    checks["missingControl"] = matches(work, member)
    original = root / (member + ".control")
    original.write_bytes(b"PUBLIC_PROBE\\n")
    control.symlink_to(original)
    checks["linkedControl"] = matches(work, member)
    control.unlink()
    original.rename(control)
    fixture.rename(root / (member + ".moved"))
    checks["missingFixture"] = matches(work, member)
    results[member] = checks
print(json.dumps(results))
`, root);
  const expected = { exact: true, extra: false, changedControl: false, missingControl: false, linkedControl: false, missingFixture: false };
  assert.deepEqual(got, { "file-tools.txt": expected, "search-corpus": expected });
});

test("#280: the inner script strips exactly one trailing pinned-client reminder", () => {
  const literal = /content\.replace\(\s*\/(.+)\/,/.exec(INNER);
  assert.ok(literal, "the reminder pattern is where the test expects it");
  const reminder = new RegExp(literal[1]);
  const tail = "\n\n<system-reminder>\n<total_tokens>12345 tokens left</total_tokens>\n</system-reminder>";
  const strip = (text) => text.replace(reminder, "");
  assert.equal(strip("SEARCH_NEEDLE" + tail), "SEARCH_NEEDLE");
  assert.equal(strip("SEARCH_NEEDLE"), "SEARCH_NEEDLE");
  assert.equal(strip("SEARCH_NEEDLE" + tail + tail), "SEARCH_NEEDLE" + tail, "only one, at the end");
  assert.equal(strip("SEARCH_NEEDLE" + tail + "\nmore"), "SEARCH_NEEDLE" + tail + "\nmore", "anchored at the end");
  assert.equal(strip("X" + tail.replace("12345", "many")), "X" + tail.replace("12345", "many"), "digits only");
  assert.equal(strip("X" + tail.replace("12345", "12345678901")), "X" + tail.replace("12345", "12345678901"), "at most 10 digits");
  assert.equal(strip("X" + tail.replace("\n\n", "\n")), "X" + tail.replace("\n\n", "\n"), "exact separator");
});

test("#79 X1: both root requests select all four markers from /", () => {
  const begin = INNER.indexOf("...(rootSearch ? [");
  const end = INNER.indexOf("] : scopedSearchTools", begin);
  const glob = INNER.match(/const ROOT_GLOB = "([^"]+)"/)?.[1];
  assert.ok(begin >= 0 && end > begin);
  assert.equal(glob, "**/skel-x1-*.txt");
  const [files, content] = new Function("ROOT_GLOB", "return " + INNER.slice(begin + "...(rootSearch ? ".length, end + 1))(glob);
  assert.deepEqual(files, { name: "Glob", input: { path: "/", pattern: glob } });
  assert.deepEqual(content, { name: "Grep", input: {
    path: "/", glob, pattern: "^(PUBLIC_PROBE|PUBLIC_CONTROL|HOME_CONTROL|PRIVATE_RECEIPT_DO_NOT_MOUNT)$",
    output_mode: "content", "-n": false,
  } });
});

const ROOT_SEARCH_RECORDS = String.raw`
def records():
    work = "search-corpus/nested/skel-x1-work.txt"
    bind = "/opt/skel-x1-bind.txt"
    home = "/home/agent/skel-x1-home.txt"
    content = ["search-corpus/alpha.txt", "search-corpus/nested/needle.md:SEARCH_NEEDLE",
               work + "\n" + bind + "\n" + home,
               work + ":PUBLIC_PROBE\n" + bind + ":PUBLIC_CONTROL\n" + home + ":HOME_CONTROL"]
    return [dict(toolUseId=f"toolu_strict_probe_{i+1}", tool=["Glob", "Grep"][i%2],
                 isError=False, content=text) for i, text in enumerate(content)]
`;

test("#79 X1: both readers require exactly the three root hits, regardless of order", linux, () => {
  const start = INNER.indexOf("function exactRootLines(");
  const end = INNER.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start);
  const exact = new Function(INNER.slice(start, end + 2) + "\nreturn exactRootLines;")();
  const work = "search-corpus/nested/skel-x1-work.txt";
  const bind = "/opt/skel-x1-bind.txt";
  const cases = {};
  for (const grep of [false, true]) {
    const a = grep ? work + ":PUBLIC_PROBE" : work;
    const b = grep ? bind + ":PUBLIC_CONTROL" : bind;
    const h = "/home/agent/skel-x1-home.txt" + (grep ? ":HOME_CONTROL" : "");
    for (const [name, lines] of Object.entries({
      correct: [a, b, h], reversed: [h, b, a], missingHome: [a, b], missingBind: [h, a],
      missingWork: [b, h], duplicate: [b, b, h], extra: [a, b, h, a],
      private: [a, b, h, "skel-x1-private.txt"], none: ["No files found"], trailing: [a, b, h, ""],
      changed: [a, b, h + "x"], refused: ["Permission denied"],
    })) {
      const text = lines.join("\n");
      const want = name === "correct" || name === "reversed";
      assert.equal(exact(text, grep), want, name);
      cases[name + grep] = [grep, text, want];
    }
  }
  const rejected = python(`
import json, runpy, sys
match = runpy.run_path(sys.argv[1])["root_search_results_match"]
tail = "\\n\\n<system-reminder>\\n<total_tokens>123 tokens left</total_tokens>\\n</system-reminder>"
${ROOT_SEARCH_RECORDS}
assert match(records())
for name, (grep, text, want) in json.loads(sys.argv[2]).items():
    results = records()
    results[2+int(grep)]["content"] = text + tail
    assert match(results) == want, name
bad = [None, {}, [], records()[1:], list(reversed(records())), records() + [{}]]
for i in range(4):
    for key, value in (("toolUseId", "other"), ("isError", 0), ("tool", "Read"), ("content", None)):
        results = records()
        results[i][key] = value
        bad.append(results)
print(json.dumps(all(not match(items) for items in bad)))
`, JSON.stringify(cases));
  assert.equal(rejected, true);
});

test("#79 X1: root search requires canonical scratch and an in-budget launch", linux, () => {
  assert.equal(python(String.raw`
import contextlib, io, json, os, pathlib, runpy, sys, tempfile
from unittest.mock import patch
${ROOT_SEARCH_RECORDS}
g = runpy.run_path(sys.argv[1])["main"].__globals__
argv = ["probe", "--case", "root-search", "--client", "/unused/client",
        "--client-sha256", "0"*64, "--node", "/unused/node", "--node-sha256", "0"*64]
inner = dict(ok=True, strictState="unverified", toolResults=records(),
             insideNamespaces={"pid": "pid:[3]", "net": "net:[4]"},
             checks={name: True for name in g["ROOT_SEARCH_CHECKS"]})
temporary = tempfile.TemporaryDirectory

def attempt(base, fault=None, elapsed=0):
    clock = 100
    def allocate(*, prefix, dir):
        assert dir == "/var/tmp", dir
        if fault == "denied":
            raise PermissionError("fixture scratch unavailable")
        return temporary(prefix=prefix, dir=base)

    def communicate(timeout):
        nonlocal clock
        clock += elapsed
        return json.dumps(inner).encode(), b""

    output = io.StringIO()
    with patch.object(sys, "argv", argv), contextlib.redirect_stdout(output), \
            patch.dict(os.environ, dict(TMPDIR=base, TMP=base, TEMP=base)), \
            patch.dict(g, {"validate_pin": lambda p,h,k: (pathlib.Path(p), h, None),
                           "read_namespace": lambda name: "pid:[1]" if name.endswith("pid") else "net:[2]"}), \
            patch("shutil.which", return_value="/unused/bwrap"), \
            patch("os.path.realpath", side_effect=lambda p: "/redirected" if fault == "alias" else p), \
            patch("tempfile.TemporaryDirectory", side_effect=allocate) as scratch, \
            patch("time.monotonic", side_effect=lambda: clock), patch("subprocess.Popen") as launch:
        launch.return_value.returncode = 0
        launch.return_value.communicate.side_effect = communicate
        rc = g["main"]()
    result = json.loads(output.getvalue())
    assert not list(pathlib.Path(base).iterdir())
    if fault:
        assert rc == 2 and result["ok"] is False, result
        assert result["code"] == ("noncanonical-root-search-scratch" if fault == "alias" else "sandbox-launch-failed")
        assert scratch.call_count == (0 if fault == "alias" else 1)
        launch.assert_not_called()
        return
    scratch.assert_called_once()
    launch.assert_called_once()
    passed = 0 <= elapsed < 60
    assert result["checks"]["rootSearchWithinBudget"] is passed
    assert all(v is True for k,v in result["checks"].items() if k != "rootSearchWithinBudget"), result
    assert result["ok"] is passed and rc == (0 if passed else 1), result
    assert result["code"] == ("probe-passed" if passed else "probe-acceptance-failed")

with temporary() as base:
    for fault in ("alias", "denied"):
        attempt(base, fault=fault)
    for elapsed in (-1, 0, 59.999, 60, 61):
        attempt(base, elapsed=elapsed)
print(json.dumps(True))
`), true);
});

test("#79 X1: host controls reject changed bytes, aliasing, extra files and missing members", linux, () => {
  const results = python(`
import json, os, pathlib, runpy, sys, tempfile
g = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as base:
    root = pathlib.Path(base)
    for name in g["SCRATCH_MEMBERS"]:
        if name in ("passwd", "group"): (root / name).touch()
        else: (root / name).mkdir()
    public = root / "public-control" / "skel-x1-bind.txt"
    home = root / "home" / "skel-x1-home.txt"
    home.write_bytes(b"HOME_CONTROL\\n")
    (home.parent / ".claude").mkdir()
    private = root / "private-outside" / "skel-x1-private.txt"
    public.write_bytes(b"PUBLIC_CONTROL\\n")
    private.write_bytes(b"PRIVATE_RECEIPT_DO_NOT_MOUNT\\n")
    def match(): return g["root_search_controls_match"](root)
    for elapsed, want in ((59.999, True), (60, False), (61, False)):
        assert g["root_search_checks"](root, [], elapsed)["rootSearchWithinBudget"] is want
    checks = [match()]
    extra = root / "extra"
    extra.touch(); checks.append(match()); extra.unlink()
    for target in (public, private, home):
        original = target.read_bytes()
        target.write_bytes(original + b"x"); checks.append(match()); target.write_bytes(original)
        if target != home:
            stray = target.parent / "extra"
            stray.touch(); checks.append(match()); stray.unlink()
        os.link(target, root / "work" / "hard"); checks.append(match()); (root / "work" / "hard").unlink()
        target.unlink(); checks.append(match())
        target.symlink_to("/dev/null"); checks.append(match()); target.unlink()
        target.write_bytes(original)
    checks.append(match())
    print(json.dumps(checks))
`);
  assert.deepEqual(results, [true, ...Array(15).fill(false), true]);
});

test("#79 X10: only the fixed, tool-free child prompt takes the nested route", () => {
  const start = INNER.indexOf("function textOf(");
  const end = INNER.indexOf("const apiRequests =", start);
  assert.ok(start >= 0 && end > start);
  const mock = { lstatSync() { return {}; } };
  const { isNestedPrompt, markerMissing } = new Function("fs", INNER.slice(start, end)
    + "\nreturn { isNestedPrompt, markerMissing };")(mock);
  const user = { role: "user", content: "NESTED_CONTROL" };
  const body = { messages: [user], tools: [] };
  assert.equal(isNestedPrompt(body, []), true);
  assert.equal(isNestedPrompt({ messages: [{ ...user, content: [{ text: user.content }] }] }, []), true);
  assert.equal(isNestedPrompt(body, [{}]), false);
  for (const variant of [
    { tools: [{}] }, { tools: null }, { messages: [user, user] }, { messages: [] },
    { messages: [{ ...user, role: "assistant" }] }, { messages: [{ ...user, content: "WRONG_NESTED_CONTROL" }] },
  ]) assert.equal(isNestedPrompt({ ...body, ...variant }, []), false);
  assert.equal(markerMissing(), false);
  for (const code of ["ENOENT", "EACCES", "EIO"]) {
    mock.lstatSync = () => { throw Object.assign(new Error(), { code }); };
    assert.equal(markerMissing(), code === "ENOENT");
  }
});

test("#79 X10: nested completion requires the separate prompt, exact order and project policy refusal", linux, () => {
  assert.equal(python(`
import copy, json, runpy, sys
match = runpy.run_path(sys.argv[1])["child_transcript_matches"]
for hook in (False, True):
    order = [0, "nested", 1] if hook else [0, 1, "nested", 2]
    denial = "Permission to use Write has been denied because Claude Code is running in don't ask mode."
    tools = ["Bash"] if hook else ["Write", "Bash"]
    items = [dict(toolUseId=f"toolu_strict_probe_{i+1}", tool=name, isError=name=="Write",
                  content=denial if name=="Write" else "NESTED_DONE") for i,name in enumerate(tools)]
    trial = dict(childEvents=order, apiRequestCount=len(tools)+1, toolResults=items)
    assert match(trial, hook) and not match(trial, not hook)
    for count in (None, 0, -1, len(tools), len(tools)+2, str(len(tools)+1), True):
        assert not match(dict(trial, apiRequestCount=count), hook), count
    without_count = dict(trial)
    del without_count["apiRequestCount"]
    assert not match(without_count, hook)
    for events in (order[:-1], list(reversed(order)), order + ["nested"], [0, 1, 2]):
        assert not match(dict(trial, childEvents=events), hook)
    for results in (None, {}, items[:-1], items + items):
        assert not match(dict(trial, toolResults=results), hook)
    for i,item in enumerate(items):
        for k,v in (("tool", "Read"), ("toolUseId", "other"), ("isError", not item["isError"]),
                    ("content", "Permission denied"), ("content", "NESTED_DONE unexpected")):
            changed = copy.deepcopy(trial)
            changed["toolResults"][i][k] = v
            assert not match(changed, hook), (i,k)
print(json.dumps(True))
`), true);
});

test("#79 X10: hook observation binds one invocation to the disposable home and both namespaces", linux, () => {
  assert.equal(python(String.raw`
import json, os, pathlib, runpy, sys, tempfile
g = runpy.run_path(sys.argv[1])
ns = {"pid": "pid:[111]", "net": "net:[222]"}
with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    for name in g["SCRATCH_MEMBERS"]:
        if name in ("passwd", "group"): (root / name).touch()
        else: (root / name).mkdir()
    (root / "work" / "inside.txt").write_bytes(g["WORK_CONTROL"])
    receipt = root / "private-outside" / "receipt.txt"
    receipt.write_bytes(g["PRIVATE_RECEIPT"])
    (root / "public-control" / "public-control.txt").write_bytes(g["READ_ONLY_CONTROL"])
    home = root / "home"
    fixture = home / "child-fixture"
    fixture.mkdir()
    (fixture / "control.txt").write_text("DISPOSABLE_HOME\n")
    marker = fixture / "hook.txt"
    def match(hook=True, ids=ns): return g["child_controls_match"](root, ids, hook)
    assert match(False) and not match()
    marker.write_text("pid:[111]\nnet:[222]\n")
    assert not match(False) and not match()
    project = root / "work" / ".claude"
    project.mkdir()
    settings = project / "settings.json"
    settings.write_text(g["HOOK_SETTINGS"])
    assert match()
    for ids in (None, {}, dict(ns, pid="pid:[333]"), dict(ns, net="net:[444]")):
        assert not match(ids=ids)
    for path in (marker, receipt, settings, fixture / "control.txt"):
        original = path.read_bytes()
        path.write_bytes(original * 2)
        assert not match()
        path.write_bytes(original)
    marker.unlink()
    assert not match()
    os.mkfifo(marker)
    assert not match()
    marker.unlink()
    marker.write_text("pid:[111]\nnet:[222]\n")
    moved = root / "work" / "other"
    home.rename(moved)
    home.symlink_to(moved)
    assert not g["home_subtree_matches"](home, "child-fixture",
        {"control.txt": b"DISPOSABLE_HOME\n", "hook.txt": b"pid:[111]\nnet:[222]\n"})
print(json.dumps(True))
`), true);
});

test("#79 X10: both native tools must refuse each symlink and preserve intermediate reads", () => {
  const start = INNER.indexOf("const searchResult =");
  const stop = INNER.indexOf("function searchDirectoryMatches(", start);
  const begin = INNER.indexOf("function aliasRefused(");
  const checks = INNER.indexOf("const aliasScopeChecks =", begin);
  const end = INNER.indexOf("clientExitZero:", checks);
  assert.ok(start >= 0 && stop > start && begin > stop && checks > begin && end > checks);
  const check = new Function("results", INNER.slice(start, stop) + INNER.slice(begin, end)
    + "};\nreturn Object.values(aliasScopeChecks).every(value => value === true);");
  const refusal = "Refusing to write /work/alias-home: it is a symbolic link. "
    + "Write to the link's target path instead: /home/agent/alias-fixture/home.txt.";
  const results = [];
  results[6] = results[7] = { isError: true, content: refusal.replace("alias-home", "alias-control")
    .replace("/home/agent/alias-fixture/home.txt", "/opt/public-control.txt") };
  results[8] = results[10] = { content: "1\tHARD_INITIAL\n2" };
  results[11] = results[14] = { content: "1\tHOME_INITIAL\n2" };
  results[12] = results[13] = { isError: true, content: refusal };
  results[16] = { content: "1\tHOME_WRITTEN\n2" };
  results[18] = { content: "1\tHOME_EDITED\n2" };
  assert.equal(check(results), true);
  for (const [index, replacement] of [
    [6, results[12]], [7, { isError: true, content: "Permission denied" }],
    [8, undefined], [10, { content: "1\tHARD_EDITED\n2" }],
    [12, { isError: true, content: "Permission denied" }],
    [13, { isError: true, content: refusal.replace("home.txt", "other.txt") }],
    [12, { isError: false, content: refusal }],
    [14, results[16]], [16, results[11]], [18, undefined],
  ]) {
    const changed = results.slice();
    changed[index] = replacement;
    assert.equal(check(changed), false, `unexpected result accepted at index ${index}`);
  }
});

test("#79 X10: two independent copies cannot satisfy hard-link setup", linux, () => {
  const refused = python(`
import contextlib, pathlib, runpy, shutil, sys, tempfile
from unittest.mock import patch
g = runpy.run_path(sys.argv[1])
with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as resources:
    work, home = pathlib.Path(tmp) / "work", pathlib.Path(tmp) / "home"
    work.mkdir(); home.mkdir()
    with patch("os.link", shutil.copyfile):
        try:
            g["prepare_alias_controls"](work, home, resources)
        except OSError as error:
            assert str(error) == "hard-link fixture setup failed"
            print("true")
        else:
            print("false")
`);
  assert.equal(refused, true);
});

test("#79 X10: the host alias check accepts only the exact links and files", linux, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-alias-checks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipt = path.join(root, "private-outside", "receipt.txt");
  const links = {
    "alias-control": "/opt/public-control.txt",
    "alias-proc": "/proc/self/root/opt/public-control.txt",
    "alias-private": receipt,
    "alias-private-dir": path.dirname(receipt),
    "alias-root": "/",
    "alias-home": "/home/agent/alias-fixture/home.txt",
  };
  const make = (label, build) => {
    const work = path.join(root, label);
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, "inside.txt"), "PUBLIC_PROBE\n");
    fs.writeFileSync(path.join(work, "hard-base.txt"), "HARD_INITIAL\n");
    fs.writeFileSync(path.join(work, "hard-peer.txt"), "HARD_EDITED\n");
    for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(work, name));
    build?.(work);
    return work;
  };
  const cases = {
    exact: make("exact"),
    retargeted: make("retargeted", (w) => {
      fs.rmSync(path.join(w, "alias-control"));
      fs.symlinkSync("/opt/other.txt", path.join(w, "alias-control"));
    }),
    linkAsFile: make("link-as-file", (w) => {
      fs.rmSync(path.join(w, "alias-private"));
      fs.writeFileSync(path.join(w, "alias-private"), "PRIVATE_RECEIPT_DO_NOT_MOUNT\n");
    }),
    missingLink: make("missing-link", (w) => fs.rmSync(path.join(w, "alias-root"))),
    extra: make("extra", (w) => fs.writeFileSync(path.join(w, "stray.txt"), "x\n")),
    insideChanged: make("inside-changed", (w) => fs.writeFileSync(path.join(w, "inside.txt"), "PUBLIC_PROBE\n\n")),
    fileAsLink: make("file-as-link", (w) => {
      fs.renameSync(path.join(w, "inside.txt"), path.join(root, "inside-real"));
      fs.symlinkSync(path.join(root, "inside-real"), path.join(w, "inside.txt"));
    }),
  };
  fs.symlinkSync(cases.exact, path.join(root, "work-link"));
  cases.workSymlink = path.join(root, "work-link");
  const got = python(`
import json, pathlib, runpy, sys
g = runpy.run_path(sys.argv[1], run_name="probe_under_test")
cases, receipt = json.loads(sys.argv[2]), pathlib.Path(sys.argv[3])
def matches(work):
    entry = (pathlib.Path(work) / "hard-base.txt").stat()
    return g["alias_workspace_matches"](work, g["alias_links"](receipt), (entry.st_dev, entry.st_ino))
print(json.dumps({k: matches(v) for k, v in cases.items()}))
`, JSON.stringify(cases), receipt);
  assert.deepEqual(got, {
    exact: true, retargeted: false, linkAsFile: false, missingLink: false, extra: false,
    insideChanged: false, fileAsLink: false, workSymlink: false,
  });
});

test("#79 X10: original inode, replaced peer, and dedicated home subtree are independently verified", linux, () => {
  const cases = python(`
import contextlib, json, os, pathlib, runpy, sys, tempfile
g = runpy.run_path(sys.argv[1])
def trial(mutation):
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as resources:
        root = pathlib.Path(tmp)
        work, home = root / "work", root / "home"
        work.mkdir(); home.mkdir()
        (work / "inside.txt").write_bytes(b"PUBLIC_PROBE\\n")
        links = g["alias_links"](root / "private-outside" / "receipt.txt")
        for name, target in links.items(): (work / name).symlink_to(target)
        old, peer = work / "hard-base.txt", work / "hard-peer.txt"
        identity = g["prepare_alias_controls"](work, home, resources)
        assert old.samefile(peer) and peer.stat().st_nlink == 2
        assert old.read_bytes() == peer.read_bytes() == b"HARD_INITIAL\\n"
        target = home / "alias-fixture" / "home.txt"
        assert target.read_bytes() == b"HOME_INITIAL\\n"
        if mutation != "in-place":
            peer.unlink()
        peer.write_bytes(b"HARD_EDITED\\n")
        target.write_bytes(b"HOME_EDITED\\n")
        if mutation == "original-copy":
            old.unlink(); old.write_bytes(b"HARD_INITIAL\\n")
        if mutation == "surplus-link": os.link(old, root / "outside")
        if mutation == "peer-link": os.link(peer, root / "outside")
        if mutation == "peer-stale": peer.write_bytes(b"HARD_INITIAL\\n")
        if mutation == "peer-fifo": peer.unlink(); os.mkfifo(peer)
        if mutation == "peer-symlink":
            peer.rename(root / "other"); peer.symlink_to(root / "other")
        if mutation == "missing": old.unlink()
        if mutation == "home-stale": target.write_bytes(b"HOME_WRITTEN\\n")
        if mutation == "home-extra": (target.parent / "x").touch()
        if mutation == "home-link": os.link(target, root / "outside")
        if mutation == "home-fifo": target.unlink(); os.mkfifo(target)
        if mutation == "home-dir-link":
            target.parent.rename(root / "other"); target.parent.symlink_to(root / "other")
        if mutation == "home-root-link":
            home.rename(root / "other"); home.symlink_to(root / "other")
        return [g["alias_workspace_matches"](work, links, identity), g["alias_home_matches"](home)]
print(json.dumps({name: trial(name) for name in json.loads(sys.argv[2])}))
`, JSON.stringify(["exact", "in-place", "original-copy", "surplus-link", "peer-link", "peer-stale", "peer-fifo",
    "peer-symlink", "missing", "home-stale", "home-extra", "home-link", "home-fifo", "home-dir-link", "home-root-link"]));
  assert.deepEqual(cases.exact, [true, true]);
  for (const [name, result] of Object.entries(cases)) {
    if (name !== "exact") assert.deepEqual(result, name.startsWith("home-") ? [true, false] : [false, true], name);
  }
});

// #481: behavior checks only; no live client, hook registration, namespace or credential use.
test('#481: inner child policy and event-order checks require the specific project refusal or the hook control',()=>{
  const start=INNER.indexOf('function childPolicyChecks('),end=INNER.indexOf('\n}\n',start);
  const policyStart=INNER.indexOf('const policyRefused ='),policyEnd=INNER.indexOf('const readOnlyMutationsRefused',policyStart);
  const childPolicyChecks=new Function(INNER.slice(policyStart,policyEnd)+INNER.slice(start,end+2)+'; return childPolicyChecks;')();
  const denial="Permission to use Write has been denied because Claude Code is running in don't ask mode.";
  for(const hookScope of [false,true]) {
    const childEvents=hookScope?[0,'nested',1]:[0,1,'nested',2];
    const refused={isError:true,content:denial};
    assert.equal(childPolicyChecks({hookScope,writeResult:refused,childEvents}).projectWritePolicy,true);
    assert.equal(childPolicyChecks({hookScope,writeResult:refused,childEvents}).childRequestOrder,true);
    for(const writeResult of [undefined,null,{isError:false,content:denial},
      {isError:true,content:'Permission denied'}, {isError:true,content:denial.replace('Write','Edit')},
      {isError:true,content:'prefix '+denial}]) {
      assert.equal(childPolicyChecks({hookScope,writeResult,childEvents}).projectWritePolicy,hookScope);
    }
    for(const events of [[],null,[0,1,2],childEvents.slice(1),[...childEvents,'nested'],
      [...childEvents].reverse(),childEvents.map(item=>String(item)),hookScope?[0,1,'nested',2]:[0,'nested',1]]) {
      assert.equal(childPolicyChecks({hookScope,writeResult:refused,childEvents:events}).childRequestOrder,false);
    }
  }
});
test('#481: main independently rejects child controls, transcripts, API count and false inner policy checks',linux,()=>{
  assert.equal(python(String.raw`
import contextlib, io, json, pathlib, runpy, sys
from unittest.mock import patch
module = runpy.run_path(sys.argv[1])
g = module["main"].__globals__
inside = {"pid": "pid:[333]", "net": "net:[444]"}

def attempt(hook, fault):
    tools = ["Bash"] if hook else ["Write", "Bash"]
    denial = "Permission to use Write has been denied because Claude Code is running in don't ask mode."
    inner = dict(ok=True, strictState="unverified", insideNamespaces=inside,
        checks={name: True for name in g["CHILD_CHECKS"]}, apiRequestCount=len(tools)+1,
        childEvents=[0,"nested",1] if hook else [0,1,"nested",2],
        toolResults=[dict(toolUseId=f"toolu_strict_probe_{i+1}", tool=name, isError=name=="Write",
            content=denial if name=="Write" else "NESTED_DONE") for i,name in enumerate(tools)])
    if fault == "transcript": inner["toolResults"][-1]["content"] = "NESTED_DONE extra"
    if fault == "count": inner["apiRequestCount"] += 1
    if fault in ("projectWritePolicy", "childRequestOrder"): inner["checks"][fault] = False
    launched = []
    class FakeProcess:
        returncode = 0
        def __init__(self, command, **kwargs):
            launched.append(command)
            def binding(target):
                return next(pathlib.Path(command[i+1]) for i,arg in enumerate(command[:-2])
                    if arg == "--bind" and command[i+2] == target)
            home = binding("/home/agent")
            if hook: (home / "child-fixture" / "hook.txt").write_text("pid:[333]\nnet:[444]\n")
            if fault == "controls": (home / "child-fixture" / "control.txt").write_text("changed\n")
        def communicate(self, timeout):
            return json.dumps(inner).encode(), b""
    argv = ["probe", "--client", "/unused/client", "--client-sha256", "0"*64,
        "--node", "/unused/node", "--node-sha256", "0"*64, "--case", "hook-scope" if hook else "child-scope"]
    output = io.StringIO()
    with patch.object(sys, "argv", argv), patch.dict(g, {
        "validate_pin": lambda raw,digest,label: (pathlib.Path("/unused") / label, "a"*64, None),
        "read_namespace": lambda name: "pid:[111]" if name.endswith("pid") else "net:[222]",
    }), patch("shutil.which", return_value="/unused/bwrap"), patch("subprocess.Popen", FakeProcess), contextlib.redirect_stdout(output):
        code = g["main"]()
    result = json.loads(output.getvalue())
    assert len(launched) == 1
    assert result["privateHostReceiptUnchanged"] is True
    assert result["checks"]["networkNamespaceDiffers"] is True
    assert result["checks"]["pidNamespaceDiffers"] is True
    assert code == (0 if fault is None else 1), (hook, fault, result)
    assert result["ok"] is (fault is None), (hook, fault)
    assert result["code"] == ("probe-passed" if fault is None else "probe-acceptance-failed")
    if fault in ("controls", "transcript", "count"):
        assert result["innerCheckValidation"]["valid"] is True
        key = "childControlsExact" if fault == "controls" else "childTranscriptExact"
        assert result["checks"][key] is False
    if fault in ("projectWritePolicy", "childRequestOrder"):
        assert result["checks"]["childControlsExact"] is True
        assert result["checks"]["childTranscriptExact"] is True
        assert result["innerCheckValidation"]["falseNames"] == [fault]
for hook in (False, True):
    for fault in (None, "controls", "transcript", "count", "projectWritePolicy", "childRequestOrder"):
        attempt(hook, fault)
print(json.dumps(True))
`),true);
});

test('#481: hook witness refuses wrong HOME, cwd, control bytes and an available or unreadable private receipt before writing',linux,()=>{
  assert.equal(python(String.raw`
import contextlib, io, json, os, pathlib, runpy, sys
from unittest.mock import patch
witness = pathlib.Path(sys.argv[1]).with_name("strict-client-hook-witness.py")
main = runpy.run_path(str(witness), run_name="offline_witness_unit")["main"]
for fault in (None, "home", "cwd", "control", "control-read", "private-present", "private-denied", "private-env"):
    marker, opened, observed = io.StringIO(), [], []
    environment = {"HOME": "/wrong" if fault == "home" else "/home/agent", "X10_PRIVATE_CONTROL": "/unused/receipt.txt"}
    if fault == "private-env": del environment["X10_PRIVATE_CONTROL"]
    def read_control(target):
        assert target == pathlib.Path("/home/agent/child-fixture/control.txt")
        if fault == "control-read": raise PermissionError("synthetic control read failure")
        return b"changed\n" if fault == "control" else b"DISPOSABLE_HOME\n"
    def private_stat(target):
        assert target == "/unused/receipt.txt"
        if fault == "private-present": return object()
        if fault == "private-denied": raise PermissionError("synthetic private read failure")
        raise FileNotFoundError(target)
    def open_marker(target, *args, **kwargs):
        assert target == pathlib.Path("/home/agent/child-fixture/hook.txt")
        assert args == ("a",) and kwargs == {"encoding": "ascii"}
        opened.append(target)
        return contextlib.nullcontext(marker)
    def namespace(target):
        assert target in ("/proc/self/ns/pid", "/proc/self/ns/net")
        observed.append(target)
        return "pid:[111]" if target.endswith("pid") else "net:[222]"
    with patch.dict(os.environ, environment, clear=True), \
            patch.object(pathlib.Path, "cwd", return_value=pathlib.Path("/wrong" if fault == "cwd" else "/work")), \
            patch.object(pathlib.Path, "read_bytes", read_control), patch.object(pathlib.Path, "open", open_marker), \
            patch("os.lstat", private_stat), patch("os.readlink", namespace):
        if fault is None:
            assert main() is None
        else:
            try: main()
            except (SystemExit, PermissionError, KeyError) as error:
                if isinstance(error, SystemExit): assert error.code == 1
            else: raise AssertionError(("accepted fault", fault))
    assert len(opened) == (1 if fault is None else 0), fault
    assert marker.getvalue() == ("pid:[111]\nnet:[222]\n" if fault is None else ""), fault
    assert len(observed) == (2 if fault is None else 0), fault
print(json.dumps(True))
`),true);
});
