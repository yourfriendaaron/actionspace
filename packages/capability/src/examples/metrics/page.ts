/**
 * The overdue-invoices page's calls and choices, with no framework in them:
 * the page (`packages/design-system/src/OverdueInvoicesPage.stories.tsx`
 * composes it from `StatTile`, `MetricChart` and Carbon) shows what these
 * return and decides nothing itself (`DSN-10`).
 *
 * - The period and grain the reader picks become the metric's own input, and
 *   the subscribe control's choices become `subscribe_metric`'s. Whether a
 *   number or an hour is acceptable is the capability's rule: an input it
 *   refuses comes back as its `invalid_input` issues, which the control shows
 *   beside the field they name.
 * - Every call goes through the app's REST routes (`api.md`), so the page
 *   reads exactly what the API, the MCP tool and the job read.
 * - A refusal is the problem document's code, detail, correlation id and
 *   wait, which the page maps to its `ScreenState` by code (`DSN-09`). A
 *   read a query cache holds goes through `answerOf` and shows through
 *   `heldOutcome`, so a passing failure behind an answer already shown leaves
 *   that answer in place, and a refusal withdrawing it replaces it for good.
 *
 * Imports only the leaf `metric-periods.ts`, which imports nothing, so the
 * page's bundle carries none of the server's code: the metric's answer is
 * written out here as the route returns it.
 */

import { localToday, resolvePeriod } from "../../metric-periods.js";
import type { MetricPresetPeriod } from "../../metric-periods.js";

/** The grains a metric reads by: `METRIC_GRAINS`. */
export type PageGrain = "day" | "week" | "month" | "quarter";

/** The metric's answer as the route returns it: `metricOutput`'s shape. */
export interface PageMetric {
  label: string;
  unit: string;
  better: "up" | "down" | "none";
  definition: { text: string; owner: string; version: number };
  /** The instant the numbers were true, ISO 8601 with offset. */
  as_of: string;
  visibility: "asker" | "all";
  value: number | null;
  previous: number | null;
  series: { bucket: string; dimension?: string | null; value: number | null }[];
}

/** Whether the reader may subscribe now, or must first grant the app consent on the kernel's page. */
export type SubscribeConsent = { readonly granted: true } | { readonly consent_url: string };

/** The metric the page shows and subscribes to. */
export const PAGE_METRIC = "count_overdue_invoices";

/** The periods the reader picks from: the one vocabulary dashboards read too. */
export { METRIC_PERIODS, localToday, resolvePeriod } from "../../metric-periods.js";
export type { MetricPresetPeriod } from "../../metric-periods.js";

export const PAGE_PERIOD_LABELS: Readonly<Record<MetricPresetPeriod, string>> = {
  this_month: "This month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  this_year: "This year",
};

/** The grains the reader picks from, in the metric's order. */
export const PAGE_GRAINS = ["day", "week", "month", "quarter"] as const satisfies readonly PageGrain[];

export const PAGE_GRAIN_LABELS: Readonly<Record<PageGrain, string>> = {
  day: "By day",
  week: "By week",
  month: "By month",
  quarter: "By quarter",
};

/** The local hours a scheduled subscription fires at. */
export const PAGE_HOURS: readonly number[] = Array.from({ length: 24 }, (_, hour) => hour);

/** What the page asks the metric: the period, the grain, the reader's zone, by region. */
export interface PageChoice {
  period: MetricPresetPeriod;
  grain: PageGrain;
  time_zone: string;
}

/** `count_overdue_invoices`'s input for the reader's choice: flat, as the GET route reads it. */
export function overdueInput(choice: PageChoice, now: Date): Record<string, string> {
  return {
    ...resolvePeriod(choice.period, localToday(now, choice.time_zone)),
    grain: choice.grain,
    time_zone: choice.time_zone,
    dimension: "region",
  };
}

/** The subscribe control's choices, as the reader typed them. */
export type SubscribeChoice =
  | { kind: "threshold"; direction: "above" | "below"; value: string }
  | { kind: "schedule"; every: "day" | "week" | "month"; hour: number };

/**
 * `subscribe_metric`'s input. A subscription watches this quarter to date
 * (grain `quarter`), whatever the chart shows. A blank number is sent as
 * `null`, so the capability's own refusal names the field.
 */
export function subscribeInput(choice: SubscribeChoice, time_zone: string): Record<string, unknown> {
  const trigger =
    choice.kind === "threshold"
      ? { kind: "threshold", direction: choice.direction, value: choice.value.trim() === "" ? null : Number(choice.value) }
      : { kind: "schedule", every: choice.every, hour: choice.hour };
  return { metric: PAGE_METRIC, input: { grain: "quarter" }, time_zone, trigger };
}

/** One of the reader's subscriptions, as `list_metric_subscriptions` returns it. */
export interface PageSubscription {
  id: string;
  metric: string;
  time_zone: string;
  trigger:
    | { kind: "schedule"; every: "day" | "week" | "month"; hour: number }
    | { kind: "threshold"; direction: "above" | "below"; value: number };
  state: "armed" | "crossed" | "ended";
  version: number;
  ended_reason: string | null;
}

/** A subscription as its list row says it, in the reader's words. */
export function describeSubscription(subscription: Pick<PageSubscription, "trigger" | "time_zone">): string {
  const t = subscription.trigger;
  if (t.kind === "threshold") return `When overdue invoices this quarter go ${t.direction} ${String(t.value)}`;
  const at = `${String(t.hour).padStart(2, "0")}:00 ${subscription.time_zone}`;
  const when = t.every === "day" ? "Every day" : t.every === "week" ? "Every Monday" : "On the 1st of every month";
  return `${when} at ${at}`;
}

/** One field the capability refused, by its input path. */
export interface PageIssue {
  path: string;
  message: string;
}

/** A refusal as the page reads it from the problem document (`ERR-01`). */
export interface PageRefusal {
  status: number;
  code: string;
  detail: string;
  correlation_id: string | null;
  retry_after_seconds?: number;
  issues?: readonly PageIssue[];
}

export type PageOutcome<T> = { readonly ok: T } | { readonly refused: PageRefusal };

/**
 * The marks `PageRefused` and `PageWithdrawn` carry, from the global symbol
 * registry, so `instanceof` reads one made by another copy of this module (an
 * app bundling two) as what it is.
 */
const REFUSED_MARK = Symbol.for("@yourfriendaaron/capability.PageRefused");
const WITHDRAWN_MARK = Symbol.for("@yourfriendaaron/capability.PageWithdrawn");

const marked = (value: unknown, mark: symbol): boolean =>
  typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[mark] === true;

/**
 * A read's passing refusal as a rejection. A query cache keeps the answer it
 * holds when its function rejects and replaces it when it resolves, so a
 * read run through a cache rejects on a failure that passes: a failed
 * refetch leaves the answer already shown on screen, and a failed first read
 * shows this refusal (`DSN-09`, `DSN-18`).
 */
export class PageRefused extends Error {
  static override [Symbol.hasInstance](value: unknown): boolean {
    return marked(value, REFUSED_MARK);
  }
  readonly refusal: PageRefusal;
  readonly [REFUSED_MARK] = true;
  constructor(refusal: PageRefusal) {
    super(refusal.code);
    this.name = "PageRefused";
    this.refusal = refusal;
  }
}

/**
 * A refusal saying the reader may no longer see what a read answered. A
 * query function resolves it, so it replaces the answer the cache holds, and
 * a later failure that passes keeps it in place of that answer.
 */
export class PageWithdrawn {
  static [Symbol.hasInstance](value: unknown): boolean {
    return marked(value, WITHDRAWN_MARK);
  }
  readonly refusal: PageRefusal;
  readonly [WITHDRAWN_MARK] = true;
  constructor(refusal: PageRefusal) {
    this.refusal = refusal;
  }
}

/**
 * The refusals that withdraw what a read answered, by status (a gateway's or
 * proxy's own page carries no problem document) or by the problem document's
 * code (a refusal relayed at another status). Every other failure (the app
 * unreached, a fault, a timeout, a limit) passes.
 */
const WITHDRAWING_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);
const WITHDRAWING_CODES: ReadonlySet<string> = new Set(["invalid_token", "forbidden", "not_found", "gone"]);

/**
 * A read's outcome as a query function returns it: its answer; a
 * `PageWithdrawn` for a refusal that withdraws it; or a `PageRefused`
 * rejection for a failure that passes.
 */
export async function answerOf<T>(outcome: Promise<PageOutcome<T>>): Promise<T | PageWithdrawn> {
  const settled = await outcome;
  if ("ok" in settled) return settled.ok;
  const { status, code } = settled.refused;
  if (WITHDRAWING_STATUSES.has(status) || WITHDRAWING_CODES.has(code)) return new PageWithdrawn(settled.refused);
  throw new PageRefused(settled.refused);
}

/** A read that rejected with something other than a refusal: an error with no correlation id to give. */
const FAILED_READ: PageRefusal = { status: 0, code: "internal_error", detail: "", correlation_id: null };

/**
 * Whether a read failed only because it was called off: its caller aborted
 * it (`AbortError`), or the query cache cancelled it (TanStack Query's
 * `CancelledError`, which a cancel that keeps no earlier state leaves as the
 * query's error).
 */
function cancelled(error: Error): boolean {
  return error.name === "AbortError" || (error.message === "CancelledError" && "revert" in error);
}

/**
 * What a screen shows for a read a query cache holds through `answerOf`:
 * what the last settled read gave, answer or withdrawal, kept through a
 * refetch that fails behind it; the failure when nothing has settled yet;
 * `undefined` while the first read is out, and when its caller aborted it
 * (a newer read superseded it), as that read has nothing to show.
 */
export function heldOutcome<T>(query: {
  readonly data?: T | PageWithdrawn | undefined;
  readonly error: Error | null;
}): PageOutcome<T> | undefined {
  if (query.data instanceof PageWithdrawn) return { refused: query.data.refusal };
  if (query.data !== undefined) return { ok: query.data };
  if (query.error === null || cancelled(query.error)) return undefined;
  return { refused: query.error instanceof PageRefused ? query.error.refusal : FAILED_READ };
}

/** The page's four calls. A read takes its query's `signal`, so a newer read aborts it (`DSN-20`). */
export interface MetricsPageClient {
  count(choice: PageChoice, signal?: AbortSignal): Promise<PageOutcome<PageMetric>>;
  subscriptions(signal?: AbortSignal): Promise<PageOutcome<{ items: PageSubscription[] }>>;
  /** Sends a reader with no stored consent to the kernel's consent page first. */
  subscribe(choice: SubscribeChoice, time_zone: string): Promise<PageOutcome<PageSubscription> | { readonly consent_url: string }>;
  end(subscription: Pick<PageSubscription, "id" | "version">): Promise<PageOutcome<PageSubscription>>;
}

export interface MetricsPageClientOptions {
  /**
   * The browser's `fetch`, signed in to the app: its session carries the
   * token. It carries the read deadline too: the live layer's `useLiveFetch()`,
   * or `withDeadline(fetch)` from `@yourfriendaaron/design-system/live` (`DSN-20`).
   */
  fetch: typeof globalThis.fetch;
  /** The app's origin; the routes are relative to it. */
  origin: string;
  /** The host's consent check for the signed-in reader (`subscribeConsent` on the server). */
  consent: () => Promise<SubscribeConsent>;
  now?: () => Date;
}

/** No request reached the app: there is no correlation id to show (`ERR-02`). */
const UNREACHED: PageRefusal = { status: 0, code: "service_unavailable", detail: "The app could not be reached.", correlation_id: null };

/** The code an access refusal with no problem document (a gateway's or proxy's own page) reads as, by its status. */
const ACCESS_CODES: Readonly<Record<number, string>> = { 401: "invalid_token", 403: "forbidden", 404: "not_found", 410: "gone" };

async function refusalOf(response: Response): Promise<PageRefusal> {
  const body = (await response.json().catch(() => ({}))) as Partial<{
    code: string;
    detail: string;
    correlation_id: string;
    retry_after_seconds: number;
    errors: { path: string; message: string }[];
  }>;
  return {
    status: response.status,
    code: typeof body.code === "string" ? body.code : (ACCESS_CODES[response.status] ?? "internal_error"),
    detail: typeof body.detail === "string" ? body.detail : "",
    correlation_id: typeof body.correlation_id === "string" ? body.correlation_id : null,
    ...(typeof body.retry_after_seconds === "number" ? { retry_after_seconds: body.retry_after_seconds } : {}),
    ...(Array.isArray(body.errors) ? { issues: body.errors.map((e) => ({ path: e.path, message: e.message })) } : {}),
  };
}

/** The request waited past its deadline: the app took too long, and there is no correlation id to show (`ERR-02`). */
const TIMED_OUT: PageRefusal = {
  status: 0,
  code: "gateway_timeout_upstream",
  detail: "The app took too long to answer.",
  correlation_id: null,
};

const timedOut = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && (cause as { name?: unknown }).name === "TimeoutError";

/** One call to a route of the app: its answer, or the refusal its problem document says. */
export type RouteCall = <T>(path: string, init?: RequestInit) => Promise<PageOutcome<T>>;

/**
 * The calls a page makes to the app's routes at `origin`, through the
 * browser's signed-in `fetch`, which carries the read deadline (`DSN-20`). A
 * call past its deadline is refused as `gateway_timeout_upstream`; one whose
 * caller aborted it (a newer read superseded it) rejects with the abort, as
 * there is nothing to show for it.
 */
export function routeCaller(options: { fetch: typeof globalThis.fetch; origin: string }): RouteCall {
  return async <T>(path: string, init?: RequestInit): Promise<PageOutcome<T>> => {
    const failed = (cause: unknown): PageOutcome<T> => {
      if (timedOut(cause)) return { refused: TIMED_OUT };
      if (init?.signal?.aborted === true) throw cause;
      return { refused: UNREACHED };
    };
    let response: Response;
    try {
      response = await options.fetch(new URL(path, options.origin), init);
    } catch (cause) {
      return failed(cause);
    }
    if (!response.ok) return { refused: await refusalOf(response) };
    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      // A body cut off by the deadline or the caller is that failure; a malformed one is a fault.
      if (timedOut(cause) || init?.signal?.aborted === true) return failed(cause);
      throw cause;
    }
    return { ok: body as T };
  };
}

/** The page's calls over the app's REST routes. */
export function createMetricsPageClient(options: MetricsPageClientOptions): MetricsPageClient {
  const now = options.now ?? (() => new Date());
  const call = routeCaller(options);
  const post = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    count: (choice, signal) =>
      call(`/v1/metrics/overdue-invoices?${new URLSearchParams(overdueInput(choice, now()))}`, { signal: signal ?? null }),
    subscriptions: (signal) => call("/v1/metric-subscriptions?state=active", { signal: signal ?? null }),
    async subscribe(choice, time_zone) {
      let consent: SubscribeConsent;
      try {
        consent = await options.consent();
      } catch {
        // The consent probe is a call like any other: no answer is no request reached (`ERR-02`).
        return { refused: UNREACHED };
      }
      if ("consent_url" in consent) return consent;
      return call("/v1/metric-subscriptions", post(subscribeInput(choice, time_zone)));
    },
    end: (subscription) =>
      call(`/v1/metric-subscriptions/${encodeURIComponent(subscription.id)}/end`, post({ expected_version: subscription.version })),
  };
}
