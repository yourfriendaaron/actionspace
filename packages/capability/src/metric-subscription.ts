/**
 * A metric subscription: a user's standing request to be told about one
 * metric, on a schedule or when it crosses a threshold. This module holds
 * the four notification kinds it stages (`NTF-02`), the five capabilities an
 * app registers for it, the store port they write through, and the pure
 * parts a scheduled evaluation reads: the fire times, the period a fire time
 * asks the metric for, and the state a result moves a subscription to.
 *
 * A subscription belongs to its subscriber alone: every capability declares
 * the owner form of visibility on `subscriber_sub` (`CAP-19`, `AUTHZ-10`), so
 * another principal's subscription answers `404`, and nobody subscribes
 * someone else. Subscribing records the identity the evaluation later runs
 * under: the subscriber, the acting principal, the correlation id and the
 * scopes checked (`IDN-07`).
 *
 * `record_metric_evaluation` is what a scheduled evaluation calls, under the
 * subscriber's delegated token, with the metric's result or the denial it
 * met. It is keyed (`CAP-23`) on the subscription and its scheduled fire
 * time (`metricEvaluationKey`), and in one unit it records the evaluation on
 * the subscription, compared and set on that fire time, and stages the
 * notification the evaluation owes (`NTF-03`). A threshold subscription
 * notifies on crossing and on recovery only; a value that stays past the line
 * sends nothing more. A denial ends the subscription and stages one
 * `metric.subscription_ended`, which carries no value.
 *
 * A notification's body carries the metric's value only when the metric's
 * `data_class` is at most `internal`, and its label alone above that
 * (`NTF-04`). Its one link is the app's page for the subscription (`NTF-05`).
 *
 * The PostgreSQL store, the migration and the due read are runtime-pg's
 * (`createPgMetricSubscriptions`); this module names no database.
 */

import { z } from "zod";
import { atLeast } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import type { QualifiedResourceType, RegisteredCapability } from "./descriptor.js";
import { Conflict, DomainError, Forbidden, InvalidInput, NotFound } from "./errors.js";
import type { ProblemIssue } from "./errors.js";
import type { InvocationContext, VisibilityPredicate } from "./invocation-context.js";
import { METRIC_GRAINS, METRIC_LABEL_MAX, isTimeZone, metricOf } from "./metric.js";
import type { MetricGrain } from "./metric.js";
import { defineNotificationKind } from "./notification-kind.js";
import type { NotificationKind } from "./notification-kind.js";
import { fitNotificationSubject } from "./notification.js";
import type { NotificationStagingPort } from "./notification.js";
import { listInput, listOutput, pageResult, pageWindow } from "./pagination.js";
import type { UnitHandle } from "./ports.js";
import type { Registry } from "./registry.js";
import { defineBuilt } from "./registry.js";

/** The spec's standing tolerance: the subscriptions one user holds on one app, ended ones aside. */
export const METRIC_SUBSCRIPTIONS_PER_USER = 20;

/** How often a scheduled subscription fires: daily, weekly on Monday, or monthly on the 1st, at a local hour. */
export const METRIC_SCHEDULE_EVERY = ["day", "week", "month"] as const;
export type MetricScheduleEvery = (typeof METRIC_SCHEDULE_EVERY)[number];

/** Which side of a threshold's line is past it. */
export const METRIC_THRESHOLD_DIRECTIONS = ["above", "below"] as const;
export type MetricThresholdDirection = (typeof METRIC_THRESHOLD_DIRECTIONS)[number];

/**
 * `armed`: due to notify on the next crossing, and every scheduled
 * subscription's state; `crossed`: past the line and told so, due to notify
 * on recovery; `ended`: never evaluated again.
 */
export const METRIC_SUBSCRIPTION_STATES = ["armed", "crossed", "ended"] as const;
export type MetricSubscriptionState = (typeof METRIC_SUBSCRIPTION_STATES)[number];

/**
 * Why a run was denied the metric: the subscriber lost its scope, revoked the
 * app's consent, or was deactivated; or the metric refused the stored input,
 * which no later run can change (a series past the cap, say).
 */
export const METRIC_DENIAL_REASONS = ["scope_lost", "consent_revoked", "subject_deactivated", "input_refused"] as const;
export type MetricDenialReason = (typeof METRIC_DENIAL_REASONS)[number];

/** Why a subscription ended: its subscriber ended it, or a run was denied. */
export const METRIC_SUBSCRIPTION_END_REASONS = ["subscriber_ended", ...METRIC_DENIAL_REASONS] as const;
export type MetricSubscriptionEndReason = (typeof METRIC_SUBSCRIPTION_END_REASONS)[number];

/**
 * How long a threshold subscription waits between evaluations: never more
 * often than the evaluation job's tick period, which the job's relation test
 * holds this to (`ARCH-22d`).
 */
export const METRIC_THRESHOLD_EVERY_SECONDS = 300;

/** A scheduled or threshold notice is stale after a day; an ended subscription's notice keeps a week. */
export const METRIC_NOTICE_TTL_SECONDS = 24 * 60 * 60;
export const METRIC_ENDED_NOTICE_TTL_SECONDS = 7 * 24 * 60 * 60;

/** The resource type every capability here declares; its domain is the kinds' (`CAP-27`). */
export const METRIC_SUBSCRIPTION_RESOURCE_TYPE: QualifiedResourceType = "metric.subscription";

/** The longest label, value or change a notice carries. */
const NOTICE_TEXT_MAX = METRIC_LABEL_MAX;

/** The input fields the subscription stores beside the period, which each evaluation fills in. */
const PERIOD_FIELDS: readonly string[] = ["start", "end", "time_zone"];

/** A stored input field: a filter's, the grain or the dimension. */
const InputValue = z.union([
  z.string().max(200),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string().max(200), z.number()])).max(50),
]);
export type MetricSubscriptionInputValue = z.infer<typeof InputValue>;
/** The schema of a stored input field, which the evaluation job's due read returns. */
export const MetricSubscriptionInputValueSchema: typeof InputValue = InputValue;

/**
 * The metric's input without its period: the grain, the dimension and the
 * declared filters, which the metric's own schema checks at subscribe.
 */
const StoredInput = z
  .record(z.string().regex(/^[a-z][a-z0-9_]*$/).max(64), InputValue)
  .refine((value) => Object.keys(value).length <= 20, "A metric's input holds at most 20 fields.");

const Schedule = z.strictObject({
  kind: z.literal("schedule"),
  every: z.enum(METRIC_SCHEDULE_EVERY),
  /** The local hour it fires at, in the subscription's time zone. */
  hour: z.number().int().min(0).max(23),
});
const Threshold = z.strictObject({
  kind: z.literal("threshold"),
  direction: z.enum(METRIC_THRESHOLD_DIRECTIONS),
  value: z.number().finite(),
});
const Trigger = z.discriminatedUnion("kind", [Schedule, Threshold]);
export type MetricSubscriptionTrigger = z.infer<typeof Trigger>;

const TimeZone = z.string().max(64).refine(isTimeZone, "Must be an IANA time zone name, such as Asia/Dubai or UTC.");

/** One subscription as a capability returns it. */
const Subscription = z.object({
  id: z.uuid(),
  subscriber_sub: z.string(),
  metric: z.string(),
  input: z.record(z.string(), InputValue),
  time_zone: z.string(),
  trigger: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("schedule"), every: z.enum(METRIC_SCHEDULE_EVERY), hour: z.number().int() }),
    z.object({ kind: z.literal("threshold"), direction: z.enum(METRIC_THRESHOLD_DIRECTIONS), value: z.number() }),
  ]),
  state: z.enum(METRIC_SUBSCRIPTION_STATES),
  version: z.number().int().positive(),
  next_fire_at: z.iso.datetime().nullable(),
  last_fire_at: z.iso.datetime().nullable(),
  ended_at: z.iso.datetime().nullable(),
  ended_reason: z.enum(METRIC_SUBSCRIPTION_END_REASONS).nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});

/** One subscription as the store holds it. */
export interface MetricSubscriptionRecord {
  id: string;
  subscriber_sub: string;
  /** The metric capability's name. */
  metric: string;
  input: Record<string, MetricSubscriptionInputValue>;
  time_zone: string;
  trigger: MetricSubscriptionTrigger;
  state: MetricSubscriptionState;
  version: number;
  /** When it is next due; null once ended. */
  next_fire_at: string | null;
  /** The scheduled fire time last recorded. */
  last_fire_at: string | null;
  /** `ARCH-24`: failed runs of the current fire time, the last one's code and when. */
  attempt_count: number;
  last_error: string | null;
  failed_at: string | null;
  ended_at: string | null;
  ended_reason: MetricSubscriptionEndReason | null;
  created_at: string;
  updated_at: string;
}

/** `IDN-07`. What subscribing records about who asked, which the evaluation runs under. */
export interface MetricSubscriptionOrigin {
  /** The acting principal: `principal.sub`. */
  principal_sub: string;
  correlation_id: string;
  /** The scopes checked: the subscription capability's and the metric's. */
  scopes: readonly string[];
}

/** What `subscribe_metric` hands the store. */
export interface NewMetricSubscription extends MetricSubscriptionOrigin {
  subscriber_sub: string;
  metric: string;
  input: Record<string, MetricSubscriptionInputValue>;
  time_zone: string;
  trigger: MetricSubscriptionTrigger;
  next_fire_at: string;
}

/** The fields an update may set; every update also moves `version` and `updated_at`. */
export interface MetricSubscriptionPatch {
  input?: Record<string, MetricSubscriptionInputValue>;
  time_zone?: string;
  trigger?: MetricSubscriptionTrigger;
  state?: MetricSubscriptionState;
  next_fire_at?: string | null;
  last_fire_at?: string;
  attempt_count?: number;
  last_error?: string | null;
  failed_at?: string | null;
  ended_at?: string;
  ended_reason?: MetricSubscriptionEndReason;
}

/** What an update compares before it sets: the caller's version, or the fire time and failed runs an evaluation read. */
export type MetricSubscriptionExpected =
  | { readonly version: number }
  | { readonly fire_at: string; readonly attempt_count: number };

/**
 * The store the capabilities write through, on the handler's unit. Every
 * read and update takes `ctx.visible` for the subscription's resource type
 * and applies it inside the statement: the subscriber's rows, or every row
 * under the bypass (`AUTHZ-13`); `undefined` admits none.
 */
export interface MetricSubscriptionStore {
  /** Inserts one subscription, or returns `"limit_reached"` when the subscriber already holds `limit` that are not ended. */
  create(tx: UnitHandle, subscription: NewMetricSubscription, limit: number): Promise<MetricSubscriptionRecord | "limit_reached">;
  find(tx: UnitHandle, visible: VisibilityPredicate | undefined, id: string): Promise<MetricSubscriptionRecord | undefined>;
  /** The caller's subscriptions, newest first, and how many there are. */
  list(
    tx: UnitHandle,
    visible: VisibilityPredicate | undefined,
    query: { readonly state?: "active" | "ended"; readonly limit: number; readonly offset: number },
  ): Promise<{ items: MetricSubscriptionRecord[]; total: number }>;
  /** Compares `expected` and sets `patch` in one statement; `undefined` when the row moved or is not visible. */
  update(
    tx: UnitHandle,
    visible: VisibilityPredicate | undefined,
    id: string,
    expected: MetricSubscriptionExpected,
    patch: MetricSubscriptionPatch,
  ): Promise<MetricSubscriptionRecord | undefined>;
}

// ---------------------------------------------------------------------------
// The notification kinds (`NTF-02`).

const Label = z.string().min(1).max(NOTICE_TEXT_MAX);
const Text = z.string().min(1).max(NOTICE_TEXT_MAX);
const ScheduledParameters = z.strictObject({
  metric_label: Label,
  /** Absent above `internal` (`NTF-04`). */
  value: Text.optional(),
  change: Text.optional(),
});
const ThresholdParameters = z.strictObject({
  metric_label: Label,
  direction: z.enum(METRIC_THRESHOLD_DIRECTIONS),
  /** Absent above `internal` (`NTF-04`): the line and the value both tell the number. */
  threshold: Text.optional(),
  value: Text.optional(),
});
const EndedParameters = z.strictObject({
  metric_label: Label,
  /** Present when the metric refused the subscription's input, rather than its subscriber's access ending. */
  cause: z.literal("input").optional(),
});

/** The four kinds a metric subscription stages, each listed by `record_metric_evaluation`. */
export interface MetricNotificationKinds {
  readonly scheduled: NotificationKind<typeof ScheduledParameters>;
  readonly threshold_crossed: NotificationKind<typeof ThresholdParameters>;
  readonly recovered: NotificationKind<typeof ThresholdParameters>;
  readonly subscription_ended: NotificationKind<typeof EndedParameters>;
}

/** The default page for a subscription, which shows the metric's chart. */
export const METRIC_SUBSCRIPTION_PAGE = (subscription_id: string): string => `/metric-subscriptions/${subscription_id}`;

/**
 * `NTF-02`, `NTF-05`. Declares the four kinds once for the app. `link_path`
 * is the app's page for one subscription, from its id; the default is
 * `METRIC_SUBSCRIPTION_PAGE`. The drain renders the same objects, so an app
 * calls this once and hands the result to both.
 */
export function metricNotificationKinds(options: { readonly link_path?: (subscription_id: string) => string } = {}): MetricNotificationKinds {
  const link_path = options.link_path ?? METRIC_SUBSCRIPTION_PAGE;
  const common = { channel: "email", data_class: "internal", required: false, link_path } as const;
  return Object.freeze({
    scheduled: defineNotificationKind({
      ...common,
      name: "metric.scheduled",
      ttl_seconds: METRIC_NOTICE_TTL_SECONDS,
      parameters: ScheduledParameters,
      render: (p) =>
        p.value === undefined
          ? {
              subject: fitNotificationSubject(`Your ${p.metric_label} update`),
              text: `Your scheduled update on ${p.metric_label} is ready. Open it to see the chart.`,
            }
          : {
              subject: fitNotificationSubject(`${p.metric_label}: ${p.value}`),
              text: `${p.metric_label} is ${p.value}${p.change === undefined ? "" : `, ${p.change}`}. Open it to see the chart.`,
            },
    }),
    threshold_crossed: defineNotificationKind({
      ...common,
      name: "metric.threshold_crossed",
      ttl_seconds: METRIC_NOTICE_TTL_SECONDS,
      parameters: ThresholdParameters,
      render: (p) => {
        const moved = p.direction === "above" ? "rose above" : "fell below";
        return p.threshold === undefined || p.value === undefined
          ? {
              subject: fitNotificationSubject(`${p.metric_label} ${moved} your threshold`),
              text: `${p.metric_label} ${moved} the threshold you set. Open it to see the chart.`,
            }
          : {
              subject: fitNotificationSubject(`${p.metric_label} ${moved} ${p.threshold}`),
              text: `${p.metric_label} is ${p.value}, ${p.direction} the ${p.threshold} you set. Open it to see the chart.`,
            };
      },
    }),
    recovered: defineNotificationKind({
      ...common,
      name: "metric.recovered",
      ttl_seconds: METRIC_NOTICE_TTL_SECONDS,
      parameters: ThresholdParameters,
      render: (p) => {
        const back = p.direction === "above" ? "below" : "above";
        return p.threshold === undefined || p.value === undefined
          ? {
              subject: fitNotificationSubject(`${p.metric_label} is back within your threshold`),
              text: `${p.metric_label} is back on the right side of the threshold you set. Open it to see the chart.`,
            }
          : {
              subject: fitNotificationSubject(`${p.metric_label} is back ${back} ${p.threshold}`),
              text: `${p.metric_label} is ${p.value}, back ${back} the ${p.threshold} you set. Open it to see the chart.`,
            };
      },
    }),
    subscription_ended: defineNotificationKind({
      ...common,
      name: "metric.subscription_ended",
      ttl_seconds: METRIC_ENDED_NOTICE_TTL_SECONDS,
      parameters: EndedParameters,
      render: (p) => ({
        subject: fitNotificationSubject(`Your ${p.metric_label} subscription ended`),
        text: p.cause === "input"
          ? `You will no longer be told about ${p.metric_label}: the app cannot answer it as you set it up. Open it to subscribe again.`
          : `You will no longer be told about ${p.metric_label}: the app can no longer read it for you. Open it to subscribe again.`,
      }),
    }),
  });
}

/** The four kinds with the default page. */
export const METRIC_NOTIFICATION_KINDS: MetricNotificationKinds = metricNotificationKinds();

/** A metric's number as a notice says it: grouped, at most two decimals, then the unit. */
export function formatMetricValue(value: number, unit: string): string {
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
  return unit === "" ? number : `${number} ${unit}`;
}

/** The change from the previous period as a notice says it, or nothing where there is no previous value. */
export function formatMetricChange(value: number, previous: number | null, unit: string): string | undefined {
  if (previous === null) return undefined;
  const delta = value - previous;
  if (delta === 0) return "unchanged from the previous period";
  return `${delta > 0 ? "up" : "down"} ${formatMetricValue(Math.abs(delta), unit)} from ${formatMetricValue(previous, unit)}`;
}

// ---------------------------------------------------------------------------
// Fire times and periods.

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localParts(at: Date, zone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute"), second: part("second") };
}

/** How far `zone`'s wall clock is ahead of UTC at `at`, in milliseconds. */
function offsetAt(at: number, zone: string): number {
  const p = localParts(new Date(at), zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
}

/** The instant `zone`'s wall clock reads `hour`:00 on the calendar date `date` (UTC midnight of it). A skipped hour lands after the gap. */
function zonedHour(date: number, hour: number, zone: string): Date {
  const wall = date + hour * 3_600_000;
  const first = wall - offsetAt(wall, zone);
  const second = wall - offsetAt(first, zone);
  // Where the clocks skip the hour neither candidate reads it, and the later one is after the gap on either side of UTC.
  return new Date(second + offsetAt(second, zone) === wall ? second : Math.max(first, second));
}

const DAY_MS = 86_400_000;

function calendarDate(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day);
}

function isoDate(date: number): string {
  return new Date(date).toISOString().slice(0, 10);
}

/** The local calendar date `at` falls on in `zone`, `YYYY-MM-DD`. */
export function localDate(at: Date, zone: string): string {
  const p = localParts(at, zone);
  return isoDate(calendarDate(p.year, p.month, p.day));
}

/**
 * The first fire time of a schedule after `after`: the next local `hour` on
 * a day, a Monday or a 1st of the month, in `zone`.
 */
export function nextScheduledFire(
  schedule: { readonly every: MetricScheduleEvery; readonly hour: number },
  zone: string,
  after: Date,
): Date {
  const p = localParts(after, zone);
  let date = calendarDate(p.year, p.month, p.day);
  const align = (d: number): number => {
    const day = new Date(d);
    if (schedule.every === "week") return d + ((8 - day.getUTCDay()) % 7) * DAY_MS;
    if (schedule.every === "month" && day.getUTCDate() !== 1) return Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1);
    return d;
  };
  const step = (d: number): number => {
    const day = new Date(d);
    if (schedule.every === "week") return d + 7 * DAY_MS;
    if (schedule.every === "month") return Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1);
    return d + DAY_MS;
  };
  for (let i = 0; i < 3; i += 1) {
    date = align(date);
    const at = zonedHour(date, schedule.hour, zone);
    if (at.getTime() > after.getTime()) return at;
    date = step(date);
  }
  return zonedHour(align(date), schedule.hour, zone);
}

/** The local date the `grain` bucket holding `date` starts on; `date_trunc` cuts the same one. */
function bucketStart(date: string, grain: MetricGrain): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const at = calendarDate(year, month, day);
  switch (grain) {
    case "day":
      return date;
    case "week":
      return isoDate(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY_MS);
    case "month":
      return isoDate(calendarDate(year, month, 1));
    case "quarter":
      return isoDate(calendarDate(year, Math.floor((month - 1) / 3) * 3 + 1, 1));
  }
}

/**
 * The metric input an evaluation at `fire_at` asks for: the stored input,
 * and the period to date of the grain bucket `fire_at` falls in, in the
 * subscription's time zone. A stored input with no grain reads by day.
 */
export function metricSubscriptionInput(
  subscription: Pick<MetricSubscriptionRecord, "input" | "time_zone">,
  fire_at: Date,
): Record<string, MetricSubscriptionInputValue> & { start: string; end: string; time_zone: string } {
  const grain = subscription.input["grain"];
  const end = localDate(fire_at, subscription.time_zone);
  const start = bucketStart(end, (METRIC_GRAINS as readonly unknown[]).includes(grain) ? (grain as MetricGrain) : "day");
  return { ...subscription.input, start, end, time_zone: subscription.time_zone };
}

/** `CAP-23`. The idempotency key an evaluation of `subscription_id` at its scheduled `fire_at` carries. */
export function metricEvaluationKey(subscription_id: string, fire_at: string | Date): string {
  return `metric_evaluation:${subscription_id}:${new Date(fire_at).toISOString()}`;
}

/** `CAP-23`, `ARCH-24`. The key a failed run records under: the fire time's, and which failed run it is. */
export function metricEvaluationFailureKey(subscription_id: string, fire_at: string | Date, attempt: number): string {
  return `${metricEvaluationKey(subscription_id, fire_at)}:failed:${String(attempt)}`;
}

// ---------------------------------------------------------------------------
// What an evaluation does.

/** What the evaluation met: the metric's numbers, a denial, or a failure it may retry. */
export type MetricEvaluationOutcome =
  | { readonly kind: "result"; readonly value: number | null; readonly previous: number | null }
  | { readonly kind: "denied"; readonly reason: MetricDenialReason }
  | { readonly kind: "failed"; readonly code: string; readonly attempt: number };

/** Which kind an evaluation stages, by its field on `MetricNotificationKinds`. */
export type MetricNotice = keyof MetricNotificationKinds;

/** What an evaluation sets, and the kind it stages, if any. */
export interface MetricEvaluationStep {
  readonly patch: MetricSubscriptionPatch;
  readonly notice: MetricNotice | undefined;
}

/**
 * The state a recorded outcome moves `subscription` to, at the clock's `now`.
 * A schedule notifies on every result. A threshold notifies on crossing from
 * `armed` and on recovery from `crossed`, then re-arms; a value that holds
 * past the line, a value that holds inside it and a null value notify
 * nothing. A threshold set while the value is already past the line is
 * crossed at its first evaluation, so it notifies once. A denial ends the
 * subscription and owes one `subscription_ended`, unless its subject is
 * deactivated and can receive nothing. A failure leaves it due at the same
 * fire time and records the run (`ARCH-24`).
 */
export function evaluateMetricSubscription(
  subscription: Pick<MetricSubscriptionRecord, "trigger" | "state" | "time_zone">,
  fire_at: Date,
  outcome: MetricEvaluationOutcome,
  options: { readonly now: Date; readonly threshold_every_seconds?: number },
): MetricEvaluationStep {
  const now = options.now;
  if (outcome.kind === "failed") {
    return {
      patch: { attempt_count: outcome.attempt, last_error: outcome.code, failed_at: now.toISOString() },
      notice: undefined,
    };
  }
  if (outcome.kind === "denied") {
    return {
      patch: { state: "ended", next_fire_at: null, last_fire_at: fire_at.toISOString(), ended_at: now.toISOString(), ended_reason: outcome.reason },
      notice: outcome.reason === "subject_deactivated" ? undefined : "subscription_ended",
    };
  }
  const from = new Date(Math.max(fire_at.getTime(), now.getTime()));
  const recorded = { last_fire_at: fire_at.toISOString(), attempt_count: 0, last_error: null, failed_at: null };
  const trigger = subscription.trigger;
  if (trigger.kind === "schedule") {
    return {
      patch: { ...recorded, next_fire_at: nextScheduledFire(trigger, subscription.time_zone, from).toISOString() },
      notice: "scheduled",
    };
  }
  const every = (options.threshold_every_seconds ?? METRIC_THRESHOLD_EVERY_SECONDS) * 1000;
  const next = { ...recorded, next_fire_at: new Date(from.getTime() + every).toISOString() };
  if (outcome.value === null) return { patch: next, notice: undefined };
  const past = trigger.direction === "above" ? outcome.value > trigger.value : outcome.value < trigger.value;
  if (past && subscription.state === "armed") return { patch: { ...next, state: "crossed" }, notice: "threshold_crossed" };
  if (!past && subscription.state === "crossed") return { patch: { ...next, state: "armed" }, notice: "recovered" };
  return { patch: next, notice: undefined };
}

/** `NTF-04`. A notice's parameters: the label always; the value, the change
 * and the line only when the metric's class is at most `internal`. A number
 * whose text would pass a parameter's `NOTICE_TEXT_MAX` bound is left out the
 * same way, so staging never refuses the parameters.
 */
export function metricNoticeParameters(
  notice: MetricNotice,
  metric: { readonly label: string; readonly unit: string; readonly data_class: DataClass },
  trigger: MetricSubscriptionTrigger,
  outcome: MetricEvaluationOutcome,
): Record<string, string> {
  const metric_label = metric.label;
  if (notice === "subscription_ended") {
    return outcome.kind === "denied" && outcome.reason === "input_refused" ? { metric_label, cause: "input" } : { metric_label };
  }
  const value = outcome.kind === "result" && !atLeast(metric.data_class, "confidential") ? outcome.value : null;
  if (notice === "scheduled") {
    if (value === null || outcome.kind !== "result") return { metric_label };
    const shown = formatMetricValue(value, metric.unit);
    const change = formatMetricChange(value, outcome.previous, metric.unit);
    if (shown.length > NOTICE_TEXT_MAX || (change !== undefined && change.length > NOTICE_TEXT_MAX)) return { metric_label };
    return { metric_label, value: shown, ...(change === undefined ? {} : { change }) };
  }
  const direction = trigger.kind === "threshold" ? trigger.direction : "above";
  if (value === null || trigger.kind !== "threshold") return { metric_label, direction };
  const threshold = formatMetricValue(trigger.value, metric.unit);
  const shown = formatMetricValue(value, metric.unit);
  if (threshold.length > NOTICE_TEXT_MAX || shown.length > NOTICE_TEXT_MAX) return { metric_label, direction };
  return { metric_label, direction, threshold, value: shown };
}

// ---------------------------------------------------------------------------
// The five capabilities.

export interface DefineMetricSubscriptionsOptions {
  readonly registry: Registry;
  /** The app's name: the prefix of its scopes and its own failure codes (`ERR-03`). */
  readonly app: string;
  /** The one scope of all five, `<app>:metric_subscription.manage` by convention (`CAP-07`, `JWT-13`). */
  readonly scope: string;
  /** The metrics a user may subscribe to, each a registered metric capability. */
  readonly metrics: readonly RegisteredCapability[];
  readonly store: MetricSubscriptionStore;
  /** The app's notification staging port (`NTF-03`). */
  readonly staging: NotificationStagingPort;
  /** Default `METRIC_NOTIFICATION_KINDS`; the drain renders the same objects. */
  readonly kinds?: MetricNotificationKinds;
  /** Default `METRIC_SUBSCRIPTIONS_PER_USER`. */
  readonly limit?: number;
  /** Default `METRIC_THRESHOLD_EVERY_SECONDS`. */
  readonly threshold_every_seconds?: number;
  readonly now?: () => Date;
}

function subscribeSchemas(metrics: readonly [string, ...string[]]) {
  const subscribeInput = z.strictObject({
    metric: z.enum(metrics),
    /** The metric's input without its period: the grain, the dimension and its filters. */
    input: StoredInput,
    time_zone: TimeZone,
    trigger: Trigger,
  });
  const changeInput = z
    .strictObject({
      subscription_id: z.uuid(),
      expected_version: z.number().int().positive(),
      input: StoredInput.optional(),
      time_zone: TimeZone.optional(),
      trigger: Trigger.optional(),
    })
    .refine((value) => value.input !== undefined || value.time_zone !== undefined || value.trigger !== undefined, {
      message: "Change at least one of input, time_zone and trigger.",
      path: ["trigger"],
    });
  const endInput = z.strictObject({ subscription_id: z.uuid(), expected_version: z.number().int().positive() });
  const listOwnInput = listInput({ filters: { state: z.enum(["active", "ended"]).optional() } });
  const listOwnOutput = listOutput(Subscription);
  const recordInput = z.strictObject({
    subscription_id: z.uuid(),
    /** The scheduled fire time the evaluation ran for: the due subscription's `next_fire_at`. */
    fire_at: z.iso.datetime({ offset: true }).max(40),
    outcome: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("result"), value: z.number().finite().nullable(), previous: z.number().finite().nullable() }),
      z.strictObject({ kind: z.literal("denied"), reason: z.enum(METRIC_DENIAL_REASONS) }),
      z.strictObject({ kind: z.literal("failed"), code: z.string().regex(/^[a-z][a-z0-9_.]*$/).max(64), attempt: z.number().int().min(1) }),
    ]),
  });
  const recordOutput = z.object({
    subscription_id: z.uuid(),
    subscriber_sub: z.string(),
    state: z.enum(METRIC_SUBSCRIPTION_STATES),
    next_fire_at: z.iso.datetime().nullable(),
    /** False where the fire time was already recorded or the subscription ended: nothing was set or staged. */
    recorded: z.boolean(),
    /** The kind staged, if any. */
    notified: z.string().nullable(),
  });
  return { subscribeInput, changeInput, endInput, listOwnInput, listOwnOutput, recordInput, recordOutput };
}

type Schemas = ReturnType<typeof subscribeSchemas>;

export interface MetricSubscriptionCapabilities {
  subscribe: RegisteredCapability<Schemas["subscribeInput"], typeof Subscription>;
  change: RegisteredCapability<Schemas["changeInput"], typeof Subscription>;
  end: RegisteredCapability<Schemas["endInput"], typeof Subscription>;
  listOwn: RegisteredCapability<Schemas["listOwnInput"], Schemas["listOwnOutput"]>;
  recordEvaluation: RegisteredCapability<Schemas["recordInput"], Schemas["recordOutput"]>;
}

function issuesUnder(prefix: string, error: z.ZodError): ProblemIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].join("."),
    code: issue.code,
    message: issue.message,
  }));
}

function view(record: MetricSubscriptionRecord): z.infer<typeof Subscription> {
  return {
    id: record.id,
    subscriber_sub: record.subscriber_sub,
    metric: record.metric,
    input: record.input,
    time_zone: record.time_zone,
    trigger: record.trigger,
    state: record.state,
    version: record.version,
    next_fire_at: record.next_fire_at,
    last_fire_at: record.last_fire_at,
    ended_at: record.ended_at,
    ended_reason: record.ended_reason,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

/**
 * Registers the five capabilities of a metric subscription on the app's
 * registry: `subscribe_metric`, `change_metric_subscription`,
 * `end_metric_subscription`, `list_metric_subscriptions` and
 * `record_metric_evaluation`. Throws at module load on a metric that is not
 * one, a metric offered twice, a scope outside the app and a limit that is
 * no positive whole number.
 */
export function defineMetricSubscriptions(options: DefineMetricSubscriptionsOptions): MetricSubscriptionCapabilities {
  const { registry, store, staging, app, scope } = options;
  const kinds = options.kinds ?? METRIC_NOTIFICATION_KINDS;
  const now = options.now ?? (() => new Date());
  const limit = options.limit ?? METRIC_SUBSCRIPTIONS_PER_USER;
  const resource_type = METRIC_SUBSCRIPTION_RESOURCE_TYPE;
  if (typeof scope !== "string" || !scope.startsWith(`${app}:`)) {
    throw new Error(`defineMetricSubscriptions: scope "${String(scope)}" is not one of app "${app}"'s (CAP-07).`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("defineMetricSubscriptions: limit is a positive whole number of subscriptions per user.");
  }
  for (const method of ["create", "find", "list", "update"] as const) {
    if (typeof store?.[method] !== "function") throw new Error("defineMetricSubscriptions: store is the app's metric subscription store.");
  }
  if (typeof staging?.stage !== "function") throw new Error("defineMetricSubscriptions: staging is the app's notification staging port (NTF-03).");
  const byName = new Map<string, { cap: RegisteredCapability; label: string; unit: string; scope: string }>();
  for (const cap of options.metrics) {
    const declared = metricOf(cap);
    if (declared === undefined) throw new Error(`defineMetricSubscriptions: "${String(cap?.name)}" is not a metric capability.`);
    if (byName.has(cap.name)) throw new Error(`defineMetricSubscriptions: the metric "${cap.name}" is offered twice.`);
    byName.set(cap.name, { cap, label: declared.label, unit: declared.unit, scope: cap.required_scope ?? "" });
  }
  const names = [...byName.keys()];
  if (names.length === 0) throw new Error("defineMetricSubscriptions: metrics names at least one metric to subscribe to.");
  // The evaluation's input carries the metric's numbers, so it is as sensitive as the most sensitive metric (`CAP-16`).
  const evaluationClass = [...byName.values()].reduce<DataClass>(
    (highest, m) => (atLeast(m.cap.data_class, highest) ? m.cap.data_class : highest),
    "internal",
  );
  const schemas = subscribeSchemas(names as [string, ...string[]]);
  const code = (name: string): string => `${app}.${name}`;
  const ended = (): DomainError =>
    new DomainError({ code: code("metric_subscription_ended"), status: 422, detail: "The subscription has ended; subscribe again instead." });
  // `CAP-22`: the version the caller read is not the subscription's.
  const stale = (): Conflict => new Conflict("stale_version", "The subscription changed since you read it; read it again.");
  const visible = (ctx: InvocationContext) => ctx.visible(resource_type);
  const unit = (ctx: InvocationContext): UnitHandle => ({ handle: ctx.db });
  const NOT_FOUND = { code: "not_found", status: 404, when: "no subscription of the caller's carries that id" } as const;

  /** The metric's input, period and all, checked by the metric's own schema; issues name `input`. */
  const checkInput = (metric: string, input: Record<string, MetricSubscriptionInputValue>, time_zone: string): void => {
    const taken = Object.keys(input).filter((key) => PERIOD_FIELDS.includes(key));
    if (taken.length > 0) {
      throw new InvalidInput(taken.map((key) => ({
        path: `input.${key}`,
        code: "unrecognized_keys",
        message: "Each evaluation sets the period and time zone; the subscription stores neither in its input.",
      })));
    }
    const parsed = byName.get(metric)!.cap.input.safeParse(metricSubscriptionInput({ input, time_zone }, now()));
    if (!parsed.success) throw new InvalidInput(issuesUnder("input", parsed.error));
  };
  const firstFire = (trigger: MetricSubscriptionTrigger, time_zone: string): string =>
    (trigger.kind === "schedule" ? nextScheduledFire(trigger, time_zone, now()) : now()).toISOString();

  const subscribe = defineBuilt({
    name: "subscribe_metric",
    title: "Subscribe to a metric",
    summary:
      "Ask to be told about one metric: on a schedule (daily, weekly on Monday or monthly on the 1st, at a local hour), " +
      "or when it crosses a threshold and when it comes back. The caller is the subscriber; nobody subscribes someone else.",
    required_scope: scope,
    visibility: { owner: "subscriber_sub" },
    side_effects: ["write"],
    data_class: "internal",
    resource_type,
    resource_id: ({ output }) => output.id,
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "POST", path: "/v1/metric-subscriptions" },
    failure_states: [
      { code: "forbidden", status: 403, when: "the caller may not read the metric" },
      { code: code("metric_subscription_limit"), status: 422, when: `the caller already holds ${String(limit)} subscriptions on this app` },
    ],
    input: schemas.subscribeInput,
    output: Subscription,
    handler: async (input, ctx) => {
      const metric = byName.get(input.metric)!;
      if (!ctx.scopes.includes(metric.scope)) {
        throw new Forbidden("missing_scope", "The caller may not read this metric, so cannot subscribe to it.");
      }
      checkInput(input.metric, input.input, input.time_zone);
      const created = await store.create(unit(ctx), {
        subscriber_sub: ctx.acting_for.sub,
        // `IDN-07`: what the evaluation runs under.
        principal_sub: ctx.principal.sub,
        correlation_id: ctx.correlation_id,
        scopes: [...new Set([scope, metric.scope])].sort(),
        metric: input.metric,
        input: input.input,
        time_zone: input.time_zone,
        trigger: input.trigger,
        next_fire_at: firstFire(input.trigger, input.time_zone),
      }, limit);
      if (created === "limit_reached") {
        throw new DomainError({
          code: code("metric_subscription_limit"),
          status: 422,
          detail: `You already hold ${String(limit)} metric subscriptions on this app: end one first.`,
        });
      }
      return view(created);
    },
  }, registry);

  const change = defineBuilt({
    name: "change_metric_subscription",
    title: "Change a metric subscription",
    summary: "Change one of the caller's metric subscriptions: its input, time zone, schedule or threshold. A new trigger starts armed.",
    required_scope: scope,
    visibility: { owner: "subscriber_sub" },
    side_effects: ["write"],
    data_class: "internal",
    resource_type,
    resource_id_path: "subscription_id",
    concurrency: { expected_version: "expected_version" },
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "PATCH", path: "/v1/metric-subscriptions/{subscription_id}" },
    failure_states: [
      NOT_FOUND,
      { code: "conflict", status: 409, when: "the subscription changed since the caller read its version" },
      { code: code("metric_subscription_ended"), status: 422, when: "the subscription has ended" },
    ],
    input: schemas.changeInput,
    output: Subscription,
    handler: async (input, ctx) => {
      const found = await store.find(unit(ctx), visible(ctx), input.subscription_id);
      if (found === undefined) throw new NotFound(resource_type, input.subscription_id);
      if (found.state === "ended") throw ended();
      if (found.version !== input.expected_version) throw stale();
      const time_zone = input.time_zone ?? found.time_zone;
      const stored = input.input ?? found.input;
      checkInput(found.metric, stored, time_zone);
      const trigger = input.trigger ?? found.trigger;
      const rearm = input.trigger !== undefined || input.time_zone !== undefined;
      const changed = await store.update(unit(ctx), visible(ctx), found.id, { version: input.expected_version }, {
        input: stored,
        time_zone,
        trigger,
        // A new fire time starts with no failed runs (`ARCH-24`).
        ...(rearm ? { state: "armed" as const, next_fire_at: firstFire(trigger, time_zone), attempt_count: 0, last_error: null, failed_at: null } : {}),
      });
      if (changed === undefined) throw stale();
      return view(changed);
    },
  }, registry);

  const end = defineBuilt({
    name: "end_metric_subscription",
    title: "End a metric subscription",
    summary: "End one of the caller's metric subscriptions. Nothing more is sent for it; subscribing again starts a new one.",
    required_scope: scope,
    visibility: { owner: "subscriber_sub" },
    side_effects: ["write"],
    data_class: "internal",
    resource_type,
    resource_id_path: "subscription_id",
    concurrency: { expected_version: "expected_version" },
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "POST", path: "/v1/metric-subscriptions/{subscription_id}/end", success: 200 },
    failure_states: [
      NOT_FOUND,
      { code: "conflict", status: 409, when: "the subscription changed since the caller read its version" },
      { code: code("metric_subscription_ended"), status: 422, when: "the subscription has already ended" },
    ],
    input: schemas.endInput,
    output: Subscription,
    handler: async (input, ctx) => {
      const found = await store.find(unit(ctx), visible(ctx), input.subscription_id);
      if (found === undefined) throw new NotFound(resource_type, input.subscription_id);
      if (found.state === "ended") throw ended();
      if (found.version !== input.expected_version) throw stale();
      const at = now().toISOString();
      const done = await store.update(unit(ctx), visible(ctx), found.id, { version: input.expected_version }, {
        state: "ended",
        next_fire_at: null,
        ended_at: at,
        ended_reason: "subscriber_ended",
      });
      if (done === undefined) throw stale();
      return view(done);
    },
  }, registry);

  const listOwn = defineBuilt({
    name: "list_metric_subscriptions",
    title: "List my metric subscriptions",
    summary: "List the caller's own metric subscriptions, newest first, active or ended.",
    required_scope: scope,
    visibility: { owner: "subscriber_sub", list: true },
    side_effects: ["read"],
    data_class: "internal",
    resource_type,
    surfaces: ["rest", "mcp", "ui", "job", "cli"],
    rest: { method: "GET", path: "/v1/metric-subscriptions" },
    input: schemas.listOwnInput,
    output: schemas.listOwnOutput,
    handler: async (input, ctx) => {
      const { limit: take, offset } = pageWindow(input);
      const { items, total } = await store.list(unit(ctx), visible(ctx), {
        ...(input.state === undefined ? {} : { state: input.state }),
        limit: take,
        offset,
      });
      return pageResult(input, items.map(view), total);
    },
  }, registry);

  /**
   * The evaluation job's one write (`ARCH-23`): it calls this under the
   * subscriber's delegated token, or a denial under the app's evaluation
   * service holding the bypass when no token can be had, with the result. The
   * row is compared and set on the scheduled fire time, so a stale or
   * overlapping run records nothing; the key is the fire time's, so a retried
   * one is answered from its first run (`ARCH-22g`). A fire time that is not
   * the subscription's next one is refused rather than answered, so it claims
   * no key the run due it needs.
   */
  const recordEvaluation = defineBuilt({
    name: "record_metric_evaluation",
    title: "Record a metric evaluation",
    summary:
      "Record one scheduled evaluation of a metric subscription, its result or the denial it met, and stage the " +
      "notification it owes. Called by the evaluation job under the subscriber's token.",
    required_scope: scope,
    visibility: { owner: "subscriber_sub" },
    side_effects: ["write", "external"],
    notifies: [kinds.scheduled, kinds.threshold_crossed, kinds.recovered, kinds.subscription_ended],
    data_class: evaluationClass,
    resource_type,
    resource_id_path: "subscription_id",
    concurrency: {
      none: true,
      reason: "an evaluation is compared and set on the subscription's scheduled fire time; a stale one records nothing",
    },
    idempotency: "key",
    surfaces: ["job"],
    failure_states: [
      NOT_FOUND,
      {
        code: "conflict",
        status: 409,
        when: "another run changed the subscription between this call's read and its write, or the fire time is not the subscription's next one; extensions.reason is idempotency_in_flight",
      },
      {
        code: code("metric_evaluation_unkeyed"),
        status: 422,
        when: "the call carries no idempotency key, or not the one metricEvaluationKey derives for its subscription and fire time",
      },
    ],
    input: schemas.recordInput,
    output: schemas.recordOutput,
    handler: async (input, ctx) => {
      const fire_at = new Date(input.fire_at);
      const outcome = input.outcome;
      const key = outcome.kind === "failed"
        ? metricEvaluationFailureKey(input.subscription_id, fire_at, outcome.attempt)
        : metricEvaluationKey(input.subscription_id, fire_at);
      if (ctx.idempotency_key !== key) {
        throw new DomainError({
          code: code("metric_evaluation_unkeyed"),
          status: 422,
          detail: "An evaluation carries the idempotency key of its subscription and scheduled fire time.",
        });
      }
      const found = await store.find(unit(ctx), visible(ctx), input.subscription_id);
      if (found === undefined) throw new NotFound(resource_type, input.subscription_id);
      // `IDN-07`: a value is recorded only under a token acting for the subscriber; the bypass records denials and failures alone.
      if (outcome.kind === "result" && found.subscriber_sub !== ctx.acting_for.sub) throw new NotFound(resource_type, input.subscription_id);
      const answer = (record: MetricSubscriptionRecord, recorded: boolean, notified: string | null) => ({
        subscription_id: record.id,
        subscriber_sub: record.subscriber_sub,
        state: record.state,
        next_fire_at: record.next_fire_at,
        recorded,
        notified,
      });
      const due = found.state !== "ended" && found.next_fire_at !== null && new Date(found.next_fire_at).getTime() === fire_at.getTime();
      const attempts = outcome.kind === "failed" ? outcome.attempt - 1 : found.attempt_count;
      // A fire time that is not the subscription's next one is not this call's to answer: a negative
      // answer would sit under the fire time's key and be replayed to the run that is due it, so none
      // could record it. Thrown, as the compare-and-set below throws, so the key stays free (`ARCH-22g`).
      if (!due) throw new Conflict("idempotency_in_flight", "Another run is recording this fire time.");
      if (found.attempt_count !== attempts) return answer(found, false, null);
      const step = evaluateMetricSubscription(found, fire_at, outcome, {
        now: now(),
        ...(options.threshold_every_seconds === undefined ? {} : { threshold_every_seconds: options.threshold_every_seconds }),
      });
      const set = await store.update(
        unit(ctx),
        visible(ctx),
        found.id,
        { fire_at: found.next_fire_at!, attempt_count: found.attempt_count },
        step.patch,
      );
      // The row moved between the read and the write, so another run holds this fire time. Thrown, not
      // answered: an answer would be kept under the fire time's key and replayed to every later run while
      // the fire time is still due, so none could record it (`ARCH-22g`).
      if (set === undefined) throw new Conflict("idempotency_in_flight", "Another run is recording this fire time.");
      if (step.notice === undefined) return answer(set, true, null);
      const metric = byName.get(found.metric);
      const kind = kinds[step.notice];
      await staging.stage(unit(ctx), {
        kind,
        // `NTF-01`: the subscriber the row recorded, never the caller or the input.
        recipient_sub: set.subscriber_sub,
        record: { type: resource_type, id: set.id },
        parameters: metricNoticeParameters(
          step.notice,
          metric === undefined
            ? { label: found.metric, unit: "", data_class: "restricted" }
            : { label: metric.label, unit: metric.unit, data_class: metric.cap.data_class },
          found.trigger,
          outcome,
        ),
        idempotency_key: key,
      });
      return answer(set, true, kind.name);
    },
  }, registry);

  return { subscribe, change, end, listOwn, recordEvaluation };
}
