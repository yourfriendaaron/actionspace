// @vitest-environment happy-dom
/**
 * The popover's room (`DSN-21`): a label's popover is measured only while it
 * is open, so a closed label costs nothing on a scroll.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { AgentLabel } from "../src/disclosure.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;

let container: Element;
let root: Root;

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
});

/** Lets the attribute observer report. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("the popover's room", () => {
  it("measures only while the popover is open", async () => {
    act(() => {
      root.render(
        <AgentLabel disclosure={{ reason: "It met the declared conditions.", correlationId: "cor_01HQX9K3M2N4P5R6" }} />,
      );
    });
    const badge = container.querySelector(".cds--toggletip-button");
    const content = container.querySelector(".cds--toggletip-content") as unknown as {
      style: { setProperty(name: string, value: string): void };
    } | null;
    if (badge === null || content === null) throw new Error("no badge or popover rendered");
    const written = vi.spyOn(content.style, "setProperty");
    const measures = (): number =>
      written.mock.calls.filter(([name]) => name === "--as-ds-agent-popover-room").length;
    const scroll = (): void => {
      page.dispatchEvent(new page.Event("scroll"));
    };

    scroll();
    expect(measures()).toBe(0);

    badge.setAttribute("aria-expanded", "true");
    await flush();
    expect(measures()).toBe(1);
    scroll();
    expect(measures()).toBe(2);

    badge.setAttribute("aria-expanded", "false");
    await flush();
    scroll();
    expect(measures()).toBe(2);
  });
});
