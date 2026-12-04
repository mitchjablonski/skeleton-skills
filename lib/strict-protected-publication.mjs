// Outside-host assembly. The host owns the enrollment lookup and output
// directory. The publication lock precedes the authority and version locks,
// which are each acquired and released separately. Neither store calls back.
import { openHumanFinalOutputAuthority } from "./strict-human-authority-store.mjs";
import { createStrictOutputManifest } from "./strict-output-manifest.mjs";
import { openStrictOutputStore } from "./strict-output-store.mjs";
import { enrollStrictPublicationHostStore, openStrictPublicationHostStore } from "./strict-publication-store.mjs";

function protectedOptions(options) {
  if ("projectKey" in options || "verifyVersion" in options) {
    throw Error("protected publication owns key custody and version verification");
  }
  const { projectId, lookupEnrollment, outputDirectory } = options;
  if (typeof lookupEnrollment !== "function") throw Error("protected publication requires host enrollment");
  const outputs = openStrictOutputStore(outputDirectory);
  const verifyVersion = pointer => outputs.get(pointer.outputVersion).outputVersion === pointer.outputVersion;
  return {
    projectId,
    verifyVersion,
    verifyIntent(intent) {
      const context = Object.freeze({ projectId, sessionId: intent.sessionId });
      const enrollment = lookupEnrollment(context);
      if (!enrollment) return false;
      const { authorityDirectory, captureDirectory } = enrollment;
      const finalization = openHumanFinalOutputAuthority(authorityDirectory, context, { captureDirectory });
      const capture = finalization.readFinalCapture(intent);
      return capture !== null
        && createStrictOutputManifest(capture, intent.coveragePolicyVersion).outputVersion === intent.next.outputVersion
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
