/**
 * The access store: the pending invites and the per-app marks the
 * Authorization page keeps (`0024_access_invites.sql`, the invite's name
 * `0025_access_invite_name.sql`), and the reads the page
 * lists over the people, grants and sign-ins the kernel holds. The only module
 * that reads or writes `kernel.access_invite` and `kernel.access_mark`.
 *
 * - An invite is keyed by app and lower-cased address; a person's address is
 *   compared lower-cased, since the provider's casing is not the admin's.
 * - A subject's label is the person's name, else their address.
 * - A sign-in is an authorization code, or a refresh token, issued for the
 *   person. The row's `resource` is the audience the token was for; which app
 *   that is, is the caller's mapping (`identity/resources.ts`), never a guess
 *   in SQL.
 */

import type { SqlClient } from "../../db-client.js";
import { KERNEL_ADMIN_ROLE, KERNEL_APP, KERNEL_SCOPES } from "../../identity/scopes.js";
import { toDate, toOptionalDate, toOptionalString } from "../columns.js";

export interface AccessInviteRow {
  id: string;
  appName: string;
  email: string;
  roleName: string;
  invitedBy: string;
  invitedAt: Date;
  /** The name the people directory gave for the address; absent for a typed address. */
  displayName?: string | undefined;
}

export interface AccessInviteListRow extends AccessInviteRow {
  invitedByLabel: string | undefined;
}

/** One person the kernel holds. */
export interface AccessPersonRow {
  subject: string;
  email: string;
  displayName: string | undefined;
  firstSeenAt: Date;
  lastSeenAt: Date;
  kernelAdmin: boolean;
}

/** One live person grant on an app, the kernel included. */
export interface AccessGrantRow {
  subject: string;
  appName: string;
  appId: string;
  roleName: string;
  roleId: string;
  grantedBy: string;
  grantedByLabel: string | undefined;
  grantedAt: Date;
}

/** One person's mark on one app: who removed them, and when their sign-in was dismissed. */
export interface AccessMarkRow {
  subject: string;
  appName: string;
  removedBy: string | undefined;
  removedByLabel: string | undefined;
  removedAt: Date | undefined;
  dismissedAt: Date | undefined;
}

/** One sign-in: the person, the audience the token was for, and when it was issued. */
export interface AccessSignInRow {
  subject: string;
  resource: string;
  at: Date;
}

export interface AccessStore {
  /**
   * Makes the invite, or renews the one already held for the address; its id
   * is kept, and so is its name when the renewal names none.
   */
  upsertInvite(invite: Omit<AccessInviteRow, "id"> & { newId: string }): Promise<{ row: AccessInviteRow; created: boolean }>;
  /** Removes and returns the invite, if one was held. */
  takeInvite(appName: string, email: string): Promise<AccessInviteRow | undefined>;
  /** Removes the person's invite to the app, whatever its role, if one was held. */
  takeInviteForSubject(appName: string, subject: string): Promise<void>;
  /** The invites held for an address, on every app. */
  invitesForEmail(email: string): Promise<AccessInviteRow[]>;
  /** Every pending invite, newest first. */
  listInvites(): Promise<AccessInviteListRow[]>;
  /**
   * Locks the person's row `FOR UPDATE` for the unit's transaction and returns
   * their address; `undefined` when the kernel holds no such person. What
   * waits on it until commit: a role granted them and a refresh token issued
   * them (the foreign keys from `user_app_role` and `refresh_token` take
   * `FOR KEY SHARE` on this row), and an invite to their address
   * (`lockAddress`). An invite holds no key to the person, so only its own
   * lock serialises it.
   */
  lockPerson(subject: string): Promise<{ email: string } | undefined>;
  /**
   * Locks every person the kernel holds at this lower-cased address as
   * `lockPerson` does, for the unit's transaction, so an invite made for it
   * waits behind a removal of that person and reads after it commits.
   * Exclusive, since a unit may go on to lock the person: two that shared the
   * row would each wait for the other to let go. In subject order, so two
   * units locking one address's people never cross.
   */
  lockAddress(email: string): Promise<void>;
  /** The person the kernel holds at this lower-cased address, if any. */
  findPersonByEmail(email: string): Promise<{ subject: string } | undefined>;
  /** Every person the kernel holds, or the one named. */
  listPeople(subject?: string): Promise<AccessPersonRow[]>;
  /** Every live person grant, the kernel app's included, or the one person's; the plane shows its own apps' alone. */
  listGrants(subject?: string): Promise<AccessGrantRow[]>;
  /** Every mark, or the one person's. */
  listMarks(subject?: string): Promise<AccessMarkRow[]>;
  /** The latest sign-in per person and audience. */
  listLatestSignIns(): Promise<AccessSignInRow[]>;
  /** One person's newest sign-ins, at most `limit`; a refresh token's rotation is not one. */
  listSignInsOf(subject: string, limit: number): Promise<AccessSignInRow[]>;
  markRemoved(input: { appName: string; subject: string; removedBy: string; removedAt: Date }): Promise<void>;
  /** `false` when the kernel holds no such person. */
  markDismissed(input: { appName: string; subject: string; dismissedAt: Date }): Promise<boolean>;
  clearMark(appName: string, subject: string): Promise<void>;
  /** Every person holding the kernel administrator role, by subject. */
  kernelAdmins(): Promise<string[]>;
  /** The names the kernel holds for these subjects; a subject with none, or no row, is absent. */
  namesOf(subjects: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /**
   * Who can grant a person access to an app: every person holding a role on
   * the kernel app that carries the grant write scope, by name then address.
   */
  granters(): Promise<AccessGranterRow[]>;
}

/** A person who can grant access, as a page names them. */
export interface AccessGranterRow {
  subject: string;
  email: string;
  displayName: string | undefined;
}

function toInvite(raw: Record<string, unknown>): AccessInviteRow {
  return {
    id: String(raw["id"]),
    appName: String(raw["app_name"]),
    email: String(raw["email"]),
    roleName: String(raw["role_name"]),
    invitedBy: String(raw["invited_by"]),
    invitedAt: toDate(raw["invited_at"]),
    displayName: toOptionalString(raw["display_name"]),
  };
}

function toSignIn(raw: Record<string, unknown>): AccessSignInRow {
  return { subject: String(raw["subject"]), resource: String(raw["resource"]), at: toDate(raw["at"]) };
}

export function createAccessStore(client: SqlClient): AccessStore {
  return {
    async upsertInvite(invite) {
      const result = await client.query(
        `INSERT INTO kernel.access_invite (id, app_name, email, role_name, invited_by, invited_at, display_name)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7)
         ON CONFLICT (app_name, email) DO UPDATE
            SET role_name = EXCLUDED.role_name,
                invited_by = EXCLUDED.invited_by,
                invited_at = EXCLUDED.invited_at,
                display_name = COALESCE(EXCLUDED.display_name, kernel.access_invite.display_name)
         RETURNING id, app_name, email, role_name, invited_by, invited_at, display_name`,
        [
          invite.newId,
          invite.appName,
          invite.email,
          invite.roleName,
          invite.invitedBy,
          invite.invitedAt.toISOString(),
          invite.displayName ?? null,
        ],
      );
      const row = toInvite(result.rows[0] as Record<string, unknown>);
      return { row, created: row.id === invite.newId };
    },

    async takeInvite(appName, email) {
      const result = await client.query(
        `DELETE FROM kernel.access_invite WHERE app_name = $1 AND email = $2 RETURNING id, app_name, email, role_name, invited_by, invited_at, display_name`,
        [appName, email],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toInvite(raw);
    },

    async takeInviteForSubject(appName, subject) {
      await client.query(
        `DELETE FROM kernel.access_invite i
          USING kernel.kernel_user u
          WHERE u.subject = $2 AND i.email = lower(btrim(u.email)) AND i.app_name = $1`,
        [appName, subject],
      );
    },

    async invitesForEmail(email) {
      const result = await client.query(
        `SELECT id, app_name, email, role_name, invited_by, invited_at, display_name FROM kernel.access_invite WHERE email = $1 ORDER BY app_name ASC`,
        [email],
      );
      return result.rows.map(toInvite);
    },

    async listInvites() {
      const result = await client.query(
        `SELECT i.id, i.app_name, i.email, i.role_name, i.invited_by, i.invited_at, i.display_name,
                COALESCE(by_user.display_name, by_user.email) AS invited_by_label
           FROM kernel.access_invite i
           LEFT JOIN kernel.kernel_user by_user ON by_user.subject = i.invited_by
          ORDER BY i.invited_at DESC, i.email ASC, i.app_name ASC`,
      );
      return result.rows.map((raw) => ({ ...toInvite(raw), invitedByLabel: toOptionalString(raw["invited_by_label"]) }));
    },

    async findPersonByEmail(email) {
      const result = await client.query(
        `SELECT subject FROM kernel.kernel_user WHERE lower(btrim(email)) = $1 ORDER BY last_seen_at DESC, subject ASC LIMIT 1`,
        [email],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : { subject: String(raw["subject"]) };
    },

    async lockPerson(subject) {
      const result = await client.query(`SELECT email FROM kernel.kernel_user WHERE subject = $1 FOR UPDATE`, [subject]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : { email: String(raw["email"]) };
    },

    async lockAddress(email) {
      await client.query(`SELECT 1 FROM kernel.kernel_user WHERE lower(btrim(email)) = $1 ORDER BY subject FOR UPDATE`, [email]);
    },

    async listPeople(subject) {
      const result = await client.query(
        `SELECT u.subject, u.email, u.display_name, u.first_seen_at, u.last_seen_at,
                EXISTS (
                  SELECT 1
                    FROM kernel.user_app_role ka
                    JOIN kernel.app kapp ON kapp.id = ka.app_id
                    JOIN kernel.role kr ON kr.id = ka.role_id
                   WHERE ka.user_subject = u.subject AND kapp.name = $1 AND kr.name = $2
                ) AS kernel_admin
           FROM kernel.kernel_user u
          WHERE $3::text IS NULL OR u.subject = $3
          ORDER BY lower(COALESCE(u.display_name, u.email)) ASC, u.subject ASC`,
        [KERNEL_APP, KERNEL_ADMIN_ROLE, subject ?? null],
      );
      return result.rows.map((raw) => ({
        subject: String(raw["subject"]),
        email: String(raw["email"]),
        displayName: toOptionalString(raw["display_name"]),
        firstSeenAt: toDate(raw["first_seen_at"]),
        lastSeenAt: toDate(raw["last_seen_at"]),
        kernelAdmin: raw["kernel_admin"] === true || raw["kernel_admin"] === "true",
      }));
    },

    async listGrants(subject) {
      // A triple granted by two administrators is two rows; the first grant names it.
      const result = await client.query(
        `SELECT DISTINCT ON (g.user_subject, g.app_id, g.role_id)
                g.user_subject, a.name AS app_name, g.app_id, r.name AS role_name, g.role_id,
                g.granted_by, g.granted_at,
                COALESCE(by_user.display_name, by_user.email) AS granted_by_label
           FROM kernel.user_app_role g
           JOIN kernel.app a ON a.id = g.app_id
           JOIN kernel.role r ON r.id = g.role_id
           LEFT JOIN kernel.kernel_user by_user ON by_user.subject = g.granted_by
          WHERE $1::text IS NULL OR g.user_subject = $1
          ORDER BY g.user_subject ASC, g.app_id ASC, g.role_id ASC, g.granted_at ASC`,
        [subject ?? null],
      );
      return result.rows.map((raw) => ({
        subject: String(raw["user_subject"]),
        appName: String(raw["app_name"]),
        appId: String(raw["app_id"]),
        roleName: String(raw["role_name"]),
        roleId: String(raw["role_id"]),
        grantedBy: String(raw["granted_by"]),
        grantedByLabel: toOptionalString(raw["granted_by_label"]),
        grantedAt: toDate(raw["granted_at"]),
      }));
    },

    async listMarks(subject) {
      const result = await client.query(
        `SELECT m.subject, m.app_name, m.removed_by, m.removed_at, m.dismissed_at,
                COALESCE(by_user.display_name, by_user.email) AS removed_by_label
           FROM kernel.access_mark m
           LEFT JOIN kernel.kernel_user by_user ON by_user.subject = m.removed_by
          WHERE $1::text IS NULL OR m.subject = $1`,
        [subject ?? null],
      );
      return result.rows.map((raw) => ({
        subject: String(raw["subject"]),
        appName: String(raw["app_name"]),
        removedBy: toOptionalString(raw["removed_by"]),
        removedByLabel: toOptionalString(raw["removed_by_label"]),
        removedAt: toOptionalDate(raw["removed_at"]),
        dismissedAt: toOptionalDate(raw["dismissed_at"]),
      }));
    },

    async listLatestSignIns() {
      const result = await client.query(
        `SELECT subject, resource, max(at) AS at
           FROM (
                 SELECT subject, resource, issued_at AS at FROM kernel.authorization_code
                 UNION ALL
                 SELECT subject, resource, issued_at AS at FROM kernel.refresh_token
           ) s
          GROUP BY subject, resource`,
      );
      return result.rows.map(toSignIn);
    },

    async listSignInsOf(subject, limit) {
      const result = await client.query(
        `SELECT subject, resource, at
           FROM (
                 SELECT subject, resource, issued_at AS at FROM kernel.authorization_code WHERE subject = $1
                 UNION ALL
                 SELECT subject, resource, issued_at AS at FROM kernel.refresh_token
                  WHERE subject = $1 AND rotated_from IS NULL
           ) s
          ORDER BY at DESC
          LIMIT $2`,
        [subject, limit],
      );
      return result.rows.map(toSignIn);
    },

    async markRemoved(input) {
      await client.query(
        `INSERT INTO kernel.access_mark (app_name, subject, removed_by, removed_at, dismissed_at)
         VALUES ($1, $2, $3, $4::timestamptz, NULL)
         ON CONFLICT (subject, app_name) DO UPDATE
            SET removed_by = EXCLUDED.removed_by, removed_at = EXCLUDED.removed_at, dismissed_at = NULL`,
        [input.appName, input.subject, input.removedBy, input.removedAt.toISOString()],
      );
    },

    async markDismissed(input) {
      const result = await client.query(
        `INSERT INTO kernel.access_mark (app_name, subject, dismissed_at)
         SELECT $1, u.subject, $3::timestamptz FROM kernel.kernel_user u WHERE u.subject = $2
         ON CONFLICT (subject, app_name) DO UPDATE SET dismissed_at = EXCLUDED.dismissed_at
         RETURNING subject`,
        [input.appName, input.subject, input.dismissedAt.toISOString()],
      );
      return result.rows.length > 0;
    },

    async clearMark(appName, subject) {
      await client.query(`DELETE FROM kernel.access_mark WHERE app_name = $1 AND subject = $2`, [appName, subject]);
    },

    async kernelAdmins() {
      const result = await client.query(
        `SELECT DISTINCT g.user_subject
           FROM kernel.user_app_role g
           JOIN kernel.app a ON a.id = g.app_id
           JOIN kernel.role r ON r.id = g.role_id
           JOIN kernel.kernel_user u ON u.subject = g.user_subject
          WHERE a.name = $1 AND r.name = $2
          ORDER BY g.user_subject ASC`,
        [KERNEL_APP, KERNEL_ADMIN_ROLE],
      );
      return result.rows.map((raw) => String(raw["user_subject"]));
    },

    async namesOf(subjects) {
      const found = new Map<string, string>();
      if (subjects.length === 0) return found;
      const result = await client.query(
        `SELECT subject, display_name FROM kernel.kernel_user
          WHERE subject = ANY($1::text[]) AND display_name IS NOT NULL AND display_name <> ''`,
        [[...subjects]],
      );
      for (const raw of result.rows) found.set(String(raw["subject"]), String(raw["display_name"]));
      return found;
    },

    async granters() {
      const result = await client.query(
        `SELECT DISTINCT u.subject, u.email, u.display_name
           FROM kernel.user_app_role g
           JOIN kernel.app a ON a.id = g.app_id
           JOIN kernel.role r ON r.id = g.role_id
           JOIN kernel.kernel_user u ON u.subject = g.user_subject
          WHERE a.name = $1 AND $2 = ANY(r.default_scopes)
          ORDER BY u.display_name ASC NULLS LAST, u.email ASC`,
        [KERNEL_APP, KERNEL_SCOPES.GRANT_WRITE],
      );
      return result.rows.map((raw) => ({
        subject: String(raw["subject"]),
        email: String(raw["email"]),
        displayName: toOptionalString(raw["display_name"]),
      }));
    },
  };
}
