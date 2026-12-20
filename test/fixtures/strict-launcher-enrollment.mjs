// #75: the project enrollment index for the launcher tests, over the real module.
import { createHash } from "node:crypto";
import { openLauncherEnrollment } from "../../lib/strict-launcher-enrollment.mjs";

// The writer's lock, as a crash would leave it.
export const lockName = projectId => `.enrollment-${createHash("sha256").update(projectId).digest("hex")}-lock`;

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
