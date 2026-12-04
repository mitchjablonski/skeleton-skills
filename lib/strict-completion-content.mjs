import { TODO_TOKEN } from "./markers.mjs";
import { validateStoredCapture } from "./strict-capture.mjs";

/** Rebuild a retained capture and apply the existing in-fence placeholder rule.
 * Approval, transition history, coverage, and writer teardown remain separate
 * host checks.
 */
export function validateStrictCaptureWithoutPlaceholders(value) {
  const capture = validateStoredCapture(value);
  for (const file of capture.files) {
    const pending = file.display.find(line => line.kind === "body" && line.text.includes(TODO_TOKEN));
    if (pending) {
      throw Object.assign(new Error("unresolved fence placeholder"), {
        code: "FILL_PLACEHOLDER", path: file.path, line: pending.line,
      });
    }
  }
  return capture;
}
