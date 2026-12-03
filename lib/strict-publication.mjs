// Pure recovery planning over host-owned records. The caller authenticates the
// journal, validates referenced objects and authority, and serializes reads with
// publication. A plan never commits a pointer or releases the reader barrier.
const POINTER_FIELDS = ["projectId", "publicationId", "sequence", "outputVersion"];
const id = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const refused = Object.freeze({ kind: "refused" });

function dataRecord(value, fields) {
  if (value === null || typeof value !== "object") return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== fields.length) return null;
  const entries = [];
  for (const key of fields) {
    const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : null;
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
    entries.push([key, descriptor.value]);
  }
  return Object.fromEntries(entries);
}

export function parseStrictPublicationPointer(value, projectId) {
  if (!id(projectId)) return null;
  const parsed = dataRecord(value, POINTER_FIELDS);
  return parsed && parsed.projectId === projectId && id(parsed.publicationId)
    && Number.isSafeInteger(parsed.sequence) && parsed.sequence > 0 && digest(parsed.outputVersion)
    ? Object.freeze(parsed) : null;
}

function samePointer(left, right) {
  return left === right || (left !== null && right !== null
    && POINTER_FIELDS.every(field => left[field] === right[field]));
}

/**
 * completed is the last authenticated durable completion. pending is the
 * authenticated transition's exact { previous, next } projection. Once that
 * transition has a durable completion, the journal reader projects it as
 * completed and clears pending. Use null only for confirmed absence.
 * Unreadable or missing observations refuse.
 * A pending plan requires syncing and durable completion before new reads.
 */
export function planStrictPublicationRecovery(projectId, state) {
  try {
    const data = dataRecord(state, ["completed", "current", "pending"]);
    if (!id(projectId) || !data) return refused;
    const completed = parseStrictPublicationPointer(data.completed, projectId);
    const current = parseStrictPublicationPointer(data.current, projectId);
    if ((!completed && data.completed !== null) || (!current && data.current !== null)) return refused;

    if (data.pending === null) {
      return samePointer(current, completed) ? Object.freeze({ kind: "settled", current }) : refused;
    }

    const transition = dataRecord(data.pending, ["previous", "next"]);
    if (!transition) return refused;
    const previous = parseStrictPublicationPointer(transition.previous, projectId);
    const next = parseStrictPublicationPointer(transition.next, projectId);
    if ((!previous && transition.previous !== null) || !samePointer(previous, completed) || !next
      || next.sequence !== (previous?.sequence ?? 0) + 1 || next.publicationId === previous?.publicationId) return refused;

    if (samePointer(current, previous)) return Object.freeze({ kind: "replace-current", next });
    if (samePointer(current, next)) return Object.freeze({ kind: "complete-current", next });
    return refused;
  } catch {
    return refused;
  }
}

// One host transaction must serialize both operations against the same
// authenticated journal and pointer. A storage adapter owns that lock and its
// durability checks. In particular, readState must never report a completion
// as durable after an uncertain write without re-establishing durability.
// The adapter executes the callback synchronously once. Write operations
// acknowledge each step with true; any other outcome stops recovery.
export function createStrictPublicationCoordinator(projectId, storage) {
  const unavailable = Object.freeze({ kind: "unavailable" });
  const readPlan = transaction => planStrictPublicationRecovery(projectId, transaction.readState());

  function underLock(action) {
    let active = true, called = false, repeated = false, result = unavailable;
    try {
      const returned = storage.withTransaction(transaction => {
        if (!active || called) {
          repeated = true;
          return unavailable;
        }
        called = true;
        result = action(transaction);
        return result;
      });
      if (typeof returned?.then === "function") {
        Promise.resolve(returned).catch(() => {});
        return unavailable;
      }
      return called && !repeated ? result : unavailable;
    } catch {
      return unavailable;
    } finally {
      active = false;
    }
  }

  function selected(transaction, plan) {
    if (plan.kind !== "settled") return unavailable;
    const verified = plan.current === null ? transaction.verifyEmpty() : transaction.verifyVersion(plan.current);
    if (verified !== true) return unavailable;
    return Object.freeze({ kind: "selection", current: plan.current });
  }

  return Object.freeze({
    resolve() {
      return underLock(transaction => selected(transaction, readPlan(transaction)));
    },
    recover() {
      return underLock(transaction => {
        const plan = readPlan(transaction);
        if (plan.kind === "settled") return selected(transaction, plan);
        if (plan.kind === "refused" || transaction.verifyPending(plan.next) !== true) return unavailable;
        if (plan.kind === "replace-current") {
          if (transaction.replaceCurrent(plan.next) !== true) return unavailable;
          const afterWrite = readPlan(transaction);
          if (afterWrite.kind !== "complete-current" || !samePointer(afterWrite.next, plan.next)) {
            return unavailable;
          }
        }
        if (transaction.syncCurrent(plan.next) !== true) return unavailable;
        if (transaction.completePending(plan.next) !== true) return unavailable;
        const afterCompletion = readPlan(transaction);
        if (afterCompletion.kind !== "settled" || !samePointer(afterCompletion.current, plan.next)) {
          return unavailable;
        }
        return selected(transaction, afterCompletion);
      });
    },
  });
}
