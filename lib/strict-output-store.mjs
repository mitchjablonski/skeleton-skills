// Trusted outside-host staging and version installation. Storage and all
// ancestors must remain outside the agent boundary on a qualified local Linux
// filesystem. Writers cooperate through the same lock; durable versions are
// never modified. An I/O error requires outside-host storage reconciliation.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { managedOutputDirectory } from "./strict-authority-file.mjs";
import { validateStoredCapture } from "./strict-capture.mjs";
import { createStrictOutputManifest, verifyStrictOutputTree } from "./strict-output-manifest.mjs";

function verifyDirectory(directory, outputVersion) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { return verifyStrictOutputTree(fd, outputVersion); }
  finally { fs.closeSync(fd); }
}

function stageVersion(store, stage, capture) {
  fs.mkdirSync(stage, { mode: 0o700 });
  const directories = new Set([stage]);
  for (const file of capture.files) {
    const target = path.join(stage, file.path);
    const parent = path.dirname(target);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    for (let cursor = parent; !directories.has(cursor); cursor = path.dirname(cursor)) directories.add(cursor);
    const fd = fs.openSync(target, "wx", 0o600);
    try {
      fs.writeFileSync(fd, Buffer.from(file.text, "utf8"));
      fs.fchmodSync(fd, file.unixMode);
      store.fsync(fd);
    } finally { fs.closeSync(fd); }
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) store.sync(directory);
}

function handle(store) {
  function locked(action) {
    const release = store.acquireLock();
    try { return action(); }
    finally { release(); }
  }

  return Object.freeze({
    get(outputVersion) {
      if (typeof outputVersion !== "string" || !/^[a-f0-9]{64}$/.test(outputVersion) || outputVersion.length !== 64) {
        throw Error("invalid managed output identity");
      }
      return locked(() => verifyDirectory(path.join(store.directory, outputVersion), outputVersion));
    },
    put(value, coveragePolicyVersion) {
      const capture = validateStoredCapture(value);
      const { outputVersion } = createStrictOutputManifest(capture, coveragePolicyVersion);
      const destination = path.join(store.directory, outputVersion);
      return locked(() => {
        if (fs.lstatSync(destination, { throwIfNoEntry: false })) return verifyDirectory(destination, outputVersion);
        const stage = path.join(store.directory, `.version-${randomUUID()}.tmp`);
        stageVersion(store, stage, capture);
        const verified = verifyDirectory(stage, outputVersion);
        // All cooperating writers hold the same lock. A failure may leave a
        // stage or a version on disk. Never promote or reuse an abandoned stage.
        store.install(stage, destination);
        return verified;
      });
    },
  });
}

export function createStrictOutputStore(directory, storageOperations) {
  const store = managedOutputDirectory(directory, storageOperations);
  store.initialize();
  return handle(store);
}

export function openStrictOutputStore(directory, storageOperations) {
  const store = managedOutputDirectory(directory, storageOperations);
  store.check();
  return handle(store);
}
