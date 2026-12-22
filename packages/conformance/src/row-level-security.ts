/**
 * Holds the table of every resource type a capability declares visibility
 * for to `DATA-21a`: row-level security is enabled on it, it has a policy
 * that is not the constant `true`, and no role granted on it but the one
 * migration owner owns it (unless row-level security is forced) or holds
 * `BYPASSRLS` or `SUPERUSER`. Reads
 * the registry snapshot (`CAP-14`), the migrations and `role-split.sql` as
 * `checkRoleSplit` does.
 *
 * The owner form (`{ owner: "<column>" }`) governs its row's `resource_type`,
 * and `DATA-21`'s stock owner policy, as `renderOwnerPolicy` renders it,
 * passes.
 *
 * A row that declares visibility and a stored file's kind also owes the files
 * table of the kind's governing domain, as the resource type `<domain>.file`
 * (`DATA-23`).
 *
 * The table of `<domain>.<resource>` is the one `tables` names for it, or, in
 * the domain's schema, the one named `<resource>` or its plural (`s`, `es`,
 * `ies`). Where neither is in the migrations the check refuses and names the
 * option.
 *
 * A constant is `true`, `true::boolean`, `NOT false`, a number or a column
 * compared with itself, any of them ORed with anything, or all ANDed; a policy
 * with no `USING` is one for every command but `INSERT`, which a `WITH CHECK`
 * alone governs. A
 * constant permissive policy passes beside a restrictive one with a predicate
 * for the same command and roles, and a constant `FOR INSERT` check passes
 * where policies with a predicate cover `SELECT`, `UPDATE` and `DELETE`. A
 * table renamed in these files is judged under its last name, its row-level
 * security and policies with it.
 *
 * Whatever the snapshot declares, a materialized view whose defining query
 * names a table the migrations put under row-level security is refused under
 * `DATA-21`: it holds a copy of those rows no policy binds.
 *
 * Left to `checkRowLevelSecurityReach`: a view with its owner's rights, a
 * table `CREATE TABLE ... AS` fills, and `BYPASSRLS` reached by `SET ROLE`.
 *
 * A snapshot that declares no visibility owes nothing more. Not judged: whether a
 * policy reads the transaction-local principal, agrees with the descriptor's
 * relations or indexes what it joins; any other expression that is always
 * true (a string compared with itself, a function that returns `true`); what
 * an insert check admits; a resource type in `src/authz/visibility.ts` that
 * no capability declares; a second table the naming convention matches
 * first; a table whose owner no file states; a role given `BYPASSRLS`
 * outside these files.
 */

import type { Check } from "./check.js";
import { cite, docPath } from "./cite.js";
import type { MigrationSource } from "./migrations.js";
import { ROLE_SPLIT_FILE, domainSchema, ownersOf, readSql, rolesOf, rolesReached, sqlOf, tableReach, undecidedFindings, visibilityResources } from "./sql-model.js";
import type { RoleSplitOwn, SqlModel, SqlPolicy } from "./sql-model.js";

export { visibilityResources } from "./sql-model.js";

const RULE = "DATA-21a";

export type RowLevelSecurityFindingKind =
  | "unreadable"
  | "table_unknown"
  | "not_enabled"
  | "no_policy"
  | "constant_policy"
  | "role_unbound"
  | "materialized_copy";

export interface RowLevelSecurityFinding {
  kind: RowLevelSecurityFindingKind;
  /** `DATA-21` for a materialized copy, `DATA-21a` for the rest. */
  rules: string[];
  /** The resource type, the materialized view, or `(none)`. */
  resource: string;
  file: string;
  message: string;
}

export interface RowLevelSecurityInput {
  /** The registry snapshot, as text or parsed. */
  snapshot: string | unknown;
  /** `role-split.sql`; absent where the app has none. */
  roleSplit?: MigrationSource | undefined;
  /** Where the file belongs, for the finding that it is absent. */
  expected?: string;
  /** The numbered migrations, in filename order. */
  migrations: readonly MigrationSource[];
  /** `readSql` over `migrations` and `roleSplit`, where the caller built it for another check too; built here when absent. */
  model?: SqlModel;
  /** The table of a resource type whose name the convention does not reach, as `schema.table`. */
  tables?: Readonly<Record<string, string>>;
}

export interface RowLevelSecurityVerdict {
  ok: boolean;
  findings: RowLevelSecurityFinding[];
  /** The resource types the snapshot declares visibility for. */
  resources: string[];
  report: string;
}

export function checkRowLevelSecurity(input: RowLevelSecurityInput): RowLevelSecurityVerdict {
  const findings: RowLevelSecurityFinding[] = [];
  const add = (kind: RowLevelSecurityFindingKind, resource: string, file: string, text: string): void => {
    findings.push({ kind, rules: [RULE], resource, file, message: `${file}: ${text} (${cite(RULE)})` });
  };
  const file = input.roleSplit?.file ?? input.expected ?? ROLE_SPLIT_FILE;
  const resources = visibilityResources(input.snapshot);
  if (resources === undefined) {
    add("unreadable", "(none)", "capability-snapshot.json", "the snapshot is not a serialized registry, so no visibility declaration can be read");
    return verdict(findings, []);
  }
  const model = input.model ?? readSql([...input.migrations, ...(input.roleSplit === undefined ? [] : [input.roleSplit])]);
  findings.push(...materializedCopies(model));
  if (resources.length === 0) return verdict(findings, resources);
  if (input.roleSplit === undefined) {
    add("unreadable", "(none)", file, `the file is not there, so the roles granted on the table of ${resources.join(", ")} cannot be read`);
    return verdict(findings, resources);
  }

  for (const entry of undecidedFindings(model, RULE)) findings.push({ kind: "unreadable", resource: "(none)", ...entry });
  const roles = rolesOf(model);
  const owners = ownersOf(model);
  const covers = (policy: SqlPolicy, command: string): boolean => policy.command === "ALL" || policy.command === command;

  for (const resource of resources) {
    const dot = resource.indexOf(".");
    const schema = dot === -1 ? "public" : domainSchema(resource.slice(0, dot));
    const name = resource.slice(dot + 1);
    const candidates =
      input.tables?.[resource] !== undefined
        ? [input.tables[resource].includes(".") ? input.tables[resource] : `${schema}.${input.tables[resource]}`]
        : [name, `${name}s`, `${name}es`, name.replace(/y$/, "ies")].map((table) => `${schema}.${table}`);
    const key = candidates.find((candidate) => model.tables.get(candidate)?.file !== undefined);
    const table = key === undefined ? undefined : model.tables.get(key);
    if (key === undefined || table === undefined) {
      add("table_unknown", resource, input.migrations[0]?.file ?? file, `no migration creates ${candidates.join(" or ")} for the resource type "${resource}", which a capability declares visibility for; name its table in the check's tables option`);
      continue;
    }
    const where = table.file ?? file;
    if (!table.rowLevelSecurity) {
      add("not_enabled", resource, where, `${key} holds "${resource}", which a capability declares visibility for, and row-level security is not enabled on it${table.policies.length > 0 ? ", so its policy binds nothing" : ""}; ALTER TABLE ${key} ENABLE ROW LEVEL SECURITY`);
    }
    if (table.policies.length === 0) {
      add("no_policy", resource, where, `${key} holds "${resource}", which a capability declares visibility for, and has no policy; the database is the second check behind the pipeline's`);
    }
    for (const policy of table.policies.filter((entry) => entry.constant && !entry.restrictive)) {
      // A restrictive policy with a predicate is ANDed with it; an open insert check stands behind policies that bind every other command.
      const narrowed = table.policies.some(
        (other) =>
          other.restrictive &&
          other.predicate &&
          covers(other, policy.command) &&
          (other.roles.length === 0 || (policy.roles.length > 0 && policy.roles.every((role) => other.roles.includes(role)))),
      );
      const insertOnly =
        policy.command === "INSERT" &&
        ["SELECT", "UPDATE", "DELETE"].every((command) => table.policies.some((other) => !other.restrictive && other.predicate && covers(other, command)));
      if (narrowed || insertOnly) continue;
      add("constant_policy", resource, policy.file, `the policy ${policy.name} on ${key} permits every row (its expression is the constant true); a policy permits a row by the principal's relationship to it`);
    }
    for (const role of roles) {
      if ((tableReach(model, role, true).get(key)?.size ?? 0) === 0) continue;
      const reached = [...rolesReached(model, role, true)];
      // BYPASSRLS and SUPERUSER are never inherited; the role's own attributes decide.
      const own = ["BYPASSRLS", "SUPERUSER"].find((name) => model.roles.get(role)?.has(name));
      if (own !== undefined) {
        add("role_unbound", resource, file, `the role ${role} is granted on ${key} and holds ${own}, so no policy binds it`);
      } else if (role === table.owner && owners.size === 1) {
        // The one migration owner: a grant adds nothing to what owning gives, and the app never connects as it.
      } else if (table.owner !== undefined && !table.forced && reached.includes(table.owner)) {
        add("role_unbound", resource, file, `the role ${role} is granted on ${key} and ${role === table.owner ? "owns it" : `inherits its owner ${table.owner}`}, and an owner is not bound by a policy unless row-level security is forced`);
      }
    }
  }
  return verdict(findings, resources);
}

/**
 * `DATA-21`: a materialized view carries no row-level security, so one whose
 * defining query names a table under row-level security is a copy of its rows
 * that no policy binds. Read from the `FROM`, `JOIN` and `TABLE` targets
 * `readSql` records, `ONLY` included, wherever the statements enabling
 * row-level security fall. Out of
 * reach: a source reached through another view or a function, a table
 * listed after a comma that follows a `JOIN`'s condition, and an unqualified
 * name a search path no file here sets resolves outside `public`.
 */
function materializedCopies(model: SqlModel): RowLevelSecurityFinding[] {
  const out: RowLevelSecurityFinding[] = [];
  for (const [view, definition] of [...model.views].sort(([a], [b]) => a.localeCompare(b))) {
    if (!definition.materialized) continue;
    for (const source of definition.sources) {
      if (model.tables.get(source)?.rowLevelSecurity !== true) continue;
      out.push({
        kind: "materialized_copy",
        rules: ["DATA-21"],
        resource: view,
        file: definition.file,
        message:
          `${definition.file}: the materialized view ${view} selects from ${source}, which is under row-level security, and a materialized view carries none, ` +
          `so it copies those rows outside every policy (${cite("DATA-21")}); hold the summary in a regular table under forced row-level security, refreshed by a job (${docPath("contracts/guides/scale.md")} M4)`,
      });
    }
  }
  return out;
}

function verdict(findings: RowLevelSecurityFinding[], resources: string[]): RowLevelSecurityVerdict {
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    resources,
    report: ok
      ? resources.length === 0
        ? "row-level security: no capability declares visibility"
        : `row-level security: the table of ${resources.join(", ")} has row-level security enabled, a policy, and no granted role that bypasses it`
      : findings.map((finding) => `row-level security: ${finding.message}`).join("\n"),
  };
}

export const rowLevelSecurityCheck: Check<RoleSplitOwn> = {
  name: "checkRowLevelSecurity",
  enforces: ["DATA-21a", "DATA-21"],
  description:
    "The table of every resource type the snapshot declares visibility for has row-level security enabled and a policy that is not the constant true, and no role granted on it but the one migration owner owns it or holds BYPASSRLS. A materialized view whose defining query names a table under row-level security is refused (DATA-21): it copies those rows outside every policy.",
  run: (app) => {
    const sql = sqlOf(app);
    if (!sql.owed || app.snapshot === undefined) return [];
    const tables = app.own.roleSplit?.visibilityTables;
    return checkRowLevelSecurity({
      snapshot: app.registry,
      roleSplit: sql.roleSplit,
      expected: sql.expected,
      migrations: sql.numbered,
      model: sql.model,
      ...(tables === undefined ? {} : { tables }),
    }).findings;
  },
};
