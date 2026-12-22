/**
 * A staged act's preview cut to what its surface draws: the first
 * `PREVIEW_MAX` lines that are not blank, each fitted to the `Text` bound
 * (`surfaceText`). The plain surface and the edit surface both draw the cut,
 * and `StagedActView` bounds a stored view by the same two numbers, so a long
 * address shortens a line and never fails a surface or a stored record.
 */
import { TEXT_MAX } from "./catalog.js";
import { surfaceText } from "./surface-text.js";

/** The most preview lines a staged act's surface draws. */
export const PREVIEW_MAX = 20;

/** The preview a surface draws: at most `PREVIEW_MAX` lines, none blank, each within `TEXT_MAX`. */
export function fitPreview(lines: readonly string[]): string[] {
  return lines.map((line) => surfaceText(line, TEXT_MAX)).filter((line) => line.trim() !== "").slice(0, PREVIEW_MAX);
}
