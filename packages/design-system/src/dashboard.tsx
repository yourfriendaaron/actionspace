/**
 * A dashboard as one page: `describe_dashboard`'s answer laid out on Carbon's
 * `Grid`, each panel its metric's `StatTile`, `MetricChart` or the chart's
 * table view. Carbon ships no dashboard, so this composes them
 * (`GUIDE.md` "Deviations", `DSN-14`).
 *
 * - Each panel loads and fails alone (`DSN-09`): its own loading, empty,
 *   error and denied states, so one failing metric never blanks the page. A
 *   panel refused at its metric call (a scope lost since `describe_dashboard`
 *   answered) shows its denied state.
 * - A refused or failed `describe_dashboard` is the whole page's state,
 *   mapped by code (`error-codes.ts`, `ERR-03`) and worded by the code's
 *   sentence, never the refusal's `detail` (`DSN-15`).
 * - It takes the answers the page fetched and computes nothing (`DSN-10`):
 *   it fetches nothing, and a panel's grain and dimension are the ones its
 *   input asked for.
 * - A panel not yet answered is headed by its metric's label from
 *   `describe_dashboard`, so the reader knows which number is loading or
 *   failed; an answered one is headed by the component's own label and its
 *   "What this counts" toggletip.
 * - The headline numbers lead: every tile panel is a cell of one
 *   `KeyNumberStrip` across the grid's width, in declared order. The charts
 *   and tables follow, each a `TitledTile`, two to a row on a wide screen in
 *   declared order; an odd last one takes its row. They sit on one Carbon
 *   grid, so every tile's edge is the page's left and right edge, with
 *   Carbon's row gap, the width of its gutter.
 * - Its title and summary lead it unless `titled` is false: inside a
 *   `PageTemplate`, the template carries them.
 * - No title element: a package cannot know the document outline.
 */

import type { ReactNode } from "react";
import { Column, Grid, Stack } from "@carbon/react";
import type { DescribeDashboard, MetricGrain, MetricResult } from "@yourfriendaaron/capability";
import { screenStateForRefusal } from "./error-codes.js";
import { KeyNumberStrip } from "./key-number-strip.js";
import { MetricChart } from "./metric-chart.js";
import type { MetricDimensionLabels, MetricEmptyCopy } from "./metric-rows.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";
import { StatTile } from "./stat-tile.js";
import { ScreenState, type ScreenStateDescriptor } from "./states.js";
import { TitledTile } from "./titled-tile.js";

/** `describe_dashboard`'s answer: the title, summary and the panels the reader may read. */
export type DashboardDescription = ReturnType<DescribeDashboard["output"]["parse"]>;

/** One panel as `describe_dashboard` names it. */
export type DashboardDescribedPanel = DashboardDescription["panels"][number];

/**
 * A refused call as the page read it from the error envelope (`ERR-02`):
 * the code the state is mapped by, its `detail` (written for a developer,
 * never shown: `DSN-15`), the correlation id an error shows and the seconds
 * an over-the-limit state waits.
 */
export interface DashboardRefusal {
  code: string;
  detail?: string;
  correlation_id: string | null;
  retry_after_seconds?: number;
}

/** What one panel's metric call has come to: in flight, answered or refused. */
export type DashboardPanelShown = { state: "loading" } | { result: MetricResult } | { refusal: DashboardRefusal };

/** The page's `describe_dashboard` call: in flight, refused, or its answer. */
export type DashboardDescribed = DashboardDescription | { state: "loading" } | { refusal: DashboardRefusal };

/**
 * The screen's words for one metric: its empty state, when a panel cuts it
 * its dimension (`DSN-07`), and where the records behind its key number are
 * listed, which links its tile's label.
 */
export interface DashboardPanelCopy {
  empty: MetricEmptyCopy;
  dimension?: MetricDimensionLabels;
  href?: string;
}

export interface DashboardProps {
  description: DashboardDescribed;
  /** One per `description.panels`, in its order. */
  panels: readonly DashboardPanelShown[];
  /** By metric capability name: every metric a panel shows. */
  copy: Readonly<Record<string, DashboardPanelCopy>>;
  /** The reader's IANA zone: the zone `describe_dashboard` was asked in, and the one "As of" is read in. */
  timeZone: string;
  /** A BCP 47 tag for dates and numbers; defaults to the reader's. */
  locale?: string;
  /** Whether the dashboard's title and summary lead it; false inside a `PageTemplate`, which carries them. Defaults to true. */
  titled?: boolean;
}

/** `DASHBOARD_PANELS_MAX` of `@yourfriendaaron/capability`, which this package imports types from only; a test pins the two equal. */
export const DASHBOARD_PANELS_LIMIT = 12;

/** @deprecated `screenStateForRefusal`, the one mapping, which this calls. */
export function refusalState(refusal: DashboardRefusal): ScreenStateDescriptor {
  return screenStateForRefusal(refusal);
}

/** `METRIC_GRAINS` of `@yourfriendaaron/capability`, pinned equal by a test. */
const GRAINS: readonly MetricGrain[] = ["day", "week", "month", "quarter"];

/** Charts and tables per row on a wide screen: 8 of Carbon's 16 columns each. */
const CHARTS_PER_ROW = 2;

function Panel(props: {
  panel: DashboardDescribedPanel;
  shown: DashboardPanelShown;
  copy: DashboardPanelCopy;
  timeZone: string;
  locale: string | undefined;
}): ReactNode {
  const { panel, shown, copy, timeZone, locale } = props;
  if (!("result" in shown)) {
    const state: ScreenStateDescriptor = "refusal" in shown ? screenStateForRefusal(shown.refusal) : { kind: "loading" };
    if (panel.view === "tile") {
      return (
        <Stack gap={3}>
          <p className="cds--type-label-01">{panel.label}</p>
          <ScreenState state={state} />
        </Stack>
      );
    }
    return (
      <TitledTile title={<p className="cds--type-heading-compact-02">{panel.label}</p>}>
        <ScreenState state={state} />
      </TitledTile>
    );
  }
  const { result } = shown;
  const shared = { result, empty: copy.empty, timeZone, ...(locale === undefined ? {} : { locale }) };
  if (panel.view === "tile") return <StatTile {...shared} {...(copy.href === undefined ? {} : { href: copy.href })} />;
  const grain = oneOf("Dashboard", `panels.${panel.metric}.input.grain`, GRAINS, panel.input["grain"] as MetricGrain);
  const dimension = copy.dimension === undefined ? {} : { dimension: copy.dimension };
  return panel.view === "chart" ? (
    <MetricChart {...shared} {...dimension} kind="line" grain={grain} view="chart" />
  ) : (
    <MetricChart {...shared} {...dimension} kind="bar" grain={grain} view="table" />
  );
}

/** The chart and table panels in rows of two, in declared order; an odd last one takes its row. */
function chartRowsOf(panels: readonly DashboardDescribedPanel[]): number[][] {
  const rows: number[][] = [];
  panels.forEach((panel, index) => {
    if (panel.view === "tile") return;
    const last = rows.at(-1);
    if (last !== undefined && last.length < CHARTS_PER_ROW) last.push(index);
    else rows.push([index]);
  });
  return rows;
}

/** One declared dashboard: its title and summary, its key numbers, then its charts and tables. */
export function Dashboard(props: DashboardProps): ReactNode {
  refuseEscapeHatches("Dashboard", props);
  const { description, panels, copy, timeZone, locale, titled = true } = props;
  if ("state" in description) return <ScreenState state={{ kind: "loading" }} />;
  if ("refusal" in description) return <ScreenState state={screenStateForRefusal(description.refusal)} />;

  const described = description.panels;
  if (described.length > DASHBOARD_PANELS_LIMIT) {
    throw new DesignSystemRefusal(
      `<Dashboard> was given ${String(described.length)} panels. A dashboard holds at most ${String(DASHBOARD_PANELS_LIMIT)}, ` +
        "one metric call each (CAP-17): declare a second dashboard.",
    );
  }
  if (panels.length !== described.length) {
    throw new DesignSystemRefusal(
      `<Dashboard> was given ${String(panels.length)} panel answers for ${String(described.length)} panels. ` +
        "Pass one per `description.panels`, in its order, each loading, answered or refused.",
    );
  }
  const copyOf = (panel: DashboardDescribedPanel): DashboardPanelCopy => {
    const found = Object.hasOwn(copy, panel.metric) ? copy[panel.metric] : undefined;
    if (found === undefined) {
      throw new DesignSystemRefusal(
        `<Dashboard> has no \`copy\` for the metric "${panel.metric}". DSN-09: a panel's empty state says what would be ` +
          "there and how the first one comes about, in the screen's words.",
      );
    }
    return found;
  };
  const panelAt = (index: number): ReactNode => {
    const panel = described[index]!;
    return <Panel panel={panel} shown={panels[index]!} copy={copyOf(panel)} timeZone={timeZone} locale={locale} />;
  };
  const tiles = described.flatMap((panel, index) => (panel.view === "tile" ? [index] : []));

  return (
    <div data-cf="dashboard">
      <Stack gap={5}>
        {titled ? (
          <Grid>
            <Column sm={4} md={8} lg={16}>
              <Stack gap={3}>
                <p className="cds--type-heading-04">{description.title}</p>
                <p className="cds--type-body-01 as-ds-quiet">{description.summary}</p>
              </Stack>
            </Column>
          </Grid>
        ) : null}
        <Grid withRowGap>
          {tiles.length === 0 ? null : (
            <Column sm={4} md={8} lg={16}>
              <KeyNumberStrip>
                {tiles.map((index) => (
                  <div key={index} data-cf="dashboard-panel" data-view="tile">
                    {panelAt(index)}
                  </div>
                ))}
              </KeyNumberStrip>
            </Column>
          )}
          {chartRowsOf(described).flatMap((row) =>
            row.map((index) => (
              <Column
                key={index}
                sm={4}
                md={8}
                lg={row.length === 1 ? 16 : 8}
                data-cf="dashboard-panel"
                data-view={described[index]!.view}
              >
                {panelAt(index)}
              </Column>
            )),
          )}
        </Grid>
      </Stack>
    </div>
  );
}
