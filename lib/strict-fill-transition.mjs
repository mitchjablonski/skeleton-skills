import { createHash } from "node:crypto";
import { validateStoredCapture } from "./strict-capture.mjs";

export class StrictFillTransitionError extends Error {
  constructor(code) {
    super(code);
    this.name = "StrictFillTransitionError";
    this.code = code;
  }
}

function bodyText(file, fence) {
  return file.display.slice(fence.openLine, fence.closeLine - 1)
    .map(line => line.text + line.ending).join("");
}

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

/** Verify the exact byte transition at one selected fence in two retained captures. */
export function verifyStrictFillTransition(previousValue, nextValue, path, fenceId) {
  const previous = validateStoredCapture(previousValue);
  const next = validateStoredCapture(nextValue);
  if (previous.files.length !== next.files.length || previous.files.some((file, index) => file.path !== next.files[index].path)) {
    throw new StrictFillTransitionError("FILL_MEMBERS");
  }

  const selected = previous.files.find(file => file.path === path);
  if (selected?.fences.filter(fence => fence.id === fenceId).length !== 1) {
    throw new StrictFillTransitionError("FILL_SELECTION");
  }

  let previousBody, nextBody;
  for (const [index, before] of previous.files.entries()) {
    const after = next.files[index];
    if (before.mode !== after.mode || before.unixMode !== after.unixMode) {
      throw new StrictFillTransitionError("FILL_MODE");
    }
    if (before.mode === "whole") {
      if (before.text !== after.text) throw new StrictFillTransitionError("FILL_WHOLE");
      continue;
    }
    if (before.exterior.length !== after.exterior.length || before.exterior.some((line, n) => line !== after.exterior[n])) {
      throw new StrictFillTransitionError("FILL_EXTERIOR");
    }
    if (before.fences.length !== after.fences.length ||
        before.fences.some((fence, n) => fence.id !== after.fences[n].id || fence.title !== after.fences[n].title)) {
      throw new StrictFillTransitionError("FILL_FENCES");
    }
    for (const [n, fence] of before.fences.entries()) {
      const oldText = bodyText(before, fence);
      const newText = bodyText(after, after.fences[n]);
      if (before === selected && fence.id === fenceId) {
        previousBody = oldText;
        nextBody = newText;
      } else if (oldText !== newText) {
        throw new StrictFillTransitionError("FILL_OTHER_FENCE");
      }
    }
  }

  if (previousBody === nextBody) throw new StrictFillTransitionError("FILL_SELECTED_UNCHANGED");
  if (previous.shapeVersion !== next.shapeVersion) throw new StrictFillTransitionError("FILL_SHAPE");
  return Object.freeze({
    previousCaptureVersion: previous.captureVersion,
    nextCaptureVersion: next.captureVersion,
    shapeVersion: previous.shapeVersion,
    path,
    fenceId,
    previousBodySha256: sha256(previousBody),
    nextBodySha256: sha256(nextBody),
  });
}
