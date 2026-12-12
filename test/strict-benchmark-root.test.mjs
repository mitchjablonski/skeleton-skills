import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mountType, observeFilesystem } from "./live/strict-benchmark-root.mjs";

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
