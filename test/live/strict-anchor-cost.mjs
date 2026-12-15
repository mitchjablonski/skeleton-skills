// Opt-in Linux X8 diagnostic. Extra local pointer commit as a cost proxy.
// No Windows anchor, operator input, credentials, or production switch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { openPublicationPointerFile, publicationJournalFile } from "../../lib/strict-authority-file.mjs";
import { allocateTemp, cleanupOwned, observeFilesystem } from "./strict-benchmark-root.mjs";
import { firstArm, summarizeCost } from "./strict-anchor-cost-report.mjs";

const report = { strictState: "unverified", diagnostic: "extra-local-pointer-v1",
  node: process.version, kernel: os.release(), arch: process.arch, started: new Date().toISOString(),
  status: "failed", stage: "options", attempts: [], cleanupVerified: null };

function store(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  const lock = publicationJournalFile(dir);
  const pointer = openPublicationPointerFile(dir, "p");
  return value => {
    const release = lock.acquireLock();
    try {
      if (pointer.replace(value) !== true || pointer.sync(value) !== true) throw Error();
    } finally { release(); }
  };
}

function exercise(root) {
  const baseline = store(root, "baseline"), protectedStore = store(root, "protected");
  const extra = store(root, "extra");
  const arms = { baseline, protected(value) { protectedStore(value); extra(value); } };
  for (let id = 1; id <= report.requested; id++) {
    const value = { projectId: "p", publicationId: "pub-" + id, sequence: id,
      outputVersion: id.toString(16).padStart(64, "0") };
    const row = { first: firstArm(id) };
    report.attempts.push(row);
    for (const name of row.first === "baseline" ? ["baseline", "protected"] : ["protected", "baseline"]) {
      report.stage = name;
      const arm = row[name] = { id, ok: false };
      const start = process.hrtime.bigint();
      try { arms[name](value); arm.ok = true; }
      finally { arm.ns = Number(process.hrtime.bigint() - start); }
    }
  }
}

let temp;
const reason = error => /^[A-Z_]{2,32}$/.test(error?.code) ? error.code : "refused";
try {
  const { values: { parent, pairs, revision } } = parseArgs({ args: process.argv.slice(2), options: {
    parent: { type: "string" }, pairs: { type: "string" }, revision: { type: "string" },
  } });
  if (process.platform !== "linux" || !parent || !path.isAbsolute(parent)
    || !/^(?:[1-9][0-9]{0,2}|1000)$/.test(pairs) || !/^[a-f0-9]{40}$/.test(revision)
    || fs.realpathSync(parent) === "/") throw Error();
  report.declaredRevision = revision;
  report.requested = Number(pairs);
  report.stage = "allocate";
  temp = allocateTemp(parent, "anchor");
  report.cleanupVerified = false;
  report.stage = "filesystem";
  report.filesystem = observeFilesystem(temp.root);
  if (report.filesystem.mountType !== "ext4" || report.filesystem.statfsMagic !== "0xef53") throw Error();
  report.stage = "marker";
  fs.writeFileSync(path.join(temp.root, ".strict-perf-owner"), temp.marker, { flag: "wx", mode: 0o600 });
  temp.marked = true;
  report.stage = "store";
  exercise(temp.root);
  report.stage = "cleanup";
} catch (error) { report.failure = reason(error); }
finally {
  if (temp) {
    try { report.cleanupVerified = cleanupOwned(temp); }
    catch (error) { report.cleanupFailure = reason(error); }
  }
}
if (!report.failure && report.cleanupVerified === true) report.status = "collected";
else process.exitCode = 1;
report.summary = summarizeCost(report);
console.log(JSON.stringify(report));
