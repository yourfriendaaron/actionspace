/**
 * The notifications domain (`NTF-03`, `NTF-06`, `NTF-08`, `NTF-09`): its
 * migration template, the staging call every domain makes on its own unit,
 * the preference and status reads the domain's capabilities run, a subject's
 * erasure, and the batched prune.
 *
 * `renderNotificationsMigration` renders the schema for the app's migrations
 * directory, where it is committed as a numbered file and applied by the
 * runner (`DATA-03`); this package's own migrations never create it, so an
 * app that stages no notification carries no notifications schema.
 *
 * `createPgNotificationStaging` is the `NotificationStagingPort` over
 * PostgreSQL: it reports the staging (`recordNotificationStaged`), parses the
 * parameters against the kind, and inserts one row on the handler's unit with
 * `ON CONFLICT DO NOTHING`, so the row commits or rolls back with the
 * business write and a repeat key stages nothing new. The statement names no
 * conflict target: a target needs `SELECT` on its columns, and the one unique
 * index a staged row can meet is (`kind`, `idempotency_key`), the identity
 * key being generated. It runs as the staging
 * domain's runtime role, which holds `INSERT` on the staging columns alone
 * (`notificationTableGrants`): it reads no row, its own included. No provider
 * is called here; the drain delivers.
 *
 * The preference and status reads and the erasure run as the notifications
 * domain's runtime role. The preference calls take the caller's
 * `acting_for` and name no other subject, so a user reads and sets only their
 * own rows (`NTF-06`, `IDN-08`). The status read returns a subject record's
 * notifications without their parameters or origin, which only the drain
 * reads. The prune runs as the prune role on a connection outside a
 * transaction, in bounded batches (`ARCH-21`).
 */

import { fileURLToPath } from "node:url";
import {
  NOTIFICATION_KIND_NAME_PATTERN,
  notificationExpiresAt,
  recordNotificationStaged,
} from "@yourfriendaaron/capability";
import type {
  NotificationStagingPort,
  Principal,
  StagedNotification,
  UnitHandle,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { pruneBatchSql, pruneInBatches } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { storedJson } from "./stored-json.js";
import { clockOf } from "./types.js";
import type { Queryable } from "./types.js";

export const NOTIFICATIONS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/notifications.sql", import.meta.url),
);

export const NOTIFICATIONS_ENVELOPE_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/notifications-envelope.sql", import.meta.url),
);

/** The notifications domain's two tables, schema-qualified. */
export interface NotificationsTables {
  /** One row per staged notification. */
  notifications: string;
  /** One row per (user, kind) a user set: the user table (`IDN-08`). */
  preferences: string;
}

/** The table names the rendered migration creates in `schema`. */
export function notificationsTables(schema = "notifications"): NotificationsTables {
  const name = assertIdentifier(schema, "notifications schema");
  return { notifications: `${name}.notifications`, preferences: `${name}.preferences` };
}

/** The table names the rendered migration creates in the default `notifications` schema. */
export const NOTIFICATIONS_TABLES: Readonly<NotificationsTables> = Object.freeze(notificationsTables());

/** `NTF-08`. Every status a row holds; a row is staged `pending`. */
export const NOTIFICATION_STATUSES = [
  "pending",
  "sent",
  "indeterminate",
  "quarantined",
  "suppressed",
  "undeliverable",
  "expired",
  "failed",
  "held",
] as const;

export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

/**
 * `NTF-09`. The final outcomes: a row holding one carries `outcome_at` and is
 * pruned once the retention passes. A `quarantined` row waits for an
 * operator and an `indeterminate` one for its retry, so neither is final.
 */
export const NOTIFICATION_FINAL_STATUSES: readonly NotificationStatus[] = Object.freeze([
  "sent",
  "suppressed",
  "undeliverable",
  "expired",
  "failed",
]);

/** `NTF-09`. Days a row is kept after its final outcome. */
export const NOTIFICATION_RETENTION_DAYS = 30;

export interface NotificationsMigrationOptions {
  /** The notifications domain's schema. Default `"notifications"`; a lowercase identifier. */
  schema?: string;
}

function renderTemplateIn(path: string, label: string, options: NotificationsMigrationOptions): string {
  return renderTemplate(path, { SCHEMA: assertIdentifier(options.schema ?? "notifications", "notifications schema") }, label);
}

export const NOTIFICATION_PREFERENCES_POLICY_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/notifications-preferences-policy.sql", import.meta.url),
);

export interface NotificationPreferencesPolicyOptions extends NotificationsMigrationOptions {
  /** As `createPgVisibilitySession` was given them. Default `app.effective_sub` and `app.visibility_bypass`. */
  subjectSetting?: string;
  bypassSetting?: string;
}

/** A custom setting name: `prefix.name`, lowercase. */
const SETTING = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function setting(value: string | undefined, fallback: string): string {
  const name = value ?? fallback;
  if (!SETTING.test(name)) throw new Error(`runtime-pg: "${name}" is not a custom setting name (prefix.name).`);
  return name;
}

/**
 * `NTF-06`, `DATA-21`. The preferences' row-level policy, keyed by the
 * caller's subject: the statements `renderNotificationsMigration` ends with,
 * and the upgrade an app whose committed notifications migration predates
 * them commits as its next migration, in the same schema.
 */
export function renderNotificationPreferencesPolicyMigration(options: NotificationPreferencesPolicyOptions = {}): string {
  return renderTemplate(
    NOTIFICATION_PREFERENCES_POLICY_TEMPLATE,
    {
      SCHEMA: assertIdentifier(options.schema ?? "notifications", "notifications schema"),
      SUBJECT_SETTING: setting(options.subjectSetting, "app.effective_sub"),
      BYPASS_SETTING: setting(options.bypassSetting, "app.visibility_bypass"),
    },
    "notification preferences policy",
  );
}

/** The SQL of one migration file, statements separated by the runner's breakpoints: the tables, then the preferences' policy. */
export function renderNotificationsMigration(options: NotificationPreferencesPolicyOptions = {}): string {
  const tables = renderTemplateIn(NOTIFICATIONS_MIGRATION_TEMPLATE, "notifications", options);
  return `${tables.trimEnd()}\n--> statement-breakpoint\n${renderNotificationPreferencesPolicyMigration(options)}`;
}

/**
 * `NTF-08b`. The upgrade an app whose committed notifications migration
 * predates the agent-staged notification commits as its next migration, in
 * the same schema: it adds `envelope_id` and `agent_sub`, the `held` status
 * and held rows in the drain's owed index, so the table matches what
 * `renderNotificationsMigration` renders. The staging INSERT grant
 * `notificationTableGrants` renders names both columns; the app pastes it
 * into `role-split.sql` again.
 */
export function renderNotificationsEnvelopeMigration(options: NotificationsMigrationOptions = {}): string {
  return renderTemplateIn(NOTIFICATIONS_ENVELOPE_MIGRATION_TEMPLATE, "notifications-envelope", options);
}

export interface PgNotificationsConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `NOTIFICATIONS_TABLES`; `notificationsTables(schema)` for another schema. */
  tables?: NotificationsTables;
  /** Stamps `staged_at`, from which `expires_at` follows. */
  now?: () => Date;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`runtime-pg: a notification's ${what} must be a non-empty string.`);
  }
  return value;
}

function kindName(value: unknown): string {
  if (typeof value !== "string" || !NOTIFICATION_KIND_NAME_PATTERN.test(value)) {
    throw new Error(`runtime-pg: "${String(value)}" is not a notification kind name, <domain>.<event> (NTF-02).`);
  }
  return value;
}

/**
 * `NTF-03`. Writes one row on the handler's unit. Throws before the insert
 * on a kind the running capability does not list (the pipeline then refuses
 * the run), on parameters the kind refuses, and on an empty recipient,
 * record or key: each is a defect in the handler, never the caller's input.
 */
export function createPgNotificationStaging(config: PgNotificationsConfig): NotificationStagingPort {
  const table = assertTableName((config.tables ?? NOTIFICATIONS_TABLES).notifications, "tables.notifications");
  const clock = clockOf(config);
  return {
    async stage(tx: UnitHandle, notification: StagedNotification): Promise<void> {
      const origin = recordNotificationStaged(tx, notification.kind);
      const kind = kindName(notification.kind.name);
      const parsed = notification.kind.parameters.safeParse(notification.parameters);
      if (!parsed.success) {
        // The parameters are never in the message: they leave only in the email (`NTF-10`).
        throw new Error(`runtime-pg: the parameters staged for notification kind ${kind} do not match the kind (NTF-02).`);
      }
      const stagedAt = clock();
      // `NTF-08b`: a row an agent invocation staged carries its envelope, which the drain checks before sending.
      const envelope = origin.envelope_id === undefined ? undefined : text(origin.envelope_id, "envelope_id");
      await config.handleOf(tx).query(
        `INSERT INTO ${table}
                (recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id,
                 record_type, record_id, parameters, idempotency_key, staged_at, expires_at, envelope_id, agent_sub)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::timestamptz, $12::timestamptz, $13, $14)
         ON CONFLICT DO NOTHING`,
        [
          text(notification.recipient_sub, "recipient_sub"),
          kind,
          origin.capability,
          origin.origin_sub,
          origin.principal_sub,
          origin.correlation_id,
          text(notification.record?.type, "record type"),
          text(notification.record?.id, "record id"),
          storedJson(parsed.data ?? null),
          text(notification.idempotency_key, "idempotency_key"),
          stagedAt,
          notificationExpiresAt(notification.kind, stagedAt),
          envelope ?? null,
          envelope === undefined || origin.agent_sub === undefined ? null : text(origin.agent_sub, "agent_sub"),
        ],
      );
    },
  };
}

/** Who the preference calls act for: the invocation's `acting_for`, never an input. */
export interface PreferenceCaller {
  readonly acting_for: Pick<Principal, "sub">;
}

/** One kind the user set. A kind with no row has its default: delivered. */
export interface NotificationPreference {
  kind: string;
  opted_out: boolean;
}

export interface PgNotificationPreferences {
  /** The caller's own preferences, by kind. */
  list(tx: UnitHandle, caller: PreferenceCaller): Promise<NotificationPreference[]>;
  /** Sets the caller's own preference for one kind, and returns it. */
  set(tx: UnitHandle, caller: PreferenceCaller, preference: NotificationPreference): Promise<NotificationPreference>;
}

function callerSub(caller: PreferenceCaller): string {
  return text(caller?.acting_for?.sub, "acting_for.sub");
}

/**
 * `NTF-06`, `IDN-08`. Every statement names `acting_for.sub` and no other
 * subject. The preferences' row-level policy reads the subject the unit's
 * visibility session set (`subjectSetting`, as `createPgVisibilitySession`
 * was given it; default `app.effective_sub`): with none set, each call refuses
 * before its statement, naming the session, where the policy would read no row
 * and refuse every write.
 */
export function createPgNotificationPreferences(
  config: Omit<PgNotificationsConfig, "now"> & { subjectSetting?: string },
): PgNotificationPreferences {
  const table = assertTableName((config.tables ?? NOTIFICATIONS_TABLES).preferences, "tables.preferences");
  const subject = setting(config.subjectSetting, "app.effective_sub");
  const sessionBegun = async (db: Queryable): Promise<void> => {
    const found = await db.query("SELECT current_setting($1, true) AS sub", [subject]);
    const sub = found.rows[0]?.["sub"];
    if (typeof sub !== "string" || sub === "") {
      throw new Error(`runtime-pg: a notification preference is read or set for the unit's subject, and no subject is set: begin the unit's visibility session (${subject}) first.`);
    }
  };
  return {
    async list(tx, caller) {
      const sub = callerSub(caller);
      await sessionBegun(config.handleOf(tx));
      const found = await config.handleOf(tx).query(
        `SELECT kind, opted_out FROM ${table} WHERE user_sub = $1 ORDER BY kind`,
        [sub],
      );
      return found.rows.map((row) => ({ kind: String(row["kind"]), opted_out: row["opted_out"] === true }));
    },

    async set(tx, caller, preference) {
      const kind = kindName(preference?.kind);
      if (typeof preference.opted_out !== "boolean") {
        throw new Error("runtime-pg: a notification preference's opted_out is true or false.");
      }
      const sub = callerSub(caller);
      await sessionBegun(config.handleOf(tx));
      await config.handleOf(tx).query(
        `INSERT INTO ${table} (user_sub, kind, opted_out) VALUES ($1, $2, $3)
         ON CONFLICT (user_sub, kind) DO UPDATE SET opted_out = EXCLUDED.opted_out, updated_at = now()`,
        [sub, kind, preference.opted_out],
      );
      return { kind, opted_out: preference.opted_out };
    },
  };
}

/** One notification of a subject record, as the staging domain sees it: no parameters, no origin. */
export interface NotificationStatusRow {
  id: string;
  kind: string;
  recipient_sub: string;
  status: NotificationStatus;
  attempt_count: number;
  staged_at: string;
  expires_at: string;
  outcome_at: string | null;
}

export interface PgNotificationStatus {
  /** The notifications staged for one subject record, oldest first. */
  read(tx: UnitHandle, record: { readonly type: string; readonly id: string }): Promise<NotificationStatusRow[]>;
}

function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

/** `NTF-08a`. What the staging domain reads, through the notifications domain's capability. */
export function createPgNotificationStatus(config: Omit<PgNotificationsConfig, "now">): PgNotificationStatus {
  const table = assertTableName((config.tables ?? NOTIFICATIONS_TABLES).notifications, "tables.notifications");
  return {
    async read(tx, record) {
      const found = await config.handleOf(tx).query(
        `SELECT id, kind, recipient_sub, status, attempt_count, staged_at, expires_at, outcome_at
           FROM ${table}
          WHERE record_type = $1 AND record_id = $2
          ORDER BY staged_at, id`,
        [text(record?.type, "record type"), text(record?.id, "record id")],
      );
      return found.rows.map((row) => ({
        id: String(row["id"]),
        kind: String(row["kind"]),
        recipient_sub: String(row["recipient_sub"]),
        status: row["status"] as NotificationStatus,
        attempt_count: Number(row["attempt_count"]),
        staged_at: iso(row["staged_at"]),
        expires_at: iso(row["expires_at"]),
        outcome_at: row["outcome_at"] === null || row["outcome_at"] === undefined ? null : iso(row["outcome_at"]),
      }));
    },
  };
}

/** What a subject's erasure removed. */
export interface NotificationErasure {
  notifications: number;
  preferences: number;
}

/**
 * `DATA-20`, `NTF-09`. Hard-deletes every notification addressed to `sub`,
 * whatever its status, and every preference `sub` set, on the erasure
 * capability's unit, so both go or neither does. The deletes run as
 * `config.role`, the notifications prune role of `notificationTableGrants`,
 * the one role deleting a preference: the unit assumes it for the two
 * statements (`SET LOCAL ROLE`, so the unit's connection must be a member)
 * and takes its own role back after them; a refused delete rejects with its
 * own error and leaves the unit to roll back.
 */
export async function eraseNotificationSubject(
  config: Omit<PgNotificationsConfig, "now"> & { role: string },
  tx: UnitHandle,
  sub: string,
): Promise<NotificationErasure> {
  const tables = config.tables ?? NOTIFICATIONS_TABLES;
  const notifications = assertTableName(tables.notifications, "tables.notifications");
  const preferences = assertTableName(tables.preferences, "tables.preferences");
  const subject = text(sub, "erased subject");
  const role = assertIdentifier(config?.role, "notification prune role");
  const db = config.handleOf(tx);
  const own = String((await db.query("SELECT current_user AS role")).rows[0]?.["role"]);
  await db.query("SELECT set_config('role', $1, true)", [role]);
  // After success alone: a failed delete aborts the unit, which rolls back and
  // takes the local role with it, and its error is the one to surface.
  const erased = await eraseAs(db, notifications, preferences, subject);
  await db.query("SELECT set_config('role', $1, true)", [own]);
  return erased;
}

async function eraseAs(db: Queryable, notifications: string, preferences: string, subject: string): Promise<NotificationErasure> {
  const removed = await db.query(
    `WITH gone AS (DELETE FROM ${notifications} WHERE recipient_sub = $1 RETURNING 1) SELECT count(*)::int AS n FROM gone`,
    [subject],
  );
  const unset = await db.query(
    `WITH gone AS (DELETE FROM ${preferences} WHERE user_sub = $1 RETURNING 1) SELECT count(*)::int AS n FROM gone`,
    [subject],
  );
  return { notifications: Number(removed.rows[0]?.["n"] ?? 0), preferences: Number(unset.rows[0]?.["n"] ?? 0) };
}

export interface PruneNotificationsConfig {
  /** A connection outside a transaction, so each batch commits on its own. Called once per run. */
  client: () => Promise<Queryable>;
  /** Default `NOTIFICATIONS_TABLES`. */
  tables?: NotificationsTables;
  now?: () => Date;
}

/**
 * `NTF-09`. Deletes rows whose final outcome is older than `retain_days`
 * (default `NOTIFICATION_RETENTION_DAYS`), oldest first, in bounded batches
 * read by `idx_notifications_outcome`. A row still owed, indeterminate or
 * quarantined has no outcome and is never removed. Returns rows removed.
 */
export async function pruneNotifications(
  config: PruneNotificationsConfig,
  options: PruneBatchOptions & { retain_days?: number } = {},
): Promise<number> {
  const table = assertTableName((config.tables ?? NOTIFICATIONS_TABLES).notifications, "tables.notifications");
  const days = options.retain_days ?? NOTIFICATION_RETENTION_DAYS;
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0) {
    throw new Error("runtime-pg: retain_days is a number of days >= 0.");
  }
  const cutoff = new Date(clockOf(config)().getTime() - days * 86_400_000);
  const db = await config.client();
  return pruneInBatches(db, [pruneBatchSql(table, "outcome_at <= $1::timestamptz", "outcome_at")], cutoff, options);
}
