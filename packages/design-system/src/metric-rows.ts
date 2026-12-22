/**
 * The one reading of a metric's series that the chart and its table both
 * render, so the two views cannot disagree about a number: each series row
 * becomes one row with its bucket and dimension as the reader says them and
 * its value untouched. The shape is the capability package's `MetricResult`;
 * nothing here recomputes or filters it (`DSN-10`).
 *
 * - A bucket is a local calendar date (`YYYY-MM-DD`), so it is formatted in
 *   UTC: read in the browser's zone it would move a day west of Greenwich.
 * - A dimension value is a machine identifier, so it reaches the page only
 *   through the caller's label (`DSN-07`).
 */

import type { MetricGrain, MetricResult, MetricSeriesRow } from "@yourfriendaaron/capability";
import { DesignSystemRefusal } from "./refusals.js";

/** How the screen names the metric's one dimension and each of its values (`DSN-07`). */
export interface MetricDimensionLabels {
  /** The dimension as the reader says it: "Region". */
  name: string;
  /** A value as the reader says it; `null` is the records holding none ("No region"). */
  label: (value: string | null) => string;
  /**
   * The status a value stands for, when the dimension is a status: each
   * value is then drawn in Carbon's support colour for its tone instead of
   * the categorical palette, so a colour means the same thing on every
   * chart.
   */
  tone?: (value: string | null) => MetricTone;
}

/** The statuses a colour may carry: Carbon's support tokens, and a neutral grey. */
export const METRIC_TONES = ["success", "caution", "error", "neutral"] as const;
export type MetricTone = (typeof METRIC_TONES)[number];

/** Each tone's Carbon token, as a value a chart's colour scale or an SVG fill takes. */
export const TONE_COLOR: Readonly<Record<MetricTone, string>> = {
  success: "var(--cds-support-success)",
  caution: "var(--cds-support-caution-major)",
  error: "var(--cds-support-error)",
  neutral: "var(--cds-border-strong)",
};

/** What an empty metric would show and how to get the first one (`DSN-09`). */
export interface MetricEmptyCopy {
  /** What would be here: "overdue invoices". */
  of: string;
  /** How the first one comes about, as a sentence. */
  firstStep: string;
}

/** One series row as both views show it. */
export interface MetricRow {
  /** Stable per bucket and dimension value, for React and the table. */
  id: string;
  /** The bucket as the reader says it: "Q3 2026". */
  period: string;
  /** The dimension value's label, absent where no dimension was asked. */
  dimension?: string;
  /** The series value, untouched; null where the aggregate of no rows is. */
  value: number | null;
}

function parseBucket(bucket: string): Date {
  const [year, month, day] = bucket.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day));
}

/** One formatter per locale and shape: a chart formats every bucket, and building one is the costly part. */
const bucketFormats = new Map<string, Intl.DateTimeFormat>();

function bucketFormat(locale: string | undefined, withDay: boolean): Intl.DateTimeFormat {
  const key = `${withDay ? "day" : "month"}|${locale ?? ""}`;
  let format = bucketFormats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, {
      ...(withDay ? { day: "numeric" } : {}),
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    // A bound on what a caller varying the locale without end can grow.
    if (bucketFormats.size >= 64) bucketFormats.clear();
    bucketFormats.set(key, format);
  }
  return format;
}

/** A bucket's start date as the reader names the bucket at its grain. */
export function formatBucket(bucket: string, grain: MetricGrain, locale?: string): string {
  const date = parseBucket(bucket);
  switch (grain) {
    case "day":
      return bucketFormat(locale, true).format(date);
    case "week":
      return `Week of ${bucketFormat(locale, true).format(date)}`;
    case "month":
      return bucketFormat(locale, false).format(date);
    case "quarter":
      return `Q${String(Math.floor(date.getUTCMonth() / 3) + 1)} ${String(date.getUTCFullYear())}`;
  }
}

/**
 * How the page prints a metric's numbers, as `Intl.NumberFormat` options:
 * `{ style: "currency", currency: "USD", notation: "compact" }` prints
 * 4,820,000 as "$4.8M". Presentation only: the value is never changed.
 */
export type MetricFormat = Intl.NumberFormatOptions;

/** A value as the page prints it; a null value says so in words. */
export function formatMetricValue(value: number | null, locale?: string, format?: MetricFormat): string {
  if (value === null) return "No value";
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2, ...format }).format(value);
}

/** Whether the series was cut by a dimension: any row carries the key. */
export function hasDimension(series: readonly MetricSeriesRow[]): boolean {
  return series.some((row) => row.dimension !== undefined);
}

/**
 * Each dimension value in the series and its label, in the metric's order. A
 * chart groups by the label, so a label two values share is numbered from the
 * second on ("Other region (2)"): one group would drop or join their numbers.
 */
export function dimensionLabels(
  series: readonly MetricSeriesRow[],
  dimension: MetricDimensionLabels,
): ReadonlyMap<string | null, string> {
  const labels = new Map<string | null, string>();
  const taken = new Set<string>();
  for (const { dimension: value } of series) {
    if (value === undefined || labels.has(value)) continue;
    const label = dimension.label(value);
    let own = label;
    for (let count = 2; taken.has(own); count += 1) own = `${label} (${String(count)})`;
    taken.add(own);
    labels.set(value, own);
  }
  return labels;
}

/**
 * Every series row, in the metric's order, as both views show it. A series
 * cut by a dimension needs the caller's labels, or a raw value would reach the
 * page; that is refused rather than printed.
 */
export function metricRows(
  component: string,
  result: MetricResult,
  grain: MetricGrain,
  dimension: MetricDimensionLabels | undefined,
  locale: string | undefined,
): MetricRow[] {
  const cut = hasDimension(result.series);
  if (cut && dimension === undefined) {
    throw new DesignSystemRefusal(
      `<${component}> was given a series cut by a dimension and no \`dimension\` labels. ` +
        "DSN-07: a dimension value is a machine identifier; pass `dimension={{ name, label }}` " +
        "so each value reaches the page as the reader names it.",
    );
  }
  const labels = cut && dimension !== undefined ? dimensionLabels(result.series, dimension) : undefined;
  return result.series.map((row) => {
    const period = formatBucket(row.bucket, grain, locale);
    if (labels === undefined) return { id: row.bucket, period, value: row.value };
    const value = row.dimension ?? null;
    const label = labels.get(value);
    return {
      // `=` before a value, so a null and an empty string stay two ids.
      id: value === null ? `${row.bucket}|none` : `${row.bucket}|=${value}`,
      period,
      ...(label === undefined ? {} : { dimension: label }),
      value: row.value,
    };
  });
}

/** Nothing to draw: no rows, or no row with a value. */
export function isEmptySeries(result: MetricResult): boolean {
  return result.series.every((row) => row.value === null);
}
