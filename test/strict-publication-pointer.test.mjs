import { storeTest as test, storeRoot } from "./ext4-store-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openPublicationPointerFile } from "../lib/strict-authority-file.mjs";

const linux = { skip: process.platform !== "linux" };
const project = "example-project";
const first = { projectId: project, publicationId: "pub-1", sequence: 1, outputVersion: "a".repeat(64) };
const next = { projectId: project, publicationId: "pub-2", sequence: 2, outputVersion: "b".repeat(64) };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(storeRoot(), "skel-publication-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "publication");
  fs.mkdirSync(dir, { mode: 0o700 });
  return { dir, current: path.join(dir, "current.json"), open: io => openPublicationPointerFile(dir, project, io) };
}

test("managed pointer installs a synced file and syncs exact installed state and its directories", linux, t => {
  const { open, dir } = fixture(t);
  const operations = [];
  const store = open({
    fsyncSync(fd) {
      operations.push(fs.fstatSync(fd).isDirectory() ? "directory" : "file");
      fs.fsyncSync(fd);
    },
    renameSync(from, to) {
      operations.push("rename");
      fs.renameSync(from, to);
    },
  });
  assert.equal(store.read(), null);
  assert.equal(store.replace(first), true);
  assert.deepEqual(operations, ["file", "rename"]);
  assert.deepEqual(open().read(), first);
  assert.throws(() => store.sync(next), /does not match/);
  assert.deepEqual(operations, ["file", "rename"]);
  assert.equal(store.sync(first), true);
  assert.deepEqual(operations, ["file", "rename", "file", "directory", "directory"]);
  assert.deepEqual(fs.readdirSync(dir), ["current.json"]);
});

test("the managed pointer rejects malformed state without treating it as absence or overwriting it", linux, t => {
  const { open, current } = fixture(t);
  const store = open();
  for (const bytes of [
    Buffer.from("{"),
    Buffer.alloc(1025, 97),
    Buffer.from(JSON.stringify({ ...first, projectId: "other" })),
    Buffer.from([0xff, 0x7b]),
  ]) {
    fs.writeFileSync(current, bytes, { mode: 0o600 });
    assert.throws(() => store.read());
    assert.throws(() => store.replace(next));
    assert.deepEqual(fs.readFileSync(current), bytes);
  }
});

test("a failed temporary sync or rename keeps the old pointer and removes the temporary file", linux, t => {
  const { open, dir } = fixture(t);
  open().replace(first);
  for (const operations of [
    { fsyncSync() { throw Error("injected temporary sync failure"); } },
    { renameSync() { throw Error("injected rename failure"); } },
  ]) {
    assert.throws(() => open(operations).replace(next), /injected/);
    assert.deepEqual(open().read(), first);
    assert.deepEqual(fs.readdirSync(dir), ["current.json"]);
  }
});

test("a failed directory sync leaves the installed pointer for exact recovery", linux, t => {
  const { open } = fixture(t);
  const store = open({
    fsyncSync(fd) {
      if (fs.fstatSync(fd).isDirectory()) throw Error("injected directory sync failure");
      fs.fsyncSync(fd);
    },
  });
  store.replace(next);
  assert.throws(() => store.sync(next), /injected directory sync failure/);
  const reopened = open();
  assert.deepEqual(reopened.read(), next);
  assert.throws(() => reopened.sync(first), /does not match/);
  reopened.sync(next);
});

test("a missing namespace is unavailable, not a missing pointer", linux, t => {
  const { dir, open } = fixture(t);
  const store = open();
  assert.equal(store.read(), null);
  fs.rmdirSync(dir);
  assert.throws(() => store.read(), { code: "ENOENT" });
});

test("a pointer entry with another hard link is unavailable and stays untouched", linux, t => {
  const { dir, current, open } = fixture(t);
  const store = open();
  store.replace(first);
  fs.linkSync(current, path.join(dir, "retained-copy.json"));
  assert.throws(() => store.read(), /invalid publication pointer file/);
  assert.throws(() => store.replace(next), /invalid publication pointer file/);
  assert.equal(JSON.parse(fs.readFileSync(current, "utf8")).publicationId, first.publicationId);
});

test("a denied pointer lookup is an error even when the directory can be stated",
  { skip: process.platform !== "linux" || process.geteuid() === 0 }, t => {
    const { dir, open } = fixture(t);
    const store = open();
    store.replace(first);
    fs.chmodSync(dir, 0o600);
    try {
      assert.throws(() => store.read(), { code: "EACCES" });
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
