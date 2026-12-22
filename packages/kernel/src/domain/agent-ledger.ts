/**
 * The agent ledger (as-fsy.5, as-8wp.4, `CAP-18b`): the kernel's hard ceiling
 * on what cloud agents spend and do across every app they act in. A reserve
 * books a model round's ceiling, an agent sandbox run's or a mandated act's
 * amounts and count against every bucket it touches at once, or against none,
 * so concurrent reservations in any number of apps never pass a bucket's
 * limit; settle replaces the hold with the outcome; release frees it, or,
 * marked indeterminate, keeps it until a reconcile outcome (`DATA-14`).
 * Amounts are integer micro-units (`DATA-12`) per currency and counts; rows
 * are identifiers and amounts only (`SEC-05`). A bucket's key carries its
 * direction (`CAP-18c`): a money act books `out`, `in` or `refund`, so a
 * mandate's caps per direction are separate buckets; everything else books
 * `out`.
 *
 * Which buckets a reservation books is `planAgentLedgerReservation`'s, shared
 * with the in-memory stand-in: a model round its cloud agent's UTC-day bucket;
 * an act its mandate's (keyed on the chain), grantor's and organisation's; a
 * sandbox run its organisation's; a model round or sandbox run under a
 * mandated envelope also the mandate's its envelope names (`mandate_id`),
 * grantor's and organisation's; any of them with a parent task id that
 * task's, under the reserving app (`agentTaskBucketSubject`). A grantor or organisation with no `kernel.agent_budget` row in a
 * dimension the reservation needs refuses it.
 *
 * Every function runs on the caller's transaction: the invocation's unit, so
 * the ledger's rows and the audit row commit together (`AUD-10`), or the
 * recovery drain's own. Locks are taken in one order: the operation's
 * advisory lock, then buckets by natural key on a reserve; the reservation,
 * then its buckets by natural key on a settle or release. So two calls never
 * wait on each other in a cycle.
 */

import { AGENT_LEDGER_COUNT_CURRENCY, Conflict, Forbidden, MICRO_PER_MINOR, NotFound } from "@yourfriendaaron/capability";
import type {
  Logger,
  MoneyDirection,
  AgentBudgetKind,
  AgentBudgetRow,
  AgentLedgerBucketKind,
  AgentLedgerCalendarWindow,
  AgentLedgerFacts,
  AgentLedgerWindow,
  AgentMitigation,
  AgentReserveInput,
  AgentTaskBucketRow,
  MandateCap,
  MandateEntry,
  MandateGrant,
  PlannedBucket,
  ReserveVerdict,
} from "@yourfriendaaron/capability";
import { agentLedgerBucketFits, agentLedgerRetryAfter, agentReservationDimensions, liveAuthorityVerdict, planAgentLedgerReservation } from "@yourfriendaaron/capability";
import type { MandateState } from "../db/agents/mandates.js";
import type { KernelDatabase, SqlClient } from "../db-client.js";
import { inTransaction } from "../db-client.js";
import { ulid } from "../id/ulid.js";

/**
 * The recovery drain's timing (`ARCH-22a`, `ARCH-22d`, `ARCH-22g`). A round
 * settles or releases when its invocation ends, which is by its deadline plus
 * the app's call to the kernel (its fetch budget, retry included). Recovery
 * waits `window_seconds` past the deadline, so it never races a round's own
 * settle; the kernel's `tick` runs it, so a release lands up to one period
 * plus the jitter and one missed run later. A late release only keeps budget
 * held longer: no act is lost or taken by it. A reservation marked
 * indeterminate is never the drain's: only a reconcile outcome resolves it.
 */
export const AGENT_LEDGER_RECOVERY = Object.freeze({
  /** The settled window (spec, "Recovery window"): release one hour after the round's deadline. */
  window_seconds: 60 * 60,
  /** The app's worst case to settle after its deadline: the kernel client's 10 s budget, with margin. */
  settle_worst_case_seconds: 60,
  /** Reservations one drain run releases at most; the rest are owed to the next tick. */
  run_limit: 500,
});

const RESERVATION_PREFIX = "rsv_";
const BUCKET_PREFIX = "lbk_";

/** The largest amount the ledger counts: a JS safe integer, well inside the `bigint` columns. */
export const MAX_LEDGER_MICRO = Number.MAX_SAFE_INTEGER;

/** A `bigint` column arrives from the driver as text. */
function micro(value: unknown): bigint {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "bigint") return value;
  throw new Error("kernel: the agent ledger read an amount that is not a whole number of micro-units (DATA-12).");
}

function microOrNull(value: unknown): bigint | null {
  return value === null || value === undefined ? null : micro(value);
}

function instant(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/** Sets a cloud agent's model budget per UTC day: its definition's `limits.model_budget_per_day_micro`. */
export async function setAgentModelBudget(
  client: SqlClient,
  input: { agent_sub: string; currency: string; per_day_micro: number; now: Date },
): Promise<void> {
  if (!Number.isSafeInteger(input.per_day_micro) || input.per_day_micro < 0) {
    throw new Error("kernel: a model budget is a non-negative whole number of micro-units (DATA-12).");
  }
  await client.query(
    `INSERT INTO kernel.agent_model_budget (agent_sub, currency, per_day_micro, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (agent_sub, currency) DO UPDATE SET per_day_micro = EXCLUDED.per_day_micro, updated_at = EXCLUDED.updated_at`,
    [input.agent_sub, input.currency, String(input.per_day_micro), input.now],
  );
}

export interface AgentBudgetInput {
  kind: AgentBudgetKind;
  subject: string;
  window_kind: AgentLedgerCalendarWindow;
  /** `XXX` for a count. */
  currency: string;
  limit_micro?: number;
  limit_count?: number;
  updated_by: string;
  now: Date;
}

/**
 * Sets a grantor's or organisation's budget for one window (`set_agent_budget`):
 * money in a currency, or a count under `XXX`. The next reservation booking
 * that bucket takes the new limit.
 */
export async function setAgentBudget(client: SqlClient, input: AgentBudgetInput): Promise<AgentBudgetRow> {
  const counting = input.currency === AGENT_LEDGER_COUNT_CURRENCY;
  const limit_micro = counting ? null : (input.limit_micro ?? null);
  const limit_count = counting ? (input.limit_count ?? null) : null;
  await client.query(
    `INSERT INTO kernel.agent_budget (kind, subject, window_kind, currency, limit_micro, limit_count, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (kind, subject, window_kind, currency)
     DO UPDATE SET limit_micro = EXCLUDED.limit_micro, limit_count = EXCLUDED.limit_count,
                   updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
    [
      input.kind,
      input.subject,
      input.window_kind,
      input.currency,
      limit_micro === null ? null : String(limit_micro),
      limit_count === null ? null : String(limit_count),
      input.updated_by,
      input.now,
    ],
  );
  return { kind: input.kind, subject: input.subject, window_kind: input.window_kind, currency: input.currency, limit_micro, limit_count };
}

/**
 * A task bucket's subject: the orchestrator task under the app that opened
 * it. Task ids are the app's own, so two apps' tasks of one id never share
 * an allowance, and no app books another's (`CAP-18b`). The app is always
 * the authenticated caller's, never the input's; an app name holds no `/`.
 */
export function agentTaskBucketSubject(app: string, task_id: string): string {
  return `${app}/${task_id}`;
}

/**
 * Opens an orchestrator task's bucket: the allowance its workers' reservations
 * book (`CAP-18b`), under the calling app. The worker-task route calls it; a
 * reservation naming a parent task with no bucket in a dimension it needs is
 * refused. An open bucket keeps its limits, whatever day it opened: a
 * reservation books every one the task holds, so a second open of its window
 * kind and currency opens and widens nothing. The lock makes concurrent first
 * opens on two days one, which the key, naming the day, does not.
 */
export async function openAgentTaskBucket(
  client: SqlClient,
  input: { app: string; task_id: string; window_kind: AgentLedgerWindow; window_start: string; currency: string; limit_micro: number; limit_count: number | null; now: Date },
): Promise<void> {
  const subject = agentTaskBucketSubject(input.app, input.task_id);
  // Held to the end of the caller's transaction: a concurrent open reads the committed bucket.
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`agent_task_bucket:${subject}:${input.currency}`]);
  await client.query(
    `INSERT INTO kernel.agent_ledger_bucket (id, kind, subject, window_kind, window_start, currency, limit_micro, limit_count, direction)
     SELECT $1, 'task', $2::text, $3::text, $4::date, $5::text, $6::bigint, $7::bigint, 'out'
      WHERE NOT EXISTS (
              SELECT 1 FROM kernel.agent_ledger_bucket
               WHERE kind = 'task' AND subject = $2::text AND window_kind = $3::text AND currency = $5::text AND direction = 'out'
            )
     ON CONFLICT (kind, subject, window_kind, window_start, currency, direction) DO NOTHING`,
    [
      `${BUCKET_PREFIX}${ulid(input.now.getTime())}`,
      subject,
      input.window_kind,
      input.window_start,
      input.currency,
      String(input.limit_micro),
      input.limit_count === null ? null : String(input.limit_count),
    ],
  );
}

/** The kernel's own fields a reserve adds to the app's input. */
export type ReserveInput = AgentReserveInput & { now: Date };

/** What the ledger knows that the reservation's buckets depend on, read before any bucket is locked. */
async function readFacts(client: SqlClient, input: ReserveInput): Promise<AgentLedgerFacts & { rounds_exhausted: boolean }> {
  const kind = input.kind ?? "model_round";
  let model_budget_micro: number | undefined;
  if (input.kind === undefined || input.kind === "model_round") {
    const { rows } = await client.query(
      `SELECT per_day_micro::text AS per_day_micro FROM kernel.agent_model_budget WHERE agent_sub = $1 AND currency = $2`,
      [input.agent_sub, input.currency],
    );
    if (rows[0] !== undefined) model_budget_micro = Number(micro(rows[0]["per_day_micro"]));
  }
  // The envelope's organisation and, mandated, the mandate it was opened on (`agent_envelope.mandate_id`).
  const { rows: envelopeRows } = await client.query(`SELECT tenant, mandate_id, mitigation_reservation_id FROM kernel.agent_envelope WHERE id = $1`, [
    input.envelope_id,
  ]);
  const envelopeMandate = envelopeRows[0]?.["mandate_id"];
  const mitigationRefund = input.kind === "act" && input.money?.mitigation === true;
  let mandate: AgentLedgerFacts["mandate"];
  let rounds_exhausted = false;
  if (input.kind === "act" || (typeof envelopeMandate === "string" && envelopeMandate !== "")) {
    // An act names its mandate. A model round or sandbox run under a mandated
    // envelope books under the active mandate of the envelope's chain, which
    // a replacement the running task still stands under heads (`CAP-31b`).
    const { rows } = await client.query(
      input.kind === "act"
        ? `SELECT m.chain_id, m.grantor_sub, m.agent_ids, m.state, m.not_before, m.not_after, m."grant"->'caps' AS caps,
                  m."grant"->'entries' AS entries, m."grant"->'task_limits' AS task_limits, c.not_before AS chain_not_before,
                  (SELECT e.chain_id FROM kernel.mandate e WHERE e.id = $2) AS envelope_chain_id
             FROM kernel.mandate m JOIN kernel.mandate c ON c.id = m.chain_id
            WHERE m.id = $1`
        : `SELECT m.chain_id, m.grantor_sub, m.agent_ids, m.state, m.not_before, m.not_after, m."grant"->'caps' AS caps,
                  m."grant"->'entries' AS entries, m."grant"->'task_limits' AS task_limits, c.not_before AS chain_not_before,
                  m.chain_id AS envelope_chain_id
             FROM kernel.mandate o
             JOIN kernel.mandate m ON m.chain_id = o.chain_id AND m.state = 'active'
             JOIN kernel.mandate c ON c.id = m.chain_id
            WHERE o.id = $1
            ORDER BY (m.id = o.id) DESC, m.signed_at DESC
            LIMIT 1`,
      input.kind === "act" ? [input.mandate_id, typeof envelopeMandate === "string" ? envelopeMandate : null] : [envelopeMandate],
    );
    const row = rows[0];
    // `IDN-15`: one past `not_after` stands for no reserve, though the tick has yet to mark it expired.
    const live = liveAuthorityVerdict(
      {
        mandate:
          row === undefined
            ? undefined
            : {
                state: row["state"] as MandateState,
                not_before: instant(row["not_before"]),
                not_after: instant(row["not_after"]),
                agent_ids: row["agent_ids"] as string[],
              },
      },
      { at: input.now, agent_sub: input.agent_sub, point: "reserve", ...(mitigationRefund ? { mitigation: true } : {}) },
    );
    if (row === undefined || live.kind === "refused") throw new Forbidden("business_rule", "The mandate is not active, or does not cover this cloud agent.");
    // An act books under its own envelope's mandate chain, never another one the app names (`IDN-14c`).
    if (row["envelope_chain_id"] !== row["chain_id"]) throw new Forbidden("business_rule", "The act names a mandate outside its envelope's chain.");
    if (mitigationRefund) {
      // A mitigation refund stands on its envelope's recorded mitigation: that act's chain, and a capability it grants (`CAP-31c`).
      const { rows: cleaned } = await client.query(
        `SELECT mandate_chain_id, state, mitigation FROM kernel.agent_ledger_reservation WHERE id = $1`,
        [envelopeRows[0]?.["mitigation_reservation_id"] ?? null],
      );
      const recorded = cleaned[0]?.["mitigation"] as AgentMitigation | null | undefined;
      const capability = input.kind === "act" ? input.capability : undefined;
      if (
        cleaned[0]?.["mandate_chain_id"] !== row["chain_id"] ||
        cleaned[0]?.["state"] === "released" ||
        // The refund books under the envelope's own mandate, never another begun member of the chain.
        input.mandate_id !== envelopeMandate ||
        capability === undefined ||
        !(recorded?.capabilities ?? []).includes(capability)
      ) {
        throw new Forbidden("business_rule", "A mitigation refund runs under a mitigation envelope whose act grants it.");
      }
    }
    const entries = ((row["entries"] ?? []) as MandateEntry[]).map((entry) => ({
      capability: entry.capability,
      ...(entry.per_act === undefined ? {} : { per_act: entry.per_act }),
      ...(entry.frequency === undefined ? {} : { frequency: entry.frequency }),
      caps: entry.caps,
      mitigation: entry.mitigation,
    }));
    if (input.kind === "act" && input.mitigation !== undefined) {
      // The mitigation authority recorded is what the signed entry grants, never more (`CAP-31c`).
      const granted = new Set(entries.find((entry) => entry.capability === input.capability)?.mitigation ?? []);
      if (!input.mitigation.capabilities.every((name) => granted.has(name))) {
        throw new Forbidden("business_rule", "The act records mitigation its mandate entry does not grant.");
      }
    }
    mandate = {
      chain_id: String(row["chain_id"]),
      grantor_sub: String(row["grantor_sub"]),
      chain_not_before: instant(row["chain_not_before"]),
      not_after: instant(row["not_after"]),
      caps: (row["caps"] ?? []) as MandateCap[],
      entries,
    };
    const limits = row["task_limits"] as MandateGrant["task_limits"] | null;
    if (kind === "model_round" && limits !== null) {
      // `task_limits.max_rounds_per_task`: a task's model rounds, counted on its envelope.
      const { rows: rounds } = await client.query(
        `SELECT count(*)::int AS n FROM kernel.agent_ledger_reservation
          WHERE envelope_id = $1 AND kind = 'model_round' AND state <> 'released'`,
        [input.envelope_id],
      );
      if (Number(rounds[0]?.["n"] ?? 0) >= limits.max_rounds_per_task) rounds_exhausted = true;
    }
  }
  let organisation: string | undefined;
  if (kind !== "model_round" || mandate !== undefined) {
    organisation = envelopeRows[0] === undefined ? undefined : String(envelopeRows[0]["tenant"]);
  }
  let budgets: AgentBudgetRow[] = [];
  if (kind !== "model_round" || mandate !== undefined) {
    const { rows } = await client.query(
      `SELECT kind, subject, window_kind, currency, limit_micro::text AS limit_micro, limit_count::text AS limit_count
         FROM kernel.agent_budget
        WHERE (kind = 'grantor' AND subject = $1) OR (kind = 'organisation' AND subject = $2)`,
      [mandate?.grantor_sub ?? null, organisation ?? null],
    );
    budgets = rows.map((row) => ({
      kind: row["kind"] as AgentBudgetKind,
      subject: String(row["subject"]),
      window_kind: row["window_kind"] as AgentLedgerCalendarWindow,
      currency: String(row["currency"]),
      limit_micro: row["limit_micro"] === null ? null : Number(micro(row["limit_micro"])),
      limit_count: row["limit_count"] === null ? null : Number(micro(row["limit_count"])),
    }));
  }
  let task_buckets: AgentTaskBucketRow[] = [];
  if (input.parent_task_id !== undefined) {
    const { rows } = await client.query(
      `SELECT window_kind, to_char(window_start, 'YYYY-MM-DD') AS window_start, currency,
              limit_micro::text AS limit_micro, limit_count::text AS limit_count
         FROM kernel.agent_ledger_bucket WHERE kind = 'task' AND subject = $1 AND direction = 'out'`,
      [input.parent_task_id],
    );
    task_buckets = rows.map((row) => ({
      window_kind: row["window_kind"] as AgentLedgerWindow,
      window_start: String(row["window_start"]),
      currency: String(row["currency"]),
      limit_micro: Number(micro(row["limit_micro"])),
      limit_count: row["limit_count"] === null ? null : Number(micro(row["limit_count"])),
    }));
  }
  return {
    ...(model_budget_micro === undefined ? {} : { model_budget_micro }),
    ...(mandate === undefined ? {} : { mandate }),
    organisation,
    budgets,
    task_buckets,
    rounds_exhausted,
  };
}

/** The reservation row's own columns for each kind; `round_deadline` is every kind's deadline. */
function reservationColumns(input: ReserveInput): {
  kind: "model_round" | "sandbox" | "act";
  currency: string;
  amount_micro: number;
  count: number;
  exposure_micro: number;
  deadline: Date;
  payload_hash: string | null;
  mitigation: AgentMitigation | null;
} {
  const { amounts, count } = agentReservationDimensions(input);
  const first = [...amounts.entries()][0];
  const base = { currency: first?.[0] ?? AGENT_LEDGER_COUNT_CURRENCY, amount_micro: first?.[1] ?? 0, count };
  if (input.kind === "sandbox") {
    return { ...base, kind: "sandbox", exposure_micro: 0, deadline: input.wall_clock_deadline, payload_hash: null, mitigation: null };
  }
  if (input.kind === "act") {
    return {
      ...base,
      kind: "act",
      exposure_micro: input.exposure_micro,
      deadline: input.effect_deadline,
      payload_hash: input.payload_hash,
      mitigation: input.mitigation ?? null,
    };
  }
  return { ...base, kind: "model_round", exposure_micro: 0, deadline: input.round_deadline, payload_hash: null, mitigation: null };
}

/**
 * Books the reservation against every bucket it touches, or refuses. A repeat
 * of an `operation_id` answers the reservation it booked: concurrent repeats
 * wait on one advisory lock, so only one books. A repeat holds until an hour
 * past its own deadline, since its call runs after it. A repeat with another payload
 * (an act's payload hash; another kind's agent, app, currency, amount or
 * count; another task) is `409 conflict`, never a second reservation
 * (`CAP-31a`). A repeat of one that settled is `409 conflict` too: the
 * operation took effect, so the caller does not run it again. A repeat of one
 * released (a rollback, or recovery) books afresh as a new reservation,
 * planned and checked against every bucket under its lock as a first reserve
 * is.
 */
export async function reserveAgentModelSpend(client: SqlClient, input: ReserveInput): Promise<ReserveVerdict> {
  // Held to the end of the caller's transaction: a concurrent repeat reads the committed row.
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`agent_ledger:${input.operation_id}`]);
  const columns = reservationColumns(input);
  const releaseAfter = new Date(columns.deadline.getTime() + AGENT_LEDGER_RECOVERY.window_seconds * 1000);
  const prior = await client.query(
    `SELECT id, kind, agent_sub, app, task_id, currency, amount_micro::text AS amount_micro, count::text AS count, payload_hash, state
       FROM kernel.agent_ledger_reservation WHERE operation_id = $1 FOR UPDATE`,
    [input.operation_id],
  );
  const found = prior.rows[0];
  if (found !== undefined) {
    const same =
      found["kind"] === columns.kind &&
      found["agent_sub"] === input.agent_sub &&
      found["app"] === input.app &&
      (found["task_id"] ?? null) === (input.task_id ?? null) &&
      (columns.kind === "act"
        ? found["payload_hash"] === columns.payload_hash
        : found["currency"] === columns.currency &&
          micro(found["amount_micro"]) === BigInt(columns.amount_micro) &&
          micro(found["count"]) === BigInt(columns.count));
    if (!same) {
      throw new Conflict("operation_reused", "this operation id was reserved with another payload");
    }
    if (found["state"] === "settled") throw new Conflict("operation_settled", "this business operation already took effect");
    if (found["state"] === "reserved") {
      await client.query(
        `UPDATE kernel.agent_ledger_reservation SET round_deadline = $2, release_after = $3 WHERE id = $1 AND round_deadline < $2`,
        [found["id"], columns.deadline, releaseAfter],
      );
      return { ok: true, reservation_id: String(found["id"]) };
    }
  }
  const rebooked = found === undefined ? undefined : String(found["id"]);

  // The parent task is read and booked under the reserving app, which the route holds to the caller's binding (`CAP-18b`).
  const scoped: ReserveInput =
    input.parent_task_id === undefined ? input : { ...input, parent_task_id: agentTaskBucketSubject(input.app, input.parent_task_id) };
  const facts = await readFacts(client, scoped);
  if (facts.rounds_exhausted) {
    return { ok: false, reason: "budget_exhausted", retry_after_seconds: agentLedgerRetryAfter([], input.now) };
  }
  const plan = planAgentLedgerReservation(scoped, facts, input.now);
  if (!plan.ok) {
    if (plan.outside !== undefined) throw new Forbidden("business_rule", plan.outside);
    return { ok: false, reason: "budget_exhausted", retry_after_seconds: plan.retry_after_seconds };
  }

  const bucketIds: string[] = [];
  const refused: PlannedBucket[] = [];
  for (const bucket of plan.buckets) {
    const key = [bucket.kind, bucket.subject, bucket.window_kind, bucket.window_start, bucket.currency, bucket.direction];
    // A task bucket is its orchestrator's, booked as it stands; any other upsert refreshes its limits.
    const { rows } = bucket.existing
      ? await client.query(
          `SELECT id, limit_micro::text AS limit_micro, limit_count::text AS limit_count,
                  reserved_micro::text AS reserved_micro, settled_micro::text AS settled_micro,
                  reserved_count::text AS reserved_count, settled_count::text AS settled_count
             FROM kernel.agent_ledger_bucket
            WHERE kind = $1 AND subject = $2 AND window_kind = $3 AND window_start = $4::date AND currency = $5 AND direction = $6
            FOR UPDATE`,
          key,
        )
      : await client.query(
          `INSERT INTO kernel.agent_ledger_bucket (id, kind, subject, window_kind, window_start, currency, direction, limit_micro, limit_count)
           VALUES ($7, $1, $2, $3, $4::date, $5, $6, $8, $9)
           ON CONFLICT (kind, subject, window_kind, window_start, currency, direction)
           DO UPDATE SET limit_micro = EXCLUDED.limit_micro, limit_count = EXCLUDED.limit_count
           RETURNING id, limit_micro::text AS limit_micro, limit_count::text AS limit_count,
                     reserved_micro::text AS reserved_micro, settled_micro::text AS settled_micro,
                     reserved_count::text AS reserved_count, settled_count::text AS settled_count`,
          [
            ...key,
            `${BUCKET_PREFIX}${ulid(input.now.getTime())}`,
            String(bucket.limit_micro),
            bucket.limit_count === null ? null : String(bucket.limit_count),
          ],
        );
    const row = rows[0];
    if (row === undefined) throw new Error("kernel: the agent ledger's bucket lock returned no row.");
    bucketIds.push(String(row["id"]));
    const held = {
      limit_micro: micro(row["limit_micro"]),
      limit_count: microOrNull(row["limit_count"]),
      reserved_micro: micro(row["reserved_micro"]),
      settled_micro: micro(row["settled_micro"]),
      reserved_count: micro(row["reserved_count"]),
      settled_count: micro(row["settled_count"]),
    };
    if (!agentLedgerBucketFits(held, bucket)) refused.push(bucket);
  }
  if (refused.length > 0) {
    return { ok: false, reason: "budget_exhausted", retry_after_seconds: agentLedgerRetryAfter(refused, input.now) };
  }

  const reservation_id = `${RESERVATION_PREFIX}${ulid(input.now.getTime())}`;
  // The released one keeps its row and bookings under `<operation_id>~<its id>`, so the operation books afresh.
  if (rebooked !== undefined) {
    await client.query(`UPDATE kernel.agent_ledger_reservation SET operation_id = operation_id || '~' || id WHERE id = $1`, [rebooked]);
  }
  await client.query(
    `INSERT INTO kernel.agent_ledger_reservation
       (id, operation_id, agent_sub, envelope_id, app, currency, amount_micro, round_deadline, release_after, state, correlation_id, created_at,
        kind, mandate_chain_id, count, exposure_micro, payload_hash, mitigation, task_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'reserved', $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [
      reservation_id,
      input.operation_id,
      input.agent_sub,
      input.envelope_id,
      input.app,
      columns.currency,
      String(columns.amount_micro),
      columns.deadline,
      releaseAfter,
      input.correlation_id,
      input.now,
      columns.kind,
      columns.kind === "act" ? (facts.mandate?.chain_id ?? null) : null,
      String(columns.count),
      String(columns.exposure_micro),
      columns.payload_hash,
      columns.mitigation === null ? null : JSON.stringify(columns.mitigation),
      input.task_id ?? null,
    ],
  );
  await client.query(
    `INSERT INTO kernel.agent_ledger_reservation_bucket (reservation_id, bucket_id, amount_micro, count)
     SELECT $1, b.id, b.amount_micro, b.count FROM unnest($2::text[], $3::bigint[], $4::bigint[]) AS b (id, amount_micro, count)`,
    [reservation_id, bucketIds, plan.buckets.map((b) => String(b.amount_micro)), plan.buckets.map((b) => String(b.count))],
  );
  await client.query(
    `UPDATE kernel.agent_ledger_bucket b
        SET reserved_micro = b.reserved_micro + rb.amount_micro, reserved_count = b.reserved_count + rb.count
       FROM kernel.agent_ledger_reservation_bucket rb
      WHERE rb.bucket_id = b.id AND rb.reservation_id = $1`,
    [reservation_id],
  );
  return { ok: true, reservation_id };
}

interface HeldReservation {
  id: string;
  app: string;
  state: "reserved" | "settled" | "released";
  currency: string;
  count: bigint;
  indeterminate: boolean;
}

/** The reservation, row-locked; absent, or another app's, it is not found (`AUTHZ-04`). */
async function lockReservation(client: SqlClient, reservation_id: string, app: string | undefined): Promise<HeldReservation> {
  const { rows } = await client.query(
    `SELECT id, app, state, currency, count::text AS count, indeterminate
       FROM kernel.agent_ledger_reservation WHERE id = $1 FOR UPDATE`,
    [reservation_id],
  );
  const row = rows[0];
  if (row === undefined || (app !== undefined && row["app"] !== app)) {
    throw new NotFound("kernel.agent_ledger_reservation", reservation_id);
  }
  return {
    id: String(row["id"]),
    app: String(row["app"]),
    state: row["state"] as HeldReservation["state"],
    currency: String(row["currency"]),
    count: micro(row["count"]),
    indeterminate: row["indeterminate"] === true,
  };
}

/**
 * Moves the reservation's buckets: each one's own booking off its reserved
 * counters when `held`, and the settled amount in its currency (a count, on a
 * count bucket; `null`, what that bucket booked) onto its settled counters.
 */
async function moveBuckets(
  client: SqlClient,
  reservation_id: string,
  held: boolean,
  settled: ReadonlyMap<string, bigint>,
  settledCount: bigint | null,
): Promise<void> {
  // Locked by natural key, the one order a reserve, a settle, a release and the drain all take.
  await client.query(
    `SELECT b.id FROM kernel.agent_ledger_bucket b
       JOIN kernel.agent_ledger_reservation_bucket rb ON rb.bucket_id = b.id
      WHERE rb.reservation_id = $1
      ORDER BY b.kind COLLATE "C", b.subject COLLATE "C", b.window_kind COLLATE "C", b.window_start, b.currency COLLATE "C", b.direction COLLATE "C"
      FOR UPDATE OF b`,
    [reservation_id],
  );
  await client.query(
    `UPDATE kernel.agent_ledger_bucket b
        SET reserved_micro = b.reserved_micro - CASE WHEN $2 THEN rb.amount_micro ELSE 0 END,
            reserved_count = b.reserved_count - CASE WHEN $2 THEN rb.count ELSE 0 END,
            settled_micro = b.settled_micro + CASE WHEN b.currency = $5 THEN 0 ELSE COALESCE(($3::jsonb ->> b.currency)::bigint, 0) END,
            settled_count = b.settled_count + CASE WHEN b.currency = $5 THEN COALESCE($4::bigint, rb.count) ELSE 0 END
       FROM kernel.agent_ledger_reservation_bucket rb
      WHERE rb.bucket_id = b.id AND rb.reservation_id = $1`,
    [
      reservation_id,
      held,
      JSON.stringify(Object.fromEntries([...settled].map(([currency, amount]) => [currency, String(amount)]))),
      settledCount === null ? null : String(settledCount),
      AGENT_LEDGER_COUNT_CURRENCY,
    ],
  );
}

/** What the reservation booked in each currency, from its money buckets. */
async function reservedAmounts(client: SqlClient, reservation_id: string): Promise<Map<string, bigint>> {
  const { rows } = await client.query(
    `SELECT b.currency, max(rb.amount_micro)::text AS amount_micro
       FROM kernel.agent_ledger_reservation_bucket rb JOIN kernel.agent_ledger_bucket b ON b.id = rb.bucket_id
      WHERE rb.reservation_id = $1 AND b.currency <> $2
      GROUP BY b.currency`,
    [reservation_id, AGENT_LEDGER_COUNT_CURRENCY],
  );
  return new Map(rows.map((row) => [String(row["currency"]), micro(row["amount_micro"])]));
}

export interface SettleInput {
  reservation_id: string;
  app: string;
  /** In the reservation's currency. */
  amount_micro?: number;
  /** Per currency, for an act moving more than one. */
  amounts?: readonly { currency: string; amount_micro: number }[];
  /** Absent, the reserved count. */
  count?: number;
  /** A money act's final total as the vendor reports it, in minor units (`CAP-18c`); not with `amount_micro` or `amounts`. */
  vendor_total?: { currency: string; amount_minor: number };
  /** Where `money_fee_over_ceiling` goes; absent, nowhere. */
  logger?: Pick<Logger, "internal">;
  correlation_id: string;
  now: Date;
}

/**
 * Replaces the reservation's hold with its outcome: the reported usage, or,
 * with no amount given, what was reserved. Idempotent: a settled reservation
 * answers `unchanged`. A settle that arrives after recovery released the hold
 * still counts its spend, since the model was paid; one for an indeterminate
 * reservation is its reconcile outcome. An amount in a currency the
 * reservation never booked is `409 conflict` and moves nothing: no bucket
 * would count it.
 *
 * A money act settles to the vendor's total in minor units times
 * `MICRO_PER_MINOR`; a total in another currency than the reservation's is
 * `409 conflict` and moves nothing, so the app hands off (`CAP-18c`). A
 * payout's total above what it reserved, amount plus fee ceiling, is
 * recorded as reported and logged `money_fee_over_ceiling`: its buckets then
 * refuse every reserve until they are back under their caps.
 */
export async function settleAgentModelSpend(client: SqlClient, input: SettleInput): Promise<"settled" | "unchanged"> {
  const held = await lockReservation(client, input.reservation_id, input.app);
  if (held.state === "settled") return "unchanged";
  const total = input.vendor_total;
  if (total !== undefined && total.currency !== held.currency) {
    throw new Conflict("currency_mismatch", "the vendor's total is in another currency than the reservation");
  }
  const reserved = await reservedAmounts(client, held.id);
  if (input.amounts?.some((a) => a.amount_micro > 0 && a.currency !== held.currency && !reserved.has(a.currency)) === true) {
    throw new Conflict("currency_mismatch", "a settled amount is in a currency the reservation never booked");
  }
  const settled =
    total !== undefined
      ? new Map([[total.currency, BigInt(total.amount_minor) * BigInt(MICRO_PER_MINOR)]])
      : input.amounts !== undefined
        ? new Map(input.amounts.map((a) => [a.currency, BigInt(a.amount_micro)]))
        : input.amount_micro !== undefined
          ? new Map([[held.currency, BigInt(input.amount_micro)]])
          : reserved;
  if (total !== undefined && (settled.get(total.currency) ?? 0n) > (reserved.get(total.currency) ?? 0n)) {
    const { rows } = await client.query(
      `SELECT b.direction FROM kernel.agent_ledger_reservation_bucket rb JOIN kernel.agent_ledger_bucket b ON b.id = rb.bucket_id
        WHERE rb.reservation_id = $1 LIMIT 1`,
      [held.id],
    );
    if (rows[0]?.["direction"] === "out") {
      input.logger?.internal("money_fee_over_ceiling", { reservation_id: held.id, currency: total.currency, correlation_id: input.correlation_id });
    }
  }
  const settledCount = input.count === undefined ? null : BigInt(input.count);
  await moveBuckets(client, held.id, held.state === "reserved", settled, settledCount);
  await client.query(
    `UPDATE kernel.agent_ledger_reservation SET state = 'settled', indeterminate = false, resolved_at = $2 WHERE id = $1`,
    [held.id, input.now],
  );
  await client.query(
    `INSERT INTO kernel.agent_ledger_settlement (reservation_id, amount_micro, correlation_id, settled_at)
     VALUES ($1, $2, $3, $4)`,
    [held.id, String(settled.get(held.currency) ?? 0n), input.correlation_id, input.now],
  );
  return "settled";
}

/**
 * Frees the reservation's hold. Idempotent: one already settled or released
 * answers `unchanged`. Marked `indeterminate`, it keeps the hold instead and
 * answers `held`: the effect's outcome is unknown (`DATA-14`), so recovery
 * never frees it, and only a reconcile outcome (a settle, or a release
 * without the mark) resolves it.
 */
export async function releaseAgentModelSpend(
  client: SqlClient,
  input: { reservation_id: string; app: string | undefined; reason: "failed" | "recovery"; indeterminate?: boolean; now: Date },
): Promise<"released" | "held" | "unchanged"> {
  const held = await lockReservation(client, input.reservation_id, input.app);
  if (held.state !== "reserved") return "unchanged";
  if (input.indeterminate === true) {
    if (held.indeterminate) return "unchanged";
    await client.query(`UPDATE kernel.agent_ledger_reservation SET indeterminate = true WHERE id = $1`, [held.id]);
    return "held";
  }
  await moveBuckets(client, held.id, true, new Map(), 0n);
  await client.query(
    `UPDATE kernel.agent_ledger_reservation SET state = 'released', indeterminate = false, release_reason = $2, resolved_at = $3 WHERE id = $1`,
    [held.id, input.reason, input.now],
  );
  return "released";
}

/**
 * The recovery drain (`ARCH-22`): releases each reservation still held past
 * its deadline plus the recovery window, oldest first, one per transaction,
 * up to the run limit, skipping any marked indeterminate. `SKIP LOCKED`
 * keeps an overlapping run, and a settle holding the row, from acting on it
 * twice (`ARCH-22g`). Returns how many it released.
 */
export async function recoverAgentModelSpend(
  db: KernelDatabase,
  input: { now: Date; limit?: number },
): Promise<number> {
  const limit = input.limit ?? AGENT_LEDGER_RECOVERY.run_limit;
  let released = 0;
  while (released < limit) {
    const done = await inTransaction(db, async (tx) => {
      const { rows } = await tx.query(
        `SELECT id FROM kernel.agent_ledger_reservation
          WHERE state = 'reserved' AND NOT indeterminate AND release_after <= $1
          ORDER BY release_after, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [input.now],
      );
      const due = rows[0];
      if (due === undefined) return false;
      await releaseAgentModelSpend(tx, { reservation_id: String(due["id"]), app: undefined, reason: "recovery", now: input.now });
      return true;
    });
    if (!done) break;
    released += 1;
  }
  return released;
}

/** One bucket's counters, for the operator and the tests. */
export interface AgentLedgerBucketRow {
  kind: AgentLedgerBucketKind;
  subject: string;
  window_kind: AgentLedgerWindow;
  window_start: string;
  currency: string;
  direction: MoneyDirection;
  limit_micro: bigint;
  limit_count: bigint | null;
  reserved_micro: bigint;
  settled_micro: bigint;
  reserved_count: bigint;
  settled_count: bigint;
}

/** Every bucket of one kind and subject, in natural-key order. */
export async function readAgentLedgerBuckets(
  client: SqlClient,
  input: { kind: AgentLedgerBucketKind; subject: string },
): Promise<AgentLedgerBucketRow[]> {
  const { rows } = await client.query(
    `SELECT kind, subject, window_kind, to_char(window_start, 'YYYY-MM-DD') AS window_start, currency, direction,
            limit_micro::text AS limit_micro, limit_count::text AS limit_count,
            reserved_micro::text AS reserved_micro, settled_micro::text AS settled_micro,
            reserved_count::text AS reserved_count, settled_count::text AS settled_count
       FROM kernel.agent_ledger_bucket WHERE kind = $1 AND subject = $2
      ORDER BY window_kind COLLATE "C", window_start, currency COLLATE "C", direction COLLATE "C"`,
    [input.kind, input.subject],
  );
  return rows.map((row) => ({
    kind: row["kind"] as AgentLedgerBucketKind,
    subject: String(row["subject"]),
    window_kind: row["window_kind"] as AgentLedgerWindow,
    window_start: String(row["window_start"]),
    currency: String(row["currency"]),
    direction: row["direction"] as MoneyDirection,
    limit_micro: micro(row["limit_micro"]),
    limit_count: microOrNull(row["limit_count"]),
    reserved_micro: micro(row["reserved_micro"]),
    settled_micro: micro(row["settled_micro"]),
    reserved_count: micro(row["reserved_count"]),
    settled_count: micro(row["settled_count"]),
  }));
}

/** A cloud agent's UTC-day bucket's money counters, for the operator and the tests. */
/**
 * What is left today of a cloud agent's UTC-day model budget in `currency`:
 * its day bucket's room, read by key, or, before the day's first round has
 * opened it, the whole `kernel.agent_model_budget` limit; `undefined` with
 * no budget set.
 */
export async function agentModelDayRemaining(client: SqlClient, input: { agent_sub: string; currency: string; now: Date }): Promise<number | undefined> {
  const { rows } = await client.query(
    `SELECT (b.limit_micro - b.reserved_micro - b.settled_micro)::text AS left_micro, m.per_day_micro::text AS per_day_micro
       FROM kernel.agent_model_budget m
       LEFT JOIN kernel.agent_ledger_bucket b
         ON b.kind = 'cloud_agent' AND b.subject = m.agent_sub AND b.window_kind = 'utc_day' AND b.window_start = $3::date AND b.currency = m.currency AND b.direction = 'out'
      WHERE m.agent_sub = $1 AND m.currency = $2`,
    [input.agent_sub, input.currency, input.now.toISOString().slice(0, 10)],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  if (row["left_micro"] === null) return Number(micro(row["per_day_micro"]));
  const left = BigInt(String(row["left_micro"]));
  return Number(left > 0n ? left : 0n);
}

export async function readAgentLedgerBucket(
  client: SqlClient,
  input: { agent_sub: string; currency: string; window_start: string },
): Promise<{ limit_micro: bigint; reserved_micro: bigint; settled_micro: bigint } | undefined> {
  const found = (await readAgentLedgerBuckets(client, { kind: "cloud_agent", subject: input.agent_sub })).find(
    (b) => b.window_kind === "utc_day" && b.window_start === input.window_start && b.currency === input.currency && b.direction === "out",
  );
  if (found === undefined) return undefined;
  return { limit_micro: found.limit_micro, reserved_micro: found.reserved_micro, settled_micro: found.settled_micro };
}

/** Settled micro-units in one currency. */
export interface AgentSpendTotal {
  currency: string;
  settled_micro: number;
}

/** One cloud agent's settled spend over a window, and that of each agent task it spent for. */
export interface AgentSpendRow {
  agent_id: string;
  totals: AgentSpendTotal[];
  tasks: { task_id: string; totals: AgentSpendTotal[] }[];
}

/**
 * What cloud agents spent over `[from, to)` of settlement time (`CAP-18b`):
 * the settled amounts of their model rounds and agent sandbox runs, per
 * agent and per agent task, in each currency. Only a settlement counts, so a
 * held or released reservation adds nothing; a mandated act's amount is
 * money it moved for its grantor, never the agent's spend, and a count is no
 * money. An agent's totals include its reservations outside any task, so its
 * tasks' totals sum to its own or less. Ordered by agent, task and currency.
 */
export async function readAgentSpend(
  client: SqlClient,
  input: { from: Date; to: Date; agent_id?: string; task_id?: string },
): Promise<AgentSpendRow[]> {
  const { rows } = await client.query(
    `SELECT r.agent_sub, r.task_id, r.currency, sum(s.amount_micro)::text AS settled_micro
       FROM kernel.agent_ledger_settlement s
       JOIN kernel.agent_ledger_reservation r ON r.id = s.reservation_id
      WHERE s.settled_at >= $1 AND s.settled_at < $2 AND r.kind <> 'act' AND r.currency <> $3
        AND ($4::text IS NULL OR r.agent_sub = $4) AND ($5::text IS NULL OR r.task_id = $5)
      GROUP BY r.agent_sub, r.task_id, r.currency
      ORDER BY r.agent_sub COLLATE "C", r.task_id COLLATE "C" NULLS FIRST, r.currency COLLATE "C"`,
    [input.from, input.to, AGENT_LEDGER_COUNT_CURRENCY, input.agent_id ?? null, input.task_id ?? null],
  );
  const agents = new Map<string, { totals: Map<string, bigint>; tasks: Map<string, AgentSpendTotal[]> }>();
  for (const row of rows) {
    const agent_id = String(row["agent_sub"]);
    const currency = String(row["currency"]);
    const amount = micro(row["settled_micro"]);
    const entry = agents.get(agent_id) ?? { totals: new Map<string, bigint>(), tasks: new Map<string, AgentSpendTotal[]>() };
    agents.set(agent_id, entry);
    entry.totals.set(currency, (entry.totals.get(currency) ?? 0n) + amount);
    const task_id = row["task_id"];
    if (typeof task_id === "string") {
      const totals = entry.tasks.get(task_id) ?? [];
      entry.tasks.set(task_id, totals);
      totals.push({ currency, settled_micro: safeMicro(amount) });
    }
  }
  return [...agents].map(([agent_id, entry]) => ({
    agent_id,
    totals: [...entry.totals]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, amount]) => ({ currency, settled_micro: safeMicro(amount) })),
    tasks: [...entry.tasks].map(([task_id, totals]) => ({ task_id, totals })),
  }));
}

/** A sum the read answers as a JS number: past a safe integer it is a ledger defect, never a rounded figure (`DATA-12`). */
function safeMicro(amount: bigint): number {
  if (amount > BigInt(MAX_LEDGER_MICRO)) throw new Error("kernel: an agent's settled spend is past what the ledger counts (DATA-12).");
  return Number(amount);
}
