/**
 * Finding a text field as a person does and typing into it as a browser
 * delivers keystrokes, for a test that mounts an app in a DOM (`DSN-19`,
 * `templates/ui-render-cost.test.tsx`).
 *
 * React arrives by dynamic import inside `typeInto`, so importing this entry
 * loads no React before a render-cost probe exists. The DOM is typed by the
 * members read, without the DOM library, which the test tree does not load.
 */

/** An input or textarea, as these helpers read it. */
export interface TextField {
  value: string;
  readonly id: string;
  getAttribute(name: string): string | null;
  closest(selector: string): { readonly textContent: string | null } | null;
  dispatchEvent(event: never): boolean;
  readonly ownerDocument: { readonly defaultView: unknown };
}

/** Where the fields are looked for: a container element or a document. */
export interface FieldContainer {
  querySelectorAll(selector: string): Iterable<unknown>;
}

interface FieldLabel {
  readonly htmlFor: string;
  readonly textContent: string | null;
}

/** The text of the elements the field's `aria-labelledby` names, in its order; `undefined` when it names none that render. */
function labelledBy(field: TextField): string | undefined {
  const ids = field.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
  if (ids.length === 0) return undefined;
  const root = (field as unknown as { getRootNode(): FieldContainer }).getRootNode();
  const named = [...root.querySelectorAll("[id]")] as { readonly id: string; readonly textContent: string | null }[];
  const texts = ids.flatMap((id) => named.find((one) => one.id === id)?.textContent?.trim() ?? []);
  return texts.length === 0 ? undefined : texts.join(" ");
}

/**
 * The input or textarea in `container` a person finds by `label`: the text
 * its `aria-labelledby` names, its `aria-label`, its `<label for>` or the label
 * around it, the first of them it has. Throws when none renders, naming the label.
 */
export function fieldLabelled(container: FieldContainer, label: string): TextField {
  const labels = [...container.querySelectorAll("label")] as FieldLabel[];
  for (const field of container.querySelectorAll("input, textarea") as Iterable<TextField>) {
    const named =
      labelledBy(field) ??
      field.getAttribute("aria-label") ??
      labels.find((one) => field.id !== "" && one.htmlFor === field.id)?.textContent ??
      field.closest("label")?.textContent;
    if (named?.trim() === label) return field;
  }
  throw new Error(`no field labelled "${label}" rendered`);
}

/** The platform's own `value` setter, which React's input tracking sees, unlike an assignment. */
function valueSetter(field: TextField): ((value: string) => void) | undefined {
  for (let proto: unknown = Object.getPrototypeOf(field); proto !== null; proto = Object.getPrototypeOf(proto)) {
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter !== undefined) return setter as (value: string) => void;
  }
  return undefined;
}

/** Whether the browser gives the field a person's keystrokes: not disabled, by itself or its fieldset, nor read-only. */
function takesKeystrokes(field: TextField): boolean {
  if (field.getAttribute("disabled") !== null || field.getAttribute("readonly") !== null) return false;
  // A disabled fieldset disables all it holds but what is in its first legend (HTML, "fieldset").
  interface Holder {
    readonly localName: string;
    readonly parentElement: Holder | null;
    readonly children: Iterable<Holder>;
    getAttribute(name: string): string | null;
  }
  let inside = field as unknown as Holder;
  for (let holder = inside.parentElement; holder !== null; inside = holder, holder = holder.parentElement) {
    if (holder.localName !== "fieldset" || holder.getAttribute("disabled") === null) continue;
    if ([...holder.children].find((child) => child.localName === "legend") !== inside) return false;
  }
  return true;
}

/**
 * Types `text` into `field`, one keystroke per character, as a browser
 * delivers each: the platform's value setter, then a bubbling `input`,
 * inside React's `act`. Throws at a keystroke the field cannot take, disabled or
 * read-only, since no person could type it. The test sets `IS_REACT_ACT_ENVIRONMENT`.
 */
export async function typeInto(field: TextField, text: string): Promise<void> {
  const { act } = await import("react");
  const view = (field.ownerDocument.defaultView ?? globalThis) as {
    Event: new (type: string, init: { bubbles: boolean }) => unknown;
  };
  const setter = valueSetter(field);
  for (const character of text) {
    if (!takesKeystrokes(field)) throw new Error("the field is disabled or read-only, so it takes no keystroke");
    act(() => {
      setter?.call(field, field.value + character);
      field.dispatchEvent(new view.Event("input", { bubbles: true }) as never);
    });
  }
}
