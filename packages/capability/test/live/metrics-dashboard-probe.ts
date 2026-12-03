/**
 * The harness of the dashboard model probe (`test/live/metrics-dashboard-probe.test.ts`
 * at the repository root, `WF-25`): the metrics example's registry on the
 * real pipeline and MCP surface, signed in as Alice, with each metric's count
 * a fixed stub so the numbers an answer must give are known. An input a
 * metric refuses is refused as production refuses it. It lives beside the
 * package's live files so the MCP client resolves from this package; it is
 * not a test file, and no tier collects it.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createInvoker } from "../../src/index.js";
import type { MetricNumbers, MetricPeriod } from "../../src/index.js";
import { mountMcp } from "../../src/surfaces/mcp.js";
import { createCaptureMessageProvider, createTestAddressLookup } from "../../src/testing.js";
import { createMetricsApp } from "../../src/examples/metrics/app.js";
import type { MetricsPorts } from "../../src/examples/metrics/app.js";
import { SEED_USERS } from "../../src/examples/metrics/seed.js";
import { silentLogger, testContext, testPorts } from "../helpers.js";

const AS_OF = "2026-03-25T12:00:00.000Z";

/** The stub's numbers: distinct, so the answer can only give them by reading the calls. */
export const OVERDUE_VALUE = 17;
export const FILES_VALUE = 9;

function numbers(value: number, previous: number) {
  return async (_db: unknown, period: MetricPeriod): Promise<MetricNumbers> => ({
    value,
    previous,
    series: period.dimension === undefined ? [] : [{ bucket: period.start, dimension: "emea", value }],
    as_of: AS_OF,
  });
}

const unused = (): never => {
  throw new Error("not reached by a dashboard ask");
};

/** Every port but the two counts: the dashboard ask reaches none of them. */
const PORTS: Omit<MetricsPorts, "count" | "countAttachedFiles"> = {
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

/** The example's registry over the stub counts, on the real pipeline, mounted on MCP for Alice. */
export async function connectDashboardProbe(): Promise<Client> {
  const app = createMetricsApp({ ...PORTS, count: numbers(OVERDUE_VALUE, 12), countAttachedFiles: numbers(FILES_VALUE, 5) });
  // The stub counts read no row, so the session only has to be wired (`DATA-21`).
  const { ports } = testPorts({ app: "billing", visibilitySession: { begin: async () => undefined } });
  const server = new McpServer({ name: "billing", version: "1.0.0" });
  mountMcp(server, {
    app: "billing",
    registry: app.registry,
    invoke: createInvoker(ports, { registry: app.registry }),
    ctx: testContext({
      principal: { sub: SEED_USERS.alice.sub, type: "user", email: "alice@billing.test" },
      acting_for: { sub: SEED_USERS.alice.sub, type: "user" },
      scopes: [...SEED_USERS.alice.scopes],
    }),
    typeBaseUri: "https://billing.test/errors",
    newCorrelationId: () => "cor_probe_1",
    newRequestId: () => "req_probe_1",
    logger: silentLogger,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "metrics-dashboard-probe", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

