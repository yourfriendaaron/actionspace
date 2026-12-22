/**
 * `checkRoleSplit` over the library's own `role-split.sql` and migrations,
 * then one planted violation at a time (`DATA-05a`, `DATA-01a`, `AUD-02a`),
 * and over the same app with a search domain: runtime-pg's rendered search
 * migration, the statements `searchTableGrants` renders, and the named search
 * runtime role's `SELECT` on one domain's relationship table.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { controlTableGrants, searchTableGrants } from "../../runtime-pg/src/grants.js";
import { effectIntentGrants } from "../../runtime-pg/src/effect-intents.js";
import { renderSearchMigration } from "../../runtime-pg/src/search.js";
import type { MigrationSource } from "../src/migrations.js";
import { CONTROL_UPDATE_COLUMNS, checkRoleSplit, readSql, registryDomains } from "../src/role-split.js";
import type { RoleSplitInput } from "../src/role-split.js";
import { checkRoleSplitReach } from "../src/role-split-reach.js";
import { expectCites } from "./corpus.js";

const root = new URL("../../../", import.meta.url);
const example = new URL("packages/capability/src/examples/postgresql-app/", root);

function load(dir: URL): MigrationSource[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => ({ file, sql: readFileSync(new URL(file, dir), "utf8") }));
}

const MIGRATIONS = load(new URL("migrations/", example));
const ROLE_SPLIT = readFileSync(new URL("role-split.sql", example), "utf8");
const DOMAINS = ["billing", "purchasing"];

/** The library's example with `sql` appended to its role split, or to a migration of its own. */
const withSplit = (sql: string, more: Partial<RoleSplitInput> = {}) =>
  checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${sql}` }, migrations: MIGRATIONS, domains: DOMAINS, ...more });
const withMigration = (sql: string, split = "", more: Partial<RoleSplitInput> = {}) =>
  checkRoleSplit({
    roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${split}` },
    migrations: [...MIGRATIONS, { file: "0002_planted.sql", sql }],
    domains: DOMAINS,
    ...more,
  });
const kinds = (verdict: { findings: { kind: string }[] }) => verdict.findings.map((finding) => finding.kind);

/** A kernel's audit table and the roles the runsheet gives it. */
const AUDIT = "CREATE SCHEMA audit;\nCREATE TABLE audit.audit_log (id uuid PRIMARY KEY, seq bigint NOT NULL);\n";
const AUDIT_ROLES = [
  "CREATE ROLE example_audit_runtime NOLOGIN;",
  "CREATE ROLE example_audit_reader NOLOGIN;",
  "ALTER TABLE audit.audit_log OWNER TO example_migration_owner;",
  "GRANT USAGE ON SCHEMA audit TO example_audit_runtime;",
  "GRANT SELECT, INSERT ON TABLE audit.audit_log TO example_audit_runtime;",
  "GRANT SELECT ON TABLE audit.audit_log TO example_audit_reader;",
].join("\n");
const audit = (planted: string, more: Partial<RoleSplitInput> = {}) =>
  withMigration(AUDIT, `${AUDIT_ROLES}\n${planted}`, { domains: [...DOMAINS, "audit"], ...more });

describe("checkRoleSplit on the library's own files", () => {
  it("passes the example app's role split and migrations", () => {
    const verdict = withSplit("");
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("passes with runtime-pg's control tables beside the app's own: the control schema is no domain", () => {
    const control = load(new URL("packages/runtime-pg/migrations/", root));
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: ROLE_SPLIT },
      migrations: [...control, ...MIGRATIONS],
      domains: DOMAINS,
    });
    expect(verdict.findings).toEqual([]);
  });

  it("holds runtime-pg's control tables and their schema to the privilege checks the one-schema count skips", () => {
    const control = load(new URL("packages/runtime-pg/migrations/", root));
    const planted = (sql: string) =>
      checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${sql}` }, migrations: [...control, ...MIGRATIONS], domains: DOMAINS });
    const truncate = planted("GRANT TRUNCATE ON runtime.job_subject_lease TO example_app_invocation;");
    expect(kinds(truncate)).toEqual(["beyond_dml"]);
    expect(truncate.findings[0]?.message).toContain("TRUNCATE on runtime.job_subject_lease");
    expect(kinds(planted("GRANT SELECT ON runtime.audit_outbox TO PUBLIC;"))).toEqual(["wide_grant"]);
    expect(kinds(planted("GRANT CREATE ON SCHEMA runtime TO example_app_invocation;"))).toEqual(["beyond_dml"]);
  });

  it("holds runtime-pg's control-table grants without its migrations, as checkRepository hands an app's role split", () => {
    expect(kinds(withSplit("GRANT TRUNCATE ON runtime.job_subject_lease TO example_app_invocation;"))).toEqual(["beyond_dml"]);
    expect(kinds(withSplit("GRANT SELECT ON runtime.audit_outbox TO PUBLIC;"))).toEqual(["wide_grant"]);
    expect(kinds(withSplit("GRANT CREATE ON SCHEMA runtime TO example_app_invocation;"))).toEqual(["beyond_dml"]);
  });

  it("passes a kernel's audit table that its runtime role can only read and append to", () => {
    expect(audit("", { auditOwed: true }).findings).toEqual([]);
  });

  it("passes the pruning role's DELETE on the audit table (AUD-15a)", () => {
    const verdict = audit("CREATE ROLE example_audit_prune NOLOGIN;\nGRANT SELECT, DELETE ON TABLE audit.audit_log TO example_audit_prune;");
    expect(verdict.findings).toEqual([]);
  });

  it("passes the app's login as a member of each domain role without inheriting", () => {
    const verdict = withSplit(
      "CREATE ROLE example_login LOGIN;\nGRANT example_billing_runtime TO example_login WITH INHERIT FALSE;\nGRANT example_purchasing_runtime TO example_login WITH INHERIT FALSE;",
    );
    expect(verdict.findings).toEqual([]);
  });

  it("reads the domains a snapshot names from its resource types", () => {
    const snapshot = [{ resource_type: "purchasing.purchase_order" }, { resource_type: "billing.invoice" }, { name: "no_type" }];
    expect(registryDomains(JSON.stringify(snapshot))).toEqual(["billing", "purchasing"]);
  });
});

describe("AUD-02a, the audit table is append-only", () => {
  const cases: [string, string, string][] = [
    ["UPDATE", "GRANT UPDATE ON TABLE audit.audit_log TO example_audit_runtime;", "audit_mutable"],
    ["a column UPDATE", "GRANT UPDATE (seq) ON audit.audit_log TO example_audit_runtime;", "audit_mutable"],
    ["TRUNCATE", "GRANT TRUNCATE ON audit.audit_log TO example_audit_runtime;", "audit_mutable"],
    ["DELETE to the role that writes", "GRANT DELETE ON TABLE audit.audit_log TO example_audit_runtime;", "audit_delete"],
    ["GRANT ALL", "GRANT ALL ON TABLE audit.audit_log TO example_audit_runtime;", "audit_mutable"],
    ["ALL PRIVILEGES, quoted", 'GRANT ALL PRIVILEGES ON "audit"."audit_log" TO "example_audit_runtime";', "audit_mutable"],
    ["UPDATE in another case", "grant Update on Audit.AUDIT_LOG to Example_Audit_Runtime;", "audit_mutable"],
    ["UPDATE to PUBLIC", "GRANT UPDATE ON audit.audit_log TO PUBLIC;", "audit_mutable"],
    ["UPDATE in a list of tables", "GRANT UPDATE ON billing.invoices, audit.audit_log TO example_billing_runtime;", "audit_mutable"],
    [
      "UPDATE through a role the writer inherits",
      "CREATE ROLE example_fixer NOLOGIN;\nGRANT UPDATE ON audit.audit_log TO example_fixer;\nGRANT example_fixer TO example_audit_runtime;",
      "audit_mutable",
    ],
    [
      "DELETE through the pruning role the writer inherits",
      "CREATE ROLE example_audit_prune NOLOGIN;\nGRANT DELETE ON audit.audit_log TO example_audit_prune;\nGRANT example_audit_prune TO example_audit_runtime;",
      "audit_delete",
    ],
    [
      "DELETE through a pruning role the writer can assume",
      "CREATE ROLE example_audit_prune NOLOGIN;\nGRANT DELETE ON audit.audit_log TO example_audit_prune;\nGRANT example_audit_prune TO example_audit_runtime WITH INHERIT FALSE;",
      "audit_delete",
    ],
    [
      "DELETE through CREATE ROLE ... IN ROLE",
      "CREATE ROLE example_audit_prune NOLOGIN;\nGRANT DELETE ON audit.audit_log TO example_audit_prune;\nCREATE ROLE example_writer IN ROLE example_audit_prune, example_audit_runtime;",
      "audit_delete",
    ],
    [
      "DELETE to two roles",
      "CREATE ROLE a NOLOGIN;\nCREATE ROLE b NOLOGIN;\nGRANT DELETE ON audit.audit_log TO a, b;",
      "audit_delete",
    ],
  ];
  it.each(cases)("fails %s", (_label, planted, kind) => {
    const verdict = audit(planted);
    expect(verdict.ok).toBe(false);
    expect(kinds(verdict)).toContain(kind);
    const finding = verdict.findings.find((entry) => entry.kind === kind);
    expect(finding?.rule).toBe("AUD-02a");
    expect(finding?.message).toContain("AUD-02a");
    expect(finding?.message).toContain("audit.audit_log");
    expectCites(finding?.message ?? "", "AUD-02a finding");
  });

  it("fails an UPDATE granted in a numbered migration, and passes once the role split revokes it", () => {
    const grant = `${AUDIT}CREATE ROLE example_audit_runtime;\nGRANT UPDATE ON audit.audit_log TO example_audit_runtime;\n`;
    const planted = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${AUDIT_ROLES}` },
      migrations: [...MIGRATIONS, { file: "0002_audit.sql", sql: grant }],
      domains: [...DOMAINS, "audit"],
    });
    expect(kinds(planted)).toEqual(["audit_mutable"]);
    const revoked = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${AUDIT_ROLES}\nREVOKE UPDATE ON audit.audit_log FROM example_audit_runtime;` },
      migrations: [...MIGRATIONS, { file: "0002_audit.sql", sql: grant }],
      domains: [...DOMAINS, "audit"],
    });
    expect(revoked.findings).toEqual([]);
  });

  it("holds a table the auditTables option names, whatever it is called", () => {
    const sql = "CREATE SCHEMA trail;\nCREATE TABLE trail.entries (id uuid PRIMARY KEY);\n";
    const grants = "CREATE ROLE t_runtime;\nCREATE ROLE t_reader;\nGRANT SELECT, INSERT, UPDATE ON trail.entries TO t_runtime;\nGRANT SELECT ON trail.entries TO t_reader;";
    expect(withMigration(sql, grants).findings).toEqual([]);
    expect(kinds(withMigration(sql, grants, { auditTables: ["trail.entries"] }))).toEqual(["audit_mutable"]);
  });

  it("refuses a kernel in which no audit table is found, naming the option", () => {
    const verdict = withSplit("", { auditOwed: true });
    expect(kinds(verdict)).toEqual(["audit_table_unknown"]);
    expect(verdict.findings[0]?.message).toContain("AUD-02a");
    expect(verdict.findings[0]?.message).toContain("auditTables");
  });

  it("leaves the outbox to its drain role", () => {
    expect(withSplit("").findings.filter((finding) => finding.rule === "AUD-02a")).toEqual([]);
  });
});

describe("DATA-05a, a role reaches one domain schema with DML at most", () => {
  const cases: [string, string, string][] = [
    ["a role granted in two schemas", "GRANT SELECT ON TABLE purchasing.purchase_orders TO example_billing_runtime;", "two_schemas"],
    ["a role that inherits a second schema", "GRANT example_purchasing_reader TO example_billing_runtime;", "two_schemas"],
    ["a role that inherits two schemas", "CREATE ROLE example_all;\nGRANT example_billing_runtime, example_purchasing_runtime TO example_all;", "two_schemas"],
    ["a grant to PUBLIC", "GRANT SELECT ON billing.invoices TO PUBLIC;", "wide_grant"],
    ["a grant over a whole schema", "GRANT SELECT ON ALL TABLES IN SCHEMA billing TO example_billing_reader;", "wide_grant"],
    ["default privileges", "ALTER DEFAULT PRIVILEGES IN SCHEMA billing GRANT SELECT ON TABLES TO example_billing_reader;", "wide_grant"],
    ["membership in pg_write_all_data", "GRANT pg_write_all_data TO example_billing_runtime;", "wide_grant"],
    ["TRUNCATE to a runtime role", "GRANT TRUNCATE ON billing.invoices TO example_billing_runtime;", "beyond_dml"],
    ["ALL to a runtime role", "GRANT ALL ON billing.invoices TO example_billing_runtime;", "beyond_dml"],
    ["CREATE on a domain schema", "GRANT CREATE ON SCHEMA billing TO example_billing_runtime;", "beyond_dml"],
    ["CREATE on a schema to PUBLIC", "GRANT CREATE ON SCHEMA billing TO PUBLIC;", "beyond_dml"],
    ["ALL on a schema to PUBLIC", "GRANT ALL ON SCHEMA billing TO PUBLIC;", "beyond_dml"],
    ["CREATE on the database", "GRANT CREATE ON DATABASE example TO example_billing_runtime;", "beyond_dml"],
    ["ALL on the database to PUBLIC", "GRANT ALL PRIVILEGES ON DATABASE example TO PUBLIC;", "beyond_dml"],
    ["a grant to public in lower case", "GRANT SELECT ON billing.invoices TO public;", "wide_grant"],
    ["a grant to a quoted \"public\"", 'GRANT SELECT ON billing.invoices TO "public";', "wide_grant"],
    ["CREATE on the database to a quoted \"public\"", 'GRANT CREATE ON DATABASE example TO "public";', "beyond_dml"],
    ["a runtime role that owns the database", "ALTER DATABASE example OWNER TO example_billing_runtime;", "beyond_dml"],
    ["a database created owned by a runtime role", "CREATE DATABASE example2 WITH OWNER = example_billing_runtime;", "beyond_dml"],
    ["a superuser", "ALTER ROLE example_billing_runtime WITH SUPERUSER;", "beyond_dml"],
    ["a runtime role that owns its table", "ALTER TABLE billing.invoices OWNER TO example_billing_runtime;", "owner"],
    ["a runtime role that is a member of the owner", "GRANT example_migration_owner TO example_billing_runtime;", "owner"],
  ];
  it.each(cases)("fails %s", (_label, planted, kind) => {
    const verdict = withSplit(planted);
    expect(verdict.ok).toBe(false);
    expect(kinds(verdict)).toContain(kind);
    const finding = verdict.findings.find((entry) => entry.kind === kind);
    expect(finding?.rule).toBe("DATA-05a");
    expect(finding?.message).toContain("DATA-05a");
    expect(finding?.message).toContain("role-split.sql");
    expectCites(finding?.message ?? "", "DATA-05a finding");
  });

  it("passes CONNECT on the database to a role, CREATE on it to the owner, and a CREATE taken back", () => {
    const planted = [
      "GRANT CONNECT, TEMPORARY ON DATABASE example TO example_billing_runtime, PUBLIC;",
      "GRANT CREATE ON DATABASE example TO example_migration_owner;",
      "GRANT ALL ON DATABASE example TO example_billing_reader;",
      "REVOKE CREATE ON DATABASE example FROM example_billing_reader;",
      "GRANT CREATE ON SCHEMA billing TO PUBLIC;",
      "REVOKE ALL ON SCHEMA billing FROM PUBLIC;",
    ].join("\n");
    expect(withSplit(planted).findings).toEqual([]);
  });

  it("holds a quoted \"PUBLIC\" to be a role, and passes a database the owner owns", () => {
    const role = withSplit('CREATE ROLE "PUBLIC" NOLOGIN;\nGRANT SELECT ON billing.invoices TO "PUBLIC";');
    expect(kinds(role)).not.toContain("wide_grant");
    const owned = [
      "ALTER DATABASE example OWNER TO example_migration_owner;",
      "CREATE DATABASE example2 OWNER example_migration_owner;",
      "CREATE DATABASE example3;",
      "ALTER DATABASE example SET search_path = billing;",
    ].join("\n");
    expect(withSplit(owned).findings).toEqual([]);
  });

  it("fails a domain with no read-only role, and one with no role at all", () => {
    const noReader = ROLE_SPLIT.replace("GRANT SELECT ON TABLE billing.invoices TO example_billing_reader;", "");
    const one = checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: noReader }, migrations: MIGRATIONS, domains: DOMAINS });
    expect(kinds(one)).toEqual(["domain_role_missing"]);
    expect(one.findings[0]?.message).toContain('"billing"');
    const none = withMigration("CREATE SCHEMA stock;\nCREATE TABLE stock.items (id uuid PRIMARY KEY);\n", "", { domains: [...DOMAINS, "stock"] });
    expect(kinds(none)).toEqual(["domain_role_missing"]);
  });

  it("takes a REVOKE as the end state", () => {
    const verdict = withSplit(
      "GRANT SELECT ON TABLE purchasing.purchase_orders TO example_billing_runtime;\nREVOKE ALL ON TABLE purchasing.purchase_orders FROM example_billing_runtime;",
    );
    expect(verdict.findings).toEqual([]);
  });

  it("reads a grant other objects take without judging it", () => {
    const verdict = withSplit(
      "GRANT USAGE ON SEQUENCE billing.invoice_no TO example_billing_runtime;\nGRANT EXECUTE ON FUNCTION billing.maintain_updated_at() TO example_billing_runtime;",
    );
    expect(verdict.findings).toEqual([]);
  });
});

describe("DATA-05a, a role granted budget_spend holds the same on budget_spend_micro", () => {
  const withoutMicro = (keep: (line: string) => boolean) =>
    checkRoleSplit({
      roleSplit: {
        file: "role-split.sql",
        sql: ROLE_SPLIT.split("\n").filter((line) => !/^GRANT .* ON TABLE runtime\.budget_spend_micro /.test(line) || keep(line)).join("\n"),
      },
      migrations: MIGRATIONS,
      domains: DOMAINS,
    });

  it("reports a split that copies the control-table grants from before budget_spend_micro, naming each role and grant it lacks", () => {
    const verdict = withoutMicro(() => false);
    expect(kinds(verdict)).toEqual(["control_companion_missing", "control_companion_missing", "control_companion_missing", "control_companion_missing"]);
    const messages = verdict.findings.map((finding) => finding.message);
    const [invocation, prune] = messages.filter((message) => message.includes(" is granted "));
    // The drain's spend feed grants on the ledger went with them.
    expect(messages.filter((message) => message.includes("example_outbox_drain holds UPDATE (delivered_at)"))).toHaveLength(2);
    expect(invocation).toContain("example_app_invocation is granted runtime.budget_spend and not SELECT, INSERT, UPDATE (amount) on runtime.budget_spend_micro");
    expect(prune).toContain("example_runtime_prune is granted runtime.budget_spend and not DELETE, SELECT (window_day) on runtime.budget_spend_micro");
    expectCites(invocation ?? "", "the companion finding", ["DATA-05a"]);
  });

  it("reports a column grant left off the companion, and passes once every grant is there", () => {
    const verdict = withoutMicro((line) => !line.includes(" UPDATE (amount") || !line.includes("example_app_invocation"));
    expect(verdict.findings.map((finding) => finding.message)).toEqual([expect.stringContaining("not UPDATE (amount) on runtime.budget_spend_micro")]);
    expect(withoutMicro(() => true).findings).toEqual([]);
  });

  // The bug: a split copied from before the spend feed passed, and on deploy a user's spend-capped call failed with permission denied and the drain reported no spend.
  const editing = (edit: (line: string) => string | undefined) =>
    checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: ROLE_SPLIT.split("\n").flatMap((line) => edit(line) ?? []).join("\n") },
      migrations: MIGRATIONS,
      domains: DOMAINS,
    });

  it("reports a split missing the policy tables' grants, for the ledger's writer and the drain, one finding per grant (CAP-18d)", () => {
    const verdict = editing((line) => (/runtime\.spend_policy_(cap|revision) TO/.test(line) && line.startsWith("GRANT") ? undefined : line));
    expect(verdict.findings.map((finding) => finding.message.replace(/^role-split\.sql: /, "").replace(/, which runtime-pg.*$/, ""))).toEqual([
      "the role example_app_invocation holds UPDATE (amount) on runtime.budget_spend_micro and not SELECT on runtime.spend_policy_cap",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not SELECT on runtime.spend_policy_cap",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not INSERT on runtime.spend_policy_cap",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not DELETE on runtime.spend_policy_cap",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not UPDATE (currency, amount) on runtime.spend_policy_cap",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not SELECT on runtime.spend_policy_revision",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not INSERT on runtime.spend_policy_revision",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not UPDATE (revision, confirmed_revision, synced_at) on runtime.spend_policy_revision",
    ]);
    expect(kinds(verdict).every((kind) => kind === "control_companion_missing")).toBe(true);
  });

  // The bug: an app whose own migrations create the ledger, without the policy tables, passed a split missing the policy grants.
  it("holds a ledger the app's own migrations create to the policy grants too (CAP-18d)", () => {
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: ROLE_SPLIT.split("\n").filter((line) => !(/runtime\.spend_policy_(cap|revision) TO/.test(line) && line.startsWith("GRANT"))).join("\n") },
      migrations: [...MIGRATIONS, { file: "9999_own_ledger.sql", sql: "CREATE TABLE runtime.budget_spend_micro (budget_key text PRIMARY KEY, amount bigint NOT NULL);" }],
      domains: DOMAINS,
    });
    expect(verdict.findings.map((finding) => finding.message)).toContainEqual(
      expect.stringContaining("holds UPDATE (amount) on runtime.budget_spend_micro and not SELECT on runtime.spend_policy_cap"),
    );
  });

  it("reports the ledger's writer without the owner columns and the drain without its ledger grants (CAP-18d)", () => {
    const verdict = editing((line) =>
      line.includes("TO example_outbox_drain") && line.includes("runtime.budget_spend_micro")
        ? undefined
        : line.replace("UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE runtime.budget_spend_micro", "UPDATE (amount, chat_amount) ON TABLE runtime.budget_spend_micro"),
    );
    expect(verdict.findings.map((finding) => finding.message.replace(/^role-split\.sql: /, "").replace(/, which runtime-pg.*$/, ""))).toEqual([
      "the role example_app_invocation holds UPDATE (amount) on runtime.budget_spend_micro and not UPDATE (budget_subject, background_amount) on runtime.budget_spend_micro",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not SELECT on runtime.budget_spend_micro",
      "the role example_outbox_drain holds UPDATE (delivered_at) on runtime.audit_outbox and not UPDATE (reported_amount) on runtime.budget_spend_micro",
    ]);
  });
});

describe("DATA-05a, runtime-pg's control tables take UPDATE by column alone", () => {
  it("reports a whole-table UPDATE on each control table, naming the columns to grant instead", () => {
    const verdict = withSplit(
      [
        "GRANT UPDATE ON TABLE runtime.budget_spend TO example_app_invocation;",
        "GRANT UPDATE ON TABLE runtime.budget_spend_micro TO example_app_invocation;",
        "GRANT UPDATE ON runtime.idempotency_key TO example_billing_runtime;",
        "GRANT UPDATE ON TABLE runtime.audit_outbox TO example_outbox_drain;",
      ].join("\n"),
    );
    expect(kinds(verdict)).toEqual(["control_update_whole", "control_update_whole", "control_update_whole", "control_update_whole"]);
    const messages = verdict.findings.map((finding) => finding.message);
    expect(messages[0]).toContain("example_app_invocation holds UPDATE on the whole of runtime.budget_spend");
    expect(messages[0]).toContain("grant it by column, never on the whole table: UPDATE (amount) is the set controlTableGrants grants, and an app that writes more columns adds them to it");
    expect(messages.find((message) => message.includes("runtime.idempotency_key"))).toContain(
      "UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at)",
    );
    expectCites(messages[0] ?? "", "the whole-table control finding", ["DATA-05a"]);
  });

  it("reports the grant a role split re-runs after a migration that revoked it, as an adopter's did after kernel 0022", () => {
    const verdict = withMigration(
      "REVOKE UPDATE ON TABLE runtime.idempotency_key FROM example_app_invocation;",
      "GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.idempotency_key TO example_app_invocation;",
    );
    expect(kinds(verdict)).toEqual(["control_update_whole"]);
  });

  it("passes UPDATE by column, a whole-table UPDATE revoked after it, and the example as it is", () => {
    expect(withSplit("GRANT UPDATE (status) ON TABLE runtime.idempotency_key TO example_billing_runtime;").findings).toEqual([]);
    expect(withSplit("GRANT UPDATE ON TABLE runtime.budget_spend TO example_app_invocation;\nREVOKE UPDATE ON TABLE runtime.budget_spend FROM example_app_invocation;").findings).toEqual([]);
    expect(withSplit("").findings).toEqual([]);
  });

  it("reports a whole-table UPDATE or INSERT on the kernel's notification rows and UPDATE on its preferences, and passes the kernel's own split", () => {
    const kernel = new URL("packages/kernel/migrations/", root);
    const files = load(kernel);
    const split = files.find((one) => one.file === "role-split.sql");
    const migrations = files.filter((one) => one.file !== "role-split.sql");
    const run = (planted: string) =>
      checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: `${split?.sql ?? ""}\n${planted}` }, migrations, domains: ["kernel"], auditOwed: true });
    const own = run("");
    expect(own.findings.filter((finding) => finding.kind === "control_update_whole")).toEqual([]);
    const planted = run(
      [
        "GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.budget_spend TO kernel_runtime;",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.idempotency_key TO kernel_runtime;",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.notifications TO kernel_runtime;",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON kernel.preferences TO kernel_runtime;",
      ].join("\n"),
    );
    expect(
      planted.findings.filter((finding) => finding.kind === "control_update_whole").map((finding) => /holds (\w+) on the whole of (\S+),/.exec(finding.message)?.slice(1).join(" ")),
    ).toEqual(["UPDATE kernel.budget_spend", "UPDATE kernel.idempotency_key", "UPDATE kernel.notifications", "INSERT kernel.notifications", "UPDATE kernel.preferences"]);
  });

  it("names the columns controlTableGrants and effectIntentGrants grant UPDATE on, every role's together", () => {
    const rendered = [
      ...controlTableGrants({ invocation: "invoker", domains: ["domain_runtime"], drain: "drainer", prune: "pruner" }),
      ...effectIntentGrants({ invocation: "invoker", domains: ["domain_runtime"], prune: "pruner" }),
    ];
    const updated = new Map<string, Set<string>>();
    for (const statement of rendered) {
      const match = /^GRANT UPDATE \(([^)]*)\) ON TABLE \S+\.(\w+) TO/.exec(statement);
      if (match === null) {
        expect(statement, "the grants give UPDATE by column alone").not.toMatch(/\bUPDATE\b/);
        continue;
      }
      const table = match[2] ?? "";
      const columns = updated.get(table) ?? new Set<string>();
      for (const column of (match[1] ?? "").split(",")) columns.add(column.trim());
      updated.set(table, columns);
    }
    const listed = Object.fromEntries(Object.entries(CONTROL_UPDATE_COLUMNS).map(([table, columns]) => [table, [...columns].sort()]));
    expect(listed).toEqual(Object.fromEntries([...updated].map(([table, columns]) => [table, [...columns].sort()])));
  });
});

describe("DATA-01a, a schema per domain and no foreign key across schemas", () => {
  const cases: [string, string][] = [
    ["an inline reference", 'CREATE TABLE "billing"."lines" (id uuid PRIMARY KEY, order_id uuid REFERENCES "purchasing"."purchase_orders" (id) ON DELETE CASCADE);'],
    ["a table constraint", "CREATE TABLE billing.lines (id uuid PRIMARY KEY, order_id uuid, FOREIGN KEY (order_id) REFERENCES purchasing.purchase_orders (id));"],
    ["an added constraint", "ALTER TABLE billing.invoices ADD CONSTRAINT fk_po FOREIGN KEY (id) REFERENCES purchasing.purchase_orders (id);"],
    ["an added column", "ALTER TABLE billing.invoices ADD COLUMN po uuid REFERENCES purchasing.purchase_orders;"],
  ];
  it.each(cases)("fails %s into another schema", (_label, sql) => {
    const verdict = withMigration(sql, "GRANT SELECT ON billing.lines TO example_billing_reader;");
    expect(kinds(verdict)).toEqual(["cross_schema_fk"]);
    const [finding] = verdict.findings;
    expect(finding?.file).toBe("0002_planted.sql");
    expect(finding?.message).toContain("purchasing.purchase_orders");
    expect(finding?.message).toContain("DATA-01a");
    expectCites(finding?.message ?? "", "DATA-01a finding");
  });

  it("passes a foreign key inside one schema, qualified or resolved through the search path", () => {
    const sql =
      "CREATE TABLE billing.lines (id uuid PRIMARY KEY, invoice_id uuid REFERENCES billing.invoices (id) ON DELETE CASCADE);\n" +
      "SET search_path = billing;\n" +
      "CREATE TABLE billing.notes (id uuid PRIMARY KEY, line_id uuid REFERENCES lines (id) ON DELETE CASCADE);";
    expect(withMigration(sql).findings).toEqual([]);
  });

  it("reads a search path written as a string literal, and RESET ALL, as PostgreSQL does", () => {
    const quoted =
      "CREATE TABLE billing.y (id uuid PRIMARY KEY);\n" +
      "SET search_path TO 'billing';\n" +
      "CREATE TABLE public.notes (id uuid PRIMARY KEY, y_id uuid REFERENCES y (id) ON DELETE CASCADE);";
    expect(kinds(withMigration(quoted))).toEqual(["cross_schema_fk"]);
    const reset =
      "CREATE TABLE billing.lines (id uuid PRIMARY KEY);\n" +
      "SET search_path = billing;\n" +
      "RESET ALL;\n" +
      "CREATE TABLE billing.notes (id uuid PRIMARY KEY, line_id uuid REFERENCES lines (id) ON DELETE CASCADE);";
    expect(kinds(withMigration(reset))).toEqual(["cross_schema_fk"]);
  });

  it("reads a search path literal after a quoted identifier holding two apostrophes", () => {
    const sql =
      'CREATE TABLE billing."it\'\'s" (id uuid PRIMARY KEY);\n' +
      "CREATE TABLE billing.y (id uuid PRIMARY KEY);\n" +
      "SET search_path TO 'billing';\n" +
      "CREATE TABLE public.notes (id uuid PRIMARY KEY, y_id uuid REFERENCES y (id) ON DELETE CASCADE);";
    expect(kinds(withMigration(sql))).toEqual(["cross_schema_fk"]);
  });

  it("reads a dollar-quoted body under the search path in effect where it stands, not the one the file ends with", () => {
    const sql =
      "CREATE TABLE billing.notes (id uuid PRIMARY KEY);\n" +
      "CREATE TABLE public.tasks (id uuid PRIMARY KEY);\n" +
      "CREATE TABLE billing.tasks (id uuid PRIMARY KEY);\n" +
      "SET search_path TO public, billing;\n" +
      "DO $$ BEGIN ALTER TABLE tasks ADD COLUMN note_id uuid REFERENCES notes (id) ON DELETE CASCADE; END $$;\n" +
      "SET search_path TO billing;";
    expect(kinds(withMigration(sql))).toEqual(["cross_schema_fk"]);
  });

  it("resolves an unqualified reference through the search path, not the referencing table's schema", () => {
    const sql =
      "CREATE TABLE billing.lines (id uuid PRIMARY KEY);\n" +
      "CREATE TABLE public.lines (id uuid PRIMARY KEY);\n" +
      "CREATE TABLE billing.notes (id uuid PRIMARY KEY, line_id uuid REFERENCES lines (id) ON DELETE CASCADE);";
    const verdict = withMigration(sql);
    expect(kinds(verdict)).toEqual(["cross_schema_fk"]);
    expect(verdict.findings[0]?.message).toContain("public.lines");
  });

  it("passes once a later migration drops the foreign key, by its name or its column", () => {
    const named = "ALTER TABLE billing.invoices ADD CONSTRAINT fk_po FOREIGN KEY (id) REFERENCES purchasing.purchase_orders (id);\nALTER TABLE billing.invoices DROP CONSTRAINT fk_po;";
    const unnamed = "ALTER TABLE billing.invoices ADD COLUMN po uuid REFERENCES purchasing.purchase_orders;\nALTER TABLE billing.invoices DROP CONSTRAINT invoices_po_fkey;";
    const column = "ALTER TABLE billing.invoices ADD COLUMN po uuid REFERENCES purchasing.purchase_orders;\nALTER TABLE billing.invoices DROP COLUMN po;";
    for (const sql of [named, unnamed, column]) expect(withMigration(sql).findings).toEqual([]);
  });

  it("fails a registry domain with no schema", () => {
    const verdict = withSplit("", { domains: [...DOMAINS, "stock-take"] });
    expect(kinds(verdict)).toEqual(["domain_schema_missing"]);
    expect(verdict.findings[0]?.message).toContain("stock_take");
    expect(verdict.findings[0]?.message).toContain("DATA-01a");
  });
});

describe("a role split that cannot be read is refused, never passed", () => {
  it("names the rule and the file when there is none", () => {
    const verdict = checkRoleSplit({ migrations: MIGRATIONS, domains: DOMAINS, expected: "apps/desk/src/db/migrations/role-split.sql" });
    expect(kinds(verdict)).toEqual(["unreadable"]);
    expect(verdict.findings[0]?.message).toContain("apps/desk/src/db/migrations/role-split.sql");
    expect(verdict.findings[0]?.message).toContain("DATA-05a");
    expectCites(verdict.findings[0]?.message ?? "", "missing role split");
  });

  it.each([
    ["an empty file", ""],
    ["comments alone", "-- GRANT SELECT ON billing.invoices TO r;\n"],
    ["statements with no grant", "CREATE ROLE r NOLOGIN;\n"],
  ])("refuses %s", (_label, sql) => {
    const verdict = checkRoleSplit({ roleSplit: { file: "role-split.sql", sql }, migrations: MIGRATIONS, domains: DOMAINS });
    expect(kinds(verdict)).toEqual(["unreadable"]);
    expect(verdict.findings[0]?.message).toMatch(/^role-split\.sql: .*DATA-05a/);
  });

  it.each([
    ["a grant with no grantee", "GRANT SELECT ON billing.invoices;"],
    ["a grant to CURRENT_USER", "GRANT SELECT ON billing.invoices TO CURRENT_USER;"],
    ["a privilege that is none", "GRANT SELEKT ON billing.invoices TO example_billing_reader;"],
    ["a grant inside a DO block", "DO $$ BEGIN EXECUTE 'GRANT UPDATE ON audit.audit_log TO example_billing_runtime'; END $$;"],
    ["an owner changed inside a DO block", "DO $do$ BEGIN ALTER TABLE billing.invoices OWNER TO example_billing_runtime; END $do$;"],
    ["a superuser made inside a DO block", "DO $$ BEGIN CREATE ROLE boss SUPERUSER; END $$;"],
    ["a database owner the parse cannot read", "ALTER DATABASE example OWNER TO CURRENT_USER;"],
    ["a database created for an owner the parse cannot read", "CREATE DATABASE example2 OWNER SESSION_USER;"],
  ])("refuses %s", (_label, planted) => {
    const verdict = withSplit(planted);
    expect(kinds(verdict)).toEqual(["unreadable"]);
    expect(verdict.findings[0]?.message).toMatch(/^role-split\.sql: .*DATA-05a/);
  });

  it("passes a DO block that only creates a role", () => {
    const verdict = withSplit("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'x') THEN CREATE ROLE x NOLOGIN; END IF; END $$;");
    expect(verdict.findings).toEqual([]);
  });
});

describe("what review found a way around", () => {
  const PRUNER = "CREATE ROLE example_audit_pruner NOLOGIN;\nGRANT DELETE ON audit.audit_log TO example_audit_pruner;\n";
  /** One domain that keeps runtime-pg's control tables in its own schema. */
  const own = (planted: string, more: Partial<RoleSplitInput> = {}) =>
    checkRoleSplit({
      migrations: [
        {
          file: "0000.sql",
          sql: "CREATE SCHEMA billing;\nCREATE TABLE billing.invoices (id uuid PRIMARY KEY);\nCREATE TABLE billing.audit_outbox (id uuid PRIMARY KEY);\nCREATE TABLE billing.idempotency_key (key text PRIMARY KEY);",
        },
      ],
      roleSplit: {
        file: "role-split.sql",
        sql: [
          "ALTER TABLE billing.invoices OWNER TO b_owner;",
          "GRANT SELECT, INSERT, UPDATE, DELETE ON billing.invoices TO b_runtime;",
          "GRANT SELECT ON billing.invoices TO b_reader;",
          "GRANT INSERT ON billing.audit_outbox TO b_runtime;",
          "GRANT SELECT, DELETE ON billing.audit_outbox TO b_drain;",
          "GRANT UPDATE (status) ON billing.idempotency_key TO b_runtime;",
          planted,
        ].join("\n"),
      },
      domains: ["billing"],
      ...more,
    });

  it("keeps a registry domain counted when a grant names a control table in it that no migration creates", () => {
    const verdict = withSplit("GRANT SELECT ON purchasing.budget_spend TO example_billing_runtime;\nGRANT ALL ON purchasing.purchase_orders TO example_billing_runtime;");
    expect(kinds(verdict)).toEqual(expect.arrayContaining(["two_schemas", "beyond_dml"]));
  });

  it("holds a domain that keeps runtime-pg's control tables in its own schema to that schema alone", () => {
    expect(own("").findings).toEqual([]);
    const planted = own("GRANT SELECT, TRUNCATE, TRIGGER ON billing.invoices TO b_runtime;\nGRANT SELECT ON billing.invoices TO PUBLIC;");
    expect(kinds(planted).sort()).toEqual(["beyond_dml", "wide_grant"]);
  });

  it("counts a domain's table under a control table's name; only a control schema's is exempt", () => {
    const domain = withMigration(
      "CREATE TABLE purchasing.idempotency_key (key text PRIMARY KEY);",
      "GRANT SELECT ON purchasing.idempotency_key TO example_billing_runtime;",
    );
    expect(kinds(domain)).toEqual(["two_schemas"]);
    expect(domain.findings[0]?.message).toContain("billing and purchasing");
    const ops = "CREATE SCHEMA ops;\nCREATE TABLE ops.queue (id uuid PRIMARY KEY);\nCREATE TABLE ops.idempotency_key (key text PRIMARY KEY);";
    const grant = "GRANT SELECT ON ops.idempotency_key TO example_billing_runtime;";
    expect(kinds(withMigration(ops, grant))).toEqual(["two_schemas"]);
    expect(withMigration(ops, grant, { controlSchemas: ["ops"] }).findings).toEqual([]);
    // An app table in a control schema is held to DML all the same.
    const truncate = withMigration(ops, "GRANT TRUNCATE ON ops.queue TO example_billing_runtime;", { controlSchemas: ["ops"] });
    expect(kinds(truncate)).toEqual(["beyond_dml"]);
  });

  it("refuses a controlSchemas entry that is a registry domain, and takes one that is not", () => {
    const verdict = own("", { controlSchemas: ["billing"] });
    expect(kinds(verdict)).toEqual(["control_schema_domain"]);
    expect(verdict.findings[0]?.message).toContain("DATA-05a");
    const ops = "CREATE SCHEMA ops;\nCREATE TABLE ops.queue (id uuid PRIMARY KEY);";
    const grant = "GRANT INSERT ON ops.queue TO example_billing_runtime;";
    expect(kinds(withMigration(ops, grant))).toEqual(["two_schemas"]);
    expect(withMigration(ops, grant, { controlSchemas: ["ops"] }).findings).toEqual([]);
  });

  it.each([
    ["a comment that says revoke", "CREATE FUNCTION billing.guard() RETURNS trigger AS $$\nBEGIN\n  -- a void invoice is never moved: revoke it from the batch first\n  RETURN NEW;\nEND $$ LANGUAGE plpgsql;"],
    ["a comment that says row level security", "CREATE FUNCTION billing.sub() RETURNS uuid AS $$\n  -- read by the row level security policy\n  SELECT current_setting('app.sub', true)::uuid\n$$ LANGUAGE sql;"],
    ["a message that says grant", "CREATE FUNCTION billing.deny() RETURNS trigger AS $fn$\nBEGIN\n  RAISE EXCEPTION 'cannot grant access to %', NEW.id;\nEND $fn$ LANGUAGE plpgsql;"],
    ["a block comment that names an owner", "DO $$ BEGIN /* the OWNER TO statement lives in role-split.sql */ PERFORM 1; END $$;"],
  ])("passes prose in a function body: %s", (_label, sql) => {
    expect(withMigration(sql).findings).toEqual([]);
  });

  it.each([
    ["a tag with a digit", "DO $x1$ BEGIN GRANT UPDATE ON audit.audit_log TO example_billing_runtime; END $x1$;"],
    ["a single-quoted DO body", "DO 'BEGIN GRANT UPDATE ON audit.audit_log TO example_billing_runtime; END';"],
    ["a single-quoted DO body with a language", "DO LANGUAGE plpgsql 'BEGIN GRANT UPDATE ON audit.audit_log TO example_billing_runtime; END';"],
    ["a grant a body assembles and runs", "DO $$ DECLARE q text := 'GRANT UPDATE ON audit.audit_log TO example_billing_runtime'; BEGIN EXECUTE q; END $$;"],
  ])("refuses %s", (_label, planted) => {
    const verdict = withSplit(planted);
    expect(kinds(verdict)).toContain("unreadable");
    expect(verdict.findings[0]?.message).toMatch(/^role-split\.sql: .*DATA-05a/);
  });

  it.each([
    ["a backslash-escaped quote", "COMMENT ON TABLE billing.invoices IS E'the firm\\'s; --';"],
    ["a doubled quote before an escaped one", "COMMENT ON TABLE billing.invoices IS E'the firm''s draft\\'s; --';"],
    ["an E'' literal with no escape at all", "COMMENT ON TABLE billing.invoices IS E'nothing to see';"],
    ["a nested comment", "/* outer /* inner */ still a comment */"],
  ])("reads the statement after %s, and nothing out of it", (_label, before) => {
    expect(withSplit(before).findings).toEqual([]);
    expect(kinds(withSplit(`${before}\nGRANT UPDATE ON audit.audit_log TO example_billing_runtime;`))).toEqual(["audit_mutable"]);
    const inside = before.replace("inner", "GRANT UPDATE ON audit.audit_log TO example_billing_runtime;").replace("--'", "GRANT UPDATE ON audit.audit_log TO example_billing_runtime; --'");
    expect(withSplit(inside).findings).toEqual([]);
  });

  it("reads a schema a search path names in an escape string", () => {
    const create = "CREATE TABLE audit_note (id uuid PRIMARY KEY);\nGRANT UPDATE ON audit_note TO example_billing_runtime;";
    const plain = withSplit(`SET search_path TO 'purchasing';\n${create}`);
    expect(kinds(plain)).not.toEqual([]);
    expect(withSplit(`SET search_path TO E'purchasing';\n${create}`).findings).toEqual(plain.findings);
  });

  it("holds a foreign key a DO block adds, as a generator writes it", () => {
    const cross =
      'DO $$ BEGIN\n ALTER TABLE "billing"."invoices" ADD CONSTRAINT "fk" FOREIGN KEY ("id") REFERENCES "purchasing"."purchase_orders"("id") ON DELETE cascade;\nEXCEPTION\n WHEN duplicate_object THEN null;\nEND $$;';
    const verdict = withMigration(cross);
    expect(kinds(verdict)).toEqual(["cross_schema_fk"]);
    expect(verdict.findings[0]?.message).toContain("purchasing.purchase_orders");
    const inside = cross.replace('"purchasing"."purchase_orders"', '"billing"."invoices"');
    expect(withMigration(inside).findings).toEqual([]);
  });

  it("counts a member of the pruning role that holds a grant of its own as a second deleter", () => {
    const second = audit(`${PRUNER}GRANT example_audit_pruner TO example_audit_reader;`);
    expect(kinds(second)).toEqual(["audit_delete"]);
    expect(second.findings[0]?.message).toContain("example_audit_reader");
    const elsewhere = audit(`${PRUNER}GRANT example_audit_pruner TO example_billing_reader WITH INHERIT FALSE;`);
    expect(kinds(elsewhere)).toEqual(["audit_delete"]);
    const login = audit(`${PRUNER}CREATE ROLE prune_job LOGIN;\nGRANT example_audit_pruner TO prune_job;`);
    expect(login.findings).toEqual([]);
  });

  it("refuses an auditTables entry no file names, though another table is found by its name", () => {
    const verdict = audit("", { auditTables: ["audit.trail"] });
    expect(kinds(verdict)).toEqual(["audit_table_unknown"]);
    expect(verdict.findings[0]?.message).toContain("audit.trail");
    expect(verdict.findings[0]?.message).toContain("AUD-02a");
  });

  it("holds a partition of the audit table as the audit table", () => {
    const partition = "CREATE TABLE audit.audit_log_2026 PARTITION OF audit.audit_log FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');\n";
    const attached = "CREATE TABLE audit.old_rows (id uuid PRIMARY KEY);\nALTER TABLE audit.audit_log ATTACH PARTITION audit.old_rows FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');\n";
    const grants = (table: string, privileges: string) => `${AUDIT_ROLES}\nGRANT ${privileges} ON ${table} TO example_audit_runtime;`;
    const run = (sql: string, split: string) => withMigration(`${AUDIT}${sql}`, split, { domains: [...DOMAINS, "audit"] });
    expect(run(partition, grants("audit.audit_log_2026", "SELECT, INSERT")).findings).toEqual([]);
    expect(kinds(run(partition, grants("audit.audit_log_2026", "UPDATE")))).toEqual(["audit_mutable"]);
    expect(kinds(run(partition, grants("audit.audit_log_2026", "DELETE")))).toEqual(["audit_delete"]);
    expect(kinds(run(attached, grants("audit.old_rows", "UPDATE")))).toEqual(["audit_mutable"]);
  });

  it("passes the one owner granted on its own tables, and fails a runtime role that is the owner", () => {
    expect(withSplit("GRANT ALL ON billing.invoices TO example_migration_owner;\nGRANT ALL ON purchasing.purchase_orders TO example_migration_owner;").findings).toEqual([]);
    const sole = checkRoleSplit({
      migrations: [{ file: "0000.sql", sql: "CREATE SCHEMA billing;\nCREATE TABLE billing.invoices (id uuid PRIMARY KEY);" }],
      roleSplit: {
        file: "role-split.sql",
        sql: "ALTER TABLE billing.invoices OWNER TO b_runtime;\nGRANT ALL ON billing.invoices TO b_runtime;\nGRANT SELECT ON billing.invoices TO b_reader;",
      },
      domains: ["billing"],
    });
    expect(kinds(sole)).toEqual(["domain_role_missing"]);
  });
});

describe("readSql", () => {
  it("follows a table across a rename or a new schema, with its grants, its foreign keys either way and its policies", () => {
    const model = readSql([
      {
        file: "0000.sql",
        sql: [
          "CREATE TABLE crm.firm (id uuid PRIMARY KEY);",
          "CREATE TABLE crm.contact (id uuid PRIMARY KEY, firm_id uuid REFERENCES crm.firm (id) ON DELETE CASCADE);",
          "ALTER TABLE crm.firm ENABLE ROW LEVEL SECURITY;",
          "CREATE POLICY firm_visible ON crm.firm USING (id = current_setting('app.sub')::uuid);",
          "GRANT SELECT, INSERT ON crm.firm TO crm_runtime;",
          "GRANT UPDATE (name) ON crm.firm TO crm_runtime;",
          "ALTER TABLE crm.firm RENAME TO firms;",
          "ALTER TABLE crm.firms RENAME COLUMN name TO title;",
          "ALTER TABLE crm.contact SET SCHEMA sales;",
        ].join("\n"),
      },
    ]);
    expect([...model.tables.keys()].sort()).toEqual(["crm.firms", "sales.contact"]);
    expect(model.tables.get("crm.firms")).toMatchObject({ schema: "crm", name: "firms", rowLevelSecurity: true });
    expect(model.tables.get("crm.firms")?.policies.map((policy) => policy.name)).toEqual(["firm_visible"]);
    expect(model.tableGrants.get("crm_runtime")).toEqual(new Map([["crm.firms", new Set(["SELECT", "INSERT", "UPDATE"])]]));
    expect(model.columnGrants.get("crm_runtime")?.get("crm.firms")).toEqual(new Map([["UPDATE", new Set(["title"])]]));
    expect(model.foreignKeys.map(({ from, to }) => [from, to])).toEqual([["sales.contact", "crm.firms"]]);
  });

  it("reads owners, policies and row-level security by qualified table", () => {
    const model = readSql([
      {
        file: "0000.sql",
        sql: [
          "CREATE SCHEMA crm;",
          "CREATE TABLE crm.contacts (id uuid PRIMARY KEY);",
          "ALTER TABLE crm.contacts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;",
          "CREATE POLICY contacts_visible ON crm.contacts FOR SELECT TO crm_runtime, crm_reader USING (id = current_setting('app.sub')::uuid);",
          "CREATE POLICY open ON crm.contacts USING ((true));",
          "ALTER TABLE crm.contacts OWNER TO crm_owner;",
        ].join("\n"),
      },
    ]);
    const table = model.tables.get("crm.contacts");
    expect(table).toMatchObject({ owner: "crm_owner", rowLevelSecurity: true, forced: true });
    expect(table?.policies).toEqual([
      { name: "contacts_visible", file: "0000.sql", roles: ["crm_runtime", "crm_reader"], restrictive: false, command: "SELECT", constant: false, predicate: true },
      { name: "open", file: "0000.sql", roles: [], restrictive: false, command: "ALL", constant: true, predicate: false },
    ]);
  });

  it("keys an unqualified table by the file's search path, a temporary one apart, and starts each file at public", () => {
    const model = readSql([
      {
        file: "0000.sql",
        sql: [
          "CREATE TABLE billing.contacts (id uuid PRIMARY KEY);",
          "SET search_path TO crm, billing;",
          "CREATE TABLE contacts (id uuid PRIMARY KEY);",
          "CREATE TABLE invoices (id uuid PRIMARY KEY);",
          "ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;",
          "GRANT SELECT ON contacts TO crm_reader;",
          "CREATE TEMP TABLE scratch (id uuid);",
          "ALTER TABLE scratch ENABLE ROW LEVEL SECURITY;",
        ].join("\n"),
      },
      { file: "0001.sql", sql: "GRANT SELECT ON contacts TO billing_reader;" },
    ]);
    expect([...model.tables.keys()]).toEqual(["billing.contacts", "crm.contacts", "crm.invoices"]);
    expect(model.tables.get("crm.contacts")?.rowLevelSecurity).toBe(true);
    expect(model.tables.get("billing.contacts")?.rowLevelSecurity).toBe(false);
    expect([...model.temporaryTables.keys()]).toEqual(["pg_temp.scratch"]);
    expect(model.tableGrants.get("crm_reader")).toEqual(new Map([["crm.contacts", new Set(["SELECT"])]]));
    expect(model.tableGrants.get("billing_reader")).toEqual(new Map([["public.contacts", new Set(["SELECT"])]]));
  });
});

/** The example app with a search domain, a relationship table in `billing`, and the search grants. */
const SEARCH_MIGRATIONS: MigrationSource[] = [
  ...MIGRATIONS,
  { file: "0002_search.sql", sql: renderSearchMigration({ embeddingWidth: 1536 }) },
  {
    file: "0003_invoice_contacts.sql",
    sql: "CREATE TABLE billing.invoice_contacts (invoice_id uuid NOT NULL, contact_id uuid NOT NULL, PRIMARY KEY (invoice_id, contact_id));",
  },
];
const SEARCH_GRANTS = searchTableGrants({
  search: "example_search_runtime",
  domains: [
    { role: "example_billing_runtime", resource_types: ["billing.invoice"] },
    { role: "example_purchasing_runtime", resource_types: ["purchasing.purchase_order"] },
  ],
});
const SEARCH_SPLIT = [
  ROLE_SPLIT,
  "CREATE ROLE example_search_runtime NOLOGIN;",
  "CREATE ROLE example_search_reader NOLOGIN;",
  "ALTER SCHEMA search OWNER TO example_migration_owner;",
  "ALTER TABLE search.resource_types OWNER TO example_migration_owner;",
  "ALTER TABLE search.search_entries OWNER TO example_migration_owner;",
  "ALTER TABLE search.shared_keys OWNER TO example_migration_owner;",
  "ALTER TABLE billing.invoice_contacts OWNER TO example_migration_owner;",
  "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE billing.invoice_contacts TO example_billing_runtime;",
  "GRANT SELECT ON TABLE billing.invoice_contacts TO example_billing_reader;",
  ...SEARCH_GRANTS.map((statement) => `${statement};`),
  "GRANT USAGE ON SCHEMA search TO example_search_reader;",
  "GRANT SELECT ON TABLE search.resource_types, search.search_entries, search.shared_keys TO example_search_reader;",
  "GRANT USAGE ON SCHEMA billing TO example_search_runtime;",
  "GRANT SELECT ON TABLE billing.invoice_contacts TO example_search_runtime;",
].join("\n");
const SEARCH_DOMAINS = [...DOMAINS, "search"];
const SEARCH_OPTIONS = { relationshipTables: ["billing.invoice_contacts"], searchRuntimeRole: "example_search_runtime" };
const searchApp = (split: string, more: Partial<RoleSplitInput> = {}) =>
  checkRoleSplit({ roleSplit: { file: "role-split.sql", sql: split }, migrations: SEARCH_MIGRATIONS, domains: SEARCH_DOMAINS, ...SEARCH_OPTIONS, ...more });
const withSearch = (sql = "", more: Partial<RoleSplitInput> = {}) => searchApp(`${SEARCH_SPLIT}\n${sql}`, more);
const splitWithout = (pattern: RegExp): string => SEARCH_SPLIT.split("\n").filter((line) => !pattern.test(line)).join("\n");
const messages = (verdict: { findings: { message: string }[] }) => verdict.findings.map((finding) => finding.message).join("\n");
/** One `two_schemas` finding under `DATA-05a` whose message carries `text`. */
function expectSecondSchema(verdict: ReturnType<typeof checkRoleSplit>, text: string): void {
  expect(kinds(verdict)).toEqual(["two_schemas"]);
  expect(messages(verdict)).toContain(text);
  expectCites(messages(verdict), "search grant finding", ["DATA-05a"]);
}
const READ_REL = "GRANT SELECT ON TABLE billing.invoice_contacts TO example_search_runtime;";
const EMBEDDER = "CREATE ROLE example_search_embedder NOLOGIN;\nGRANT SELECT, UPDATE ON TABLE search.search_entries TO example_search_embedder;";

describe("checkRoleSplit and the search grants", () => {
  it("renders the statements this file holds the check to", () => {
    expect(SEARCH_GRANTS).toContain("GRANT DELETE ON TABLE search.search_entries TO example_billing_runtime");
    expect(SEARCH_GRANTS).toContain("GRANT SELECT ON TABLE search.search_entries TO example_search_runtime");
    expect(SEARCH_GRANTS).toContain("GRANT SELECT (resource_type, owner_role) ON TABLE search.resource_types TO example_billing_runtime");
    expect(SEARCH_GRANTS.filter((statement) => /^GRANT SELECT ON /.test(statement)).every((statement) => statement.endsWith(" TO example_search_runtime"))).toBe(true);
    expect(SEARCH_GRANTS.some((statement) => statement.startsWith("DELETE FROM search.resource_types WHERE"))).toBe(true);
    expect(SEARCH_GRANTS.some((statement) => /^INSERT INTO search\.resource_types .* ON CONFLICT /.test(statement))).toBe(true);
  });

  it("passes two domains that write the search tables and a named search runtime role that reads one relationship table", () => {
    const verdict = withSearch();
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("reads the rendered search migration and its row-level security without a refusal", () => {
    const model = readSql(SEARCH_MIGRATIONS);
    expect(model.undecided).toEqual([]);
    for (const name of ["resource_types", "search_entries", "shared_keys"]) {
      expect(model.tables.get(`search.${name}`)).toMatchObject({ rowLevelSecurity: true });
    }
    expect(model.tables.get("search.search_entries")?.policies.map((policy) => policy.name)).toEqual(["search_entries_owner", "search_entries_reader", "search_entries_fill"]);
  });

  it("keeps whether a grant is on the whole table or on columns of it", () => {
    const model = readSql([
      {
        file: "role-split.sql",
        sql: [
          "GRANT SELECT (id), UPDATE ON TABLE a.t TO r;",
          "GRANT UPDATE (title), SELECT ON TABLE a.u TO r;",
          "GRANT ALL (id) ON TABLE a.v TO r;",
          "GRANT SELECT ON TABLE a.w TO r;\nREVOKE SELECT (id) ON TABLE a.w FROM r;",
          "GRANT SELECT, INSERT ON TABLE a.x TO r;\nREVOKE SELECT ON TABLE a.x FROM r;",
          "GRANT SELECT ON TABLE a.y TO r;\nREVOKE ALL ON ALL TABLES IN SCHEMA a FROM s;",
        ].join("\n"),
      },
    ]);
    const whole = (table: string) => [...(model.wholeTableGrants.get("r")?.get(table) ?? [])];
    expect(whole("a.t")).toEqual(["UPDATE"]);
    expect([...(model.tableGrants.get("r")?.get("a.t") ?? [])]).toEqual(["SELECT", "UPDATE"]);
    expect(whole("a.u")).toEqual(["SELECT"]);
    expect(whole("a.v")).toEqual([]);
    expect(whole("a.w")).toEqual(["SELECT"]);
    expect(whole("a.x")).toEqual(["INSERT"]);
    expect(whole("a.y")).toEqual(["SELECT"]);
  });

  it("passes the rendered search migration with its read views and the grants searchTableGrants renders with relationships", () => {
    expect(SEARCH_MIGRATIONS[2]?.sql).toContain("CREATE VIEW search.search_entries_read");
    const grants = searchTableGrants({
      search: "example_search_runtime",
      domains: [
        { role: "example_billing_runtime", resource_types: ["billing.invoice"] },
        { role: "example_purchasing_runtime", resource_types: ["purchasing.purchase_order"] },
      ],
      relationships: [{ table: "billing.invoice_contacts", resource_column: "invoice_id", subject_column: "contact_id" }],
    });
    expect(grants).toContain("GRANT SELECT ON TABLE search.search_entries_read TO example_search_runtime");
    expect(grants).toContain("GRANT SELECT (invoice_id, contact_id) ON TABLE billing.invoice_contacts TO example_search_runtime");
    // The grants alone: the hand-written schema usage and whole-table read of the relationship table are gone.
    const split = SEARCH_SPLIT.split("\n")
      .filter((line) => !SEARCH_GRANTS.includes(line.replace(/;$/, "")) && line !== READ_REL && line !== "GRANT USAGE ON SCHEMA billing TO example_search_runtime;")
      .concat(grants.map((statement) => `${statement};`))
      .join("\n");
    expect(split).not.toContain(READ_REL);
    const verdict = searchApp(split);
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("passes the embedding fill's grant: the search runtime role's UPDATE on an entry's embedding and model id, inside its own schema", () => {
    const grants = searchTableGrants({
      search: "example_search_runtime",
      domains: [
        { role: "example_billing_runtime", resource_types: ["billing.invoice"] },
        { role: "example_purchasing_runtime", resource_types: ["purchasing.purchase_order"] },
      ],
      relationships: [{ table: "billing.invoice_contacts", resource_column: "invoice_id", subject_column: "contact_id" }],
      embeddings: {},
    });
    const fill = "GRANT UPDATE (embedding, model_id) ON TABLE search.search_entries TO example_search_runtime";
    expect(grants).toContain(fill);
    const rest = SEARCH_SPLIT.split("\n").filter(
      (line) => !SEARCH_GRANTS.includes(line.replace(/;$/, "")) && line !== READ_REL && line !== "GRANT USAGE ON SCHEMA billing TO example_search_runtime;",
    );
    const split = (statements: readonly string[]): string => rest.concat(statements.map((statement) => `${statement};`)).join("\n");
    expect(searchApp(split(grants))).toMatchObject({ ok: true, findings: [] });

    // Nothing else is admitted with it. The same two columns to a domain's read-only role, which holds SELECT
    // alone in its own schema, are a grant in the search schema that role may not hold.
    const toReader = searchApp(split([...grants, fill.replace("example_search_runtime", "example_billing_reader")]));
    expect(toReader.findings.map((finding) => finding.kind)).toContain("two_schemas");
    // And the search runtime role still holds SELECT alone outside its schema: a write on the relationship
    // table it reads is refused as before.
    const beyond = searchApp(split([...grants, "GRANT UPDATE (contact_id) ON TABLE billing.invoice_contacts TO example_search_runtime"]));
    expect(beyond.findings.map((finding) => finding.kind)).toEqual(["two_schemas"]);
    expect(beyond.findings[0]?.message).toContain("holds more than SELECT on billing.invoice_contacts");
  });

  it("passes with no relationship table read, with neither option", () => {
    const verdict = searchApp(SEARCH_SPLIT.replace(READ_REL, ""), { relationshipTables: [], searchRuntimeRole: undefined });
    expect(verdict.findings).toEqual([]);
  });

  it("passes a domain runtime role's whole-table INSERT, UPDATE and DELETE and column SELECT on a search table", () => {
    expect(withSearch("GRANT UPDATE, INSERT ON TABLE search.search_entries TO example_billing_runtime;").findings).toEqual([]);
    expect(withSearch("GRANT SELECT (title), DELETE ON TABLE search.shared_keys TO example_billing_runtime;").findings).toEqual([]);
  });

  it("reports a domain runtime role that holds a whole-table SELECT on a search table, its own, PUBLIC's or a membership's", () => {
    for (const table of ["search.search_entries", "search.shared_keys", "search.resource_types"]) {
      expectSecondSchema(
        withSearch(`GRANT SELECT ON TABLE ${table} TO example_billing_runtime;`),
        `the role example_billing_runtime holds SELECT on the whole of ${table} and table grants in billing`,
      );
    }
    expectSecondSchema(
      withSearch("GRANT UPDATE (title), SELECT ON TABLE search.search_entries TO example_billing_runtime;"),
      "example_billing_runtime holds SELECT on the whole of search.search_entries",
    );
    // The search runtime role holds the two read views too, so its member inherits them.
    for (const [of, views] of [["example_search_reader", ""], ["example_search_runtime", " and a grant on the view search.search_entries_read and search.shared_keys_read"]] as const) {
      expectSecondSchema(withSearch(`GRANT ${of} TO example_billing_runtime;`), `the role example_billing_runtime holds SELECT on the whole of search.resource_types and search.search_entries and search.shared_keys${views} and table grants in billing`);
    }
    const open = withSearch("GRANT SELECT ON TABLE search.search_entries TO PUBLIC;");
    expect(kinds(open)).toContain("wide_grant");
    for (const role of ["example_billing_runtime", "example_purchasing_runtime", "example_billing_reader"]) {
      expect(messages(open)).toContain(`the role ${role} holds SELECT on the whole of search.search_entries`);
    }
    // Taken back, it is not held.
    expect(withSearch("GRANT SELECT ON TABLE search.shared_keys TO example_billing_runtime;\nREVOKE SELECT ON TABLE search.shared_keys FROM example_billing_runtime;\nGRANT SELECT (search_entry_id) ON TABLE search.shared_keys TO example_billing_runtime;").findings).toEqual([]);
  });

  it("reports a login that is a member of a domain runtime role and a search role, and passes one that inherits either alone", () => {
    for (const of of ["example_search_runtime", "example_search_reader"]) {
      const verdict = withSearch(`CREATE ROLE app_login LOGIN;\nGRANT example_billing_runtime, ${of} TO app_login;`);
      expect(kinds(verdict)).toEqual(["two_schemas"]);
      expect(messages(verdict)).toContain("app_login");
      expectCites(messages(verdict), "search grant finding", ["DATA-05a"]);
    }
    expect(kinds(withSearch("CREATE ROLE app_login LOGIN;\nGRANT example_billing_runtime, example_purchasing_runtime TO app_login;"))).toEqual(["two_schemas"]);
    for (const of of ["example_billing_runtime", "example_search_runtime", "example_search_reader"]) {
      expect(withSearch(`CREATE ROLE app_login LOGIN;\nGRANT ${of} TO app_login;`).findings).toEqual([]);
    }
    // A member that holds a grant of its own is a second role, not the search runtime role's login.
    expectSecondSchema(
      withSearch("CREATE ROLE x NOLOGIN;\nGRANT example_search_runtime TO x;\nGRANT SELECT ON TABLE search.resource_types TO x;"),
      "the role x holds SELECT on the whole of",
    );
  });

  describe("with the search domain's read views", () => {
    const VIEWS = {
      file: "0004_search_views.sql",
      sql: "CREATE VIEW search.search_entries_read AS SELECT * FROM search.search_entries;\nCREATE OR REPLACE VIEW search.shared_keys_read AS SELECT * FROM search.shared_keys;",
    };
    const VIEW_GRANTS = [
      "ALTER VIEW search.search_entries_read OWNER TO example_migration_owner;",
      "ALTER VIEW search.shared_keys_read OWNER TO example_migration_owner;",
      "GRANT SELECT ON search.search_entries_read TO example_search_runtime;",
      "GRANT SELECT ON TABLE search.shared_keys_read TO example_search_runtime;",
    ].join("\n");
    const migrations = [...SEARCH_MIGRATIONS, VIEWS];
    const withViews = (sql = "", more: Partial<RoleSplitInput> = {}) => withSearch(`${VIEW_GRANTS}\n${sql}`, { migrations, ...more });

    it("reads the views and the search runtime role's SELECT on them without a refusal, and passes", () => {
      const model = readSql([...migrations, { file: "role-split.sql", sql: VIEW_GRANTS }]);
      expect(model.undecided).toEqual([]);
      expect([...model.views.keys()]).toEqual(["search.search_entries_read", "search.shared_keys_read"]);
      expect(model.views.get("search.search_entries_read")).toEqual({ file: "0004_search_views.sql", materialized: false, sources: ["search.search_entries"] });
      expect([...(model.tableGrants.get("example_search_runtime")?.get("search.search_entries_read") ?? [])]).toEqual(["SELECT"]);
      expect(withViews().findings).toEqual([]);
      expect(withViews("CREATE ROLE app_login LOGIN;\nGRANT example_search_runtime TO app_login;").findings).toEqual([]);
    });

    it("reports any privilege on a search view held by a domain's runtime or read-only role, column-level, PUBLIC's or inherited", () => {
      for (const grant of ["SELECT", "SELECT (id)", "SELECT (title, card_text)", "INSERT", "UPDATE (title)"]) {
        for (const role of ["example_billing_runtime", "example_purchasing_reader"]) {
          expectSecondSchema(
            withViews(`GRANT ${grant} ON search.search_entries_read TO ${role};`),
            `the role ${role} holds a grant on the view search.search_entries_read and table grants in ${role.includes("billing") ? "billing" : "purchasing"}`,
          );
        }
      }
      expectSecondSchema(withViews("GRANT SELECT (search_entry_id) ON TABLE search.shared_keys_read TO example_billing_reader;"), "the role example_billing_reader holds a grant on the view search.shared_keys_read");
      expectSecondSchema(
        withViews("GRANT example_search_runtime TO example_purchasing_runtime;"),
        "the role example_purchasing_runtime holds SELECT on the whole of search.resource_types and search.search_entries and search.shared_keys and a grant on the view search.search_entries_read and search.shared_keys_read",
      );
      expectSecondSchema(
        withViews("CREATE ROLE view_reader NOLOGIN;\nGRANT SELECT (id) ON search.search_entries_read TO view_reader;\nGRANT view_reader TO example_billing_runtime;"),
        "the role example_billing_runtime holds a grant on the view search.search_entries_read",
      );
      expectSecondSchema(
        withViews("CREATE ROLE app_login LOGIN;\nCREATE ROLE view_reader NOLOGIN;\nGRANT SELECT (id) ON search.search_entries_read TO view_reader;\nGRANT view_reader, example_billing_reader TO app_login;"),
        "the role app_login holds a grant on the view search.search_entries_read",
      );
      const open = withViews("GRANT SELECT (id) ON search.search_entries_read TO PUBLIC;");
      expect(kinds(open)).toContain("wide_grant");
      for (const role of ["example_billing_runtime", "example_billing_reader", "example_purchasing_runtime", "example_purchasing_reader"]) {
        expect(messages(open)).toContain(`the role ${role} holds a grant on the view search.search_entries_read`);
      }
    });

    it("holds a role that reads a search view to the search domain: the named role alone reads a relationship table", () => {
      expectSecondSchema(withViews("", { searchRuntimeRole: undefined }), "the role example_search_runtime holds SELECT on the whole of");
      const second = "CREATE ROLE billing_ro2 NOLOGIN;\nGRANT SELECT ON TABLE billing.invoice_contacts TO billing_ro2;\nGRANT SELECT (id) ON search.search_entries_read TO billing_ro2;";
      expectSecondSchema(withViews(second), "the role billing_ro2 holds a grant on the view search.search_entries_read and table grants in billing");
      expectSecondSchema(
        withViews("GRANT INSERT ON TABLE billing.invoice_contacts TO example_search_runtime;"),
        "the search runtime role example_search_runtime holds more than SELECT on billing.invoice_contacts",
      );
      expectSecondSchema(
        withViews("GRANT SELECT ON TABLE billing.invoices TO example_search_runtime;"),
        "the search runtime role example_search_runtime holds SELECT on billing.invoices",
      );
    });

    it("takes a name granted on in the search schema that no migration creates as a table for a view", () => {
      expectSecondSchema(
        withSearch("GRANT SELECT (id) ON search.entries_by_another_name TO example_billing_runtime;"),
        "the role example_billing_runtime holds a grant on the view search.entries_by_another_name",
      );
      const dropped = { file: "0005_drop.sql", sql: "DROP VIEW search.search_entries_read, search.shared_keys_read;" };
      expect([...readSql([...migrations, dropped]).views.keys()]).toEqual([]);
    });
  });

  it("records a view's CREATE as materialized or not, with the FROM and JOIN targets its defining query names", () => {
    const model = readSql([
      {
        file: "0009_views.sql",
        sql: [
          "CREATE MATERIALIZED VIEW billing.overdue_by_region AS SELECT r.name, count(*) FROM billing.terms t, billing.invoices i JOIN billing.regions AS r ON r.id = i.region_id LEFT JOIN (SELECT invoice_id FROM billing.payments) p ON p.invoice_id = i.id GROUP BY r.name;",
          "CREATE VIEW open_invoices (id) AS SELECT id FROM invoices WHERE paid_at IS NULL;",
          "CREATE TEMP VIEW scratch AS SELECT 1 FROM billing.invoices;",
        ].join("\n"),
      },
    ]);
    expect(model.views.get("billing.overdue_by_region")).toEqual({
      file: "0009_views.sql",
      materialized: true,
      sources: ["billing.invoices", "billing.payments", "billing.regions", "billing.terms"],
    });
    expect(model.views.get("public.open_invoices")).toEqual({ file: "0009_views.sql", materialized: false, sources: ["public.invoices"] });
    expect(model.views.has("public.scratch")).toBe(false);
  });

  it("reports a domain runtime role that holds a grant in a second schema that is not the search domain's", () => {
    expectSecondSchema(
      withSearch("GRANT SELECT ON TABLE purchasing.purchase_orders TO example_billing_runtime;"),
      "example_billing_runtime holds table grants in the search schema and in billing and purchasing",
    );
    expectSecondSchema(withSearch("GRANT INSERT ON TABLE purchasing.purchase_orders TO example_billing_runtime;"), "example_billing_runtime");
    // A listed relationship table is the search runtime role's to read, not another domain's.
    expectSecondSchema(withSearch("GRANT SELECT ON TABLE billing.invoice_contacts TO example_purchasing_runtime;"), "example_purchasing_runtime");
  });

  it("admits the search tables to a role of a registry domain alone", () => {
    const misc = { file: "0004_misc.sql", sql: "CREATE SCHEMA misc;\nCREATE TABLE misc.things (id uuid PRIMARY KEY);" };
    const roles = "CREATE ROLE misc_rw NOLOGIN;\nALTER TABLE misc.things OWNER TO example_migration_owner;\nGRANT SELECT, INSERT ON TABLE misc.things TO misc_rw;";
    const migrations = [...SEARCH_MIGRATIONS, misc];
    expect(withSearch(roles, { migrations }).findings).toEqual([]);
    expectSecondSchema(
      withSearch(`${roles}\nGRANT SELECT ON TABLE search.search_entries TO misc_rw;`, { migrations }),
      "the role misc_rw holds SELECT on the whole of search.search_entries and table grants in misc",
    );
    expectSecondSchema(
      withSearch(`${roles}\nGRANT SELECT (id), INSERT ON TABLE search.search_entries TO misc_rw;`, { migrations }),
      "the role misc_rw holds table grants in the search schema and in misc, its own or inherited; a domain's runtime role reaches the schema of its one registry domain",
    );
  });

  it("reports a domain runtime role that holds more than DML on a search table", () => {
    for (const privilege of ["TRUNCATE", "REFERENCES", "TRIGGER"]) {
      const verdict = withSearch(`GRANT ${privilege} ON TABLE search.search_entries TO example_billing_runtime;`);
      expect(kinds(verdict)).toEqual(["beyond_dml"]);
      expect(messages(verdict)).toContain(`example_billing_runtime is granted ${privilege} on search.search_entries`);
      expectCites(messages(verdict), "search grant finding", ["DATA-05a"]);
    }
    expect(kinds(withSearch("GRANT CREATE ON SCHEMA search TO example_billing_runtime;"))).toEqual(["beyond_dml"]);
    expect(kinds(withSearch("GRANT ALL ON ALL TABLES IN SCHEMA search TO example_billing_runtime;"))).toEqual(["wide_grant"]);
  });

  it("reports the search runtime role holding more than SELECT on a relationship table", () => {
    for (const grant of ["INSERT", "UPDATE", "DELETE", "UPDATE (contact_id)"]) {
      expectSecondSchema(
        withSearch(`GRANT ${grant} ON TABLE billing.invoice_contacts TO example_search_runtime;`),
        "the search runtime role example_search_runtime holds more than SELECT on billing.invoice_contacts",
      );
    }
  });

  it("reports the search runtime role writing a domain's tables whatever else the app holds", () => {
    const noBilling = splitWithout(/ ON (?:TABLE|SCHEMA) search(?:\.\w+)? TO example_billing_runtime;$/);
    expect(searchApp(noBilling).findings).toEqual([]);
    const insert = "GRANT INSERT ON TABLE billing.invoice_contacts TO example_search_runtime;";
    const more = "the search runtime role example_search_runtime holds more than SELECT on billing.invoice_contacts";
    // The domain writes no search table.
    expectSecondSchema(searchApp(`${noBilling}\n${insert}`), more);
    // And a third role is homed in the search schema.
    expectSecondSchema(searchApp(`${noBilling}\n${insert}\n${EMBEDDER}`), more);
    expectSecondSchema(
      searchApp(`${noBilling}\nGRANT SELECT, INSERT, UPDATE, DELETE ON TABLE billing.invoice_contacts, billing.invoices TO example_search_runtime;\n${EMBEDDER}`),
      "holds more than SELECT on billing.invoice_contacts and billing.invoices",
    );
    expectSecondSchema(searchApp(`${SEARCH_SPLIT}\n${insert}\n${EMBEDDER}`), more);
    // No table is listed and none is read.
    expectSecondSchema(searchApp(`${noBilling.replace(READ_REL, "")}\n${insert}\n${EMBEDDER}`, { relationshipTables: [] }), more);
    // Unnamed, it is a role that reads whole search tables and holds a grant elsewhere.
    expectSecondSchema(
      searchApp(`${noBilling.replace(READ_REL, "")}\n${insert}\n${EMBEDDER}`, { relationshipTables: [], searchRuntimeRole: undefined }),
      "the role example_search_runtime holds SELECT on the whole of",
    );
  });

  it("reports the search runtime role reading a domain table that is not a listed relationship table", () => {
    expectSecondSchema(
      withSearch("GRANT SELECT ON TABLE billing.invoices TO example_search_runtime;"),
      "the search runtime role example_search_runtime holds SELECT on billing.invoices, its own or inherited, which the relationshipTables option does not list",
    );
    expectSecondSchema(withSearch("GRANT SELECT (id) ON TABLE purchasing.purchase_orders TO example_search_runtime;"), "purchasing.purchase_orders");
    expectSecondSchema(withSearch("", { relationshipTables: [] }), "billing.invoice_contacts");
    expect(kinds(withSearch("", { relationshipTables: ["billing.invoice_contacts", "purchasing.purchase_orders"] }))).toEqual([]);
  });

  it("gives a relationship table to the role searchRuntimeRole names and to no other", () => {
    expectSecondSchema(
      withSearch("", { searchRuntimeRole: undefined }),
      "the role example_search_runtime holds SELECT on the whole of search.resource_types and search.search_entries and search.shared_keys and a grant on the view search.search_entries_read and search.shared_keys_read and table grants in billing",
    );
    expectSecondSchema(
      withSearch("GRANT SELECT ON TABLE billing.invoice_contacts TO example_search_reader;"),
      "the role example_search_reader holds SELECT on the whole of",
    );
    // A role that holds only the listed table elsewhere is not taken for the search runtime role.
    const second = "CREATE ROLE billing_ro2 NOLOGIN;\nGRANT SELECT ON TABLE billing.invoice_contacts TO billing_ro2;\nGRANT SELECT ON TABLE search.search_entries TO billing_ro2;";
    expectSecondSchema(searchApp(`${SEARCH_SPLIT.replace(READ_REL, "")}\n${second}`), "the role billing_ro2 holds SELECT on the whole of search.search_entries and table grants in billing");
    expectSecondSchema(searchApp(`${SEARCH_SPLIT.replace(READ_REL, "")}\n${second}`, { searchRuntimeRole: undefined }), "the role billing_ro2");
    expectSecondSchema(
      withSearch("CREATE ROLE billing_ro2 NOLOGIN;\nGRANT SELECT ON TABLE billing.invoice_contacts TO billing_ro2;\nGRANT SELECT (id) ON TABLE search.search_entries TO billing_ro2;"),
      "the role billing_ro2 holds table grants in the search schema and SELECT alone in billing",
    );
    const unknown = withSearch("", { searchRuntimeRole: "no_such_role" });
    expect(kinds(unknown)).toEqual(["search_role_unknown", "two_schemas"]);
    expect(messages(unknown)).toContain("the searchRuntimeRole option names no_such_role, and no migration or grant names that role");
    expectCites(messages(unknown), "search role finding", ["DATA-05a"]);
  });

  it("gives a domain's read-only role nothing in the search schema", () => {
    expectSecondSchema(
      withSearch("GRANT SELECT ON TABLE search.search_entries TO example_billing_reader;"),
      "the role example_billing_reader holds SELECT on the whole of search.search_entries and table grants in billing",
    );
    expectSecondSchema(
      withSearch("GRANT SELECT (id) ON TABLE search.search_entries TO example_purchasing_reader;"),
      "the role example_purchasing_reader holds table grants in the search schema and SELECT alone in purchasing, its own or inherited; a read-only role holds nothing in the search schema",
    );
    expectSecondSchema(withSearch("GRANT example_search_reader TO example_billing_reader;"), "example_billing_reader");
  });

  it("holds each domain to one role that reaches the search tables, and each domain to roles of its own", () => {
    expectSecondSchema(
      withSearch("CREATE ROLE example_billing_second NOLOGIN;\nGRANT SELECT, INSERT ON TABLE billing.invoices TO example_billing_second;\nGRANT INSERT ON TABLE search.shared_keys TO example_billing_second;"),
      "example_billing_runtime and example_billing_second each hold more than SELECT in billing",
    );
    // The search domain owes its own two roles: the domains that write its tables are not them.
    const noReader = searchApp(splitWithout(/example_search_reader/));
    expect(kinds(noReader)).toEqual(["domain_role_missing"]);
    expect(messages(noReader)).toContain('the domain "search" has one role');
    // Nor is the search runtime role a domain's read-only role.
    const borrowed = searchApp(splitWithout(/ TO example_billing_reader;$/), { relationshipTables: ["billing.invoice_contacts", "billing.invoices"] });
    expect(kinds(borrowed)).toEqual(["domain_role_missing"]);
    expect(messages(borrowed)).toContain('the domain "billing" has no read-only role');
  });

  it("refuses a relationshipTables entry that is no table of another registry domain", () => {
    for (const name of ["billing.no_such", "invoice_contacts", "search.shared_keys", "runtime.audit_outbox"]) {
      const control = name.startsWith("runtime.") ? load(new URL("packages/runtime-pg/migrations/", root)) : [];
      const verdict = withSearch("", { migrations: [...control, ...SEARCH_MIGRATIONS], relationshipTables: ["billing.invoice_contacts", name] });
      expect(kinds(verdict)).toEqual(["relationship_table_unknown"]);
      expect(messages(verdict)).toContain(`the relationshipTables option names ${name}`);
      expectCites(messages(verdict), "relationship table finding", ["DATA-05a"]);
    }
  });

  it("refuses an audit table as a relationship table, by its name or the auditTables option", () => {
    const roles = [
      "CREATE ROLE example_audit_runtime NOLOGIN;",
      "CREATE ROLE example_audit_reader NOLOGIN;",
      "ALTER TABLE audit.audit_log OWNER TO example_migration_owner;",
      "ALTER TABLE audit.trail OWNER TO example_migration_owner;",
      "GRANT SELECT, INSERT ON TABLE audit.audit_log, audit.trail TO example_audit_runtime;",
      "GRANT SELECT ON TABLE audit.audit_log, audit.trail TO example_audit_reader;",
    ].join("\n");
    const input = {
      migrations: [...SEARCH_MIGRATIONS, { file: "0004_audit.sql", sql: `${AUDIT}CREATE TABLE audit.trail (id uuid PRIMARY KEY);` }],
      domains: [...SEARCH_DOMAINS, "audit"],
    };
    const named = withSearch(`${roles}\nGRANT SELECT ON TABLE audit.audit_log TO example_search_runtime;`, {
      ...input,
      relationshipTables: ["billing.invoice_contacts", "audit.audit_log"],
    });
    expect(kinds(named)).toEqual(["relationship_table_unknown", "two_schemas"]);
    expect(messages(named)).toContain("the relationshipTables option names audit.audit_log, which is an audit table");
    const listed = { ...input, relationshipTables: ["billing.invoice_contacts", "audit.trail"] };
    const read = `${roles}\nGRANT SELECT ON TABLE audit.trail TO example_search_runtime;`;
    expect(withSearch(read, listed).findings).toEqual([]);
    expect(kinds(withSearch(read, { ...listed, auditTables: ["audit.trail"] }))).toEqual(["relationship_table_unknown", "two_schemas"]);
  });

  it("judges an app with no search domain as it does without the options, and refuses them there", () => {
    const planted = "GRANT SELECT ON TABLE purchasing.purchase_orders TO example_billing_runtime;";
    expect(kinds(withSplit(planted))).toEqual(["two_schemas"]);
    const listed = withSplit(planted, { relationshipTables: ["purchasing.purchase_orders"], searchRuntimeRole: "example_billing_runtime" });
    expect(kinds(listed)).toEqual(["search_role_unknown", "relationship_table_unknown", "two_schemas"]);
    expect(messages(listed)).toContain("the relationshipTables option names purchasing.purchase_orders, and the registry names no search domain");
    expect(messages(listed)).toContain("the searchRuntimeRole option names example_billing_runtime, and the registry names no search domain");
    // A schema named search that the registry does not name is a second schema like any other.
    const unregistered = searchApp(SEARCH_SPLIT, { domains: DOMAINS, relationshipTables: [], searchRuntimeRole: undefined });
    expect(new Set(kinds(unregistered))).toEqual(new Set(["two_schemas"]));
    expect(unregistered.findings).toHaveLength(3);
  });
});

describe("checkRoleSplitReach, the ways round the grants checkRoleSplit passes", () => {
  const both = (split: string, migration = "", more: Partial<RoleSplitInput> = {}) => {
    const input: RoleSplitInput = {
      roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${split}` },
      migrations: [...MIGRATIONS, { file: "0002_planted.sql", sql: migration }],
      domains: DOMAINS,
      ...more,
    };
    return { old: checkRoleSplit(input), reach: checkRoleSplitReach(input) };
  };
  const auditBoth = (split: string, migration: string) => both(`${AUDIT_ROLES.replaceAll("audit.audit_log", "audit.trail")}\n${split}`, `${AUDIT}\n${migration}`, { domains: [...DOMAINS, "audit"] });
  const RENAMED = "ALTER TABLE audit.audit_log RENAME TO trail;";

  it.each([
    ["REPLICATION", "ALTER ROLE example_billing_runtime REPLICATION;", "replication"],
    ["a role that reads the server's files", "GRANT pg_read_server_files TO example_billing_runtime;", "server_role"],
    ["a role that writes the server's files, not inherited", "GRANT pg_write_server_files TO example_billing_runtime WITH INHERIT FALSE;", "server_role"],
    ["a role that runs programs", "GRANT pg_execute_server_program TO example_billing_runtime;", "server_role"],
    ["a table grant WITH GRANT OPTION", "GRANT SELECT ON billing.invoices TO example_billing_runtime WITH GRANT OPTION;", "grant_option"],
    ["a column grant WITH GRANT OPTION", "GRANT UPDATE (status) ON billing.invoices TO example_billing_runtime WITH GRANT OPTION;", "grant_option"],
    ["a schema grant WITH GRANT OPTION", "GRANT USAGE ON SCHEMA billing TO example_billing_runtime WITH GRANT OPTION;", "grant_option"],
    ["SET on session_replication_role", "GRANT SET ON PARAMETER session_replication_role TO example_billing_runtime;", "replication_parameter"],
    ["every privilege on it, among others", "GRANT ALL ON PARAMETER work_mem, session_replication_role TO example_billing_runtime;", "replication_parameter"],
    ["SET ROLE from one domain to another", "GRANT example_purchasing_runtime TO example_billing_runtime WITH INHERIT FALSE;", "assumed_schema"],
    ["SET ROLE to a second domain from a login that inherits its first", "CREATE ROLE example_login LOGIN;\nGRANT example_billing_runtime TO example_login;\nGRANT example_purchasing_runtime TO example_login WITH INHERIT FALSE;", "assumed_schema"],
  ])("fails %s, which checkRoleSplit passes", (_label, split, kind) => {
    const { old, reach } = both(split);
    expect(old.findings).toEqual([]);
    expect(kinds(reach)).toEqual([kind]);
    expectCites(reach.findings[0]?.message ?? "", "DATA-05a");
  });

  it.each([
    ["nothing planted", ""],
    ["REPLICATION taken back", "ALTER ROLE example_billing_runtime REPLICATION;\nALTER ROLE example_billing_runtime NOREPLICATION;"],
    ["a grant option taken back alone", "GRANT SELECT ON billing.invoices TO example_billing_runtime WITH GRANT OPTION;\nREVOKE GRANT OPTION FOR SELECT ON billing.invoices FROM example_billing_runtime;"],
    ["a grant option taken back with its privilege", "GRANT SELECT (id) ON billing.invoices TO example_billing_reader WITH GRANT OPTION;\nREVOKE SELECT ON billing.invoices FROM example_billing_reader;\nGRANT SELECT ON billing.invoices TO example_billing_reader;"],
    ["the owner's grant option", "GRANT SELECT ON billing.invoices TO example_migration_owner WITH GRANT OPTION;"],
    ["the parameter taken back", "GRANT SET ON PARAMETER session_replication_role TO example_billing_runtime;\nREVOKE SET ON PARAMETER session_replication_role FROM example_billing_runtime;"],
    ["another parameter", "GRANT SET ON PARAMETER work_mem TO example_billing_runtime;"],
    [
      "a login with no grant of its own that assumes each domain's role",
      "CREATE ROLE example_login LOGIN;\nGRANT example_billing_runtime TO example_login WITH INHERIT FALSE;\nGRANT example_purchasing_runtime TO example_login WITH INHERIT FALSE;",
    ],
    ["a login that inherits one domain's role and can assume the same", "CREATE ROLE example_login LOGIN;\nGRANT example_billing_runtime TO example_login;"],
    [
      "a login that holds what PUBLIC holds and assumes each domain's role",
      "GRANT SELECT ON billing.invoices TO PUBLIC;\nCREATE ROLE example_login LOGIN;\nGRANT example_purchasing_runtime TO example_login WITH INHERIT FALSE;",
    ],
    ["the invocation role assuming a domain's role", "GRANT example_billing_runtime TO example_app_invocation WITH INHERIT FALSE;"],
    ["a membership no SET ROLE crosses", "GRANT example_purchasing_runtime TO example_billing_runtime WITH INHERIT FALSE, SET FALSE;"],
  ])("passes %s", (_label, split) => {
    expect(both(split).reach.findings).toEqual([]);
  });

  it("drops a grant option with its table, so one made again under the name holds none", () => {
    const again = "CREATE TABLE billing.drafts (id uuid);\nGRANT SELECT ON billing.drafts TO example_billing_runtime WITH GRANT OPTION;\nDROP TABLE billing.drafts;\nCREATE TABLE billing.drafts (id uuid);";
    expect(kinds(both("", again.replace(/\nDROP[\s\S]*/, "")).reach)).toEqual(["grant_option"]);
    expect(both("", again).reach.findings).toEqual([]);
  });

  it.each([
    ["a renamed audit table", "GRANT UPDATE ON audit.trail TO example_audit_runtime;", RENAMED, "audit_mutable", "audit.trail"],
    ["a table that inherits a renamed one", "GRANT UPDATE ON audit.recent TO example_audit_runtime;", `CREATE TABLE audit.recent () INHERITS (audit.audit_log);\n${RENAMED}`, "audit_mutable", "audit.recent"],
    ["a table made to inherit one", "GRANT DELETE ON audit.recent TO example_audit_runtime;", `CREATE TABLE audit.recent (id uuid);\nALTER TABLE audit.recent INHERIT audit.audit_log;\n${RENAMED}`, "audit_delete", "audit.recent"],
  ])("holds %s to AUD-02a, which checkRoleSplit does not", (_label, split, migration, kind, table) => {
    const { old, reach } = auditBoth(split, migration);
    expect(old.findings).toEqual([]);
    expect(kinds(reach)).toEqual([kind]);
    expect(reach.findings[0]?.message).toContain(table);
    expectCites(reach.findings[0]?.message ?? "", "AUD-02a");
  });

  it("passes a renamed audit table that is only read and appended to, and a table that no longer inherits one", () => {
    expect(auditBoth("", RENAMED).reach.findings).toEqual([]);
    const left = `CREATE TABLE audit.recent (id uuid) INHERITS (audit.audit_log);\nALTER TABLE audit.recent NO INHERIT audit.audit_log;\n${RENAMED}`;
    expect(auditBoth("GRANT UPDATE ON audit.recent TO example_audit_runtime;", left).reach.findings).toEqual([]);
  });

  it("says nothing checkRoleSplit already says of a table it knows", () => {
    const { old, reach } = both(`${AUDIT_ROLES}\nGRANT UPDATE ON audit.audit_log TO example_audit_runtime;`, AUDIT, { domains: [...DOMAINS, "audit"] });
    expect(kinds(old)).toEqual(["audit_mutable"]);
    expect(reach.findings).toEqual([]);
  });
});
