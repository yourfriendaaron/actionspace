// @vitest-environment happy-dom
/**
 * The copy outcome both copy controls report, clicked in a DOM through the
 * exported components: `DiagnosticIdentifier`'s copy button (`DSN-07`) and
 * `AgentDisclosure`'s audit copy link (`DSN-13`). The whole id is written,
 * and a refused or missing clipboard reads "Copy failed", never a copy that
 * happened.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { DiagnosticIdentifier } from "../src/diagnostic-identifier.js";
import { AgentDisclosure } from "../src/disclosure.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type Found = NonNullable<ReturnType<typeof document.querySelector>>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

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
  vi.unstubAllGlobals();
});

/** The clipboard a test hands the page: one that writes, one that refuses, or none. */
function clipboard(kind: "writes" | "refuses" | "absent"): ReturnType<typeof vi.fn> {
  const writeText = vi.fn<(text: string) => Promise<void>>();
  if (kind === "writes") writeText.mockResolvedValue(undefined);
  // Permission denied, or the document is not focused.
  if (kind === "refuses") writeText.mockRejectedValue(new Error("NotAllowedError"));
  // `navigator.clipboard` is undefined during SSR and on an insecure origin.
  vi.stubGlobal("navigator", kind === "absent" ? {} : { clipboard: { writeText } });
  return writeText;
}

/** Clicks `selector` and lets the write settle. */
async function click(selector: string): Promise<Found> {
  const control = container.querySelector(selector);
  if (control === null) throw new Error(`nothing matches ${selector}`);
  await act(async () => {
    control.dispatchEvent(new page.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
  return control;
}

/** The text a copy button's tooltip shows, which Carbon swaps for the feedback after a click. */
function tooltipText(button: Found): string {
  const id = button.getAttribute("aria-labelledby");
  const tooltip = id === null ? null : document.getElementById(id);
  return tooltip?.textContent ?? "";
}

describe("DiagnosticIdentifier's copy button", () => {
  const render = (): void => {
    act(() => {
      root.render(<DiagnosticIdentifier value={CORRELATION_ID} config={{ label: "correlation id", behaviour: { mode: "elided" } }} />);
    });
  };

  it("writes the whole id, not the elided one, and says Copied", async () => {
    const writeText = clipboard("writes");
    render();
    const button = await click('[data-cf="diagnostic-copy"]');
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CORRELATION_ID);
    expect(tooltipText(button)).toBe("Copied");
  });

  it.each(["refuses", "absent"] as const)("says Copy failed where the clipboard %s", async (kind) => {
    clipboard(kind);
    render();
    const button = await click('[data-cf="diagnostic-copy"]');
    expect(tooltipText(button)).toBe("Copy failed");
  });
});

describe("AgentDisclosure's audit copy link", () => {
  const render = (): void => {
    act(() => {
      root.render(<AgentDisclosure decision="Approved the request" reason="It met the declared conditions." correlationId={CORRELATION_ID} />);
    });
  };

  it("writes the whole id and says it was copied, then reads as a copy link again on blur", async () => {
    const writeText = clipboard("writes");
    render();
    const link = await click('[data-cf="agent-audit-copy"]');
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CORRELATION_ID);
    expect(link.textContent).toBe("Audit id copied");
    act(() => {
      link.dispatchEvent(new page.FocusEvent("focusout", { bubbles: true }));
    });
    expect(link.textContent).toBe("Copy audit id");
  });

  it.each(["refuses", "absent"] as const)("says Copy failed where the clipboard %s", async (kind) => {
    clipboard(kind);
    render();
    const link = await click('[data-cf="agent-audit-copy"]');
    expect(link.textContent).toBe("Copy failed");
  });
});
