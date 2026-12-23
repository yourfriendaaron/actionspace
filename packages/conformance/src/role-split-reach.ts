/**
 * The ways round `DATA-05a` and `AUD-02a` that `checkRoleSplit` passes, read
 * from the same `role-split.sql`, migrations and registry domains:
 *
 * - a role with `REPLICATION`, which streams every row of the server whatever
 *   it is granted;
 * - membership of `pg_read_server_files`, `pg_write_server_files` or
 *   `pg_execute_server_program`, which reach the server's files and programs,
 *   the database's own files among them;
 * - a privilege held `WITH GRANT OPTION`, which lets the role grant its tables
 *   on outside this file;
 * - `SET` or `ALTER SYSTEM` on `session_replication_role`, which turns off
 *   triggers and foreign keys for a session;
 * - a role that holds grants on one domain's tables, its own or inherited, and
 *   can `SET ROLE` to a role that reaches another's. A login that holds none,
 *   its own or inherited, and assumes each domain role for one unit is the
 *   design, and passes, whatever `PUBLIC` holds;
 * - an audit table renamed or moved out of a name that says so, and a table
 *   that `INHERITS` one, held to `AUD-02a` as the table itself is.
 *
 * The one migration owner is exempt where `DATA-05a` exempts it: the grant
 * option, the parameter and the second domain.
 *
 * Not seen: a role attribute or a membership given outside these files,
 * `ALTER ROLE ... SET session_replication_role`, membership `WITH ADMIN
 * OPTION`, a `GRANT` in a dollar-quoted body (which `checkRoleSplit` refuses),
 * and rows copied out of an audit table into one of another name.
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { auditGrants, auditTablesOf, isAuditName, schemasOf } from "./role-split.js";
import type { RoleSplitInput } from "./role-split.js";
import { PUBLIC, ROLE_SPLIT_FILE, ownersOf, readSql, rolesAssumed, rolesOf, rolesReached, schemaOf, sqlOf, tableReach } from "./sql-model.js";
import type { RoleSplitOwn, SqlModel } from "./sql-model.js";

const SERVER_ROLES = ["pg_read_server_files", "pg_write_server_files", "pg_execute_server_program"];

export type RoleSplitReachFindingKind = "replication" | "server_role" | "grant_option" | "replication_parameter" | "assumed_schema" | "audit_mutable" | "audit_delete";

export interface RoleSplitReachFinding {
  kind: RoleSplitReachFindingKind;
  /** The sub-rule the finding cites. */
  rules: string[];
  file: string;
  message: string;
}

export interface RoleSplitReachVerdict {
  ok: boolean;
  findings: RoleSplitReachFinding[];
  report: string;
}

/** `audit`, every table that once held an audit table's name, and every table that inherits from or is a partition of one. */
function auditFamily(model: SqlModel, audit: ReadonlySet<string>, wasAudit: (key: string) => boolean): Set<string> {
  const family = new Set(audit);
  for (const [key, table] of model.tables) if (table.formerly?.some(wasAudit) === true) family.add(key);
  for (let size = -1; size !== family.size; ) {
    size = family.size;
    for (const [key, table] of model.tables) {
      if ([table.partitionOf, ...(table.inherits ?? [])].some((parent) => parent !== undefined && family.has(parent))) family.add(key);
    }
  }
  return family;
}

export function checkRoleSplitReach(
  input: Pick<RoleSplitInput, "roleSplit" | "expected" | "migrations" | "model" | "domains" | "auditTables" | "controlSchemas">,
): RoleSplitReachVerdict {
  const findings: RoleSplitReachFinding[] = [];
  const file = input.roleSplit?.file ?? input.expected ?? ROLE_SPLIT_FILE;
  const add = (kind: RoleSplitReachFindingKind, rule: "DATA-05a" | "AUD-02a", text: string): void => {
    findings.push({ kind, rules: [rule], file, message: `${file}: ${text} (${cite(rule)})` });
  };
  const model = input.model ?? readSql([...input.migrations, ...(input.roleSplit === undefined ? [] : [input.roleSplit])]);
  const roles = rolesOf(model);
  const owners = ownersOf(model);
  const owner = owners.size === 1 ? [...owners][0] : undefined;
  const shown = (role: string): string => (role === PUBLIC ? "PUBLIC" : `the role ${role}`);

  for (const role of roles) {
    if (model.roles.get(role)?.has("REPLICATION") === true) {
      add("replication", "DATA-05a", `the role ${role} holds REPLICATION, which streams every row of the server whatever it is granted; no role of an app holds it`);
    }
  }
  for (const { member, of } of model.memberships) {
    if (SERVER_ROLES.includes(of)) add("server_role", "DATA-05a", `${shown(member)} is a member of ${of}, which reaches the database server's files or programs and so every table; grant each table by name`);
  }
  for (const [role, objects] of model.grantOptions) {
    if (role === owner) continue;
    for (const [object, held] of objects) {
      add("grant_option", "DATA-05a", `${shown(role)} holds ${[...held].join(", ")} on ${object.replace(/^\w+/, (word) => `the ${word.toLowerCase()}`)} WITH GRANT OPTION, so it can grant it to any role outside this file; grant it without the option`);
    }
  }
  for (const [role, held] of model.parameterGrants) {
    const privileges = [...(held.get("session_replication_role") ?? [])];
    if (role === owner || privileges.length === 0) continue;
    add("replication_parameter", "DATA-05a", `${shown(role)} is granted ${privileges.join(", ")} on the parameter session_replication_role, which turns off triggers and foreign keys; no role but the migration owner holds more than DML`);
  }

  // The domains' schemas: each a registry domain's, or one the migrations create tables in that is no control schema.
  const { domainSchemas, controlTables, controlSchemas } = schemasOf(model, input);
  const counted = (key: string): boolean => {
    const schema = schemaOf(key);
    if (domainSchemas.has(schema)) return true;
    return model.tables.get(key)?.file !== undefined && !controlSchemas.has(schema) && !controlTables.has(key);
  };
  const reached = (role: string): Set<string> => new Set([...tableReach(model, role, true).keys()].filter(counted).map(schemaOf));
  for (const role of roles) {
    if (role === owner || ![...rolesReached(model, role, true)].some((held) => [...(model.tableGrants.get(held)?.keys() ?? [])].some(counted))) continue;
    const own = reached(role);
    for (const other of [...rolesAssumed(model, role)].sort()) {
      if (other === owner) continue;
      const beyond = [...reached(other)].filter((schema) => !own.has(schema)).sort();
      if (beyond.length > 0) {
        add("assumed_schema", "DATA-05a", `the role ${role} holds table grants in ${[...own].sort().join(" and ")}, its own or inherited, and can SET ROLE to ${other}, which reaches ${beyond.join(" and ")}; a role reaches one domain schema, and only a login that holds no table grant, its own or inherited, assumes each domain's role`);
      }
    }
  }

  // AUD-02a over the family, less what `checkRoleSplit` already says of the tables it knows.
  const named = (input.auditTables ?? []).map((name) => name.toLowerCase());
  const audit = auditTablesOf(model, named);
  const known = new Set(auditGrants(model, audit, owner).map((finding) => finding.text));
  const family = auditFamily(model, audit, (key) => isAuditName(key, named));
  for (const { kind, text } of auditGrants(model, family, owner)) if (!known.has(text)) add(kind, "AUD-02a", text);

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "role split reach: no role goes round its table grants by an attribute, a grant option, a server role or SET ROLE, and no renamed or inheriting audit table can be changed"
      : findings.map((finding) => `role split reach: ${finding.message}`).join("\n"),
  };
}

export const roleSplitReachCheck: Check<RoleSplitOwn> = {
  name: "checkRoleSplitReach",
  enforces: ["DATA-05a", "AUD-02a"],
  description:
    "No role in an app's role-split.sql and migrations goes round its table grants: by REPLICATION, a server file or program role, WITH GRANT OPTION, SET on session_replication_role, or a SET ROLE from one domain's grants to another's. A renamed audit table and a table that INHERITS one are append-only as the audit table is.",
  run: (app) => {
    const sql = sqlOf(app);
    if (!sql.owed || sql.roleSplit === undefined) return [];
    const given = app.own.roleSplit;
    return checkRoleSplitReach({
      roleSplit: sql.roleSplit,
      expected: sql.expected,
      migrations: sql.numbered,
      model: sql.model,
      domains: sql.domains,
      ...(given?.auditTables === undefined ? {} : { auditTables: given.auditTables }),
      ...(given?.controlSchemas === undefined ? {} : { controlSchemas: given.controlSchemas }),
    }).findings;
  },
};
