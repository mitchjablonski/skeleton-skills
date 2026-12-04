import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { captureStrictManifest } from "../lib/strict-capture.mjs";
import { STRICT_ENUMERATION_POLICY_IDENTITY } from "../lib/strict-enumeration.mjs";
import { createStrictOutputManifest, verifyStrictOutputTree } from "../lib/strict-output-manifest.mjs";

function createOutputFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skel-output-verifier-"));
  let fd;
  t.after(() => {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.chmodSync(root, 0o700);
  const src = path.join(root, "src");
  const script = path.join(src, "script.sh");
  const readme = path.join(root, "README.txt");
  fs.mkdirSync(src, { mode: 0o700 });
  fs.chmodSync(src, 0o700);
  fs.writeFileSync(script, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(script, 0o755);
  fs.writeFileSync(readme, "managed output\n");
  fs.chmodSync(readme, 0o644);
  fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  const capture = () => captureStrictManifest(fd, [
    { path: "README.txt", mode: "whole" },
    { path: "src/script.sh", mode: "whole" },
  ]);
  const expected = createStrictOutputManifest(capture(), STRICT_ENUMERATION_POLICY_IDENTITY);
  assert.deepEqual(verifyStrictOutputTree(fd, expected.outputVersion), expected);
  return { root, src, script, readme, fd, capture, expected };
}

test("verifyStrictOutputTree refuses malformed outputVersion identities before inspecting descriptors", () => {
  for (const badId of [
    "",
    "A".repeat(64),
    "a".repeat(63),
    "a".repeat(65),
    "g".repeat(64),
    null,
    123,
    undefined,
    "a".repeat(64) + " ",
  ]) {
    assert.throws(() => verifyStrictOutputTree(-1, badId), /invalid managed output identity/);
  }
});

test("verifyStrictOutputTree refuses symlinks, hardlinks and FIFOs in the managed output tree", {
  skip: process.platform !== "linux",
}, t => {
  const { root, src, script, fd, expected } = createOutputFixture(t);
  const unsupportedEntries = [
    [path.join(root, "link.sh"), entry => fs.symlinkSync(script, entry)],
    [path.join(root, "link-dir"), entry => fs.symlinkSync(src, entry, "dir")],
    [path.join(root, "hardlink.sh"), entry => fs.linkSync(script, entry)],
    // Test setup only: the verifier itself never spawns a process.
    [path.join(root, "pipe"), entry => execFileSync("mkfifo", [entry])],
  ];
  for (const [entryPath, setup] of unsupportedEntries) {
    try {
      setup(entryPath);
      assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /ENUM_TYPE/);
    } finally {
      fs.rmSync(entryPath, { force: true });
    }
    assert.deepEqual(verifyStrictOutputTree(fd, expected.outputVersion), expected);
  }
});

test("verifyStrictOutputTree enforces file and directory mode contracts", {
  skip: process.platform !== "linux",
}, t => {
  const { root, src, script, readme, fd, capture, expected } = createOutputFixture(t);

  for (const mode of [0o200, 0o000]) {
    try {
      fs.chmodSync(readme, mode);
      assert.equal(fs.statSync(readme).mode & 0o7777, mode);
      assert.throws(
        () => verifyStrictOutputTree(fd, expected.outputVersion),
        /ENUM_UNAVAILABLE|unsupported managed output file/,
      );
      if (process.geteuid?.() === 0) {
        assert.throws(
          () => createStrictOutputManifest(capture(), STRICT_ENUMERATION_POLICY_IDENTITY),
          /unsupported managed output file/,
        );
      }
    } finally {
      fs.chmodSync(readme, 0o644);
    }
    assert.deepEqual(verifyStrictOutputTree(fd, expected.outputVersion), expected);
  }

  for (const mode of [0o4755, 0o2755, 0o1755, 0o664, 0o646]) {
    try {
      fs.chmodSync(script, mode);
      assert.equal(fs.statSync(script).mode & 0o7777, mode);
      assert.throws(
        () => createStrictOutputManifest(capture(), STRICT_ENUMERATION_POLICY_IDENTITY),
        /unsupported managed output file/,
      );
      assert.throws(
        () => verifyStrictOutputTree(fd, expected.outputVersion),
        /unsupported managed output file/,
      );
    } finally {
      fs.chmodSync(script, 0o755);
    }
    assert.deepEqual(verifyStrictOutputTree(fd, expected.outputVersion), expected);
  }

  for (const directory of [root, src]) {
    for (const mode of [0o755, 0o2700, 0o750, 0o777]) {
      try {
        fs.chmodSync(directory, mode);
        assert.equal(fs.statSync(directory).mode & 0o7777, mode);
        assert.throws(() => verifyStrictOutputTree(fd, expected.outputVersion), /ENUM_OUTPUT_DIRECTORY/);
      } finally {
        fs.chmodSync(directory, 0o700);
      }
      assert.deepEqual(verifyStrictOutputTree(fd, expected.outputVersion), expected);
    }
  }
});
