/**
 * `Sparkline`: a metric's series as a small area, no axes, no grid, no
 * legend, for a key number's trend. Carbon ships no sparkline component;
 * Carbon Charts' `AreaChart` draws it, so its colour and theme are Carbon's
 * (`DSN-14`).
 *
 * - It draws one series in Carbon Charts' one-colour pairing, the hue a
 *   single-series `MetricChart` uses: a trend carries no category.
 * - It is the shape of the numbers, not a way to read them: hidden from a
 *   screen reader, with no tooltip, because the number and its change beside
 *   it say what moved and a chart of the series carries every value.
 * - It takes the metric's output and computes nothing (`DSN-10`); a series
 *   cut by a dimension is refused, as one line cannot draw several groups.
 * - It draws inside the `charts.scss` entry, as `MetricChart` does.
 */

import type { ReactNode } from "react";
import { useTheme } from "@carbon/react";
import { AreaChart, ChartTheme, ScaleTypes, type AreaChartOptions } from "@carbon/charts-react";
import type { MetricResult } from "@yourfriendaaron/capability";
import { CHART_THEME } from "./metric-chart.js";
import { hasDimension } from "./metric-rows.js";
import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

export interface SparklineProps {
  /** The metric whose series is drawn, in the metric's own bucket order. */
  result: MetricResult;
}

/** Carbon Charts' height option: two lines of body text, a key number's trend. */
const SPARKLINE_HEIGHT = "2.5rem";

/** A metric's series as a small single-hue area. */
export function Sparkline(props: SparklineProps): ReactNode {
  refuseEscapeHatches("Sparkline", props);
  const { result } = props;
  const { theme } = useTheme();
  if (hasDimension(result.series)) {
    throw new DesignSystemRefusal(
      "<Sparkline> was given a series cut by a dimension. A sparkline draws one series: pass the metric's total series.",
    );
  }
  const options = {
    axes: {
      bottom: { mapsTo: "key", scaleType: ScaleTypes.LABELS, visible: false },
      left: { mapsTo: "value", scaleType: ScaleTypes.LINEAR, visible: false, includeZero: true },
    },
    grid: { x: { enabled: false }, y: { enabled: false } },
    points: { enabled: false },
    legend: { enabled: false },
    tooltip: { enabled: false },
    toolbar: { enabled: false },
    color: { pairing: { numberOfVariants: 1, option: 2 } },
    height: SPARKLINE_HEIGHT,
    theme: CHART_THEME[theme ?? "white"] ?? ChartTheme.WHITE,
    animations: false,
  } satisfies AreaChartOptions;
  const data = result.series.map((row) => ({ group: result.label, key: row.bucket, value: row.value }));
  return (
    <div className="as-ds-sparkline" data-cf="sparkline" aria-hidden="true">
      <AreaChart data={data} options={options} />
    </div>
  );
}
