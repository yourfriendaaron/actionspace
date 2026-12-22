/**
 * The billing overview page of a billing app, composed by hand from the
 * design system's blocks and Carbon's own components: `AppHeader` with
 * Billing the current section, `PageTemplate` with the page's status, its
 * actions and a `FilterBar`, then the panels on a condensed `Grid`.
 *
 * - The filters (period, dates, region, segment, status) narrow every panel.
 *   Each panel asks the app for its own answer with the filters in force, one
 *   query each, keyed by the filters, so each loads and fails alone
 *   (`DSN-09`) and a change of filter is a new answer from the app, never
 *   arithmetic on the page or in a block (`DSN-10`).
 * - The key numbers lead, each with its change and a sparkline; then
 *   invoiced against collected and the collection rate against its target;
 *   then where the money is stuck: by status over time beside the customers
 *   owing most, then by age beside the breakdown by region or segment; then
 *   the invoices.
 * - Each panel offers its other views through the low-contrast switch in its
 *   header. The invoices table is searchable, sortable and paged by the app,
 *   with batch actions, expandable rows and Carbon's row heights.
 *
 * Each story is one reader, answered by a stubbed `fetch` over synthetic
 * invoices; the routes are this story's, not a capability's
 * (`DashboardPage.stories.tsx` is the overview the metrics example's own
 * capabilities answer).
 */

import { Fragment, useMemo, useState, type ReactNode } from "react";
import {
  Column,
  ContentSwitcher,
  DataTable,
  DatePicker,
  DatePickerInput,
  Dropdown,
  Grid,
  InlineNotification,
  MultiSelect,
  Pagination,
  Stack,
  Switch,
  Table,
  TableBatchAction,
  TableBatchActions,
  TableBody,
  TableCell,
  TableContainer,
  TableExpandedRow,
  TableExpandHeader,
  TableExpandRow,
  TableHead,
  TableHeader,
  TableRow,
  TableSelectAll,
  TableSelectRow,
  TableToolbar,
  TableToolbarAction,
  TableToolbarContent,
  TableToolbarMenu,
  TableToolbarSearch,
  unstable__IconIndicator as IconIndicator,
} from "@carbon/react";
import { Download, RowExpand, SendAlt } from "@carbon/react/icons/index.js";
import { keepPreviousData, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricGrain, MetricResult } from "@yourfriendaaron/capability";
import { AppHeader } from "./app-header.js";
import { BarList, type BarListItem } from "./bar-list.js";
import { FilterBar, type AppliedFilter } from "./filter-bar.js";
import { KeyNumberStrip } from "./key-number-strip.js";
import { MetricChart } from "./metric-chart.js";
import type { MetricFormat, MetricTone } from "./metric-rows.js";
import { PageTemplate } from "./page-template.js";
import { Sparkline } from "./sparkline.js";
import { StatTile } from "./stat-tile.js";
import { ScreenState, type ScreenStateDescriptor } from "./states.js";
import { TitledTile } from "./titled-tile.js";
import { withDeadline } from "./live/deadline.js";
import { ZoneProvider } from "./zone.js";

// ---------------------------------------------------------------------------
// The page: what it asks for, and the screen's own words for the answers.
// ---------------------------------------------------------------------------

const LOCALE = "en-US";
/** The reader's stored zone, as the app would hold it: fixed, so every capture reads the same day. */
const READER_ZONE = "America/New_York";
const MONEY: MetricFormat = { style: "currency", currency: "USD", notation: "compact", minimumFractionDigits: 1, maximumFractionDigits: 1 };
const WHOLE_MONEY: MetricFormat = { style: "currency", currency: "USD", maximumFractionDigits: 0 };
const DAYS: MetricFormat = { maximumFractionDigits: 0 };
const PERCENT: MetricFormat = { style: "percent", maximumFractionDigits: 1 };

const REGION_LABEL: Record<string, string> = { emea: "EMEA", amer: "Americas", apac: "Asia Pacific" };
const SEGMENT_LABEL: Record<string, string> = { enterprise: "Enterprise", mid: "Mid-market", smb: "Small business" };
const STATUS_LABEL: Record<string, string> = { paid: "Paid", current: "Current", overdue: "Overdue", disputed: "Disputed" };
const STATUS_TONE: Record<string, MetricTone> = { current: "success", overdue: "error", disputed: "caution" };
const AGE_TONE: Record<string, MetricTone | undefined> = { current: undefined, d30: "error", d60: "error", d90: "error", older: "error" };

const PERIODS = [
  { id: "12m", label: "Last 12 months" },
  { id: "quarter", label: "This quarter" },
  { id: "last-quarter", label: "Last quarter" },
  { id: "ytd", label: "Year to date" },
  { id: "custom", label: "Custom range" },
] as const;
type PeriodId = (typeof PERIODS)[number]["id"];

interface Filters {
  period: PeriodId;
  /** The range a custom period covers, `YYYY-MM-DD`; the app answers the others' ranges. */
  from?: string;
  to?: string;
  regions: readonly string[];
  segments: readonly string[];
  statuses: readonly string[];
}

const NO_FILTERS: Filters = { period: "12m", regions: [], segments: [], statuses: [] };

const MEASURE = {
  name: "Measure",
  label: (value: string | null): string => (value === "collected" ? "Collected" : "Invoiced"),
};
const BY_STATUS = {
  name: "Status",
  label: (value: string | null): string => STATUS_LABEL[value ?? ""] ?? "No status",
  tone: (value: string | null): MetricTone => STATUS_TONE[value ?? ""] ?? "neutral",
};

/** The query parameters the filters in force are sent as. */
function filterParams(filters: Filters): Record<string, string> {
  return {
    period: filters.period,
    ...(filters.period === "custom" && filters.from !== undefined && filters.to !== undefined ? { from: filters.from, to: filters.to } : {}),
    ...(filters.regions.length === 0 ? {} : { region: filters.regions.join(",") }),
    ...(filters.segments.length === 0 ? {} : { segment: filters.segments.join(",") }),
    ...(filters.statuses.length === 0 ? {} : { status: filters.statuses.join(",") }),
  };
}

interface Api {
  /** A read; `signal` aborts it when a newer read supersedes it. */
  get<T>(path: string, params?: Record<string, string>, signal?: AbortSignal): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

function apiOf(fetch: typeof globalThis.fetch, origin: string): Api {
  // Every call waits under the live client's default deadline (`DSN-20`).
  const bounded = withDeadline(fetch);
  const read = async <T,>(response: Response): Promise<T> => {
    if (!response.ok) {
      // A blank id is no id to quote.
      const id = response.headers.get("x-correlation-id")?.trim() ?? "";
      throw new Refused(response.status, id === "" ? null : id);
    }
    return (await response.json()) as T;
  };
  return {
    get: async (path, params = {}, signal) =>
      read(await bounded(`${origin}${path}?${new URLSearchParams(params).toString()}`, { signal: signal ?? null })),
    post: async (path, body) =>
      read(await bounded(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })),
  };
}

/** A refusal the app answered, with the correlation id it gave to quote. */
class Refused extends Error {
  readonly correlationId: string | null;
  /** Whether it says the reader may no longer see the answer, as against one that passes. */
  readonly withdraws: boolean;
  constructor(status: number, correlationId: string | null) {
    super(`HTTP ${String(status)}`);
    this.correlationId = correlationId;
    this.withdraws = [401, 403, 404, 410].includes(status);
  }
}

/** What a panel shows of its read: the answer it holds, or the failure in its place. */
interface Answer<T> {
  data: T | undefined;
  isError: boolean;
  error: Error | null;
}

/**
 * One panel's answer, keyed by its resource type first, then its route and
 * the filters in force. A failure that passes rejects, so the answer already
 * shown stays; a refusal that withdraws it resolves, so it replaces it.
 */
function useAnswer<T>(api: Api, path: string, params: Record<string, string>): Answer<T> {
  const { data, isError, error } = useQuery({
    queryKey: ["invoice", path, params],
    queryFn: ({ signal }): Promise<T | Refused> =>
      api.get<T>(path, params, signal).catch((thrown: unknown) => {
        if (thrown instanceof Refused && thrown.withdraws) return thrown;
        throw thrown;
      }),
    // A change of filter keeps the last answer on screen until the new one is in.
    placeholderData: keepPreviousData,
  });
  return data instanceof Refused ? { data: undefined, isError: true, error: data } : { data: data as T | undefined, isError, error };
}

/** The state a panel shows while its answer is not in: loading, or the failure, with the app's correlation id when it answered. */
function pending(query: { isError: boolean; error: unknown }): ScreenStateDescriptor {
  return query.isError ? { kind: "error", correlationId: query.error instanceof Refused ? query.error.correlationId : null } : { kind: "loading" };
}

interface PanelProps {
  api: Api;
  params: Record<string, string>;
  origin: string;
}

/** A filter's option: the value the app takes and the words the reader reads. */
interface Option {
  id: string;
  label: string;
}

/** Props with their unset keys left out, as Carbon's typings ask of a spread. */
function defined<T extends object>(props: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(props).filter(([, value]) => value !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** A switch of views in a panel's header, Carbon's low-contrast one at the small size. */
function ViewSwitch<T extends string>(props: { label: string; views: readonly { id: T; text: string }[]; shown: T; onShow: (view: T) => void }): ReactNode {
  return (
    <ContentSwitcher
      size="sm"
      lowContrast
      aria-label={props.label}
      selectedIndex={props.views.findIndex((view) => view.id === props.shown)}
      onChange={({ name }) => {
        const picked = props.views.find((view) => view.id === name);
        if (picked !== undefined) props.onShow(picked.id);
      }}
    >
      {props.views.map((view) => (
        <Switch key={view.id} name={view.id} text={view.text} />
      ))}
    </ContentSwitcher>
  );
}

const panelTitle = (text: string): ReactNode => <p className="cds--type-heading-compact-02">{text}</p>;

// The key numbers.

interface Summary {
  count: number;
  /** Nothing issued in the period and nothing older still unpaid at its end: the filters leave no invoice to work. */
  empty: boolean;
  /** Null when the status filter leaves out paid invoices, so collection is not counted. */
  status: { label: string; outcome: "good" | "bad" | "neutral" } | null;
  period: { from: string; to: string; grain: MetricGrain };
  metrics: { invoiced: MetricResult; collected: MetricResult; outstanding: MetricResult; overdue: MetricResult; dso: MetricResult; disputed: MetricResult };
}

const KEY_NUMBERS = [
  { id: "invoiced", format: MONEY, empty: { of: "invoiced amount", firstStep: "An invoice issued in the period counts here." } },
  { id: "collected", format: MONEY, empty: { of: "collected amount", firstStep: "A payment received in the period counts here." } },
  { id: "outstanding", format: MONEY, empty: { of: "outstanding amount", firstStep: "An issued invoice counts here until it is paid." } },
  { id: "overdue", format: MONEY, empty: { of: "overdue amount", firstStep: "An unpaid invoice counts here once its due date passes." } },
  { id: "dso", format: DAYS, empty: { of: "days sales outstanding", firstStep: "Issue an invoice and this counts the days it takes to collect." } },
  { id: "disputed", format: MONEY, empty: { of: "disputed amount", firstStep: "An invoice a customer disputes counts here until it is settled." } },
] as const;

function KeyNumbers(props: { summary: ReturnType<typeof useAnswer<Summary>>; counted: boolean }): ReactNode {
  const data = props.summary.data;
  return (
    <KeyNumberStrip>
      {/* With paid invoices filtered out the collected amount is 0 by construction, so its tile is left out. */}
      {KEY_NUMBERS.filter((tile) => tile.id !== "collected" || props.counted).map((tile) =>
        data === undefined ? (
          <StatTile key={tile.id} state={pending(props.summary)} empty={tile.empty} />
        ) : (
          <StatTile
            key={tile.id}
            result={data.metrics[tile.id]}
            empty={tile.empty}
            format={tile.format}
            locale={LOCALE}
            trend={<Sparkline result={data.metrics[tile.id]} />}
          />
        ),
      )}
    </KeyNumberStrip>
  );
}

// Invoiced against collected, and the outstanding amount by status.

function TrendPanel(props: PanelProps & { path: string; grain: MetricGrain; kinds: readonly ("bar" | "line" | "area" | "stacked")[]; size?: "md" | "sm"; dimension: typeof MEASURE | typeof BY_STATUS; empty: { of: string; firstStep: string } }): ReactNode {
  const answer = useAnswer<MetricResult>(props.api, props.path, props.params);
  const [first] = props.kinds;
  const common = { kind: first!, kinds: props.kinds, grain: props.grain, empty: props.empty, dimension: props.dimension, format: MONEY, locale: LOCALE, size: props.size ?? "md" } as const;
  return answer.data === undefined ? <MetricChart {...common} state={pending(answer)} /> : <MetricChart {...common} result={answer.data} />;
}

// The collection rate against its target.

interface Collection {
  /** False when the status filter leaves out paid invoices: the rate would read 0 by construction. */
  counted: boolean;
  rate: number;
  previous: number;
  target: number;
  fell_due: number;
  collected: number;
  unpaid: number;
  /** Each region's rate, where the filters keep two or more. */
  by_region: { id: string; rate: number }[];
}

function CollectionPanel(props: PanelProps): ReactNode {
  const answer = useAnswer<Collection>(props.api, "/v1/billing/collection", props.params);
  const [view, setView] = useState<"meter" | "table">("meter");
  const data = answer.data;
  const percent = (value: number): string => new Intl.NumberFormat(LOCALE, PERCENT).format(value);
  const money = (value: number): string => new Intl.NumberFormat(LOCALE, WHOLE_MONEY).format(value);
  const compact = (value: number): string => new Intl.NumberFormat(LOCALE, MONEY).format(value);
  return (
    <TitledTile
      title={panelTitle("Collection rate")}
      aside={
        data?.counted === false ? undefined : (
          <ViewSwitch
            label="Collection rate views"
            views={[
              { id: "meter", text: "Bars" },
              { id: "table", text: "Table" },
            ]}
            shown={view}
            onShow={setView}
          />
        )
      }
    >
      {data === undefined ? (
        <ScreenState state={pending(answer)} />
      ) : !data.counted ? (
        <p className="cds--type-body-01 as-ds-quiet" data-cf="collection-not-counted">
          Not counted: the status filter leaves out paid invoices. Add Paid to the status filter, or clear it, to see the collection rate.
        </p>
      ) : view === "meter" ? (
        <Stack gap={5}>
          <div>
            <p className="cds--type-heading-05" data-cf="collection-rate">
              {percent(data.rate)}
            </p>
            <p className="cds--type-label-01 as-ds-quiet">
              Collected of what fell due in the period, against a target of {percent(data.target)}
            </p>
          </div>
          <BarList
            label="Collection rate against the target, in all and by region"
            items={[
              { id: "total", label: data.by_region.length === 0 ? "Collected" : "All regions", rate: data.rate },
              ...data.by_region.map((region) => ({ id: region.id, label: REGION_LABEL[region.id] ?? region.id, rate: region.rate })),
            ].map((row) => ({
              id: row.id,
              label: row.label,
              value: row.rate,
              meta: row.rate >= data.target ? "on target" : "behind target",
              tone: row.rate >= data.target ? "success" : "error",
            }))}
            max={1}
            target={data.target}
            format={PERCENT}
            locale={LOCALE}
            empty={{ of: "regions", firstStep: "A region with invoices that fell due counts here." }}
          />
          <Stack gap={2}>
            <p className="cds--type-body-compact-01">
              {compact(data.collected)} collected of {compact(data.fell_due)} that fell due
            </p>
            <p className="cds--type-body-compact-01">
              {compact(data.unpaid)} still unpaid <span className="as-ds-quiet">· {percent(data.previous)} in the previous period</span>
            </p>
          </Stack>
        </Stack>
      ) : (
        <Table size="xs" aria-label="Collection rate">
          <TableBody>
            {[
              ["Fell due in the period", money(data.fell_due)],
              ["Collected of it", money(data.collected)],
              ["Still unpaid", money(data.unpaid)],
              ["Collection rate", percent(data.rate)],
              ["Target", percent(data.target)],
              ["Previous period", percent(data.previous)],
            ].map(([label, value]) => (
              <TableRow key={label}>
                <TableCell>{label}</TableCell>
                <TableCell className="as-ds-numeric">{value}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </TitledTile>
  );
}

// Where the unpaid money is: by age, and by customer.

interface Ageing {
  buckets: { id: string; label: string; amount: number; count: number }[];
}

function AgeingPanel(props: PanelProps): ReactNode {
  const answer = useAnswer<Ageing>(props.api, "/v1/billing/ageing", props.params);
  const [view, setView] = useState<"amount" | "count">("amount");
  const data = answer.data;
  const items: BarListItem[] = (data?.buckets ?? []).map((bucket) => ({
    id: bucket.id,
    label: bucket.label,
    value: view === "amount" ? bucket.amount : bucket.count,
    ...(AGE_TONE[bucket.id] === undefined ? {} : { tone: AGE_TONE[bucket.id]! }),
    ...(view === "amount" ? { meta: `${String(bucket.count)} invoices` } : {}),
  }));
  return (
    <TitledTile
      title={panelTitle("Unpaid by age")}
      aside={
        <ViewSwitch
          label="Unpaid by age views"
          views={[
            { id: "amount", text: "Amount" },
            { id: "count", text: "Invoices" },
          ]}
          shown={view}
          onShow={setView}
        />
      }
    >
      {data === undefined ? (
        <ScreenState state={pending(answer)} />
      ) : (
        <BarList
          label={view === "amount" ? "Unpaid amount by days past due" : "Unpaid invoices by days past due"}
          items={items.every((item) => item.value === 0) ? [] : items}
          empty={{ of: "unpaid invoices", firstStep: "An issued invoice counts here, by how far past its due date it is, until it is paid." }}
          {...(view === "amount" ? { format: MONEY } : {})}
          locale={LOCALE}
        />
      )}
    </TitledTile>
  );
}

interface Customers {
  overdue: { id: string; name: string; region: string; amount: number; count: number }[];
  outstanding: { id: string; name: string; region: string; amount: number; count: number }[];
}

function CustomersPanel(props: PanelProps): ReactNode {
  const answer = useAnswer<Customers>(props.api, "/v1/billing/customers", props.params);
  const [view, setView] = useState<"overdue" | "outstanding">("overdue");
  const list = answer.data?.[view] ?? [];
  return (
    <TitledTile
      title={panelTitle("Top customers")}
      aside={
        <ViewSwitch
          label="Top customers views"
          views={[
            { id: "overdue", text: "Overdue" },
            { id: "outstanding", text: "Outstanding" },
          ]}
          shown={view}
          onShow={setView}
        />
      }
    >
      {answer.data === undefined ? (
        <ScreenState state={pending(answer)} />
      ) : (
        <BarList
          label={view === "overdue" ? "Customers by overdue amount" : "Customers by outstanding amount"}
          items={list.map((customer) => ({
            id: customer.id,
            label: customer.name,
            value: customer.amount,
            href: `${props.origin}/customers/${customer.id}`,
            meta: `${REGION_LABEL[customer.region] ?? "Other region"} · ${String(customer.count)} ${view === "overdue" ? "overdue" : "unpaid"}`,
            ...(view === "overdue" ? { tone: "error" as const } : {}),
          }))}
          empty={
            view === "overdue"
              ? { of: "customers with overdue invoices", firstStep: "A customer counts here once one of their invoices passes its due date unpaid." }
              : { of: "customers with unpaid invoices", firstStep: "A customer counts here while one of their invoices is unpaid." }
          }
          format={MONEY}
          locale={LOCALE}
        />
      )}
    </TitledTile>
  );
}

// The breakdown by region or segment.

interface BreakdownRow {
  id: string;
  invoiced: number;
  collected: number;
  rate: number | null;
  outstanding: number;
  overdue: number;
}

interface Breakdown {
  /** False when the status filter leaves out paid invoices: collected and its rate read 0 by construction, so they are left out. */
  counted: boolean;
  region: BreakdownRow[];
  segment: BreakdownRow[];
}

const BREAKDOWN_COLUMNS = [
  { key: "invoiced", header: "Invoiced" },
  { key: "collected", header: "Collected" },
  { key: "rate", header: "Collection rate" },
  { key: "outstanding", header: "Outstanding" },
  { key: "overdue", header: "Overdue" },
] as const;

function BreakdownPanel(props: PanelProps): ReactNode {
  const answer = useAnswer<Breakdown>(props.api, "/v1/billing/breakdown", props.params);
  const [chosen, setView] = useState<"region" | "segment" | null>(null);
  // One region and its total is no breakdown: until the reader picks, a single region opens on segments.
  const view = chosen ?? ((answer.data?.region.length ?? 0) > 2 ? "region" : "segment");
  const labels = view === "region" ? REGION_LABEL : SEGMENT_LABEL;
  const money = new Intl.NumberFormat(LOCALE, WHOLE_MONEY);
  const percent = new Intl.NumberFormat(LOCALE, PERCENT);
  const rows = answer.data?.[view] ?? [];
  const columns = BREAKDOWN_COLUMNS.filter((column) => answer.data?.counted !== false || (column.key !== "collected" && column.key !== "rate"));
  return (
    <TitledTile
      title={panelTitle(`By ${view}`)}
      aside={
        <ViewSwitch
          label="Breakdown views"
          views={[
            { id: "region", text: "Region" },
            { id: "segment", text: "Segment" },
          ]}
          shown={view}
          onShow={setView}
        />
      }
    >
      {answer.data === undefined ? (
        <ScreenState state={pending(answer)} />
      ) : rows.length === 0 ? (
        <ScreenState state={{ kind: "empty", of: "invoices in these filters", firstStep: "An invoice issued in the period counts here." }} />
      ) : (
        <TableContainer>
          <Table size="md" aria-label={`Billing by ${view}`}>
            <TableHead>
              <TableRow>
                <TableHeader>{view === "region" ? "Region" : "Segment"}</TableHeader>
                {columns.map((column) => (
                  <TableHeader key={column.key} className="as-ds-numeric">
                    {column.header}
                  </TableHeader>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>{row.id === "total" ? "Total" : (labels[row.id] ?? "Other")}</TableCell>
                  {columns.map((column) => (
                    <TableCell key={column.key} className="as-ds-numeric">
                      {column.key === "rate"
                        ? row.rate === null
                          ? "No value"
                          : percent.format(row.rate)
                        : money.format(row[column.key])}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </TitledTile>
  );
}

// The invoices.

interface InvoiceRow {
  id: string;
  number: string;
  customer: string;
  region: string;
  issued: string;
  due: string;
  amount: number;
  balance: number;
  status: "paid" | "current" | "overdue" | "disputed";
  days_overdue: number;
  contact: string;
  reminded: string | null;
  lines: { description: string; quantity: number; amount: number }[];
}

interface Invoices {
  total: number;
  /** Of the total, those issued in the period; the rest are older and still unpaid. */
  issued: number;
  rows: InvoiceRow[];
}

const INVOICE_HEADERS = [
  { key: "number", header: "Invoice" },
  { key: "customer", header: "Customer" },
  { key: "region", header: "Region" },
  { key: "issued", header: "Issued" },
  { key: "due", header: "Due" },
  { key: "amount", header: "Amount" },
  { key: "balance", header: "Balance" },
  { key: "status", header: "Status" },
] as const;
type InvoiceKey = (typeof INVOICE_HEADERS)[number]["key"];
const NUMERIC: ReadonlySet<string> = new Set(["amount", "balance"]);

const ROW_SIZES = [
  { id: "xs", text: "Extra small rows" },
  { id: "sm", text: "Small rows" },
  { id: "md", text: "Medium rows" },
] as const;
type RowSize = (typeof ROW_SIZES)[number]["id"];

const STATUS_KIND = { paid: "succeeded", current: "pending", overdue: "failed", disputed: "caution-major" } as const;

const calendarDate = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const onDate = (iso: string): string => calendarDate.format(new Date(`${iso}T00:00:00Z`));

function statusText(row: InvoiceRow): string {
  if (row.status !== "overdue") return STATUS_LABEL[row.status] ?? row.status;
  return `Overdue ${String(row.days_overdue)} ${row.days_overdue === 1 ? "day" : "days"}`;
}

function InvoiceDetail(props: { row: InvoiceRow }): ReactNode {
  const { row } = props;
  const money = new Intl.NumberFormat(LOCALE, WHOLE_MONEY);
  return (
    <div>
      <Stack gap={4}>
        <p className="cds--type-label-01 as-ds-quiet">
          Billing contact {row.contact} · Net 30 · {row.reminded === null ? "No reminder sent" : `Last reminded ${onDate(row.reminded)}`}
        </p>
        <Table size="xs" aria-label={`Lines of ${row.number}`}>
          <TableHead>
            <TableRow>
              <TableHeader>Line</TableHeader>
              <TableHeader className="as-ds-numeric">Quantity</TableHeader>
              <TableHeader className="as-ds-numeric">Amount</TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {row.lines.map((line) => (
              <TableRow key={line.description}>
                <TableCell>{line.description}</TableCell>
                <TableCell className="as-ds-numeric">{line.quantity}</TableCell>
                <TableCell className="as-ds-numeric">{money.format(line.amount)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Stack>
    </div>
  );
}

function InvoicesPanel(props: PanelProps): ReactNode {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: InvoiceKey; direction: "ASC" | "DESC" }>({ key: "status", direction: "DESC" });
  const filtersKey = JSON.stringify(props.params);
  const [paging, setPaging] = useState({ page: 1, size: 20, filters: filtersKey });
  // A change of filter starts the list again at its first page.
  const page = paging.filters === filtersKey ? paging : { page: 1, size: paging.size, filters: filtersKey };
  const setPage = (next: { page: number; size: number } | ((current: { page: number; size: number }) => { page: number; size: number })): void =>
    setPaging({ ...(typeof next === "function" ? next(page) : next), filters: filtersKey });
  const [rowSize, setRowSize] = useState<RowSize>("sm");
  const [sent, setSent] = useState<number | undefined>(undefined);
  const params = {
    ...props.params,
    ...(search === "" ? {} : { q: search }),
    sort: sort.key,
    direction: sort.direction,
    page: String(page.page),
    size: String(page.size),
  };
  const answer = useAnswer<Invoices>(props.api, "/v1/billing/invoices", params);
  const data = answer.data;
  const byId = new Map((data?.rows ?? []).map((row) => [row.id, row]));
  const tableRows = (data?.rows ?? []).map((row) => ({
    id: row.id,
    number: row.number,
    customer: row.customer,
    region: row.region,
    issued: row.issued,
    due: row.due,
    amount: row.amount,
    balance: row.balance,
    status: row.status,
  }));
  const money = new Intl.NumberFormat(LOCALE, WHOLE_MONEY);
  const remind = async (ids: readonly string[]): Promise<void> => {
    const answered = await props.api.post<{ sent: number }>("/v1/billing/reminders", { invoices: ids });
    setSent(answered.sent);
  };
  const sortBy = (key: InvoiceKey): void => {
    setSort((current) => ({ key, direction: current.key === key && current.direction === "ASC" ? "DESC" : "ASC" }));
    setPage((current) => ({ ...current, page: 1 }));
  };
  const cell = (key: string, value: unknown, row: InvoiceRow | undefined): ReactNode => {
    if (row === undefined) return String(value);
    switch (key) {
      case "region":
        return REGION_LABEL[row.region] ?? "Other region";
      case "issued":
        return onDate(row.issued);
      case "due":
        return onDate(row.due);
      case "amount":
        return money.format(row.amount);
      case "balance":
        return money.format(row.balance);
      case "status":
        return <IconIndicator kind={STATUS_KIND[row.status]} label={statusText(row)} />;
      default:
        return String(value);
    }
  };

  return (
    <Stack gap={0}>
      {sent === undefined ? null : (
        <InlineNotification
          kind="success"
          lowContrast
          title="Reminders sent"
          subtitle={`to the billing contacts of ${String(sent)} ${sent === 1 ? "invoice" : "invoices"}.`}
          onClose={() => {
            setSent(undefined);
            return true;
          }}
        />
      )}
      <DataTable rows={tableRows} headers={[...INVOICE_HEADERS]} size={rowSize}>
        {({ rows, headers, getTableProps, getTableContainerProps, getToolbarProps, getBatchActionProps, getSelectionProps, getRowProps, getExpandHeaderProps, selectedRows }) => {
          const batch = getBatchActionProps();
          return (
            <TableContainer
              title="Invoices"
              description={
                data === undefined
                  ? "Issued in the period, or unpaid at its end"
                  : `${data.total.toLocaleString(LOCALE)} to work: ${data.issued.toLocaleString(LOCALE)} issued in the period, ${(data.total - data.issued).toLocaleString(LOCALE)} older and still unpaid; the longest overdue first`
              }
              {...getTableContainerProps()}
            >
              <TableToolbar {...getToolbarProps()} size="sm" aria-label="Invoice actions">
                <TableBatchActions {...batch}>
                  <TableBatchAction renderIcon={SendAlt} onClick={() => void remind(selectedRows.map((row) => row.id))}>
                    Send reminder
                  </TableBatchAction>
                  <TableBatchAction renderIcon={Download} onClick={() => globalThis.location.assign(`${props.origin}/billing/export?invoices=${selectedRows.map((row) => row.id).join(",")}`)}>
                    Export
                  </TableBatchAction>
                </TableBatchActions>
                <TableToolbarContent aria-hidden={batch.shouldShowBatchActions}>
                  <TableToolbarSearch
                    persistent
                    size="sm"
                    labelText="Search invoices"
                    placeholder="Search by invoice or customer"
                    value={search}
                    tabIndex={batch.shouldShowBatchActions ? -1 : 0}
                    onChange={(event) => {
                      setSearch(typeof event === "string" ? "" : event.target.value);
                      setPage((current) => ({ ...current, page: 1 }));
                    }}
                  />
                  <TableToolbarMenu renderIcon={RowExpand} iconDescription="Row height" tabIndex={batch.shouldShowBatchActions ? -1 : 0}>
                    {ROW_SIZES.map((size) => (
                      <TableToolbarAction key={size.id} onClick={() => setRowSize(size.id)}>
                        {size.text}
                      </TableToolbarAction>
                    ))}
                  </TableToolbarMenu>
                </TableToolbarContent>
              </TableToolbar>
              {data === undefined ? (
                <ScreenState state={pending(answer)} />
              ) : data.total === 0 ? (
                <ScreenState
                  state={{ kind: "empty", of: "invoices matching this search", firstStep: "Search by an invoice number or a customer's name, or clear the search." }}
                />
              ) : (
                <Table {...getTableProps()} aria-label="Invoices">
                  <TableHead>
                    <TableRow>
                      <TableExpandHeader {...getExpandHeaderProps()} />
                      <TableSelectAll {...defined(getSelectionProps())} />
                      {headers.map((header) => (
                        <TableHeader
                          key={header.key}
                          isSortable
                          isSortHeader={sort.key === header.key}
                          sortDirection={sort.key === header.key ? sort.direction : "NONE"}
                          onClick={() => sortBy(header.key as InvoiceKey)}
                          {...(NUMERIC.has(header.key) ? { className: "as-ds-numeric" } : {})}
                        >
                          {header.header}
                        </TableHeader>
                      ))}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {rows.map((row) => {
                      const { key, ...rowProps } = getRowProps({ row });
                      const invoice = byId.get(row.id);
                      return (
                        <Fragment key={key}>
                          <TableExpandRow {...rowProps}>
                            <TableSelectRow {...defined(getSelectionProps({ row }))} />
                            {row.cells.map((each) => (
                              <TableCell key={each.id} {...(NUMERIC.has(each.info.header) ? { className: "as-ds-numeric" } : {})}>
                                {cell(each.info.header, each.value, invoice)}
                              </TableCell>
                            ))}
                          </TableExpandRow>
                          {row.isExpanded && invoice !== undefined ? (
                            <TableExpandedRow colSpan={headers.length + 2}>
                              <InvoiceDetail row={invoice} />
                            </TableExpandedRow>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
              <Pagination
                size="sm"
                page={page.page}
                pageSize={page.size}
                pageSizes={[10, 20, 50]}
                totalItems={data?.total ?? 0}
                onChange={({ page: next, pageSize }) => setPage({ page: next, size: pageSize })}
              />
            </TableContainer>
          );
        }}
      </DataTable>
    </Stack>
  );
}

// The filters.

interface Scope {
  regions: string[];
  segments: string[];
  statuses: string[];
  unpaid: number;
  disputed: number;
}

/** A preset period's range as a sentence, "Nov 1, 2025 to Oct 31, 2026": a calendar date, so read in UTC. */
const RANGE_DAY = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const utcDay = (iso: string): Date => new Date(`${iso}T00:00:00Z`);

/** A calendar date as the date picker holds it: midnight, the reader's own. */
const pickerDate = (iso: string): Date => new Date(`${iso}T00:00:00`);
const isoDate = (date: Date): string =>
  `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

function BillingFilters(props: { filters: Filters; onChange: (filters: Filters) => void; scope: Scope | undefined; period: Summary["period"] | undefined; count: number | undefined }): ReactNode {
  const { filters, onChange, scope } = props;
  const options = (ids: readonly string[] | undefined, labels: Record<string, string>) => (ids ?? []).map((id) => ({ id, label: labels[id] ?? id }));
  const regions = options(scope?.regions, REGION_LABEL);
  const segments = options(scope?.segments, SEGMENT_LABEL);
  const statuses = options(scope?.statuses, STATUS_LABEL);
  const picked = (all: readonly { id: string; label: string }[], ids: readonly string[]) => all.filter((item) => ids.includes(item.id));
  const named = (labels: Record<string, string>, ids: readonly string[]): string => ids.map((id) => labels[id] ?? id).join(", ");
  const applied: AppliedFilter[] = [
    ...(filters.regions.length === 0 ? [] : [{ id: "region", label: `Region: ${named(REGION_LABEL, filters.regions)}`, onRemove: () => onChange({ ...filters, regions: [] }) }]),
    ...(filters.segments.length === 0 ? [] : [{ id: "segment", label: `Segment: ${named(SEGMENT_LABEL, filters.segments)}`, onRemove: () => onChange({ ...filters, segments: [] }) }]),
    ...(filters.statuses.length === 0 ? [] : [{ id: "status", label: `Status: ${named(STATUS_LABEL, filters.statuses)}`, onRemove: () => onChange({ ...filters, statuses: [] }) }]),
  ];
  const range = filters.period === "custom" && filters.from !== undefined && filters.to !== undefined ? { from: filters.from, to: filters.to } : props.period;
  const multi = (ids: readonly string[]) => ({ type: "inline", size: "sm", label: ids.length === 0 ? "All" : "selected", itemToString: (item: Option | null) => item?.label ?? "" }) as const;
  return (
    <FilterBar
      label="Billing filters"
      applied={applied}
      onClearAll={() => onChange(NO_FILTERS)}
      summary={props.count === undefined ? undefined : `${props.count.toLocaleString(LOCALE)} ${props.count === 1 ? "invoice" : "invoices"} issued`}
    >
      <Dropdown
        id="billing-period"
        type="inline"
        size="sm"
        titleText="Period"
        label="Period"
        items={[...PERIODS]}
        itemToString={(item) => item?.label ?? ""}
        selectedItem={PERIODS.find((period) => period.id === filters.period) ?? PERIODS[0]}
        onChange={({ selectedItem }) => {
          const period = selectedItem?.id ?? "12m";
          onChange(period === "custom" && range !== undefined ? { ...filters, period, from: range.from, to: range.to } : { ...filters, period });
        }}
      />
      {filters.period === "custom" ? (
        <DatePicker
          datePickerType="range"
          dateFormat="m/d/Y"
          {...(range === undefined ? {} : { value: [pickerDate(range.from), pickerDate(range.to)] })}
          onChange={(dates) => {
            const [from, to] = dates;
            if (from !== undefined && to !== undefined) onChange({ ...filters, period: "custom", from: isoDate(from), to: isoDate(to) });
          }}
        >
          <DatePickerInput id="billing-from" size="sm" labelText="From" hideLabel placeholder="mm/dd/yyyy" />
          <DatePickerInput id="billing-to" size="sm" labelText="To" hideLabel placeholder="mm/dd/yyyy" />
        </DatePicker>
      ) : range === undefined ? null : (
        <p className="cds--type-body-compact-01 as-ds-quiet" data-cf="period-range">
          {RANGE_DAY.format(utcDay(range.from))} to {RANGE_DAY.format(utcDay(range.to))}
        </p>
      )}
      <MultiSelect
        id="billing-region"
        titleText="Region"
        {...multi(filters.regions)}
        items={regions}
        selectedItems={picked(regions, filters.regions)}
        onChange={({ selectedItems }) => onChange({ ...filters, regions: (selectedItems ?? []).flatMap((item) => (item === null ? [] : [item.id])) })}
      />
      <MultiSelect
        id="billing-segment"
        titleText="Segment"
        {...multi(filters.segments)}
        items={segments}
        selectedItems={picked(segments, filters.segments)}
        onChange={({ selectedItems }) => onChange({ ...filters, segments: (selectedItems ?? []).flatMap((item) => (item === null ? [] : [item.id])) })}
      />
      <MultiSelect
        id="billing-status"
        titleText="Status"
        {...multi(filters.statuses)}
        items={statuses}
        selectedItems={picked(statuses, filters.statuses)}
        onChange={({ selectedItems }) => onChange({ ...filters, statuses: (selectedItems ?? []).flatMap((item) => (item === null ? [] : [item.id])) })}
      />
    </FilterBar>
  );
}

// The page.

interface BillingOverviewPageProps {
  /** The browser's `fetch`, signed in to the app. */
  fetch: typeof globalThis.fetch;
  /** The app's origin; the routes are relative to it. */
  origin: string;
  /** The filters the page opens with, as a saved link would carry them. */
  initial?: Partial<Filters>;
}

function BillingOverview(props: BillingOverviewPageProps): ReactNode {
  const { fetch, origin } = props;
  const api = useMemo(() => apiOf(fetch, origin), [fetch, origin]);
  const [filters, setFilters] = useState<Filters>({ ...NO_FILTERS, ...props.initial });
  const params = filterParams(filters);
  const scope = useAnswer<Scope>(api, "/v1/billing/scope", {});
  const summary = useAnswer<Summary>(api, "/v1/billing/summary", params);
  const grain = summary.data?.period.grain ?? "month";
  const panel = { api, params, origin };
  const nothing = summary.data?.empty === true;
  const counted = filters.statuses.length === 0 || filters.statuses.includes("paid");

  return (
    <>
      <AppHeader
        brand={{ name: "northwind finance", href: `${origin}/`, logoSrc: PLACEHOLDER_LOGO, logoWidth: 64 }}
        tabs={[
          { label: "Home", href: `${origin}/` },
          { label: "Billing", href: `${origin}/billing`, current: true },
          { label: "Payments", href: `${origin}/payments` },
          { label: "Customers", href: `${origin}/customers` },
          { label: "Reports", href: `${origin}/reports` },
          { label: "Approvals", href: `${origin}/approvals`, count: 4, countLabel: "waiting" },
        ]}
        subTabs={[
          { label: "Overview", href: `${origin}/billing`, current: true },
          { label: "Invoices", href: `${origin}/billing/invoices` },
          { label: "Disputes", href: `${origin}/billing/disputes`, ...(scope.data === undefined ? {} : { count: scope.data.disputed, countLabel: "open" }) },
          { label: "Credit notes", href: `${origin}/billing/credit-notes` },
          { label: "Subscriptions", href: `${origin}/billing/subscriptions` },
        ]}
        settingsHref={`${origin}/settings`}
        signOutAction="/auth/logout"
      />
      <PageTemplate
        title="Billing overview"
        {...(summary.data === undefined || summary.data.status === null || nothing ? {} : { status: summary.data.status })}
        primaryAction={{ label: "Create invoice", href: `${origin}/billing/invoices/new` }}
        secondaryActions={[{ label: "Export", href: `${origin}/billing/export?${new URLSearchParams(params).toString()}` }]}
        filters={<BillingFilters filters={filters} onChange={setFilters} scope={scope.data} period={summary.data?.period} count={summary.data?.count} />}
      >
        {nothing ? (
          <Grid>
            <Column sm={4} md={8} lg={16}>
              <ScreenState
                state={{
                  kind: "empty",
                  of: "invoices matching these filters",
                  firstStep: "Remove a filter above, or clear them all, to count the invoices they leave out.",
                }}
              />
            </Column>
          </Grid>
        ) : (
          <Grid condensed withRowGap>
            <Column sm={4} md={8} lg={16}>
              <KeyNumbers summary={summary} counted={counted} />
            </Column>
            <Column sm={4} md={8} lg={10}>
              <TrendPanel
                {...panel}
                path="/v1/billing/metrics/invoiced-collected"
                grain={grain}
                kinds={["bar", "line", "area"]}
                dimension={MEASURE}
                empty={{ of: "invoiced or collected amounts", firstStep: "An invoice issued or paid in the period counts here." }}
              />
            </Column>
            <Column sm={4} md={8} lg={6}>
              <CollectionPanel {...panel} />
            </Column>
            <Column sm={4} md={8} lg={10}>
              <TrendPanel
                {...panel}
                path="/v1/billing/metrics/outstanding-by-status"
                grain={grain}
                kinds={["stacked", "area"]}
                size="sm"
                dimension={BY_STATUS}
                empty={{ of: "outstanding amounts", firstStep: "An issued invoice counts here, by its status, until it is paid." }}
              />
            </Column>
            <Column sm={4} md={8} lg={6}>
              <CustomersPanel {...panel} />
            </Column>
            <Column sm={4} md={8} lg={6}>
              <AgeingPanel {...panel} />
            </Column>
            <Column sm={4} md={8} lg={10}>
              <BreakdownPanel {...panel} />
            </Column>
            <Column sm={4} md={8} lg={16}>
              <InvoicesPanel {...panel} />
            </Column>
          </Grid>
        )}
      </PageTemplate>
    </>
  );
}

/** The billing overview page. Not exported: every named export of a story file is a story. */
function BillingOverviewPage(props: BillingOverviewPageProps): ReactNode {
  // The app's own query client; one per story here, so no story reads another's answers.
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={queryClient}>
      <ZoneProvider timeZone={READER_ZONE}>
        <BillingOverview {...props} />
      </ZoneProvider>
    </QueryClientProvider>
  );
}

/**
 * A neutral placeholder wordmark, monochrome as an adopter's logo is: a mark
 * and three bars standing for letters. No adopter's artwork.
 */
const PLACEHOLDER_LOGO = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="16" viewBox="0 0 64 16">' +
    '<circle cx="8" cy="8" r="7"/>' +
    '<rect x="20" y="3" width="12" height="10" rx="2"/>' +
    '<rect x="35" y="3" width="12" height="10" rx="2"/>' +
    '<rect x="50" y="3" width="12" height="10" rx="2"/>' +
    "</svg>",
)}`;

const meta = {
  component: BillingOverviewPage,
  title: "Metrics/BillingOverviewPage",
} satisfies Meta<typeof BillingOverviewPage>;

export default meta;
type Story = StoryObj<typeof meta>;

// ---------------------------------------------------------------------------
// The app's routes: synthetic invoices, answered per reader and per filter.
// ---------------------------------------------------------------------------

const ORIGIN = "https://billing.example";
const AS_OF = "2026-11-01T09:30:00.000Z";
const DAY_MS = 86_400_000;
const toDay = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const toIso = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);
const TODAY = toDay("2026-10-31");
const TARGET = 0.9;

type Region = "emea" | "amer" | "apac";
type Segment = "enterprise" | "mid" | "smb";
type Status = InvoiceRow["status"];

interface Customer {
  id: string;
  name: string;
  region: Region;
  segment: Segment;
  slowness: number;
}

interface Invoice {
  id: string;
  number: string;
  customer: Customer;
  issued: number;
  due: number;
  amount: number;
  paid: number | null;
  disputed: boolean;
  lines: { description: string; quantity: number; amount: number }[];
}

/** A seeded generator, so every run draws the same invoices. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const NAMES = [
  "Kestrel Foods", "Harbor Logistics", "Lumen Health", "Alder Analytics", "Brightwater Utilities", "Cobalt Freight",
  "Driftwood Hotels", "Ember Robotics", "Fieldstone Farms", "Granite Insurance", "Halcyon Media", "Ironleaf Software",
  "Juniper Clinics", "Keystone Builders", "Larkspur Retail", "Meridian Air", "Northgate Schools", "Orchid Telecom",
  "Pinecrest Legal", "Quarry Materials", "Redwood Pharma", "Saltmarsh Fisheries", "Tidewater Energy", "Upland Outfitters",
];
const LINE_ITEMS = ["Platform subscription", "Implementation services", "Support plan", "Usage overage", "Training", "Hardware lease"];
const SIZE: Record<Segment, [number, number]> = { enterprise: [18_000, 70_000], mid: [4_000, 18_000], smb: [400, 4_200] };

const INVOICES: readonly Invoice[] = (() => {
  const random = seeded(20_261_104);
  const customers: Customer[] = NAMES.map((name, index) => ({
    id: name.toLowerCase().replace(/[^a-z]+/g, "-"),
    name,
    region: (["emea", "amer", "apac"] as const)[index % 3]!,
    segment: (["enterprise", "mid", "smb"] as const)[Math.floor(index / 3) % 3]!,
    slowness: 0.7 + random() * 0.9,
  }));
  const invoices: Invoice[] = [];
  for (let month = 0; month < 27; month++) {
    const start = toDay(`${String(2024 + Math.floor((8 + month) / 12))}-${String(((8 + month) % 12) + 1).padStart(2, "0")}-01`);
    const next = toDay(`${String(2024 + Math.floor((9 + month) / 12))}-${String(((9 + month) % 12) + 1).padStart(2, "0")}-01`);
    const days = Math.min(next, TODAY + 1) - start;
    const count = Math.round((34 + random() * 12) * (days / (next - start)));
    for (let n = 0; n < count; n++) {
      const customer = customers[Math.floor(random() * customers.length)]!;
      const issued = start + Math.floor(random() * days);
      const [low, span] = SIZE[customer.segment];
      const amount = Math.round(((low + random() * span) * (1 + month * 0.012)) / 10) * 10;
      const disputed = customer.segment !== "smb" && random() < 0.045;
      const never = random() < 0.03;
      // Collection slows over the last months, so the period falls behind its target.
      const delay = Math.round((14 + random() * 38) * customer.slowness * (issued > toDay("2026-06-01") ? 1.25 : 1));
      const paidOn = issued + delay;
      const parts = 1 + Math.floor(random() * 3);
      const lines = LINE_ITEMS.slice(0, parts).map((description, index) => {
        const share = index === parts - 1 ? 1 - (parts - 1) * (1 / parts) : 1 / parts;
        return { description, quantity: 1 + Math.floor(random() * 4), amount: Math.round(amount * share) };
      });
      const seq = invoices.length;
      invoices.push({
        id: `inv-${String(20_000 + seq)}`,
        number: `INV-${String(20_000 + seq)}`,
        customer,
        issued,
        due: issued + 30,
        amount,
        paid: disputed || never || paidOn > TODAY ? null : paidOn,
        disputed,
        lines,
      });
    }
  }
  return invoices;
})();

const unpaidOn = (invoice: Invoice, day: number): boolean => invoice.issued <= day && (invoice.paid === null || invoice.paid > day);

function statusOn(invoice: Invoice, day: number): Status | null {
  if (invoice.issued > day) return null;
  if (!unpaidOn(invoice, day)) return "paid";
  if (invoice.disputed && invoice.due <= day) return "disputed";
  return invoice.due < day ? "overdue" : "current";
}

interface Range {
  from: number;
  to: number;
  grain: MetricGrain;
}

function monthStart(day: number, back = 0): number {
  const date = new Date(day * DAY_MS);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1) / DAY_MS;
}

/** The period's range and its grain, and the range before it of the same length. */
function periodOf(query: URLSearchParams): { range: Range; previous: Range } {
  const period = query.get("period") ?? "12m";
  const quarterStart = (day: number, back = 0): number => {
    const date = new Date(day * DAY_MS);
    return Date.UTC(date.getUTCFullYear(), Math.floor(date.getUTCMonth() / 3) * 3 - back * 3, 1) / DAY_MS;
  };
  let from: number;
  let to = TODAY;
  if (period === "custom" && query.get("from") !== null && query.get("to") !== null) {
    from = toDay(query.get("from")!);
    to = Math.min(TODAY, toDay(query.get("to")!));
  } else if (period === "quarter") from = quarterStart(TODAY);
  else if (period === "last-quarter") {
    from = quarterStart(TODAY, 1);
    to = quarterStart(TODAY) - 1;
  } else if (period === "ytd") from = Date.UTC(2026, 0, 1) / DAY_MS;
  else from = monthStart(TODAY, 11);
  const grain: MetricGrain = to - from > 120 ? "month" : "week";
  const length = to - from;
  return { range: { from, to, grain }, previous: { from: from - length - 1, to: from - 1, grain } };
}

/** The range's buckets: each starts on its grain's boundary, clipped to the range. */
function bucketsOf(range: Range): { key: string; start: number; end: number }[] {
  const buckets: { key: string; start: number; end: number }[] = [];
  let start = range.grain === "month" ? monthStart(range.from) : range.from - ((new Date(range.from * DAY_MS).getUTCDay() + 6) % 7);
  while (start <= range.to) {
    const next = range.grain === "month" ? monthStart(start, -1) : start + 7;
    buckets.push({ key: toIso(start), start: Math.max(start, range.from), end: Math.min(next - 1, range.to) });
    start = next;
  }
  return buckets;
}

const sum = (invoices: readonly Invoice[], keep: (invoice: Invoice) => boolean): number =>
  invoices.reduce((total, invoice) => total + (keep(invoice) ? invoice.amount : 0), 0);
const invoicedIn = (invoices: readonly Invoice[], from: number, to: number): number => sum(invoices, (i) => i.issued >= from && i.issued <= to);
const collectedIn = (invoices: readonly Invoice[], from: number, to: number): number =>
  sum(invoices, (i) => i.paid !== null && i.paid >= from && i.paid <= to);
const outstandingOn = (invoices: readonly Invoice[], day: number): number => sum(invoices, (i) => unpaidOn(i, day));
const inStatusOn = (invoices: readonly Invoice[], day: number, status: Status): number => sum(invoices, (i) => statusOn(i, day) === status);
const dsoOn = (invoices: readonly Invoice[], day: number): number | null => {
  const sales = invoicedIn(invoices, day - 89, day);
  return sales === 0 ? null : Math.round((outstandingOn(invoices, day) / sales) * 90);
};

const DEFINITIONS: Record<string, { label: string; unit: string; better: MetricResult["better"]; text: string }> = {
  invoiced: { label: "Invoiced", unit: "", better: "up", text: "The amount of the invoices issued in the period, counted on their issue date." },
  collected: { label: "Collected", unit: "", better: "up", text: "The amount of the payments received in the period, counted on the day they cleared." },
  outstanding: { label: "Outstanding", unit: "", better: "down", text: "The amount of the issued invoices not yet paid, at the period's end." },
  overdue: { label: "Overdue", unit: "", better: "down", text: "The amount of the unpaid invoices past their due date and not disputed, at the period's end." },
  dso: { label: "Days sales outstanding", unit: "days", better: "down", text: "The outstanding amount at the period's end, over the last 90 days' invoiced amount, times 90." },
  disputed: { label: "Disputed", unit: "", better: "down", text: "The amount of the invoices a customer disputes, at the period's end." },
};

function metric(id: string, value: number | null, previous: number | null, series: MetricResult["series"]): MetricResult {
  const definition = DEFINITIONS[id]!;
  return {
    label: definition.label,
    unit: definition.unit,
    better: definition.better,
    definition: { text: definition.text, owner: "Finance operations", version: 1 },
    as_of: AS_OF,
    visibility: "asker",
    value,
    previous,
    series,
  };
}

/** The reader's invoices the filters keep: the regions they work in, then region, segment and status at the period's end. */
function kept(query: URLSearchParams, readable: readonly Region[], to: number): Invoice[] {
  const list = (name: string): string[] => query.get(name)?.split(",").filter((value) => value !== "") ?? [];
  const regions = list("region");
  const segments = list("segment");
  const statuses = list("status");
  return INVOICES.filter(
    (invoice) =>
      readable.includes(invoice.customer.region) &&
      (regions.length === 0 || regions.includes(invoice.customer.region)) &&
      (segments.length === 0 || segments.includes(invoice.customer.segment)) &&
      (statuses.length === 0 || statuses.includes(statusOn(invoice, to) ?? "")),
  );
}

function summaryOf(invoices: readonly Invoice[], range: Range, previous: Range, counted: boolean): Summary {
  const buckets = bucketsOf(range);
  const issued = invoices.filter((i) => i.issued >= range.from && i.issued <= range.to);
  const empty = issued.length === 0 && invoices.every((i) => !unpaidOn(i, range.to));
  const series = (value: (bucket: { start: number; end: number }) => number | null): MetricResult["series"] =>
    empty ? [] : buckets.map((bucket) => ({ bucket: bucket.key, value: value(bucket) }));
  const flow = (id: string, of: (from: number, to: number) => number): MetricResult =>
    metric(id, empty ? null : of(range.from, range.to), of(previous.from, previous.to), series((b) => of(b.start, b.end)));
  const stock = (id: string, of: (day: number) => number | null): MetricResult =>
    metric(id, empty ? null : of(range.to), of(previous.to), series((b) => of(b.end)));
  const rate = collectionOf(invoices, range).rate;
  return {
    count: issued.length,
    empty,
    status: !counted ? null : rate >= TARGET ? { label: "Collection on target", outcome: "good" } : { label: "Collection behind target", outcome: "bad" },
    period: { from: toIso(range.from), to: toIso(range.to), grain: range.grain },
    metrics: {
      invoiced: flow("invoiced", (from, to) => invoicedIn(invoices, from, to)),
      collected: flow("collected", (from, to) => collectedIn(invoices, from, to)),
      outstanding: stock("outstanding", (day) => outstandingOn(invoices, day)),
      overdue: stock("overdue", (day) => inStatusOn(invoices, day, "overdue")),
      dso: stock("dso", (day) => dsoOn(invoices, day)),
      disputed: stock("disputed", (day) => inStatusOn(invoices, day, "disputed")),
    },
  };
}

function collectionOf(invoices: readonly Invoice[], range: Range): Omit<Collection, "counted" | "previous" | "target" | "by_region"> {
  const due = invoices.filter((i) => i.due >= range.from && i.due <= range.to);
  const fellDue = sum(due, () => true);
  const collected = sum(due, (i) => i.paid !== null && i.paid <= range.to);
  return { rate: fellDue === 0 ? 0 : collected / fellDue, fell_due: fellDue, collected, unpaid: fellDue - collected };
}

const AGES = [
  { id: "current", label: "Not yet due", from: -Infinity, to: 0 },
  { id: "d30", label: "1 to 30 days", from: 1, to: 30 },
  { id: "d60", label: "31 to 60 days", from: 31, to: 60 },
  { id: "d90", label: "61 to 90 days", from: 61, to: 90 },
  { id: "older", label: "Over 90 days", from: 91, to: Infinity },
] as const;

function customersOf(invoices: readonly Invoice[], keep: (invoice: Invoice) => boolean): Customers["overdue"] {
  const totals = new Map<string, { id: string; name: string; region: string; amount: number; count: number }>();
  for (const invoice of invoices) {
    if (!keep(invoice)) continue;
    const entry = totals.get(invoice.customer.id) ?? { id: invoice.customer.id, name: invoice.customer.name, region: invoice.customer.region, amount: 0, count: 0 };
    entry.amount += invoice.amount;
    entry.count += 1;
    totals.set(invoice.customer.id, entry);
  }
  return [...totals.values()].sort((a, b) => b.amount - a.amount).slice(0, 6);
}

function breakdownOf(invoices: readonly Invoice[], range: Range, key: (invoice: Invoice) => string, order: readonly string[]): BreakdownRow[] {
  const rows = [...order, "total"].flatMap((id) => {
    const group = id === "total" ? invoices : invoices.filter((invoice) => key(invoice) === id);
    if (group.length === 0) return [];
    const collection = collectionOf(group, range);
    return [
      {
        id,
        invoiced: invoicedIn(group, range.from, range.to),
        collected: collectedIn(group, range.from, range.to),
        rate: collection.fell_due === 0 ? null : collection.rate,
        outstanding: outstandingOn(group, range.to),
        overdue: inStatusOn(group, range.to, "overdue"),
      },
    ];
  });
  // A total only under two groups or more: under one it repeats the row above.
  return rows.length > 2 ? rows : rows.slice(0, 1);
}

const STATUS_RANK: Readonly<Record<Status, number>> = { paid: 0, current: 1, disputed: 2, overdue: 3 };

function invoicesOf(invoices: readonly Invoice[], range: Range, query: URLSearchParams): Invoices {
  const search = (query.get("q") ?? "").trim().toLowerCase();
  const rows: InvoiceRow[] = invoices
    // The invoices to work: issued in the period, or issued before it and still unpaid at its end.
    .filter((i) => i.issued <= range.to && (i.issued >= range.from || unpaidOn(i, range.to)))
    .filter((i) => search === "" || i.number.toLowerCase().includes(search) || i.customer.name.toLowerCase().includes(search))
    .map((i) => {
      const status = statusOn(i, range.to) ?? "current";
      return {
        id: i.id,
        number: i.number,
        customer: i.customer.name,
        region: i.customer.region,
        issued: toIso(i.issued),
        due: toIso(i.due),
        amount: i.amount,
        balance: unpaidOn(i, range.to) ? i.amount : 0,
        status,
        days_overdue: status === "overdue" ? range.to - i.due : 0,
        contact: `accounts@${i.customer.id}.example`,
        reminded: status === "overdue" && i.due + 7 <= range.to ? toIso(i.due + 7) : null,
        lines: i.lines,
      };
    });
  const key = (query.get("sort") ?? "due") as InvoiceKey;
  const direction = query.get("direction") === "DESC" ? -1 : 1;
  // Status sorts by how far it is from settled: the longest overdue last ascending, first descending.
  const urgency = (row: InvoiceRow): number => row.days_overdue * 10 + STATUS_RANK[row.status];
  rows.sort((a, b) => {
    const x = key === "status" ? urgency(a) : a[key];
    const y = key === "status" ? urgency(b) : b[key];
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * direction || a.number.localeCompare(b.number);
  });
  const size = Number(query.get("size") ?? "10");
  const page = Number(query.get("page") ?? "1");
  return { total: rows.length, issued: rows.filter((row) => toDay(row.issued) >= range.from).length, rows: rows.slice((page - 1) * size, page * size) };
}

/** One route's answer for a reader who works on the invoices of `readable`. */
function answer(path: string, query: URLSearchParams, readable: readonly Region[]): unknown {
  if (path === "/v1/billing/scope") {
    const mine = INVOICES.filter((i) => readable.includes(i.customer.region));
    return {
      regions: [...readable],
      segments: ["enterprise", "mid", "smb"],
      statuses: ["paid", "current", "overdue", "disputed"],
      unpaid: mine.filter((i) => unpaidOn(i, TODAY)).length,
      disputed: mine.filter((i) => statusOn(i, TODAY) === "disputed").length,
    } satisfies Scope;
  }
  const { range, previous } = periodOf(query);
  const invoices = kept(query, readable, range.to);
  const buckets = bucketsOf(range);
  const statuses = query.get("status")?.split(",").filter((value) => value !== "") ?? [];
  const counted = statuses.length === 0 || statuses.includes("paid");
  const none = !invoices.some((i) => (i.issued >= range.from && i.issued <= range.to) || unpaidOn(i, range.to));
  switch (path) {
    case "/v1/billing/summary":
      return summaryOf(invoices, range, previous, counted);
    case "/v1/billing/metrics/invoiced-collected":
      return {
        ...metric("invoiced", invoicedIn(invoices, range.from, range.to), invoicedIn(invoices, previous.from, previous.to), []),
        label: "Invoiced and collected",
        series: none
          ? []
          : buckets.flatMap((b) => [
              { bucket: b.key, dimension: "invoiced", value: invoicedIn(invoices, b.start, b.end) },
              { bucket: b.key, dimension: "collected", value: collectedIn(invoices, b.start, b.end) },
            ]),
      } satisfies MetricResult;
    case "/v1/billing/metrics/outstanding-by-status":
      return {
        ...metric("outstanding", outstandingOn(invoices, range.to), outstandingOn(invoices, previous.to), []),
        label: "Outstanding by status",
        series: none
          ? []
          : buckets.flatMap((b) =>
              (["current", "overdue", "disputed"] as const).filter((status) => statuses.length === 0 || statuses.includes(status)).map((status) => ({ bucket: b.key, dimension: status, value: inStatusOn(invoices, b.end, status) })),
            ),
      } satisfies MetricResult;
    case "/v1/billing/collection": {
      const regions = [...new Set(invoices.map((i) => i.customer.region))].sort();
      return {
        counted,
        ...collectionOf(invoices, range),
        previous: collectionOf(invoices, previous).rate,
        target: TARGET,
        by_region: regions.length < 2 ? [] : regions.map((region) => ({ id: region, rate: collectionOf(invoices.filter((i) => i.customer.region === region), range).rate })),
      } satisfies Collection;
    }
    case "/v1/billing/ageing": {
      const unpaid = invoices.filter((i) => unpaidOn(i, range.to));
      return {
        buckets: AGES.map((age) => {
          const inAge = unpaid.filter((i) => range.to - i.due >= age.from && range.to - i.due <= age.to);
          return { id: age.id, label: age.label, amount: sum(inAge, () => true), count: inAge.length };
        }),
      } satisfies Ageing;
    }
    case "/v1/billing/customers":
      return {
        overdue: customersOf(invoices, (i) => statusOn(i, range.to) === "overdue"),
        outstanding: customersOf(invoices, (i) => unpaidOn(i, range.to)),
      } satisfies Customers;
    case "/v1/billing/breakdown":
      return {
        counted,
        region: breakdownOf(invoices, range, (i) => i.customer.region, ["emea", "amer", "apac"]),
        segment: breakdownOf(invoices, range, (i) => i.customer.segment, ["enterprise", "mid", "smb"]),
      } satisfies Breakdown;
    case "/v1/billing/invoices":
      return invoicesOf(invoices, range, query);
    default:
      return undefined;
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(status >= 400 ? { "x-correlation-id": "req-7f3a9c2e" } : {}) } });

/** The app's routes for one reader: the regions whose invoices they work on. */
function reader(readable: readonly Region[]): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/v1/billing/reminders" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { invoices: string[] };
      return json({ sent: body.invoices.length });
    }
    const body = answer(url.pathname, url.searchParams, readable);
    return body === undefined ? json({ code: "not_found" }, 404) : json(body);
  }) as typeof globalThis.fetch;
}

const EVERY_REGION = ["emea", "amer", "apac"] as const;

/** billing-overview: a reader of every region's invoices, over the last 12 months, nothing narrowed. */
export const Overview: Story = { args: { fetch: reader(EVERY_REGION), origin: ORIGIN } };

/** billing-visibility: a reader who works on EMEA's invoices alone; every panel counts only that region. */
export const OneRegion: Story = { args: { fetch: reader(["emea"]), origin: ORIGIN } };

/** billing-filters: two regions' overdue and disputed invoices this year to date, read back as removable tags. */
export const Filtered: Story = {
  args: { fetch: reader(EVERY_REGION), origin: ORIGIN, initial: { period: "ytd", regions: ["emea", "amer"], statuses: ["overdue", "disputed"] } },
};

/** billing-no-results: filters no invoice matches: one empty state in place of the panels, naming the way back. */
export const NothingMatches: Story = {
  args: { fetch: reader(EVERY_REGION), origin: ORIGIN, initial: { segments: ["smb"], statuses: ["disputed"] } },
};
