// Runs coordinator vectors over the in-memory fake and over real files. The
// file variant opens one bound handle per request and observes raw bytes
// itself, not through the store's own reader.
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { createAnchorCoordinator } from "../lib/strict-anchor-coordinator.mjs";
import { createAnchorDirectory, openAnchorFileStore } from "../lib/strict-anchor-file-store.mjs";
import { parseAnchorHead } from "../lib/strict-anchor-head.mjs";
import { storeRoot, storeTest } from "./ext4-store-root.mjs";

// The file store needs Linux directory fsync and refuses elsewhere.
export const anchorStoreTest = (name, options, fn) => {
  if (typeof options === "function") [options, fn] = [{}, options];
  return storeTest(name, { ...options, skip: process.platform !== "linux" && "anchor file stores are Linux only" }, fn);
};

export function anchorDirectory(t) {
  const parent = fs.mkdtempSync(path.join(storeRoot(), "skel-anchor-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dir = path.join(parent, "anchor");
  createAnchorDirectory(dir);
  return dir;
}

function fileAnchor(t) {
  const dir = anchorDirectory(t), log = [];
  const run = method => request => {
    const store = openAnchorFileStore(dir, request), logged = { ...store };
    for (const name of ["writeEntry", "writePending", "clearPending"]) logged[name] = (key, value) => {
      const count = name === "writeEntry" ? [Object.values(value.head.prefixes)[0].count] : [];
      log.push([name, value.instanceId, ...count]);
      if (name === "clearPending") anchor.beforeClear?.();
      store[name](key, value);
    };
    return createAnchorCoordinator(logged)[method](request);
  };
  const anchor = {
    openStore: key => openAnchorFileStore(dir, { contextKey: key, kind: "authority" }),
    log, coordinator: { enroll: run("enroll"), verifyRead: run("verifyRead") },
    isLocked: () => fs.existsSync(path.join(dir, ".anchor-lock")),
    entries: { get(id) {
      const name = fs.readdirSync(dir).find(item => item.endsWith(`-${id}`));
      const { status, instanceId, head } = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      return { status, instanceId, head: parseAnchorHead(head) };
    } },
    pendingId(key) { const store = anchor.openStore(key);
      return store.withLock(() => store.readPending(key))?.instanceId ?? null; },
    lose: id => fs.unlinkSync(path.join(dir, fs.readdirSync(dir).find(item => item.endsWith(`-${id}`)))),
  };
  return anchor;
}

export const coordinatorFor = anchor => anchor.coordinator ?? createAnchorCoordinator(anchor);
export const onBothStores = fake => (name, run) => {
  test(`${name} [fake store]`, () => run(fake));
  anchorStoreTest(`${name} [file store]`, t => run(() => fileAnchor(t)));
};
