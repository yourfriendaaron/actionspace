/**
 * Draft rescue: the input a reload must not lose. A form opts in with
 * `useDraft`; before a reload its dirty controls are written to
 * `sessionStorage`, and the same form reads them back on its next mount and
 * clears them.
 *
 * - Only user-typed controls are kept: a password (a revealed Carbon
 *   `PasswordInput`, or a field whose `autocomplete` names a password or a
 *   one-time code or a card's number, security code or expiry, included), a
 *   file, a hidden field or a control inside `[data-no-draft]` is never read
 *   into a snapshot. A field holding a credential-like value carries an
 *   `autocomplete` token, `data-no-draft` or `data-secret`; a control with
 *   `[data-secret]`, or inside one, is never read into a snapshot either.
 * - A control is keyed by its `name`, or by its `id` when it has none; a
 *   control with neither is not kept.
 * - A control is dirty when its value differs from the value captured at
 *   mount or at the last `markSaved`. Restored input that was never saved is
 *   dirty, so a second reload snapshots it again instead of losing it.
 * - `sessionStorage`, never `localStorage` and never a server: the draft
 *   belongs to this tab and this reload.
 * - A draft belongs to the person it was typed by, read from the page's root
 *   (`data-person-id`): it is restored for them alone, also after they sign in
 *   again, and removed when another person's page mounts the form. A page
 *   that outlived its session restores nothing, since whoever is signed in now
 *   may not be the one its root names. On a page that names no person nobody
 *   can be told apart, so its drafts go when it is told the session ended, and
 *   what was typed before then is kept by no later reload.
 */

import { DesignSystemRefusal } from "../refusals.js";

/** The persistence the layer is given; `sessionStorage` in a browser. */
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** Both present on a browser's storage: what lets `sessionEnded` find drafts no form here names. */
  readonly length?: number;
  key?(index: number): string | null;
}

/** One form control's value, with the extra state checkables and selects carry. */
export interface DraftEntry {
  /** The control's name; empty for a control keyed by its `id`. */
  name: string;
  /** The `id` of a control with no name, which keys it instead. */
  id?: string;
  value: string;
  checked?: boolean;
  selected?: string[];
}

/** The storage key one form's draft lives under. */
export const DRAFT_KEY_PREFIX = "as-live:draft:";

/**
 * The document hook a restore uses to make the event a controlled control
 * listens for. It is structural for the same reason as `DraftControl`:
 * `Document.createEvent` in a browser, a stand-in in a test.
 */
export interface DraftDocument {
  createEvent?(kind: string): DraftEvent | undefined;
}

/** The event `createEvent` returns; `initEvent` sets its type and bubbles. */
export interface DraftEvent {
  initEvent?(type: string, bubbles: boolean, cancelable: boolean): void;
}

/**
 * The part of a form control draft rescue reads and writes. It is structural
 * so this module holds no DOM types: a React app passes its real form, a test
 * passes a stand-in, and neither needs a DOM library to typecheck the layer.
 */
export interface DraftControl {
  readonly tagName: string;
  readonly name?: string;
  /** Keys a control that has no name. */
  readonly id?: string;
  readonly type?: string;
  value?: string;
  checked?: boolean;
  closest(selector: string): unknown;
  /** Present on a real control; structural stand-ins may omit it and a restore falls back. */
  readonly ownerDocument?: DraftDocument | null;
  /** Present on a real control; a checkable's click is what React's onChange listens for. */
  click?(): void;
  /** Present on a real control; a structural stand-in may omit it. */
  dispatchEvent?(event: unknown): boolean;
}

/** The part of a form draft rescue reads. */
export interface DraftForm {
  readonly elements: ArrayLike<DraftControl>;
}

/** The part of a multiple select draft rescue reads. */
interface DraftSelect extends DraftControl {
  readonly multiple?: boolean;
  readonly options: ArrayLike<{ readonly selected: boolean; readonly value: string }>;
}

/** Types whose values are not user input, or must never leave the page. */
const SKIPPED_INPUT_TYPES: ReadonlySet<string> = new Set([
  "password",
  "file",
  "hidden",
  "submit",
  "button",
  "reset",
  "image",
]);

/** A control's own marker or an ancestor's keeps it out of a snapshot. */
const NO_DRAFT = "[data-no-draft]";

/**
 * A secret whatever its current type: a Carbon `PasswordInput` turns
 * `type="text"` while revealed and carries this attribute in both states,
 * and the `autocomplete` tokens name a password, a one-time code or a
 * card's number, security code or expiry, on an input, a select or a
 * textarea alike. `[data-secret]` marks one outright, on the control or an
 * ancestor, the same as `data-no-draft` is read.
 */
const SECRET = [
  "input[data-toggle-password-visibility]",
  "[data-secret]",
  ...["current-password", "new-password", "one-time-code", "cc-number", "cc-csc", "cc-exp", "cc-exp-month", "cc-exp-year"].flatMap(
    (token) => ["input", "select", "textarea"].map((tag) => `${tag}[autocomplete~="${token}" i]`),
  ),
].join(", ");

type RegisteredForm = {
  readonly form: DraftForm;
  baseline: DraftEntry[];
};

export interface DraftRegistryOptions {
  storage?: DraftStorage;
  /** The id of the person signed in; absent, the page root's `data-person-id`. */
  person?: string;
  /** Runs after `markSaved`, so a pending reload may run now that nothing is dirty. */
  onSaved?: () => void;
}

export interface DraftRegistry {
  /** Restores a saved draft into `form`, then watches it; returns the unregister. */
  register(formId: string, form: DraftForm): () => void;
  /** Whether any registered form holds input the user has not saved. */
  isDirty(): boolean;
  /** Writes every dirty form's draft to storage. Called immediately before a reload. */
  snapshot(): void;
  /** Marks the form's current values saved, so it is no longer dirty. */
  markSaved(formId: string): void;
  /** The session ended: removes the kept drafts that name no person, and restores none from here on. */
  sessionEnded(): void;
}

/** The person the server's page names on its root element. */
function pagePerson(): string | undefined {
  const { document } = globalThis as { document?: { getElementById?(id: string): { dataset?: Record<string, string | undefined> } | null } };
  return document?.getElementById?.("root")?.dataset?.["personId"];
}

/** The browser's session storage, when one exists and is reachable. */
export function defaultDraftStorage(): DraftStorage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    // A partitioned or denied storage throws on access; a reload still runs.
    return undefined;
  }
}

function isControl(control: DraftControl): boolean {
  if (control.tagName !== "INPUT" && control.tagName !== "TEXTAREA" && control.tagName !== "SELECT") {
    return false;
  }
  if ((control.name ?? "") === "" && (control.id ?? "") === "") return false;
  if (control.closest(NO_DRAFT) !== null) return false;
  // An ancestor is never an input, so the input rows match the control itself; `[data-secret]` reads the control or an ancestor.
  if (control.closest(SECRET) !== null) return false;
  return !SKIPPED_INPUT_TYPES.has(control.type ?? "");
}

function readControl(control: DraftControl): DraftEntry {
  const name = control.name ?? "";
  const entry: DraftEntry = name === "" ? { name, id: control.id ?? "", value: control.value ?? "" } : { name, value: control.value ?? "" };
  if (control.tagName === "INPUT") {
    if (control.type === "checkbox" || control.type === "radio") entry.checked = control.checked === true;
  }
  if (control.tagName === "SELECT") {
    const select = control as DraftSelect;
    if (select.multiple === true) {
      entry.selected = Array.from(select.options)
        .filter((option) => option.selected)
        .map((option) => option.value);
    }
  }
  return entry;
}

/** The eligible controls of a form, in document order. */
function readForm(form: DraftForm): DraftEntry[] {
  const entries: DraftEntry[] = [];
  for (let index = 0; index < form.elements.length; index += 1) {
    const control = form.elements[index];
    if (control !== undefined && isControl(control)) entries.push(readControl(control));
  }
  return entries;
}

/** The native accessor of a control's prototype. */
type NativeSetter = (this: DraftControl, value: unknown) => void;

/**
 * Writes through the element prototype's native setter. A React-controlled
 * control tracks `value` and `checked` with its own property, so a direct
 * assignment stops at React's tracker and the next render restores the old
 * state; the native setter is the write React reads.
 */
function setNative(control: DraftControl, property: "value" | "checked", value: unknown): void {
  const prototype = Object.getPrototypeOf(control) as object | null;
  const descriptor =
    prototype === null ? undefined : Object.getOwnPropertyDescriptor(prototype, property);
  const setter = descriptor?.set as NativeSetter | undefined;
  if (setter !== undefined) {
    setter.call(control, value);
    return;
  }
  if (property === "value") control.value = String(value);
  else control.checked = value === true;
}

/**
 * Fires the bubbling event a controlled control's React listener handles. The
 * control's own document makes it, so the event is the browser's; `input` for
 * every control, and `change` as well for selects and checkables.
 */
function fire(control: DraftControl, type: "input" | "change"): void {
  const event = control.ownerDocument?.createEvent?.("Event");
  if (event === undefined) return;
  event.initEvent?.(type, true, false);
  control.dispatchEvent?.(event);
}

function writeControl(control: DraftControl, entry: DraftEntry): void {
  if (control.tagName === "INPUT") {
    if (control.type === "checkbox" || control.type === "radio") {
      const checked = entry.checked === true;
      if (control.checked === checked) return;
      // React fires onChange for a checkable from the click event, not from
      // `change`; a click both toggles the control and reaches React.
      if (typeof control.click === "function") {
        control.click();
        return;
      }
      setNative(control, "checked", checked);
      fire(control, "input");
      fire(control, "change");
      return;
    }
  }
  if (control.tagName === "SELECT") {
    const select = control as DraftSelect;
    if (select.multiple === true && entry.selected !== undefined) {
      const chosen = new Set(entry.selected);
      for (let index = 0; index < select.options.length; index += 1) {
        const option = select.options[index];
        if (option !== undefined) {
          (option as { selected: boolean }).selected = chosen.has(option.value);
        }
      }
    } else {
      setNative(control, "value", entry.value);
    }
    fire(control, "input");
    fire(control, "change");
    return;
  }
  setNative(control, "value", entry.value);
  fire(control, "input");
}

/** Applies a saved draft to the controls still present, leaving the rest alone. */
function restoreForm(form: DraftForm, entries: readonly DraftEntry[]): void {
  const remaining = [...entries];
  for (let index = 0; index < form.elements.length; index += 1) {
    const control = form.elements[index];
    if (control === undefined || !isControl(control)) continue;
    const name = control.name ?? "";
    const match = remaining.findIndex((entry) =>
      name !== "" ? entry.name === name : entry.name === "" && entry.id === control.id,
    );
    if (match === -1) continue;
    const [entry] = remaining.splice(match, 1);
    if (entry !== undefined) writeControl(control, entry);
  }
}

function sameDraft(left: readonly DraftEntry[], right: readonly DraftEntry[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A draft as kept: its entries, and whose they are; a bare list of entries names no person. */
interface KeptDraft {
  person?: string;
  entries: DraftEntry[];
}

function parseDraft(raw: string | null): KeptDraft | undefined {
  if (raw === null) return undefined;
  let kept: unknown;
  try {
    kept = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const owned = typeof kept === "object" && kept !== null && !Array.isArray(kept) ? (kept as Record<string, unknown>) : undefined;
  if (owned !== undefined && typeof owned["person"] !== "string") return undefined;
  const parsed = owned === undefined ? kept : owned["entries"];
  if (!Array.isArray(parsed)) return undefined;
  const entries: DraftEntry[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) return undefined;
    const entry = item as Record<string, unknown>;
    if (typeof entry["name"] !== "string" || typeof entry["value"] !== "string") return undefined;
    entries.push({
      name: entry["name"],
      ...(typeof entry["id"] === "string" ? { id: entry["id"] } : {}),
      value: entry["value"],
      ...(typeof entry["checked"] === "boolean" ? { checked: entry["checked"] } : {}),
      ...(Array.isArray(entry["selected"])
        ? { selected: entry["selected"].filter((one): one is string => typeof one === "string") }
        : {}),
    });
  }
  return owned === undefined ? { entries } : { person: owned["person"] as string, entries };
}

export function createDraftRegistry(options: DraftRegistryOptions = {}): DraftRegistry {
  const storage = options.storage ?? defaultDraftStorage();
  const person = options.person ?? pagePerson();
  const forms = new Map<string, RegisteredForm>();
  // A form element's clean baseline outlives its registration: React 19's
  // StrictMode detaches and re-attaches a ref, and a re-register that read the
  // restored values afresh would count unsaved restored input as clean. It is
  // one record's: the element shown for another id starts from what it holds.
  const baselines = new WeakMap<DraftForm, { readonly formId: string; readonly entries: DraftEntry[] }>();
  let ended = false;
  // The forms on the page as the session ended: what they hold may be the last person's.
  const outlived = new WeakSet<DraftForm>();

  const key = (formId: string): string => `${DRAFT_KEY_PREFIX}${formId}`;

  const read = (formId: string): DraftEntry[] | undefined => {
    if (storage === undefined || ended) return undefined;
    let raw: string | null;
    try {
      raw = storage.getItem(key(formId));
    } catch {
      return undefined;
    }
    const kept = parseDraft(raw);
    // Another person's draft is not this one's to see; a page that names nobody leaves it for its owner.
    const theirs = kept?.person !== undefined && kept.person !== person;
    if (theirs && person === undefined) return undefined;
    if (raw !== null && (kept === undefined || theirs)) {
      // A snapshot this version cannot read is dropped too, never half-applied.
      try {
        storage.removeItem(key(formId));
      } catch {
        // Storage being gone is the failure the snapshot was guarding against.
        return undefined;
      }
    }
    return theirs ? undefined : kept?.entries;
  };

  const forget = (formId: string): void => {
    try {
      storage?.removeItem(key(formId));
    } catch {
      // Nothing to clear when storage is unavailable.
      return;
    }
  };

  return {
    register(formId, form) {
      const trimmed = formId.trim();
      if (trimmed === "") {
        throw new DesignSystemRefusal(
          "useDraft takes the form's stable id, such as \"invoice\". It names the draft in sessionStorage and must not be empty.",
        );
      }
      if (formId !== trimmed) {
        throw new DesignSystemRefusal(
          `useDraft's formId names the draft in sessionStorage and may not start or end with whitespace. Received ${JSON.stringify(formId)}.`,
        );
      }
      // The mounted values are the clean baseline, so input a restore writes
      // stays dirty until it is saved: a second reload snapshots it again.
      const kept = baselines.get(form);
      const baseline = kept?.formId === formId ? kept.entries : readForm(form);
      baselines.set(form, { formId, entries: baseline });
      const saved = read(formId);
      if (saved !== undefined) {
        restoreForm(form, saved);
        forget(formId);
      }
      const registered: RegisteredForm = { form, baseline };
      forms.set(formId, registered);
      return () => {
        // A StrictMode remount registers again before the first cleanup runs.
        if (forms.get(formId) === registered) forms.delete(formId);
      };
    },

    isDirty() {
      for (const { form, baseline } of forms.values()) {
        if (!sameDraft(readForm(form), baseline)) return true;
      }
      return false;
    },

    snapshot() {
      if (storage === undefined) return;
      for (const [formId, { form, baseline }] of forms) {
        if (person === undefined && outlived.has(form)) continue;
        const current = readForm(form);
        if (sameDraft(current, baseline)) continue;
        try {
          storage.setItem(key(formId), JSON.stringify(person === undefined ? current : { person, entries: current }));
        } catch {
          // A full or denied storage loses the rescue, never the reload.
          continue;
        }
      }
    },

    markSaved(formId) {
      const registered = forms.get(formId);
      if (registered !== undefined) {
        registered.baseline = readForm(registered.form);
        baselines.set(registered.form, { formId, entries: registered.baseline });
      }
      forget(formId);
      options.onSaved?.();
    },

    sessionEnded() {
      ended = true;
      for (const { form } of forms.values()) outlived.add(form);
      try {
        const keys = Array.from({ length: storage?.length ?? 0 }, (_, index) => storage?.key?.(index) ?? "");
        for (const each of keys) {
          if (each.startsWith(DRAFT_KEY_PREFIX) && parseDraft(storage?.getItem(each) ?? null)?.person === undefined) storage?.removeItem(each);
        }
      } catch {
        // Storage that cannot be read restores nothing either.
        return;
      }
    },
  };
}
