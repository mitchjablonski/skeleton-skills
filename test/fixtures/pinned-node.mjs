// This Node, copied once per test file to a folder only this user can write, as the
// record that the launcher's preflight publishes. The installed one may be in a folder
// that others can write to, as on a CI runner.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let record;
export function pinnedNode() {
  if (record) return record;
  const dir = fs.mkdtempSync(path.join(fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir(), "strict-pinned-node-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "node"), bytes = fs.readFileSync(process.execPath);
  fs.writeFileSync(file, bytes);
  fs.chmodSync(file, 0o755);
  return record = { path: file, sha256: createHash("sha256").update(bytes).digest("hex"), allowSelfOwned: true };
}
