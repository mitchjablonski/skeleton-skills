// #75: the project enrollment index for the launcher tests. They use the real
// lib/strict-launcher-enrollment.mjs (#629) as soon as it exists. Until then this file
// stands in for it, with the same calls, replies and error codes (#75 comment
// 7880240568) but none of its file safety. Delete the stand-in once #629 has merged.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";

const real = new URL("../../lib/strict-launcher-enrollment.mjs", import.meta.url);
const standsIn = !fs.existsSync(real);

// Runs first in a helper process, so that the product's own import finds the stand-in.
export const useStandIn = !standsIn ? "" : `import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(${JSON.stringify(`export const resolve = (name, context, next) =>
  name === "./strict-launcher-enrollment.mjs" ? { url: ${JSON.stringify(import.meta.url)}, shortCircuit: true } : next(name, context);`)}));
`;

function standIn(directory, projectId) {
  const file = path.join(directory, "record.json"), lock = path.join(directory, ".lock");
  const fail = (code = "evidence-invalid") => { throw Object.assign(Error(code), { code }); };
  const fresh = () => randomBytes(32).toString("hex");
  const read = () => {
    try { const record = JSON.parse(fs.readFileSync(file)); return { status: record.status, record }; }
    catch (error) { return { status: error.code === "ENOENT" ? "absent" : "unreadable", record: null }; }
  };
  function mutate(step) {
    try { fs.mkdirSync(lock); } catch { fail("busy"); }
    try {
      const { status, record } = read();
      if (status === "unreadable") fail();
      const [next, reply] = step(record);
      fs.writeFileSync(`${file}.new`, JSON.stringify(next));
      fs.renameSync(`${file}.new`, file);
      return reply;
    } finally { fs.rmdirSync(lock); }
  }
  const leaseOf = ({ launchId, selection, projectIdentity, storeParent, savedStop }) =>
    ({ launchId, selection, projectIdentity, storeParent, savedStop });
  const held = (record, lease) => record?.status === "open" && same(leaseOf(record), lease);
  const leave = (lease, finish) => mutate(record => {
    if (!held(record, lease)) fail();
    const { launchId, ...rest } = record;
    return [finish(rest), true];
  });
  return {
    read,
    beginEnrollment: ({ predecessor, ...given }) => mutate(record => {
      if (!same(record, predecessor) || (record && record.status !== "ended")) fail();
      const next = { ...given, projectId, status: "enrolling", attemptId: fresh(),
        savedStop: record && { storeParent: record.storeParent, pins: record.stopPins } };
      return [next, next];
    }),
    finishEnrollment: (attempt, selection) => mutate(record => {
      if (record?.status !== "enrolling" || !same(record, attempt)) fail();
      return [{ ...record, status: "closed", selection }, true];
    }),
    take: expected => mutate(record => {
      if (record?.status !== "closed" || !["selection", "projectIdentity", "storeParent"].every(name => same(record[name], expected[name]))) fail();
      const next = { ...record, status: "open", launchId: fresh() };
      return [next, leaseOf(next)];
    }),
    check: lease => held(read().record, lease),
    close: (lease, selection) => leave(lease, record => ({ ...record, status: "closed", selection })),
    end: (lease, stopPins) => leave(lease, record => ({ ...record, status: "ended", stopPins })),
  };
}

export const openLauncherEnrollment = standsIn ? standIn : (await import(real)).openLauncherEnrollment;

// The writer's lock, as a crash would leave it.
export const lockName = projectId => standsIn ? ".lock" : `.enrollment-${createHash("sha256").update(projectId).digest("hex")}-lock`;

// One enrolled session in a new index, after `earlier`: a session that ended with a verified stop.
export function enrollProject(directory, { selection, projectIdentity, storeParent }, earlier) {
  const index = openLauncherEnrollment(directory, selection.projectId);
  const plain = value => JSON.parse(JSON.stringify(value));
  const add = (one, predecessor) => index.finishEnrollment(plain(index.beginEnrollment({
    sessionId: one.selection.sessionId, projectIdentity, storeParent: one.storeParent, predecessor })), one.selection);
  let predecessor = null;
  if (earlier) {
    add(earlier, null);
    const { selection: first, storeParent: parent } = earlier;
    index.end(plain(index.take({ selection: first, projectIdentity, storeParent: parent })), earlier.stopPins);
    predecessor = plain(index.read().record);
  }
  add({ selection, storeParent }, predecessor);
  return index;
}
