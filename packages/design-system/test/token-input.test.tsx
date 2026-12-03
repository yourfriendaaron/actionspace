// @vitest-environment happy-dom
/**
 * `TokenInput` (`DSN-25`): Enter, a comma and leaving the field commit the
 * typed text; a submit with text pending commits it before the form's
 * handler runs, or refuses with the text flagged inline; no path drops text.
 */

import { act, useState, type FormEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Window } from "happy-dom";

import { TokenInput } from "../src/token-input.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type Input = InstanceType<Window["HTMLInputElement"]>;

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validate = (token: string): string | undefined =>
  ADDRESS.test(token) ? undefined : `"${token}" is not an email address.`;

let container: Element;
let root: Root;
let sent: (readonly string[])[];

function Recipients(props: { initial?: readonly string[]; accept?: boolean }): ReactNode {
  const [tokens, setTokens] = useState<readonly string[]>(props.initial ?? []);
  return (
    <form
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        sent.push(tokens);
      }}
    >
      <TokenInput
        id="to"
        labelText="To"
        tokens={tokens}
        onChange={(next) => {
          if (props.accept !== false) setTokens(next);
        }}
        validate={validate}
      />
      <button type="submit">Send</button>
    </form>
  );
}

function field(): Input {
  const input = (container.querySelector("#to") as Input | null);
  if (input === null) throw new Error("no token field rendered");
  return input;
}

function typeText(text: string): void {
  const setter = Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(field(), text);
    field().dispatchEvent(new page.Event("input", { bubbles: true }));
  });
}

function press(key: string): void {
  act(() => {
    field().dispatchEvent(new page.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function submit(): void {
  const form = container.querySelector("form");
  const button = (container.querySelector('button[type="submit"]') as InstanceType<Window["HTMLButtonElement"]> | null);
  act(() => {
    form?.requestSubmit(button ?? undefined);
  });
}

function shownTokens(): string[] {
  return [...container.querySelectorAll('[data-cf="token-input-tokens"] .cds--tag__label')].map(
    (tag) => tag.textContent?.trim() ?? "",
  );
}

beforeEach(() => {
  sent = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function mount(element: ReactNode): void {
  act(() => {
    root.render(element);
  });
}

describe("TokenInput", () => {
  it("commits on Enter and on a comma, and clears the field once the parent holds the token", () => {
    mount(<Recipients />);
    typeText("ada@example.com");
    press("Enter");
    expect(shownTokens()).toEqual(["ada@example.com"]);
    expect(field().value).toBe("");

    typeText("alan@example.com");
    press(",");
    expect(shownTokens()).toEqual(["ada@example.com", "alan@example.com"]);
    expect(field().value).toBe("");
  });

  it("commits on leaving the field", () => {
    mount(<Recipients />);
    typeText("ada@example.com");
    act(() => {
      field().dispatchEvent(new page.FocusEvent("focusout", { bubbles: true }));
    });
    expect(shownTokens()).toEqual(["ada@example.com"]);
    expect(field().value).toBe("");
  });

  it("commits text typed but not committed before the form's handler reads the tokens", () => {
    mount(<Recipients initial={["ada@example.com"]} />);
    typeText("alan@example.com");
    submit();
    // One send, and it carries the address that was still in the field.
    expect(sent).toEqual([["ada@example.com", "alan@example.com"]]);
    expect(field().value).toBe("");
  });

  it("refuses the submit with invalid text flagged inline, keeping the text and taking focus", () => {
    mount(<Recipients initial={["ada@example.com"]} />);
    typeText("alan@");
    submit();
    expect(sent).toEqual([]);
    expect(field().value).toBe("alan@");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain('"alan@" is not an email address.');
    expect(document.activeElement).toBe(field());
  });

  it("commits the valid parts of a pasted list and keeps the invalid ones, flagged", () => {
    mount(<Recipients />);
    typeText("ada@example.com, nobody; alan@example.com");
    press("Enter");
    expect(shownTokens()).toEqual(["ada@example.com", "alan@example.com"]);
    expect(field().value).toBe("nobody");
    expect(field().getAttribute("aria-invalid")).toBe("true");
  });

  it("keeps the text in the field when the parent does not take the token", () => {
    mount(<Recipients accept={false} />);
    typeText("ada@example.com");
    press("Enter");
    expect(shownTokens()).toEqual([]);
    expect(field().value).toBe("ada@example.com");
  });

  it("lets a submit with nothing pending through untouched", () => {
    mount(<Recipients initial={["ada@example.com"]} />);
    submit();
    expect(sent).toEqual([["ada@example.com"]]);
  });

  it("removes a token from its tag", () => {
    mount(<Recipients initial={["ada@example.com", "alan@example.com"]} />);
    const remove = (container.querySelector('[data-cf="token-input-tokens"] button') as InstanceType<Window["HTMLButtonElement"]> | null);
    act(() => {
      remove?.click();
    });
    expect(shownTokens()).toEqual(["alan@example.com"]);
  });

  it("moves focus to the next tag's remove button, then to the field, as tags are removed from the keyboard", () => {
    mount(<Recipients initial={["ada@example.com", "alan@example.com"]} />);
    const buttons = (): InstanceType<Window["HTMLButtonElement"]>[] =>
      [...container.querySelectorAll('[data-cf="token-input-tokens"] button')] as InstanceType<
        Window["HTMLButtonElement"]
      >[];
    const removeFocused = (): void => {
      const focused = document.activeElement as InstanceType<Window["HTMLButtonElement"]> | null;
      act(() => {
        focused?.click();
      });
    };
    buttons()[0]?.focus();
    removeFocused();
    expect(shownTokens()).toEqual(["alan@example.com"]);
    expect(document.activeElement).toBe(buttons()[0]);
    removeFocused();
    expect(shownTokens()).toEqual([]);
    expect(document.activeElement).toBe(field());
  });

  it("drops the focus move when the parent declines a removal, so a later change does not move focus", () => {
    function AddOnly(): ReactNode {
      const [tokens, setTokens] = useState<readonly string[]>(["ada@example.com", "alan@example.com"]);
      return (
        <TokenInput
          id="to"
          labelText="To"
          tokens={tokens}
          onChange={(next) => {
            if (next.length > tokens.length) setTokens(next);
          }}
        />
      );
    }
    mount(<AddOnly />);
    const first = container.querySelector('[data-cf="token-input-tokens"] button') as InstanceType<
      Window["HTMLButtonElement"]
    > | null;
    first?.focus();
    act(() => {
      first?.click();
    });
    expect(shownTokens()).toEqual(["ada@example.com", "alan@example.com"]);

    field().focus();
    typeText("grace@example.com");
    press("Enter");
    expect(shownTokens()).toEqual(["ada@example.com", "alan@example.com", "grace@example.com"]);
    expect(document.activeElement).toBe(field());
  });

  it("commits nothing on WebKit's confirming Enter, which carries keyCode 229", () => {
    mount(<Recipients />);
    typeText("ada@example.com");
    act(() => {
      field().dispatchEvent(
        new page.KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }),
      );
    });
    expect(shownTokens()).toEqual([]);
    expect(field().value).toBe("ada@example.com");
  });

  it("commits nothing on an Enter that ends an input method's composition", () => {
    mount(<Recipients />);
    typeText("ada@example.com");
    act(() => {
      field().dispatchEvent(
        new page.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(shownTokens()).toEqual([]);
    expect(field().value).toBe("ada@example.com");
    press("Enter");
    expect(shownTokens()).toEqual(["ada@example.com"]);
  });
});

const KNOWN = ["ada@example.com", "alan@example.com", "grace@example.com"];

/** The same form, offered the known addresses as suggestions. */
function Suggested(props: { initial?: readonly string[]; known?: readonly string[] }): ReactNode {
  const [tokens, setTokens] = useState<readonly string[]>(props.initial ?? []);
  return (
    <form onSubmit={(event: FormEvent) => event.preventDefault()}>
      <TokenInput id="to" labelText="To" tokens={tokens} onChange={setTokens} validate={validate} suggestions={props.known ?? KNOWN} />
    </form>
  );
}

function options(): string[] {
  return [...container.querySelectorAll('[role="listbox"] [role="option"]')].map((option) => option.textContent?.trim() ?? "");
}

function activeOption(): string | undefined {
  const id = field().getAttribute("aria-activedescendant");
  if (id === null || id === "") return undefined;
  const option = document.getElementById(id);
  expect(option?.getAttribute("aria-selected")).toBe("true");
  return option?.textContent?.trim();
}

// The ask: a field of known values (a CRM's contacts) offers them as the person types,
// picked by keyboard or pointer, as Carbon's ComboBox and the ARIA APG combobox do.
describe("TokenInput suggestions", () => {
  it("leaves the field a plain text input when given none", () => {
    mount(<Recipients />);
    typeText("a");
    expect(field().getAttribute("role")).toBeNull();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });

  it("is a combobox that lists the matching values while typing, leaving out tokens already held", () => {
    mount(<Suggested initial={["alan@example.com"]} />);
    expect(field().getAttribute("role")).toBe("combobox");
    expect(field().getAttribute("aria-autocomplete")).toBe("list");
    expect(field().getAttribute("aria-expanded")).toBe("false");
    expect(options()).toEqual([]);

    typeText("A");
    expect(field().getAttribute("aria-expanded")).toBe("true");
    const listbox = container.querySelector('[role="listbox"]');
    expect(field().getAttribute("aria-controls")).toBe(listbox?.id);
    expect(listbox?.getAttribute("aria-label")).toBe("To");
    expect(options()).toEqual(["ada@example.com", "grace@example.com"]);

    typeText("gr");
    expect(options()).toEqual(["grace@example.com"]);
    typeText("nobody");
    expect(options()).toEqual([]);
    expect(field().getAttribute("aria-expanded")).toBe("false");
  });

  it("moves through the list with the arrows and commits the active value on Enter", () => {
    mount(<Suggested />);
    typeText("a");
    expect(activeOption()).toBeUndefined();
    press("ArrowDown");
    expect(activeOption()).toBe("ada@example.com");
    press("ArrowDown");
    press("ArrowDown");
    expect(activeOption()).toBe("grace@example.com");
    // The last value wraps to the first, and Up from the first to the last.
    press("ArrowDown");
    expect(activeOption()).toBe("ada@example.com");
    press("ArrowUp");
    expect(activeOption()).toBe("grace@example.com");
    press("Enter");
    expect(shownTokens()).toEqual(["grace@example.com"]);
    expect(field().value).toBe("");
    expect(field().getAttribute("aria-expanded")).toBe("false");
    expect(field().getAttribute("aria-activedescendant")).toBeNull();
  });

  it("closes the list on Escape with the text kept, and Enter then commits the text as typed", () => {
    mount(<Suggested />);
    typeText("ada@example.org");
    typeText("ada@");
    press("ArrowDown");
    press("Escape");
    expect(field().getAttribute("aria-expanded")).toBe("false");
    expect(options()).toEqual([]);
    expect(field().value).toBe("ada@");
    // Down opens it again.
    press("ArrowDown");
    expect(options()).toEqual(["ada@example.com"]);
    press("Escape");
    typeText("ada@example.org");
    press("Escape");
    press("Enter");
    expect(shownTokens()).toEqual(["ada@example.org"]);
  });

  it("picks a value pressed with the pointer, keeping focus in the field so no half-typed text commits", () => {
    mount(<Suggested />);
    act(() => field().focus());
    typeText("al");
    const option = container.querySelector('[role="option"]');
    const down = new page.MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      option?.dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
    act(() => {
      option?.dispatchEvent(new page.MouseEvent("click", { bubbles: true }));
    });
    expect(shownTokens()).toEqual(["alan@example.com"]);
    expect(field().value).toBe("");
    expect(document.activeElement).toBe(field());
  });

  // The bug: a picked value was split on the separators typed text is split on,
  // so a known address with a comma in its quoted local part was refused in pieces.
  it("commits a picked value whole, separators and all", () => {
    mount(<Suggested known={['"ada,lovelace"@example.com']} />);
    typeText("ada");
    press("ArrowDown");
    press("Enter");
    expect(shownTokens()).toEqual(['"ada,lovelace"@example.com']);
    expect(field().getAttribute("aria-invalid")).not.toBe("true");
  });

  // The bug: a value given twice was listed twice, under one React key.
  it("lists a value given twice once", () => {
    mount(<Suggested known={["ada@example.com", "ada@example.com", "alan@example.com"]} />);
    typeText("a");
    expect(options()).toEqual(["ada@example.com", "alan@example.com"]);
  });
});
