/**
 * Static checks that the PostgreSQL reference follows `data.md`: one schema
 * per domain, no cross-domain references, forward-only migrations, database
 * timestamps, integer money, check-constraint enums, and no runtime role
 * holding DDL or another domain's tables. Live grants are proved by
 * `packages/runtime-pg/test/live/role-split.test.ts`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { controlTableGrants, splitOnSemicolons } from "../../runtime-pg/src/index.js";

const root = fileURLToPath(new URL("../src/examples/postgresql-app/", import.meta.url));

/** Comments name the neighbour domain in prose; assertions read code only. */
function read(path: string): string {
  return readFileSync(`${root}${path}`, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*\*.*$/gm, "");
}

const billingSchema = read("db/billing/schema.ts");
const purchasingSchema = read("db/purchasing/schema.ts");
const migrationFiles = readdirSync(`${root}migrations`)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const migrations = new Map(
  migrationFiles.map((name) => [name, readFileSync(`${root}migrations/${name}`, "utf8")]),
);
const roles = readFileSync(`${root}role-split.sql`, "utf8");

describe("the PostgreSQL schema reference", () => {
  it("keeps one schema file per domain with no cross-domain reference", () => {
    expect(billingSchema).toContain('pgSchema("billing")');
    expect(purchasingSchema).toContain('pgSchema("purchasing")');
    // A neighbour named in the schema file is the cross-schema relationship DATA-01a refuses.
    expect(billingSchema).not.toContain("purchasing");
    expect(purchasingSchema).not.toContain("billing");
  });

  it("stores the other domain's identifier as opaque text, not a foreign key", () => {
    expect(billingSchema).toMatch(/purchaseOrderId:\s*text\("purchase_order_id"\)/);
    expect(billingSchema).not.toContain("references(");
    expect(billingSchema).not.toContain("foreignKey");
  });

  it("declares money as integer minor units plus a currency code (DATA-12)", () => {
    expect(billingSchema).toMatch(/amountMinor:\s*integer\("amount_minor"\)/);
    expect(billingSchema).toMatch(/currency:\s*char\("currency",\s*\{\s*length:\s*3\s*\}\)/);
    expect(purchasingSchema).toMatch(/totalMinor:\s*integer\("total_minor"\)/);
    for (const source of [billingSchema, purchasingSchema]) {
      expect(source).not.toContain("doublePrecision");
      expect(source).not.toContain("real(");
      expect(source).not.toContain("numeric(");
    }
  });

  it("declares enums as text with check constraints, not database enums (DATA-13)", () => {
    for (const source of [billingSchema, purchasingSchema]) {
      expect(source).toMatch(/state:\s*text\("state"\)/);
      expect(source).toMatch(/check\("ck_/);
      expect(source).not.toContain("pgEnum");
    }
  });

  it("carries timestamptz created_at/updated_at on every table (DATA-08)", () => {
    for (const source of [billingSchema, purchasingSchema]) {
      const tables = [...source.matchAll(/\.table\(\s*"([a-z_]+)"/g)];
      expect(tables.length).toBeGreaterThan(0);
      expect(source.match(/timestamp\("created_at",\s*\{\s*withTimezone:\s*true\s*\}\)/g))
        .toHaveLength(tables.length);
      expect(source.match(/timestamp\("updated_at",\s*\{\s*withTimezone:\s*true\s*\}\)/g))
        .toHaveLength(tables.length);
    }
  });
});

describe("the PostgreSQL migration reference", () => {
  it("commits generated, numbered, forward-only SQL from the first migration (DATA-03, DATA-04)", () => {
    expect(migrationFiles[0]).toBe("0000_initial.sql");
    for (const name of migrationFiles) {
      expect(name).toMatch(/^\d{4}_/);
      expect(name).not.toMatch(/down|rollback/i);
    }
  });

  it("creates each domain's schema and every table inside it (DATA-01, DATA-02)", () => {
    const initial = migrations.get("0000_initial.sql") ?? "";
    expect(initial).toContain('CREATE SCHEMA "billing"');
    expect(initial).toContain('CREATE SCHEMA "purchasing"');
    for (const table of ['"billing"."invoices"', '"purchasing"."purchase_orders"']) {
      expect(initial).toContain(`CREATE TABLE ${table}`);
    }
    // The outbox is runtime-pg's `runtime.audit_outbox`, one per app.
    expect(initial).not.toContain("audit_outbox");
    expect(initial).not.toContain("DROP TABLE");
    expect(initial).not.toContain("DROP COLUMN");
    expect(initial).not.toContain("CREATE TYPE");
  });

  it("indexes the column a list or filter uses, including the cross-domain id (DATA-10)", () => {
    const initial = migrations.get("0000_initial.sql") ?? "";
    expect(initial).toContain("idx_invoices_purchase_order_id");
    expect(initial).toContain("idx_invoices_state_created_at");
    expect(initial).toContain("idx_purchase_orders_state_created_at");
  });

  it("maintains updated_at in the database, one trigger function per schema (DATA-08)", () => {
    const triggers = migrations.get("0001_maintain_updated_at.sql") ?? "";
    for (const table of ['"billing"."invoices"', '"purchasing"."purchase_orders"']) {
      expect(triggers).toContain(`ON ${table}`);
    }
    expect(triggers).toContain('CREATE FUNCTION "billing"."maintain_updated_at"');
    expect(triggers).toContain('CREATE FUNCTION "purchasing"."maintain_updated_at"');
    // The function must not run as its owner or resolve names via a caller's search path.
    expect(triggers).toContain("SECURITY INVOKER");
    expect(triggers).toContain("SET search_path = pg_catalog");
  });
});

describe("the PostgreSQL role-split reference", () => {
  it("grants each runtime role DML over exactly its own schema's tables (DATA-05a)", () => {
    const grantLines = roles.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("GRANT"));
    expect(grantLines.length).toBeGreaterThan(0);
    for (const line of grantLines) {
      // No runtime or reader role receives DDL or a blanket grant.
      expect(line).not.toMatch(/\b(CREATE|ALTER|DROP|TRUNCATE|ALL PRIVILEGES|ALL TABLES IN SCHEMA)\b/i);
      // Schema usage names the role's own schema; table lines are pinned below.
      if (/example_billing_(runtime|reader)/.test(line)) {
        expect(line).not.toMatch(/purchasing/);
      }
      if (/example_purchasing_(runtime|reader)/.test(line)) {
        expect(line).not.toMatch(/billing/);
      }
    }
    // The write role can write invoices; the read role can only read them.
    expect(roles).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE billing\.invoices TO example_billing_runtime/);
    expect(roles).toMatch(/GRANT SELECT ON TABLE billing\.invoices TO example_billing_reader/);
    // INSERT-only: the drain marks rows delivered under its own credential.
    expect(roles).toMatch(/GRANT INSERT ON TABLE runtime\.audit_outbox TO example_billing_runtime;/);
  });

  it("holds only statements the runner can repeat, besides CREATE ROLE (DATA-05)", () => {
    for (const statement of splitOnSemicolons(roles)) {
      expect(statement).toMatch(/^(CREATE ROLE \w+ NOLOGIN|ALTER (SCHEMA|TABLE|FUNCTION) .+ OWNER TO example_migration_owner|REVOKE |GRANT )/);
    }
  });

  it("carries runtime-pg's control-table grants exactly as controlTableGrants renders them", () => {
    const statements = splitOnSemicolons(roles);
    const rendered = controlTableGrants({
      invocation: "example_app_invocation",
      domains: ["example_billing_runtime", "example_purchasing_runtime"],
      drain: "example_outbox_drain",
      prune: "example_runtime_prune",
    });
    expect(statements.filter((statement) => /\bruntime\./.test(statement) || / SCHEMA runtime /.test(statement))
      .filter((statement) => statement.startsWith("GRANT"))).toEqual(rendered);
  });

  it("scopes the drain credential to the outbox and the spend feed's ledger and policy tables", () => {
    const drainLines = roles.split("\n").map((l) => l.trim())
      .filter((l) => l.startsWith("GRANT") && l.includes("example_outbox_drain"));
    expect(drainLines.length).toBeGreaterThan(0);
    for (const line of drainLines) {
      expect(line).not.toMatch(/invoices|purchase_orders|purchasing/);
      // Every object grant it holds is the outbox or a spend-feed table (`CAP-18d`); schema usage is permitted beside it.
      if (line.includes("ON TABLE")) expect(line).toMatch(/runtime\.(audit_outbox|budget_spend_micro|spend_policy_cap|spend_policy_revision) /);
      // On the ledger it reads the totals and writes only the mark of what the kernel recorded.
      if (line.includes("runtime.budget_spend_micro ")) expect(line).toMatch(/^GRANT (SELECT|UPDATE \(reported_amount\)) ON/);
    }
  });
});
