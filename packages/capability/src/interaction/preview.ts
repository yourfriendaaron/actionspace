/**
 * A staged act's preview cut to what its surface draws: the first
 * `PREVIEW_MAX` lines, each cut to the `Text` bound with an ellipsis. The
 * plain surface and the edit surface both draw the cut, and `StagedActView`
 * bounds a stored view by the same two numbers, so a long address shortens a
 * line and never fails a surface or a stored record.
 */
import { TEXT_MAX } from "./catalog.js";

/** The most preview lines a staged act's surface draws. */
export const PREVIEW_MAX = 20;

/** One line cut to the `Text` bound, its last character an ellipsis when cut. */
function fitLine(text: string): string {
  return text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX - 1)}…`;
}

/** The preview a surface draws: at most `PREVIEW_MAX` lines, each within `TEXT_MAX`. */
export function fitPreview(lines: readonly string[]): string[] {
  return lines.slice(0, PREVIEW_MAX).map(fitLine);
}
