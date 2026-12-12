import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mountType, observeFilesystem } from "./live/strict-benchmark-root.mjs";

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
