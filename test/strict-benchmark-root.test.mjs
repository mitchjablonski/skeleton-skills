import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mountType, observeFilesystem, summarizeGuardSamples } from "./live/strict-benchmark-root.mjs";
import { summarizeCost } from "./live/strict-anchor-cost-report.mjs";

const guard = fileURLToPath(new URL("./live/strict-guard-benchmark.mjs", import.meta.url));
function benchmarkParent(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "skel-guard-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function measure(parent, args, injection) {
  const entry = injection ? ["--input-type=module", "--eval", injection, guard] : [guard];
  const result = spawnSync(process.execPath, [...entry, "--parent", parent, ...args], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  assert.ok(!result.stdout.includes(parent));
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, report.status === "ok" ? 0 : 1);
  return report;
}

function costBatch(n = 1000) {
  const attempts = Array.from({ length: n }, (_, i) => {
    const arm = ns => ({ id: i + 1, ok: true, ns });
    return { first: i % 2 ? "protected" : "baseline", baseline: arm(50_000_000),
      protected: arm(150_000_000 + (i >= 996 ? 1 : 0)), submit: arm(250_000_000 + (i >= 962 ? 1 : 0)),
      control: arm(1_000_000_000) };
  });
  return { requested: n, sampling: "iid", cleanupVerified: true, attempts };
}

test("X8 compares one-sided upper bounds and reports point estimates separately", () => {
  const batch = costBatch();
  const before = structuredClone(batch);
  const report = summarizeCost(batch);
  assert.deepEqual(batch, before);
  assert.equal(report.inconclusive, false);
  assert.equal(report.added.p99, 100_000_000);
  assert.equal(report.submit.p95, 250_000_000);
  assert.equal(report.addedWithinLimit, true);
  assert.equal(report.submitWithinLimit, true);
  batch.attempts[995].protected.ns++;
  batch.attempts[961].submit.ns++;
  const over = summarizeCost(batch);
  assert.equal(over.added.p99, 100_000_000);
  assert.equal(over.submit.p95, 250_000_000);
  assert.equal(over.added.upper95IfIID, 100_000_001);
  assert.equal(over.submit.upper95IfIID, 250_000_001);
  assert.equal(over.addedWithinLimit, false);
  assert.equal(over.submitWithinLimit, false);
  batch.attempts[0].control.ns++;
  const timeout = summarizeCost(batch);
  assert.equal(timeout.timeouts, 1);
  assert.equal(timeout.inconclusive, true);
  assert.equal(timeout.addedWithinLimit, null);
  batch.attempts[0].control.ok = false;
  batch.attempts[1].control = { id: 2, ok: false, timedOut: true };
  delete batch.attempts[1].baseline;
  assert.equal(summarizeCost(batch).timeouts, 2);
});

test("X8 pairs before ranking and preserves signed differences", () => {
  const batch = costBatch();
  batch.attempts.forEach((row, i) => {
    row.protected.ns = row.baseline.ns + 1000 - i;
    row.submit.ns = 1000 - i;
  });
  const ranks = summarizeCost(batch);
  assert.deepEqual([ranks.added.p99, ranks.added.upper95IfIID], [990, 996]);
  assert.deepEqual([ranks.submit.p95, ranks.submit.upper95IfIID], [950, 962]);
  batch.attempts.forEach((row, i) => {
    row.baseline.ns = i < 20 ? 1 : 500;
    row.protected.ns = i < 980 ? 2 : 501;
  });
  const { added, baseline, protected: arm } = summarizeCost(batch);
  assert.equal(added.median, -498);
  assert.equal(added.p99, 1);
  assert.equal(arm.p99 - baseline.p99, 1);
  batch.attempts.slice(0, 20).forEach(row => row.protected.ns = 501);
  assert.equal(summarizeCost(batch).added.p99, 500);
});

test("X8 missing, failed or mismatched data and uncertain cleanup never qualify", () => {
  const small = summarizeCost(costBatch(999));
  assert.equal(small.added.p99, undefined);
  assert.equal(small.added.upper95IfIID, undefined);
  assert.equal(summarizeCost(costBatch(1001)).addedWithinLimit, null);
  assert.equal(small.addedWithinLimit, null);
  assert.equal(small.inconclusive, true);
  for (const change of [
    b => delete b.sampling, b => b.sampling = "serial",
    b => b.attempts.pop(), b => b.attempts.push({}), b => b.cleanupVerified = false,
    b => b.attempts[0].first = "protected",
    b => b.attempts[0].baseline.id++, b => b.attempts[0].protected.ok = false,
    b => b.attempts[0].baseline.ns = -1, b => b.attempts[0].protected.ns = Infinity,
    b => delete b.attempts[0].submit, b => delete b.attempts[0].control,
  ]) {
    const batch = costBatch();
    change(batch);
    const result = summarizeCost(batch);
    assert.equal(result.inconclusive, true, String(change));
    assert.equal(result.addedWithinLimit, null);
    assert.equal(result.submitWithinLimit, null);
  }
});

test("X8 CLI requires explicit bounded options and reports only diagnostic data",
  { skip: process.platform !== "linux" }, t => {
    const parent = benchmarkParent(t);
    const cli = fileURLToPath(new URL("./live/strict-anchor-cost.mjs", import.meta.url));
    function invoke(pairs, inject = []) {
      const child = spawnSync(process.execPath, [...inject, cli, "--parent", parent, "--pairs", pairs,
        "--revision", "a".repeat(40)], { encoding: "utf8", timeout: 30_000 });
      assert.ifError(child.error);
      assert.equal(child.stderr, "");
      assert.ok(!child.stdout.includes(parent));
      assert.deepEqual(fs.readdirSync(parent), []);
      const report = JSON.parse(child.stdout);
      assert.equal(child.status, report.status === "collected" ? 0 : 1);
      assert.equal(report.strictState, "unverified");
      assert.equal(report.summary.inconclusive, true);
      return report;
    }
    for (const n of ["0", "1001"]) assert.equal(invoke(n).stage, "options");
    // Observe each installed pointer and both directory barriers while locked.
    // Lock release also syncs both directories, so it cannot stand in for either.
    const run = invoke("2", ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      const mkdir = fs.mkdirSync, sync = fs.fsyncSync;
      const events = [];
      let store, pending = [];
      fs.mkdirSync = (name, ...args) => {
        const result = mkdir(name, ...args);
        if (path.basename(name) === ".publication-lock") events.push("lock:" + path.basename(path.dirname(name)));
        return result;
      };
      fs.fsyncSync = fd => {
        const name = fs.readlinkSync("/proc/self/fd/" + fd);
        if (path.basename(name) === "current.json") {
          assert.equal(pending.length, 0);
          store = path.dirname(name);
          pending = [name, store, path.dirname(store)];
          events.push("sync:" + path.basename(store));
        }
        if (pending.length) {
          assert.equal(name, pending.shift());
          assert.ok(fs.existsSync(path.join(store, ".publication-lock", "holder.json")));
        }
        return sync(fd);
      };
      await import(pathToFileURL(process.argv[1]));
      if (!process.exitCode) {
        const order = ["baseline", "protected", "extra", "protected", "extra", "baseline"];
        assert.equal(pending.length, 0);
        assert.deepEqual(events, order.flatMap(name => ["lock:" + name, "sync:" + name]));
      }
    `]);
    assert.equal(run.cleanupVerified, true);
    if (run.filesystem.mountType !== "ext4" || run.filesystem.statfsMagic !== "0xef53") {
      assert.equal(run.status, "failed");
      assert.equal(run.stage, "filesystem");
      assert.deepEqual(run.attempts, []);
      return;
    }
    assert.equal(run.status, "collected");
    assert.deepEqual(run.attempts.map(row => row.first), ["baseline", "protected"]);
    assert.equal(run.summary.added.n, 2);
    assert.equal(run.summary.submit.n, 0);
    assert.equal(run.summary.timeouts, null);
    for (const type of ["undefined", "0"]) {
      const unknown = invoke("1", ["--input-type=module", "--eval", `
        import fs from "node:fs";
        import { pathToFileURL } from "node:url";
        const statfs = fs.statfsSync;
        fs.statfsSync = () => { fs.statfsSync = statfs; return { type: ${type} }; };
        await import(pathToFileURL(process.argv[1]));
      `]);
      assert.equal(unknown.stage, "filesystem");
      assert.deepEqual(unknown.attempts, []);
      assert.equal(unknown.cleanupVerified, true);
    }
    // Fail only the extra transaction. Retain the paired baseline, failed arm
    // and cleanup evidence without turning a partial attempt into a sample.
    const partial = invoke("2", ["--input-type=module", "--eval", `
      import fs from "node:fs";
      import { pathToFileURL } from "node:url";
      const rename = fs.renameSync;
      fs.renameSync = (src, dest) => {
        if (dest.endsWith("/extra/current.json")) throw Object.assign(Error("private failure " + dest), { code: "EIO" });
        return rename(src, dest);
      };
      await import(pathToFileURL(process.argv[1]));
    `]);
    assert.equal(partial.status, "failed"); // invoke also checks exit 1 for a failed report.
    assert.equal(partial.failure, "EIO");
    assert.ok(!JSON.stringify(partial).includes("private failure"));
    assert.equal(partial.cleanupVerified, true);
    assert.equal(partial.attempts.length, 1);
    assert.equal(partial.attempts[0].baseline.ok, true);
    assert.equal(partial.attempts[0].protected.ok, false);
    assert.equal(partial.summary.added.n, 0);
  });

test("guard summaries sort unsorted samples, average an even middle and preserve raw order", () => {
  const samples = [8, 10, 4, 2].map(ms => ({ guardInside: ms, guardOutside: ms * 2 }));
  const before = structuredClone(samples);
  assert.deepEqual(summarizeGuardSamples(samples), {
    guardInside: { median: 6, max: 10, p95: null },
    guardOutside: { median: 12, max: 20, p95: null },
  });
  assert.deepEqual(samples, before);
});

test("guard summary reports nearest-rank p95 only at the 30-trial boundary", () => {
  for (const n of [29, 30]) {
    const samples = Array.from({ length: n }, (_, i) => ({ stopDrift: n - i }));
    assert.deepEqual(summarizeGuardSamples(samples).stopDrift,
      { median: (n + 1) / 2, max: n, p95: n === 30 ? 29 : null });
  }
});

test("guard benchmark times a complete sequence in a disposable project", { skip: process.platform !== "linux" }, t => {
  const parent = benchmarkParent(t);
  const report = measure(parent, ["--files", "1"]);
  assert.equal(report.status, "ok", report.stage);
  assert.equal(report.strictState, "unverified");
  assert.equal(report.completed, 1);
  assert.equal(report.initialBytes, 4096);
  assert.equal(report.cleanupVerified, true);
  assert.deepEqual(fs.readdirSync(parent), []);
  const [row] = report.samplesMs;
  assert.deepEqual(Object.keys(row), ["nodeStartup", "guardInside", "guardOutside",
    "stopFirstClean", "stopClean", "stopDrift", "stopRepeat", "doneDrift", "stopRepaired", "doneClean"]);
  for (const [key, value] of Object.entries(row)) {
    assert.ok(Number.isFinite(value) && value > 0);
    assert.deepEqual(report.summaryMs[key], { median: value, max: value, p95: null });
  }
});

test("guard benchmark refuses project ancestors and unbounded work", { skip: process.platform !== "linux" }, t => {
  const parent = benchmarkParent(t);
  const child = path.join(parent, "scratch");
  fs.mkdirSync(child);
  for (const args of [["--trials", "31"], ["--files", "0"], ["--unknown"]]) {
    assert.equal(measure(child, args).stage, "options");
  }
  for (const marker of [".git", ".skeleton"]) {
    const link = path.join(parent, marker);
    fs.symlinkSync("missing", link);
    const report = measure(child, []);
    assert.equal(report.stage, "parent");
    assert.equal(report.cleanupVerified, null);
    assert.deepEqual(fs.readdirSync(child), []);
    fs.unlinkSync(link);
  }
});

test("a queued interrupt on the final trial suppresses timings after cleanup", { skip: process.platform !== "linux" }, t => {
  const parent = benchmarkParent(t);
  const report = measure(parent, ["--files", "1"], `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = cp.spawnSync;
    cp.spawnSync = (exe, argv, opts) => {
      const result = spawn(exe, argv, opts);
      // Model deferred delivery during the last synchronous child. Only
      // emit in this benchmark process, without signalling the test runner.
      if (argv[1] === "done" && result.status === 0)
        setImmediate(() => process.emit("SIGINT"));
      return result;
    };
    syncBuiltinESMExports();
    await import("./test/live/strict-guard-benchmark.mjs");
  `);
  assert.equal(report.status, "failed");
  assert.equal(report.completed, 1);
  assert.equal(report.stage, "interrupted");
  assert.equal(report.cleanupVerified, true);
  assert.equal(report.samplesMs, undefined);
  assert.equal(report.summaryMs, undefined);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("silent Stop on drift invalidates even earlier trials", { skip: process.platform !== "linux" }, t => {
  const parent = benchmarkParent(t);
  const report = measure(parent, ["--files", "1", "--trials", "3"], `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = cp.spawnSync;
    let setups = 0;
    cp.spawnSync = (exe, argv, opts) => {
      if (argv[1] === "init") setups++;
      if (setups === 2 && argv[0].endsWith("/skel-stop.mjs"))
        return { status: 0, signal: null, stdout: "", stderr: "" };
      return spawn(exe, argv, opts);
    };
    syncBuiltinESMExports();
    await import("./test/live/strict-guard-benchmark.mjs");
  `);
  assert.equal(report.status, "failed");
  assert.equal(report.completed, 1);
  assert.equal(report.stage, "stopDrift");
  assert.equal(report.cleanupVerified, true);
  assert.equal(report.samplesMs, undefined);
  assert.equal(report.summaryMs, undefined);
  assert.deepEqual(fs.readdirSync(parent), []);
});

for (const [fault, stage] of [["silent-outside", "guardOutside"], ["allow-outside", "guardOutside"],
  ["nonblocking-drift", "stopDrift"], ["successful-drift-done", "doneDrift"]]) {
  test(`guard benchmark rejects ${fault} and suppresses timings after cleanup`, { skip: process.platform !== "linux" }, t => {
    const parent = benchmarkParent(t);
    const report = measure(parent, ["--files", "1"], `
      import cp from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = cp.spawnSync;
      const fault = ${JSON.stringify(fault)};
      cp.spawnSync = (exe, argv, opts) => {
        const result = spawn(exe, argv, opts);
        if (argv[0].endsWith("/skel-hook.mjs") && JSON.parse(opts.input).tool_input.old_string === "// exterior") {
          if (fault === "silent-outside") return { ...result, stdout: "" };
          if (fault === "allow-outside") {
            const reply = JSON.parse(result.stdout);
            reply.hookSpecificOutput.permissionDecision = "allow";
            return { ...result, stdout: JSON.stringify(reply) };
          }
        }
        if (fault === "nonblocking-drift" && argv[0].endsWith("/skel-stop.mjs") && result.stdout) {
          const reply = JSON.parse(result.stdout);
          if (reply.decision === "block") {
            delete reply.decision;
            return { ...result, stdout: JSON.stringify(reply) };
          }
        }
        if (fault === "successful-drift-done" && argv[1] === "done" && result.status === 1)
          return { ...result, status: 0 }; // Even a convincing diagnostic cannot replace a failure exit.
        return result;
      };
      syncBuiltinESMExports();
      await import("./test/live/strict-guard-benchmark.mjs");
    `);
    assert.equal(report.status, "failed");
    assert.equal(report.completed, 0);
    assert.equal(report.stage, stage);
    assert.equal(report.cleanupVerified, true);
    assert.equal(report.samplesMs, undefined);
    assert.equal(report.summaryMs, undefined);
    assert.deepEqual(fs.readdirSync(parent), []);
  });
}

test("benchmark reports cleanup after a failed marker write and never recurses into an unmarked root",
  { skip: process.platform !== "linux" }, t => {
    // Keep the write fault confined to the benchmark subprocess.
    const script = `
      import fs from "node:fs";
      const write = fs.writeFileSync;
      // With --eval the mode takes the script-name slot, ahead of benchmark arguments.
      const mode = process.argv[1];
      fs.writeFileSync = (file, data, options) => {
        if (!String(file).endsWith("/.strict-perf-owner")) return write(file, data, options);
        if (mode !== "empty") write(file, mode === "partial" ? "partial" : data, options);
        throw Object.assign(Error("fixture write failed"), { code: "ENOSPC" });
      };
      await import("./test/live/strict-capture-benchmark.mjs");
    `;
    for (const mode of ["empty", "partial", "full-then-error"]) {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "skel-marker-"));
      t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
      const result = JSON.parse(execFileSync(process.execPath,
        ["--input-type=module", "--eval", script, mode, "--local-parent", parent],
        { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 30_000 }));
      const [root] = result.roots;
      assert.equal(root.status, "unsupported");
      assert.equal(root.reason, "ENOSPC");
      assert.equal(root.filesystem.statfsMagic, "0x" + fs.statfsSync(parent).type.toString(16));
      assert.ok(Number.isFinite(root.cleanupMs) && root.cleanupMs >= 0);
      assert.equal(root.cleanupVerified, mode === "empty");
      const entries = fs.readdirSync(parent);
      assert.equal(entries.length, mode === "empty" ? 0 : 1);
      if (mode !== "empty") {
        assert.match(root.cleanupReason, /ENOTEMPTY|EEXIST/);
        const retained = fs.readFileSync(path.join(parent, entries[0], ".strict-perf-owner"), "utf8");
        assert.match(retained, mode === "partial" ? /^partial$/ : /^[a-f0-9-]{36}$/);
      }
    }
  });

test("benchmark uses the open descriptor's mount, including stacked mounts and optional fields", () => {
  const rows = [
    "701 1 8:1 / /tmp rw - ext4 /dev/fixture rw",
    "70 1 8:1 / /tmp rw shared:2 master:3 - ext3 /dev/fixture rw",
    "7 1 0:57 / /tmp rw - 9p private-source rw,aname=drvfs",
  ].join("\n");
  assert.equal(mountType("pos:\t0\nmnt_id:\t70\n", rows), "ext3");
  assert.equal(mountType("mnt_id: 7", rows), "9p");
  assert.equal(mountType("mnt_id: 701", rows), "ext4");
});

test("unknown or ambiguous mount evidence stays unknown", () => {
  const row = "7 1 0:57 / /tmp rw - 9p private-source rw";
  for (const text of ["", "mnt_id: 5", "mnt_id: 7\nmnt_id: 7", "mnt_id: 7x"]) {
    assert.equal(mountType(text, row), null);
  }
  for (const text of ["", row + "\n" + row, row.split(" - ")[0], row.replace("9p", "/private")]) {
    assert.equal(mountType("mnt_id: 7", text), null);
  }
});

test("root observations stay local to the fixture and never follow a final symlink",
  { skip: process.platform !== "linux" }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-mount-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const observed = observeFilesystem(root);
    assert.equal(observed.statfsMagic, "0x" + fs.statfsSync(root).type.toString(16));
    assert.match(observed.mountType, /^[A-Za-z0-9._-]+$/);
    const alias = path.join(root, "alias");
    fs.symlinkSync(root, alias);
    assert.deepEqual(observeFilesystem(alias), { mountType: null, statfsMagic: null });
  });
