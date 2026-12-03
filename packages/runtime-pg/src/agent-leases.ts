// SECURITY: the agent leases that keep one task writing a target at a time, and the least-privilege grants on them, `contracts/security.md` "Security-sensitive paths".
/**
 * The app's agent leases over PostgreSQL (`CAP-32`): the `AgentLeaseStore` of
 * `@yourfriendaaron/capability`. The table is rendered into the app's schema
 * by `renderAgentLeasesMigration`.
 *
 * An acquire and a release run on a connection outside a transaction, and
 * every time is the caller's `now`, never the database clock. An acquire is
 * one upsert: it takes a free or expired row or the holder's own and
 * increments the fence, so two racing acquires never both win. A fence check
 * runs only on the act's own unit handle and locks the row (`FOR UPDATE`) so
 * no acquire passes until the act's transaction ends; given anything else it
 * throws.
 */

import { fileURLToPath } from "node:url";
import type { AgentLeaseStore } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import type { Queryable } from "./types.js";
import { pgHandleOf } from "./unit-of-work.js";

export const AGENT_LEASES_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/agent-leases.sql", import.meta.url),
);

/** The schema the rendered migration creates unless the app names another. */
export const AGENT_LEASES_SCHEMA = "agents";

export interface AgentLeasesTables {
  agent_leases: string;
}

/** The table name the rendered migration creates in `schema`. */
export function agentLeasesTables(schema = AGENT_LEASES_SCHEMA): AgentLeasesTables {
  return { agent_leases: `${assertIdentifier(schema, "agent-leases schema")}.agent_leases` };
}

export const AGENT_LEASES_TABLES: Readonly<AgentLeasesTables> = Object.freeze(agentLeasesTables());

export interface AgentLeasesMigrationOptions {
  /** Default `"agents"`; a lowercase identifier. */
  schema?: string;
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderAgentLeasesMigration(options: AgentLeasesMigrationOptions = {}): string {
  const schema = assertIdentifier(options.schema ?? AGENT_LEASES_SCHEMA, "agent-leases schema");
  return renderTemplate(AGENT_LEASES_MIGRATION_TEMPLATE, { SCHEMA: schema }, "agent-leases");
}

export interface AgentLeaseTableRoles {
  /** The role the agent runtime and the pipeline run as: it takes, releases and checks leases. */
  runtime: string;
}

/**
 * `DATA-05a`. Without terminators, in a fixed order, every statement safe to
 * repeat. The runtime reads and inserts rows and writes only the holder, the
 * fence and the expiry; it never deletes a row, so a fence is never lost. The
 * migration owner owns the table; no role holds more than this.
 */
export function agentLeasesTableGrants(roles: AgentLeaseTableRoles, tables: AgentLeasesTables = AGENT_LEASES_TABLES): string[] {
  const runtime = assertIdentifier(roles.runtime, "agent-lease runtime role");
  const table = assertTableName(tables.agent_leases, "tables.agent_leases");
  const schema = table.split(".")[0] as string;
  return [
    `GRANT USAGE ON SCHEMA ${schema} TO ${runtime}`,
    `GRANT SELECT, INSERT, UPDATE (task_id, fence, expires_at) ON TABLE ${table} TO ${runtime}`,
  ];
}

export interface PgAgentLeaseStoreConfig {
  /** A connection outside a transaction, taken once per acquire or release. */
  client: () => Promise<Queryable>;
  /** Default `AGENT_LEASES_TABLES`. */
  tables?: AgentLeasesTables;
}

/** The agent leases of one app, as the agent runtime and the dispatch pipeline read and write them (`CAP-32`). */
export function createPgAgentLeaseStore(config: PgAgentLeaseStoreConfig): AgentLeaseStore {
  const table = assertTableName((config.tables ?? AGENT_LEASES_TABLES).agent_leases, "tables.agent_leases");
  return {
    async acquire({ resource_type, resource_id, task_id, expires_at, now }) {
      const db = await config.client();
      const taken = await db.query(
        `INSERT INTO ${table} AS l (resource_type, resource_id, task_id, fence, expires_at)
         VALUES ($1, $2, $3, 1, $4::timestamptz)
         ON CONFLICT (resource_type, resource_id) DO UPDATE
           SET task_id = EXCLUDED.task_id, fence = l.fence + 1, expires_at = EXCLUDED.expires_at
         WHERE l.task_id = EXCLUDED.task_id OR l.expires_at <= $5::timestamptz
         RETURNING fence`,
        [resource_type, resource_id, task_id, expires_at, now],
      );
      const row = taken.rows[0];
      if (row !== undefined) return { ok: true, fence: Number(row["fence"]) };
      const holder = await db.query(`SELECT task_id FROM ${table} WHERE resource_type = $1 AND resource_id = $2`, [
        resource_type,
        resource_id,
      ]);
      return { ok: false, holder_task_id: String(holder.rows[0]?.["task_id"] ?? "") };
    },

    async release({ task_id, now }) {
      const db = await config.client();
      const released = await db.query(
        `UPDATE ${table} SET expires_at = $2::timestamptz WHERE task_id = $1 AND expires_at > $2::timestamptz
         RETURNING 1`,
        [task_id, now],
      );
      return released.rows.length;
    },

    async checkFence({ resource_type, resource_id, task_id, fence, now, db }) {
      // The row lock holds only inside the act's own transaction: on any other connection it locks nothing.
      const target = actHandle(db);
      const found = await target.query(
        `SELECT 1 FROM ${table}
          WHERE resource_type = $1 AND resource_id = $2 AND task_id = $3 AND fence = $4 AND expires_at > $5::timestamptz
            FOR UPDATE`,
        [resource_type, resource_id, task_id, fence, now],
      );
      return found.rows.length > 0;
    },
  };
}

/** The act's own unit handle, as `createPgDomainHandles` issued it; anything else is a composition fault. */
function actHandle(db: unknown): Queryable {
  try {
    return pgHandleOf({ handle: db });
  } catch {
    throw new Error("runtime-pg: checkFence runs on the act's own unit handle, issued by createPgDomainHandles, so its row lock holds until the act commits (CAP-32).");
  }
}
