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

/**
 * The input or textarea in `container` a person finds by `label`: its
 * `aria-label`, its `<label for>` or the label around it. Throws when none
 * renders, naming the label.
 */
export function fieldLabelled(container: FieldContainer, label: string): TextField {
  const labels = [...container.querySelectorAll("label")] as FieldLabel[];
  for (const field of container.querySelectorAll("input, textarea") as Iterable<TextField>) {
    const named =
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

/**
 * Types `text` into `field`, one keystroke per character, as a browser
 * delivers each: the platform's value setter, then a bubbling `input`,
 * inside React's `act`. The test sets `IS_REACT_ACT_ENVIRONMENT`.
 */
export async function typeInto(field: TextField, text: string): Promise<void> {
  const { act } = await import("react");
  const view = (field.ownerDocument.defaultView ?? globalThis) as {
    Event: new (type: string, init: { bubbles: boolean }) => unknown;
  };
  const setter = valueSetter(field);
  for (const character of text) {
    act(() => {
      setter?.call(field, field.value + character);
      field.dispatchEvent(new view.Event("input", { bubbles: true }) as never);
    });
  }
}
