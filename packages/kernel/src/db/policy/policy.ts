/**
 * The SQL store for the kernel's spend policy.
 *
 * Mutations lock the head row `FOR UPDATE` until commit, serializing writers
 * for the compare-and-set; reads take it `FOR SHARE` for a consistent snapshot.
 * A CAS mismatch is a returned outcome, not an exception. The bound read
 * filters by live grant in SQL; grant state filters the sync, never authority.
 * Amounts are numeric text end to end. `recordReceipt` is monotonic in one
 * statement.
 *
 * SECURITY: nothing here logs; rows are identifiers and amounts (`SEC-05`).
 */

import type { SqlClient } from "../../db-client.js";
import { toOptionalString } from "../columns.js";

/** One platform default row, `amount` as numeric text. */
export interface SpendPolicyDefaultRow {
  bucket: string;
  currency: string;
  amount: string;
  revision: number;
}

/** One per-user override row, `amount` as numeric text. */
export interface SpendPolicyOverrideRow {
  subject: string;
  bucket: string;
  currency: string;
  amount: string;
  revision: number;
}

/** Overrides are all of them for the admin read, live-granted subjects' only for the bound read. */
export interface SpendPolicySnapshot {
  revision: number;
  defaults: SpendPolicyDefaultRow[];
  overrides: SpendPolicyOverrideRow[];
}

/** The trusted service→app association one service principal holds. */
export interface ServiceAppBinding {
  serviceId: string;
  appName: string;
}

/** One eligible app's persisted-sync state. */
export interface SyncState {
  appName: string;
  persistedRevision: number;
  persistedAt: string | undefined;
}

/** A user a live grant authorizes to at least one eligible app, with display fields for the admin page. */
export interface EligibleUser {
  subject: string;
  email: string;
  displayName: string | undefined;
  /** The eligible apps a live grant authorizes the user to, sorted. */
  apps: string[];
}

/** A write's outcome: the new revision, or the revision that blocked a CAS. */
export type PolicyWriteOutcome =
  | { outcome: "written"; revision: number }
  | { outcome: "revision_mismatch"; revision: number };

/** A clear/erase outcome: the revision after the delete and what it removed. */
export interface PolicyDeleteOutcome {
  revision: number;
  deleted: number;
}

/** A receipt's outcome, once the caller's association has been resolved. */
export type ReceiptOutcome = "recorded" | "replayed" | "future";

export interface WriteDefaultInput {
  bucket: string;
  amount: string;
  updatedBy: string;
  expectedRevision?: number | undefined;
  now: Date;
}

export interface WriteOverrideInput {
  subject: string;
  bucket: string;
  amount: string;
  updatedBy: string;
  expectedRevision?: number | undefined;
  now: Date;
}

export interface ClearOverrideInput {
  subject: string;
  bucket: string;
  expectedRevision?: number | undefined;
  now: Date;
}

export interface SpendPolicyStore {
  /** Every default, override and the revision, under a shared lock on the head. */
  snapshot(): Promise<SpendPolicySnapshot>;
  /** The same snapshot, overrides bounded to a live grant on `appName`. */
  snapshotForApp(appName: string): Promise<SpendPolicySnapshot>;
  /**
   * Every subject a live grant authorizes to `appName`, sorted, so the app can
   * tell "no override" from "no longer authorized".
   */
  authorizedSubjectsForApp(appName: string): Promise<string[]>;
  /** Every user a live grant authorizes to any of `eligibleApps`, ordered by subject. */
  eligibleUsers(eligibleApps: readonly string[]): Promise<EligibleUser[]>;
  /** The service→app association, or `undefined` when the service is unbound. */
  bindingForService(serviceId: string): Promise<ServiceAppBinding | undefined>;
  /** Every live (not revoked) service principal bound to `appName`, by id. */
  liveServicesBoundTo(appName: string): Promise<string[]>;
  /** Establish (or re-point) a service's association. Server-owned. */
  bindService(input: { serviceId: string; appName: string; createdBy: string; now: Date }): Promise<ServiceAppBinding>;
  /** One eligible app's persisted-sync state, or `undefined` before its first receipt. */
  syncState(appName: string): Promise<SyncState | undefined>;
  /** Every eligible app's persisted-sync state, ordered by name. */
  syncStates(): Promise<SyncState[]>;
  /** Record the revision an app confirmed it PERSISTED. Monotonic. */
  recordReceipt(input: { appName: string; revision: number; now: Date }): Promise<ReceiptOutcome>;
  /** Whether the kernel holds this user subject (for the erasure path's 404). */
  userExists(subject: string): Promise<boolean>;
  /** Whether a live (not revoked) service principal carries this id. */
  servicePrincipalActive(serviceId: string): Promise<boolean>;
  writeDefault(input: WriteDefaultInput): Promise<PolicyWriteOutcome>;
  writeOverride(input: WriteOverrideInput): Promise<PolicyWriteOutcome>;
  clearOverride(input: ClearOverrideInput): Promise<PolicyWriteOutcome>;
  /** Remove every authoritative override for one subject (the erasure path). */
  eraseSubject(input: { subject: string; expectedRevision?: number | undefined; now: Date }): Promise<PolicyWriteOutcome & { deleted: number }>;
}

function toNumber(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error("a policy revision read back was not a number");
  return parsed;
}

/** A `timestamptz` as an ISO-8601 UTC instant, whichever shape the driver returned. */
function toOptionalInstant(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const instant = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(instant.getTime()) ? String(value) : instant.toISOString();
}

function toDefault(raw: Record<string, unknown>): SpendPolicyDefaultRow {
  return {
    bucket: String(raw["bucket"]),
    currency: String(raw["currency"]),
    amount: String(raw["amount"]),
    revision: toNumber(raw["revision"]),
  };
}

function toOverride(raw: Record<string, unknown>): SpendPolicyOverrideRow {
  return {
    subject: String(raw["subject"]),
    bucket: String(raw["bucket"]),
    currency: String(raw["currency"]),
    amount: String(raw["amount"]),
    revision: toNumber(raw["revision"]),
  };
}

export function createSpendPolicyStore(client: SqlClient): SpendPolicyStore {
  /** The head revision under an exclusive lock, held to commit for a mutation. */
  async function lockHead(): Promise<number> {
    const result = await client.query(
      `SELECT revision FROM kernel.spend_policy_head WHERE id = 'policy' FOR UPDATE`,
    );
    const raw = result.rows[0];
    // Under `lockHead` the revision cannot move; no row means a caller skipped the lock.
    if (raw === undefined) throw new Error("the spend policy head moved from the revision its lock read");
    return toNumber(raw["revision"]);
  }

  /** The head revision under a shared lock, so a snapshot is one consistent state. */
  async function shareHead(): Promise<number> {
    const result = await client.query(
      `SELECT revision FROM kernel.spend_policy_head WHERE id = 'policy' FOR SHARE`,
    );
    const raw = result.rows[0];
    // Under the shared lock the revision cannot move; no row means the head is missing.
    if (raw === undefined) throw new Error("the spend policy head moved from the revision its lock read");
    return toNumber(raw["revision"]);
  }

  /** The compare-and-set: only the locked revision moves the head. */
  async function bumpHead(now: Date, from: number): Promise<number> {
    const result = await client.query(
      `UPDATE kernel.spend_policy_head SET revision = revision + 1, updated_at = $1::timestamptz
        WHERE id = 'policy' AND revision = $2 RETURNING revision`,
      [now.toISOString(), from],
    );
    const raw = result.rows[0];
    // Under `lockHead` the revision cannot move; no row means a caller skipped the lock.
    if (raw === undefined) throw new Error("the spend policy head moved from the revision its lock read");
    return toNumber(raw["revision"]);
  }

  async function readDefaults(): Promise<SpendPolicyDefaultRow[]> {
    const result = await client.query(
      `SELECT bucket, currency, amount::text AS amount, revision
         FROM kernel.spend_policy_default ORDER BY bucket ASC`,
    );
    return result.rows.map(toDefault);
  }

  async function readOverrides(appName?: string): Promise<SpendPolicyOverrideRow[]> {
    if (appName === undefined) {
      const result = await client.query(
        `SELECT subject, bucket, currency, amount::text AS amount, revision
           FROM kernel.spend_policy_override ORDER BY subject ASC, bucket ASC`,
      );
      return result.rows.map(toOverride);
    }
      // Live-grant filter: a revoked subject drops out, and the app's next sync purges it.
    const result = await client.query(
      `SELECT o.subject, o.bucket, o.currency, o.amount::text AS amount, o.revision
         FROM kernel.spend_policy_override o
        WHERE EXISTS (
          SELECT 1
            FROM kernel.user_app_role uar
            JOIN kernel.app a ON a.id = uar.app_id
           WHERE uar.user_subject = o.subject AND a.name = $1
        )
        ORDER BY o.subject ASC, o.bucket ASC`,
      [appName],
    );
    return result.rows.map(toOverride);
  }

  /** The precondition: `undefined`/`null` means no check; a number must match. */
  function mismatch(expected: number | undefined, current: number): boolean {
    return expected !== undefined && expected !== current;
  }

  return {
    async snapshot(): Promise<SpendPolicySnapshot> {
      const revision = await shareHead();
      return { revision, defaults: await readDefaults(), overrides: await readOverrides() };
    },

    async snapshotForApp(appName: string): Promise<SpendPolicySnapshot> {
      const revision = await shareHead();
      return {
        revision,
        defaults: await readDefaults(),
        overrides: await readOverrides(appName),
      };
    },

    async authorizedSubjectsForApp(appName: string): Promise<string[]> {
      const result = await client.query(
        `SELECT DISTINCT uar.user_subject
           FROM kernel.user_app_role uar
           JOIN kernel.app a ON a.id = uar.app_id
          WHERE a.name = $1
          ORDER BY uar.user_subject ASC`,
        [appName],
      );
      return result.rows.map((row) => String(row["user_subject"]));
    },

    async eligibleUsers(eligibleApps: readonly string[]): Promise<EligibleUser[]> {
      const result = await client.query(
        `SELECT u.subject, u.email, u.display_name,
                array_agg(DISTINCT a.name ORDER BY a.name) AS apps
           FROM kernel.kernel_user u
           JOIN kernel.user_app_role uar ON uar.user_subject = u.subject
           JOIN kernel.app a ON a.id = uar.app_id
          WHERE a.name = ANY($1::text[])
          GROUP BY u.subject, u.email, u.display_name
          ORDER BY u.subject ASC`,
        [[...eligibleApps]],
      );
      return result.rows.map((raw) => ({
        subject: String(raw["subject"]),
        email: String(raw["email"]),
        displayName: toOptionalString(raw["display_name"]),
        apps: Array.isArray(raw["apps"]) ? (raw["apps"] as unknown[]).map(String) : [],
      }));
    },

    async bindingForService(serviceId: string): Promise<ServiceAppBinding | undefined> {
      const result = await client.query(
        `SELECT service_id, app_name FROM kernel.service_app_binding WHERE service_id = $1`,
        [serviceId],
      );
      const raw = result.rows[0];
      return raw === undefined
        ? undefined
        : { serviceId: String(raw["service_id"]), appName: String(raw["app_name"]) };
    },

    async liveServicesBoundTo(appName: string): Promise<string[]> {
      const result = await client.query(
        `SELECT b.service_id
           FROM kernel.service_app_binding b
           JOIN kernel.service_principal p ON p.id = b.service_id
          WHERE b.app_name = $1 AND p.revoked_at IS NULL
          ORDER BY b.service_id`,
        [appName],
      );
      return result.rows.map((raw) => String(raw["service_id"]));
    },

    async bindService(input): Promise<ServiceAppBinding> {
      const result = await client.query(
        `INSERT INTO kernel.service_app_binding (service_id, app_name, created_at, created_by)
         VALUES ($1, $2, $3::timestamptz, $4)
         ON CONFLICT (service_id) DO UPDATE
           SET app_name = EXCLUDED.app_name,
               created_at = EXCLUDED.created_at,
               created_by = EXCLUDED.created_by
         RETURNING service_id, app_name`,
        [input.serviceId, input.appName, input.now.toISOString(), input.createdBy],
      );
      const raw = result.rows[0]!;
      return { serviceId: String(raw["service_id"]), appName: String(raw["app_name"]) };
    },

    async syncState(appName: string): Promise<SyncState | undefined> {
      const result = await client.query(
        `SELECT app_name, persisted_revision, persisted_at
           FROM kernel.spend_policy_sync WHERE app_name = $1`,
        [appName],
      );
      const raw = result.rows[0];
      if (raw === undefined) return undefined;
      return {
        appName: String(raw["app_name"]),
        persistedRevision: toNumber(raw["persisted_revision"]),
        persistedAt: toOptionalInstant(raw["persisted_at"]),
      };
    },

    async syncStates(): Promise<SyncState[]> {
      const result = await client.query(
        `SELECT app_name, persisted_revision, persisted_at
           FROM kernel.spend_policy_sync ORDER BY app_name ASC`,
      );
      return result.rows.map((raw) => ({
        appName: String(raw["app_name"]),
        persistedRevision: toNumber(raw["persisted_revision"]),
        persistedAt: toOptionalInstant(raw["persisted_at"]),
      }));
    },

    async recordReceipt(input): Promise<ReceiptOutcome> {
      const head = await shareHead();
      // A revision ahead of the head names a policy state that does not exist:
      // a fabricated or replayed-forward receipt is refused rather than stored.
      if (input.revision > head) return "future";
      const result = await client.query(
        `INSERT INTO kernel.spend_policy_sync (app_name, persisted_revision, persisted_at, updated_at)
         VALUES ($1, $2, $3::timestamptz, $3::timestamptz)
         ON CONFLICT (app_name) DO UPDATE
           SET persisted_revision = EXCLUDED.persisted_revision,
               persisted_at = EXCLUDED.persisted_at,
               updated_at = EXCLUDED.updated_at
         WHERE kernel.spend_policy_sync.persisted_revision < EXCLUDED.persisted_revision
         RETURNING persisted_revision`,
        [input.appName, input.revision, input.now.toISOString()],
      );
      // `0` rows means the stored revision is not less than the reported one —
      // a replay (equal) or a stale confirmation (older). Monotonic from here.
      return result.rows.length > 0 ? "recorded" : "replayed";
    },

    async userExists(subject: string): Promise<boolean> {
      const result = await client.query(
        `SELECT 1 FROM kernel.kernel_user WHERE subject = $1`,
        [subject],
      );
      return result.rows.length > 0;
    },

    async servicePrincipalActive(serviceId: string): Promise<boolean> {
      const result = await client.query(
        `SELECT 1 FROM kernel.service_principal WHERE id = $1 AND revoked_at IS NULL`,
        [serviceId],
      );
      return result.rows.length > 0;
    },

    async writeDefault(input): Promise<PolicyWriteOutcome> {
      const current = await lockHead();
      if (mismatch(input.expectedRevision, current)) {
        return { outcome: "revision_mismatch", revision: current };
      }
      const revision = await bumpHead(input.now, current);
      await client.query(
        `INSERT INTO kernel.spend_policy_default (bucket, currency, amount, revision, updated_at, updated_by)
         VALUES ($1, 'USD', $2::numeric, $3, $4::timestamptz, $5)
         ON CONFLICT (bucket) DO UPDATE
           SET currency = EXCLUDED.currency,
               amount = EXCLUDED.amount,
               revision = EXCLUDED.revision,
               updated_at = EXCLUDED.updated_at,
               updated_by = EXCLUDED.updated_by`,
        [input.bucket, input.amount, revision, input.now.toISOString(), input.updatedBy],
      );
      return { outcome: "written", revision };
    },

    async writeOverride(input): Promise<PolicyWriteOutcome> {
      const current = await lockHead();
      if (mismatch(input.expectedRevision, current)) {
        return { outcome: "revision_mismatch", revision: current };
      }
      const revision = await bumpHead(input.now, current);
      await client.query(
        `INSERT INTO kernel.spend_policy_override (subject, bucket, currency, amount, revision, updated_at, updated_by)
         VALUES ($1, $2, 'USD', $3::numeric, $4, $5::timestamptz, $6)
         ON CONFLICT (subject, bucket) DO UPDATE
           SET currency = EXCLUDED.currency,
               amount = EXCLUDED.amount,
               revision = EXCLUDED.revision,
               updated_at = EXCLUDED.updated_at,
               updated_by = EXCLUDED.updated_by`,
        [input.subject, input.bucket, input.amount, revision, input.now.toISOString(), input.updatedBy],
      );
      return { outcome: "written", revision };
    },

    async clearOverride(input): Promise<PolicyWriteOutcome> {
      const current = await lockHead();
      if (mismatch(input.expectedRevision, current)) {
        return { outcome: "revision_mismatch", revision: current };
      }
      const removed = await client.query(
        `DELETE FROM kernel.spend_policy_override WHERE subject = $1 AND bucket = $2 RETURNING subject`,
        [input.subject, input.bucket],
      );
      // Clearing an absent override is a no-op and does not move the revision.
      if (removed.rows.length === 0) return { outcome: "written", revision: current };
      const revision = await bumpHead(input.now, current);
      return { outcome: "written", revision };
    },

    async eraseSubject(input): Promise<PolicyWriteOutcome & { deleted: number }> {
      const current = await lockHead();
      if (mismatch(input.expectedRevision, current)) {
        return { outcome: "revision_mismatch", revision: current, deleted: 0 };
      }
      const removed = await client.query(
        `DELETE FROM kernel.spend_policy_override WHERE subject = $1 RETURNING subject`,
        [input.subject],
      );
      const deleted = removed.rows.length;
      if (deleted === 0) return { outcome: "written", revision: current, deleted: 0 };
      const revision = await bumpHead(input.now, current);
      return { outcome: "written", revision, deleted };
    },
  };
}
