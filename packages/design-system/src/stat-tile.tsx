/**
 * A metric's value for the period as one big number, with its change against
 * the previous period. Carbon ships no stat tile, so this composes Carbon's
 * `Tile`, its type classes and a `Tag` (`GUIDE.md` "Deviations").
 *
 * - The metric's label heads the cell, a link to the records behind the
 *   number when `href` is given; the number follows in Carbon's `heading-06`
 *   (IBM Plex Light), the largest thing in it; its unit and its change sit
 *   beside and under it in the quiet secondary text colour.
 * - Inside a `KeyNumberStrip` it is one cell of the strip and draws no `Tile`
 *   of its own; alone, it is its own `Tile`.
 * - The change's colour says whether it is good news, read from the metric's
 *   declared `better`; the words say which way it moved, so colour is never
 *   the only signal. A metric whose `better` is `none`, or a change of zero,
 *   takes the neutral tag.
 * - No previous value, no change line: there is nothing to compare with.
 * - It shows the number and nothing about how it was got (`DSN-15`): the
 *   label's "What this counts" toggletip (`metric-provenance.tsx`) holds the
 *   definition and when the number was true, and nothing else on the tile
 *   shows freshness.
 * - It takes a metric's output, or the `ScreenState` the screen is in
 *   (`DSN-09`), and holds no business logic (`DSN-10`).
 */

import type { ReactNode } from "react";
import { Stack, Tag, Tile } from "@carbon/react";
import type { MetricBetter, MetricResult } from "@yourfriendaaron/capability";
import type { MetricShown } from "./metric-chart.js";
import { useInKeyNumberStrip } from "./key-number-strip.js";
import { MetricLabel } from "./metric-provenance.js";
import { formatMetricValue, type MetricEmptyCopy, type MetricFormat } from "./metric-rows.js";
import { refuseEscapeHatches } from "./refusals.js";
import { ScreenState } from "./states.js";

export type StatTileProps = MetricShown & {
  /** The empty state's copy, for a period with no value. */
  empty: MetricEmptyCopy;
  /** A BCP 47 tag for numbers and dates; defaults to the reader's. */
  locale?: string;
  /** The user's stored IANA zone, which "What this counts" reads "As of" in; the `ZoneProvider`'s where none is given. */
  timeZone?: string;
  /** Where the records behind the number are listed: the label becomes a link there. */
  href?: string;
  /** How the number and its change print: a currency, compact ("$4.8M"). */
  format?: MetricFormat;
  /** The number's trend under it, a `Sparkline` of the same metric. */
  trend?: ReactNode;
};

/** The tag colour per outcome: good news, bad news, or neither. */
const CHANGE_TAG = { better: "green", worse: "red", neutral: "gray" } as const;

/** Whether a move of `delta` is good news for a metric whose `better` is given. */
export function changeOutcome(delta: number, better: MetricBetter): keyof typeof CHANGE_TAG {
  if (delta === 0 || better === "none") return "neutral";
  return (delta > 0) === (better === "up") ? "better" : "worse";
}

/**
 * The change against the previous period, in words, short enough for one
 * line under the number: the move ("Up 13.9%", or the amount where the
 * previous period was zero), which the tag carries, and what it moved from
 * ("vs 36", the previous period's value). `undefined` when there is nothing to compare with.
 */
export function changeText(
  result: MetricResult,
  locale?: string,
  format?: MetricFormat,
): { move: string; from: string } | undefined {
  const { value, previous } = result;
  if (value === null || previous === null) return undefined;
  const delta = value - previous;
  const from = `vs ${formatMetricValue(previous, locale, format)}`;
  if (delta === 0) return { move: "No change", from };
  // The share moved, where there is a base to take it of; the amount where there is none.
  const by =
    previous === 0
      ? formatMetricValue(Math.abs(delta), locale, format)
      : new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(Math.abs(delta) / Math.abs(previous));
  return { move: `${delta > 0 ? "Up" : "Down"} ${by}`, from };
}

/** One metric's value for the period, and how it moved. */
export function StatTile(props: StatTileProps): ReactNode {
  refuseEscapeHatches("StatTile", props);
  const inStrip = useInKeyNumberStrip();
  if (props.state !== undefined) return <ScreenState state={props.state} />;

  const { result, empty, locale, timeZone, href, format, trend } = props;
  if (result.value === null) {
    return <ScreenState state={{ kind: "empty", of: empty.of, firstStep: empty.firstStep }} />;
  }
  const change = changeText(result, locale, format);
  const outcome = changeOutcome(result.previous === null ? 0 : result.value - result.previous, result.better);

  const body = (
    <Stack gap={3}>
      <MetricLabel type="label-01" result={result} timeZone={timeZone} locale={locale} href={href} />
      <p className="cds--type-heading-06" data-cf="stat-value">
        {formatMetricValue(result.value, locale, format)}
        {result.unit === "" ? null : (
          <>
            {" "}
            <span className="cds--type-body-compact-01 as-ds-quiet">{result.unit}</span>
          </>
        )}
      </p>
      {change === undefined ? null : (
        <div className="cds--type-label-01 as-ds-quiet" data-cf="stat-change">
          <Tag type={CHANGE_TAG[outcome]} size="sm" data-outcome={outcome}>
            {change.move}
          </Tag>{" "}
          {change.from}
        </div>
      )}
      {trend}
    </Stack>
  );

  return <div data-cf="stat-tile">{inStrip ? body : <Tile>{body}</Tile>}</div>;
}
