/**
 * `BarList`: a short list of named amounts, each with its value at the right
 * and a bar under it scaled to the list's largest, for a ranking (the
 * customers owing the most) or a breakdown with an order of its own (an
 * invoice's age). Carbon ships no bar list; its `ProgressBar` is a task's
 * progress, read by a screen reader as one, so this composes a list, a
 * Carbon `Link` and an SVG bar on Carbon's tokens (`DSN-14`).
 *
 * - The label leads, a link to the records behind it when `href` is given;
 *   the value sits at the right end in tabular figures, printed in the
 *   caller's `format`.
 * - The bar is the value's length against the list's largest (or `max`),
 *   hidden from a screen reader: the value beside it is the number.
 * - A `target` draws one tick across every bar at the same value, for a
 *   list measured against a goal; the items say in words whether they meet it.
 * - One hue unless colour carries a status: an item's `tone` draws its bar
 *   in Carbon's support colour for it, as a status dimension's chart does.
 * - Items keep the caller's order and are never sorted here (`DSN-10`); a
 *   list with nothing in it is the empty state, in the caller's words.
 */

import type { ReactNode } from "react";
import { Link } from "@carbon/react";

import { formatMetricValue, METRIC_TONES, type MetricEmptyCopy, type MetricFormat, type MetricTone } from "./metric-rows.js";
import { oneOf, refuseEscapeHatches } from "./refusals.js";
import { ScreenState } from "./states.js";

/** One named amount. */
export interface BarListItem {
  /** Stable per item, for React. */
  id: string;
  label: string;
  value: number;
  /** Where the records behind the amount are listed. */
  href?: string;
  /** The status the item stands for, when the list is one of statuses. */
  tone?: MetricTone;
  /** A quiet line under the label: "12 invoices". */
  meta?: string;
}

export interface BarListProps {
  /** What the list ranks, for a screen reader: "Customers by overdue amount". */
  label: string;
  items: readonly BarListItem[];
  /** The empty state's copy, for a list with nothing in it. */
  empty: MetricEmptyCopy;
  /** The value a full bar stands for; the largest item's by default. */
  max?: number;
  /**
   * A value every item is measured against (a 90% collection target), drawn
   * as a tick across each bar. Say in each item's `meta` or `tone` whether it
   * meets it: the tick is drawn, not read.
   */
  target?: number;
  /** How each value prints: a currency, compact. */
  format?: MetricFormat;
  /** A BCP 47 tag for numbers; defaults to the reader's. */
  locale?: string;
}

/** The bar's length as a share of the full bar, as an SVG length. */
function barLength(value: number, max: number): string {
  if (max <= 0 || value <= 0) return "0%";
  return `${String(Math.min(100, (value / max) * 100))}%`;
}

/** Named amounts with a bar each, in the caller's order. */
export function BarList(props: BarListProps): ReactNode {
  refuseEscapeHatches("BarList", props);
  const { label, items, empty, format, locale } = props;
  // A tone outside Carbon's support colours would draw no colour at all, so it is refused.
  for (const item of items) if (item.tone !== undefined) oneOf("BarList", "tone", METRIC_TONES, item.tone);
  if (items.length === 0) return <ScreenState state={{ kind: "empty", of: empty.of, firstStep: empty.firstStep }} />;
  const max = props.max ?? Math.max(0, ...items.map((item) => item.value));
  const target = props.target;
  // With a target the bar sits in a taller frame, so the tick stands out above and below it.
  const height = target === undefined ? 4 : 12;
  const bar = target === undefined ? 0 : 4;
  return (
    <ul className="as-ds-bar-list" aria-label={label} data-cf="bar-list">
      {items.map((item) => (
        <li key={item.id} className="as-ds-bar-list__item" data-cf="bar-list-item">
          <div className="as-ds-bar-list__row">
            <div className="as-ds-bar-list__label">
              {item.href === undefined ? (
                <span className="cds--type-body-compact-01">{item.label}</span>
              ) : (
                <Link href={item.href} size="md">
                  {item.label}
                </Link>
              )}
              {item.meta === undefined ? null : <span className="cds--type-label-01 as-ds-quiet">{item.meta}</span>}
            </div>
            <span className="cds--type-body-compact-01 as-ds-bar-list__value" data-cf="bar-list-value">
              {formatMetricValue(item.value, locale, format)}
            </span>
          </div>
          <svg className="as-ds-bar-list__bar" aria-hidden="true" focusable="false" width="100%" height={height}>
            <rect className="as-ds-bar-list__track" y={bar} width="100%" height="4" />
            <rect
              className={`as-ds-bar-list__fill as-ds-bar-list__fill--${item.tone ?? "hue"}`}
              data-tone={item.tone}
              y={bar}
              width={barLength(item.value, max)}
              height="4"
            />
            {target === undefined ? null : (
              <rect className="as-ds-bar-list__target" data-cf="bar-list-target" x={barLength(target, max)} width="2" height={height} />
            )}
          </svg>
        </li>
      ))}
    </ul>
  );
}
