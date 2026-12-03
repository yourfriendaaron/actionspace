/**
 * The fixture app's composition root: the capability runtime over the
 * PostgreSQL app's billing schema, the change marks, the runtime tables and
 * the contacts domain (`contacts.ts`), whose verified inbound the app serves
 * at `/webhooks/<provider>`. One process, one app, no host value: every
 * setting arrives from the stack that starts this fixture.
 */

import { INBOUND_SCOPE, createInvoker } from "@yourfriendaaron/capability";
import type { CapabilityRuntimePorts, Invoke, Logger, Registry, WebhookAnswer, WebhookRequest } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import {
  createPgAuditOutbox,
  createPgBudgetLedger,
  createPgChangeMarks,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgRateLimiter,
  createPgVisibilitySession,
  pgHandleOf,
  RUNTIME_PG_TABLES,
} from "@yourfriendaaron/runtime-pg";
import type { Queryable, RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import { createInvoicesRegistry } from "../capabilities/invoices/invoices.js";
import { agentTaskRelations, defineAppAgentTaskView } from "./agent-tasks.js";
import { defineAppContacts } from "./contacts.js";
import type { AppContactsOptions } from "./contacts.js";

/** The app's database, as the isolated live database hands it over. */
export interface AppDatabase {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  connect(): Promise<RuntimePgConnection>;
}

export interface AppRuntimeOptions {
  db: AppDatabase;
  buildStamp: string;
  compat: number;
  app: string;
  /** The kernel's issuer: the service context the webhook route builds names it, as the kernel's tokens do. */
  kernel: string;
  logger: Logger;
  /** The contacts domain's channel provider, coordinator and inbox (`CNT-01` to `CNT-10`). */
  contacts: AppContactsOptions;
  now?: () => Date;
}

export interface AppRuntime {
  registry: Registry;
  invoke: Invoke;
  ports: CapabilityRuntimePorts;
  /** `/webhooks/<provider>` (`CONN-20`): verifies, then invokes `record_inbound_delivery` under the app's service principal. */
  webhook: (request: WebhookRequest) => Promise<WebhookAnswer>;
}

/** The app's own service principal: the webhook route and the dispatch drain run under it. */
export const APP_SERVICE_SUB = "svc_invoices";

/** A statement-level connection on the app's database, released after each call. */
function statementClient(db: AppDatabase): () => Promise<Queryable> {
  return async () => {
    const connection = await db.connect();
    return {
      query: async (text, values) => {
        try {
          return await connection.query(text, values);
        } finally {
          await connection.release();
        }
      },
    };
  };
}

/** The app's one runtime: read and write units over one database, and the change marks inside them. */
export function createAppRuntime(options: AppRuntimeOptions): AppRuntime {
  const now = options.now ?? (() => new Date());
  const handles = createPgDomainHandles({ connect: () => options.db.connect() });
  const changeMarks = createPgChangeMarks({ handleOf: pgHandleOf });
  const registry = createInvoicesRegistry(changeMarks);
  registry.setCompatLevel(options.compat);
  const client = statementClient(options.db);
  const table = RUNTIME_PG_TABLES;
  const limiter = createPgRateLimiter({ client, connect: (): Promise<RuntimePgConnection> => options.db.connect(), handleOf: pgHandleOf, tables: table, now });
  const contacts = defineAppContacts({ registry, app: options.app, client, options: options.contacts, limiter, logger: options.logger, now });
  // `read_agent_task`: a task's requester, and its agent's sponsor and maintainer, see its live view.
  defineAppAgentTaskView(registry, options.app);
  const ports: CapabilityRuntimePorts = {
    app: options.app,
    build_stamp: options.buildStamp,
    freeze: { isFrozen: async () => false },
    limiter,
    budget: createPgBudgetLedger({ client, handleOf: pgHandleOf, tables: table, now }),
    effects: contacts.effects,
    // `DATA-21`: the contacts domain's relation-form reads run under the caller's effective subject.
    visibilitySession: createPgVisibilitySession({ handleOf: pgHandleOf }),
    relations: agentTaskRelations(options.app, options.db),
    audit: { emit: async () => undefined },
    logger: options.logger,
    handles,
    outbox: createPgAuditOutbox({ client, handleOf: pgHandleOf, table: table.audit_outbox, now }),
    idempotency: createPgIdempotencyStore({ client, handleOf: pgHandleOf, tables: table, now }),
    changeMarks,
    now,
    newId: () => `aud_${crypto.randomUUID()}`,
  };
  const invoke = createInvoker(ports, { registry });
  let deliveries = 0;
  // The route's thin handler invokes the job under the app's service principal and that one scope (`CONN-20`).
  const webhook = contacts.route((input, meta) => {
    deliveries += 1;
    const service = buildAuthzContext({
      principal: { sub: APP_SERVICE_SUB, type: "service" },
      acting_for: { sub: APP_SERVICE_SUB, type: "service" },
      roles: [],
      scopes: [`${options.app}:${INBOUND_SCOPE}`],
      claims: "fresh",
      token: { jti: `${APP_SERVICE_SUB}_webhook_${String(deliveries)}`, iss: options.kernel, aud: options.app, exp: Math.floor(now().getTime() / 1000) + 60 },
    });
    return invoke(contacts.record, input, service, { ...meta, surface: "job" });
  });
  return { registry, invoke, ports, webhook };
}
