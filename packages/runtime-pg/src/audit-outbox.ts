/**
 * A reference audit outbox (`AUD-10`): `stage` inserts on the unit's handle
 * when there is one, so the row commits or rolls back with the business write.
 * Rows are keyed by envelope id, which the kernel deduplicates on (`AUD-01`).
 * The reader serves the scheduled drain and the operator re-drive and never
 * joins the ports bag (`AUD-11`).
 *
 * SECURITY: a quarantined row is an audit record the kernel has not taken. It
 * is never edited, deleted or marked delivered here; only the re-drive offers
 * it again, and only the settle step, after the kernel recorded the
 * settlement, takes it out of the backlog (`contracts/security.md`
 * "Security-sensitive paths").
 */

import { createHash } from "node:crypto";
import { createKernelAuditEmitter, createOutboxDrain, fetchWithDeadline, fitAuditExtra } from "@yourfriendaaron/capability";
import type {
  AuditEnvelope,
  AuditOutbox,
  AuditOutboxDrain,
  AuditQuarantineBacklog,
  Logger,
  OutboxDrainReport,
  StagedAuditRow,
  UnitOfWork,
} from "@yourfriendaaron/capability";
import { assertTableName } from "./identifier.js";
import { pruneBatchSql, pruneInBatches } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { forwardSpendToKernel } from "./spend-feed.js";
import type { ServiceTokenRequest, SpendFeedReport, SpendFeedTables } from "./spend-feed.js";
import type { Queryable } from "./types.js";
import { clockOf, RUNTIME_PG_TABLES } from "./types.js";

export interface PgAuditOutboxConfig {
  client: () => Promise<Queryable>;
  handleOf: (unit: UnitOfWork) => Queryable;
  /** Schema-qualified; `RUNTIME_PG_TABLES.audit_outbox` matches the shipped migration. */
  table: string;
  now?: () => Date;
}

export function createPgAuditOutbox(config: PgAuditOutboxConfig): AuditOutbox {
  const table = assertTableName(config.table, "audit outbox table");
  const clock = clockOf(config);
  return {
    async stage(args: { envelope: AuditEnvelope; unit?: UnitOfWork }): Promise<void> {
      const db = args.unit === undefined ? await config.client() : config.handleOf(args.unit);
      await db.query(
        `INSERT INTO ${table} (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)`,
        [args.envelope.id, JSON.stringify(args.envelope), clock()],
      );
    },
  };
}

function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

/** One quarantined row as the operator sees it: identifiers, a status and times only (`SEC-05`). */
export interface QuarantinedAuditRow {
  id: string;
  /** The refused envelope's action, empty where it is missing or does not fit an identifier. */
  action: string;
  /** The refused envelope's correlation id, empty where it is missing or does not fit an identifier. */
  correlation_id: string;
  /** The kernel's refusal status, an HTTP status; `null` where the row holds none or one that is not, so the settle step skips it. */
  status: number | null;
  staged_at: string;
  quarantined_at: string;
  /** Every quarantine the row took, re-drives included. */
  quarantine_count: number;
  redriven_at: string | null;
}

export interface AuditRedriveReport {
  /** The rows released back into the queue, oldest first. */
  redriven: string[];
  /** Named ids that are not quarantined and undelivered: unknown, delivered, or already released. */
  not_quarantined: string[];
}

export interface PgAuditOutboxReader extends AuditOutboxDrain {
  /**
   * Delete rows delivered more than `olderThanSeconds` ago, oldest first, in
   * bounded batches read by `idx_audit_outbox_delivered`. Returns rows removed.
   * An undelivered row, quarantined or not, is never removed (`AUD-10`).
   */
  pruneDelivered(olderThanSeconds: number, options?: PruneBatchOptions): Promise<number>;
  /** The quarantined, undelivered, unsettled rows, oldest first: what a re-drive would offer. */
  listQuarantined(): Promise<QuarantinedAuditRow[]>;
  /**
   * The operator re-drive (`AUD-10`): releases quarantined rows back into the
   * queue and stamps `redriven_at`; the next drain run offers them in staging
   * order. The envelope is never edited and nothing is marked delivered here,
   * so a row the kernel still refuses is quarantined again, and counted.
   */
  redriveQuarantined(target: { ids: readonly string[] } | { all: true }): Promise<AuditRedriveReport>;
}

export function createPgAuditOutboxReader(
  config: Omit<PgAuditOutboxConfig, "handleOf">,
): PgAuditOutboxReader {
  const table = assertTableName(config.table, "audit outbox table");
  const clock = clockOf(config);
  return {
    async pending(limit: number): Promise<readonly StagedAuditRow[]> {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error(`runtime-pg: the audit outbox's pending limit "${String(limit)}" is not a positive integer.`);
      }
      const db = await config.client();
      const rows = await db.query(
        `SELECT id, envelope, staged_at FROM ${table}
         WHERE delivered_at IS NULL AND quarantined_at IS NULL ORDER BY staged_at, id LIMIT $1::int`,
        [limit],
      );
      return rows.rows.map((row) => ({
        id: String(row["id"]),
        envelope: row["envelope"] as AuditEnvelope,
        staged_at: iso(row["staged_at"]),
      }));
    },

    async markDelivered(id: string): Promise<void> {
      const db = await config.client();
      await db.query(
        `UPDATE ${table} SET delivered_at = $2::timestamptz WHERE id = $1 AND delivered_at IS NULL AND quarantined_at IS NULL`,
        [id, clock()],
      );
    },

    async markQuarantined(id: string, status: number): Promise<void> {
      const db = await config.client();
      await db.query(
        `UPDATE ${table}
            SET quarantined_at = $2::timestamptz, quarantine_status = $3::int, quarantine_count = quarantine_count + 1
          WHERE id = $1 AND delivered_at IS NULL AND quarantined_at IS NULL`,
        [id, clock(), status],
      );
    },

    async quarantineBacklog(): Promise<AuditQuarantineBacklog> {
      const db = await config.client();
      const result = await db.query(
        `SELECT count(*)::int AS n, min(staged_at) AS oldest FROM ${table}
         WHERE delivered_at IS NULL AND quarantined_at IS NOT NULL AND settled_at IS NULL`,
      );
      const row = result.rows[0] ?? {};
      return { count: Number(row["n"] ?? 0), oldest_staged_at: isoOrNull(row["oldest"]) };
    },

    async listQuarantined(): Promise<QuarantinedAuditRow[]> {
      const db = await config.client();
      const result = await db.query(
        `SELECT id, envelope->>'action' AS action, envelope->'request'->>'correlation_id' AS correlation_id,
                quarantine_status, staged_at, quarantined_at, quarantine_count, redriven_at
           FROM ${table}
          WHERE delivered_at IS NULL AND quarantined_at IS NOT NULL AND settled_at IS NULL
          ORDER BY staged_at, id`,
      );
      return result.rows.map((row) => ({
        id: String(row["id"]),
        action: listedField("kernel.row_action", row["action"]),
        correlation_id: listedField("kernel.row_correlation_id", row["correlation_id"]),
        status: refusalStatus(row["quarantine_status"]) ?? null,
        staged_at: iso(row["staged_at"]),
        quarantined_at: iso(row["quarantined_at"]),
        quarantine_count: Number(row["quarantine_count"]),
        redriven_at: isoOrNull(row["redriven_at"]),
      }));
    },

    async redriveQuarantined(target: { ids: readonly string[] } | { all: true }): Promise<AuditRedriveReport> {
      const all = "all" in target;
      const ids = all ? [] : [...new Set(target.ids)];
      if (!all && ids.length === 0) return { redriven: [], not_quarantined: [] };
      const db = await config.client();
      const result = await db.query(
        `UPDATE ${table}
            SET quarantined_at = NULL, quarantine_status = NULL, redriven_at = $1::timestamptz
          WHERE delivered_at IS NULL AND quarantined_at IS NOT NULL AND settled_at IS NULL
            AND ($2::boolean OR id = ANY($3::text[]))
          RETURNING id, staged_at`,
        [clock(), all, ids],
      );
      const released = result.rows
        .map((row) => ({ id: String(row["id"]), at: iso(row["staged_at"]) }))
        .sort((a, b) => (a.at === b.at ? a.id.localeCompare(b.id) : a.at.localeCompare(b.at)))
        .map((row) => row.id);
      const releasedSet = new Set(released);
      return { redriven: released, not_quarantined: ids.filter((id) => !releasedSet.has(id)) };
    },

    async pruneDelivered(olderThanSeconds: number, options?: PruneBatchOptions): Promise<number> {
      if (typeof olderThanSeconds !== "number" || !Number.isFinite(olderThanSeconds) || olderThanSeconds < 0) {
        throw new Error("runtime-pg: olderThanSeconds must be a number of seconds >= 0.");
      }
      const cutoff = new Date(clock().getTime() - olderThanSeconds * 1000);
      const db = await config.client();
      return pruneInBatches(db, [pruneBatchSql(table, "delivered_at <= $1::timestamptz", "delivered_at")], cutoff, options);
    },
  };
}

/** A drain run's default budget, which fits a one-minute schedule (`ARCH-21`). */
const KERNEL_DRAIN_RUN_BUDGET_MS = 30_000;

export interface KernelAuditDrainOptions {
  /** A statement-level connection under the drain role; its pool is the caller's to open and close. */
  client: () => Promise<Queryable>;
  /** Schema-qualified, as the outbox is given it; default `RUNTIME_PG_TABLES.audit_outbox`. */
  table?: string;
  /** The kernel's issuer; the rows post to its `/v1/audit/entries`. */
  kernelIssuer: string;
  /**
   * The app's service principal's access token, minted per call (`JWT-05`)
   * with the scopes the call hands it: `kernel:audit.write` for the audit
   * delivery, and the spend feed's (`ServiceTokenRequest`). A minter
   * requests exactly what it is handed.
   */
  serviceToken: (request?: ServiceTokenRequest) => Promise<string>;
  logger: Logger;
  now?: () => Date;
  /** How long a delivered row stays in the outbox before the run prunes it; no contract names a default. */
  deliveredRetentionSeconds: number;
  /**
   * The whole run's budget, from its start on `now`'s clock: the audit
   * delivery starts no row past it (`createOutboxDrain`) and the spend feed
   * starts no report, policy read or receipt past it. Default 30 s, which fits
   * a one-minute schedule.
   */
  runBudgetMs?: number;
  /** The spend ledger's tables the run reports to the kernel (`CAP-18`); default `RUNTIME_PG_TABLES`. */
  spendTables?: SpendFeedTables;
  /**
   * The app is enrolled in the kernel's spend policy: the run also reads its
   * snapshot, stores a newer revision as the caps the ledger enforces, and
   * confirms it. Absent, no policy is read and no receipt sent.
   */
  spendPolicy?: boolean;
  fetch?: typeof globalThis.fetch;
}

export interface KernelAuditDrainReport extends OutboxDrainReport, SpendFeedReport {
  /** Delivered rows this run pruned. */
  delivered_pruned: number;
}

/**
 * One run of an app's audit drain job (`AUD-10`, `ARCH-21`): the outbox
 * reader on its `table` (default `RUNTIME_PG_TABLES.audit_outbox`), the kernel's audit emitter and
 * `createOutboxDrain`, which takes batches while one comes back full, inside
 * its run budget, then the delivered rows past the retention pruned, then the
 * spend ledger's moved day totals reported to the kernel (`CAP-18`,
 * `forwardSpendToKernel`), which never throws. One stop time, taken at the
 * run's start, bounds both halves: the spend feed gets what the delivery
 * left. A drain that throws prunes nothing, reports no spend and rethrows.
 */
export async function drainAuditOutboxToKernel(options: KernelAuditDrainOptions): Promise<KernelAuditDrainReport> {
  const retention = options.deliveredRetentionSeconds;
  if (typeof retention !== "number" || !Number.isFinite(retention) || retention < 0) {
    throw new Error("runtime-pg: deliveredRetentionSeconds must be a number of seconds >= 0.");
  }
  const now = clockOf(options);
  const runBudgetMs = options.runBudgetMs ?? KERNEL_DRAIN_RUN_BUDGET_MS;
  const stopAtMs = now().getTime() + runBudgetMs;
  const outbox = createPgAuditOutboxReader({ client: options.client, table: options.table ?? RUNTIME_PG_TABLES.audit_outbox, now });
  const emitter = createKernelAuditEmitter({
    endpoint: `${options.kernelIssuer.replace(/\/+$/, "")}/v1/audit/entries`,
    serviceToken: () => options.serviceToken({ scopes: ["kernel:audit.write"] }),
    logger: options.logger,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const report = await createOutboxDrain({
    outbox,
    emitter,
    logger: options.logger,
    now,
    runBudgetMs,
  })();
  const delivered_pruned = await outbox.pruneDelivered(retention);
  const spend = await forwardSpendToKernel({
    client: options.client,
    kernelIssuer: options.kernelIssuer,
    serviceToken: options.serviceToken,
    logger: options.logger,
    now,
    ...(options.spendTables === undefined ? {} : { tables: options.spendTables }),
    ...(options.spendPolicy === undefined ? {} : { spendPolicy: options.spendPolicy }),
    stopAtMs,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return { ...report, delivered_pruned, ...spend };
}

/** The settle call's budget; one call per row, run by an operator. */
const SETTLE_TIMEOUT_MS = 10_000;

export interface AuditSettleOptions {
  /** A statement-level connection under the drain role. */
  client: () => Promise<Queryable>;
  /** Schema-qualified, as the reader is given it; default `RUNTIME_PG_TABLES.audit_outbox`. */
  table?: string;
  /** The kernel's issuer; each settlement posts to its `/v1/audit/settlements`. */
  kernelIssuer: string;
  /** The app's service principal's access token, minted per call (`JWT-05`); it holds `kernel:audit.settle`. */
  serviceToken: () => Promise<string>;
  logger: Logger;
  /** The quarantined rows to settle; any other id is reported, never touched. */
  ids: readonly string[];
  /** The operator's reference for why the rows can never deliver: a ticket or bead id, an `AUD-06e` identifier. */
  reason: string;
  now?: () => Date;
  fetch?: typeof globalThis.fetch;
}

export interface AuditSettleReport {
  /** Rows the kernel recorded and the outbox marked, oldest first. */
  settled: string[];
  /** Named ids that are not quarantined, undelivered and unsettled: unknown, delivered, pending, already settled, or settled by a concurrent run before this one's mark. */
  not_quarantined: string[];
  /**
   * Rows left in quarantine: the first the kernel did not record and every
   * one after it, one a re-drive released before its mark, and one whose id
   * cannot key the call.
   */
  unsettled: string[];
}

/** The kernel's input bound on the row's own fields; a longer or missing one is sent empty and recorded as `null`. */
const SETTLE_FIELD_MAX = 256;
const settleField = (value: unknown): string => (typeof value === "string" && value.length <= SETTLE_FIELD_MAX ? value : "");
/** The kernel's fit for the row's own fields (`AUD-06e`): a value a log line may carry, as the kernel's record holds it. */
const fitsIdentifier = (key: string, value: string): boolean => {
  const fitted = fitAuditExtra("kernel", key, value);
  return "value" in fitted && fitted.value === value;
};
/** A refused envelope's field as the listing shows it: the value where it fits an identifier, else empty. */
const listedField = (key: string, value: unknown): string => (typeof value === "string" && fitsIdentifier(key, value) ? value : "");
/** The status the kernel's input takes: an HTTP status, as `markQuarantined` records the refusal's. */
const refusalStatus = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;

/**
 * The operator's settle step (`AUD-10`) for quarantined rows the kernel can
 * never accept. For each, oldest first: the kernel records the settlement in
 * its own log first (`settle_audit_quarantine`, one token-bearing row naming
 * the row's id, action, correlation id and staging time), then the outbox
 * marks the row settled with the reason and the kernel row's correlation id.
 * The row is kept, never edited, deleted or marked delivered; it leaves the
 * quarantine backlog and the re-drive. Each call is keyed on a digest of the
 * settlement it asks for (`Idempotency-Key`): a retry, or a re-run after a
 * crash between the two steps, asks for the same one and gets the kernel's
 * first record back; a re-run after the row's refusal status or the
 * operator's reason changed asks for another and gets a new record, never a
 * key conflict. A field the refused envelope cannot fill is sent empty. A row
 * with no readable refusal status, or an id the kernel's input cannot hold,
 * is left in quarantine with no call. The run stops at the first row the
 * kernel does not record.
 */
export async function settleQuarantinedAuditRows(options: AuditSettleOptions): Promise<AuditSettleReport> {
  const fitted = fitAuditExtra("kernel", "kernel.settle_reason", options.reason);
  if (!("value" in fitted) || fitted.value !== options.reason) {
    throw new Error("runtime-pg: the settle reason must be a reference, an identifier of at most 128 characters (AUD-06e).");
  }
  const ids = [...new Set(options.ids)];
  if (ids.length === 0) return { settled: [], not_quarantined: [], unsettled: [] };
  const table = assertTableName(options.table ?? RUNTIME_PG_TABLES.audit_outbox, "audit outbox table");
  const now = clockOf(options);
  const endpoint = `${options.kernelIssuer.replace(/\/+$/, "")}/v1/audit/settlements`;
  const db = await options.client();
  const found = await db.query(
    `SELECT id, envelope, staged_at, quarantine_status FROM ${table}
      WHERE id = ANY($1::text[]) AND delivered_at IS NULL AND quarantined_at IS NOT NULL AND settled_at IS NULL
      ORDER BY staged_at, id`,
    [ids],
  );
  const rows = found.rows.map((row) => {
    // Read defensively: the refused envelope may be the malformed one.
    const envelope = (row["envelope"] ?? {}) as Partial<AuditEnvelope>;
    return {
      id: String(row["id"]),
      app: settleField(envelope.app),
      action: settleField(envelope.action),
      correlation_id: settleField(envelope.request?.correlation_id),
      staged_at: iso(row["staged_at"]),
      status: refusalStatus(row["quarantine_status"]),
    };
  });
  const offered = new Set(rows.map((row) => row.id));
  const report: AuditSettleReport = { settled: [], not_quarantined: ids.filter((id) => !offered.has(id)), unsettled: [] };
  for (const [index, row] of rows.entries()) {
    // Every field of the refused envelope reaches a log line only where it fits an identifier, its own id included.
    const loggedId = fitsIdentifier("kernel.row_id", row.id) ? row.id : undefined;
    const tagged = (fields: Record<string, string | number>): Record<string, string | number> => {
      if (loggedId !== undefined) fields["audit_id"] = loggedId;
      return fields;
    };
    const stop = (reason: string, status: number): AuditSettleReport => {
      options.logger.internal("audit_outbox_settle_stopped", tagged({ reason, status }));
      report.unsettled.push(...rows.slice(index).map((left) => left.id));
      return report;
    };
    if (row.id.length > SETTLE_FIELD_MAX) {
      // Never the pipeline's own envelope id, and an id the kernel's input refuses: no call.
      options.logger.internal("audit_outbox_settle_stopped", { reason: "row_id_unfit", status: 0 });
      report.unsettled.push(row.id);
      continue;
    }
    if (row.status === undefined) {
      // The kernel's input takes an HTTP status; a call would draw its 422 and stop the run.
      options.logger.internal("audit_outbox_settle_stopped", tagged({ reason: "status_unreadable", status: 0 }));
      report.unsettled.push(row.id);
      continue;
    }
    // The outbound call's lines carry this tag: the row's correlation id where it fits, else its id where that fits.
    const callTag = fitsIdentifier("kernel.row_correlation_id", row.correlation_id) ? row.correlation_id : loggedId;
    const body = JSON.stringify({ ...row, reason: options.reason });
    let response: Response;
    try {
      response = await fetchWithDeadline(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await options.serviceToken()}`,
          "content-type": "application/json",
          // `API-13`: the key is the settlement asked for, so the same one replays the kernel's first record
          // and a changed one (status, reason) is a new record, never the key's 409.
          "idempotency-key": `stl_${createHash("sha256").update(body).digest("hex")}`,
        },
        body,
        deadlineMs: SETTLE_TIMEOUT_MS,
        retry: { methods: "all" },
        target: "kernel_audit_settle",
        ...(callTag === undefined ? {} : { correlationId: callTag }),
        logger: options.logger,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
    } catch {
      return stop("kernel_unreachable", 0);
    }
    // `SEC-05`: a refusal's body is read only within the call's byte and deadline bound, and never parsed or logged.
    if (!response.ok) await response.body?.cancel().catch(() => undefined);
    const answer = response.ok ? ((await response.json().catch(() => ({}))) as { correlation_id?: unknown }) : {};
    if (!response.ok || typeof answer.correlation_id !== "string" || answer.correlation_id === "") {
      return stop(response.ok ? "kernel_answer_unread" : "kernel_refused", response.status);
    }
    const marked = await db.query(
      `UPDATE ${table}
          SET settled_at = $2::timestamptz, settle_reason = $3, settle_correlation_id = $4
        WHERE id = $1 AND delivered_at IS NULL AND quarantined_at IS NOT NULL AND settled_at IS NULL
        RETURNING id`,
      [row.id, now(), options.reason, answer.correlation_id],
    );
    if (marked.rows.length === 0) {
      // Changed after the read: a concurrent settle marked it first, or a re-drive gave it back to the drain.
      // Either way the kernel's record stands.
      const state = await db.query(`SELECT settled_at IS NOT NULL AS settled FROM ${table} WHERE id = $1`, [row.id]);
      const settled = state.rows[0]?.["settled"] === true;
      options.logger.internal(
        "audit_outbox_settle_stopped",
        tagged({ reason: settled ? "settled_concurrently" : "released_before_mark", status: response.status }),
      );
      (settled ? report.not_quarantined : report.unsettled).push(row.id);
      continue;
    }
    const settled = tagged({ staged_at: row.staged_at, settle_correlation_id: answer.correlation_id, status: row.status });
    // The refused envelope's own fields, only where they fit the identifier the kernel's record holds them as.
    if (fitsIdentifier("kernel.row_action", row.action)) settled["action"] = row.action;
    if (fitsIdentifier("kernel.row_correlation_id", row.correlation_id)) settled["correlation_id"] = row.correlation_id;
    options.logger.internal("audit_outbox_settled", settled);
    report.settled.push(row.id);
  }
  return report;
}
