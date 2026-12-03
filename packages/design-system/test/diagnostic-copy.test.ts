/**
 * `diagnostic-copy.ts`, the copy behaviour of a `DiagnosticIdentifier` on a
 * page React never hydrates (`DSN-07`). The environment is node with no DOM,
 * so the document, the button and Carbon's tooltip are structural fakes with
 * the members the module reads.
 */

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyFromButton,
  DIAGNOSTIC_COPY_FEEDBACK_MS,
  DIAGNOSTIC_COPY_SELECTOR,
  DIAGNOSTIC_COPY_WORDS,
  wireDiagnosticCopy,
} from "../src/diagnostic-copy.js";
import { COPY_FEEDBACK } from "../src/diagnostic-identifier.js";

const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";
const LABEL = "Copy correlation id";

class FakeClasses {
  readonly names = new Set<string>();
  add(...names: string[]): void {
    for (const name of names) this.names.add(name);
  }
  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name);
  }
}

/** Carbon's server-rendered copy button: the button, its tooltip and the tooltip's container. */
function fakePage(value: string | null = CORRELATION_ID) {
  const content = { textContent: LABEL };
  const tooltip = {
    textContent: LABEL,
    querySelector: (selector: string) => (selector === ".cds--popover-content" ? content : null),
  };
  const container = { classList: new FakeClasses() };
  const attributes: Record<string, string | null> = {
    "data-cf": "diagnostic-copy",
    "data-cf-value": value,
    "aria-labelledby": "tooltip-1",
  };
  const button = {
    classList: new FakeClasses(),
    getAttribute: (name: string) => attributes[name] ?? null,
    closest: (selector: string) => (selector === ".cds--popover-container" ? container : null),
  };
  const listeners: ((event: { target: unknown }) => void)[] = [];
  const doc = {
    getElementById: (id: string) => (id === "tooltip-1" ? tooltip : null),
    addEventListener: (type: string, listener: (event: { target: unknown }) => void) => {
      if (type === "click") listeners.push(listener);
    },
  };
  return {
    content,
    container,
    button,
    listeners,
    doc,
    element: button,
  };
}

function stubClipboard(write: () => Promise<void>) {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementation(write);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  return writeText;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a click copies the whole id from the server markup", () => {
  it("writes the button's data-cf-value and says Copied in Carbon's tooltip", async () => {
    const page = fakePage();
    const writeText = stubClipboard(async () => undefined);
    await copyFromButton(page.doc, page.element);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CORRELATION_ID);
    expect(page.content.textContent).toBe("Copied");
    expect(page.container.classList.names.has("cds--popover--open")).toBe(true);
  });

  it("says Copy failed when the browser refuses the write, never Copied", async () => {
    const page = fakePage();
    stubClipboard(async () => {
      throw new Error("NotAllowedError");
    });
    await copyFromButton(page.doc, page.element);
    expect(page.content.textContent).toBe("Copy failed");
  });

  it("says Copy failed where there is no clipboard", async () => {
    const page = fakePage();
    vi.stubGlobal("navigator", {});
    await copyFromButton(page.doc, page.element);
    expect(page.content.textContent).toBe("Copy failed");
  });

  it("puts the label back once the feedback has shown", async () => {
    const page = fakePage();
    stubClipboard(async () => undefined);
    await copyFromButton(page.doc, page.element);
    vi.advanceTimersByTime(DIAGNOSTIC_COPY_FEEDBACK_MS);
    expect(page.content.textContent).toBe(LABEL);
    expect(page.container.classList.names.size).toBe(0);
    expect(page.button.classList.names.size).toBe(0);
  });

  it("writes nothing for a button without the whole id", async () => {
    const page = fakePage(null);
    const writeText = stubClipboard(async () => undefined);
    await copyFromButton(page.doc, page.element);
    expect(writeText).not.toHaveBeenCalled();
    expect(page.content.textContent).toBe(LABEL);
  });

  it("uses the React control's words", () => {
    expect(DIAGNOSTIC_COPY_WORDS).toEqual({ copied: COPY_FEEDBACK.copied, failed: COPY_FEEDBACK.failed });
  });
});

describe("the document is wired once, for buttons present and added later", () => {
  it("copies from the button a click lands in, found by the server markup's selector", async () => {
    const page = fakePage();
    const writeText = stubClipboard(async () => undefined);
    wireDiagnosticCopy(page.doc);
    wireDiagnosticCopy(page.doc);
    expect(page.listeners).toHaveLength(1);
    const icon = { closest: (selector: string) => (selector === DIAGNOSTIC_COPY_SELECTOR ? page.button : null) };
    page.listeners[0]?.({ target: icon });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(CORRELATION_ID));
  });

  it("ignores a click outside any copy button", () => {
    const page = fakePage();
    const writeText = stubClipboard(async () => undefined);
    wireDiagnosticCopy(page.doc);
    page.listeners[0]?.({ target: { closest: () => null } });
    page.listeners[0]?.({ target: null });
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("the module ships as a same-origin script a page loads alone", () => {
  it("imports nothing, so the one file is the whole behaviour", () => {
    const source = readFileSync(new URL("../src/diagnostic-copy.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  it("is the package's diagnostic-copy export, kept as a side effect", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, { default: string }>;
      sideEffects: string[];
    };
    expect(manifest.exports["./diagnostic-copy"]?.default).toBe("./dist/diagnostic-copy.js");
    expect(manifest.sideEffects).toContain("./dist/diagnostic-copy.js");
  });
});
