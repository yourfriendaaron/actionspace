// @vitest-environment happy-dom
/**
 * `ApprovalCard`: one staged act waiting on the person's word. Pending says
 * nothing happens until they approve and acts on nothing by itself; an
 * irreversible approve takes two presses; working holds both buttons; failed
 * keeps the proposal with the error as an alert; approved and denied collapse
 * to one row; superseded has no button to press. The announcer hears the wait
 * and the resolution, focus is never taken on mount, and focus in the card
 * moves to the resolved row when its buttons go.
 */

import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import {
  ANNOUNCE_CLEAR_MS,
  AnnouncerProvider,
  ApprovalCard,
  DesignSystemRefusal,
  TWO_STEP_GUARD_MS,
  type ApprovalCardProps,
  type ApprovalState,
} from "../src/index.js";
import { ANNOUNCE_HOLD_MS } from "../src/announce.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;

let container: Element;
let root: Root;
/** Every message written to the app's announcer, in order. */
let heard: string[];

/** Records each message the announcer writes, by watching its region's text. */
function listen(): void {
  const region = container.querySelector('[data-cf="announcer"]');
  if (region === null || Object.hasOwn(region, "textContent")) return;
  const text = Object.getOwnPropertyDescriptor(page.Node.prototype, "textContent");
  Object.defineProperty(region, "textContent", {
    get: () => text?.get?.call(region) as string,
    set: (value: string) => {
      if (value !== "") heard.push(value);
      text?.set?.call(region, value);
    },
  });
}

function render(element: ReactNode): void {
  act(() => {
    root.render(<AnnouncerProvider>{element}</AnnouncerProvider>);
  });
  act(() => {
    vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS + ANNOUNCE_HOLD_MS);
  });
}

/** Mounts the provider first, so the region is watched before the card's first message. */
function mount(element: ReactNode): void {
  act(() => {
    root.render(<AnnouncerProvider />);
  });
  listen();
  render(element);
}

beforeEach(() => {
  vi.useFakeTimers();
  heard = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

const BASE: ApprovalCardProps = {
  title: "Send this reply to 3 people",
  consequence: "Ada, Alan and Grace receive the reply from your address.",
  approveLabel: "Send reply",
  denyLabel: "Don't send",
  state: "pending",
  onApprove: () => {},
  onDeny: () => {},
};

const card = () => container.querySelector('[data-cf="approval-card"]');
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((each) => each.textContent === name || each.getAttribute("aria-label") === name);
/** A button's name as a screen reader reads it: its text, less what is hidden from it. */
const spokenName = (element: ReturnType<typeof button>): string =>
  [...(element?.querySelectorAll("*") ?? [])]
    .filter((node) => node.children.length === 0 && node.closest('[aria-hidden="true"]') === null)
    .map((node) => node.textContent ?? "")
    .join("") || (element?.textContent ?? "");
const press = (element: ReturnType<typeof button>) => {
  act(() => {
    element?.click();
  });
};

describe("pending", () => {
  it("shows the act, its consequence, the preview and the line that nothing happens yet", () => {
    mount(
      <ApprovalCard {...BASE}>
        <p>The preview</p>
      </ApprovalCard>,
    );
    const text = card()?.textContent ?? "";
    expect(text).toContain("Send this reply to 3 people");
    expect(text).toContain("Ada, Alan and Grace receive the reply from your address.");
    expect(text).toContain("The preview");
    expect(text).toContain("Nothing happens until you approve.");
    expect(button("Send reply")).toBeDefined();
    expect(button("Don't send")).toBeDefined();
  });

  it("is a group named by its title", () => {
    mount(<ApprovalCard {...BASE} />);
    const labelId = card()?.getAttribute("aria-labelledby") ?? "";
    expect(card()?.getAttribute("role")).toBe("group");
    expect(document.getElementById(labelId)?.textContent).toBe("Send this reply to 3 people");
  });

  it("acts on nothing by itself, however long it waits", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    mount(<ApprovalCard {...BASE} onApprove={onApprove} onDeny={onDeny} />);
    act(() => {
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    });
    expect(onApprove).not.toHaveBeenCalled();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it("approves and denies on one press each", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    mount(<ApprovalCard {...BASE} onApprove={onApprove} onDeny={onDeny} />);
    press(button("Send reply"));
    press(button("Don't send"));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledTimes(1);
  });

  it("renders its text props as text, never as HTML", () => {
    mount(<ApprovalCard {...BASE} title={'<img src="x" onerror="steal()">'} />);
    expect(card()?.querySelector("img")).toBeNull();
    expect(card()?.textContent).toContain('<img src="x" onerror="steal()">');
  });
});

describe("an irreversible act", () => {
  it("approves only on a second press, after the guard", () => {
    const onApprove = vi.fn();
    mount(<ApprovalCard {...BASE} irreversible onApprove={onApprove} />);
    const approve = container.querySelector(".as-ds-approval-card__actions .cds--btn--primary");
    expect(spokenName(approve as ReturnType<typeof button>)).toBe("Send reply");
    press(approve as ReturnType<typeof button>);
    expect(onApprove).not.toHaveBeenCalled();
    expect(spokenName(approve as ReturnType<typeof button>)).toBe("Confirm: Send reply");
    act(() => {
      vi.advanceTimersByTime(TWO_STEP_GUARD_MS);
    });
    press(approve as ReturnType<typeof button>);
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it("says while armed that a second press is needed", () => {
    mount(<ApprovalCard {...BASE} irreversible />);
    press(container.querySelector(".as-ds-approval-card__actions .cds--btn--primary") as ReturnType<typeof button>);
    expect(container.querySelector('[role="status"]:not([data-cf="announcer"])')?.textContent).toBe(
      "Press Confirm: Send reply again. It cannot be undone.",
    );
  });
});

describe("working", () => {
  it("disables both buttons and shows the act in progress", () => {
    mount(<ApprovalCard {...BASE} state="working" />);
    expect(button("Send reply")?.hasAttribute("disabled")).toBe(true);
    expect(button("Don't send")?.hasAttribute("disabled")).toBe(true);
    expect(container.querySelector(".cds--inline-loading")?.textContent).toContain("Send this reply to 3 people");
    expect(card()?.textContent).not.toContain("Nothing happens until you approve.");
  });
});

describe("failed", () => {
  it("keeps the proposal and both buttons, with the outcome as an alert", () => {
    const onApprove = vi.fn();
    mount(
      <ApprovalCard {...BASE} state="failed" outcome="The mail server refused it." onApprove={onApprove}>
        <p>The preview</p>
      </ApprovalCard>,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The mail server refused it.");
    expect(card()?.textContent).toContain("The preview");
    press(button("Send reply"));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(button("Don't send")?.hasAttribute("disabled")).toBe(false);
  });
});

describe("resolved", () => {
  it.each([
    ["approved", "Sent to 3 people."],
    ["denied", "Not sent."],
  ] as const)("%s collapses to one row with the outcome and no buttons", (state, outcome) => {
    mount(
      <ApprovalCard {...BASE} state={state} outcome={outcome}>
        <p>The preview</p>
      </ApprovalCard>,
    );
    const row = container.querySelector('[data-cf="approval-resolved"]');
    expect(row?.textContent).toBe(`Send this reply to 3 people${outcome}`);
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(card()?.textContent).not.toContain("The preview");
  });

  it("superseded has no button and says a newer version replaced it", () => {
    mount(<ApprovalCard {...BASE} state="superseded" />);
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(card()?.textContent).toContain("A newer version replaced this one");
  });
});

/** A card whose state its own buttons move, as an app's handler does. */
function Driven(props: { start?: ApprovalState; then: ApprovalState }): ReactNode {
  const [state, setState] = useState<ApprovalState>(props.start ?? "pending");
  return (
    <>
      <input aria-label="Elsewhere" />
      <ApprovalCard {...BASE} state={state} onApprove={() => setState("working")} onDeny={() => setState(props.then)} />
      <button type="button" onClick={() => setState(props.then)}>
        Finish
      </button>
    </>
  );
}

describe("announcements", () => {
  it("say the wait on mount and the resolution when it comes", () => {
    function Card(): ReactNode {
      const [state, setState] = useState<ApprovalState>("pending");
      return (
        <>
          <ApprovalCard {...BASE} state={state} {...(state === "approved" ? { outcome: "Sent to 3 people." } : {})} />
          <button type="button" onClick={() => setState("approved")}>
            Finish
          </button>
        </>
      );
    }
    mount(<Card />);
    press(button("Finish"));
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS + ANNOUNCE_HOLD_MS);
    });
    expect(heard).toEqual(["Waiting for your approval: Send this reply to 3 people", "Send this reply to 3 people: Sent to 3 people."]);
  });

  it("say nothing for a card that mounts already decided", () => {
    mount(<ApprovalCard {...BASE} state="approved" outcome="Sent." />);
    expect(heard).toEqual([]);
  });
});

describe("focus", () => {
  it("is never taken on mount", () => {
    const screen = (show: boolean) => (
      <>
        <input aria-label="Elsewhere" />
        {show ? <ApprovalCard {...BASE} /> : null}
      </>
    );
    render(screen(false));
    const elsewhere = container.querySelector("input");
    act(() => {
      elsewhere?.focus();
    });
    render(screen(true));
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("moves to the resolved row when the button that had it goes", () => {
    render(<Driven then="denied" />);
    act(() => {
      button("Don't send")?.focus();
    });
    press(button("Don't send"));
    expect(document.activeElement).toBe(container.querySelector('[data-cf="approval-resolved"]'));
  });

  it("moves to the resolved row after working, though the disabled button dropped it", () => {
    render(<Driven then="approved" />);
    act(() => {
      button("Send reply")?.focus();
    });
    press(button("Send reply"));
    act(() => {
      (document.activeElement as Element | null)?.blur?.();
    });
    press(button("Finish"));
    expect(document.activeElement).toBe(container.querySelector('[data-cf="approval-resolved"]'));
  });

  it("stays where the person put it when they left the card before it resolved", () => {
    render(<Driven start="working" then="approved" />);
    const elsewhere = container.querySelector("input");
    act(() => {
      elsewhere?.focus();
    });
    press(button("Finish"));
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe("refusals", () => {
  const within = (props: ApprovalCardProps) =>
    renderToStaticMarkup(
      <AnnouncerProvider>
        <ApprovalCard {...props} />
      </AnnouncerProvider>,
    );

  it("refuses an empty approve or deny label, title or consequence", () => {
    for (const prop of ["approveLabel", "denyLabel", "title", "consequence"] as const) {
      expect(() => within({ ...BASE, [prop]: " " }), prop).toThrow(DesignSystemRefusal);
    }
  });

  it("refuses an approve label that names no act", () => {
    for (const approveLabel of ["OK", "Approve", "yes"]) {
      expect(() => within({ ...BASE, approveLabel }), approveLabel).toThrow(DesignSystemRefusal);
    }
  });

  it("refuses an unknown state", () => {
    expect(() => within({ ...BASE, state: "done" as unknown as ApprovalState })).toThrow(DesignSystemRefusal);
  });

  it("refuses to render outside the app's announcer", () => {
    expect(() => renderToStaticMarkup(<ApprovalCard {...BASE} />)).toThrow(DesignSystemRefusal);
  });
});
