// Host-only identity and verification for a pinned, immutable output tree.
// The host must retain ownership of the descriptor and prevent writes and
// mount changes throughout enumeration, capture and use of the result.
import { createHash } from "node:crypto";
import { captureStrictManifest, validateStoredCapture } from "./strict-capture.mjs";
import { enumerateManagedOutput, STRICT_ENUMERATION_EXCLUSIONS, STRICT_ENUMERATION_LIMITS,
  STRICT_ENUMERATION_POLICY_IDENTITY } from "./strict-enumeration.mjs";

function outputDirectories(files) {
  const directories = new Set([""]);
  const paths = new Set(files.map(file => file.path));
  for (const { path, unixMode } of files) {
    const parts = path.split("/");
    if (parts.length > STRICT_ENUMERATION_LIMITS.maxDepth + 1
        || parts.some(part => part.toLowerCase() === ".git")
        || parts.slice(0, -1).some(part => STRICT_ENUMERATION_EXCLUSIONS.includes(part))
        || parts.some(part => Buffer.byteLength(part) > STRICT_ENUMERATION_LIMITS.maxNameBytes)
        || (unixMode & ~0o755) || !(unixMode & 0o400)) {
      throw Error("unsupported managed output file");
    }
    for (let end = 1; end < parts.length; end++) {
      const directory = parts.slice(0, end).join("/");
      if (paths.has(directory)) throw Error("managed output path also names a directory");
      directories.add(directory);
    }
  }
  if (directories.size > STRICT_ENUMERATION_LIMITS.maxDirectories) throw Error("managed output directory limit");
  return directories.size;
}

function describeOutput(capture) {
  const directories = outputDirectories(capture.files);
  const files = Object.freeze(capture.files.map(({ path, unixMode, byteLength, rawSha256 }) =>
    Object.freeze({ path, unixMode, byteLength, rawSha256 })));
  const manifest = Object.freeze({ format: 1, coveragePolicyVersion: STRICT_ENUMERATION_POLICY_IDENTITY, files });
  const outputVersion = createHash("sha256").update("skel/strict-managed-output/v1\0")
    .update(JSON.stringify(manifest)).digest("hex");
  return { directories, output: Object.freeze({ outputVersion, manifest }) };
}

export function createStrictOutputManifest(value, coveragePolicyVersion) {
  if (coveragePolicyVersion !== STRICT_ENUMERATION_POLICY_IDENTITY) throw Error("unsupported managed output policy");
  return describeOutput(validateStoredCapture(value)).output;
}

export function verifyStrictOutputTree(rootFd, outputVersion) {
  if (typeof outputVersion !== "string" || outputVersion.length !== 64 || !/^[a-f0-9]+$/.test(outputVersion)) {
    throw Error("invalid managed output identity");
  }
  const observed = enumerateManagedOutput(rootFd);
  if (observed.exclusions.length) throw Error("excluded entries in managed output");
  const { directories, output } = describeOutput(captureStrictManifest(rootFd, observed.manifest));
  if (directories !== observed.coverage.directories || output.outputVersion !== outputVersion) {
    throw Error("managed output does not match");
  }
  return output;
}
