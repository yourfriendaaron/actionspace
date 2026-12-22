/**
 * The port contract over runtime-pg's adapters on a real server; the test
 * kit's in-memory ports meet the same contract in `test/runtime-ports.test.ts`,
 * so the in-memory set adopters test with keeps PostgreSQL's behaviour
 * (`AUD-10`, `API-13`, `CAP-17`, `CAP-18`, `DATA-05`). Lives here because the
 * contract reads this package's port types.
 */
import { afterAll } from "vitest";
import {
  createPgAuditOutbox,
  createPgAuditOutboxReader,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgEffectIntents,
  createPgIdempotencyStore,
  createPgInteractions,
  createPgRateLimiter,
  interactionsTable,
  pgHandleOf,
  renderInteractionsMigration,
  RUNTIME_PG_TABLES,
  splitOnSemicolons,
} from "../../../runtime-pg/src/index.js";
import type { Queryable } from "../../../runtime-pg/src/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { createPooledDb } from "../../../runtime-pg/test/live/support.js";
import { runtimePortContract } from "../runtime-port-contract.js";

let db: IsolatedDatabase | undefined;

afterAll(async () => {
  await db?.close();
});

runtimePortContract("runtime-pg", async (now) => {
  db = await createPooledDb(4, ["CREATE SCHEMA crm", ...splitOnSemicolons(renderInteractionsMigration({ schema: "crm" }))]);
  const live = db;
  const client = async (): Promise<Queryable> => live.client;
  const tables = RUNTIME_PG_TABLES;
  return {
    limiter: createPgRateLimiter({ client, connect: () => live.connect(), handleOf: pgHandleOf, tables, now }),
    budget: createPgBudgetLedger({ client, handleOf: pgHandleOf, tables, now }),
    idempotency: createPgIdempotencyStore({ client, handleOf: pgHandleOf, tables, now }),
    handles: createPgDomainHandles({ connect: () => live.connect() }),
    outbox: createPgAuditOutbox({ client, handleOf: pgHandleOf, table: tables.audit_outbox, now }),
    drain: createPgAuditOutboxReader({ client, table: tables.audit_outbox, now }),
    effects: createPgEffectIntents({ client, handleOf: pgHandleOf, now }),
    interactions: createPgInteractions({ handleOf: pgHandleOf, table: interactionsTable("crm") }),
  };
});
