/**
 * The preset periods a reader picks a metric's numbers by, and the two local
 * dates each resolves to: one vocabulary for the metrics page and every
 * dashboard panel.
 *
 * Imports nothing, so a page's bundle that imports it carries none of the
 * server's code.
 */

/** A "this" period runs from its first local day to today; `last_quarter` is the whole previous quarter. */
export const METRIC_PERIODS = ["this_month", "this_quarter", "last_quarter", "this_year"] as const;
export type MetricPresetPeriod = (typeof METRIC_PERIODS)[number];

function iso(year: number, month: number, day: number): string {
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

/** The last day of `month` (1-12) of `year`. */
function lastDay(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The period's two local dates, both inclusive, for a reader whose local date is `today` (`YYYY-MM-DD`). */
export function resolvePeriod(period: MetricPresetPeriod, today: string): { start: string; end: string } {
  const [year, month] = today.split("-").map(Number) as [number, number, number];
  const quarterStart = Math.floor((month - 1) / 3) * 3 + 1;
  switch (period) {
    case "this_month":
      return { start: iso(year, month, 1), end: today };
    case "this_quarter":
      return { start: iso(year, quarterStart, 1), end: today };
    case "last_quarter": {
      const startMonth = quarterStart === 1 ? 10 : quarterStart - 3;
      const startYear = quarterStart === 1 ? year - 1 : year;
      return { start: iso(startYear, startMonth, 1), end: iso(startYear, startMonth + 2, lastDay(startYear, startMonth + 2)) };
    }
    case "this_year":
      return { start: iso(year, 1, 1), end: today };
  }
}

/** The reader's local date in `time_zone`, `YYYY-MM-DD`. */
export function localToday(now: Date, time_zone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: time_zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
