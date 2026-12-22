/**
 * The anchor job, the chain verifier, the retention job and partition
 * provisioning (`AUD-14`, `AUD-15a`).
 *
 * The runtime/operator credential split is enforced by database grants
 * (`role-split.sql`), not code. Retention drops whole monthly partitions as
 * DDL under the operator, which owns them because DROP is ownership-checked;
 * the runtime role owns nothing. The operator holds INSERT on the log, not
 * UPDATE or DELETE.
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "@yourfriendaaron/runtime-pg";
import type { ChainVerification } from "./chain.js";
import { GENESIS_PREV_HASH, verifyChain } from "./chain.js";
import { prefixedId } from "../../id/ulid.js";
import { newCorrelationId, newRequestId } from "../../ids.js";
import { createAuditStore, toRow } from "./store.js";
import type { RawRow, SqlClient } from "./store.js";
import { validateEnvelope } from "./write.js";

/** `YYYY-MM` for a date, the period an anchor covers. */
export function periodOf(ts: string): string {
  return ts.slice(0, 7);
}

/** The previous complete calendar month (`YYYY-MM`): a period is anchorable only once closed. */
export function previousCompletePeriod(now: string): string {
  const year = Number(now.slice(0, 4));
  const month = Number(now.slice(5, 7));
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
}

/** The whole months a period index (`year * 12 + month - 1`) denotes. */
function periodFromIndex(index: number): string {
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}`;
}

function monthIndex(period: string): number {
  return Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1;
}

function partitionBounds(period: string): { from: string; to: string } {
  const next = periodFromIndex(monthIndex(period) + 1);
  return { from: `${period}-01 00:00:00+00`, to: `${next}-01 00:00:00+00` };
}

/** `AUD-15a`'s default, two years; ADR-0014 holds it equal to the application rows'. */
export const DEFAULT_RETENTION_MONTHS = 24;

/** How far past the clock partitions are kept provisioned. */
export const DEFAULT_PARTITION_AHEAD_MONTHS = 12;

export interface AnchorReport {
  period: string;
  head_seq: number;
  head_hash: string;
  rows: number;
}

/**
 * Write one period's anchor (`AUD-14`) after verifying the chain through the
 * period's end. Idempotent on `period`.
 *
 * The anchor names a chain position, not a time window: its head is the
 * highest `seq` whose `ts` falls before the period's end. `seq` follows
 * delivery order and `ts` is the caller's clock, so a late row can sit after a
 * later period's row; every row between the previous anchor's head and this
 * head is verified as one run whatever its `ts`. `rows` counts the period's
 * own `ts` window.
 */
export async function anchorPeriod(
  client: SqlClient,
  period: string,
): Promise<AnchorReport> {
  const existing = await client.query(
    `SELECT period, head_seq, head_hash, rows FROM kernel.audit_anchors WHERE period = $1`,
    [period],
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0] as unknown as AnchorReport;
    return { period: row.period, head_seq: Number(row.head_seq), head_hash: row.head_hash, rows: Number(row.rows) };
  }

  const counted = await client.query(
    `SELECT count(*) AS rows FROM kernel.audit_log
     WHERE ts >= $1::timestamptz AND ts < $2::timestamptz`,
    [`${period}-01T00:00:00Z`, nextPeriodStart(period)],
  );
  const rows = Number((counted.rows[0] as { rows: string | number } | undefined)?.rows ?? 0);

  // The previous anchor is the verified starting point; without one the chain
  // is verified from genesis. Rows behind it may already be dropped (`AUD-15a`).
  const previousRows = await client.query(
    `SELECT head_seq, head_hash FROM kernel.audit_anchors
     WHERE period < $1 ORDER BY period DESC LIMIT 1`,
    [period],
  );
  const previousRaw = previousRows.rows[0] as
    | { head_seq: string | number; head_hash: string }
    | undefined;
  const previous = previousRaw
    ? { seq: Number(previousRaw.head_seq), hash: previousRaw.head_hash }
    : undefined;

  const headRows = await client.query(
    `SELECT max(seq) AS seq FROM kernel.audit_log WHERE ts < $1::timestamptz`,
    [nextPeriodStart(period)],
  );
  const maxSeq = (headRows.rows[0] as { seq: string | number | null } | undefined)?.seq ?? null;
  const headSeq = Math.max(maxSeq === null ? 0 : Number(maxSeq), previous?.seq ?? 0);

  // Verify through the head first: an anchor over a broken chain attests to it.
  const verification = await verifyPaged(client, previous, headSeq);
  if (!verification.ok) {
    throw new Error(
      `anchorPeriod(${period}): refusing to anchor a chain that fails verification ` +
        `at seq ${verification.broken_at?.seq} (id ${verification.broken_at?.id})`,
    );
  }

  // No row since the previous anchor carries it forward; an empty chain
  // anchors at seq 0 with `GENESIS_PREV_HASH`, which the first later row
  // links to.
  const head = verification.head ?? previous ?? { seq: 0, hash: GENESIS_PREV_HASH };
  await client.query(
    `INSERT INTO kernel.audit_anchors (period, head_seq, head_hash, rows) VALUES ($1, $2, $3, $4)`,
    [period, head.seq, head.hash, rows],
  );
  return { period, head_seq: head.seq, head_hash: head.hash, rows };
}

/**
 * Rows one verification read takes. An unanchored range can be the whole log, so
 * it is walked a page at a time and only the running head is held (`AUD-14`).
 */
export const VERIFY_PAGE_ROWS = 1000;

/**
 * Walk the chain from `from` (genesis without one) through `through` (every
 * later row when `null`) in `seq` order, one page per read. Each page starts
 * from the hash the previous page ended on, so a link across a page boundary is
 * checked exactly as one within a page; `seq` gaps are not findings.
 *
 * The running head starts at `from`, so a range with no row to walk answers ok
 * by the point verification started from: history rewritten behind an anchor is
 * caught by the exported copy instead.
 */
async function verifyPaged(
  client: SqlClient,
  from: { seq: number; hash: string } | undefined,
  through: number | null,
): Promise<PagedVerification> {
  let head = from;
  let examined = 0;
  let after = from?.seq ?? 0;
  let first: { seq: number; prev_hash: string } | undefined;
  for (;;) {
    const page = (await client.query(
      `SELECT id, seq, prev_hash, hash, envelope FROM kernel.audit_log
       WHERE seq > $1 AND ($2::bigint IS NULL OR seq <= $2)
       ORDER BY seq ASC LIMIT $3`,
      [after, through, VERIFY_PAGE_ROWS],
    )).rows.map((raw) => toRow(raw as unknown as RawRow));
    first ??= page[0] === undefined ? undefined : { seq: page[0].seq, prev_hash: page[0].prev_hash };
    const result = await verifyChain(page, head ? { head_hash: head.hash } : undefined);
    examined += result.rows;
    // On a mismatch `head` stays at the last row that verified.
    head = result.head ?? head;
    if (!result.ok) {
      return {
        ok: false,
        ...(result.broken_at ? { broken_at: result.broken_at } : {}),
        head,
        rows: examined,
        ...(first === undefined ? {} : { first }),
      };
    }
    const last = page.at(-1);
    if (page.length < VERIFY_PAGE_ROWS || last === undefined) {
      return { ok: true, head, rows: examined, ...(first === undefined ? {} : { first }) };
    }
    after = last.seq;
  }
}

function nextPeriodStart(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return month === 12
    ? `${year + 1}-01-01T00:00:00Z`
    : `${year}-${String(month + 1).padStart(2, "0")}-01T00:00:00Z`;
}

interface PagedVerification extends ChainVerification {
  /** The first row examined, when the walk started from an anchor. */
  first?: { seq: number; prev_hash: string };
}

export interface VerificationReport {
  ok: boolean;
  broken_at?: { seq: number; id: string };
  head?: { seq: number; hash: string };
  /** True when the mismatch is with the ANCHOR rather than the chain. */
  anchor_mismatch?: boolean;
}

/**
 * Recompute the chain from the last anchor (`AUD-14`). A failure sets
 * `verification_failed` (`AUD-15a`), halting retention until a person clears it.
 */
export async function verifyFromLastAnchor(client: SqlClient): Promise<VerificationReport> {
  const anchors = await client.query(
    `SELECT period, head_seq, head_hash, rows FROM kernel.audit_anchors ORDER BY period DESC LIMIT 1`,
  );
  const anchor = anchors.rows[0] as
    | { period: string; head_seq: string | number; head_hash: string }
    | undefined;

  const verification = await verifyPaged(
    client,
    anchor ? { seq: Number(anchor.head_seq), hash: anchor.head_hash } : undefined,
    null,
  );

  if (!verification.ok) {
    await setFlag(client, "verification_failed", "verifier");
    const anchorMismatch =
      anchor !== undefined &&
      verification.first !== undefined &&
      verification.first.prev_hash !== anchor.head_hash;
    return {
      ok: false,
      ...(verification.broken_at ? { broken_at: verification.broken_at } : {}),
      ...(verification.head ? { head: verification.head } : {}),
      ...(anchorMismatch ? { anchor_mismatch: true } : {}),
    };
  }
  return { ok: true, ...(verification.head ? { head: verification.head } : {}) };
}

/** Set a retention flag (`AUD-15a`). Idempotent on the flag name. */
export async function setFlag(
  client: SqlClient,
  flag: "verification_failed" | "legal_hold",
  setBy: string,
): Promise<void> {
  await client.query(
    `INSERT INTO kernel.audit_retention_flags (flag, set_by) VALUES ($1, $2)
     ON CONFLICT (flag) DO NOTHING`,
    [flag, setBy],
  );
}

/** Clear a retention flag, releasing the periods it held (`AUD-15a`). */
export async function clearFlag(
  client: SqlClient,
  flag: "verification_failed" | "legal_hold",
): Promise<void> {
  await client.query(`DELETE FROM kernel.audit_retention_flags WHERE flag = $1`, [flag]);
}

export interface RetentionOptions {
  now: string;
  retention_months: number;
  /**
   * The running build's stamp (`AUD-06` 6c), read when a period drops, inside
   * that period's transaction: a stamp that cannot be read fails the drop.
   */
  build_stamp: () => string;
  /**
   * The `reason` a dropped period's audit row carries; an adopter whose
   * recorded rows already name a period's drop passes its own wording.
   */
  prune_reason?: (period: string) => string;
}

/** The neutral `reason` of a dropped period's audit row. */
export function defaultPruneReason(period: string): string {
  return `retention: dropped expired audit period ${period} after export`;
}

export interface RetentionReport {
  /** The periods this run dropped, those before a hold stopped it included. */
  dropped: string[];
  /** A flag was set when the run began, or before one of its drops, which stops the run there. */
  held: boolean;
  /** Old enough and anchored but not yet exported, so refused. */
  pending_export: string[];
}

/** Listed against `operator:audit-ops` in `write.ts`'s allowlist. */
export const PRUNE_AUDIT_PERIOD_ACTION = "kernel.prune_audit_period";

/**
 * The tokenless operator identity for the audit-maintenance job: a marker for
 * the `kernel_audit_operator` database credential, not a kernel subject.
 */
export const AUDIT_OPS_OPERATOR = "operator:audit-ops";

export interface PruneAuditPeriodRow {
  period: string;
  /** The surviving anchor's attestation for that period, never row content. */
  anchor: { head_seq: number; head_hash: string; rows: number };
  now: string;
  /** The running build's stamp (`AUD-06` 6c). */
  build_stamp: string;
  /** Defaults to `defaultPruneReason`. */
  reason?: string;
}

/**
 * The row a dropped period leaves behind (`AUD-15a`): the period and the
 * anchor's attestation, never log content (`AUD-09`, `AUD-16`).
 */
export function pruneAuditPeriodEnvelope(row: PruneAuditPeriodRow): AuditEnvelope {
  return {
    id: prefixedId("aud"),
    ts: row.now,
    app: "kernel",
    build_stamp: row.build_stamp,
    action: PRUNE_AUDIT_PERIOD_ACTION,
    result: "success",
    surface: "job",
    // `AUD-06` 6d: no kernel token exists here, so `jti` is `null`; both
    // identities name the operator as `service`.
    principal: { sub: AUDIT_OPS_OPERATOR, type: "service", jti: null },
    acting_for: { sub: AUDIT_OPS_OPERATOR, type: "service" },
    resource: { type: "kernel.audit_period", id: row.period },
    request: { id: newRequestId(), correlation_id: newCorrelationId() },
    reason: row.reason ?? defaultPruneReason(row.period),
    extra: {
      "kernel.period": row.period,
      "kernel.anchor_head_seq": row.anchor.head_seq,
      "kernel.anchor_head_hash": row.anchor.head_hash,
      "kernel.rows": row.anchor.rows,
    },
  };
}

/**
 * The retention job (`AUD-15a`): drop whole partitions older than the window,
 * oldest first. A period is eligible only when anchored, past the window
 * (`ADR-0014`), no flag set, exported (`exported_at`), and every row in its
 * partition at or before an exported anchor's head; the rest are reported in
 * `pending_export`. The flags are read again in each period's transaction, so
 * a hold set while the run is under way stops it before the next drop.
 *
 * Each drop writes one `kernel.prune_audit_period` row in the same transaction
 * as the `DROP`. `client` must be a single session, since the transaction is
 * opened on it directly (the caller pins one connection).
 */
export async function runRetention(
  client: SqlClient,
  opts: RetentionOptions,
): Promise<RetentionReport> {
  const flags = await client.query(`SELECT flag FROM kernel.audit_retention_flags`);
  const held = flags.rows.length > 0;
  if (held) {
    return { dropped: [], held: true, pending_export: [] };
  }

  const cutoff = cutoffPeriod(opts.now, opts.retention_months);
  const anchors = await client.query(
    `SELECT period, exported_at, head_seq, head_hash, rows FROM kernel.audit_anchors
     WHERE period < $1 ORDER BY period ASC`,
    [cutoff],
  );

  // The furthest chain position an exported anchor attests (`AUD-14`).
  const exportedHeads = await client.query(
    `SELECT max(head_seq) AS seq FROM kernel.audit_anchors WHERE exported_at IS NOT NULL`,
  );
  const exportedHead = Number(
    (exportedHeads.rows[0] as { seq: string | number | null } | undefined)?.seq ?? 0,
  );

  const store = createAuditStore(client);
  const dropped: string[] = [];
  const pending_export: string[] = [];
  for (const raw of anchors.rows) {
    const anchor = raw as unknown as {
      period: string;
      exported_at: string | null;
      head_seq: string | number;
      head_hash: string;
      rows: string | number;
    };
    // `AUD-15a`: never prune a period whose anchor is not in write-once storage
    // (`AUD-14`). Reported, not an error.
    if (anchor.exported_at === null || anchor.exported_at === undefined) {
      pending_export.push(anchor.period);
      continue;
    }
    // A name cannot be a parameter (`ARCH-06`): the period comes from the
    // anchors table, must match `YYYY-MM`, and the table name passes
    // `assertTableName`.
    const periodName = anchor.period;
    if (!/^\d{4}-\d{2}$/.test(periodName)) {
      throw new Error(`runRetention: refusing a period that is not YYYY-MM: ${periodName}`);
    }
    const partition = assertTableName(
      `kernel.audit_log_${periodName.replace("-", "_")}`,
      "audit partition",
    );
    // The anchor outlives the partition; skip a period already dropped, since
    // `DROP TABLE IF EXISTS` would report it dropped on every run.
    const exists = await client.query(`SELECT to_regclass($1) AS t`, [partition]);
    if ((exists.rows[0] as { t: string | null } | undefined)?.t == null) {
      continue;
    }
    // A row delivered after its period's anchor sits past that head; it drops
    // only once a later exported anchor attests it, and is refused like an
    // unexported period until then.
    const late = await client.query(`SELECT 1 FROM ${partition} WHERE seq > $1 LIMIT 1`, [
      exportedHead,
    ]);
    if (late.rows.length > 0) {
      pending_export.push(anchor.period);
      continue;
    }
    // One transaction per period: the drop and its audit row commit together
    // (DDL is transactional). A failure throws (`AUD-15a`).
    await client.query("BEGIN");
    try {
      // Setting a flag takes ROW EXCLUSIVE on the flags table, which SHARE
      // refuses: a hold committed before this lock is read below, and one that
      // comes later waits for this period to end. Taken before the chain-head
      // lock, the order of a unit that sets a flag and then writes its audit row.
      // SHARE asks for UPDATE, DELETE or TRUNCATE on the table: the operator
      // role holds UPDATE and DELETE, and losing both stops every run here.
      await client.query("LOCK TABLE kernel.audit_retention_flags IN SHARE MODE");
      // Lock order: take the chain-head lock (via the insert) before the DROP
      // takes the parent's, the same order every writer uses, so the prune
      // cannot deadlock.
      const envelope = pruneAuditPeriodEnvelope({
        period: periodName,
        anchor: {
          head_seq: Number(anchor.head_seq),
          head_hash: anchor.head_hash,
          rows: Number(anchor.rows),
        },
        now: opts.now,
        build_stamp: opts.build_stamp(),
        ...(opts.prune_reason ? { reason: opts.prune_reason(periodName) } : {}),
      });
      // The kernel's own validator and chain insert, which takes the head lock.
      validateEnvelope(envelope);
      await store.insertChained(envelope);
      // The head lock is held now: a late row committed before it is visible
      // here, and one that arrives after it waits for this transaction, so the
      // drop can no longer lose a row that committed in the earlier gap.
      const lateAfterLock = await client.query(`SELECT 1 FROM ${partition} WHERE seq > $1 LIMIT 1`, [
        exportedHead,
      ]);
      if (lateAfterLock.rows.length > 0) {
        await client.query("ROLLBACK");
        pending_export.push(anchor.period);
        continue;
      }
      const flagsNow = await client.query(`SELECT flag FROM kernel.audit_retention_flags`);
      if (flagsNow.rows.length > 0) {
        await client.query("ROLLBACK");
        return { dropped, held: true, pending_export };
      }
      // eslint-disable-next-line actionspace/migrations-through-runner -- AUD-15a: a period's partition is dropped whole once anchored and exported, and made ahead of need by this job, so no migration can name it
      await client.query(`DROP TABLE ${partition}`);
      await client.query("COMMIT");
    } catch (err) {
      // Re-throw the original error; a failing ROLLBACK must not replace it.
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    }
    dropped.push(anchor.period);
  }
  return { dropped, held: false, pending_export };
}

function cutoffPeriod(now: string, retentionMonths: number): string {
  const year = Number(now.slice(0, 4));
  const month = Number(now.slice(5, 7));
  const total = year * 12 + (month - 1) - retentionMonths;
  const cutYear = Math.floor(total / 12);
  const cutMonth = (total % 12) + 1;
  return `${cutYear}-${String(cutMonth).padStart(2, "0")}`;
}

export interface PartitionReport {
  created: string[];
  /** Existing partitions found mis-owned and re-owned this run, oldest first. */
  reowned: string[];
  through: string;
}

/**
 * Provision monthly partitions from the newest existing one through
 * `ahead_months` past the clock. Without a partition an insert fails and rolls
 * back the business write with it.
 *
 * Requires an administrator connection that is a member of
 * `kernel_audit_operator`: creating needs the parent's owner, and re-owning
 * needs to be able to become the new owner. The operator alone is refused.
 */
export async function provisionPartitions(
  client: SqlClient,
  opts: { now: string; ahead_months: number; owner?: string },
): Promise<PartitionReport> {
  // A role name cannot be a parameter (`ARCH-06`): it is one bare lowercase
  // identifier, refused before any statement runs.
  const owner = assertIdentifier(opts.owner ?? "kernel_audit_operator", "audit partition owner role");
  if (!Number.isInteger(opts.ahead_months) || opts.ahead_months < 0) {
    throw new Error(
      `provisionPartitions: ahead_months must be a non-negative integer, got ${opts.ahead_months}`,
    );
  }

  const existing = await existingPartitions(client);
  const latest = existing.map((partition) => partition.period).sort().at(-1);
  const current = periodOf(opts.now);
  const startIndex = latest === undefined ? monthIndex(current) : monthIndex(latest) + 1;
  const endIndex = Math.max(
    monthIndex(current) + opts.ahead_months,
    latest === undefined ? -1 : monthIndex(latest),
  );

    // Repair before create: `OWNER TO` cannot ride `CREATE TABLE … PARTITION
    // OF`, so a crash between the two leaves a mis-owned partition that
    // retention could never drop. Re-owning here makes it self-heal.
  const reowned: string[] = [];
  for (const partition of existing) {
    if (partition.owner === owner) continue;
    const table = assertTableName(`kernel.${partition.name}`, "audit partition");
    // eslint-disable-next-line actionspace/migrations-through-runner -- AUD-15a: a period's partition is dropped whole once anchored and exported, and made ahead of need by this job, so no migration can name it
    await client.query(`ALTER TABLE ${table} OWNER TO ${owner}`);
    reowned.push(partition.period);
  }

  const created: string[] = [];
  for (let index = startIndex; index <= endIndex; index += 1) {
    const period = periodFromIndex(index);
    // A name cannot be a parameter (`ARCH-06`): the table passes
    // `assertTableName` and the owner passed `assertIdentifier` above. DDL
    // takes no parameters, so the two bound literals are interpolated;
    // `partitionBounds` computes them from the validated period.
    const bounds = partitionBounds(period);
    const table = assertTableName(`kernel.audit_log_${period.replace("-", "_")}`, "audit partition");
    await client.query(
      // eslint-disable-next-line actionspace/no-sql-interpolation, actionspace/migrations-through-runner -- DDL takes no parameters: the two bound literals are computed by partitionBounds from the validated period; AUD-15a: a period's partition is dropped whole once anchored and exported, and made ahead of need by this job, so no migration can name it
      `CREATE TABLE IF NOT EXISTS ${table} PARTITION OF kernel.audit_log ` +
        `FOR VALUES FROM ('${bounds.from}') TO ('${bounds.to}')`,
    );
    // `DROP TABLE` checks ownership and retention runs as the operator, so
    // the partition is the operator's from creation.
    // eslint-disable-next-line actionspace/migrations-through-runner -- AUD-15a: a period's partition is dropped whole once anchored and exported, and made ahead of need by this job, so no migration can name it
    await client.query(`ALTER TABLE ${table} OWNER TO ${owner}`);
    created.push(period);
  }

  return { created, reowned, through: periodFromIndex(endIndex) };
}

interface ExistingPartition {
  name: string;
  period: string;
  owner: string;
}

/** Every `YYYY-MM` partition of `kernel.audit_log` with its current owner. */
async function existingPartitions(client: SqlClient): Promise<ExistingPartition[]> {
  const rows = await client.query(
    `SELECT c.relname AS name, c.relowner::regrole::text AS owner FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.oid = 'kernel.audit_log'::regclass`,
  );
  const partitions: ExistingPartition[] = [];
  for (const row of rows.rows) {
    const { name, owner } = row as { name: string; owner: string };
    const match = /^audit_log_(\d{4})_(\d{2})$/.exec(String(name));
    if (match !== null) partitions.push({ name: String(name), period: `${match[1]}-${match[2]}`, owner });
  }
  return partitions;
}

export interface AuditOpsReport {
  period: string;
  /** Every period this run anchored, oldest first; more than one after a missed schedule. */
  anchored: string[];
  anchor: AnchorReport;
  verification: VerificationReport;
  retention: RetentionReport;
}

/**
 * Complete periods up to the previous month with no anchor yet, oldest first,
 * floored at the log's earliest row, so a missed schedule catches up.
 */
export async function unanchoredCompletePeriods(
  client: SqlClient,
  now: string,
): Promise<string[]> {
  const lastIndex = monthIndex(previousCompletePeriod(now));
  // UTC, like every other period computation here; the session time zone
  // could read a first-of-month row as the previous month.
  const earliest = await client.query(
    `SELECT to_char(min(ts) AT TIME ZONE 'UTC', 'YYYY-MM') AS period FROM kernel.audit_log`,
  );
  const earliestPeriod = (earliest.rows[0] as { period: string | null } | undefined)?.period ?? null;
  const startIndex =
    earliestPeriod === null ? lastIndex : Math.min(monthIndex(earliestPeriod), lastIndex);

  const anchored = new Set(
    (await client.query(`SELECT period FROM kernel.audit_anchors`)).rows.map((row) =>
      String((row as { period: string }).period),
    ),
  );

  const missing: string[] = [];
  for (let index = startIndex; index <= lastIndex; index += 1) {
    const period = periodFromIndex(index);
    if (!anchored.has(period)) missing.push(period);
  }
  return missing;
}

/**
 * The scheduled audit-maintenance run (`AUD-14`, `AUD-15a`). Order is the
 * control: anchor every unanchored complete period, then verify (a failure sets
 * `verification_failed`), then retention, which reads that flag. Failures throw.
 */
export async function runAuditOps(
  client: SqlClient,
  opts: RetentionOptions,
): Promise<AuditOpsReport> {
  const period = previousCompletePeriod(opts.now);

  const anchored: string[] = [];
  for (const candidate of await unanchoredCompletePeriods(client, opts.now)) {
    await anchorPeriod(client, candidate);
    anchored.push(candidate);
  }
  const anchor = await anchorPeriod(client, period);

  const verification = await verifyFromLastAnchor(client);
  const retention = await runRetention(client, {
    now: opts.now,
    retention_months: opts.retention_months,
    build_stamp: opts.build_stamp,
    ...(opts.prune_reason ? { prune_reason: opts.prune_reason } : {}),
  });
  return { period, anchored, anchor, verification, retention };
}
