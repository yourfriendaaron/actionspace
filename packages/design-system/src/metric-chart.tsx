/**
 * A metric's series as a chart on Carbon Charts (line, bars, area or stacked
 * bars), with the same rows one switch away in a Carbon `DataTable`. Carbon
 * Charts draws no table a keyboard or screen reader can walk, so the table
 * view is the accessible path to every number the chart draws, not a second
 * rendering of different ones: every view reads `metricRows`.
 *
 * - It takes a metric's output, or the `ScreenState` the screen is in, and
 *   holds no business logic (`DSN-10`): it fetches nothing and recomputes
 *   nothing.
 * - Loading, error, denied and the rest are `ScreenState` (`DSN-09`); a
 *   series with no value in it is the empty state, in the caller's words.
 * - The chart takes its theme from the Carbon theme in context, so it follows
 *   `DesignSystemProvider` with no prop of its own.
 * - No title element: a package cannot know the document outline. The
 *   metric's label heads the tile as text and names the table, with
 *   its "What this counts" toggletip (`metric-provenance.tsx`) beside it, the
 *   one place the chart shows when its numbers were true (`DSN-15`).
 * - It is a `TitledTile`: the label heads it, and the view switch is a
 *   small, low-contrast `ContentSwitcher` at the header's right, never the
 *   tile's width, so the chart outweighs its control. With one chart kind it
 *   reads "Chart" and "Table"; given `kinds`, it offers each kind by name
 *   ("Bars", "Line", "Area", "Stacked") and then "Table", the ways the data
 *   suits, so the reader picks the reading without leaving the tile.
 * - One hue unless colour carries a category: a series not cut by a
 *   dimension is one group, so Carbon Charts draws it in its one-colour
 *   pairing with no legend; a cut series takes Carbon's categorical palette,
 *   one colour per dimension value, with its legend. A dimension that is a
 *   status (`dimension.tone`) is drawn in Carbon's support colours instead,
 *   so red means the bad state on every chart and nowhere else.
 * - Area overlays its groups and never stacks them, so a part is not read as
 *   adding to another; "Stacked" stacks bars, for a dimension whose values
 *   are parts of one whole, such as statuses.
 * - The chart is 16rem high, a tile's height rather than half a screen, or
 *   12rem at `size="sm"` where tiles meet three to a row; the table is
 *   Carbon's small (32px) row, a tile's density.
 * - The ticks stand level and whole: the bottom axis's title names the grain,
 *   so a week's tick drops "Week of" and a month's reads "Nov", the year only on
 *   the first tick and where the year turns. A series longer than its labels
 *   fit thins them to the chart's measured width (`fittingTicks`): a daily
 *   axis labels every day, every other day, each week or each fortnight, and
 *   relabels on a resize; every bucket keeps its mark and tooltip, and the
 *   table keeps every row. The left axis draws no title, the tile's
 *   title naming what is counted, and labels whole numbers only, printed in
 *   the caller's `format` (a currency, compact) as the table prints them.
 * - The hover tooltip shows at once and names its rows as the table does:
 *   the bucket under the grain, the value under the metric's label (the left
 *   axis's title, which Carbon Charts reads for it and `charts.scss` keeps
 *   off the axis), and the group under the dimension's name; a series not
 *   cut has no group row, its one swatch encoding nothing.
 *   The legend sits at the top, so plots side by side share a baseline; it
 *   reads, it does not filter. Carbon Charts writes the tooltip, the legend
 *   and the axis titles as HTML, so every label reaches it escaped
 *   (`chartText`) and shows as the text it is, whole: a region a user typed
 *   as markup draws no element.
 * - Carbon Charts' toolbar is off: its own table and export sit in a modal
 *   that would duplicate the switch; animation is off so a render is stable.
 * - Carbon Charts sizes its axes from its labels' text as drawn and redraws
 *   only on new data, options or a resize, so a chart drawn while the
 *   webfonts load would keep the fallback font's margins. One drawn then is
 *   drawn again once they have loaded, and carries `data-awaiting-fonts`
 *   until it is, which `motionSettled` (`./layout`) waits out.
 * - Its styles are the opt-in `./charts.scss` entry, imported after
 *   `styles.scss` by a screen that draws one; without it the chart renders
 *   unstyled.
 */

import { useLayoutEffect, useReducer, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ContentSwitcher,
  DataTable,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  useTheme,
} from "@carbon/react";
import {
  AreaChart,
  ChartTheme,
  GroupedBarChart,
  LegendPositions,
  LineChart,
  ScaleTypes,
  StackedBarChart,
  TickRotations,
  TruncationTypes,
  SimpleBarChart,
  type AreaChartOptions,
  type BarChartOptions,
  type LineChartOptions,
  type StackedBarChartOptions,
} from "@carbon/charts-react";
import type { MetricGrain, MetricResult } from "@yourfriendaaron/capability";
import {
  METRIC_TONES,
  TONE_COLOR,
  formatBucket,
  formatMetricValue,
  isEmptySeries,
  dimensionLabels,
  metricRows,
  type MetricDimensionLabels,
  type MetricEmptyCopy,
  type MetricFormat,
  type MetricRow,
} from "./metric-rows.js";
import { MetricLabel } from "./metric-provenance.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";
import { TitledTile } from "./titled-tile.js";
import { ScreenState, type ScreenStateDescriptor } from "./states.js";

/** The marks a metric's series is drawn with. */
export const METRIC_CHART_KINDS = ["line", "bar", "area", "stacked"] as const;
export type MetricChartKind = (typeof METRIC_CHART_KINDS)[number];

/** The two views of one series. */
export const METRIC_VIEWS = ["chart", "table"] as const;
export type MetricView = (typeof METRIC_VIEWS)[number];

/** The chart's heights: a tile's, or a smaller one where tiles meet three to a row. */
export const METRIC_CHART_SIZES = ["md", "sm"] as const;
export type MetricChartSize = (typeof METRIC_CHART_SIZES)[number];

/** The metric's output, or the state the screen is in until there is one. */
export type MetricShown =
  | { result: MetricResult; state?: never }
  | { state: ScreenStateDescriptor; result?: never };

export type MetricChartProps = MetricShown & {
  /** The chart kind shown until the reader picks another, and shown again when it changes, unless they are on the table. */
  kind: MetricChartKind;
  /**
   * The chart kinds the reader may switch between, in the switch's order,
   * `kind` among them. Without it, the switch offers the chart and the table.
   */
  kinds?: readonly MetricChartKind[];
  /** The grain the series was asked at, which names each bucket. */
  grain: MetricGrain;
  /** The empty state's copy, for a series with no value in it. */
  empty: MetricEmptyCopy;
  /** Required when the series is cut by a dimension (`DSN-07`). */
  dimension?: MetricDimensionLabels;
  /** The view shown first; the reader switches from there. Defaults to the chart. */
  view?: MetricView;
  /** How the axis and the table print a value: a currency, compact. */
  format?: MetricFormat;
  /** The chart's height: `md` (16rem, the default) or `sm` (12rem). */
  size?: MetricChartSize;
  /** A BCP 47 tag for dates and numbers; defaults to the reader's. */
  locale?: string;
  /** The user's stored IANA zone, which "What this counts" reads "As of" in; the `ZoneProvider`'s where none is given. */
  timeZone?: string;
};

/** The bottom axis's title per grain. */
const GRAIN_TITLE: Record<MetricGrain, string> = {
  day: "Day",
  week: "Week",
  month: "Month",
  quarter: "Quarter",
};

/** Each kind's name in the view switch. */
const KIND_LABEL: Record<MetricChartKind, string> = {
  line: "Line",
  bar: "Bars",
  area: "Area",
  stacked: "Stacked",
};

/**
 * A bucket's label as an axis tick: the axis title already names the grain,
 * so "Week of 28 Sept 2026" ticks as "28 Sept 2026", level and whole.
 */
export function axisTick(period: string): string {
  return period.replace(/^Week of /, "");
}

/**
 * A monthly axis's ticks: each month's label as the table prints it ("Nov
 * 2025") mapped to its short tick ("Nov"), the year kept on the first tick
 * and wherever the year turns, so twelve ticks fit a tile without touching.
 * Given `shown`, the labels the axis keeps, only those are ticks, so a thinned
 * axis still names each year it crosses.
 */
export function monthTicks(result: MetricResult, locale: string | undefined, shown?: readonly string[]): Map<string, string> {
  const short = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
  const kept = shown === undefined ? undefined : new Set(shown);
  const buckets = [...new Set(result.series.map((row) => row.bucket))].sort();
  const ticks = new Map<string, string>();
  let lastYear: number | undefined;
  for (const bucket of buckets) {
    const label = formatBucket(bucket, "month", locale);
    if (kept !== undefined && !kept.has(label)) continue;
    const [year, month] = bucket.split("-").map(Number) as [number, number];
    ticks.set(label, year === lastYear ? short.format(new Date(Date.UTC(year, month - 1, 1))) : label);
    lastYear = year;
  }
  return ticks;
}

/**
 * The left axis's ticks: from zero, at most about five, on a 1, 2 or 5 step.
 * A count has no half, so no tick falls between whole numbers unless the whole
 * range is under one, as a rate's is, where whole numbers would leave only zero.
 */
export function wholeTicks(values: readonly (number | null)[]): number[] {
  const present = values.filter((value): value is number => value !== null && Number.isFinite(value));
  const low = Math.min(0, ...present);
  const high = Math.max(0, ...present);
  const span = high - low;
  const raw = span > 0 && span < 1 ? span / 5 : Math.max(1, span / 5);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * magnitude >= raw) ?? 10) * magnitude;
  // Tenths have no exact binary form: each count of steps and each tick is read to 12 digits.
  const exact = (value: number): number => Number(value.toPrecision(12));
  const ticks: number[] = [];
  // Adding zero turns a -0 into 0.
  for (let count = Math.ceil(exact(low / step)) + 0; count <= exact(high / step); count += 1) ticks.push(exact(count * step));
  return ticks;
}

/** The most fraction digits a tick label takes: a tick is exact to 12 digits. */
const TICK_MAX_DIGITS = 12;

/**
 * How the left axis writes its ticks: as the page prints the metric, with the
 * fraction digits that tell each tick from the next where that would write two
 * alike. A caller that names its own `maximumFractionDigits` keeps them.
 */
export function tickWriter(ticks: readonly number[], locale?: string, format?: MetricFormat): (tick: number) => string {
  const writer =
    (own: MetricFormat | undefined) =>
    (tick: number): string =>
      formatMetricValue(tick, locale, own);
  let write = writer(format);
  if (format?.maximumFractionDigits !== undefined) return write;
  for (let digits = 3; digits <= TICK_MAX_DIGITS && new Set(ticks.map(write)).size < ticks.length; digits += 1) {
    write = writer({ ...format, maximumFractionDigits: digits });
  }
  return write;
}

/**
 * A tick label's width per character and the clear space kept between two
 * labels, in px: IBM Plex Sans at Carbon Charts' 12px tick size, rounded up.
 */
const TICK_CHAR_PX = 7;
const TICK_GAP_PX = 12;

/** What the chart's width holds besides the plot: the tile's padding either side and the left axis's gap to the plot. */
const PLOT_INSET_PX = 48;

/**
 * The steps a thinned bottom axis labels at, per grain, smallest first: a
 * daily axis labels every day, every other day, then each week, fortnight or
 * four weeks, so its labels fall on one weekday; a step past the list doubles.
 */
const TICK_STEPS: Record<MetricGrain, readonly number[]> = {
  day: [1, 2, 7, 14, 28],
  week: [1, 2, 4, 13, 26, 52],
  month: [1, 2, 3, 6, 12],
  quarter: [1, 2, 4],
};

/**
 * The bottom axis's labelled buckets on a plot `plotWidth` px wide: every
 * `step`-th of `keys` from the first, at the smallest step in `TICK_STEPS`
 * whose labels, as `labelsOf` prints them, sit apart without touching. Each
 * bucket keeps its bar or point and its tooltip; only its label is dropped.
 */
export function fittingTicks(
  keys: readonly string[],
  grain: MetricGrain,
  plotWidth: number,
  labelsOf: (shown: readonly string[]) => readonly string[],
): readonly string[] {
  const steps = [...TICK_STEPS[grain]];
  for (let last = steps[steps.length - 1] ?? 1; last < keys.length; last *= 2) steps.push(last * 2);
  for (const step of steps) {
    const shown = keys.filter((_, index) => index % step === 0);
    const labels = labelsOf(shown);
    // Labels centre on their buckets, so two neighbours share the room between their centres.
    const room = (step * plotWidth) / keys.length;
    const fits = labels.every(
      (label, index) => index === 0 || ((label.length + (labels[index - 1] ?? "").length) / 2) * TICK_CHAR_PX + TICK_GAP_PX <= room,
    );
    if (fits) return shown;
  }
  return keys.slice(0, 1);
}

/** Carbon Charts' height option per size; the chart has no token of its own for it. */
const CHART_HEIGHT: Record<MetricChartSize, string> = { md: "16rem", sm: "12rem" };

/** Carbon's theme names are Carbon Charts' theme values. */
export const CHART_THEME: Readonly<Record<string, ChartTheme>> = {
  white: ChartTheme.WHITE,
  g10: ChartTheme.G10,
  g90: ChartTheme.G90,
  g100: ChartTheme.G100,
};

/** One datum the chart draws. */
export interface MetricChartDatum {
  group: string;
  key: string;
  value: number | null;
}

/** The characters HTML reads as markup, as the entities that print them. */
const MARKUP: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * A label as Carbon Charts takes it: escaped, because it writes the tooltip's
 * rows, the legend and the axis titles as HTML. Every string the app or its
 * users wrote passes through this on its way to the chart (the metric's label,
 * the dimension's name, each group's label); the bucket labels are the
 * chart's own dates, which the axis writes as text.
 */
function chartText(text: string): string {
  return text.replace(/[&<>"']/g, (character) => MARKUP[character] ?? character);
}

/** The chart's data: one datum per row, grouped by dimension or under the metric's label. */
export function metricChartData(result: MetricResult, rows: readonly MetricRow[]): MetricChartDatum[] {
  return rows.map((row) => ({ group: chartText(row.dimension ?? result.label), key: row.period, value: row.value }));
}

/**
 * The colour of each group a status dimension cuts the series into, by the
 * tone the caller gives each value; `undefined` when the dimension is not a
 * status, so the chart keeps Carbon's categorical palette.
 */
export function toneScale(result: MetricResult, dimension: MetricDimensionLabels | undefined): Record<string, string> | undefined {
  const tone = dimension?.tone;
  if (dimension === undefined || tone === undefined) return undefined;
  const scale: Record<string, string> = {};
  for (const [value, label] of dimensionLabels(result.series, dimension)) {
    scale[chartText(label)] = TONE_COLOR[oneOf("MetricChart", "dimension.tone", METRIC_TONES, tone(value))];
  }
  return scale;
}

function MetricGraph(props: {
  kind: MetricChartKind;
  result: MetricResult;
  rows: readonly MetricRow[];
  grain: MetricGrain;
  cut: boolean;
  dimension: MetricDimensionLabels | undefined;
  format: MetricFormat | undefined;
  size: MetricChartSize;
  locale: string | undefined;
  width: number | undefined;
}): ReactNode {
  const { kind, result, rows, grain, cut, dimension, format, size, locale, width } = props;
  const { theme } = useTheme();
  const printed = (value: number): string => formatMetricValue(value, locale, format);
  const scale = toneScale(result, dimension);
  const stacked = kind === "stacked" && cut;
  const valueTicks = wholeTicks(rows.map((row) => row.value));
  const keys = [...new Set(rows.map((row) => row.period))];
  const tickLabels = (shown: readonly string[]): string[] => {
    const short = grain === "month" ? monthTicks(result, locale, shown) : undefined;
    return shown.map((key) => short?.get(key) ?? axisTick(key));
  };
  // A stacked bar's top is its parts together, so its axis's labels are those sums.
  const leftTicks = stacked
    ? wholeTicks(keys.map((key) => rows.reduce((sum, row) => (row.period === key ? sum + (row.value ?? 0) : sum), 0)))
    : valueTicks;
  const writeTick = tickWriter(leftTicks, locale, format);
  const leftWidth = Math.max(0, ...leftTicks.map((tick) => writeTick(tick).length)) * TICK_CHAR_PX;
  const fitting = width === undefined ? keys : fittingTicks(keys, grain, width - PLOT_INSET_PX - leftWidth, tickLabels);
  const thinned = fitting.length < keys.length ? fitting : undefined;
  const months = grain === "month" ? monthTicks(result, locale, thinned) : undefined;
  const options = {
    axes: {
      bottom: {
        mapsTo: "key",
        scaleType: ScaleTypes.LABELS,
        title: GRAIN_TITLE[grain],
        ticks: {
          rotation: TickRotations.NEVER,
          // Only the labels that fit, on a long series; every bucket keeps its mark and tooltip.
          ...(thinned === undefined ? {} : { values: [...thinned] }),
          formatter: (tick: number | Date | string) => months?.get(String(tick)) ?? axisTick(String(tick)),
        },
        truncation: { type: TruncationTypes.NONE },
      },
      left: {
        mapsTo: "value",
        scaleType: ScaleTypes.LINEAR,
        // Carbon Charts names the tooltip's value row by this title ("y-value" without one);
        // `charts.scss` keeps it off the axis, where the tile's title already names the metric.
        title: chartText(result.label),
        ...(stacked ? { stacked: true } : {}),
        ticks: {
          // A stacked bar's top is its parts together, which the axis must reach.
          ...(stacked ? {} : { values: valueTicks }),
          formatter: (tick: number | Date | string) => (typeof tick === "number" ? writeTick(tick) : String(tick)),
        },
      },
    },
    height: CHART_HEIGHT[size],
    theme: CHART_THEME[theme ?? "white"] ?? ChartTheme.WHITE,
    toolbar: { enabled: false },
    // Carbon Charts cuts a label past 16 characters by its length, which would cut an escaped one inside an
    // entity; the tooltip and the legend show each label whole.
    tooltip: {
      valueFormatter: (value: unknown) => (typeof value === "number" ? printed(value) : String(value)),
      truncation: { type: TruncationTypes.NONE },
    },
    // The tooltip's group row reads the dimension's name: Carbon Charts reads this translation
    // before `tooltip.groupLabel`, and it defaults to "Group". A series not cut has no group row (`charts.scss`).
    ...(cut && dimension !== undefined ? { locale: { translations: { group: chartText(dimension.name) } } } : {}),
    legend: { enabled: cut, clickable: false, position: LegendPositions.TOP, truncation: { type: TruncationTypes.NONE } },
    // Carbon's one-colour pairing for a single series, so it never shares a
    // hue with a category of a cut chart beside it; a status dimension's
    // support colours where colour carries a status.
    ...(cut ? (scale === undefined ? {} : { color: { scale } }) : { color: { pairing: { numberOfVariants: 1, option: 2 } } }),
    animations: false,
  } satisfies LineChartOptions & BarChartOptions & AreaChartOptions & StackedBarChartOptions;
  const data = metricChartData(result, rows);

  switch (kind) {
    case "line":
      return <LineChart data={data} options={options} />;
    case "area":
      return <AreaChart data={data} options={options} />;
    case "stacked":
      return cut ? <StackedBarChart data={data} options={options} /> : <SimpleBarChart data={data} options={options} />;
    case "bar":
      return cut ? <GroupedBarChart data={data} options={options} /> : <SimpleBarChart data={data} options={options} />;
  }
}

function MetricTable(props: {
  result: MetricResult;
  rows: readonly MetricRow[];
  dimension: MetricDimensionLabels | undefined;
  cut: boolean;
  format: MetricFormat | undefined;
  locale: string | undefined;
}): ReactNode {
  const { result, rows, dimension, cut, format, locale } = props;
  const headers = [
    { key: "period", header: "Period" },
    ...(cut && dimension !== undefined ? [{ key: "dimension", header: dimension.name }] : []),
    { key: "value", header: result.unit === "" ? "Value" : `Value (${result.unit})` },
  ];
  const tableRows = rows.map((row) => ({
    id: row.id,
    period: row.period,
    dimension: row.dimension ?? "",
    value: formatMetricValue(row.value, locale, format),
  }));

  return (
    <DataTable rows={tableRows} headers={headers} size="sm">
      {({ rows: shown, headers: columns, getTableProps, getRowProps }) => (
        <TableContainer>
          <Table {...getTableProps()} aria-label={result.label}>
            <TableHead>
              <TableRow>
                {/* Not sortable: the rows keep the metric's order, the chart's order. */}
                {columns.map((header) => (
                  <TableHeader key={header.key} {...(header.key === "value" ? { className: "as-ds-numeric" } : {})}>
                    {header.header}
                  </TableHeader>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {shown.map((row) => {
                const { key, ...rowProps } = getRowProps({ row });
                return (
                  <TableRow key={key} {...rowProps} data-cf="metric-row">
                    {row.cells.map((cell) => (
                      <TableCell
                        key={cell.id}
                        data-cf={`metric-${cell.info.header}`}
                        {...(cell.info.header === "value" ? { className: "as-ds-numeric" } : {})}
                      >
                        {cell.value as string}
                      </TableCell>
                    ))}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </DataTable>
  );
}

/** The members of the page's font set the redraw reads; absent where there is no document. */
interface PageFonts {
  status: string;
  ready: Promise<unknown>;
}

/** The members of the chart's holder the mark writes. */
interface MarkedNode {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/**
 * Draws `drawn` as `kind` again once the page's webfonts have loaded, when it
 * was drawn while they loaded, and marks `holder` `data-awaiting-fonts` until
 * then. Read in a layout effect, in the task the chart drew in, since the
 * draw's own text measuring is what starts a font loading. The redraw is a
 * render, which hands Carbon Charts new options; the mark comes off in the
 * same commit.
 */
function useRedrawOnFonts(holder: RefObject<HTMLDivElement | null>, drawn: MetricResult | undefined, kind: Shown): void {
  const [fontsLoaded, redraw] = useReducer((count: number) => count + 1, 0);
  useLayoutEffect(() => {
    const fonts = (globalThis as { document?: { fonts?: PageFonts } }).document?.fonts;
    const node = holder.current as unknown as MarkedNode | null;
    if (drawn === undefined || fonts === undefined || node === null || fonts.status === "loaded") return;
    node.setAttribute("data-awaiting-fonts", "");
    let live = true;
    void fonts.ready.then(() => {
      if (live) redraw();
    });
    return () => {
      live = false;
      node.removeAttribute("data-awaiting-fonts");
    };
  }, [holder, drawn, kind, fontsLoaded]);
}

/** The members of the chart's holder and its window the width reads, typed without the DOM library. */
interface SizedNode {
  clientWidth: number;
  ownerDocument: { defaultView: SizedView | null };
}

interface SizedView {
  ResizeObserver?: new (report: () => void) => { observe(node: SizedNode): void; disconnect(): void };
}

/**
 * The chart holder's width in px, read before paint and again whenever it
 * resizes, which the bottom axis thins its labels to; read again for each
 * series drawn, since an empty series renders no holder. `undefined` until
 * read (a server render) or while the holder has no width (a hidden tab),
 * when every label is drawn.
 */
function useHolderWidth(holder: RefObject<HTMLDivElement | null>, drawn: MetricResult | undefined): number | undefined {
  const [width, setWidth] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const node = holder.current as unknown as SizedNode | null;
    if (drawn === undefined || node === null) return undefined;
    const measure = (): void => {
      setWidth(node.clientWidth > 0 ? node.clientWidth : undefined);
    };
    measure();
    const view = node.ownerDocument.defaultView;
    if (typeof view?.ResizeObserver !== "function") return undefined;
    const resized = new view.ResizeObserver(measure);
    resized.observe(node);
    return () => {
      resized.disconnect();
    };
  }, [holder, drawn]);
  return width;
}

/** What the switch shows: one chart kind, or the table. */
type Shown = MetricChartKind | "table";

/** A metric's series as a chart, one switch from the other kinds it suits and the same rows as a table. */
export function MetricChart(props: MetricChartProps): ReactNode {
  refuseEscapeHatches("MetricChart", props);
  const kind = oneOf("MetricChart", "kind", METRIC_CHART_KINDS, props.kind);
  const kinds = (props.kinds ?? [kind]).map((each) => oneOf("MetricChart", "kinds", METRIC_CHART_KINDS, each));
  if (!kinds.includes(kind) || new Set(kinds).size !== kinds.length) {
    throw new DesignSystemRefusal(
      `<MetricChart> was given kinds ${JSON.stringify(kinds)} and kind "${kind}". ` +
        "`kinds` lists each kind the switch offers once, the one shown first among them.",
    );
  }
  const size = oneOf("MetricChart", "size", METRIC_CHART_SIZES, props.size ?? "md");
  const firstView = oneOf("MetricChart", "view", METRIC_VIEWS, props.view ?? "chart");
  // What the reader picked, and the `kind` it was picked under: a chart picked under another kind gives way to
  // the caller's new one, and the table stays.
  const [picked, setPicked] = useState<{ shown: Shown; under: MetricChartKind } | undefined>(undefined);
  if (picked !== undefined && picked.shown !== "table" && picked.under !== kind) setPicked({ shown: kind, under: kind });
  const first: Shown = picked === undefined && firstView === "table" ? "table" : kind;
  const kept = picked !== undefined && (picked.shown === "table" || (picked.under === kind && kinds.includes(picked.shown)));
  const shown: Shown = kept ? picked.shown : first;
  const drawn = props.state === undefined && shown !== "table" ? props.result : undefined;
  const holder = useRef<HTMLDivElement>(null);
  useRedrawOnFonts(holder, drawn, shown);
  const width = useHolderWidth(holder, drawn);

  if (props.state !== undefined) return <ScreenState state={props.state} />;

  const { result, grain, empty, dimension, format, locale, timeZone } = props;
  if (isEmptySeries(result)) {
    return <ScreenState state={{ kind: "empty", of: empty.of, firstStep: empty.firstStep }} />;
  }
  const rows = metricRows("MetricChart", result, grain, dimension, locale);
  const cut = rows.some((row) => row.dimension !== undefined);
  const options: readonly { name: Shown; text: string }[] = [
    ...(kinds.length === 1 ? [{ name: kind, text: "Chart" }] : kinds.map((each) => ({ name: each, text: KIND_LABEL[each] }))),
    { name: "table", text: "Table" },
  ];
  const view: MetricView = shown === "table" ? "table" : "chart";

  return (
    <div
      ref={holder}
      className="as-ds-metric-chart"
      data-cf="metric-chart"
      data-view={view}
      data-kind={shown === "table" ? undefined : shown}
      data-cut={cut ? "true" : "false"}
    >
      <TitledTile
        title={<MetricLabel type="heading-compact-02" result={result} timeZone={timeZone} locale={locale} />}
        aside={
          <ContentSwitcher
            size="sm"
            lowContrast
            selectedIndex={options.findIndex((option) => option.name === shown)}
            onChange={({ name }) => {
              const option = options.find((each) => each.name === name);
              if (option !== undefined) setPicked({ shown: option.name, under: kind });
            }}
          >
            {options.map((option) => (
              <Switch key={option.name} name={option.name} text={option.text} />
            ))}
          </ContentSwitcher>
        }
      >
        {shown === "table" ? (
          <MetricTable result={result} rows={rows} dimension={dimension} cut={cut} format={format} locale={locale} />
        ) : (
          <MetricGraph
            kind={shown}
            result={result}
            rows={rows}
            grain={grain}
            cut={cut}
            dimension={dimension}
            format={format}
            size={size}
            locale={locale}
            width={width}
          />
        )}
      </TitledTile>
    </div>
  );
}
