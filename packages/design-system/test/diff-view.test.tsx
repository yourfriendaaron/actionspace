// @vitest-environment happy-dom
/**
 * `DiffView`: a summary line first, each changed line with a visible sign and
 * a spoken "Added:" or "Removed:", unchanged runs folded behind a button that
 * shows them and moves focus to the first, and every line a text node.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Window } from "happy-dom";

import { DiffView, DesignSystemRefusal } from "../src/index.js";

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
});

const summary = (): string => container.querySelector('[data-cf="diff-summary"]')?.textContent ?? "";

/** Each shown line as a screen reader reads it: the sign is hidden, the spoken prefix is not. */
const spokenLines = (): string[] =>
  [...container.querySelectorAll(".as-ds-diff__line")].map((line) =>
    [...line.childNodes]
      .filter((node) => (node as Element).getAttribute?.("aria-hidden") !== "true")
      .map((node) => node.textContent ?? "")
      .join(""),
  );

const signs = (): string[] =>
  [...container.querySelectorAll(".as-ds-diff__sign")].map((sign) => sign.textContent ?? "");

const buttons = () => [...container.querySelectorAll("button")];

/** Twelve numbered lines, `line 1` to `line 12`. */
const TWELVE = Array.from({ length: 12 }, (_, index) => `line ${String(index + 1)}`);

describe("the summary", () => {
  it("counts the lines added and removed", () => {
    render(<DiffView label="Event description" before={"a\nb\nc"} after={"a\nx\ny\nz"} />);
    expect(summary()).toBe("3 lines added, 2 removed");
  });

  it("names a single line in the singular", () => {
    render(<DiffView label="Event description" before={"a\nb"} after={"a\nc"} />);
    expect(summary()).toBe("1 line added, 1 removed");
  });

  it("names only what happened when lines were only added or only removed", () => {
    render(<DiffView label="Event description" before="a" after={"a\nb\nc"} />);
    expect(summary()).toBe("2 lines added");
    render(<DiffView label="Event description" before={"a\nb"} after="a" />);
    expect(summary()).toBe("1 line removed");
  });

  it("says No changes when the texts match", () => {
    render(<DiffView label="Event description" before="a" after="a" />);
    expect(summary()).toBe("No changes");
  });

  it("comes before the lines, under the label, which names the view", () => {
    render(<DiffView label="Event description" before="a" after="b" />);
    const view = container.querySelector('[data-cf="diff-view"]');
    const labelId = view?.getAttribute("aria-labelledby") ?? "";
    expect(view?.getAttribute("role")).toBe("group");
    expect(document.getElementById(labelId)?.textContent).toBe("Event description");
    const order = [...(view?.querySelectorAll('[data-cf="diff-summary"], .as-ds-diff__line') ?? [])];
    expect(order[0]?.getAttribute("data-cf")).toBe("diff-summary");
  });
});

describe("each line", () => {
  it("carries a visible sign and a spoken prefix, so colour is never the only signal", () => {
    render(<DiffView label="Event description" before={"keep\nold"} after={"keep\nnew"} />);
    expect(signs()).toEqual([" ", "-", "+"]);
    expect(spokenLines()).toEqual(["keep", "Removed: old", "Added: new"]);
  });

  it("renders its text as text, never as HTML", () => {
    render(<DiffView label="Event description" before="plain" after={'<img src="x" onerror="steal()">'} />);
    expect(container.querySelector("img")).toBeNull();
    expect(spokenLines()).toContain('Added: <img src="x" onerror="steal()">');
  });
});

describe("folding unchanged lines", () => {
  it("keeps three lines beside a change and folds the rest of a long run", () => {
    const after = [...TWELVE.slice(0, 11), "line 12 changed"];
    render(<DiffView label="Notes" before={TWELVE.join("\n")} after={after.join("\n")} />);
    expect(spokenLines()).toEqual(["line 9", "line 10", "line 11", "Removed: line 12", "Added: line 12 changed"]);
    expect(buttons().map((button) => button.textContent)).toEqual(["Show 8 unchanged lines"]);
  });

  it("keeps context on both sides of a run between two changes", () => {
    const after = ["line 1 changed", ...TWELVE.slice(1, 11), "line 12 changed"];
    render(<DiffView label="Notes" before={TWELVE.join("\n")} after={after.join("\n")} context={2} />);
    expect(spokenLines()).toEqual([
      "Removed: line 1",
      "Added: line 1 changed",
      "line 2",
      "line 3",
      "line 10",
      "line 11",
      "Removed: line 12",
      "Added: line 12 changed",
    ]);
    expect(buttons().map((button) => button.textContent)).toEqual(["Show 6 unchanged lines"]);
  });

  it("does not fold a run no longer than twice the context", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g"];
    const after = ["x", "b", "c", "d", "e", "f", "y"];
    render(<DiffView label="Notes" before={before.join("\n")} after={after.join("\n")} />);
    expect(buttons()).toHaveLength(0);
    expect(spokenLines()).toHaveLength(9);
  });

  it("shows the folded lines on a press and moves focus to the first of them", () => {
    const after = [...TWELVE.slice(0, 11), "line 12 changed"];
    render(<DiffView label="Notes" before={TWELVE.join("\n")} after={after.join("\n")} />);
    act(() => {
      buttons()[0]?.click();
    });
    expect(buttons()).toHaveLength(0);
    expect(spokenLines().slice(0, 11)).toEqual(TWELVE.slice(0, 11));
    expect(document.activeElement?.textContent).toBe(" line 1");
  });

  it("folds every line of an unchanged text", () => {
    render(<DiffView label="Notes" before={TWELVE.join("\n")} after={TWELVE.join("\n")} />);
    expect(spokenLines()).toEqual([]);
    expect(buttons().map((button) => button.textContent)).toEqual(["Show 12 unchanged lines"]);
  });
});

describe("refusals", () => {
  it("refuses an empty label", () => {
    expect(() => renderToStaticMarkup(<DiffView label=" " before="a" after="b" />)).toThrow(DesignSystemRefusal);
  });

  it("refuses a context that is not a whole number of lines", () => {
    expect(() => renderToStaticMarkup(<DiffView label="Notes" before="a" after="b" context={-1} />)).toThrow(
      DesignSystemRefusal,
    );
    expect(() => renderToStaticMarkup(<DiffView label="Notes" before="a" after="b" context={1.5} />)).toThrow(
      DesignSystemRefusal,
    );
  });
});
