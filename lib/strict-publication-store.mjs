// Linux host-only assembly. The caller supplies the protected journal key and
// the checks that bind stored versions and intents to immutable objects and
// authority facts. All observers and writers must use the same store lock.
import { openPublicationPointerFile, publicationJournalFile } from "./strict-authority-file.mjs";
import { createStrictPublicationJournal } from "./strict-publication-journal.mjs";
import { createStrictPublicationCoordinator, planStrictPublicationRecovery } from "./strict-publication.mjs";

const unavailable = Object.freeze({ kind: "unavailable" });
const samePointer = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function publicationStore(directory, { projectId, projectKey, verifyVersion, verifyIntent }, storageOperations, initialize) {
  if (typeof verifyVersion !== "function" || typeof verifyIntent !== "function") {
    throw Error("publication store requires host verification");
  }
  const journal = createStrictPublicationJournal(projectId, projectKey);
  const file = publicationJournalFile(directory, storageOperations);
  if (initialize) file.initialize(journal.createEmpty());
  const pointer = openPublicationPointerFile(directory, projectId, storageOperations);

  function observe() {
    const bytes = file.read();
    const view = journal.inspect(bytes);
    const current = pointer.read();
    const pending = view.pending === null ? null : { previous: view.pending.previous, next: view.pending.next };
    return { bytes, view, state: { current, completed: view.completed, pending } };
  }

  function locked(action) {
    const release = file.acquireLock();
    try {
      return action();
    } finally {
      release();
    }
  }

  const coordinator = createStrictPublicationCoordinator(projectId, {
    withTransaction(action) {
      return locked(() => {
        let synced = null;
        return action({
          readState: () => observe().state,
          verifyEmpty() {
            const { state } = observe();
            return state.completed === null && state.current === null && state.pending === null;
          },
          verifyVersion,
          verifyPending(next) {
            const pending = observe().view.pending;
            return pending !== null && samePointer(pending.next, next)
              && verifyIntent(pending) === true && verifyVersion(next) === true;
          },
          replaceCurrent: next => pointer.replace(next),
          syncCurrent(next) {
            if (pointer.sync(next) !== true) return false;
            synced = next;
            return true;
          },
          completePending(next) {
            const { bytes, view } = observe();
            if (!view.pending || !samePointer(synced, next)) return false;
            const completed = journal.complete(bytes, view.pending.requestId, next);
            file.replace(completed);
            return true;
          },
        });
      });
    },
  });

  return Object.freeze({
    resolve: coordinator.resolve,
    recover: coordinator.recover,
    begin(intent) {
      try {
        return locked(() => {
          const { bytes, state, view } = observe();
          if (planStrictPublicationRecovery(projectId, state).kind === "refused") return unavailable;
          const result = journal.begin(bytes, intent);
          if (verifyVersion(result.next) !== true) return unavailable;
          if (result.kind === "completed") return result;
          const pending = result.kind === "created" ? journal.inspect(result.bytes).pending : view.pending;
          if (verifyIntent(pending) !== true) return unavailable;
          if (result.kind === "created") file.replace(result.bytes);
          return Object.freeze({ kind: "pending", next: result.next });
        });
      } catch {
        return unavailable;
      }
    },
  });
}

export function createStrictPublicationStore(directory, options, storageOperations) {
  return publicationStore(directory, options, storageOperations, true);
}

export function openStrictPublicationStore(directory, options, storageOperations) {
  return publicationStore(directory, options, storageOperations, false);
}
