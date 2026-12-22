/**
 * The PostgreSQL reference's role split on a real server (`DATA-05`): every
 * role runs exactly its own statements and is refused the rest, and the split
 * re-applies cleanly. Role tests need a superuser live role and otherwise
 * skip (counted by the live guard); the first test renames roles to the login
 * so the SQL is proved on any tier.
 */
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import {
  applyMigrations,
  createPgAuditOutbox,
  createPgAuditOutboxReader,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgRateLimiter,
  pgHandleOf,
  pruneBudgetSpend,
  pruneIdempotencyKeys,
  pruneRateLimitAdmits,
  RUNTIME_PG_MIGRATIONS,
  RUNTIME_PG_TABLES,
  splitOnSemicolons,
} from "../../../runtime-pg/src/index.js";
import type { MigrateReport, Queryable } from "../../../runtime-pg/src/index.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { canManageRoles, connectAs, NEEDS_SUPERUSER, queryAs } from "../../../runtime-pg/test/live/support.js";
import type { AuditEnvelope } from "../../src/index.js";

const reference = fileURLToPath(new URL("../../src/examples/postgresql-app/", import.meta.url));

const { roles: ROLES, rename } = runRoles({
  owner: "example_migration_owner",
  invocation: "example_app_invocation",
  billing: "example_billing_runtime",
  billingReader: "example_billing_reader",
  purchasing: "example_purchasing_runtime",
  purchasingReader: "example_purchasing_reader",
  drain: "example_outbox_drain",
  prune: "example_runtime_prune",
});

const tables = RUNTIME_PG_TABLES;
const DENIED = /permission denied/;

let db: IsolatedDatabase;
let rolesAvailable = false;
let dir: string | undefined;
const runs: MigrateReport[] = [];

/** The reference's migrations directory as an adopter lays it out: numbered files plus the split. */
function adopterLayout(): string {
  const made = mkdtempSync(join(tmpdir(), "actionspace-reference-"));
  for (const name of ["0000_initial.sql", "0001_maintain_updated_at.sql"]) {
    copyFileSync(join(reference, "migrations", name), join(made, name));
  }
  mkdirSync(join(made, "meta"));
  writeFileSync(join(made, "role-split.sql"), rename(readFileSync(join(reference, "role-split.sql"), "utf8")));
  return made;
}

async function migrate(): Promise<void> {
  const connection = await db.connect();
  try {
    await applyMigrations(connection, { app: "example-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    runs.push(await applyMigrations(connection, { app: "example", dir: dir ?? "", owner: ROLES.owner }));
  } finally {
    await connection.release();
  }
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 4 });
  rolesAvailable = await canManageRoles(db.raw);
  if (!rolesAvailable) return;
  dir = adopterLayout();
  await migrate();
  await migrate();
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db.close(rolesAvailable ? { dropRoles: Object.values(ROLES) } : {});
});

function needRoles(ctx: TestContext): void {
  if (!rolesAvailable) ctx.skip(NEEDS_SUPERUSER);
}

const as = (role: string): Queryable => queryAs(() => db.connect(), role);

function envelope(id: string): AuditEnvelope {
  return { id, result: "success", action: "billing.issue_invoice" } as unknown as AuditEnvelope;
}

describe("DATA-05, the runner applies the reference role split on every run", () => {
  it("applies every statement but CREATE ROLE twice, with each role renamed to the login", async () => {
    const plain = await createIsolatedDatabase(liveDbConfig);
    try {
      const connection = await plain.connect();
      try {
        await applyMigrations(connection, { app: "example-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
        await applyMigrations(connection, { app: "example", dir: join(reference, "migrations"), roleSplit: false });
        const statements = splitOnSemicolons(readFileSync(join(reference, "role-split.sql"), "utf8"))
          .filter((statement) => !statement.startsWith("CREATE ROLE"))
          .map((statement) => statement.replace(/\bexample_[a-z_]+/g, liveDbConfig.user));
        for (let run = 0; run < 2; run += 1) {
          for (const statement of statements) await connection.query(statement);
        }
      } finally {
        await connection.release();
      }
    } finally {
      await plain.close();
    }
  });

  it("re-applies every statement on a second run that applies no migration", (ctx) => {
    needRoles(ctx);
    expect(runs[0]?.applied).toEqual(["0000_initial.sql", "0001_maintain_updated_at.sql"]);
    expect(runs[1]?.applied).toEqual([]);
    expect(runs[1]?.roleSplitStatements).toBe(runs[0]?.roleSplitStatements);
    expect(runs[1]?.roleSplitStatements).toBeGreaterThan(0);
  });

  it("leaves the migration owner owning every schema and table", async (ctx) => {
    needRoles(ctx);
    const owned = await db.raw(
      `SELECT schemaname || '.' || tablename AS t, tableowner FROM pg_tables
       WHERE schemaname IN ('billing', 'purchasing', 'runtime') ORDER BY 1`,
    );
    const tables = ["billing.invoices", "purchasing.purchase_orders", ...Object.values(RUNTIME_PG_TABLES)].sort();
    expect(owned.rows.map((row) => row["t"])).toEqual(tables);
    for (const row of owned.rows) expect(row["tableowner"]).toBe(ROLES.owner);
  });
});

describe("the invocation role runs the ports outside a unit, and nothing more", () => {
  it("takes a rate limit, records and reads spend, and claims, completes and releases a key", async (ctx) => {
    needRoles(ctx);
    const client = async (): Promise<Queryable> => as(ROLES.invocation);
    const connect = () => connectAs(() => db.connect(), ROLES.invocation);
    const config = { client, handleOf: pgHandleOf, tables };

    const limiter = createPgRateLimiter({ ...config, connect });
    await expect(limiter.take({ capability: "issue_invoice", principalSub: "usr_a", limit: "5/minute" })).resolves
      .toEqual({ allowed: true });

    const budget = createPgBudgetLedger(config);
    const cap = { currency: "USD", per_principal_per_day: 100 };
    await budget.record({ capability: "issue_invoice", principalSub: "usr_a", spend: { currency: "USD", amount: 40 } });
    await budget.record({ capability: "issue_invoice", principalSub: "usr_a", spend: { currency: "USD", amount: 40 } });
    await expect(budget.hasRoom({ key: { capability: "issue_invoice" }, principalSub: "usr_a", cap })).resolves.toBe(true);

    const idem = createPgIdempotencyStore(config);
    const head = { capability: "issue_invoice", principalSub: "usr_a" };
    const first = await idem.claim({ ...head, key: "k-1", intent_hash: "h" });
    expect(first.status).toBe("claimed");
    if (first.status !== "claimed") return;
    await idem.complete({ ...head, key: "k-1", claim_token: first.claim_token, output: { ok: true } });
    await expect(idem.claim({ ...head, key: "k-1", intent_hash: "h" })).resolves.toMatchObject({ status: "completed" });
    const second = await idem.claim({ ...head, key: "k-2", intent_hash: "h" });
    if (second.status !== "claimed") throw new Error("expected a claim");
    await idem.release({ ...head, key: "k-2", claim_token: second.claim_token });

    const outbox = createPgAuditOutbox({ client, handleOf: pgHandleOf, table: tables.audit_outbox });
    await outbox.stage({ envelope: envelope("aud_invocation") });
  });

  it("is refused reading or changing the outbox, deleting spend, and any domain table", async (ctx) => {
    needRoles(ctx);
    const invocation = as(ROLES.invocation);
    await expect(invocation.query("SELECT id FROM runtime.audit_outbox")).rejects.toThrow(DENIED);
    await expect(invocation.query("UPDATE runtime.audit_outbox SET delivered_at = now()")).rejects.toThrow(DENIED);
    await expect(invocation.query("DELETE FROM runtime.audit_outbox")).rejects.toThrow(DENIED);
    await expect(invocation.query("DELETE FROM runtime.budget_spend")).rejects.toThrow(DENIED);
    await expect(invocation.query("SELECT id FROM billing.invoices")).rejects.toThrow(DENIED);
    await expect(invocation.query("TRUNCATE runtime.rate_limit_admit")).rejects.toThrow(DENIED);
  });
});

describe("a domain runtime role inside its unit", () => {
  const handles = createPgDomainHandles({
    connect: () => db.connect(),
    roleFor: ({ domain, read_only }) =>
      domain === "billing" ? (read_only ? ROLES.billingReader : ROLES.billing) : ROLES.purchasing,
  });

  it("writes its table, stages its audit row and completes its claim in one commit", async (ctx) => {
    needRoles(ctx);
    const config = { client: async () => as(ROLES.invocation), handleOf: pgHandleOf, tables };
    const idem = createPgIdempotencyStore(config);
    const head = { capability: "issue_invoice", principalSub: "usr_b", key: "k-unit" };
    const claim = await idem.claim({ ...head, intent_hash: "h" });
    if (claim.status !== "claimed") throw new Error("expected a claim");

    const unit = await handles.begin({ domain: "billing", read_only: false });
    await pgHandleOf(unit).query(
      "INSERT INTO billing.invoices (id, purchase_order_id, state, amount_minor, currency) VALUES ('inv_1', 'po_1', 'draft', 100, 'USD')",
    );
    await createPgAuditOutbox({ ...config, table: tables.audit_outbox }).stage({ envelope: envelope("aud_unit"), unit });
    await idem.complete({ ...head, claim_token: claim.claim_token, output: { id: "inv_1" }, unit });
    await unit.commit();

    const stored = await db.raw("SELECT status FROM runtime.idempotency_key WHERE key = 'k-unit'");
    expect(stored.rows).toEqual([{ status: "completed" }]);
    expect((await db.raw("SELECT id FROM runtime.audit_outbox WHERE id = 'aud_unit'")).rows).toHaveLength(1);
  });

  it.for([
    ["a stored response", "SELECT output FROM runtime.idempotency_key"],
    ["an intent hash", "SELECT intent_hash FROM runtime.idempotency_key"],
    ["the outbox", "SELECT id FROM runtime.audit_outbox"],
    ["another domain's table", "SELECT id FROM purchasing.purchase_orders"],
    ["the rate limiter's log", "SELECT id FROM runtime.rate_limit_admit"],
    ["a delete of a key", "DELETE FROM runtime.idempotency_key"],
  ] as const)("is refused %s", async ([, statement], ctx) => {
    needRoles(ctx);
    const unit = await handles.begin({ domain: "billing", read_only: false });
    try {
      await expect(pgHandleOf(unit).query(statement)).rejects.toThrow(DENIED);
    } finally {
      await unit.rollback();
    }
  });

  it("reads through the reader role and cannot write", async (ctx) => {
    needRoles(ctx);
    const unit = await handles.begin({ domain: "billing", read_only: true });
    try {
      await pgHandleOf(unit).query("SELECT id FROM billing.invoices");
      await expect(pgHandleOf(unit).query("SELECT id FROM runtime.idempotency_key")).rejects.toThrow(DENIED);
    } finally {
      await unit.rollback();
    }
    const reader = as(ROLES.billingReader);
    await expect(reader.query("DELETE FROM billing.invoices")).rejects.toThrow(DENIED);
  });
});

describe("the drain and prune roles", () => {
  it("lets the drain read, mark and prune the outbox", async (ctx) => {
    needRoles(ctx);
    await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ('aud_drain', '{}', now())");
    const reader = createPgAuditOutboxReader({ client: async () => as(ROLES.drain), table: tables.audit_outbox });
    const pending = await reader.pending(100);
    expect(pending.map((row) => row.id)).toContain("aud_drain");
    for (const row of pending) await reader.markDelivered(row.id);
    expect(await reader.pending(100)).toEqual([]);
    expect(await reader.pruneDelivered(0)).toBeGreaterThan(0);
  });

  it("refuses the drain every other table and a forged row", async (ctx) => {
    needRoles(ctx);
    const drain = as(ROLES.drain);
    await expect(drain.query("SELECT key FROM runtime.idempotency_key")).rejects.toThrow(DENIED);
    await expect(drain.query("SELECT id FROM billing.invoices")).rejects.toThrow(DENIED);
    await expect(
      drain.query("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ('forged', '{}', now())"),
    ).rejects.toThrow(DENIED);
    await expect(drain.query("UPDATE runtime.audit_outbox SET envelope = '{}'")).rejects.toThrow(DENIED);
  });

  it("lets the prune role run every control-table prune", async (ctx) => {
    needRoles(ctx);
    const config = { client: async () => as(ROLES.prune), handleOf: pgHandleOf, tables };
    await expect(pruneIdempotencyKeys(config)).resolves.toBeGreaterThanOrEqual(0);
    await expect(pruneRateLimitAdmits(config)).resolves.toBeGreaterThanOrEqual(0);
    await expect(pruneBudgetSpend(config, { retain_days: 1 })).resolves.toBeGreaterThanOrEqual(0);
  });

  it("refuses the prune role any read of content and any write but a delete", async (ctx) => {
    needRoles(ctx);
    const prune = as(ROLES.prune);
    await expect(prune.query("SELECT output FROM runtime.idempotency_key")).rejects.toThrow(DENIED);
    await expect(prune.query("SELECT amount FROM runtime.budget_spend")).rejects.toThrow(DENIED);
    await expect(prune.query("SELECT id FROM runtime.audit_outbox")).rejects.toThrow(DENIED);
    await expect(
      prune.query("INSERT INTO runtime.rate_limit_admit (capability, principal_sub, admitted_at) VALUES ('c', 'p', now())"),
    ).rejects.toThrow(DENIED);
  });
});
