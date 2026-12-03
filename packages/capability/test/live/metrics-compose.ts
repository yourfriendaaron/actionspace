/**
 * The metrics example's composition root for its live files: the example's
 * migrations applied by the runner behind invoice-approval's `0000` and
 * `0001` (the invoices it adds a region to, and their files), every unit
 * under the billing domain's runtime or read-only role with the invoices,
 * files and subscriptions under row-level security, and the registry bound
 * to runtime-pg: `queryMetric` over both metrics, the
 * subscriptions store, notification staging on the capability's unit, the
 * due read and the drain on the drain role's connection, which sends to the
 * capture provider and looks addresses up in a seeded double (`NTF-11`).
 */
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { InvalidToken, createInvoker } from "../../src/index.js";
import type { CapabilityRuntimePorts, Invoke } from "../../src/index.js";
import { mountRest } from "../../src/surfaces/rest.js";
import { createCaptureMessageProvider, createMemoryFreezeStore, createTestAddressLookup, createTestTokens } from "../../src/testing.js";
import type { CaptureMessageProvider, TestAddressLookup, TestTokens } from "../../src/testing.js";
import { APP } from "../../src/examples/invoice-approval/capability.js";
import { createInvoiceRelationStore } from "../../src/examples/invoice-approval/visibility.js";
import { createMetricsApp } from "../../src/examples/metrics/app.js";
import type { MetricsApp } from "../../src/examples/metrics/app.js";
import { attachedFilesQuery } from "../../src/examples/metrics/attached-files.js";
import { overdueQuery } from "../../src/examples/metrics/overdue.js";
import { ALICE, BOB } from "../../src/examples/metrics/seed.js";
import {
  applyMigrations,
  createLogger,
  createPgAuditOutbox,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgMetricSubscriptions,
  createPgNotificationDrainStore,
  createPgNotificationStaging,
  createPgRateLimiter,
  createPgVisibilitySession,
  eraseMetricSubscriptionSubject,
  eraseNotificationSubject,
  pgHandleOf,
  queryMetric,
  readDueMetricSubscriptions,
  RUNTIME_PG_MIGRATIONS,
  RUNTIME_PG_TABLES,
} from "../../../runtime-pg/src/index.js";
import type { Queryable } from "../../../runtime-pg/src/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { connectAs, queryAs } from "../../../runtime-pg/test/live/support.js";

const invoices = fileURLToPath(new URL("../../src/examples/invoice-approval/", import.meta.url));
const example = fileURLToPath(new URL("../../src/examples/metrics/", import.meta.url));

export const AUDIENCE = "https://billing.test";

/** The seeded people the address lookup knows (`NTF-11`). */
const PEOPLE = [ALICE, BOB, "usr_carol"] as const;

/** The roles `role-split.sql` creates, under `prefix`: roles are cluster-global, so each live file takes a prefix of its own. */
export function rolesOf(prefix: string) {
  return {
    owner: `${prefix}_migration_owner`,
    invocation: `${prefix}_app_invocation`,
    runtime: `${prefix}_runtime`,
    reader: `${prefix}_reader`,
    drain: `${prefix}_outbox_drain`,
    prune: `${prefix}_runtime_prune`,
    notifications: `${prefix}_notifications`,
    notificationsReader: `${prefix}_notifications_reader`,
    notificationDrain: `${prefix}_notification_drain`,
    notificationPrune: `${prefix}_notification_prune`,
  } as const;
}
export type Roles = ReturnType<typeof rolesOf>;
/** As the example's `role-split.sql` spells them. */
export const ROLES = rolesOf("metrics");

/**
 * Applies runtime-pg's migrations, then the example's: invoice-approval's
 * `0000_invoices.sql` and `0001_files.sql`, and the example's own files and
 * role split, copied side by side as an adopter lays out a migrations
 * directory. Returns the directory, which the caller removes.
 */
export async function applyExample(db: IsolatedDatabase, roles: Roles = ROLES): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-metrics-"));
  for (const name of ["0000_invoices.sql", "0001_files.sql"]) copyFileSync(join(invoices, "migrations", name), join(dir, name));
  for (const name of readdirSync(join(example, "migrations"))) copyFileSync(join(example, "migrations", name), join(dir, name));
  const split = readFileSync(join(example, "role-split.sql"), "utf8");
  writeFileSync(join(dir, "role-split.sql"), split.replaceAll("metrics_", roles.owner.replace(/_migration_owner$/, "_")));
  const connection = await db.connect();
  try {
    await applyMigrations(connection, { app: "metrics-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    await applyMigrations(connection, { app: APP, dir, owner: roles.owner });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    await connection.release();
  }
  return dir;
}

export interface Composed {
  app: MetricsApp;
  rest: Hono;
  invoke: Invoke;
  tokens: TestTokens;
  /** The capture inbox (`NTF-11`): every message the drain sent. */
  capture: CaptureMessageProvider;
  /** The seeded address lookup: each seeded person's synthetic address. */
  addresses: TestAddressLookup;
  ports: CapabilityRuntimePorts;
}

/** The app's origin: the base of every notification link (`NTF-05`). */
export const ORIGIN = "https://billing.test";

export interface ComposeOptions {
  roles?: Roles;
  /** The clock the subscriptions, the dashboard's presets, the drain and the tick read; the metric's own `now()` is the database's. */
  now?: () => Date;
}

export async function composeMetrics(db: IsolatedDatabase, options: Roles | ComposeOptions = {}): Promise<Composed> {
  const { roles = ROLES, now = () => new Date() } = "owner" in options ? { roles: options } : options;
  const connect = () => db.connect();
  const invocation = async (): Promise<Queryable> => queryAs(connect, roles.invocation);
  const tables = RUNTIME_PG_TABLES;
  // `DATA-05`: the notifications domain's units run as its own roles; every other domain's as the runtime's.
  const handles = createPgDomainHandles({
    connect,
    roleFor: ({ domain, read_only }) =>
      domain === "notifications" ? (read_only ? roles.notificationsReader : roles.notifications) : read_only ? roles.reader : roles.runtime,
  });
  const visibilitySession = createPgVisibilitySession({ handleOf: pgHandleOf });
  const logger = createLogger({ app: APP, build: "abc123def456.lock.reg", write: () => undefined });
  const capture = createCaptureMessageProvider();
  const addresses = createTestAddressLookup(Object.fromEntries(PEOPLE.map((sub) => [sub, `${sub}@billing.test`])));
  const app = createMetricsApp({
    count: (handle, period, visible) => queryMetric(handle, period, overdueQuery(visible)),
    countAttachedFiles: (handle, period, visible) => queryMetric(handle, period, attachedFilesQuery(visible)),
    subscriptions: createPgMetricSubscriptions({ handleOf: pgHandleOf, now }),
    staging: createPgNotificationStaging({ handleOf: pgHandleOf, now }),
    due: (tx, read) => readDueMetricSubscriptions({ handleOf: pgHandleOf }, tx, read),
    erasure: {
      subscriptions: (tx, sub) => eraseMetricSubscriptionSubject({ handleOf: pgHandleOf }, tx, sub),
      notifications: (tx, sub) => eraseNotificationSubject({ handleOf: pgHandleOf, role: roles.notificationPrune }, tx, sub),
    },
    notifications: {
      store: createPgNotificationDrainStore({ client: async () => queryAs(connect, roles.notificationDrain) }),
      provider: capture,
      addresses,
      origin: ORIGIN,
      logger,
      now,
    },
    now,
  });
  const ports: CapabilityRuntimePorts = {
    app: APP,
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    freeze: createMemoryFreezeStore(),
    limiter: createPgRateLimiter({ client: invocation, connect: () => connectAs(connect, roles.invocation), handleOf: pgHandleOf, tables }),
    budget: createPgBudgetLedger({ client: invocation, handleOf: pgHandleOf, tables }),
    effects: { stage: async () => undefined, send: async () => undefined, record: async () => undefined },
    audit: { emit: async () => undefined },
    logger,
    handles,
    visibilitySession,
    relations: createInvoiceRelationStore({ handles, session: visibilitySession }),
    outbox: createPgAuditOutbox({ client: invocation, handleOf: pgHandleOf, table: tables.audit_outbox }),
    idempotency: createPgIdempotencyStore({ client: invocation, handleOf: pgHandleOf, tables }),
    now: () => new Date(),
    newId: () => `aud_${randomUUID()}`,
  };
  const invoke = createInvoker(ports, { registry: app.registry });
  const tokens = await createTestTokens({ audience: AUDIENCE });
  const verifier = tokens.verifier(logger);
  const rest = new Hono();
  mountRest(rest, {
    registry: app.registry,
    invoke,
    authenticate: async (c, { correlation_id }) => {
      const token = /^Bearer +([^\s,]+)$/i.exec(c.req.header("authorization")?.trim() ?? "")?.[1];
      if (token === undefined) throw new InvalidToken(undefined, "credentials_missing");
      return verifier.verify(token, "fresh", { correlation_id });
    },
    logger,
    typeBaseUri: "https://billing.test/errors",
    newCorrelationId: () => `cor_${randomUUID()}`,
    newRequestId: () => `req_${randomUUID()}`,
    build: { stamp: "test_build" },
  });
  return { app, rest, invoke, tokens, capture, addresses, ports };
}
