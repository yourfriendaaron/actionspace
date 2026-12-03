/**
 * `Sparkline`: hidden from a screen reader, since the number beside it says
 * what moved; and a series cut by a dimension refused, as one line cannot
 * draw several groups.
 */

import type { MetricResult } from "@yourfriendaaron/capability";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DesignSystemRefusal } from "../src/refusals.js";
import { Sparkline } from "../src/sparkline.js";

const RESULT: MetricResult = {
  label: "Collected",
  unit: "",
  better: "up",
  definition: { text: "Payments received.", owner: "Finance operations", version: 1 },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 3,
  previous: 2,
  series: [
    { bucket: "2026-09-01", value: 2 },
    { bucket: "2026-10-01", value: 3 },
  ],
};

describe("Sparkline", () => {
  it("is hidden from a screen reader", () => {
    expect(renderToStaticMarkup(<Sparkline result={RESULT} />)).toMatch(/^<div class="as-ds-sparkline" data-cf="sparkline" aria-hidden="true">/);
  });

  it("refuses a series cut by a dimension", () => {
    const cut = { ...RESULT, series: [{ bucket: "2026-10-01", dimension: "emea", value: 3 }] };
    expect(() => renderToStaticMarkup(<Sparkline result={cut} />)).toThrow(DesignSystemRefusal);
  });
});
