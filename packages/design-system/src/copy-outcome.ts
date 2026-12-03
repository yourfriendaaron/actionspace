/**
 * The one copy outcome a copy control reports: the whole value is written to
 * the clipboard, and the control's wording says whether it was. A refused
 * write must not read as a copy that happened (`DSN-07`), since the copied id
 * is not on screen to fall back on. `DiagnosticIdentifier`'s copy button and
 * `AgentDisclosure`'s audit copy link both read it. Package-internal, not an
 * export.
 */

import { useState } from "react";

/** What the copy control last did; its wording is the only report the reader gets. */
export type CopyOutcome = "idle" | "copied" | "failed";

/** The clipboard through a structural type; `undefined` where there is none. */
const clipboard = (): { writeText(text: string): Promise<void> } | undefined =>
  (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } })
    .navigator?.clipboard;

/** Write the whole value and report whether it was written: `false` where there is no clipboard or the write is refused. */
async function writeToClipboard(value: string): Promise<boolean> {
  const target = clipboard();
  if (target === undefined) return false;
  try {
    await target.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export interface CopyOutcomeControl {
  readonly outcome: CopyOutcome;
  /** Writes the whole value; the outcome turns `copied`, or `failed` where there is no clipboard or the write is refused. */
  copy(): void;
  /** Back to `idle`, as the control loses focus. */
  reset(): void;
}

/** The copy of `value` and what it last did. */
export function useCopyOutcome(value: string): CopyOutcomeControl {
  const [outcome, setOutcome] = useState<CopyOutcome>("idle");
  return {
    outcome,
    copy: () => {
      void writeToClipboard(value).then((written) => setOutcome(written ? "copied" : "failed"));
    },
    reset: () => setOutcome("idle"),
  };
}
