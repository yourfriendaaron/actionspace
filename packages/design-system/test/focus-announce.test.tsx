// @vitest-environment happy-dom
/**
 * `DSN-24`: focus moves after the commit that renders its target, the app
 * has one polite announcer, and a toast is `aria-live="off"` and speaks
 * through it.
 */

import { act, StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { ANNOUNCE_CLEAR_MS, ANNOUNCE_HOLD_MS, AnnouncerProvider, Toast, useAnnounce } from "../src/announce.js";
// The class an app's API client rejects with, from that client, so the Toast is proved to match the same class.
import { SignInRedirect } from "../src/app/api.js";
import { useFocusOnceRendered } from "../src/focus.js";
import { useHeldTimeout } from "../src/held-timeout.js";
import { endSession } from "../src/live/index.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { holdAnimation } from "../src/testing/index.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;

let container: Element;
let root: Root;

function render(element: ReactNode): void {
  act(() => {
    root.render(element);
  });
}

beforeEach(() => {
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

/**
 * Renders its field one commit after it mounts, as a lazy or loading panel
 * does: the placeholder's ref callback, run in the first commit, asks for the
 * second.
 */
function LatePanel({ attach }: { attach: (element: HTMLInputElement | null) => void }): ReactNode {
  const [ready, setReady] = useState(false);
  const loaded = (placeholder: unknown): void => {
    if (placeholder !== null) setReady(true);
  };
  return ready ? <input aria-label="Name" ref={attach} /> : <p ref={loaded}>Loading</p>;
}

function Opener(): ReactNode {
  const [open, setOpen] = useState(false);
  const { ref: attach, request } = useFocusOnceRendered<HTMLInputElement>();
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          request();
        }}
      >
        Edit
      </button>
      {open ? <LatePanel attach={attach} /> : null}
    </>
  );
}

function AlreadyThere(): ReactNode {
  const { ref: attach, request } = useFocusOnceRendered<HTMLInputElement>();
  return (
    <>
      <input aria-label="Name" ref={attach} />
      <button type="button" onClick={() => request()}>
        Focus
      </button>
    </>
  );
}

describe("useFocusOnceRendered", () => {
  it("focuses a target that renders commits after the request", () => {
    render(<Opener />);
    const button = container.querySelector("button");
    act(() => {
      button?.click();
    });
    const field = container.querySelector("input");
    expect(field).not.toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("focuses a target already on the page after the next commit", () => {
    render(<AlreadyThere />);
    const field = container.querySelector("input");
    expect(document.activeElement).not.toBe(field);
    act(() => {
      container.querySelector("button")?.click();
    });
    expect(document.activeElement).toBe(field);
  });

  it("moves nothing when focus was never asked for", () => {
    render(<AlreadyThere />);
    expect(document.activeElement).toBe(document.body);
  });
});

function Speaker(props: { message: string }): ReactNode {
  const announce = useAnnounce();
  return (
    <button type="button" onClick={() => announce(props.message)}>
      Say
    </button>
  );
}

describe("AnnouncerProvider", () => {
  it("renders one polite, empty region beside the app", () => {
    render(
      <AnnouncerProvider>
        <main>App</main>
      </AnnouncerProvider>,
    );
    const regions = container.querySelectorAll('[aria-live="polite"]');
    expect(regions).toHaveLength(1);
    expect(regions[0]?.getAttribute("role")).toBe("status");
    expect(regions[0]?.textContent).toBe("");
    expect(container.querySelector("main")?.textContent).toBe("App");
  });

  it("says a message after clearing the region, so the same message is read again", () => {
    vi.useFakeTimers();
    render(
      <AnnouncerProvider>
        <Speaker message="Saved." />
      </AnnouncerProvider>,
    );
    const region = container.querySelector('[data-cf="announcer"]');
    act(() => {
      container.querySelector("button")?.click();
    });
    expect(region?.textContent).toBe("");
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS);
    });
    expect(region?.textContent).toBe("Saved.");
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_HOLD_MS);
    });
    expect(region?.textContent, "the last message said stays").toBe("Saved.");

    act(() => {
      container.querySelector("button")?.click();
    });
    expect(region?.textContent).toBe("");
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS);
    });
    expect(region?.textContent).toBe("Saved.");
  });

  /** What the region holds, one entry per change, over the next `ms`. */
  function heard(ms: number): { at: number; text: string }[] {
    const region = container.querySelector('[data-cf="announcer"]');
    const changes = [{ at: 0, text: region?.textContent ?? "" }];
    for (let at = 10; at <= ms; at += 10) {
      act(() => {
        vi.advanceTimersByTime(10);
      });
      const text = region?.textContent ?? "";
      if (text !== changes.at(-1)?.text) changes.push({ at, text });
    }
    return changes;
  }

  // Catches a message lost to the one after it, said out of order, replaced before a screen reader read it, or said twice for one wait.
  // Catches what was announced about one person's data still read in the region by the next.
  it("empties the region, and what waits for it, when the session ends", () => {
    vi.useFakeTimers();
    let announce: (message: string) => void = () => undefined;
    function Speaker(): ReactNode {
      const say = useAnnounce();
      useEffect(() => {
        announce = say;
      }, [say]);
      return null;
    }
    render(<AnnouncerProvider><Speaker /></AnnouncerProvider>);
    act(() => {
      announce("Moved Payroll review");
      announce("Moved Board call");
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS);
    });
    expect(container.textContent).toBe("Moved Payroll review");
    act(() => {
      endSession();
    });
    expect(container.textContent).toBe("");
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_HOLD_MS + ANNOUNCE_CLEAR_MS);
    });
    expect(container.textContent).toBe("");
  });

  it("says messages given together in order, each held, and one already waiting once", () => {
    vi.useFakeTimers();
    function Three(): ReactNode {
      const announce = useAnnounce();
      return (
        <button
          onClick={() => {
            for (const message of ["Invoice sent.", "Sync failed.", "Invoice paid.", "Sync failed."]) announce(message);
          }}
        >
          Say
        </button>
      );
    }
    render(
      <AnnouncerProvider>
        <Three />
      </AnnouncerProvider>,
    );
    act(() => {
      container.querySelector("button")?.click();
    });
    const said = heard(5000);
    expect(said.filter((each) => each.text !== "").map((each) => each.text)).toEqual(["Invoice sent.", "Sync failed.", "Invoice paid."]);
    for (const [index, each] of said.entries()) {
      const next = said[index + 1];
      // 350 ms is the least a message is left before the region is emptied for the next.
      if (each.text !== "" && next !== undefined) expect(next.at - each.at, each.text).toBeGreaterThanOrEqual(350);
    }
    expect(container.querySelector('[data-cf="announcer"]')?.textContent, "the last stays").toBe("Invoice paid.");
  });

  // Catches a StrictMode remount that queues a toast's message twice or loses it, and a stopped queue that never speaks again.
  it("says a toast's message once under StrictMode, then the next", () => {
    vi.useFakeTimers();
    const tree = (title: string): ReactNode => (
      <StrictMode>
        <AnnouncerProvider>
          <Toast kind="success" title={title} />
        </AnnouncerProvider>
      </StrictMode>
    );
    render(tree("Saved."));
    expect(heard(2000).map((each) => each.text)).toEqual(["", "Saved."]);
    render(tree("Sent."));
    expect(heard(ANNOUNCE_CLEAR_MS + ANNOUNCE_HOLD_MS).at(-1)?.text).toBe("Sent.");
  });

  it("refuses a hook used outside it, because the toast would be silent", () => {
    expect(() => renderToStaticMarkup(<Speaker message="x" />)).toThrow(DesignSystemRefusal);
    expect(() => renderToStaticMarkup(<Toast kind="success" title="Saved." />)).toThrow(DesignSystemRefusal);
  });
});

describe("Toast", () => {
  it("is aria-live off and is announced once through the provider", () => {
    vi.useFakeTimers();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Invoice sent." subtitle="The client has it now." />
      </AnnouncerProvider>,
    );
    const toast = container.querySelector(".cds--toast-notification");
    expect(toast?.getAttribute("aria-live")).toBe("off");
    expect(toast?.textContent).toContain("Invoice sent.");
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS);
    });
    expect(container.querySelector('[data-cf="announcer"]')?.textContent).toBe(
      "Invoice sent. The client has it now.",
    );
    // The provider's region is the only one that speaks.
    expect(container.querySelectorAll('[aria-live="polite"], [aria-live="assertive"]')).toHaveLength(1);
  });

  it("mounts drawn below and slides up the commit after, so its entrance runs", () => {
    const seen: string[] = [];
    const observer = new page.MutationObserver((records) => {
      for (const record of records) if (record.oldValue !== null) seen.push(record.oldValue);
    });
    observer.observe(container, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Invoice sent." />
      </AnnouncerProvider>,
    );
    seen.push(...observer.takeRecords().flatMap((record) => (record.oldValue === null ? [] : [record.oldValue])));
    observer.disconnect();
    expect(seen).toContain("as-ds-toast");
    expect(container.querySelector(".as-ds-toast")?.classList.contains("as-ds-toast--shown")).toBe(true);
  });

  it("stays mounted and inert while its exit runs after the close control, then unmounts and calls onClose", async () => {
    const onClose = vi.fn();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Invoice sent." onClose={onClose} />
      </AnnouncerProvider>,
    );
    const exit = holdAnimation(container.querySelector(".as-ds-toast"));
    act(() => {
      (container.querySelector(".cds--toast-notification__close-button") as unknown as { click(): void }).click();
    });
    expect(container.querySelector(".as-ds-toast")?.classList.contains("as-ds-toast--shown")).toBe(false);
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector(".cds--toast-notification")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await exit.finish();
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("plays the same exit when its timeout ends, before onClose", async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <AnnouncerProvider>
        <Toast kind="info" title="Draft saved." timeout={5000} onClose={onClose} />
      </AnnouncerProvider>,
    );
    const exit = holdAnimation(container.querySelector(".as-ds-toast"));
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.querySelector(".cds--toast-notification")).not.toBeNull();
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await exit.finish();
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Catches a toast a screen clears (on Back) that unmounts in one frame instead of playing its exit.
  it("plays its exit when open turns false, then unmounts and calls onClose", async () => {
    const onClose = vi.fn();
    const shown = (open: boolean) => (
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." open={open} onClose={onClose} />
      </AnnouncerProvider>
    );
    render(shown(true));
    const exit = holdAnimation(container.querySelector(".as-ds-toast"));
    render(shown(false));
    expect(container.querySelector(".as-ds-toast"), "still mounted while its exit plays").not.toBeNull();
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await exit.finish();
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Catches an open that comes back during the exit and is lost, or a toast that mounts closed and calls onClose for a close nobody made.
  it("reopens when open turns true again during its exit, and mounts closed without calling onClose", async () => {
    const onClose = vi.fn();
    const shown = (open: boolean) => (
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." open={open} onClose={onClose} />
      </AnnouncerProvider>
    );
    render(shown(false));
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose, "nothing closed").not.toHaveBeenCalled();
    render(shown(true));
    const exit = holdAnimation(container.querySelector(".as-ds-toast"));
    render(shown(false));
    render(shown(true));
    await exit.finish();
    expect(container.querySelector(".as-ds-toast")?.classList.contains("as-ds-toast--shown"), "open again").toBe(true);
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // Catches a refusal kept after the toast has gone, so reopening it shows the old refusal, its timeout held for good.
    let refuse = (_thrown: unknown): void => {};
    const refused = new Promise<void>((_done, fail) => {
      refuse = fail;
    });
    const withUndo = (open: boolean) => (
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." open={open} action={{ label: "Undo", onClick: () => refused }} />
      </AnnouncerProvider>
    );
    render(withUndo(true));
    act(() => {
      (container.querySelector(".cds--actionable-notification__action-button") as unknown as { click(): void }).click();
    });
    await act(async () => {
      refuse(Object.assign(new Error("x"), { code: "conflict" }));
      await refused.catch(() => undefined);
    });
    const leaving = holdAnimation(container.querySelector(".as-ds-toast"));
    render(withUndo(false));
    render(withUndo(true));
    await leaving.finish();
    expect(container.querySelector(".as-ds-toast")?.textContent, "reopened during its exit, it still says the refusal").toContain("Undo did not go through.");
    render(withUndo(false));
    expect(container.querySelector(".as-ds-toast"), "gone").toBeNull();
    render(withUndo(true));
    expect(container.querySelector(".as-ds-toast")?.textContent, "reopened after it had gone, it starts as its own message").not.toContain("did not go through");
    expect(container.querySelector(".as-ds-toast")?.textContent).toContain("Event moved.");
  });

  // Catches a toast with an action announced as plain text, so a screen reader user never learns there is something to press.
  it("says its action is available when it announces, and again when a refusal offers it again", async () => {
    vi.useFakeTimers();
    const sent = request();
    const said = (): string | null | undefined => {
      act(() => {
        vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS + ANNOUNCE_HOLD_MS);
      });
      return container.querySelector('[data-cf="announcer"]')?.textContent;
    };
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Moved the review to Thursday" action={{ label: "Undo", onClick: () => sent.promise }} />
      </AnnouncerProvider>,
    );
    expect(said(), "a title with no full stop gets one before the action").toBe("Moved the review to Thursday. Action available: Undo.");
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(Object.assign(new Error("upstream 503"), { code: "service_unavailable" }));
      await sent.promise.catch(() => undefined);
    });
    expect(said()).toBe("Undo did not go through. This is busy right now. Try again in a moment. Action available: Undo.");
  });

  // Catches an undo toast that has to stay Carbon's ActionableNotification because Toast takes no action.
  it("draws its action as a button that runs it, then plays its exit before onClose", async () => {
    const onUndo = vi.fn();
    const onClose = vi.fn();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." action={{ label: "Undo", onClick: onUndo }} onClose={onClose} />
      </AnnouncerProvider>,
    );
    const notification = container.querySelector(".cds--actionable-notification");
    expect(notification?.getAttribute("role")).toBe("status");
    expect(notification?.getAttribute("aria-live")).toBe("off");
    // Carbon's focus sentinels would be two invisible tab stops read as "Focus sentinel, link".
    expect(container.textContent).not.toContain("Focus sentinel");
    expect(notification?.contains(document.activeElement as never), "it never takes focus").toBe(false);
    const undo =[...container.querySelectorAll("button")].find((button) => button.textContent === "Undo");
    if (undo === undefined) throw new Error("no Undo button");
    const exit = holdAnimation(container.querySelector(".as-ds-toast"));
    act(() => {
      (undo as unknown as { click(): void }).click();
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await exit.finish();
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open after an action marked keepOpen", () => {
    const onRetry = vi.fn();
    render(
      <AnnouncerProvider>
        <Toast kind="error" title="Not sent." action={{ label: "Try again", onClick: onRetry, keepOpen: true }} />
      </AnnouncerProvider>,
    );
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    act(() => {
      (retry as unknown as { click(): void }).click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(false);
  });

  /** A promise the test settles, as an action's request does. */
  function request(): { promise: Promise<void>; resolve: () => void; reject: (thrown: unknown) => void } {
    let resolve = (): void => {};
    let reject = (_thrown: unknown): void => {};
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  const actionButton = () => container.querySelector(".cds--actionable-notification__action-button");

  // Catches an Undo whose request is still running when the toast closes, a second press that sends it twice, or a timeout that runs out mid-request.
  it("holds itself open while its action's request runs, busy and pressed once, then closes through its exit", async () => {
    vi.useFakeTimers();
    const sent = request();
    const onUndo = vi.fn(() => sent.promise);
    const onClose = vi.fn();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." timeout={5000} action={{ label: "Undo", busyLabel: "Undoing…", onClick: onUndo }} onClose={onClose} />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    expect(actionButton()?.textContent, "the busy label").toBe("Undoing…");
    expect(actionButton()?.getAttribute("aria-disabled")).toBe("true");
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert"), "open while the request runs").toBe(false);
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    expect(onUndo, "a second press sends nothing").toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(container.querySelector(".as-ds-toast"), "the timeout is held").not.toBeNull();
    const exit = holdAnimation(container.querySelector(".as-ds-toast"));
    await act(async () => {
      sent.resolve();
      await sent.promise;
    });
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert"), "its exit plays").toBe(true);
    await exit.finish();
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Catches a refused Undo that closes the toast as if it worked, shows the raw error, or takes the action away.
  it("shows a refused request's sentence in the same toast, offers the action again and stays held", async () => {
    vi.useFakeTimers();
    let sent = request();
    const onUndo = vi.fn(() => sent.promise);
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." timeout={5000} action={{ label: "Undo", onClick: onUndo }} />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(Object.assign(new Error("409 version mismatch on evt_1"), { code: "conflict" }));
      await sent.promise.catch(() => undefined);
    });
    const toast = container.querySelector(".as-ds-toast");
    expect(toast?.querySelector(".cds--actionable-notification--error"), "drawn as an error").not.toBeNull();
    expect(toast?.textContent).toContain("Undo did not go through.");
    expect(toast?.textContent).toContain("Someone else changed this while you had it open.");
    expect(toast?.textContent, "never the raw error").not.toContain("version mismatch");
    expect(actionButton()?.textContent, "offered again").toBe("Undo");
    expect(actionButton()?.hasAttribute("aria-disabled")).toBe(false);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(container.querySelector(".as-ds-toast"), "held until the person acts or closes it").not.toBeNull();
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(false);

    sent = request();
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    expect(onUndo).toHaveBeenCalledTimes(2);
    await act(async () => {
      sent.reject(new TypeError("Failed to fetch"));
      await sent.promise.catch(() => undefined);
    });
    expect(container.querySelector(".as-ds-toast")?.textContent, "a value with no code reads as a fault on our side").toContain(
      "The fault is on our side.",
    );
    expect(container.querySelector(".as-ds-toast")?.textContent).not.toContain("Failed to fetch");
  });

  // Catches an app's own refusal code, outside ERR-03, shown as a generic fault when the app gave its own sentence.
  it("words a refusal outside ERR-03 with the action's own refusalSentence", async () => {
    const sent = request();
    render(
      <AnnouncerProvider>
        <Toast
          kind="success"
          title="Event moved."
          action={{ label: "Undo", onClick: () => sent.promise, refusalSentence: () => "The event is locked by its organiser." }}
        />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(Object.assign(new Error("x"), { code: "event_locked" }));
      await sent.promise.catch(() => undefined);
    });
    expect(container.querySelector(".as-ds-toast")?.textContent).toContain("The event is locked by its organiser.");
  });

  // Catches an app that cannot word a standard code its own way, such as a conflict it would rather word as "That was already changed."
  it("words a standard code with the action's refusalSentence when it gives one, and with the code's sentence when it gives none", async () => {
    let sent = request();
    const own = (thrown: unknown): string | undefined =>
      (thrown as { code?: unknown }).code === "conflict" ? "That was already changed." : undefined;
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Archived the draft." action={{ label: "Undo", onClick: () => sent.promise, refusalSentence: own }} />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(Object.assign(new Error("x"), { code: "conflict" }));
      await sent.promise.catch(() => undefined);
    });
    expect(container.querySelector(".as-ds-toast")?.textContent).toContain("That was already changed.");
    sent = request();
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(Object.assign(new Error("x"), { code: "service_unavailable" }));
      await sent.promise.catch(() => undefined);
    });
    expect(container.querySelector(".as-ds-toast")?.textContent).toContain("This is busy right now.");
  });

  // Catches an app's refusalSentence that throws and leaves the toast busy for good, its button taking no press.
  it("falls back to internal_error's sentence when refusalSentence throws, and frees its button", async () => {
    const sent = request();
    render(
      <AnnouncerProvider>
        <Toast
          kind="success"
          title="Event moved."
          action={{
            label: "Undo",
            onClick: () => sent.promise,
            refusalSentence: () => {
              throw new TypeError("cannot read code");
            },
          }}
        />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(new Error("x"));
      await sent.promise.catch(() => undefined);
    });
    expect(container.querySelector(".as-ds-toast")?.textContent).toContain("The fault is on our side.");
    expect(actionButton()?.textContent, "offered again").toBe("Undo");
    expect(actionButton()?.hasAttribute("aria-disabled")).toBe(false);
  });

  // Catches a sign-in redirect that leaves the toast busy for good if the browser stays, or shows it as a refusal.
  it("frees its button on a sign-in redirect, with no refusal shown", async () => {
    const sent = request();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." action={{ label: "Undo", busyLabel: "Undoing…", onClick: () => sent.promise }} />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.reject(new SignInRedirect("The session has ended; signing in again."));
      await sent.promise.catch(() => undefined);
    });
    expect(container.querySelector(".as-ds-toast")?.textContent).not.toContain("did not go through");
    expect(actionButton()?.textContent).toBe("Undo");
    expect(actionButton()?.hasAttribute("aria-disabled")).toBe(false);
  });

  // Catches an action whose resolved words ("Restored.") are dropped, so the person never hears what it did.
  it("announces the sentence its action's request resolves to", async () => {
    vi.useFakeTimers();
    const sent = request();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Archived the draft." action={{ label: "Undo", onClick: () => sent.promise.then(() => "Restored.") }} />
      </AnnouncerProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS);
    });
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.resolve();
      await sent.promise;
    });
    act(() => {
      vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS + ANNOUNCE_HOLD_MS);
    });
    expect(container.querySelector('[data-cf="announcer"]')?.textContent).toBe("Restored.");
  });

  // Catches a keepOpen toast that closes once its request settles, or that has no control left to close it.
  it("stays open after a keepOpen action's request settles, its action offered again, and its close control closes it", async () => {
    const sent = request();
    const onClose = vi.fn();
    render(
      <AnnouncerProvider>
        <Toast kind="error" title="Not sent." action={{ label: "Try again", onClick: () => sent.promise, keepOpen: true }} onClose={onClose} />
      </AnnouncerProvider>,
    );
    act(() => {
      (actionButton() as unknown as { click(): void }).click();
    });
    await act(async () => {
      sent.resolve();
      await sent.promise;
    });
    expect(container.querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(false);
    expect(actionButton()?.textContent).toBe("Try again");
    act(() => {
      (container.querySelector(".cds--actionable-notification__close-button") as unknown as { click(): void }).click();
    });
    expect(container.querySelector(".as-ds-toast")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Catches a toast that Escape cannot close with focus inside it, with an action or without, or that Escape from elsewhere closes.
  it("closes on Escape with focus inside it, through its exit and onClose, and stays for Escape from elsewhere", () => {
    const escape = (on: unknown): void => {
      act(() => {
        (on as { dispatchEvent(event: unknown): void }).dispatchEvent(
          new (page as unknown as { KeyboardEvent: new (type: string, init: object) => unknown }).KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
    };
    for (const action of [{ label: "Undo", onClick: () => {} }, undefined]) {
      const onClose = vi.fn();
      render(
        <AnnouncerProvider>
          <Toast kind="success" title="Event moved." {...(action === undefined ? {} : { action })} onClose={onClose} key={action === undefined ? "plain" : "action"} />
        </AnnouncerProvider>,
      );
      escape(document.body);
      expect(container.querySelector(".as-ds-toast"), "Escape from outside leaves it").not.toBeNull();
      const inside = container.querySelector(".as-ds-toast button") as unknown as { focus(): void };
      act(() => {
        inside.focus();
      });
      escape(inside);
      expect(container.querySelector(".as-ds-toast"), action === undefined ? "the plain toast closes" : "the action toast closes").toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
    }
  });

  // Catches a timed toast that closes under the pointer or while focus is in it, before the person can press its action.
  it("pauses its timeout while the pointer is over it, and resumes with the time it had left", () => {
    vi.useFakeTimers();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." timeout={5000} action={{ label: "Undo", onClick: () => {} }} />
      </AnnouncerProvider>,
    );
    const toast = () => container.querySelector(".as-ds-toast");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    act(() => {
      toast()?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(toast(), "held under the pointer").not.toBeNull();
    act(() => {
      toast()?.dispatchEvent(new page.PointerEvent("pointerout", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(toast(), "two seconds were left").not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(toast(), "closed once they have run, with no exit to play in a test DOM").toBeNull();
  });

  // Catches a toast closed under the pointer, which hears no pointerleave once inert, held for good when it opens again.
  it("counts its timeout again after it went under the pointer and opens anew", () => {
    vi.useFakeTimers();
    const tree = (open: boolean): ReactNode => (
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." timeout={5000} open={open} />
      </AnnouncerProvider>
    );
    const toast = () => container.querySelector(".as-ds-toast");
    render(tree(true));
    act(() => {
      toast()?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
    });
    render(tree(false));
    expect(toast()).toBeNull();
    render(tree(true));
    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(toast()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(toast(), "closed once its five seconds ran").toBeNull();
  });

  // Catches a hold dropped while the toast stays: the pointer is still on the button it pressed, and enters nothing again.
  it("stays held under the pointer that pressed an action it keeps open for", async () => {
    vi.useFakeTimers();
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." timeout={5000} action={{ label: "Undo", onClick: () => Promise.resolve(), keepOpen: true }} />
      </AnnouncerProvider>,
    );
    const toast = () => container.querySelector(".as-ds-toast");
    await act(async () => {
      toast()?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
      (actionButton() as unknown as { click(): void }).click();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(toast()).not.toBeNull();
  });

  it("pauses its timeout while focus is inside it, and resumes once focus leaves", () => {
    vi.useFakeTimers();
    const outside = document.createElement("button");
    document.body.append(outside);
    render(
      <AnnouncerProvider>
        <Toast kind="success" title="Event moved." timeout={5000} action={{ label: "Undo", onClick: () => {} }} />
      </AnnouncerProvider>,
    );
    const toast = () => container.querySelector(".as-ds-toast");
    const undo = [...container.querySelectorAll("button")].find((button) => button.textContent === "Undo");
    act(() => {
      vi.advanceTimersByTime(4000);
      undo?.focus();
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(toast(), "held while focus is inside").not.toBeNull();
    // Tab to the close control: focus leaves the button, not the toast.
    act(() => {
      (container.querySelector(".cds--actionable-notification__close-button") as unknown as { focus(): void }).focus();
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(toast(), "still held while focus moves inside").not.toBeNull();
    act(() => {
      outside.focus();
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(toast(), "closed once the second left has run").toBeNull();
    outside.remove();
  });

  it("refuses a kind outside Carbon's four", () => {
    expect(() =>
      renderToStaticMarkup(
        <AnnouncerProvider>
          <Toast {...({ kind: "danger", title: "x" } as unknown as Parameters<typeof Toast>[0])} />
        </AnnouncerProvider>,
      ),
    ).toThrow(DesignSystemRefusal);
  });
});

describe("useHeldTimeout", () => {
  function Timed({ run, onTimeout }: { run: string | null; onTimeout: () => void }): ReactNode {
    const holdHandlers = useHeldTimeout(1000, run, onTimeout);
    return <div {...holdHandlers}>Timed</div>;
  }

  // Catches a run that, once fired, keeps its spent remainder, so the same run coming back fires at once.
  it("counts a run that comes back from the full time", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    render(<Timed run="a" onTimeout={onTimeout} />);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(onTimeout).toHaveBeenCalledTimes(1);
    render(<Timed run={null} onTimeout={onTimeout} />);
    render(<Timed run="a" onTimeout={onTimeout} />);
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(onTimeout, "the run that came back counts its full second").toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onTimeout).toHaveBeenCalledTimes(2);
  });
});
