/**
 * `BarList`: the caller's order kept, each value printed in the caller's
 * format, each bar the value's share of the largest (or `max`) and hidden
 * from a screen reader, a status item drawn in its tone, and the empty state
 * for a list with nothing in it.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BarList } from "../src/bar-list.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { ScreenState } from "../src/states.js";

const EMPTY = { of: "overdue invoices", firstStep: "An invoice past its due date counts here." };
const ITEMS = [
  { id: "b", label: "Kestrel Foods", value: 25_000, href: "#kestrel" },
  { id: "a", label: "Harbor Logistics", value: 100_000, meta: "6 invoices" },
  { id: "c", label: "Lumen Health", value: 0, tone: "error" as const },
];

const render = (props: Partial<Parameters<typeof BarList>[0]> = {}): string =>
  renderToStaticMarkup(<BarList label="Customers by overdue amount" items={ITEMS} empty={EMPTY} locale="en-GB" {...props} />);

describe("BarList", () => {
  it("keeps the caller's order and names the list", () => {
    const markup = render();
    expect(markup).toContain('aria-label="Customers by overdue amount"');
    const order = ["Kestrel Foods", "Harbor Logistics", "Lumen Health"].map((label) => markup.indexOf(label));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(markup).toContain('href="#kestrel"');
    expect(markup).toContain("6 invoices");
  });

  it("draws a target as one tick on every bar at the same share, and none without one", () => {
    const ticks = (markup: string): string[] => [...markup.matchAll(/data-cf="bar-list-target" x="([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(ticks(render({ max: 200_000, target: 150_000 }))).toEqual(["75%", "75%", "75%"]);
    expect(ticks(render())).toEqual([]);
  });

  it("prints each value in the caller's format", () => {
    const markup = render({ format: { style: "currency", currency: "USD", notation: "compact" } });
    expect(markup).toContain(">US$25k<");
    expect(markup).toContain(">US$100k<");
  });

  it("draws each bar as its share of the largest, or of max, hidden from a screen reader", () => {
    const widths = (markup: string): string[] =>
      [...markup.matchAll(/<rect class="as-ds-bar-list__fill[^"]*"[^>]*width="([^"]+)"/g)].map(([, width]) => width ?? "");
    expect(widths(render())).toEqual(["25%", "100%", "0%"]);
    expect(widths(render({ max: 200_000 }))).toEqual(["12.5%", "50%", "0%"]);
    expect(render()).toMatch(/<svg class="as-ds-bar-list__bar" aria-hidden="true"/);
  });

  it("draws a status item in its tone and the rest in the one hue", () => {
    const markup = render();
    expect(markup).toContain("as-ds-bar-list__fill--error");
    expect(markup.match(/as-ds-bar-list__fill--hue/g)).toHaveLength(2);
  });

  it("refuses a tone outside Carbon's support colours", () => {
    const items = [{ id: "x", label: "Kestrel Foods", value: 1, tone: "danger" as unknown as "error" }];
    expect(() => render({ items })).toThrow(DesignSystemRefusal);
  });

  it("is the empty state with nothing in it", () => {
    expect(render({ items: [] })).toBe(renderToStaticMarkup(<ScreenState state={{ kind: "empty", ...EMPTY }} />));
  });
});
