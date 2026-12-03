/**
 * `PageTemplate`: one filled button and at most two others, content as tabs
 * or children and never both, a default tab that names a tab, and a tab count
 * whose tag is a span inside the tab's button, as the app header's count is.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PAGE_SECONDARY_ACTIONS_MAX, PageTemplate, type PageTemplateProps } from "../src/page-template.js";
import { DesignSystemRefusal } from "../src/refusals.js";

const TABS: PageTemplateProps["tabs"] = [
  { label: "Overview", panel: <p>overview</p> },
  { label: "Overdue invoices", count: 24, countLabel: "overdue invoices", panel: <p>list</p> },
];
const render = (props: PageTemplateProps): string => renderToStaticMarkup(<PageTemplate {...props} />);

describe("what the page refuses", () => {
  it("refuses more secondary actions than the header holds", () => {
    const secondaryActions = Array.from({ length: PAGE_SECONDARY_ACTIONS_MAX + 1 }, (_, i) => ({ label: `Act ${String(i)}`, href: "/a" }));
    expect(() => render({ title: "Billing", tabs: TABS, secondaryActions })).toThrow(DesignSystemRefusal);
  });

  it("refuses both tabs and children, and neither", () => {
    expect(() => render({ title: "Billing", tabs: TABS, children: <p>x</p> })).toThrow(DesignSystemRefusal);
    expect(() => render({ title: "Billing" })).toThrow(DesignSystemRefusal);
    expect(() => render({ title: "Billing", tabs: [] })).toThrow(/no tabs/);
  });

  it("refuses a default tab that names no tab", () => {
    for (const defaultTab of [-1, 2, 0.5]) {
      expect(() => render({ title: "Billing", tabs: TABS, defaultTab })).toThrow(DesignSystemRefusal);
    }
    expect(() => render({ title: "Billing", tabs: TABS, defaultTab: 1 })).not.toThrow();
  });
});

describe("the tab count", () => {
  it("renders its tag as a span inside the tab's button, with what it counts for a screen reader", () => {
    const markup = render({ title: "Billing", tabs: TABS });
    const tab = /<button[^>]*role="tab"[^>]*>(.*?)<\/button>/g;
    const counted = [...markup.matchAll(tab)].map(([, inner]) => inner ?? "").find((inner) => inner.includes("24"));
    expect(counted).toBeDefined();
    expect(counted).not.toMatch(/<div[^>]*cds--tag/);
    expect(counted).toMatch(/<span[^>]*cds--tag[^>]*>.*24/);
    expect(counted).toContain('<span class="cds--visually-hidden"> overdue invoices</span>');
  });
});

describe("the filters", () => {
  it("sit under the title, inside the header, before the tabs", () => {
    const markup = render({ title: "Billing overview", filters: <div data-cf="filters" />, tabs: TABS });
    expect(markup.indexOf('data-cf="filters"')).toBeGreaterThan(markup.indexOf("Billing overview"));
    expect(markup.indexOf('data-cf="filters"')).toBeLessThan(markup.indexOf('role="tablist"'));
  });
});
