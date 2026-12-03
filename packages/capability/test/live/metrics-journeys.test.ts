/**
 * The metrics example's journeys end to end on a real server, through the
 * calls the page and an assistant make:
 *
 * - metric-subscribe: the page's client asks to be told when this quarter's
 *   overdue invoices rise above a number. With no stored consent the answer is
 *   the kernel's consent page; once the person has granted it, the
 *   subscription is made and listed. Invoices fall due past the line, the
 *   example's tick runs, and exactly one `metric.threshold_crossed` reaches
 *   the capture inbox (`NTF-11`), with the one link to the subscription's
 *   page (`NTF-05`) and no value, since the metric is confidential (`NTF-04`).
 *   The next tick evaluates again and sends nothing new.
 * - metric-ask: a real MCP client over the HTTP transport, signed in as the
 *   same person, calls the metric's tool and gets the numbers the page shows.
 *
 * The kernel's token endpoint is a stand-in for its `act_sub` leg: consent by
 * person, the requested scopes the person holds (`JWT-17`), a token minted by
 * the test key and verified by the app's real verifier. The exchange that
 * calls it is the example's own (`exchange.ts`), over HTTP.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { METRIC_THRESHOLD_EVERY_SECONDS, createInvoker } from "../../src/index.js";
import { mcpHttpHandler } from "../../src/surfaces/mcp.js";
import { buildAuthzContext, captureLogger } from "../../src/testing.js";
import { SCOPES } from "../../src/examples/invoice-approval/capability.js";
import { DELIVER_SCOPE } from "../../src/examples/invoice-approval/jobs/deliver-notifications.js";
import { METRIC_SUBJECT_ERASE_SCOPE, METRIC_SUBSCRIPTION_SCOPE } from "../../src/examples/metrics/capability.js";
import { TOKEN_EXCHANGE_GRANT, createKernelExchange, subscribeConsent } from "../../src/examples/metrics/exchange.js";
import { runMetricsTick } from "../../src/examples/metrics/jobs.js";
import { createMetricsPageClient, overdueInput } from "../../src/examples/metrics/page.js";
import type { PageChoice, PageSubscription } from "../../src/examples/metrics/page.js";
import { ALICE, insertSeed } from "../../src/examples/metrics/seed.js";
import type { SeedInvoice } from "../../src/examples/metrics/seed.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { NEEDS_SUPERUSER, canManageRoles } from "../../../runtime-pg/test/live/support.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { AUDIENCE, ORIGIN, applyExample, composeMetrics, rolesOf } from "./metrics-compose.js";
import type { Composed } from "./metrics-compose.js";

const ROLES = rolesOf(`mjrn${randomBytes(3).toString("hex")}`);
const APP_CLIENT = "app_billing";
const APP_SECRET = randomBytes(24).toString("hex");
const KERNEL = "https://kernel.test";
const ZONE = "UTC";
/** What a signed-in reader of the page holds. */
const READER_SCOPES = [SCOPES.INVOICE_READ, METRIC_SUBSCRIPTION_SCOPE];

let db: IsolatedDatabase;
let rolesMade = false;
let dir: string | undefined;
let composed: Composed;
const closers: (() => Promise<void>)[] = [];

/** The clock the subscriptions, the due read and the drain read; the metric's `now()` is the database's. */
let clock = new Date();
const now = () => new Date(clock.getTime());

/** The kernel's consent store: who granted the app, and each person's live grant. */
const consent = new Set<string>();
const exchanged: string[] = [];

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 8 });
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  dir = await applyExample(db, ROLES);
  await insertSeed((sql, values) => db.raw(sql, [...values]));
  composed = await composeMetrics(db, { roles: ROLES, now });
});

afterAll(async () => {
  for (const close of closers.reverse()) await close();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {});
});

beforeEach(() => {
  clock = new Date();
  consent.clear();
  exchanged.length = 0;
});

function needRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

/** The kernel's `/token`, its `act_sub` leg alone: the app's client credentials, then the person's consent. */
function kernelStandIn(): Hono {
  const kernel = new Hono();
  kernel.post("/token", async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const expected = `Basic ${btoa(`${APP_CLIENT}:${APP_SECRET}`)}`;
    if (c.req.header("authorization") !== expected) return c.json({ error: "invalid_client" }, 401);
    if (form.get("grant_type") !== TOKEN_EXCHANGE_GRANT || form.get("resource") !== AUDIENCE) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const sub = form.get("act_sub") ?? "";
    exchanged.push(sub);
    if (!consent.has(sub)) return c.json({ error: "invalid_grant" }, 400);
    const scopes = (form.get("scope") ?? "").split(" ").filter((scope) => READER_SCOPES.includes(scope));
    const access_token = await composed.tokens.mint({
      sub: APP_CLIENT,
      principal_type: "service",
      act: { sub, principal_type: "user" },
      scopes,
    });
    return c.json({ access_token, token_type: "Bearer", expires_in: 240, issued_token_type: "urn:ietf:params:oauth:token-type:access_token" });
  });
  return kernel;
}

function exchange() {
  const kernel = kernelStandIn();
  const verifier = composed.tokens.verifier(captureLogger());
  return createKernelExchange({
    tokenEndpoint: `${KERNEL}/token`,
    clientId: APP_CLIENT,
    clientSecret: () => APP_SECRET,
    resource: AUDIENCE,
    verify: (token, correlation_id) => verifier.verify(token, "fresh", { correlation_id }),
    logger: captureLogger(),
    fetch: async (input, init) => kernel.fetch(new Request(input, init)),
  });
}

/** The host's authorize URL for the app's client, asking the subscription's scopes and returning to the page. */
const consentPage = (scopes: readonly string[]) =>
  `${KERNEL}/authorize?${new URLSearchParams({ client_id: APP_CLIENT, scope: [...scopes].join(" "), redirect_uri: `${ORIGIN}/metrics/overdue-invoices` })}`;

/** The page's client, signed in as `sub`. */
async function pageClient(sub: string) {
  const token = await composed.tokens.mint({ sub, scopes: READER_SCOPES });
  const ex = exchange();
  return createMetricsPageClient({
    origin: ORIGIN,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      request.headers.set("authorization", `Bearer ${token}`);
      return composed.rest.fetch(request);
    },
    consent: () => subscribeConsent(ex, { act_sub: sub, scopes: READER_SCOPES, correlation_id: `cor_${randomUUID()}` }, consentPage),
    now,
  });
}

function tick() {
  const service = (sub: string, scopes: string[]) =>
    buildAuthzContext({
      principal: { sub, type: "service" },
      acting_for: { sub, type: "service" },
      roles: [],
      scopes,
      claims: "fresh",
      token: { jti: `tok_${randomUUID()}`, iss: KERNEL, aud: AUDIENCE, exp: 4102444800 },
    });
  return runMetricsTick({
    registry: composed.app.registry,
    invoke: createInvoker(composed.ports, { registry: composed.app.registry }),
    exchange: exchange(),
    evaluator: service("svc_metric_evaluation", [METRIC_SUBSCRIPTION_SCOPE, SCOPES.VISIBILITY_BYPASS]),
    deliverer: service("svc_notification_drain", [DELIVER_SCOPE]),
    logger: captureLogger(),
    newCorrelationId: () => `cor_${randomUUID()}`,
    newRunId: () => `run_${randomUUID()}`,
    now,
  });
}

/** Invoices for Alice that fell due a minute ago: inside this quarter to date, wherever the test runs. */
function dueNow(count: number): SeedInvoice[] {
  const due_at = new Date(Date.now() - 60_000).toISOString();
  return Array.from({ length: count }, (_, i) => ({
    id: `inv_now_${randomBytes(4).toString("hex")}_${String(i)}`,
    region: "emea",
    state: "submitted" as const,
    due_at,
    members: [ALICE],
  }));
}

const THIS_QUARTER: PageChoice = { period: "this_quarter", grain: "month", time_zone: ZONE };

describe("metric-subscribe: subscribe above a number, cross it, one notice", () => {
  it("sends a person with no consent to the kernel's consent page, then subscribes, notifies once and holds", async (ctx) => {
    needRoles(ctx);
    const page = await pageClient(ALICE);
    const before = await page.count(THIS_QUARTER);
    if (!("ok" in before)) throw new Error(`count refused: ${before.refused.code}`);
    const threshold = (before.ok.value ?? 0) + 2;
    const choice = { kind: "threshold", direction: "above", value: String(threshold) } as const;

    // No stored consent: the kernel's consent page, and nothing subscribed.
    const first = await page.subscribe(choice, ZONE);
    expect(first).toEqual({ consent_url: consentPage(READER_SCOPES) });
    expect(exchanged).toEqual([ALICE]);

    // The person grants it on the kernel's page and comes back.
    consent.add(ALICE);
    const made = await page.subscribe(choice, ZONE);
    if (!("ok" in made)) throw new Error(`subscribe did not succeed: ${JSON.stringify(made)}`);
    const subscription: PageSubscription = made.ok;
    expect(subscription).toMatchObject({ metric: "count_overdue_invoices", state: "armed", trigger: { kind: "threshold", direction: "above", value: threshold } });
    const listed = await page.subscriptions();
    if (!("ok" in listed)) throw new Error(JSON.stringify(listed.refused));
    expect("ok" in listed && listed.ok.items.map((s) => s.id)).toEqual([subscription.id]);

    // The count crosses the line, and one tick evaluates and delivers.
    await insertSeed((sql, values) => db.raw(sql, [...values]), dueNow(3));
    clock = new Date(clock.getTime() + 1000);
    const crossed = await tick();
    expect(crossed.evaluation).toMatchObject({ due: 1, evaluated: 1, denied: 0, failed: 0 });
    expect(crossed.delivery).toMatchObject({ sent: 1 });
    const inbox = composed.capture.delivered.filter((m) => m.message.to === `${ALICE}@billing.test`);
    expect(inbox).toHaveLength(1);
    const [notice] = inbox;
    expect(notice?.message.subject).toBe("Overdue invoices rose above your threshold");
    // The one link: the app's page for the subscription, from the configured origin (`NTF-05`).
    expect(notice?.message.text).toContain(`${ORIGIN}/metric-subscriptions/${subscription.id}`);
    // Confidential: no number in the body (`NTF-04`).
    expect(notice?.message.text).not.toMatch(/\d+ invoices/);
    const kinds = (await db.raw("SELECT kind, recipient_sub FROM notifications.notifications")).rows;
    expect(kinds).toEqual([{ kind: "metric.threshold_crossed", recipient_sub: ALICE }]);

    // The next evaluation finds it still over the line: nothing new.
    clock = new Date(clock.getTime() + (METRIC_THRESHOLD_EVERY_SECONDS + 1) * 1000);
    const held = await tick();
    expect(held.evaluation).toMatchObject({ due: 1, evaluated: 1 });
    expect(held.delivery).toMatchObject({ sent: 0 });
    expect(composed.capture.delivered).toHaveLength(1);
    expect((await db.raw("SELECT count(*)::int AS n FROM notifications.notifications")).rows).toEqual([{ n: 1 }]);

    // The person ends it from the list as it now reads (each evaluation moved its version); it leaves the list.
    const current = await page.subscriptions();
    if (!("ok" in current)) throw new Error(JSON.stringify(current.refused));
    const [row] = current.ok.items;
    expect(row).toMatchObject({ id: subscription.id, state: "crossed" });
    expect(await page.end(subscription)).toMatchObject({ refused: { status: 409, code: "conflict" } });
    const ended = await page.end(row!);
    expect("ok" in ended && ended.ok.state).toBe("ended");
    const after = await page.subscriptions();
    expect("ok" in after && after.ok.items).toEqual([]);
  });
});

describe("metric-erasure: a person's erasure (DATA-20)", () => {
  it("leaves no subscription and no staged notification, and a following tick stages nothing for them", async (ctx) => {
    needRoles(ctx);
    const page = await pageClient(ALICE);
    const before = await page.count(THIS_QUARTER);
    if (!("ok" in before)) throw new Error(`count refused: ${before.refused.code}`);
    const threshold = (before.ok.value ?? 0) + 2;
    consent.add(ALICE);
    const made = await page.subscribe({ kind: "threshold", direction: "above", value: String(threshold) } as const, ZONE);
    if (!("ok" in made)) throw new Error(`subscribe did not succeed: ${JSON.stringify(made)}`);

    // The count crosses the line: one tick stages and sends the notice.
    await insertSeed((sql, values) => db.raw(sql, [...values]), dueNow(3));
    clock = new Date(clock.getTime() + 1000);
    const crossed = await tick();
    expect(crossed.evaluation).toMatchObject({ due: 1, evaluated: 1 });
    expect(crossed.delivery).toMatchObject({ sent: 1 });

    // A holder of the erasure scope and the visibility bypass erases the person.
    const eraser = buildAuthzContext({
      principal: { sub: "svc_metric_erasure", type: "service" },
      acting_for: { sub: "svc_metric_erasure", type: "service" },
      roles: [],
      scopes: [METRIC_SUBJECT_ERASE_SCOPE, SCOPES.VISIBILITY_BYPASS],
      claims: "fresh",
      token: { jti: `tok_${randomUUID()}`, iss: KERNEL, aud: AUDIENCE, exp: 4102444800 },
    });
    // Earlier journeys in this file leave rows for the same person: the erasure takes every one of them.
    const held = async (sql: string) => ((await db.raw(sql, [ALICE])).rows[0] as { n: number }).n;
    const subscriptions = await held("SELECT count(*)::int AS n FROM metric.subscriptions WHERE subscriber_sub = $1");
    const notifications = await held("SELECT count(*)::int AS n FROM notifications.notifications WHERE recipient_sub = $1");
    expect(subscriptions).toBeGreaterThanOrEqual(1);
    expect(notifications).toBeGreaterThanOrEqual(1);
    const erased = await composed.invoke(
      composed.app.capabilities.eraseMetricSubject,
      { sub: ALICE },
      eraser,
      { correlation_id: `cor_${randomUUID()}`, request_id: `req_${randomUUID()}`, surface: "cli" },
    );
    expect(erased).toEqual({ erased: { subscriptions, notifications, preferences: 0 } });
    expect((await db.raw("SELECT count(*)::int AS n FROM metric.subscriptions WHERE subscriber_sub = $1", [ALICE])).rows[0]).toEqual({ n: 0 });
    expect((await db.raw("SELECT count(*)::int AS n FROM notifications.notifications WHERE recipient_sub = $1", [ALICE])).rows[0]).toEqual({ n: 0 });

    // A following tick finds nothing due for them and stages nothing.
    clock = new Date(clock.getTime() + (METRIC_THRESHOLD_EVERY_SECONDS + 1) * 1000);
    const after = await tick();
    expect(after.evaluation).toMatchObject({ due: 0, evaluated: 0 });
    expect(after.delivery).toMatchObject({ sent: 0 });
  });
});

describe("metric-ask: an MCP client gets the numbers the page shows", () => {
  it("calls the metric's tool over the HTTP transport as the signed-in person", async (ctx) => {
    needRoles(ctx);
    const logger = captureLogger();
    const handle = mcpHttpHandler({
      app: "billing",
      version: "1.0.0",
      registry: composed.app.registry,
      invoke: composed.invoke,
      verifier: composed.tokens.verifier(logger),
      allowedOrigins: [],
      resourceMetadataUrl: `${ORIGIN}/.well-known/oauth-protected-resource`,
      typeBaseUri: `${ORIGIN}/errors`,
      newCorrelationId: () => `cor_${randomUUID()}`,
      newRequestId: () => `req_${randomUUID()}`,
      logger,
    });
    const listener = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
        const body = chunks.length === 0 ? null : Buffer.concat(chunks);
        const answer = await handle(new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: req.method ?? "GET", headers, body }));
        res.writeHead(answer.status, Object.fromEntries(answer.headers));
        res.end(Buffer.from(await answer.arrayBuffer()));
      })();
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => listener.close(() => resolve())));
    const url = new URL(`http://127.0.0.1:${String((listener.address() as AddressInfo).port)}/mcp`);

    const token = await composed.tokens.mint({ sub: ALICE, scopes: READER_SCOPES });
    const client = new Client({ name: "metrics-journey", version: "1.0.0" });
    // The SDK's client transport declares `sessionId` wider than its own `Transport` under `exactOptionalPropertyTypes`.
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    closers.push(() => client.close());

    const tools = (await client.listTools()).tools;
    const tool = tools.find((t) => t.name === "billing_count_overdue_invoices");
    expect(tool?.description).toContain("Dimensions: region");

    const page = await pageClient(ALICE);
    const choice: PageChoice = { period: "this_year", grain: "month", time_zone: ZONE };
    const shown = await page.count(choice);
    if (!("ok" in shown)) throw new Error(`count refused: ${shown.refused.code}`);

    const answer = await client.callTool({
      name: "billing_count_overdue_invoices",
      arguments: overdueInput(choice, now()),
    });
    expect(answer.isError).not.toBe(true);
    // The same numbers and definition; each call's as_of is its own statement's instant, the later one no earlier.
    const { as_of: toolAsOf, ...tool_answer } = answer.structuredContent as typeof shown.ok;
    const { as_of: pageAsOf, ...page_answer } = shown.ok;
    expect(tool_answer).toEqual(page_answer);
    expect(Date.parse(toolAsOf)).toBeGreaterThanOrEqual(Date.parse(pageAsOf));
  });
});
