// @vitest-environment happy-dom
/**
 * `StreamingReply`: the text so far through `AgentProse`, busy and never live
 * while it streams, announced only at its start, completion and stop, a
 * failure as an alert, Stop shown while streaming, and partial text kept.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { ANNOUNCE_HOLD_MS } from "../src/announce.js";
import { ANNOUNCE_CLEAR_MS, AnnouncerProvider, DesignSystemRefusal, StreamingReply } from "../src/index.js";
import type { StreamingReplyProps } from "../src/index.js";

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

function render(props: StreamingReplyProps): void {
  act(() => {
    root.render(
      <AnnouncerProvider>
        <StreamingReply {...props} />
      </AnnouncerProvider>,
    );
  });
  act(() => {
    vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS + ANNOUNCE_HOLD_MS);
  });
}

/** Mounts the provider first, so the region is watched before the reply's first message. */
function mount(props: StreamingReplyProps): void {
  act(() => {
    root.render(<AnnouncerProvider />);
  });
  listen();
  render(props);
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

const reply = () => container.querySelector("article");
const stop = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop");
const BASE = { label: "Draft reply" } as const;

describe("the reply region", () => {
  it("renders the text through AgentProse, and HTML in it as text", () => {
    render({ ...BASE, text: "**Hello** <b>there</b>", status: "complete" });
    expect(reply()?.querySelector('[data-cf="agent-prose"] strong')?.textContent).toBe("Hello");
    expect(reply()?.querySelector("b")).toBeNull();
    expect(reply()?.textContent).toContain("<b>there</b>");
  });

  it("renders every prefix of a streamed reply without throwing, keeping the elements already shown", () => {
    // Bug caught: half-written Markdown (an open table, an unclosed footnote) throwing mid-stream, or each
    // token remounting the reply so the text already on screen flashes.
    const full = [
      "Done. Here is the summary:",
      "",
      "| Invoice | Amount |",
      "| :-- | --: |",
      "| INV-1 | 40 |",
      "",
      "- [x] Sent ~~two~~ three reminders[^1]",
      "> Paid by https://billing.example.com",
      "",
      "[^1]: By email.",
    ].join("\n");
    render({ ...BASE, text: full.slice(0, 27), status: "streaming" });
    const first = reply()?.querySelector('[data-cf="agent-prose"] > p');
    expect(first?.textContent).toBe("Done. Here is the summary:");
    for (let end = 28; end <= full.length; end += 1) {
      render({ ...BASE, text: full.slice(0, end), status: "streaming" });
      expect(reply()?.querySelector('[data-cf="agent-prose"] > p')).toBe(first);
    }
    expect(reply()?.querySelector("table")).not.toBeNull();
    expect(reply()?.querySelector("del")?.textContent).toBe("two");
  });

  it("is named by its label, busy while streaming, and never a live region", () => {
    render({ ...BASE, text: "Hel", status: "streaming" });
    expect(reply()?.getAttribute("aria-label")).toBe("Draft reply");
    expect(reply()?.getAttribute("aria-busy")).toBe("true");
    expect(reply()?.hasAttribute("aria-live")).toBe(false);
    expect(reply()?.closest("[aria-live]")).toBeNull();
    render({ ...BASE, text: "Hello", status: "complete" });
    expect(reply()?.hasAttribute("aria-busy")).toBe(false);
  });
});

describe("announcements", () => {
  it("say the start and the completion with its word count, and nothing per token", () => {
    mount({ ...BASE, text: "", status: "streaming" });
    for (const text of ["Thanks", "Thanks for", "Thanks for the", "Thanks for the invoice."]) {
      render({ ...BASE, text, status: "streaming" });
      }
    render({ ...BASE, text: "Thanks for the **invoice**.\n\n- Line 3", status: "complete" });
    expect(heard).toEqual(["Writing Draft reply", "Draft reply complete, 6 words"]);
  });

  it("say a stop", () => {
    mount({ ...BASE, text: "Thanks", status: "streaming" });
    render({ ...BASE, text: "Thanks", status: "stopped" });
    expect(heard).toEqual(["Writing Draft reply", "Draft reply stopped"]);
  });

  it("count one word in the singular", () => {
    mount({ ...BASE, text: "", status: "streaming" });
    render({ ...BASE, text: "Thanks.", status: "complete" });
    expect(heard).toEqual(["Writing Draft reply", "Draft reply complete, 1 word"]);
  });

  it("say nothing for a reply that mounts already finished", () => {
    mount({ ...BASE, text: "An old reply.", status: "complete" });
    expect(heard).toEqual([]);
  });

  it("leave a failure to its alert, which keeps the partial text above it", () => {
    mount({ ...BASE, text: "Thanks for", status: "streaming" });
    render({ ...BASE, text: "Thanks for", status: "failed", error: "The connection dropped." });
    expect(heard).toEqual(["Writing Draft reply"]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The connection dropped.");
    expect(reply()?.textContent).toBe("Thanks for");
  });
});

describe("Stop", () => {
  it("shows while streaming when onStop is given, and calls it", () => {
    const onStop = vi.fn();
    render({ ...BASE, text: "Thanks", status: "streaming", onStop });
    act(() => {
      stop()?.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("is absent without onStop, and once the reply is no longer streaming", () => {
    render({ ...BASE, text: "Thanks", status: "streaming" });
    expect(stop()).toBeUndefined();
    render({ ...BASE, text: "Thanks", status: "stopped", onStop: () => {} });
    expect(stop()).toBeUndefined();
  });

  it("keeps the partial text after a stop, and moves focus from the gone button to the reply", () => {
    render({ ...BASE, text: "Thanks for", status: "streaming", onStop: () => {} });
    act(() => {
      stop()?.focus();
    });
    render({ ...BASE, text: "Thanks for", status: "stopped", onStop: () => {} });
    expect(reply()?.textContent).toBe("Thanks for");
    expect(document.activeElement).toBe(reply());
  });
});

describe("refusals", () => {
  const within = (props: StreamingReplyProps) =>
    renderToStaticMarkup(
      <AnnouncerProvider>
        <StreamingReply {...props} />
      </AnnouncerProvider>,
    );

  it("refuses an empty label and an unknown status", () => {
    expect(() => within({ label: "", text: "x", status: "complete" })).toThrow(DesignSystemRefusal);
    expect(() => within({ ...BASE, text: "x", status: "done" as unknown as "complete" })).toThrow(DesignSystemRefusal);
  });

  it("refuses to render outside the app's announcer", () => {
    expect(() => renderToStaticMarkup(<StreamingReply {...BASE} text="x" status="complete" />) as ReactNode).toThrow(
      DesignSystemRefusal,
    );
  });
});
