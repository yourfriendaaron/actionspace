/**
 * The ways round row-level security that `checkRowLevelSecurity` passes, read
 * from the same migrations and `role-split.sql`, whatever the snapshot
 * declares:
 *
 * - a view with its owner's rights over a table under row-level security,
 *   granted to a role other than the one migration owner (`DATA-21`): it reads
 *   as the owner, whom no policy binds unless the table forces row-level
 *   security. A view `WITH (security_invoker = true)` reads as the caller and
 *   passes, and so do runtime-pg's two ranked-read views for a role that holds
 *   `SELECT` on the whole table beneath, the search domain's: a policy test
 *   there keeps the planner from the text indexes;
 * - a table made by `CREATE TABLE ... AS` from such a table, granted to one and
 *   under no row-level security of its own (`DATA-21`);
 * - a materialized view that reads such a table through another view or a
 *   copy, granted to one (`DATA-21`); one straight over the table is
 *   `checkRowLevelSecurity`'s;
 * - a role that holds table grants, its own or inherited, and can `SET ROLE`
 *   to one that holds `BYPASSRLS` or `SUPERUSER` and reaches a table under
 *   row-level security (`DATA-21a`). A login whose only grants are those of the
 *   role it assumes is that role, which `checkRowLevelSecurity` judges.
 *
 * A source is followed through other views and copies. Not seen: rows an
 * `INSERT ... SELECT` or `SELECT ... INTO` copies, a view renamed or moved to
 * another schema, a `SECURITY DEFINER` function, a view owned by another role
 * than the table's, an attribute given outside these files, and the sources
 * `readSql` does not read from a query.
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";
import type { MigrationSource } from "./migrations.js";
import { PUBLIC, ROLE_SPLIT_FILE, nameOf, ownersOf, readSql, rolesAssumed, rolesOf, rolesReached, schemaOf, sqlOf, tableReach } from "./sql-model.js";
import type { RoleSplitOwn, SqlModel } from "./sql-model.js";

/** runtime-pg's ranked-read views, each with the table in its own schema it reads (`renderSearchMigration`). */
const SEARCH_READS: Readonly<Record<string, string>> = { search_entries_read: "search_entries", shared_keys_read: "shared_keys" };

export type RowLevelSecurityReachFindingKind = "owner_view" | "table_copy" | "materialized_copy" | "assumed_bypass";

export interface RowLevelSecurityReachFinding {
  kind: RowLevelSecurityReachFindingKind;
  rules: string[];
  /** The view, the copy or the role. */
  resource: string;
  file: string;
  message: string;
}

export interface RowLevelSecurityReachInput {
  /** `role-split.sql`; absent where the app has none. */
  roleSplit?: MigrationSource | undefined;
  /** The numbered migrations, in filename order. */
  migrations: readonly MigrationSource[];
  /** `readSql` over `migrations` and `roleSplit`, where the caller built it for another check too; built here when absent. */
  model?: SqlModel;
}

export interface RowLevelSecurityReachVerdict {
  ok: boolean;
  findings: RowLevelSecurityReachFinding[];
  report: string;
}

export function checkRowLevelSecurityReach(input: RowLevelSecurityReachInput): RowLevelSecurityReachVerdict {
  const findings: RowLevelSecurityReachFinding[] = [];
  const add = (kind: RowLevelSecurityReachFindingKind, rule: "DATA-21" | "DATA-21a", resource: string, file: string, text: string): void => {
    findings.push({ kind, rules: [rule], resource, file, message: `${file}: ${text} (${cite(rule)})` });
  };
  const model = input.model ?? readSql([...input.migrations, ...(input.roleSplit === undefined ? [] : [input.roleSplit])]);
  const owners = ownersOf(model);
  const owner = owners.size === 1 ? [...owners][0] : undefined;
  const roles = rolesOf(model);
  const unbound = (role: string | undefined): string | undefined => ["BYPASSRLS", "SUPERUSER"].find((name) => role !== undefined && model.roles.get(role)?.has(name));
  /** Who else reaches the view or table, by grant or inherited. */
  const readers = (key: string): string[] => [...(model.tableGrants.get(PUBLIC)?.get(key)?.has("SELECT") === true ? ["PUBLIC"] : []), ...roles.filter((role) => role !== owner && tableReach(model, role, true).get(key)?.has("SELECT") === true)];

  /** The tables under row-level security whose rows a query over `sources` holds; with `forced`, those whose policies bind their owner too. */
  const secured = (sources: readonly string[], forced: boolean, seen = new Set<string>()): string[] =>
    sources.flatMap((source) => {
      if (seen.has(source)) return [];
      seen.add(source);
      const view = model.views.get(source);
      if (view !== undefined) return secured(view.sources, forced || view.materialized, seen);
      const table = model.tables.get(source);
      if (table === undefined) return [];
      if (table.rowLevelSecurity) return forced || !table.forced ? [source] : [];
      return secured(table.copiedFrom ?? [], true, seen);
    });

  for (const [key, view] of [...model.views].sort(([a], [b]) => a.localeCompare(b))) {
    if (view.materialized || view.invoker === true) continue;
    const tables = secured(view.sources, unbound(owner) !== undefined);
    const searched = `${schemaOf(key)}.${SEARCH_READS[nameOf(key)] ?? ""}`;
    const ranked = view.sources.length === 1 && view.sources[0] === searched;
    const held = readers(key).filter((role) => !ranked || tableReach(model, role, true, true).get(searched)?.has("SELECT") !== true);
    if (tables.length === 0 || held.length === 0) continue;
    add("owner_view", "DATA-21", key, view.file, `the view ${key} reads ${tables.join(", ")}, under row-level security, with its owner's rights, and ${held.join(", ")} can select from it, so no policy binds what it returns; create it WITH (security_invoker = true)`);
  }
  for (const [key, view] of [...model.views].sort(([a], [b]) => a.localeCompare(b))) {
    if (!view.materialized || view.sources.some((source) => model.tables.get(source)?.rowLevelSecurity === true)) continue;
    const tables = secured(view.sources, true);
    const held = readers(key);
    if (tables.length === 0 || held.length === 0) continue;
    add("materialized_copy", "DATA-21", key, view.file, `the materialized view ${key} reads ${tables.join(", ")}, under row-level security, through another view or a copy, and ${held.join(", ")} can select from it; a materialized view carries no row-level security, so it copies those rows outside every policy; hold them in a regular table under forced row-level security`);
  }
  for (const [key, table] of [...model.tables].sort(([a], [b]) => a.localeCompare(b))) {
    if (table.rowLevelSecurity || table.copiedFrom === undefined) continue;
    const tables = secured(table.copiedFrom, true);
    const held = readers(key);
    if (tables.length === 0 || held.length === 0) continue;
    add("table_copy", "DATA-21", key, table.file ?? input.migrations[0]?.file ?? ROLE_SPLIT_FILE, `the table ${key} is filled from ${tables.join(", ")}, under row-level security, and has none of its own, and ${held.join(", ")} can select from it, so it copies those rows outside every policy; enable row-level security on it with a policy of its own`);
  }
  for (const role of roles) {
    if (role === owner) continue;
    const granted = [...rolesReached(model, role, true)].filter((held) => (model.tableGrants.get(held)?.size ?? 0) > 0);
    for (const other of [...rolesAssumed(model, role)].sort()) {
      const within = rolesReached(model, other, true);
      if (granted.every((held) => within.has(held))) continue;
      const attribute = unbound(other);
      const tables = [...tableReach(model, other, true).keys()].filter((key) => model.tables.get(key)?.rowLevelSecurity === true).sort();
      if (other === owner || attribute === undefined || tables.length === 0) continue;
      add("assumed_bypass", "DATA-21a", role, input.roleSplit?.file ?? ROLE_SPLIT_FILE, `the role ${role} holds table grants, its own or inherited, and can SET ROLE to ${other}, which holds ${attribute} and reaches ${tables.join(", ")}, so no policy binds it there; take the membership or the attribute away`);
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "row-level security reach: no granted view, copied table or assumed role reads past a policy"
      : findings.map((finding) => `row-level security reach: ${finding.message}`).join("\n"),
  };
}

export const rowLevelSecurityReachCheck: Check<RoleSplitOwn> = {
  name: "checkRowLevelSecurityReach",
  enforces: ["DATA-21", "DATA-21a"],
  description:
    "No role but the migration owner reads past row-level security: by a granted view that has its owner's rights over a table under it, by a granted table that CREATE TABLE AS filled from one and that has no row-level security of its own, by a granted materialized view that reads one through another view or a copy, or by SET ROLE to a role holding BYPASSRLS.",
  run: (app) => {
    const sql = sqlOf(app);
    return sql.owed ? checkRowLevelSecurityReach({ roleSplit: sql.roleSplit, migrations: sql.numbered, model: sql.model }).findings : [];
  },
};
