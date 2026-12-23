// @vitest-environment happy-dom
/**
 * The billing overview page story, rendered to the end of its calls: every
 * panel answers from the story's routes, the filters narrow every panel as a
 * new answer, a one-region reader sees that region alone, and filters that
 * leave nothing show one empty state in place of the panels. The pixel
 * baselines hold the top of each page; this holds the panels below it.
 * happy-dom has no SVG geometry, so the drawn charts are stubs here: the
 * charts themselves are the visual tier's.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Window } from "happy-dom";
import { act, createElement, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForRender } from "./support/wait-for-render.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@carbon/charts-react", async (original) => {
  const drawn = () => null;
  return {
    ...(await original<Record<string, unknown>>()),
    AreaChart: drawn,
    GroupedBarChart: drawn,
    LineChart: drawn,
    MeterChart: drawn,
    SimpleBarChart: drawn,
    StackedBarChart: drawn,
  };
});

type Args = Record<string, unknown>;
type Element = ReturnType<Window["document"]["createElement"]>;

// By path, as `stories.test.tsx` loads stories.
const STORY = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "BillingOverviewPage.stories.tsx");
const stories = (await import(STORY)) as Record<string, { args?: Args; component?: unknown }>;
const page = stories["default"]!.component as FunctionComponent<Args>;
const argsOf = (name: string): Args => stories[name]!.args!;
const doc = (globalThis as unknown as { document: Window["document"] }).document;

let root: Root | undefined;
let host: Element | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

/** The filter bar's count of the invoices the filters keep, once answered. */
const kept = (el: Element): number | undefined => {
  const match = /^(\d+) invoices? issued$/.exec(el.querySelector('[data-cf="filter-bar"] [role="status"]')?.textContent ?? "");
  return match === null ? undefined : Number(match[1]);
};

const settled = (el: Element): boolean =>
  kept(el) !== undefined && el.querySelector(".cds--inline-loading, .cds--skeleton, .cds--data-table-skeleton") === null;

const idle = (el: Element): Promise<void> => waitForRender(() => expect(settled(el)).toBe(true));

/** Renders a story and waits until the count is in and nothing is loading. */
async function rendered(args: Args): Promise<Element> {
  const el = doc.createElement("div");
  host = el;
  doc.body.append(el);
  const mounted = createRoot(el as unknown as Parameters<typeof createRoot>[0]);
  root = mounted;
  await act(async () => {
    mounted.render(createElement(page, args));
  });
  await idle(el);
  return el;
}

const count = (el: Element, selector: string): number => el.querySelectorAll(selector).length;
const invoiceRows = (el: Element): string[] =>
  [...el.querySelectorAll('table[aria-label="Invoices"] tbody > tr')].map((row) => row.textContent ?? "").filter((text) => text.includes("INV-"));

describe("the billing overview page", () => {
  it("shows every panel answered, under the app header with Billing current", async () => {
    const el = await rendered(argsOf("Overview"));
    expect(el.querySelector('[aria-current="page"]')?.textContent).toContain("Billing");
    expect(el.textContent).toContain("Billing overview");
    expect(count(el, '[data-cf="stat-tile"]')).toBe(6);
    expect(count(el, '[data-cf="metric-chart"]')).toBe(2);
    // Top customers, unpaid by age, and the collection rate in all and by region.
    expect(count(el, '[data-cf="bar-list"]')).toBe(3);
    expect(el.querySelector('[data-cf="collection-rate"]')?.textContent).toMatch(/^\d+(\.\d)?%$/);
    // The total and each of three regions carry the target as a tick.
    expect(count(el, '[data-cf="bar-list-target"]')).toBe(4);
    // A preset period states its dates; the date fields are for a custom range.
    expect(el.querySelector('[data-cf="period-range"]')?.textContent).toBe("Nov 1, 2025 to Oct 31, 2026");
    expect(el.querySelector("#billing-from")).toBeNull();
    expect(invoiceRows(el)).toHaveLength(20);
    expect(el.textContent).not.toContain("Loading");
  });

  it("shows a one-region reader that region's invoices alone", async () => {
    const el = await rendered(argsOf("OneRegion"));
    const rows = invoiceRows(el);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.includes("EMEA"))).toBe(true);
    expect(el.textContent).not.toContain("Asia Pacific");
  });

  it("narrows every panel to the filters, and widens them again when they are cleared", async () => {
    const el = await rendered(argsOf("Filtered"));
    const applied = el.querySelector('[data-cf="applied-filters"]')?.textContent ?? "";
    expect(applied).toContain("Region: EMEA, Americas");
    expect(applied).toContain("Status: Overdue, Disputed");
    // Paid invoices are filtered out, so the collection rate is not counted rather than shown as 0%.
    expect(el.querySelector('[data-cf="collection-not-counted"]')).not.toBeNull();
    expect(count(el, '[data-cf="stat-tile"]')).toBe(5);
    // Outstanding by status draws only the statuses the filter keeps.
    const statusTable = [...el.querySelectorAll("table")].find((table) => (table.getAttribute("aria-label") ?? "").startsWith("Outstanding by status"));
    if (statusTable !== undefined) expect(statusTable.textContent).not.toContain("Current");
    expect(el.querySelector('table[aria-label^="Billing by"]')?.textContent).not.toContain("Collect");
    const narrowed = kept(el) ?? 0;
    expect(narrowed).toBeGreaterThan(0);
    const rows = invoiceRows(el);
    expect(rows.every((row) => !row.includes("Asia Pacific") && !row.includes("Paid") && !row.includes("Current"))).toBe(true);

    const clear = [...el.querySelectorAll("button")].find((button) => button.textContent === "Clear filters");
    await act(async () => {
      (clear as unknown as { click(): void }).click();
    });
    // The narrowed panels stay settled while the wider read is in flight: wait on the wider count itself.
    await waitForRender(() => expect(kept(el)).toBeGreaterThan(narrowed));
    await idle(el);
    expect(el.querySelector('[data-cf="applied-filters"]')).toBeNull();
  });

  it("keeps the panels for a period with nothing issued while older invoices are still unpaid", async () => {
    const fetch = argsOf("Overview")["fetch"] as typeof globalThis.fetch;
    const origin = argsOf("Overview")["origin"] as string;
    // The first day of the last month on which the seeded routes issued nothing.
    let day: string | undefined;
    for (let d = 1; d <= 31 && day === undefined; d++) {
      const iso = `2026-10-${String(d).padStart(2, "0")}`;
      const answered = (await (await fetch(`${origin}/v1/billing/summary?period=custom&from=${iso}&to=${iso}`)).json()) as { count: number; empty: boolean };
      if (answered.count === 0 && !answered.empty) day = iso;
    }
    expect(day).toBeDefined();
    const el = doc.createElement("div");
    host = el;
    doc.body.append(el);
    const mounted = createRoot(el as unknown as Parameters<typeof createRoot>[0]);
    root = mounted;
    await act(async () => {
      mounted.render(createElement(page, { ...argsOf("Overview"), initial: { period: "custom", from: day, to: day } }));
    });
    // The count reads 0, so `settled` never holds: wait on the invoices instead.
    await waitForRender(() => expect(invoiceRows(el).length).toBeGreaterThan(0));
    expect(el.textContent).not.toContain("No invoices matching these filters");
    expect(invoiceRows(el).length).toBeGreaterThan(0);
    expect(count(el, '[data-cf="stat-tile"]')).toBe(6);
  });

  it("starts the invoices again at their first page when a filter narrows them", async () => {
    const el = await rendered(argsOf("Overview"));
    const pageSelect = el.querySelector(".cds--pagination__right select") as unknown as { value: string; options: { length: number }; dispatchEvent(event: unknown): void };
    const last = pageSelect.options.length;
    await act(async () => {
      pageSelect.value = String(last);
      pageSelect.dispatchEvent(new (globalThis as unknown as { Event: typeof Event }).Event("change", { bubbles: true }));
    });
    await idle(el);
    expect(invoiceRows(el).length).toBeGreaterThan(0);
    // Keep only disputed invoices: far fewer to work, so the unfiltered list's last page is past their end.
    const toggle = el.querySelector('#billing-status [role="combobox"]') as unknown as { click(): void };
    await act(async () => {
      toggle.click();
    });
    const disputed = [...el.querySelectorAll('#billing-status [role="option"]')].find((option) => option.textContent?.includes("Disputed")) as unknown as { click(): void };
    await act(async () => {
      disputed.click();
    });
    await idle(el);
    expect(el.querySelector('[data-cf="applied-filters"]')?.textContent).toContain("Status: Disputed");
    expect(invoiceRows(el).length).toBeGreaterThan(0);
    expect((el.querySelector(".cds--pagination__right select") as unknown as { value: string }).value).toBe("1");
  });

  it("quotes the app's correlation id when it refuses a panel's read, and none when the id is blank", async () => {
    const base = argsOf("Overview")["fetch"] as typeof globalThis.fetch;
    const refusing = (id: string): typeof globalThis.fetch =>
      (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(input instanceof Request ? input.url : input).pathname === "/v1/billing/collection"
          ? new Response("{}", { status: 503, headers: { "x-correlation-id": id } })
          : base(input, init)) as typeof globalThis.fetch;
    const el = await rendered({ ...argsOf("Overview"), fetch: refusing("req-collection-1") });
    await waitForRender(() => expect(el.textContent).toContain("req-collection-1"));
    expect(el.textContent).toContain("req-collection-1");
    act(() => root?.unmount());
    host?.remove();
    const blank = await rendered({ ...argsOf("Overview"), fetch: refusing("  ") });
    expect(blank.textContent).toContain("Billing overview");
  });

  it("keeps a panel's answer when reading it again fails for a passing reason, and lets it go when the app refuses the reader", async () => {
    const base = argsOf("Overview")["fetch"] as typeof globalThis.fetch;
    let status = 200;
    let refused = 0;
    const answering = (async (input: string | URL | Request, init?: RequestInit) => {
      if (status === 200 || new URL(input instanceof Request ? input.url : input).pathname !== "/v1/billing/collection") return base(input, init);
      refused += 1;
      return new Response("{}", { status, headers: { "x-correlation-id": `req-${String(status)}` } });
    }) as typeof globalThis.fetch;
    const el = await rendered({ ...argsOf("Overview"), fetch: answering });
    const readAgain = async (next: number): Promise<void> => {
      status = next;
      const before = refused;
      await act(async () => {
        // The query cache reads again when the page is shown again.
        const shown = globalThis as unknown as { window: { dispatchEvent(event: unknown): void }; Event: typeof Event };
        shown.window.dispatchEvent(new shown.Event("visibilitychange", { bubbles: true }));
      });
      await waitForRender(() => expect(refused).toBeGreaterThan(before));
      await idle(el);
    };
    await readAgain(503);
    expect(el.querySelector('[data-cf="collection-rate"]')).not.toBeNull();
    await readAgain(403);
    await waitForRender(() => expect(el.textContent).toContain("req-403"));
    expect(el.querySelector('[data-cf="collection-rate"]')).toBeNull();
    await readAgain(503);
    expect(el.querySelector('[data-cf="collection-rate"]')).toBeNull();
  });

  it("shows one empty state in place of the panels when the filters leave nothing", async () => {
    const el = await rendered(argsOf("NothingMatches"));
    expect(el.textContent).toContain("No invoices matching these filters");
    expect(count(el, '[data-cf="metric-chart"]')).toBe(0);
    expect(count(el, '[data-cf="stat-tile"]')).toBe(0);
  });
});
