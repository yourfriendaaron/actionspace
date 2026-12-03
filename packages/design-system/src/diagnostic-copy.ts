/**
 * The copy behaviour of a server-rendered `DiagnosticIdentifier`, as one
 * browser module with no imports. A page rendered to a string and never
 * hydrated has no React handler on the copy button, so without this module
 * the button does nothing (`DSN-07`: no id without a working copy).
 *
 * The page serves this file from its own origin as
 * `<script type="module" src="…">`; it is the package's
 * `@yourfriendaaron/design-system/diagnostic-copy` export. It listens for
 * clicks on the document, so a copy button a live script adds later works
 * too: any element matching `DIAGNOSTIC_COPY_SELECTOR`, the button
 * `CopyControl` renders. A click writes the button's `data-cf-value`, the
 * whole identifier, and swaps Carbon's tooltip text for the outcome
 * ("Copied" or "Copy failed"), as the React control does. Load it only on a
 * page React does not hydrate, where no React handler copies as well.
 *
 * SECURITY (`SEC-07`): the value is read from an attribute and written to
 * the clipboard; the feedback words are fixed text set with `textContent`.
 */

/** A copy button the server rendered: the whole identifier is its `data-cf-value`. */
export const DIAGNOSTIC_COPY_SELECTOR = '[data-cf="diagnostic-copy"][data-cf-value]';

/** The feedback word by outcome; matches `COPY_FEEDBACK` in `diagnostic-identifier.tsx`. */
export const DIAGNOSTIC_COPY_WORDS = { copied: "Copied", failed: "Copy failed" } as const;

/** How long the feedback shows, as Carbon's `CopyButton` default. */
export const DIAGNOSTIC_COPY_FEEDBACK_MS = 2000;

/** The members of the DOM this module reads, so it typechecks and tests without a DOM. */
interface CopyClasses {
  add(...names: string[]): void;
  remove(...names: string[]): void;
}
interface CopyText {
  textContent: string | null;
}
interface CopyTooltip extends CopyText {
  querySelector(selector: string): CopyText | null;
}
export interface CopyButtonNode {
  readonly classList: CopyClasses;
  getAttribute(name: string): string | null;
  closest(selector: string): { readonly classList: CopyClasses } | null;
}
export interface CopyDocument {
  getElementById(id: string): CopyTooltip | null;
  addEventListener(type: "click", listener: (event: { target: unknown }) => void): void;
}

const OPEN = "cds--popover--open";
const ANIMATING = ["cds--copy-btn--animating", "cds--copy-btn--fade-in"];

const wired = new WeakSet<object>();
const labels = new WeakMap<object, string>();
const timers = new WeakMap<object, ReturnType<typeof setTimeout>>();

/** Write the whole value; `false` where there is no clipboard or the write is refused. */
async function write(value: string): Promise<boolean> {
  const clipboard = (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } })
    .navigator?.clipboard;
  if (clipboard === undefined) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

/** Show the outcome in the button's tooltip, then put the label back. */
function feedback(doc: CopyDocument, button: CopyButtonNode, word: string): void {
  const labelId = button.getAttribute("aria-labelledby");
  const tooltip = labelId === null ? null : doc.getElementById(labelId);
  const content = tooltip?.querySelector(".cds--popover-content") ?? tooltip;
  const container = button.closest(".cds--popover-container");
  if (content !== null) {
    if (!labels.has(button)) labels.set(button, content.textContent ?? "");
    content.textContent = word;
  }
  container?.classList.add(OPEN);
  button.classList.add(...ANIMATING);
  const previous = timers.get(button);
  if (previous !== undefined) clearTimeout(previous);
  timers.set(
    button,
    setTimeout(() => {
      timers.delete(button);
      if (content !== null) content.textContent = labels.get(button) ?? "";
      container?.classList.remove(OPEN);
      button.classList.remove(...ANIMATING);
    }, DIAGNOSTIC_COPY_FEEDBACK_MS),
  );
}

/** Copy the clicked button's whole identifier and show what the write did. */
export async function copyFromButton(doc: CopyDocument, button: CopyButtonNode): Promise<void> {
  const value = button.getAttribute("data-cf-value");
  if (value === null || value === "") return;
  const copied = await write(value);
  feedback(doc, button, copied ? DIAGNOSTIC_COPY_WORDS.copied : DIAGNOSTIC_COPY_WORDS.failed);
}

/** Wire every copy button in `doc`, now and later; a second call is a no-op. */
export function wireDiagnosticCopy(doc: CopyDocument): void {
  if (wired.has(doc)) return;
  wired.add(doc);
  doc.addEventListener("click", (event) => {
    const target = event.target as { closest?: (selector: string) => CopyButtonNode | null } | null;
    const button = typeof target?.closest === "function" ? target.closest(DIAGNOSTIC_COPY_SELECTOR) : null;
    if (button !== null) void copyFromButton(doc, button);
  });
}

const page = (globalThis as { document?: CopyDocument }).document;
if (page !== undefined) wireDiagnosticCopy(page);
