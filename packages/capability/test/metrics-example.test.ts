/**
 * The metrics example's registry (`CAP-04`, `CAP-20`): `count_overdue_invoices`
 * and `count_attached_files` build under a stub binding, declare the list
 * form of visibility, and the agent surface projects each as a tool whose
 * description names the unit, the grains and the dimensions an assistant
 * picks it by, then its definition, owner and version. `describe_dashboard`
 * lists the billing overview by name, title and summary, and every seeded
 * person may call it. The example's migrations are runtime-pg's renders,
 * committed after its own `0001`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { metricOf } from "../src/index.js";
import type { Invoke } from "../src/index.js";
import { mountMcp } from "../src/surfaces/mcp.js";
import { SCOPES } from "../src/examples/invoice-approval/capability.js";
import { ATTACHED_FILES, DASHBOARD_READ_SCOPE, OVERDUE } from "../src/examples/metrics/capability.js";
import { createMetricsApp } from "../src/examples/metrics/app.js";
import { SEED_USERS } from "../src/examples/metrics/seed.js";
import type { MetricsPorts } from "../src/examples/metrics/app.js";
import { createCaptureMessageProvider, createTestAddressLookup } from "../src/testing.js";
import {
  renderMetricSubscriptionsMigration,
  renderMetricSubscriptionsUuidv7Migration,
  renderNotificationPreferencesPolicyMigration,
  renderNotificationsMigration,
} from "../../runtime-pg/src/index.js";
import { silentLogger, testContext } from "./helpers.js";
import { controlTableGrants, splitOnSemicolons } from "../../runtime-pg/src/index.js";

const unused = (): never => {
  throw new Error("not reached in a registry test");
};

/** Every binding a stub: the registry test reads declarations, never a row. */
export const STUB_PORTS: MetricsPorts = {
  count: async () => ({ value: 0, previous: 0, series: [], as_of: "2026-05-01T00:00:00.000Z" }),
  countAttachedFiles: async () => ({ value: 0, previous: 0, series: [], as_of: "2026-05-01T00:00:00.000Z" }),
  subscriptions: { create: unused, find: unused, list: unused, update: unused },
  staging: { stage: unused },
  due: async () => [],
  erasure: { subscriptions: unused, notifications: unused },
  notifications: {
    store: { claimDue: unused, sendWindow: unused, record: unused, backlog: unused } as unknown as MetricsPorts["notifications"]["store"],
    provider: createCaptureMessageProvider(),
    addresses: createTestAddressLookup(),
    origin: "https://billing.test",
    logger: silentLogger,
    now: () => new Date(),
  },
};

const { registry, capabilities } = createMetricsApp(STUB_PORTS);

async function tools(scopes: readonly string[] = [SCOPES.INVOICE_READ]): Promise<{ name: string; description?: string | undefined }[]> {
  const server = new McpServer({ name: "billing", version: "1.0.0" });
  mountMcp(server, {
    app: "billing",
    registry,
    invoke: (async () => ({})) as Invoke,
    ctx: testContext({ scopes: [...scopes] }),
    typeBaseUri: "https://billing.test/errors",
    newCorrelationId: () => "cor_mcp_1",
    newRequestId: () => "req_mcp_1",
    logger: silentLogger,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "metrics-example-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return (await client.listTools()).tools;
}

describe("count_overdue_invoices", () => {
  it("is a metric over the invoices a caller sees, in the list form of visibility", () => {
    const cap = capabilities.countOverdueInvoices;
    expect(cap.visibility).toEqual({ resource: "billing.invoice", relation: ["member"], list: true });
    expect(metricOf(cap)).toEqual({
      label: "Overdue invoices",
      definition: OVERDUE.definition,
      owner: "Finance operations",
      version: 1,
      unit: "invoices",
      better: "down",
      cap: 400,
      grains: ["day", "week", "month", "quarter"],
      dimensions: ["region"],
    });
  });

  it("is projected as an MCP tool whose description names its unit, grains and dimensions, then its definition", async () => {
    const tool = (await tools()).find((t) => t.name === "billing_count_overdue_invoices");
    expect(tool).toBeDefined();
    const description = tool?.description ?? "";
    expect(description).toContain('in invoices');
    expect(description).toContain("Grains: day, week, month, quarter");
    expect(description).toContain("Dimensions: region");
    const definition = `Definition: ${OVERDUE.definition} Owner: Finance operations. Version 1.`;
    expect(description).toContain(definition);
    // After the label, unit, grains and dimensions, so an agent reads what the metric is before what it means.
    expect(description.indexOf(definition)).toBeGreaterThan(description.indexOf("Dimensions: region"));
  });
});

describe("count_attached_files", () => {
  it("is a metric over the files on invoices a caller sees, under the files' read scope", () => {
    const cap = capabilities.countAttachedFiles;
    expect(cap.required_scope).toBe(SCOPES.FILE_READ);
    expect(cap.visibility).toEqual({ resource: "billing.invoice", relation: ["member"], list: true });
    expect(cap.data_class).toBe("confidential");
    expect(cap.rest).toMatchObject({ method: "GET", path: "/v1/metrics/attached-files" });
    expect(metricOf(cap)).toEqual({
      label: "Attached files",
      definition: ATTACHED_FILES.definition,
      owner: "Finance operations",
      version: 1,
      unit: "files",
      better: "none",
      cap: 400,
      grains: ["day", "week", "month", "quarter"],
      dimensions: [],
    });
  });

  it("is projected as an MCP tool whose description carries its definition, owner and version", async () => {
    const tool = (await tools([SCOPES.FILE_READ])).find((t) => t.name === "billing_count_attached_files");
    expect(tool?.description ?? "").toContain(`Definition: ${ATTACHED_FILES.definition} Owner: Finance operations. Version 1.`);
  });
});

describe("describe_dashboard", () => {
  it("is the example's one dashboard read, under billing:dashboard.read", () => {
    expect(capabilities.describeDashboard.required_scope).toBe(DASHBOARD_READ_SCOPE);
    expect(DASHBOARD_READ_SCOPE).toBe("billing:dashboard.read");
  });

  it("is projected as an MCP tool listing billing_overview with its title and summary", async () => {
    const tool = (await tools([DASHBOARD_READ_SCOPE])).find((t) => t.name === "billing_describe_dashboard");
    expect(tool?.description ?? "").toContain(
      "billing_overview: Billing overview. Overdue invoices this quarter, by region, and the files attached to invoices.",
    );
  });

  it("is open to every seeded person and service", () => {
    for (const user of Object.values(SEED_USERS)) expect(user.scopes).toContain(DASHBOARD_READ_SCOPE);
  });
});

describe("the example's registry", () => {
  it("offers the two metrics, the dashboard, the five subscription capabilities, the due read, the drain and the erasure path", () => {
    const names = registry.serialize().map((c) => c.name).sort();
    expect(names).toEqual([
      "change_metric_subscription",
      "count_attached_files",
      "count_overdue_invoices",
      "deliver_notifications",
      "describe_dashboard",
      "end_metric_subscription",
      "erase_metric_subject",
      "list_due_metric_subscriptions",
      "list_metric_subscriptions",
      "record_metric_evaluation",
      "subscribe_metric",
    ]);
    expect(capabilities.subscribe.required_scope).toBe("billing:metric_subscription.manage");
  });

  it("offers an assistant the subscription tools beside the metric, and never the job's own or the erasure's", async () => {
    const names = (await tools([SCOPES.INVOICE_READ, "billing:metric_subscription.manage"])).map((t) => t.name);
    expect(names).toContain("billing_subscribe_metric");
    expect(names).toContain("billing_list_metric_subscriptions");
    expect(names).not.toContain("billing_record_metric_evaluation");
    expect(names).not.toContain("billing_list_due_metric_subscriptions");
    expect(names).not.toContain("billing_deliver_notifications");
    // `CAP-15`(b): a hard delete keeps nothing to restore from.
    expect(names).not.toContain("billing_erase_metric_subject");
  });
});

describe("the example's migrations", () => {
  const dir = fileURLToPath(new URL("../src/examples/metrics/migrations/", import.meta.url));

  // The bug it catches: a grant pasted into the example's split that drifts from runtime-pg's, which an adopter copying it inherits.
  it("split the roles with runtime-pg's control-table grants exactly as controlTableGrants renders them", () => {
    const roles = readFileSync(fileURLToPath(new URL("../src/examples/metrics/role-split.sql", import.meta.url)), "utf8");
    const rendered = controlTableGrants({
      invocation: "metrics_app_invocation",
      domains: ["metrics_runtime", "metrics_notifications"],
      drain: "metrics_outbox_drain",
      prune: "metrics_runtime_prune",
    });
    expect(
      splitOnSemicolons(roles)
        .filter((statement) => /\bruntime\./.test(statement) || / SCHEMA runtime /.test(statement))
        .filter((statement) => statement.startsWith("GRANT")),
    ).toEqual(rendered);
  });

  it("follow its own region migration, after invoice-approval's 0000 and 0001", () => {
    expect(readdirSync(dir).sort()).toEqual([
      "0001_invoice_region.sql",
      "0002_notifications.sql",
      "0003_metric_subscriptions.sql",
      "0004_notification_envelopes.sql",
      "0005_metric_subscriptions_uuidv7.sql",
      "0006_notification_preferences_policy.sql",
    ]);
  });

  it("are runtime-pg's renders, and a migration once applied is never edited: a later one adds what the template gained (DATA-04)", () => {
    expect(readFileSync(`${dir}0003_metric_subscriptions.sql`, "utf8")).toBe(renderMetricSubscriptionsMigration());
    expect(readFileSync(`${dir}0005_metric_subscriptions_uuidv7.sql`, "utf8")).toBe(renderMetricSubscriptionsUuidv7Migration());
    expect(readFileSync(`${dir}0006_notification_preferences_policy.sql`, "utf8")).toBe(renderNotificationPreferencesPolicyMigration());
    // Every column and status the notifications template renders today, the example's 0002 and 0004 hold together.
    const applied = readFileSync(`${dir}0002_notifications.sql`, "utf8") + readFileSync(`${dir}0004_notification_envelopes.sql`, "utf8");
    const columns = [...renderNotificationsMigration().matchAll(/^ {2}([a-z_]+) [a-z]/gm)].map((match) => match[1]!);
    expect(columns.length).toBeGreaterThan(10);
    for (const column of columns) expect(applied).toMatch(new RegExp(`\\b${column}\\b`));
    expect(applied).toContain("'held'");
  });
});
