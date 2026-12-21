// Outside host only, not attached. The caller supplies a single trusted index
// root for all histories. This is neither a rollback anchor nor stop evidence.
// The helper exchanges plain JSON with the host, not live JS capabilities.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual as same, types } from "node:util";
import { launcherEnrollmentFile } from "./strict-authority-file.mjs";
import { canonicalAnchorJson } from "./strict-anchor-head.mjs";

const schema = "strict-launcher-enrollment/v1";
const fresh = () => randomBytes(32).toString("hex");
const id = x => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(x);
const digest = x => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const absolute = x => typeof x === "string" && x.startsWith("/") && !x.endsWith("/") &&
  !x.includes("\0") && path.resolve(x) === x && Buffer.byteLength(x) < 4096 && Buffer.from(x).toString() === x;
const separate = (a, b) => a !== b && !a.startsWith(b + "/") && !b.startsWith(a + "/");
function exact(value, keys) {
  return value !== null && typeof value === "object" && !types.isProxy(value) &&
    Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => {
      const prop = Object.getOwnPropertyDescriptor(value, key);
      return prop?.enumerable && Object.hasOwn(prop, "value");
    });
}
function identity(p) {
  return exact(p, ["path", "dev", "ino"]) && absolute(p.path) &&
    Number.isSafeInteger(p.dev) && p.dev >= 0 && Number.isSafeInteger(p.ino) && p.ino > 0;
}
function current(p) {
  const stat = fs.lstatSync(p.path, { bigint: true });
  return stat.isDirectory() && fs.realpathSync.native(p.path) === p.path &&
    stat.dev === BigInt(p.dev) && stat.ino === BigInt(p.ino);
}
const ids = ["projectId", "sessionId", "reviewRoundId"];
function selection(s, projectId) {
  return exact(s, [...ids, "authorityInstanceId", "reviewVersion", "captureVersion", "revision", "phase"]) &&
    s.projectId === projectId && id(s.sessionId) && id(s.reviewRoundId) &&
    [s.authorityInstanceId, s.reviewVersion, s.captureVersion].every(digest) &&
    Number.isSafeInteger(s.revision) && s.revision >= 0 && ["skeleton", "fill"].includes(s.phase);
}
function stop(p, projectId) {
  return exact(p, [...ids, "generationSequence", "instanceId", "requestSha256"]) &&
    p.projectId === projectId && id(p.sessionId) && id(p.reviewRoundId) &&
    Number.isSafeInteger(p.generationSequence) && p.generationSequence >= 1 && p.generationSequence <= 1_000_000 &&
    digest(p.instanceId) && digest(p.requestSha256);
}
function fail(code = "evidence-invalid") {
  throw Object.assign(Error(code), { code });
}

export function openLauncherEnrollment(directory, projectId, storageOperations) {
  if (!absolute(directory) || !id(projectId)) fail();
  const file = launcherEnrollmentFile(directory, projectId, storageOperations);
  const binding = ["storeParent", "projectIdentity"];
  const base = ["schema", "status", "projectId", "sessionId", "attemptId", ...binding, "savedStop"];
  function location(r) {
    return identity(r.projectIdentity) && absolute(r.storeParent) &&
      separate(directory, r.projectIdentity.path) && separate(directory, r.storeParent) &&
      separate(r.projectIdentity.path, r.storeParent);
  }
  function valid(r) {
    if (!r) return false;
    const extra = {
      enrolling: Object.hasOwn(r, "pinnedSelection") ? ["pinnedSelection"] : [],
      closed: ["selection"], open: ["selection", "launchId"],
      ended: ["selection", "stopPins"] };
    if (!r || typeof r.status !== "string" || !Object.hasOwn(extra, r.status) || !exact(r, [...base, ...extra[r.status]]) ||
        r.schema !== schema || r.projectId !== projectId || !id(r.sessionId) ||
        !digest(r.attemptId) || !location(r)) return false;
    const prior = r.savedStop;
    if (prior !== null && !(exact(prior, ["storeParent", "pins"]) && absolute(prior.storeParent) &&
        separate(prior.storeParent, r.storeParent) && separate(prior.storeParent, directory) &&
        separate(prior.storeParent, r.projectIdentity.path) && stop(prior.pins, projectId) &&
        prior.pins.sessionId !== r.sessionId)) return false;
    if (r.status === "enrolling") return !Object.hasOwn(r, "pinnedSelection") ||
      (selection(r.pinnedSelection, projectId) && r.pinnedSelection.sessionId === r.sessionId &&
       r.pinnedSelection.phase === "skeleton" && Object.is(r.pinnedSelection.revision, 0));
    return selection(r.selection, projectId) && r.selection.sessionId === r.sessionId &&
      (r.status !== "open" || digest(r.launchId)) &&
      (r.status !== "ended" || (stop(r.stopPins, projectId) && ids.every(k => r.stopPins[k] === r.selection[k])));
  }
  function load() {
    const raw = file.read();
    if (raw === null) return null;
    const record = JSON.parse(raw);
    if (!valid(record) || canonicalAnchorJson(record) + "\n" !== raw) fail();
    return record;
  }
  function read() {
    let locked = null;
    try {
      locked = file.locked();
      const record = load();
      return { status: record?.status ?? "absent", record, locked };
    } catch { return { status: "unreadable", record: null, locked }; }
  }
  function mutate(transition, waitMs = 0) {
    let release;
    try {
      // A competing take can briefly hold the lock just to refuse an open
      // lease. Only retry a known pre-write collision, never a failed write.
      const deadline = performance.now() + waitMs;
      release = file.acquire();
      if (!release && waitMs) {
        const pause = new Int32Array(new SharedArrayBuffer(4));
        while (!release && performance.now() < deadline) {
          Atomics.wait(pause, 0, 0, Math.min(10, deadline - performance.now()));
          if (performance.now() >= deadline) break;
          release = file.acquire();
        }
      }
    }
    catch { fail("store-outcome-unknown"); }
    if (!release) fail("busy");
    let writing = false;
    try {
      const [record, reply] = transition(load());
      if (!valid(record) || !current(record.projectIdentity)) fail();
      const text = canonicalAnchorJson(record) + "\n";
      writing = true;
      file.replace(text);
      writing = false;
      return reply;
    } catch { fail(writing ? "store-outcome-unknown" : "evidence-invalid"); }
    finally {
      // Keep the lock after an uncertain replacement. Only the outside host
      // can reconcile it. Even a successful rename cannot excuse a failed release.
      if (!writing) {
        try { release(); } catch { fail("store-outcome-unknown"); }
      }
    }
  }

  function beginEnrollment(input) {
    return mutate(previous => {
      if (!exact(input, [...binding, "sessionId", "predecessor"]) || !location(input) ||
          !same(previous, input.predecessor) || (previous && (previous.status !== "ended" ||
          !same(previous.projectIdentity, input.projectIdentity)))) fail();
      const { sessionId, projectIdentity, storeParent } = input;
      const savedStop = previous ? { storeParent: previous.storeParent, pins: previous.stopPins } : null;
      const attempt = { schema, status: "enrolling", projectId, sessionId, attemptId: fresh(),
        projectIdentity, storeParent, savedStop };
      return [attempt, attempt];
    });
  }
  function pinEnrollment(attempt, initialSkeleton) {
    return mutate(r => {
      if (r?.status !== "enrolling" || Object.hasOwn(r, "pinnedSelection") || !same(r, attempt)) fail();
      const pinned = { ...r, pinnedSelection: initialSkeleton };
      return [pinned, pinned];
    });
  }
  function finishEnrollment(attempt, first) {
    return mutate(r => {
      if (r?.status !== "enrolling" || !Object.hasOwn(r, "pinnedSelection") ||
          !same(r, attempt) || !same(r.pinnedSelection, first)) fail();
      const { pinnedSelection, ...record } = r;
      return [{ ...record, status: "closed", selection: first }, true];
    });
  }
  const leaseOf = ({ launchId, selection, projectIdentity, storeParent, savedStop }) =>
    ({ launchId, selection, projectIdentity, storeParent, savedStop });
  function take(expected) {
    return mutate(r => {
      if (r?.status !== "closed" || !exact(expected, [...binding, "selection"]) ||
          ![...binding, "selection"].every(key => same(r[key], expected[key]))) fail();
      const open = { ...r, status: "open", launchId: fresh() };
      return [open, leaseOf(open)];
    });
  }
  function matches(r, lease) {
    return r?.status === "open" && same(leaseOf(r), lease);
  }
  function check(lease) {
    try {
      const r = load();
      return matches(r, lease) && current(r.projectIdentity);
    } catch { return false; }
  }
  // The host serializes these with admission. Only after verified retirement
  // and a locked history comparison may it close, or after verified stop and
  // durable terminal evidence may it end. Neither proof comes from this file.
  function retire(lease, finish) {
    return mutate(r => {
      if (!matches(r, lease)) fail();
      const { launchId, ...record } = r;
      return [finish(record), true];
    }, 250);
  }
  function close(lease, finalSelection) {
    return retire(lease, r => {
      const initial = r.selection;
      if (!selection(finalSelection, projectId) || finalSelection.authorityInstanceId !== initial.authorityInstanceId ||
          (!same(initial, finalSelection) && finalSelection.revision <= initial.revision)) fail();
      return { ...r, status: "closed", selection: finalSelection };
    });
  }
  function end(lease, stopPins) {
    return retire(lease, r => ({ ...r, status: "ended", stopPins }));
  }
  return Object.freeze({ read, beginEnrollment, pinEnrollment, finishEnrollment, take, check, close, end });
}
