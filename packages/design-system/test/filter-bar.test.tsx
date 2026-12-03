/**
 * `FilterBar`: the controls in one labelled group, the count at its end, one
 * removable tag per applied filter and "Clear filters" after them, no row
 * under the controls when nothing is applied, and a refusal of applied
 * filters with no way to clear them.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FilterBar } from "../src/filter-bar.js";
import { DesignSystemRefusal } from "../src/refusals.js";

const noop = (): void => {};

describe("FilterBar", () => {
  it("is one group named for a screen reader, holding the page's controls and its count", () => {
    const markup = renderToStaticMarkup(
      <FilterBar label="Invoice filters" summary="412 invoices">
        <select aria-label="Period" />
      </FilterBar>,
    );
    expect(markup).toMatch(/role="group" aria-label="Invoice filters"/);
    expect(markup).toContain('aria-label="Period"');
    expect(markup).toContain("412 invoices");
  });

  it("folds the controls behind a Filters button that counts what is applied and names what it opens", () => {
    const markup = renderToStaticMarkup(
      <FilterBar label="Invoice filters" applied={[{ id: "region", label: "Region: EMEA", onRemove: noop }]} onClearAll={noop}>
        <select aria-label="Period" />
      </FilterBar>,
    );
    expect(markup).toContain("Filters (1)");
    expect(markup).toContain('aria-expanded="false"');
    const controls = /aria-controls="([^"]+)"/.exec(markup)?.[1];
    expect(controls).toBeDefined();
    expect(markup).toContain(`id="${String(controls)}"`);
    expect(markup.indexOf('aria-label="Period"')).toBeGreaterThan(markup.indexOf(`id="${String(controls)}"`));
  });

  it("draws no applied row when nothing is applied", () => {
    const markup = renderToStaticMarkup(<FilterBar label="Invoice filters">controls</FilterBar>);
    expect(markup).not.toContain('data-cf="applied-filters"');
    expect(markup).not.toContain("Clear filters");
  });

  it("reads each applied filter back as one removable tag, then Clear filters", () => {
    const markup = renderToStaticMarkup(
      <FilterBar
        label="Invoice filters"
        applied={[
          { id: "region", label: "Region: EMEA, Americas", onRemove: noop },
          { id: "status", label: "Status: Overdue", onRemove: noop },
        ]}
        onClearAll={noop}
      >
        controls
      </FilterBar>,
    );
    const applied = markup.slice(markup.indexOf('data-cf="applied-filters"'));
    expect(applied.indexOf("Region: EMEA, Americas")).toBeGreaterThan(-1);
    expect(applied.indexOf("Status: Overdue")).toBeGreaterThan(applied.indexOf("Region: EMEA, Americas"));
    expect(applied.indexOf("Clear filters")).toBeGreaterThan(applied.indexOf("Status: Overdue"));
    expect(applied).toContain('aria-label="Remove Region: EMEA, Americas"');
  });

  it("refuses applied filters with no way to clear them all", () => {
    expect(() =>
      renderToStaticMarkup(
        <FilterBar label="Invoice filters" applied={[{ id: "region", label: "Region: EMEA", onRemove: noop }]}>
          controls
        </FilterBar>,
      ),
    ).toThrow(DesignSystemRefusal);
  });
});
