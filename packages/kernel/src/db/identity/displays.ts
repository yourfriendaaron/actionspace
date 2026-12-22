/**
 * The display stores: a screen's principal row, the roles an administrator
 * grants it, the pending device codes and its refresh family (`IDN-11` for
 * displays, RFC 8628). Its own tables, because the person tables key on
 * `kernel_user` (`IDN-08`) and a screen has no identity-provider subject.
 *
 * Codes and refresh tokens are looked up only by their SHA-256 digest, and a
 * code's digest is compared in constant time (`SEC-26`'s constant-time
 * comparison, `IDN-09`'s hashed-at-rest shape). Single use and rotation are
 * conditional UPDATEs, so no read-then-write window exists.
 *
 * SECURITY: nothing here logs a code, token, secret or row (`SEC-05`).
 */

import type { SqlClient } from "../../db-client.js";
import { constantTimeHexEqual } from "../../protocol/oauth.js";
import { toDate, toOptionalDate, toOptionalString, toStringArray } from "../columns.js";

/** A display: `kernel.display`. Its app row supplies the audience. */
export interface DisplayRow {
  id: string;
  name: string;
  appId: string;
  appName: string;
  audience: string;
  createdBy: string;
  createdAt: Date;
  suspendedAt: Date | undefined;
  revokedAt: Date | undefined;
}

/** One role a display holds on its app, with the scopes the role bundles. */
export interface DisplayRoleRow {
  displayId: string;
  appId: string;
  roleId: string;
  roleName: string;
  defaultScopes: string[];
  grantedBy: string;
  grantedAt: Date;
}

/** A pending enrollment (`kernel.display_code`). Both codes are digests. */
export interface DisplayCodeRow {
  id: string;
  deviceCodeHash: string;
  userCodeHash: string;
  clientId: string;
  appId: string;
  issuedAt: Date;
  expiresAt: Date;
  lastPolledAt: Date | undefined;
  boundDisplayId: string | undefined;
  consumedAt: Date | undefined;
}

/** One member of a display's refresh family (`kernel.display_refresh_token`). */
export interface DisplayRefreshTokenRow {
  id: string;
  familyId: string;
  rotation: number;
  tokenHash: string;
  displayId: string;
  clientId: string;
  issuedAt: Date;
  expiresAt: Date;
  lastRedeemedAt: Date | undefined;
  retiredAt: Date | undefined;
  revokedAt: Date | undefined;
  revokedReason: string | undefined;
}

export interface DisplayStore {
  insertDisplay(input: {
    id: string;
    name: string;
    appId: string;
    createdBy: string;
    createdAt: Date;
  }): Promise<DisplayRow>;
  findDisplay(id: string): Promise<DisplayRow | undefined>;
  /** Every display, by name then id. */
  listDisplays(): Promise<DisplayRow[]>;
  /** `false` when no live display carries the id. */
  renameDisplay(id: string, name: string): Promise<boolean>;
  /** Stamps the first suspend instant; `false` when it is already suspended or revoked. */
  suspendDisplay(id: string, now: Date): Promise<boolean>;
  /** Clears the suspend instant; `false` when it is not suspended or is revoked. */
  resumeDisplay(id: string): Promise<boolean>;
  /** Stamps the terminal revoke instant; `false` when it is already revoked. */
  revokeDisplay(id: string, now: Date): Promise<boolean>;
  /** Idempotent on `(display, app, role)`. */
  insertRoleGrant(input: {
    displayId: string;
    appId: string;
    roleId: string;
    grantedBy: string;
    grantedAt: Date;
  }): Promise<{ inserted: boolean }>;
  /** Removes every granter's row for the triple. */
  deleteRoleGrant(input: { displayId: string; appId: string; roleId: string }): Promise<boolean>;
  listRoles(displayId: string): Promise<DisplayRoleRow[]>;
  /** A role by its app and name, so a grant refuses an unknown one with a `404`. */
  findRole(appName: string, roleName: string): Promise<{ id: string; appId: string; name: string } | undefined>;
  insertCode(code: Omit<DisplayCodeRow, "lastPolledAt" | "boundDisplayId" | "consumedAt">): Promise<void>;
  findCodeByDeviceHash(deviceCodeHash: string): Promise<DisplayCodeRow | undefined>;
  /**
   * A pending code whose user-code digest matches, compared in constant time
   * over every pending row rather than by an index equality.
   */
  findPendingCodeByUserHash(userCodeHash: string): Promise<DisplayCodeRow | undefined>;
  /** Binds the code to the display once; `false` on a second bind, a consumed code or an expired one. */
  bindCode(id: string, displayId: string, now: Date): Promise<boolean>;
  markCodePolled(id: string, now: Date): Promise<void>;
  /** `true` only for the call that consumed it; every later call is `false`. */
  consumeCode(id: string, now: Date): Promise<boolean>;
  /** `false` when the family was revoked before the insert landed — the redemption fails closed. */
  insertRefresh(token: Omit<DisplayRefreshTokenRow, "lastRedeemedAt" | "retiredAt" | "revokedAt" | "revokedReason">): Promise<boolean>;
  findRefreshByHash(tokenHash: string): Promise<DisplayRefreshTokenRow | undefined>;
  /** Stamps `retired_at` on the live row. `false` when it was already retired or revoked — the replay path. */
  retireRefresh(id: string, now: Date): Promise<boolean>;
  /** Clears `retired_at` after a redemption that failed, unless the family is revoked. */
  unretireRefresh(id: string): Promise<void>;
  /** Records the family's revocation and stamps every row in it; `true` only for the first call. */
  revokeFamily(familyId: string, reason: string, now: Date): Promise<boolean>;
  /**
   * Every family the display holds ends, and every code bound to it that no
   * poll redeemed is burned, so none founds another; returns how many
   * families this call recorded.
   */
  revokeDisplayFamilies(displayId: string, reason: string, now: Date): Promise<number>;
}

function toDisplay(raw: Record<string, unknown>): DisplayRow {
  return {
    id: String(raw["id"]),
    name: String(raw["name"]),
    appId: String(raw["app_id"]),
    appName: String(raw["app_name"]),
    audience: String(raw["audience"]),
    createdBy: String(raw["created_by"]),
    createdAt: toDate(raw["created_at"]),
    suspendedAt: toOptionalDate(raw["suspended_at"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
  };
}

function toCode(raw: Record<string, unknown>): DisplayCodeRow {
  return {
    id: String(raw["id"]),
    deviceCodeHash: String(raw["device_code_hash"]),
    userCodeHash: String(raw["user_code_hash"]),
    clientId: String(raw["client_id"]),
    appId: String(raw["app_id"]),
    issuedAt: toDate(raw["issued_at"]),
    expiresAt: toDate(raw["expires_at"]),
    lastPolledAt: toOptionalDate(raw["last_polled_at"]),
    boundDisplayId: toOptionalString(raw["bound_display_id"]),
    consumedAt: toOptionalDate(raw["consumed_at"]),
  };
}

function toRefresh(raw: Record<string, unknown>): DisplayRefreshTokenRow {
  return {
    id: String(raw["id"]),
    familyId: String(raw["family_id"]),
    rotation: Number(raw["rotation"]),
    tokenHash: String(raw["token_hash"]),
    displayId: String(raw["display_id"]),
    clientId: String(raw["client_id"]),
    issuedAt: toDate(raw["issued_at"]),
    expiresAt: toDate(raw["expires_at"]),
    lastRedeemedAt: toOptionalDate(raw["last_redeemed_at"]),
    retiredAt: toOptionalDate(raw["retired_at"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
    revokedReason: toOptionalString(raw["revoked_reason"]),
  };
}

const DISPLAY_SELECT = `SELECT d.id, d.name, d.app_id, a.name AS app_name, a.audience,
       d.created_by, d.created_at, d.suspended_at, d.revoked_at
  FROM kernel.display d JOIN kernel.app a ON a.id = d.app_id`;

const FIND_DISPLAY_SQL = `${DISPLAY_SELECT} WHERE d.id = $1`;

const LIST_DISPLAYS_SQL = `${DISPLAY_SELECT} ORDER BY d.name ASC, d.id ASC`;

const CODE_COLUMNS = `id, device_code_hash, user_code_hash, client_id, app_id, issued_at,
       expires_at, last_polled_at, bound_display_id, consumed_at`;

const INSERT_CODE_SQL = `INSERT INTO kernel.display_code (${CODE_COLUMNS})
  VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, NULL, NULL, NULL)`;

const FIND_CODE_BY_DEVICE_SQL = `SELECT ${CODE_COLUMNS} FROM kernel.display_code WHERE device_code_hash = $1`;

const FIND_PENDING_CODES_SQL = `SELECT ${CODE_COLUMNS} FROM kernel.display_code
  WHERE bound_display_id IS NULL AND consumed_at IS NULL AND expires_at > now()
  ORDER BY issued_at DESC
  LIMIT 5000`;

const REFRESH_COLUMNS = `id, family_id, rotation, token_hash, display_id, client_id, issued_at,
       expires_at, last_redeemed_at, retired_at, revoked_at, revoked_reason`;

const INSERT_REFRESH_SQL = `INSERT INTO kernel.display_refresh_token (${REFRESH_COLUMNS})
  SELECT $1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, NULL, NULL, NULL, NULL
   WHERE NOT EXISTS (
     SELECT 1 FROM kernel.display_refresh_token
      WHERE family_id = $2 AND revoked_at IS NOT NULL
   )
     AND NOT EXISTS (
     SELECT 1 FROM kernel.display_refresh_family_revocation WHERE family_id = $2
   )
   RETURNING id`;

const FIND_REFRESH_BY_HASH_SQL = `SELECT ${REFRESH_COLUMNS} FROM kernel.display_refresh_token WHERE token_hash = $1`;

export function createDisplayStore(client: SqlClient): DisplayStore {
  return {
    async insertDisplay(input) {
      await client.query(
        `INSERT INTO kernel.display (id, name, app_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)`,
        [input.id, input.name, input.appId, input.createdBy, input.createdAt.toISOString()],
      );
      const inserted = await this.findDisplay(input.id);
      if (inserted === undefined) throw new Error("display insert returned no row");
      return inserted;
    },

    async findDisplay(id) {
      const result = await client.query(FIND_DISPLAY_SQL, [id]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : toDisplay(raw);
    },

    async listDisplays() {
      const result = await client.query(LIST_DISPLAYS_SQL, []);
      return result.rows.map((raw) => toDisplay(raw));
    },

    async renameDisplay(id, name) {
      const result = await client.query(
        `UPDATE kernel.display SET name = $2
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [id, name],
      );
      return result.rows.length > 0;
    },

    async suspendDisplay(id, now) {
      // Conditional: the first suspend's instant stands, and a revoked display is never touched.
      const result = await client.query(
        `UPDATE kernel.display SET suspended_at = $2::timestamptz
          WHERE id = $1 AND suspended_at IS NULL AND revoked_at IS NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async resumeDisplay(id) {
      // A revoked display stays refused: resume never revives it (`IDN-11`).
      const result = await client.query(
        `UPDATE kernel.display SET suspended_at = NULL
          WHERE id = $1 AND suspended_at IS NOT NULL AND revoked_at IS NULL
          RETURNING id`,
        [id],
      );
      return result.rows.length > 0;
    },

    async revokeDisplay(id, now) {
      const result = await client.query(
        `UPDATE kernel.display SET revoked_at = $2::timestamptz
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async insertRoleGrant(input) {
      const result = await client.query(
        `INSERT INTO kernel.display_app_role (display_id, app_id, role_id, granted_by, granted_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)
         ON CONFLICT DO NOTHING`,
        [input.displayId, input.appId, input.roleId, input.grantedBy, input.grantedAt.toISOString()],
      );
      const inserted = (result as { rowCount?: number }).rowCount;
      return { inserted: inserted === undefined ? true : inserted > 0 };
    },

    async deleteRoleGrant(input) {
      const present = await client.query(
        `SELECT 1 FROM kernel.display_app_role
          WHERE display_id = $1 AND app_id = $2 AND role_id = $3`,
        [input.displayId, input.appId, input.roleId],
      );
      if (present.rows.length === 0) return false;
      await client.query(
        `DELETE FROM kernel.display_app_role
          WHERE display_id = $1 AND app_id = $2 AND role_id = $3`,
        [input.displayId, input.appId, input.roleId],
      );
      return true;
    },

    async listRoles(displayId) {
      const result = await client.query(
        `SELECT g.display_id, g.app_id, g.role_id, r.name AS role_name, r.default_scopes,
                g.granted_by, g.granted_at
           FROM kernel.display_app_role g
           JOIN kernel.role r ON r.id = g.role_id
          WHERE g.display_id = $1
          ORDER BY r.name ASC`,
        [displayId],
      );
      return result.rows.map((raw) => ({
        displayId: String(raw["display_id"]),
        appId: String(raw["app_id"]),
        roleId: String(raw["role_id"]),
        roleName: String(raw["role_name"]),
        defaultScopes: toStringArray(raw["default_scopes"]),
        grantedBy: String(raw["granted_by"]),
        grantedAt: toDate(raw["granted_at"]),
      }));
    },

    async findRole(appName, roleName) {
      const result = await client.query(
        `SELECT r.id, r.app_id, r.name
           FROM kernel.role r JOIN kernel.app a ON a.id = r.app_id
          WHERE a.name = $1 AND r.name = $2`,
        [appName, roleName],
      );
      const raw = result.rows[0];
      return raw === undefined
        ? undefined
        : { id: String(raw["id"]), appId: String(raw["app_id"]), name: String(raw["name"]) };
    },

    async insertCode(code) {
      await client.query(
        INSERT_CODE_SQL,
        [
          code.id,
          code.deviceCodeHash,
          code.userCodeHash,
          code.clientId,
          code.appId,
          code.issuedAt.toISOString(),
          code.expiresAt.toISOString(),
        ],
      );
    },

    async findCodeByDeviceHash(deviceCodeHash) {
      const result = await client.query(FIND_CODE_BY_DEVICE_SQL, [deviceCodeHash]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : toCode(raw);
    },

    async findPendingCodeByUserHash(userCodeHash) {
      // No equality on the digest in SQL: every pending row is read and compared
      // in constant time, so a timing side channel cannot rank candidates.
      const result = await client.query(FIND_PENDING_CODES_SQL, []);
      let found: DisplayCodeRow | undefined;
      for (const raw of result.rows) {
        const row = toCode(raw);
        // Every row is compared: an early return would rank the match by position.
        if (constantTimeHexEqual(row.userCodeHash, userCodeHash)) found ??= row;
      }
      return found;
    },

    async bindCode(id, displayId, now) {
      const result = await client.query(
        `UPDATE kernel.display_code SET bound_display_id = $2
          WHERE id = $1 AND bound_display_id IS NULL AND consumed_at IS NULL
            AND expires_at > $3::timestamptz
          RETURNING id`,
        [id, displayId, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async markCodePolled(id, now) {
      await client.query(
        "UPDATE kernel.display_code SET last_polled_at = $2::timestamptz WHERE id = $1",
        [id, now.toISOString()],
      );
    },

    async consumeCode(id, now) {
      const result = await client.query(
        `UPDATE kernel.display_code SET consumed_at = $2::timestamptz
          WHERE id = $1 AND consumed_at IS NULL AND bound_display_id IS NOT NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async insertRefresh(token) {
      // A token is issued only into a family with no revoked member and no
      // recorded revocation, closing the race where a revoke lands between
      // `retireRefresh` and this insert.
      const result = await client.query(
        INSERT_REFRESH_SQL,
        [
          token.id,
          token.familyId,
          token.rotation,
          token.tokenHash,
          token.displayId,
          token.clientId,
          token.issuedAt.toISOString(),
          token.expiresAt.toISOString(),
        ],
      );
      return result.rows.length > 0;
    },

    async findRefreshByHash(tokenHash) {
      const result = await client.query(FIND_REFRESH_BY_HASH_SQL, [tokenHash]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : toRefresh(raw);
    },

    async retireRefresh(id, now) {
      const result = await client.query(
        `UPDATE kernel.display_refresh_token
            SET retired_at = $2::timestamptz,
                last_redeemed_at = COALESCE(last_redeemed_at, $2::timestamptz)
          WHERE id = $1 AND retired_at IS NULL AND revoked_at IS NULL
          RETURNING id`,
        [id, now.toISOString()],
      );
      return result.rows.length > 0;
    },

    async unretireRefresh(id) {
      await client.query(
        `UPDATE kernel.display_refresh_token AS t
            SET retired_at = NULL
          WHERE t.id = $1 AND t.revoked_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM kernel.display_refresh_family_revocation AS r
               WHERE r.family_id = t.family_id
            )`,
        [id],
      );
    },

    async revokeFamily(familyId, reason, now) {
      const recorded = await client.query(
        `INSERT INTO kernel.display_refresh_family_revocation (family_id, reason, revoked_at)
         VALUES ($1, $2, $3::timestamptz)
         ON CONFLICT (family_id) DO NOTHING
         RETURNING family_id`,
        [familyId, reason, now.toISOString()],
      );
      await client.query(
        `UPDATE kernel.display_refresh_token
            SET revoked_at = COALESCE(revoked_at, $3::timestamptz),
                revoked_reason = COALESCE(revoked_reason, $2)
          WHERE family_id = $1`,
        [familyId, reason, now.toISOString()],
      );
      return recorded.rows.length > 0;
    },

    async revokeDisplayFamilies(displayId, reason, now) {
      // The display's row first: two rebinds run one after the other, and a
      // family being founded (its insert holds the row through the foreign
      // key) commits before the reads below look for it.
      await client.query("SELECT 1 FROM kernel.display WHERE id = $1 FOR UPDATE", [displayId]);
      // Codes before families: a code this loses to a redemption leaves a family to end.
      await client.query(
        `UPDATE kernel.display_code SET consumed_at = $2::timestamptz
          WHERE bound_display_id = $1 AND consumed_at IS NULL`,
        [displayId, now.toISOString()],
      );
      const recorded = await client.query(
        `INSERT INTO kernel.display_refresh_family_revocation (family_id, reason, revoked_at)
         SELECT DISTINCT family_id, $2, $3::timestamptz
           FROM kernel.display_refresh_token
          WHERE display_id = $1 AND revoked_at IS NULL
         ON CONFLICT (family_id) DO NOTHING
         RETURNING family_id`,
        [displayId, reason, now.toISOString()],
      );
      await client.query(
        `UPDATE kernel.display_refresh_token
            SET revoked_at = $3::timestamptz, revoked_reason = $2
          WHERE display_id = $1 AND revoked_at IS NULL`,
        [displayId, reason, now.toISOString()],
      );
      return recorded.rows.length;
    },
  };
}
