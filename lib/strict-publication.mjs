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

function pointer(value, projectId) {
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
    const completed = pointer(data.completed, projectId);
    const current = pointer(data.current, projectId);
    if ((!completed && data.completed !== null) || (!current && data.current !== null)) return refused;

    if (data.pending === null) {
      return samePointer(current, completed) ? Object.freeze({ kind: "settled", current }) : refused;
    }

    const transition = dataRecord(data.pending, ["previous", "next"]);
    if (!transition) return refused;
    const previous = pointer(transition.previous, projectId);
    const next = pointer(transition.next, projectId);
    if ((!previous && transition.previous !== null) || !samePointer(previous, completed) || !next
      || next.sequence !== (previous?.sequence ?? 0) + 1 || next.publicationId === previous?.publicationId) return refused;

    if (samePointer(current, previous)) return Object.freeze({ kind: "replace-current", next });
    if (samePointer(current, next)) return Object.freeze({ kind: "complete-current", next });
    return refused;
  } catch {
    return refused;
  }
}
