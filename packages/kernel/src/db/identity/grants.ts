/**
 * The grant store: apps, roles, (user × app × role) grants and service
 * principals (`AUTHZ-03`). The only module that reads or writes those tables.
 *
 * Revocation deletes the triple's rows whatever the granter; the audit row is
 * the record (no history table). `findUserBySubject` lets the domain answer an
 * unknown subject with a 404 rather than a foreign-key 5xx.
 */

import type { SqlClient } from "../../db-client.js";
import { toDate, toStringArray } from "../columns.js";

export interface AppRow {
  id: string;
  name: string;
  audience: string;
  redirectUris: string[];
  isAgentClient: boolean;
  createdAt: Date;
}

export interface RoleRow {
  id: string;
  appId: string;
  appName: string;
  name: string;
  defaultScopes: string[];
}

export interface GrantRow {
  userSubject: string;
  appId: string;
  appName: string;
  roleId: string;
  roleName: string;
  grantedBy: string;
  grantedAt: Date;
}

export interface GrantStore {
  findAppByName(name: string): Promise<AppRow | undefined>;
  /** Whether the kernel knows this subject — the FK target of a grant (`IDN-08`). */
  findUserBySubject(subject: string): Promise<{ subject: string } | undefined>;
  upsertApp(app: Omit<AppRow, "createdAt"> & { createdAt?: Date }): Promise<AppRow>;
  listRoles(): Promise<RoleRow[]>;
  findRole(appName: string, roleName: string): Promise<RoleRow | undefined>;
  /** Idempotent: re-running a role definition updates its scope set in place. */
  upsertRole(role: { id: string; appId: string; name: string; defaultScopes: readonly string[] }): Promise<void>;
  grantRole(grant: {
    userSubject: string;
    appId: string;
    roleId: string;
    grantedBy: string;
    grantedAt: Date;
  }): Promise<{ inserted: boolean }>;
  revokeRole(input: {
    userSubject: string;
    appId: string;
    roleId: string;
  }): Promise<{ removed: number }>;
  /**
   * How many people hold the role on the app, under a lock on that role held
   * until the unit ends, so two concurrent removals cannot both see another
   * holder.
   */
  countHoldersForUpdate(input: { appId: string; roleId: string }): Promise<number>;
  /** Grants for one principal, joined to the role and app names a console shows. */
  listGrantsForSubject(subject: string): Promise<GrantRow[]>;
  /** Every distinct scope a principal's roles grant on one app. */
  listScopesForSubject(subject: string, appName: string): Promise<string[]>;
  /** The role names a principal holds, for the informational `roles` claim. */
  listRoleNamesForSubject(subject: string, appName?: string): Promise<string[]>;
}

export function createGrantStore(client: SqlClient): GrantStore {
  return {
    async findAppByName(name) {
      const result = await client.query(
        `SELECT id, name, audience, redirect_uris, is_agent_client, created_at
           FROM kernel.app
          WHERE name = $1`,
        [name],
      );
      const raw = result.rows[0];
      if (raw === undefined) return undefined;
      return {
        id: String(raw["id"]),
        name: String(raw["name"]),
        audience: String(raw["audience"]),
        redirectUris: toStringArray(raw["redirect_uris"]),
        isAgentClient: raw["is_agent_client"] === true || raw["is_agent_client"] === "true",
        createdAt: toDate(raw["created_at"]),
      };
    },

    async findUserBySubject(subject) {
      const result = await client.query(
        `SELECT subject FROM kernel.kernel_user WHERE subject = $1`,
        [subject],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : { subject: String(raw["subject"]) };
    },

    async upsertApp(input) {
      const existing = await this.findAppByName(input.name);
      if (existing !== undefined) {
        await client.query(
          `UPDATE kernel.app SET audience = $2, redirect_uris = $3::text[], is_agent_client = $4 WHERE id = $1`,
          [existing.id, input.audience, input.redirectUris, input.isAgentClient],
        );
        return { ...existing, ...input, createdAt: existing.createdAt };
      }
      await client.query(
        `INSERT INTO kernel.app (id, name, audience, redirect_uris, is_agent_client, created_at)
         VALUES ($1, $2, $3, $4::text[], $5, $6::timestamptz)`,
        [
          input.id,
          input.name,
          input.audience,
          input.redirectUris,
          input.isAgentClient,
          (input.createdAt ?? new Date()).toISOString(),
        ],
      );
      return { ...input, createdAt: input.createdAt ?? new Date() };
    },

    async listRoles() {
      const result = await client.query(
        `SELECT r.id, r.app_id, a.name AS app_name, r.name, r.default_scopes
           FROM kernel.role r JOIN kernel.app a ON a.id = r.app_id
          ORDER BY a.name ASC, r.name ASC`,
      );
      return result.rows.map((raw) => ({
        id: String(raw["id"]),
        appId: String(raw["app_id"]),
        appName: String(raw["app_name"]),
        name: String(raw["name"]),
        defaultScopes: toStringArray(raw["default_scopes"]),
      }));
    },

    async findRole(appName, roleName) {
      const roles = await this.listRoles();
      return roles.find((role) => role.appName === appName && role.name === roleName);
    },

    async upsertRole(role) {
      await client.query(
        `INSERT INTO kernel.role (id, app_id, name, default_scopes)
         VALUES ($1, $2, $3, $4::text[])
         ON CONFLICT (app_id, name) DO UPDATE SET default_scopes = EXCLUDED.default_scopes`,
        [role.id, role.appId, role.name, [...role.defaultScopes]],
      );
    },

    async grantRole(grant) {
      const result = await client.query(
        `INSERT INTO kernel.user_app_role (user_subject, app_id, role_id, granted_by, granted_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)
         ON CONFLICT DO NOTHING`,
        [grant.userSubject, grant.appId, grant.roleId, grant.grantedBy, grant.grantedAt.toISOString()],
      );
      // Adapters spell the affected-row count differently (`changes`/`rowCount`).
      const inserted = (result as { rowCount?: number }).rowCount;
      return { inserted: inserted === undefined ? true : inserted > 0 };
    },

    async countHoldersForUpdate(input) {
      // A row lock needs UPDATE, which the runtime role does not hold on grants;
      // every removal takes this transaction-scoped lock first, so two removals
      // of one role's holders serialise.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`role_holders:${input.appId}:${input.roleId}`]);
      const result = await client.query(
        `SELECT user_subject FROM kernel.user_app_role WHERE app_id = $1 AND role_id = $2`,
        [input.appId, input.roleId],
      );
      return new Set(result.rows.map((raw) => String(raw["user_subject"]))).size;
    },

    async revokeRole(input) {
      // Read first so "nothing was granted" is distinguishable; the delete is by
      // the triple, removing every granter's row. `rowCount` differs by adapter.
      const present = await client.query(
        `SELECT 1 FROM kernel.user_app_role WHERE user_subject = $1 AND app_id = $2 AND role_id = $3`,
        [input.userSubject, input.appId, input.roleId],
      );
      if (present.rows.length === 0) return { removed: 0 };
      await client.query(
        `DELETE FROM kernel.user_app_role WHERE user_subject = $1 AND app_id = $2 AND role_id = $3`,
        [input.userSubject, input.appId, input.roleId],
      );
      return { removed: 1 };
    },

    async listGrantsForSubject(subject) {
      const result = await client.query(
        `SELECT g.user_subject, g.app_id, a.name AS app_name, g.role_id, r.name AS role_name,
                g.granted_by, g.granted_at
           FROM kernel.user_app_role g
           JOIN kernel.app a ON a.id = g.app_id
           JOIN kernel.role r ON r.id = g.role_id
          WHERE g.user_subject = $1
          ORDER BY a.name ASC, r.name ASC`,
        [subject],
      );
      return result.rows.map((raw) => ({
        userSubject: String(raw["user_subject"]),
        appId: String(raw["app_id"]),
        appName: String(raw["app_name"]),
        roleId: String(raw["role_id"]),
        roleName: String(raw["role_name"]),
        grantedBy: String(raw["granted_by"]),
        grantedAt: toDate(raw["granted_at"]),
      }));
    },

    async listScopesForSubject(subject, appName) {
      // Unioned in JS over a handful of role rows; ORDER BY keeps it deterministic.
      const result = await client.query(
        `SELECT r.name AS role_name, r.default_scopes
           FROM kernel.user_app_role g
           JOIN kernel.role r ON r.id = g.role_id
           JOIN kernel.app a ON a.id = g.app_id
          WHERE g.user_subject = $1 AND a.name = $2
          ORDER BY r.name ASC`,
        [subject, appName],
      );
      const scopes = new Set<string>();
      for (const raw of result.rows) {
        for (const scope of toStringArray(raw["default_scopes"])) scopes.add(scope);
      }
      return [...scopes].sort();
    },

    async listRoleNamesForSubject(subject, appName) {
      const result = await client.query(
        `SELECT DISTINCT r.name AS role_name
           FROM kernel.user_app_role g
           JOIN kernel.role r ON r.id = g.role_id
           JOIN kernel.app a ON a.id = g.app_id
          WHERE g.user_subject = $1 AND ($2::text IS NULL OR a.name = $2)
          ORDER BY role_name ASC`,
        [subject, appName ?? null],
      );
      return result.rows.map((raw) => String(raw["role_name"]));
    },
  };
}
