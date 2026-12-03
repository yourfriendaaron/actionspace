/**
 * The metrics example's page calls, exchange and tick without a server: the
 * period and grain choices become the metric's input; the subscribe control
 * reaches each of its states (consent needed, subscribed, refused with the
 * capability's issues, over the limit, the app unreachable) from what the
 * routes answer, never from a rule of its own (`DSN-10`); the exchange reads
 * only the kernel's status and `error` code; the tick runs the drain after a
 * failed evaluation.
 */
import { describe, expect, it } from "vitest";
import { METRIC_EVALUATION, NOTIFICATION_DRAIN } from "../src/index.js";
import type { Invoke } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { KernelExchangeFailed, TOKEN_EXCHANGE_GRANT, createKernelExchange, subscribeConsent } from "../src/examples/metrics/exchange.js";
import { metricsSchedules, runMetricsTick } from "../src/examples/metrics/jobs.js";
import type { MetricsTickDeps } from "../src/examples/metrics/jobs.js";
import {
  METRIC_PERIODS,
  PAGE_PERIOD_LABELS,
  PageRefused,
  PageWithdrawn,
  answerOf,
  createMetricsPageClient,
  heldOutcome,
  describeSubscription,
  overdueInput,
  resolvePeriod,
  subscribeInput,
} from "../src/examples/metrics/page.js";
import { testContext } from "./helpers.js";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the page's period and grain", () => {
  it("reads each period to the reader's local date, both ends inclusive", () => {
    expect(resolvePeriod("this_month", "2026-10-28")).toEqual({ start: "2026-10-01", end: "2026-10-28" });
    expect(resolvePeriod("this_quarter", "2026-10-28")).toEqual({ start: "2026-10-01", end: "2026-10-28" });
    expect(resolvePeriod("last_quarter", "2026-10-28")).toEqual({ start: "2026-07-01", end: "2026-09-30" });
    expect(resolvePeriod("last_quarter", "2026-02-14")).toEqual({ start: "2025-10-01", end: "2025-12-31" });
    expect(resolvePeriod("this_year", "2026-10-28")).toEqual({ start: "2026-01-01", end: "2026-10-28" });
  });

  it("offers every period of the one vocabulary, each with its label", () => {
    expect(Object.keys(PAGE_PERIOD_LABELS)).toEqual([...METRIC_PERIODS]);
    expect(PAGE_PERIOD_LABELS.this_month).toBe("This month");
  });

  it("asks the metric by region in the reader's zone, where the local date may differ from UTC", () => {
    // 22:30 UTC on 30 September is 1 October in Dubai: the new quarter.
    const at = new Date("2026-09-30T22:30:00Z");
    expect(overdueInput({ period: "this_quarter", grain: "month", time_zone: "Asia/Dubai" }, at)).toEqual({
      start: "2026-10-01",
      end: "2026-10-01",
      grain: "month",
      time_zone: "Asia/Dubai",
      dimension: "region",
    });
    expect(overdueInput({ period: "this_quarter", grain: "week", time_zone: "UTC" }, at)).toMatchObject({ start: "2026-07-01", end: "2026-09-30" });
  });
});

describe("a read a query cache holds", () => {
  it("answers with the route's answer, and rejects a refusal so the cache keeps the answer it shows", async () => {
    expect(await answerOf(Promise.resolve({ ok: { items: [] } }))).toEqual({ items: [] });
    const refusal = { status: 0, code: "service_unavailable", detail: "The app could not be reached.", correlation_id: null };
    const rejected = await answerOf(Promise.resolve({ refused: refusal })).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(PageRefused);
    expect((rejected as PageRefused).refusal).toEqual(refusal);
  });

  it("resolves a refusal that withdraws the answer, so it replaces the answer the cache holds", async () => {
    const refusal = (status: number, code: string) => ({ status, code, detail: "", correlation_id: "cor_1" });
    for (const [status, code] of [[401, "invalid_token"], [403, "forbidden"], [404, "not_found"], [410, "gone"]] as const) {
      const settled = await answerOf(Promise.resolve({ refused: refusal(status, code) }));
      expect(settled).toBeInstanceOf(PageWithdrawn);
      expect((settled as PageWithdrawn).refusal).toEqual(refusal(status, code));
    }
    for (const [status, code] of [[0, "service_unavailable"], [500, "internal_error"], [0, "gateway_timeout_upstream"], [429, "rate_limited"]] as const) {
      await expect(answerOf(Promise.resolve({ refused: refusal(status, code) }))).rejects.toBeInstanceOf(PageRefused);
    }
  });

  // Catches a withdrawal read from the problem document alone: a gateway's or proxy's own 401, 403, 404 or 410
  // carries an HTML page, read as internal_error, which kept the answer the reader may no longer see.
  it("withdraws the answer on an access refusal whose body is no problem document, and on a withdrawing code at any status", async () => {
    const answered = (response: Response) =>
      createMetricsPageClient({
        origin: "https://billing.test",
        fetch: async () => response.clone(),
        consent: async () => ({ granted: true }),
        now: () => new Date("2026-10-28T09:00:00Z"),
      });
    const choice = { period: "this_quarter", grain: "month", time_zone: "UTC" } as const;
    // The screen picks its state by the code, so a bare 403 reads as forbidden, not as a fault.
    for (const [status, code] of [[401, "invalid_token"], [403, "forbidden"], [404, "not_found"], [410, "gone"]] as const) {
      const page = answered(new Response("<html><body>Forbidden</body></html>", { status, headers: { "content-type": "text/html" } }));
      const settled = await answerOf(page.count(choice));
      expect(settled, `a bare ${String(status)}`).toBeInstanceOf(PageWithdrawn);
      expect((settled as PageWithdrawn).refusal).toEqual({ status, code, detail: "", correlation_id: null });
    }
    const relayed = answered(json(502, { code: "forbidden", detail: "No longer yours.", correlation_id: "cor_5" }));
    expect(await answerOf(relayed.count(choice))).toBeInstanceOf(PageWithdrawn);
    const fault = answered(new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    await expect(answerOf(fault.count(choice))).rejects.toBeInstanceOf(PageRefused);
  });

  // Catches a withdrawal or refusal told apart by `instanceof`: an app bundling two copies of this module read
  // the other copy's withdrawal as the answer itself, and its refusal as a fault with no correlation id.
  it("reads a withdrawal and a refusal made by another copy of the module", async () => {
    const specifier = "../src/examples/metrics/page.js?copy";
    const other = (await import(specifier)) as typeof import("../src/examples/metrics/page.js");
    expect(other.PageWithdrawn).not.toBe(PageWithdrawn);
    const withdrawn = new other.PageWithdrawn({ status: 403, code: "forbidden", detail: "", correlation_id: "cor_1" });
    expect(heldOutcome({ data: withdrawn, error: null })).toEqual({ refused: withdrawn.refusal });
    const refused = new other.PageRefused({ status: 429, code: "rate_limited", detail: "", correlation_id: "cor_2" });
    expect(heldOutcome({ data: undefined, error: refused })).toEqual({ refused: refused.refusal });
  });

  // Catches a superseded or aborted first read shown as a fault: nothing has settled, so the screen is still loading.
  it("shows a first read its caller aborted as loading, not as a refusal", () => {
    expect(heldOutcome({ data: undefined, error: new DOMException("The read was superseded.", "AbortError") })).toBeUndefined();
    const held = { items: [] };
    expect(heldOutcome({ data: held, error: new DOMException("The read was superseded.", "AbortError") })).toEqual({ ok: held });
  });

  it("refuses a read whose deadline passes while its body is still arriving as the timeout, not a fault", async () => {
    const page = createMetricsPageClient({
      origin: "https://billing.test",
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new DOMException("The read took too long.", "TimeoutError"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      consent: async () => ({ granted: true }),
      now: () => new Date("2026-10-28T09:00:00Z"),
    });
    expect(await page.count({ period: "this_quarter", grain: "month", time_zone: "UTC" })).toEqual({
      refused: { status: 0, code: "gateway_timeout_upstream", detail: "The app took too long to answer.", correlation_id: null },
    });
  });

  it("shows what the last settled read gave through a failure that passes, withdrawal included", () => {
    const refused = (code: string) => new PageRefused({ status: 0, code, detail: "", correlation_id: null });
    const held = { items: [] };
    expect(heldOutcome({ data: held, error: refused("service_unavailable") })).toEqual({ ok: held });
    const withdrawn = new PageWithdrawn({ status: 403, code: "forbidden", detail: "", correlation_id: "cor_1" });
    expect(heldOutcome({ data: withdrawn, error: refused("service_unavailable") })).toEqual({ refused: withdrawn.refusal });
    expect(heldOutcome({ data: undefined, error: refused("service_unavailable") })).toMatchObject({ refused: { code: "service_unavailable" } });
    expect(heldOutcome({ data: undefined, error: new Error("boom") })).toMatchObject({ refused: { code: "internal_error", correlation_id: null } });
    expect(heldOutcome({ data: undefined, error: null })).toBeUndefined();
  });
});

describe("the subscribe control", () => {
  it("watches this quarter to date, and sends what the reader typed for the capability to judge", () => {
    expect(subscribeInput({ kind: "threshold", direction: "above", value: " 12 " }, "UTC")).toEqual({
      metric: "count_overdue_invoices",
      input: { grain: "quarter" },
      time_zone: "UTC",
      trigger: { kind: "threshold", direction: "above", value: 12 },
    });
    // Blank is sent as null: the refusal is the capability's, naming the field.
    expect(subscribeInput({ kind: "threshold", direction: "below", value: "" }, "UTC")).toMatchObject({ trigger: { value: null } });
    expect(subscribeInput({ kind: "schedule", every: "week", hour: 8 }, "Asia/Dubai")).toMatchObject({
      time_zone: "Asia/Dubai",
      trigger: { kind: "schedule", every: "week", hour: 8 },
    });
  });

  it("says each subscription in the reader's words", () => {
    expect(describeSubscription({ time_zone: "UTC", trigger: { kind: "threshold", direction: "above", value: 20 } })).toBe(
      "When overdue invoices this quarter go above 20",
    );
    expect(describeSubscription({ time_zone: "Asia/Dubai", trigger: { kind: "schedule", every: "week", hour: 8 } })).toBe(
      "Every Monday at 08:00 Asia/Dubai",
    );
  });

  const SUBSCRIPTION = { id: "0b8e7f52-6d0e-4f3c-9a51-3f0f6f1d2a10", version: 1, state: "armed" };

  function client(answer: Response | Error, consent: "granted" | "needed" = "granted") {
    const sent: Request[] = [];
    const page = createMetricsPageClient({
      origin: "https://billing.test",
      fetch: async (input, init) => {
        sent.push(new Request(input, init));
        if (answer instanceof Error) throw answer;
        return answer.clone();
      },
      consent: async () => (consent === "granted" ? { granted: true } : { consent_url: "https://kernel.test/authorize?client_id=app_billing" }),
      now: () => new Date("2026-10-28T09:00:00Z"),
    });
    return { page, sent };
  }
  const choice = { kind: "threshold", direction: "above", value: "12" } as const;

  it("sends a reader with no stored consent to the kernel's consent page, and subscribes nothing", async () => {
    const { page, sent } = client(json(201, SUBSCRIPTION), "needed");
    expect(await page.subscribe(choice, "UTC")).toEqual({ consent_url: "https://kernel.test/authorize?client_id=app_billing" });
    expect(sent).toEqual([]);
  });

  it("answers a consent probe that fails with a refusal, not a rejection", async () => {
    const { sent } = client(json(201, SUBSCRIPTION));
    const page = createMetricsPageClient({
      origin: "https://billing.test",
      fetch: async () => json(201, SUBSCRIPTION),
      consent: () => Promise.reject(new KernelExchangeFailed(503)),
      now: () => new Date("2026-10-28T09:00:00Z"),
    });
    expect(await page.subscribe(choice, "UTC")).toMatchObject({ refused: { code: "service_unavailable" } });
    expect(sent).toEqual([]);
  });

  it("subscribes through the route once consent is held", async () => {
    const { page, sent } = client(json(201, SUBSCRIPTION));
    expect(await page.subscribe(choice, "UTC")).toEqual({ ok: SUBSCRIPTION });
    expect(sent.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(["POST /v1/metric-subscriptions"]);
    expect(await sent[0]!.json()).toEqual(subscribeInput(choice, "UTC"));
  });

  it("shows the capability's own issues for an input it refuses", async () => {
    const problem = {
      code: "invalid_input",
      status: 400,
      detail: "The input is not valid.",
      correlation_id: "cor_1",
      errors: [{ path: "trigger.value", code: "invalid_type", message: "Expected number, received null" }],
    };
    const { page } = client(json(400, problem));
    expect(await page.subscribe(choice, "UTC")).toEqual({
      refused: {
        status: 400,
        code: "invalid_input",
        detail: "The input is not valid.",
        correlation_id: "cor_1",
        issues: [{ path: "trigger.value", message: "Expected number, received null" }],
      },
    });
  });

  it("carries the limit's refusal and an over-limit wait as the route said them", async () => {
    const limit = { code: "billing.metric_subscription_limit", status: 422, detail: "You already hold 20 metric subscriptions on this app: end one first.", correlation_id: "cor_2" };
    expect(await client(json(422, limit)).page.subscribe(choice, "UTC")).toMatchObject({ refused: { code: "billing.metric_subscription_limit", detail: limit.detail } });
    const slow = { code: "rate_limited", status: 429, detail: "Too many requests.", correlation_id: "cor_3", retry_after_seconds: 30 };
    expect(await client(json(429, slow)).page.subscribe(choice, "UTC")).toMatchObject({ refused: { code: "rate_limited", retry_after_seconds: 30 } });
  });

  it("reads an app it cannot reach as no request at all: no correlation id to quote", async () => {
    expect(await client(new TypeError("fetch failed")).page.subscribe(choice, "UTC")).toEqual({
      refused: { status: 0, code: "service_unavailable", detail: "The app could not be reached.", correlation_id: null },
    });
  });

  it("ends a subscription at the version the list showed", async () => {
    const { page, sent } = client(json(200, { ...SUBSCRIPTION, state: "ended", version: 4 }));
    await page.end({ id: SUBSCRIPTION.id, version: 3 });
    expect(`${sent[0]!.method} ${new URL(sent[0]!.url).pathname}`).toBe(`POST /v1/metric-subscriptions/${SUBSCRIPTION.id}/end`);
    expect(await sent[0]!.json()).toEqual({ expected_version: 3 });
  });
});

describe("the kernel exchange", () => {
  function exchange(answer: Response) {
    const sent: Request[] = [];
    const logger = captureLogger();
    const ex = createKernelExchange({
      tokenEndpoint: "https://kernel.test/token",
      clientId: "app_billing",
      clientSecret: () => "s3cret-value",
      resource: "https://billing.test",
      verify: async () => testContext({ scopes: ["billing:invoice.read"] }),
      logger,
      fetch: async (input, init) => {
        sent.push(new Request(input, init));
        return answer.clone();
      },
    });
    return { ex, sent, logger };
  }
  const request = { act_sub: "usr_alice", scopes: ["billing:metric_subscription.manage", "billing:invoice.read"], correlation_id: "cor_1" };

  it("presents act_sub under the app's client credentials, for the app's audience and the recorded scopes", async () => {
    const { ex, sent, logger } = exchange(json(200, { access_token: "eyJ.token", token_type: "Bearer" }));
    expect(await ex(request)).toMatchObject({ granted: { scopes: ["billing:invoice.read"] } });
    const form = new URLSearchParams(await sent[0]!.text());
    expect(Object.fromEntries(form)).toEqual({
      grant_type: TOKEN_EXCHANGE_GRANT,
      act_sub: "usr_alice",
      scope: "billing:invoice.read billing:metric_subscription.manage",
      resource: "https://billing.test",
    });
    expect(sent[0]!.headers.get("authorization")).toBe(`Basic ${btoa("app_billing:s3cret-value")}`);
    expect(JSON.stringify(logger.lines)).not.toContain("s3cret-value");
  });

  it("form-encodes the client credentials in the Basic header (RFC 6749 §2.3.1)", async () => {
    const sent: Request[] = [];
    const ex = createKernelExchange({
      tokenEndpoint: "https://kernel.test/token",
      clientId: "app billing",
      clientSecret: () => "s!'()*cret",
      resource: "https://billing.test",
      verify: async () => testContext({ scopes: ["billing:invoice.read"] }),
      logger: captureLogger(),
      fetch: async (input, init) => {
        sent.push(new Request(input, init));
        return json(200, { access_token: "eyJ.token", token_type: "Bearer" });
      },
    });
    await ex(request);
    expect(sent[0]!.headers.get("authorization")).toBe(`Basic ${btoa("app+billing:s%21%27%28%29*cret")}`);
  });

  it("reads invalid_grant as the denial the job records, and anything else as a failure", async () => {
    expect(await exchange(json(400, { error: "invalid_grant", error_description: "No consent." })).ex(request)).toEqual({ refused: "consent_revoked" });
    await expect(exchange(json(400, { error: "invalid_request" })).ex(request)).rejects.toBeInstanceOf(KernelExchangeFailed);
    await expect(exchange(json(503, {})).ex(request)).rejects.toThrow(/status 503/);
    await expect(exchange(json(200, {})).ex(request)).rejects.toBeInstanceOf(KernelExchangeFailed);
  });

  it("answers whether subscribing needs the kernel's consent page", async () => {
    const page = (scopes: readonly string[]) => `https://kernel.test/authorize?scope=${scopes.join("+")}`;
    expect(await subscribeConsent(exchange(json(200, { access_token: "t" })).ex, request, page)).toEqual({ granted: true });
    expect(await subscribeConsent(exchange(json(400, { error: "invalid_grant" })).ex, request, page)).toEqual({
      consent_url: "https://kernel.test/authorize?scope=billing:metric_subscription.manage+billing:invoice.read",
    });
  });
});

describe("the tick", () => {
  function deps(invoke: Invoke): MetricsTickDeps {
    return {
      registry: { find: () => ({ name: NOTIFICATION_DRAIN.job }) } as never,
      invoke,
      exchange: async () => ({ refused: "consent_revoked" }),
      evaluator: testContext(),
      deliverer: testContext(),
      logger: captureLogger(),
      newCorrelationId: () => "cor_tick",
      newRunId: () => "run_tick",
      now: () => new Date("2026-10-28T09:00:00Z"),
    };
  }

  it("runs the evaluation, then the drain, each on its own period", () => {
    const jobs = metricsSchedules(deps((async () => ({})) as Invoke));
    expect(jobs.map((j) => [j.name, j.cadence])).toEqual([
      [METRIC_EVALUATION.job, `rate(${String(METRIC_EVALUATION.period_seconds)} seconds)`],
      [NOTIFICATION_DRAIN.job, `rate(${String(NOTIFICATION_DRAIN.period_seconds)} seconds)`],
    ]);
  });

  it("still delivers what is owed when the evaluation fails, then rejects with that failure", async () => {
    const called: string[] = [];
    const invoke = (async (cap: { name: string }) => {
      called.push(cap.name);
      if (cap.name === NOTIFICATION_DRAIN.job) return { sent: 2, oldest_owed_seconds: 0 };
      throw new Error("the due read failed");
    }) as unknown as Invoke;
    const d = deps(invoke);
    d.registry = { find: (_surface: string, name: string) => ({ name }) } as never;
    await expect(runMetricsTick(d)).rejects.toThrow(/the due read failed|evaluate/);
    expect(called.at(-1)).toBe(NOTIFICATION_DRAIN.job);
  });
});
