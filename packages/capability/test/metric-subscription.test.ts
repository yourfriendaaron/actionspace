/**
 * A metric subscription without a database: the four kinds and their bodies
 * (`NTF-02`, `NTF-04`, `NTF-05`), the five capabilities' declarations and
 * refusals at module load, the fire times and periods an evaluation reads,
 * and the state an outcome moves a subscription to.
 */
import { describe, expect, it } from "vitest";
import {
  METRIC_LABEL_MAX,
  METRIC_NOTIFICATION_KINDS,
  NOTIFICATION_SUBJECT_MAX,
  METRIC_SUBSCRIPTION_RESOURCE_TYPE,
  Registry,
  defineMetricSubscriptions,
  evaluateMetricSubscription,
  metricEvaluationFailureKey,
  metricEvaluationKey,
  metricInput,
  metricNoticeParameters,
  metricNotificationKinds,
  metricOutput,
  metricResult,
  metricSubscriptionInput,
  nextScheduledFire,
  renderNotification,
} from "../src/index.js";
import type {
  MetricEvaluationOutcome,
  MetricSubscriptionStore,
  MetricSubscriptionTrigger,
  NotificationKind,
  RegisteredCapability,
} from "../src/index.js";
import { z } from "zod";

const DIMENSIONS = ["region"] as const;

function defineMetric(registry: Registry, name: string, data_class: "internal" | "confidential"): RegisteredCapability {
  const output = metricOutput({ cap: 400, label: "Open tickets", definition: "Tickets still open, by the day they were opened.", owner: "Support", version: 1, unit: "tickets", better: "down", dimensions: DIMENSIONS });
  return registry.define({
    name,
    title: "Count open tickets",
    summary: "Count the open tickets by region.",
    required_scope: "crm:ticket.read",
    side_effects: ["read"],
    data_class,
    resource_type: "crm.ticket",
    input: metricInput({ cap: 400, dimensions: DIMENSIONS, filters: { priority: z.enum(["low", "high"]).optional() } }),
    output,
    handler: async (_input, ctx) => metricResult(output, { value: 0, previous: null, series: [], as_of: "2026-05-01T00:00:00.000Z" }, ctx),
  }) as unknown as RegisteredCapability;
}

const unreachable: MetricSubscriptionStore = {
  create: () => Promise.reject(new Error("no store should be reached")),
  find: () => Promise.reject(new Error("no store should be reached")),
  list: () => Promise.reject(new Error("no store should be reached")),
  update: () => Promise.reject(new Error("no store should be reached")),
};
const staging = { stage: () => Promise.reject(new Error("nothing should be staged")) };

function define(over: Partial<Parameters<typeof defineMetricSubscriptions>[0]> = {}) {
  const registry = new Registry();
  const metric = defineMetric(registry, "count_open_tickets", "internal");
  return defineMetricSubscriptions({
    registry,
    app: "crm",
    scope: "crm:metric_subscription.manage",
    metrics: [metric],
    store: unreachable,
    staging,
    ...over,
  });
}

describe("the four notification kinds", () => {
  it("are email kinds at internal, each linking to the subscription's page", () => {
    const kinds = Object.values(METRIC_NOTIFICATION_KINDS);
    expect(kinds.map((kind) => kind.name).sort()).toEqual([
      "metric.recovered",
      "metric.scheduled",
      "metric.subscription_ended",
      "metric.threshold_crossed",
    ]);
    for (const kind of kinds) {
      expect(kind).toMatchObject({ channel: "email", data_class: "internal", required: false });
      expect(kind.link_path("abc")).toBe("/metric-subscriptions/abc");
    }
    expect(metricNotificationKinds({ link_path: (id) => `/metrics/subscriptions/${id}` }).scheduled.link_path("x")).toBe(
      "/metrics/subscriptions/x",
    );
  });

  const threshold: MetricSubscriptionTrigger = { kind: "threshold", direction: "above", value: 10 };
  const crossed: MetricEvaluationOutcome = { kind: "result", value: 12.5, previous: 9 };
  const render = (notice: "scheduled" | "threshold_crossed", data_class: "internal" | "confidential", trigger: MetricSubscriptionTrigger) =>
    renderNotification(METRIC_NOTIFICATION_KINDS[notice] as NotificationKind, {
      parameters: metricNoticeParameters(notice, { label: "Open tickets", unit: "tickets", data_class }, trigger, crossed),
      record_id: "0b6c2a8e-9a59-4b1c-9b38-3f8b0c3c2a11",
      origin: "https://crm.test",
    });

  it("carry the value, the change and the line when the metric is at most internal", () => {
    const notice = render("threshold_crossed", "internal", threshold);
    expect(notice.subject).toBe("Open tickets rose above 10 tickets");
    expect(notice.text).toContain("12.5 tickets");
    expect(notice.link).toBe("https://crm.test/metric-subscriptions/0b6c2a8e-9a59-4b1c-9b38-3f8b0c3c2a11");
    const scheduled = render("scheduled", "internal", { kind: "schedule", every: "day", hour: 9 });
    expect(scheduled.text).toBe("Open tickets is 12.5 tickets, up 3.5 tickets from 9 tickets. Open it to see the chart.");
  });

  it("carry the label alone above internal (NTF-04)", () => {
    for (const notice of [
      render("threshold_crossed", "confidential", threshold),
      render("scheduled", "confidential", { kind: "schedule", every: "day", hour: 9 }),
    ]) {
      expect(`${notice.subject} ${notice.text}`).not.toMatch(/\d/);
      expect(notice.subject).toContain("Open tickets");
    }
    expect(metricNoticeParameters("subscription_ended", { label: "Open tickets", unit: "", data_class: "internal" }, threshold, crossed)).toEqual({
      metric_label: "Open tickets",
    });
  });

  it("leave out a number too long for a notice's text, so staging never refuses the parameters", () => {
    const metric = { label: "Open tickets", unit: "tickets", data_class: "internal" } as const;
    const huge: MetricEvaluationOutcome = { kind: "result", value: 1e250, previous: 1 };
    expect(metricNoticeParameters("scheduled", metric, { kind: "schedule", every: "day", hour: 9 }, huge)).toEqual({ metric_label: "Open tickets" });
    expect(metricNoticeParameters("threshold_crossed", metric, threshold, huge)).toEqual({ metric_label: "Open tickets", direction: "above" });
  });
});

describe("a notice at the metric label's cap", () => {
  it("renders every notice with a subject within NOTIFICATION_SUBJECT_MAX, so none is quarantined", () => {
    const label = "L".repeat(METRIC_LABEL_MAX);
    const parameters = {
      scheduled: [{ metric_label: label }, { metric_label: label, value: "12 tickets" }],
      threshold_crossed: [{ metric_label: label, direction: "above" }, { metric_label: label, direction: "above", threshold: "10 tickets", value: "12 tickets" }],
      recovered: [{ metric_label: label, direction: "below" }, { metric_label: label, direction: "below", threshold: "10 tickets", value: "8 tickets" }],
      subscription_ended: [{ metric_label: label }, { metric_label: label, cause: "input" }],
    } as const;
    for (const [notice, cases] of Object.entries(parameters)) {
      for (const p of cases) {
        const rendered = renderNotification(METRIC_NOTIFICATION_KINDS[notice as keyof typeof parameters] as NotificationKind, {
          parameters: p,
          record_id: "0b6c2a8e-9a59-4b1c-9b38-3f8b0c3c2a11",
          origin: "https://crm.test",
        });
        expect(rendered.subject.length).toBeLessThanOrEqual(NOTIFICATION_SUBJECT_MAX);
        expect(rendered.text).toContain(label);
      }
    }
  });
});

describe("the ended notice", () => {
  it("says the app cannot answer the subscription as set up when the metric refused its input, and carries no value", () => {
    const ended = (reason: "input_refused" | "scope_lost") =>
      renderNotification(METRIC_NOTIFICATION_KINDS.subscription_ended as NotificationKind, {
        parameters: metricNoticeParameters(
          "subscription_ended",
          { label: "Open tickets", unit: "", data_class: "internal" },
          { kind: "threshold", direction: "above", value: 10 },
          { kind: "denied", reason },
        ),
        record_id: "0b6c2a8e-9a59-4b1c-9b38-3f8b0c3c2a11",
        origin: "https://crm.test",
      });
    expect(ended("input_refused").text).toBe(
      "You will no longer be told about Open tickets: the app cannot answer it as you set it up. Open it to subscribe again.",
    );
    expect(ended("scope_lost").text).toContain("the app can no longer read it for you");
    expect(`${ended("input_refused").subject} ${ended("input_refused").text}`).not.toMatch(/\d/);
  });

  it("ends the subscription on a refused input, owing one subscription_ended", () => {
    const step = evaluateMetricSubscription(
      { trigger: { kind: "threshold", direction: "above", value: 10 }, state: "armed", time_zone: "UTC" },
      new Date("2026-10-28T08:00:00Z"),
      { kind: "denied", reason: "input_refused" },
      { now: new Date("2026-10-28T08:00:01Z") },
    );
    expect(step).toMatchObject({ patch: { state: "ended", ended_reason: "input_refused", next_fire_at: null }, notice: "subscription_ended" });
  });
});

describe("defineMetricSubscriptions", () => {
  it("registers the five capabilities, each owned by its subscriber", () => {
    const caps = define();
    expect(Object.values(caps).map((cap) => cap.name)).toEqual([
      "subscribe_metric",
      "change_metric_subscription",
      "end_metric_subscription",
      "list_metric_subscriptions",
      "record_metric_evaluation",
    ]);
    for (const cap of Object.values(caps)) {
      expect(cap.resource_type).toBe(METRIC_SUBSCRIPTION_RESOURCE_TYPE);
      expect(cap.required_scope).toBe("crm:metric_subscription.manage");
      expect(cap.visibility).toMatchObject({ owner: "subscriber_sub" });
    }
    expect(caps.listOwn.visibility).toEqual({ owner: "subscriber_sub", list: true });
  });

  it("keys record_metric_evaluation, lists the four kinds and offers it to the job alone (CAP-23, NTF-02)", () => {
    const { recordEvaluation } = define();
    expect(recordEvaluation.idempotency).toBe("key");
    expect((recordEvaluation.notifies ?? []).map((kind) => kind.name)).toEqual([
      "metric.scheduled",
      "metric.threshold_crossed",
      "metric.recovered",
      "metric.subscription_ended",
    ]);
    expect(recordEvaluation.side_effects).toEqual(["write", "external"]);
    expect(recordEvaluation.surfaces).toEqual(["job"]);
    expect(recordEvaluation.data_class).toBe("internal");
  });

  it("holds the evaluation to the most sensitive metric it takes numbers of (CAP-16)", () => {
    const registry = new Registry();
    const caps = defineMetricSubscriptions({
      registry,
      app: "crm",
      scope: "crm:metric_subscription.manage",
      metrics: [defineMetric(registry, "count_open_tickets", "internal"), defineMetric(registry, "count_salary_bands", "confidential")],
      store: unreachable,
      staging,
    });
    expect(caps.recordEvaluation.data_class).toBe("confidential");
    expect(caps.subscribe.data_class).toBe("internal");
  });

  it("refuses a capability that is no metric, a metric offered twice, a scope of another app and a limit of none", () => {
    const registry = new Registry();
    const metric = defineMetric(registry, "count_open_tickets", "internal");
    const base = { registry, app: "crm", scope: "crm:metric_subscription.manage", store: unreachable, staging };
    const plain = registry.define({
      name: "read_ticket",
      title: "Read a ticket",
      summary: "Read one ticket.",
      required_scope: "crm:ticket.read",
      side_effects: ["read"],
      data_class: "internal",
      resource_type: "crm.ticket",
      input: z.strictObject({}),
      output: z.object({}),
      handler: async () => ({}),
    }) as unknown as RegisteredCapability;
    expect(() => defineMetricSubscriptions({ ...base, metrics: [plain] })).toThrow(/not a metric capability/);
    expect(() => defineMetricSubscriptions({ ...base, metrics: [metric, metric] })).toThrow(/offered twice/);
    expect(() => defineMetricSubscriptions({ ...base, metrics: [metric], scope: "billing:metric_subscription.manage" })).toThrow(/CAP-07/);
    expect(() => defineMetricSubscriptions({ ...base, metrics: [metric], limit: 0 })).toThrow(/positive whole number/);
    expect(() => defineMetricSubscriptions({ ...base, metrics: [] })).toThrow(/at least one metric/);
  });
});

describe("fire times and periods", () => {
  it("fires at the next local hour, Monday or 1st after the instant, in the subscription's zone", () => {
    // Asia/Dubai is UTC+4: 09:00 there is 05:00 UTC.
    const after = new Date("2026-10-28T06:00:00Z"); // Wednesday 28 October, 10:00 in Dubai
    expect(nextScheduledFire({ every: "day", hour: 9 }, "Asia/Dubai", after).toISOString()).toBe("2026-10-29T05:00:00.000Z");
    expect(nextScheduledFire({ every: "day", hour: 11 }, "Asia/Dubai", after).toISOString()).toBe("2026-10-28T07:00:00.000Z");
    expect(nextScheduledFire({ every: "week", hour: 9 }, "Asia/Dubai", after).toISOString()).toBe("2026-11-02T05:00:00.000Z");
    expect(nextScheduledFire({ every: "month", hour: 9 }, "Asia/Dubai", after).toISOString()).toBe("2026-11-01T05:00:00.000Z");
    // Midnight in Dubai on the 1st is still the last day of the month in UTC.
    expect(nextScheduledFire({ every: "month", hour: 0 }, "Asia/Dubai", after).toISOString()).toBe("2026-10-31T20:00:00.000Z");
  });

  it("fires after the gap where the clocks skip its hour, on its own local date, either side of UTC", () => {
    // Berlin skips 02:00 to 03:00 on 29 March 2026 at 01:00 UTC; New York skips the same hour on 8 March at 07:00 UTC.
    expect(nextScheduledFire({ every: "day", hour: 2 }, "Europe/Berlin", new Date("2026-03-28T12:00:00Z")).toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(nextScheduledFire({ every: "day", hour: 2 }, "America/New_York", new Date("2026-03-07T12:00:00Z")).toISOString()).toBe("2026-03-08T07:00:00.000Z");
    // Santiago skips midnight itself on 6 September 2026 at 04:00 UTC, and Beirut on 29 March at 22:00 UTC the day before.
    expect(nextScheduledFire({ every: "day", hour: 0 }, "America/Santiago", new Date("2026-09-05T12:00:00Z")).toISOString()).toBe("2026-09-06T04:00:00.000Z");
    expect(nextScheduledFire({ every: "day", hour: 0 }, "Asia/Beirut", new Date("2026-03-28T12:00:00Z")).toISOString()).toBe("2026-03-28T22:00:00.000Z");
  });

  it("fires once on the day the clocks repeat its hour, either side of UTC", () => {
    for (const [zone, hour, day] of [["America/New_York", 1, "2026-11-01"], ["Europe/Berlin", 2, "2026-10-25"]] as const) {
      const fire = nextScheduledFire({ every: "day", hour }, zone, new Date(`${day}T00:00:00Z`));
      expect(new Intl.DateTimeFormat("en-CA", { timeZone: zone, dateStyle: "short", timeStyle: "short", hourCycle: "h23" }).format(fire)).toContain(`${day}, 0${String(hour)}:00`);
      expect(nextScheduledFire({ every: "day", hour }, zone, fire).getTime() - fire.getTime()).toBeGreaterThan(20 * 3_600_000);
    }
  });

  it("follows a daylight-saving change", () => {
    // Europe/Berlin leaves summer time on 25 October 2026: 09:00 is 07:00 UTC before and 08:00 UTC after.
    const before = new Date("2026-10-24T08:00:00Z");
    expect(nextScheduledFire({ every: "day", hour: 9 }, "Europe/Berlin", before).toISOString()).toBe("2026-10-25T08:00:00.000Z");
    expect(nextScheduledFire({ every: "day", hour: 9 }, "Europe/Berlin", new Date("2026-10-24T06:00:00Z")).toISOString()).toBe(
      "2026-10-24T07:00:00.000Z",
    );
  });

  it("asks for the grain's period to date at the fire time, in the subscription's zone", () => {
    const fire = new Date("2026-11-15T21:00:00Z"); // 16 November 01:00 in Dubai
    expect(metricSubscriptionInput({ input: { grain: "quarter", dimension: "region" }, time_zone: "Asia/Dubai" }, fire)).toEqual({
      grain: "quarter",
      dimension: "region",
      start: "2026-10-01",
      end: "2026-11-16",
      time_zone: "Asia/Dubai",
    });
    expect(metricSubscriptionInput({ input: { grain: "week" }, time_zone: "UTC" }, fire)).toMatchObject({ start: "2026-11-09", end: "2026-11-15" });
  });

  it("keys an evaluation on its subscription and fire time, and a failed run on which one it is", () => {
    expect(metricEvaluationKey("s-1", "2026-11-15T21:00:00+00:00")).toBe("metric_evaluation:s-1:2026-11-15T21:00:00.000Z");
    expect(metricEvaluationFailureKey("s-1", new Date("2026-11-15T21:00:00Z"), 2)).toBe(
      "metric_evaluation:s-1:2026-11-15T21:00:00.000Z:failed:2",
    );
  });
});

describe("evaluateMetricSubscription", () => {
  const now = new Date("2026-10-28T10:00:00Z");
  const fire = new Date("2026-10-28T09:59:00Z");
  const above: MetricSubscriptionTrigger = { kind: "threshold", direction: "above", value: 10 };
  const run = (state: "armed" | "crossed", value: number | null, trigger: MetricSubscriptionTrigger = above) =>
    evaluateMetricSubscription({ trigger, state, time_zone: "UTC" }, fire, { kind: "result", value, previous: null }, { now });

  it("notifies on crossing and on recovery only, then re-arms", () => {
    let state: "armed" | "crossed" = "armed";
    const notices: (string | undefined)[] = [];
    for (const value of [8, 11, 12, 15, 9, 7, 11]) {
      const step = run(state, value);
      notices.push(step.notice);
      state = (step.patch.state as "armed" | "crossed" | undefined) ?? state;
    }
    expect(notices).toEqual([undefined, "threshold_crossed", undefined, undefined, "recovered", undefined, "threshold_crossed"]);
  });

  it("is crossed at its first evaluation when set already past the line, and holds on the line itself and on no value", () => {
    expect(run("armed", 20).notice).toBe("threshold_crossed");
    expect(run("armed", 10).notice).toBeUndefined();
    expect(run("crossed", null)).toEqual({ patch: expect.not.objectContaining({ state: expect.anything() }), notice: undefined });
    expect(run("armed", 5, { kind: "threshold", direction: "below", value: 6 }).notice).toBe("threshold_crossed");
  });

  it("re-evaluates a threshold one interval on, and a schedule at its next fire time", () => {
    expect(run("armed", 1).patch.next_fire_at).toBe("2026-10-28T10:05:00.000Z");
    const scheduled = evaluateMetricSubscription(
      { trigger: { kind: "schedule", every: "day", hour: 9 }, state: "armed", time_zone: "UTC" },
      new Date("2026-10-28T09:00:00Z"),
      { kind: "result", value: 3, previous: 2 },
      { now },
    );
    expect(scheduled).toEqual({
      patch: expect.objectContaining({ next_fire_at: "2026-10-29T09:00:00.000Z", last_fire_at: "2026-10-28T09:00:00.000Z", attempt_count: 0 }),
      notice: "scheduled",
    });
  });

  it("ends on a denial and owes one subscription_ended, unless its subject can receive nothing", () => {
    const denied = evaluateMetricSubscription({ trigger: above, state: "crossed", time_zone: "UTC" }, fire, { kind: "denied", reason: "scope_lost" }, { now });
    expect(denied).toEqual({
      patch: expect.objectContaining({ state: "ended", next_fire_at: null, ended_reason: "scope_lost" }),
      notice: "subscription_ended",
    });
    const gone = evaluateMetricSubscription({ trigger: above, state: "armed", time_zone: "UTC" }, fire, { kind: "denied", reason: "subject_deactivated" }, { now });
    expect(gone.notice).toBeUndefined();
  });

  it("records a failed run and leaves the fire time due (ARCH-24)", () => {
    const failed = evaluateMetricSubscription({ trigger: above, state: "armed", time_zone: "UTC" }, fire, { kind: "failed", code: "internal_error", attempt: 1 }, { now });
    expect(failed).toEqual({
      patch: { attempt_count: 1, last_error: "internal_error", failed_at: now.toISOString() },
      notice: undefined,
    });
  });
});
