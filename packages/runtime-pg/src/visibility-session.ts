/**
 * A reference `VisibilitySession` (`DATA-21`): the effective principal and the
 * bypass flag as transaction-local settings (`set_config(…, true)`) on the
 * unit's handle, for the app's row-level-security policies to read. On a unit
 * from `createPgDomainHandles` they are set when the unit's transaction
 * opens, ahead of its first statement.
 *
 * A custom setting is something any SQL session can `set_config`, so the
 * policies that read these bound an app statement that forgot its own
 * permission filter, never a role that runs SQL of its own: the runtime roles
 * never execute caller-composed SQL, and this second check stands behind the
 * app's parameterized statements.
 *
 * `renderOwnerPolicy` is `DATA-21`'s stock policy for the owner visibility
 * form (`AUTHZ-10`): a row is visible when its owner column holds the
 * principal this session writes, under the same setting names.
 */

import { fileURLToPath } from "node:url";
import type { UnitOfWork, VisibilitySession } from "@yourfriendaaron/capability";
import type { Queryable } from "./types.js";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { pgBeforeFirstStatement } from "./unit-of-work.js";

/** A custom setting name: `prefix.name`, lowercase. */
const SETTING = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

export interface PgVisibilitySessionConfig {
  handleOf: (unit: UnitOfWork) => Queryable;
  /** Default `app.effective_sub`. */
  subjectSetting?: string;
  /** Default `app.visibility_bypass`; written as `on` or `off`. */
  bypassSetting?: string;
}

function settings(config: { subjectSetting?: string; bypassSetting?: string }): { subject: string; bypass: string } {
  const subject = config.subjectSetting ?? "app.effective_sub";
  const bypass = config.bypassSetting ?? "app.visibility_bypass";
  for (const name of [subject, bypass]) {
    if (!SETTING.test(name)) throw new Error(`runtime-pg: "${name}" is not a custom setting name (prefix.name).`);
  }
  return { subject, bypass };
}

export interface OwnerPolicyOptions {
  /** `schema.table`, the table of the resource type the owner form governs. */
  table: string;
  /** The `visibility.owner` column: the owning principal's `sub`, as text. */
  column: string;
  /** As `createPgVisibilitySession` was given them. */
  subjectSetting?: string;
  bypassSetting?: string;
}

export const OWNER_POLICY_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/owner-policy.sql", import.meta.url),
);

/**
 * The migration statements that put `table` under the stock owner policy
 * (`DATA-21`), from `OWNER_POLICY_TEMPLATE`: row-level security enabled, and
 * one policy for every command admitting a row whose owner column is the
 * transaction-local principal, or any row under the bypass flag.
 */
export function renderOwnerPolicy(options: OwnerPolicyOptions): string {
  const table = assertTableName(options.table);
  const { subject, bypass } = settings(options);
  return renderTemplate(
    OWNER_POLICY_TEMPLATE,
    {
      TABLE: table,
      POLICY: assertIdentifier(`${table.slice(table.indexOf(".") + 1)}_owner`, "policy"),
      COLUMN: assertIdentifier(options.column, "owner column"),
      SUBJECT_SETTING: subject,
      BYPASS_SETTING: bypass,
    },
    "owner policy",
  );
}

export function createPgVisibilitySession(config: PgVisibilitySessionConfig): VisibilitySession {
  const { subject, bypass } = settings(config);
  return {
    async begin(args: { effectiveSub: string; bypass: boolean; unit?: UnitOfWork }): Promise<void> {
      if (args.unit === undefined) {
        throw new Error("runtime-pg: the visibility session needs a unit of work to be local to.");
      }
      const handle = config.handleOf(args.unit);
      const text = "SELECT set_config($1, $2, true), set_config($3, $4, true)";
      const values = [subject, args.effectiveSub, bypass, args.bypass ? "on" : "off"];
      // On a unit that opens at its first statement the settings are set to run first in its
      // transaction, so a unit whose handler runs no statement is never opened for them.
      const set = pgBeforeFirstStatement(handle, text, values);
      if (set === false) await handle.query(text, values);
      else await set;
    },
  };
}
