// Outside-host assembly. The launcher owns the enrollment lookup and measured
// immutable-version verifier. The publication lock is acquired before the
// authority lock. Final-output receipt writers acquire only the latter.
import { openHumanFinalOutputAuthority } from "./strict-human-authority-store.mjs";
import { enrollStrictPublicationHostStore, openStrictPublicationHostStore } from "./strict-publication-store.mjs";

function protectedOptions(options) {
  if ("projectKey" in options) throw Error("protected publication does not accept a supplied key");
  const { projectId, lookupEnrollment, verifyVersion } = options;
  if (typeof lookupEnrollment !== "function" || typeof verifyVersion !== "function") {
    throw Error("protected publication requires host enrollment and version verification");
  }
  return {
    projectId,
    verifyVersion,
    verifyIntent(intent) {
      const context = Object.freeze({ projectId, sessionId: intent.sessionId });
      const enrollment = lookupEnrollment(context);
      if (!enrollment) return false;
      const { authorityDirectory, captureDirectory } = enrollment;
      const finalization = openHumanFinalOutputAuthority(authorityDirectory, context, { captureDirectory });
      return finalization.matches(intent)
        && (intent.previous === null || verifyVersion(intent.previous) === true);
    },
  };
}

export function enrollStrictProtectedPublicationStore(directory, options) {
  return enrollStrictPublicationHostStore(directory, protectedOptions(options));
}

export function openStrictProtectedPublicationStore(directory, options) {
  return openStrictPublicationHostStore(directory, protectedOptions(options));
}
