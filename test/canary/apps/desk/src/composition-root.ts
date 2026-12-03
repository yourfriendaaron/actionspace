/**
 * desk's composition root: the capability runtime on runtime-pg's ports over
 * the database the deploy's migrate left, the change marks inside its units.
 * The notes and tones themselves stay in the app's own memory store; the
 * audit rows the outbox stages are delivered by `jobs/audit-drain.ts`.
 *
 * SECURITY: the pool connects as desk's runtime role (`DATA-05`); the URL is
 * the configuration accessor's and is never logged (`SEC-05`).
 */
import pg from "pg";
import { createInvoker } from "@yourfriendaaron/capability";
import type { CapabilityRuntimePorts, Invoke, Logger, Registry } from "@yourfriendaaron/capability";
import {
  createPgAuditOutbox,
  createPgBudgetLedger,
  createPgChangeMarks,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgRateLimiter,
  pgHandleOf,
  RUNTIME_PG_TABLES,
} from "@yourfriendaaron/runtime-pg";
import type { Queryable, RuntimePgConnection } from "@yourfriendaaron/runtime-pg";
import { createDeskRegistry } from "./capabilities/desk/notes.js";

export interface DeskRuntime {
  registry: Registry;
  invoke: Invoke;
  close(): Promise<void>;
}

export function createDeskRuntime(options: { databaseUrl: () => string; build: string; logger: Logger }): DeskRuntime {
  const pool = new pg.Pool({ connectionString: options.databaseUrl(), max: 4 });
  const connect = async (): Promise<RuntimePgConnection> => {
    const connection = await pool.connect();
    return { query: (text, values) => connection.query(text, values ? [...values] : undefined), release: async () => connection.release() };
  };
  // A statement-level connection, released after each call.
  const client = async (): Promise<Queryable> => {
    const connection = await connect();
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
  const now = (): Date => new Date();
  const tables = RUNTIME_PG_TABLES;
  const changeMarks = createPgChangeMarks({ handleOf: pgHandleOf });
  const registry = createDeskRegistry(changeMarks);
  const ports: CapabilityRuntimePorts = {
    app: "desk",
    build_stamp: options.build,
    freeze: { isFrozen: async () => false },
    limiter: createPgRateLimiter({ client, connect, handleOf: pgHandleOf, tables, now }),
    budget: createPgBudgetLedger({ client, handleOf: pgHandleOf, tables, now }),
    audit: { emit: async () => undefined },
    logger: options.logger,
    handles: createPgDomainHandles({ connect }),
    outbox: createPgAuditOutbox({ client, handleOf: pgHandleOf, table: tables.audit_outbox, now }),
    idempotency: createPgIdempotencyStore({ client, handleOf: pgHandleOf, tables, now }),
    changeMarks,
    now,
    newId: () => `aud_${crypto.randomUUID()}`,
  };
  return { registry, invoke: createInvoker(ports, { registry }), close: () => pool.end() };
}
