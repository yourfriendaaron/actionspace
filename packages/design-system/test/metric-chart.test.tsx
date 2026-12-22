/**
 * `MetricChart`: the table view carries the chart's numbers, row for row; a
 * dimension value reaches the page only through its label (`DSN-07`); and the
 * states (`DSN-09`) render the same whichever view was asked for.
 */

import type { MetricResult } from "@yourfriendaaron/capability";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MetricChart, axisTick, fittingTicks, metricChartData, monthTicks, tickWriter, toneScale, wholeTicks, type MetricChartProps } from "../src/metric-chart.js";
import { formatBucket, formatMetricValue, metricRows } from "../src/metric-rows.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { ScreenState } from "../src/states.js";
import { ZoneProvider } from "../src/zone.js";

const EMPTY = { of: "overdue invoices", firstStep: "An unpaid invoice past its due date counts here." };
const REGIONS: Record<string, string> = { emea: "EMEA", amer: "Americas" };
const DIMENSION = {
  name: "Region",
  label: (value: string | null): string => (value === null ? "No region" : (REGIONS[value] ?? "Other region")),
};

const BY_REGION: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: {
    text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
    owner: "Finance operations",
    version: 1,
  },
  as_of: "2026-05-08T18:54:00.000Z",
  visibility: "asker",
  value: 1290.5,
  previous: 1000,
  series: [
    { bucket: "2026-04-01", dimension: "emea", value: 1200.25 },
    { bucket: "2026-04-01", dimension: "amer", value: 15 },
    { bucket: "2026-04-01", dimension: null, value: 2 },
    { bucket: "2026-07-01", dimension: "emea", value: null },
    { bucket: "2026-07-01", dimension: "amer", value: 73.25 },
  ],
};

/** Inside the user's zone, as an app renders it; a `timeZone` prop overrides it. */
const render = (props: MetricChartProps): string =>
  renderToStaticMarkup(
    <ZoneProvider timeZone="UTC">
      <MetricChart {...props} />
    </ZoneProvider>,
  );

/** Each table row's cells, in order, as the reader reads them. */
function tableCells(markup: string): string[][] {
  return [...markup.matchAll(/<tr[^>]*data-cf="metric-row"[^>]*>(.*?)<\/tr>/g)].map(([, row]) =>
    [...(row ?? "").matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell ?? ""),
  );
}

describe("the table view", () => {
  const props = { kind: "bar", grain: "quarter", empty: EMPTY, dimension: DIMENSION, locale: "en-GB" } as const;
  const markup = render({ ...props, result: BY_REGION, view: "table" });

  it("carries the chart's numbers: one row per datum the chart draws, the same value in each", () => {
    const rows = metricRows("MetricChart", BY_REGION, "quarter", DIMENSION, "en-GB");
    const drawn = metricChartData(BY_REGION, rows);
    const cells = tableCells(markup);

    expect(cells).toHaveLength(drawn.length);
    drawn.forEach((datum, index) => {
      expect(cells[index]).toEqual([
        datum.key,
        datum.group,
        formatMetricValue(datum.value, "en-GB"),
      ]);
    });
  });

  it("numbers a label two values share, so neither view reads two groups as one", () => {
    const shared: MetricResult = {
      ...BY_REGION,
      series: [
        { bucket: "2026-04-01", dimension: "apac", value: 5 },
        { bucket: "2026-04-01", dimension: "latam", value: 7 },
        { bucket: "2026-07-01", dimension: "latam", value: 9 },
      ],
    };
    const rows = metricRows("MetricChart", shared, "quarter", DIMENSION, "en-GB");
    expect(metricChartData(shared, rows)).toEqual([
      { group: "Other region", key: "Q2 2026", value: 5 },
      { group: "Other region (2)", key: "Q2 2026", value: 7 },
      { group: "Other region (2)", key: "Q3 2026", value: 9 },
    ]);
    const toned = { ...DIMENSION, tone: (value: string | null) => (value === "apac" ? "error" : "success") } as const;
    expect(toneScale(shared, toned)).toEqual({
      "Other region": "var(--cds-support-error)",
      "Other region (2)": "var(--cds-support-success)",
    });
  });

  it("is the metric's own series, untouched: every bucket and value in the metric's order", () => {
    const cells = tableCells(markup);
    BY_REGION.series.forEach((row, index) => {
      expect(cells[index]?.[0]).toBe(formatBucket(row.bucket, "quarter", "en-GB"));
      expect(cells[index]?.[2]).toBe(formatMetricValue(row.value, "en-GB"));
    });
    expect(cells.map((row) => row[2])).toEqual(["1,200.25", "15", "2", "No value", "73.25"]);
  });

  it("names the dimension and its values by their labels, never the raw value (DSN-07)", () => {
    expect(markup).toContain("Region");
    expect(markup).toContain("No region");
    expect(markup).not.toMatch(/>emea<|>amer</);
  });
});

describe("the chart view", () => {
  it("starts on the chart, with the switch to the table beside it", () => {
    const markup = render({ kind: "line", grain: "quarter", empty: EMPTY, dimension: DIMENSION, result: BY_REGION });
    expect(markup).toContain('data-view="chart"');
    expect(markup).toContain(">Table<");
    expect(tableCells(markup)).toEqual([]);
  });

  it("refuses a series cut by a dimension with no labels for it, rather than print the raw value", () => {
    expect(() => render({ kind: "line", grain: "quarter", empty: EMPTY, result: BY_REGION })).toThrow(DesignSystemRefusal);
  });

  it("refuses a kind it does not draw", () => {
    expect(() =>
      render({ kind: "pie" as "line", grain: "quarter", empty: EMPTY, dimension: DIMENSION, result: BY_REGION }),
    ).toThrow(DesignSystemRefusal);
  });
});

describe("the states (DSN-09)", () => {
  const states = [
    { kind: "loading" },
    { kind: "error", correlationId: "cor_01HQX9K3M2N4P5R6S7T8V9W0X1" },
    { kind: "denied", detail: "Ask an administrator for access." },
  ] as const;

  for (const state of states) {
    it(`renders ${state.kind} as ScreenState, the same in either view`, () => {
      const expected = renderToStaticMarkup(<ScreenState state={state} />);
      for (const view of ["chart", "table"] as const) {
        expect(render({ kind: "line", grain: "month", empty: EMPTY, state, view })).toBe(expected);
      }
    });
  }

  it("renders a series with no value in it as the empty state, in the caller's words", () => {
    const expected = renderToStaticMarkup(<ScreenState state={{ kind: "empty", ...EMPTY }} />);
    for (const series of [[], [{ bucket: "2026-07-01", value: null }]]) {
      for (const view of ["chart", "table"] as const) {
        expect(render({ kind: "bar", grain: "month", empty: EMPTY, result: { ...BY_REGION, series }, view })).toBe(expected);
      }
    }
  });
});

describe("bucket labels", () => {
  it("names a bucket by its local start date at every grain, never shifted by the reader's zone", () => {
    expect(formatBucket("2026-07-01", "day", "en-GB")).toBe("1 Jul 2026");
    expect(formatBucket("2026-10-26", "week", "en-GB")).toBe("Week of 26 Oct 2026");
    expect(formatBucket("2026-10-01", "month", "en-GB")).toBe("Oct 2026");
    expect(formatBucket("2026-10-01", "quarter", "en-GB")).toBe("Q4 2026");
  });

  it("builds no formatter per bucket once its locale and grain have one", () => {
    formatBucket("2026-07-01", "day", "en-GB");
    const built = vi.spyOn(Intl, "DateTimeFormat");
    try {
      expect(formatBucket("2026-07-02", "day", "en-GB")).toBe("2 Jul 2026");
      expect(formatBucket("2026-07-06", "week", "en-GB")).toBe("Week of 6 Jul 2026");
      expect(built).not.toHaveBeenCalled();
    } finally {
      built.mockRestore();
    }
  });
});

describe("what this counts", () => {
  const TOGGLETIP = /<div class="cds--toggletip-content">(.*?)<\/div>/;
  const lines = (markup: string): string[] =>
    [...(TOGGLETIP.exec(markup)?.[1] ?? "").matchAll(/<p>(.*?)<\/p>/g)].map(([, line]) => line ?? "");
  const props = { kind: "line", grain: "quarter", empty: EMPTY, dimension: DIMENSION, locale: "en-GB" } as const;

  it("is a toggletip on the label, holding the definition, owner, visibility and as-of in the reader's zone", () => {
    for (const view of ["chart", "table"] as const) {
      const markup = render({ ...props, view, result: BY_REGION, timeZone: "Asia/Dubai" });
      expect(markup).toMatch(/<p class="cds--type-heading-compact-02">Overdue invoices<\/p><span data-cf="metric-provenance"/);
      expect(markup).toContain('aria-label="What this counts"');
      expect(lines(markup)).toEqual([
        "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
        "Owned by Finance operations, version 1",
        "Counts the invoices you can see",
        "As of 8 May 2026, 22:54",
      ]);
    }
    expect(lines(render({ ...props, result: { ...BY_REGION, visibility: "all" }, timeZone: "UTC" }))[2]).toBe("Counts all invoices");
  });

  it("is the only place the chart or table says when its numbers were true (DSN-15)", () => {
    const outside = render({ ...props, view: "table", result: BY_REGION, timeZone: "Asia/Dubai" })
      .replace(TOGGLETIP, "")
      .replace(/<[^>]*>/g, " ");
    expect(outside).not.toMatch(/As of|22:54|updated|refreshed|synced/i);
  });
});

describe("a monthly axis's ticks", () => {
  it("read the short month, with the year on the first month and on January", () => {
    const series = ["2025-11-01", "2025-12-01", "2026-01-01", "2026-02-01"].map((bucket) => ({ bucket, value: 1 }));
    const ticks = monthTicks({ id: "m", label: "M", unit: "", better: "up", value: 1, previous: null, series } as unknown as MetricResult, "en-US");
    expect([...ticks.values()]).toEqual(["Nov 2025", "Dec", "Jan 2026", "Feb"]);
    expect(ticks.get("Dec 2025")).toBe("Dec");
  });
});

describe("a long series's bottom axis", () => {
  const days = Array.from({ length: 60 }, (_, index) =>
    formatBucket(new Date(Date.UTC(2026, 6, 1 + index)).toISOString().slice(0, 10), "day", "en-GB"),
  );
  const labelsOf = (shown: readonly string[]): string[] => shown.map(axisTick);
  const every = (step: number): string[] => days.filter((_, index) => index % step === 0);

  it("labels a 60-day series each week on a wide plot and each fortnight on a narrow one, not every day crowded together", () => {
    expect(fittingTicks(days, "day", 1000, labelsOf)).toEqual(every(7));
    expect(fittingTicks(days, "day", 400, labelsOf)).toEqual(every(14));
  });

  it("labels every bucket where they fit, and keeps the first on a plot too narrow for two", () => {
    expect(fittingTicks(days.slice(0, 8), "day", 1000, labelsOf)).toEqual(days.slice(0, 8));
    expect(fittingTicks(days, "day", 40, labelsOf)).toEqual(days.slice(0, 1));
  });

  it("names each year a thinned monthly axis crosses", () => {
    const series = Array.from({ length: 24 }, (_, index) => ({
      bucket: new Date(Date.UTC(2025, 10 + index, 1)).toISOString().slice(0, 10),
      value: 1,
    }));
    const result = { id: "m", label: "M", unit: "", better: "up", value: 1, previous: null, series } as unknown as MetricResult;
    const months = [...monthTicks(result, "en-US").keys()];
    const shown = fittingTicks(months, "month", 300, (kept) => kept.map((key) => monthTicks(result, "en-US", kept).get(key) ?? key));
    expect(shown).toEqual(months.filter((_, index) => index % 6 === 0));
    expect([...monthTicks(result, "en-US", shown).values()]).toEqual(["Nov 2025", "May 2026", "Nov", "May 2027"]);
  });
});

describe("the left axis's ticks", () => {
  it("are whole numbers from zero, never a half", () => {
    expect(wholeTicks([1, 2, 3])).toEqual([0, 1, 2, 3]);
    expect(wholeTicks([12, 31, null])).toEqual([0, 10, 20, 30]);
    expect(wholeTicks([null])).toEqual([0]);
    expect(wholeTicks([-4, 6])).toEqual([-4, -2, 0, 2, 4, 6]);
    // Zero is never the "-0" a number format prints.
    expect(wholeTicks([-1, 9])).toEqual([0, 2, 4, 6, 8]);
  });

  it("are tenths or finer where the whole range is under one, as a rate's is", () => {
    expect(wholeTicks([0.12, 0.42])).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
    expect(wholeTicks([-0.3, 0.1])).toEqual([-0.3, -0.2, -0.1, 0, 0.1]);
    expect(wholeTicks([0.004])).toEqual([0, 0.001, 0.002, 0.003, 0.004]);
  });
});

describe("the left axis's labels", () => {
  const labels = (values: number[], format?: Intl.NumberFormatOptions): string[] => {
    const ticks = wholeTicks(values);
    return ticks.map(tickWriter(ticks, "en-US", format));
  };

  // Catches ticks finer than the format prints, each rounded to its neighbour's label: 0, 0.01, 0.01, 0.02, 0.02.
  it("take the digits that tell each tick from the next, where the caller names none", () => {
    expect(labels([0.02])).toEqual(["0", "0.005", "0.01", "0.015", "0.02"]);
    expect(labels([0.004], { style: "percent" })).toEqual(["0%", "0.1%", "0.2%", "0.3%", "0.4%"]);
    expect(labels([0.42])).toEqual(["0", "0.1", "0.2", "0.3", "0.4"]);
    expect(labels([31])).toEqual(["0", "10", "20", "30"]);
  });

  it("keep the digits the caller names", () => {
    expect(labels([0.42], { style: "percent", maximumFractionDigits: 0 })).toEqual(["0%", "10%", "20%", "30%", "40%"]);
    expect(labels([0.004], { maximumFractionDigits: 3 })).toEqual(["0", "0.001", "0.002", "0.003", "0.004"]);
  });
});

describe("the view switch", () => {
  const props = { grain: "quarter", empty: EMPTY, dimension: DIMENSION, locale: "en-GB", result: BY_REGION } as const;
  const switches = (markup: string): string[] =>
    [...markup.matchAll(/<button[^>]*role="tab"[^>]*>.*?<span[^>]*>(.*?)<\/span>/g)].map(([, text]) => text ?? "");

  it("offers the chart and the table with one kind", () => {
    expect(switches(render({ ...props, kind: "line" }))).toEqual(["Chart", "Table"]);
  });

  it("offers each kind by name, then the table, and starts on the kind given", () => {
    const markup = render({ ...props, kind: "stacked", kinds: ["bar", "stacked", "area"] });
    expect(switches(markup)).toEqual(["Bars", "Stacked", "Area", "Table"]);
    expect(markup).toContain('data-kind="stacked"');
  });

  it("refuses a kind that is not among the kinds offered, or one offered twice", () => {
    expect(() => render({ ...props, kind: "line", kinds: ["bar", "area"] })).toThrow(DesignSystemRefusal);
    expect(() => render({ ...props, kind: "bar", kinds: ["bar", "bar"] })).toThrow(DesignSystemRefusal);
  });
});

describe("colour and format", () => {
  it("colours a status dimension's groups by their tone, and leaves any other dimension to the palette", () => {
    const tone = (value: string | null): "error" | "success" => (value === "emea" ? "error" : "success");
    expect(toneScale(BY_REGION, { ...DIMENSION, tone })).toEqual({
      EMEA: "var(--cds-support-error)",
      Americas: "var(--cds-support-success)",
      "No region": "var(--cds-support-success)",
    });
    expect(toneScale(BY_REGION, DIMENSION)).toBeUndefined();
  });

  it("refuses a status tone outside Carbon's support colours", () => {
    const tone = (): "error" => "danger" as unknown as "error";
    expect(() => toneScale(BY_REGION, { ...DIMENSION, tone })).toThrow(DesignSystemRefusal);
  });

  it("prints the table's values in the caller's format", () => {
    const markup = render({
      kind: "bar",
      grain: "quarter",
      empty: EMPTY,
      dimension: DIMENSION,
      locale: "en-GB",
      result: BY_REGION,
      view: "table",
      format: { style: "currency", currency: "USD", notation: "compact" },
    });
    expect(tableCells(markup)[0]?.[2]).toBe("US$1.2k");
  });
});
