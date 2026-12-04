/**
 * The app's spend feed to the kernel (`CAP-18`), run by the audit drain
 * (`drainAuditOutboxToKernel`) after its own delivery, so an app that books
 * spend through `createPgBudgetLedger` reports it with no job or port of its
 * own.
 *
 * - The feed reads the ledger's own rows. A tuple (capability, principal, UTC
 *   day, currency) holds a report per owner and workload, and one
 *   `unallocated` report for spend booked for no verified user, each the
 *   day's cumulative total across every row of the tuple, in minor units
 *   converted exactly from micro-units. A row whose `amount` moved since the
 *   kernel last recorded it has the reports it contributes to sent again;
 *   the tuple's other reports are not. The kernel keeps the larger of the
 *   total it holds and the one sent, so a re-send never double counts.
 * - A row is marked with the amount the run read only once every report it
 *   contributes to was recorded or refused for its content, so a run that
 *   stops mid-tuple leaves its unmarked rows, and only their reports, to the
 *   next one.
 * - The run starts no report past its stop time (`stopAtMs`). A failure about
 *   the path (network, `401`, `403`, `404`, `409`, `429`, `5xx`) stops the
 *   run. A report the kernel refuses for its content (`400`, `413`, `422`)
 *   can never be recorded as it stands, so it is logged and the tuple's other
 *   reports are still sent; its rows are marked and sent again only once
 *   their amounts move.
 * - An app enrolled in the spend policy (`spendPolicy`) also reads its
 *   snapshot, stores a newer revision as the caps `ownerRoom` enforces, and
 *   then confirms the stored revision with a receipt, once: never one the
 *   kernel already holds, never one ahead of what it served. A read that
 *   fails, or a run past its stop time, leaves the stored revision enforced
 *   as it stands (a failure logs `spend_policy_sync_stopped` at error). An
 *   app not enrolled reads nothing and clears any caps a past enrollment
 *   stored, so its ledger enforces no policy.
 * - Nothing here throws into the audit drain or the app's capping: a failure
 *   is logged and the totals wait for the next run.
 *
 * SECURITY: identifiers and amounts only cross to the kernel or a log line
 * (`SEC-05`); a refusal's body is never read.
 */

import { fetchWithDeadline } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import { assertTableName } from "./identifier.js";
import type { Queryable, RuntimePgTables } from "./types.js";
import { budgetSpendMicroTable, RUNTIME_PG_TABLES, spendPolicyTables } from "./types.js";

export type SpendFeedTables = Pick<RuntimePgTables, "budget_spend" | "budget_spend_micro" | "spend_policy_cap" | "spend_policy_revision">;

/** What a drain call asks its service token to hold: exactly the kernel scopes that call needs. */
export interface ServiceTokenRequest {
  scopes: readonly string[];
}

/** The kernel scope each spend feed call needs (`CAP-18d`). */
const SPEND_WRITE = "kernel:spend.write";
const SPEND_POLICY_READ = "kernel:spend_policy.read";
const SPEND_POLICY_RECEIPT = "kernel:spend_policy.receipt";
// A `403` logs the scope the token lacked as `missing_scope`, so an alert keys on the minter that left it out.

export interface SpendFeedOptions {
  /** A statement-level connection under the drain role. */
  client: () => Promise<Queryable>;
  /** The ledger's tables; default `RUNTIME_PG_TABLES`. */
  tables?: SpendFeedTables;
  kernelIssuer: string;
  /**
   * The app's service principal's token, minted per call with the scopes the
   * call hands it: `kernel:spend.write` for a report, `kernel:spend_policy.read`
   * and `kernel:spend_policy.receipt` for an enrolled app's policy calls. The
   * kernel commits each to the app, so a minter requests exactly what it is
   * handed.
   */
  serviceToken: (request?: ServiceTokenRequest) => Promise<string>;
  logger: Logger;
  /** Also the stop time's clock. */
  now: () => Date;
  /** The app is enrolled in the kernel's spend policy; absent, no policy is read and no receipt sent. */
  spendPolicy?: boolean;
  /**
   * The drain run's stop time, in milliseconds on `now`'s clock (`ARCH-21`):
   * the feed starts no report, policy read or receipt at or past it, and the
   * rest wait for the next run.
   */
  stopAtMs: number;
  fetch?: typeof globalThis.fetch;
}

export interface SpendFeedReport {
  /** Tuples the kernel recorded whole this run. */
  spend_tuples_sent: number;
  /** Tuples with a report the kernel refused for its content, whose rows are marked so they are not re-sent until they move. */
  spend_tuples_refused: number;
  /** Whether a failure about the path or the run's stop time ended the run with tuples left to send. */
  spend_stopped: boolean;
  /** The policy revision the app holds after the run; absent for an app not enrolled, a read that failed, or a run out of time before the read. */
  spend_policy_revision?: number;
  /** Whether the run confirmed that revision to the kernel. */
  spend_policy_confirmed?: boolean;
}

/** Tuples one run takes, so one run stays within its tick (`ARCH-21`); the rest wait for the next. */
const TUPLES_PER_RUN = 200;
/** One kernel call's budget. */
const CALL_TIMEOUT_MS = 10_000;
/** The kernel's own refusals of a report's content: it can never be recorded as it stands. */
const CONTENT_REFUSALS = new Set([400, 413, 422]);
const UNALLOCATED = "unallocated";
const MICRO_PER_MINOR = 1_000_000n;
/** A policy amount is USD with at most six decimals; a cent is a hundredth, so one micro-cent is 1e-8 USD. */
const MICRO_PER_POLICY_UNIT = 100_000_000n;
/** The kernel's owner shape (`usr_` + a canonical ULID); any other subject is reported unallocated. */
const USER_SUBJECT = /^usr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** The kernel's bounds on a report's identifiers (`report_budget_spend`): each non-empty and at most this long. */
const FITS = { capability: 128, principal_sub: 128, currency: 8 };
const fits = (value: string, max: number): boolean => value.length >= 1 && value.length <= max;

/** Micro-units as the decimal minor units the kernel's `amount` takes, exactly. */
function minorUnitsText(micro: bigint): string {
  const whole = micro / MICRO_PER_MINOR;
  const fraction = (micro % MICRO_PER_MINOR).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole.toString()}.${fraction}`;
}

/** A policy amount (USD, at most six decimals) in micro-units of a cent, exactly. */
function policyMicroUnits(amount: string): bigint {
  const match = /^(\d{1,14})(?:\.(\d{1,6}))?$/.exec(amount);
  if (match === null) throw new Error("runtime-pg: the spend policy served an amount that is not a USD decimal of at most six places.");
  return BigInt(match[1]!) * MICRO_PER_POLICY_UNIT + BigInt((match[2] ?? "").padEnd(6, "0")) * 100n;
}

interface Tuple {
  capability: string;
  principal_sub: string;
  window_day: string;
  currency: string;
}

interface LedgerRow {
  bucket: string;
  amount: bigint;
  /** The `amount` the kernel last recorded for the row; null before its first report. */
  reported_amount: bigint | null;
  budget_subject: string | null;
  chat_amount: bigint;
  background_amount: bigint;
}

interface Report extends Tuple {
  amount: string;
  budget_subject: string;
  bucket: string;
}

/** One report of a tuple: an owner's workload, or the unallocated rest. */
interface Share {
  subject: string;
  workload: string;
  micro: bigint;
}

const shareKey = (share: { subject: string; workload: string }): string => `${share.subject}\u0000${share.workload}`;
const UNALLOCATED_KEY = shareKey({ subject: UNALLOCATED, workload: UNALLOCATED });

/** The reports a row's amount counts toward: its owner's chat and background shares and its unallocated rest, each when above zero. */
function sharesOf(row: LedgerRow): Share[] {
  const owner = row.budget_subject !== null && USER_SUBJECT.test(row.budget_subject) ? row.budget_subject : undefined;
  const shares: Share[] =
    owner === undefined
      ? [{ subject: UNALLOCATED, workload: UNALLOCATED, micro: row.amount }]
      : [
          { subject: owner, workload: "chat", micro: row.chat_amount },
          { subject: owner, workload: "background", micro: row.background_amount },
          { subject: UNALLOCATED, workload: UNALLOCATED, micro: row.amount - row.chat_amount - row.background_amount },
        ];
  return shares.filter((share) => share.micro > 0n);
}

/** A tuple's day totals per report, each summed across every row of the tuple. */
function totalsOf(rows: readonly LedgerRow[]): Map<string, Share> {
  const totals = new Map<string, Share>();
  for (const row of rows) {
    for (const share of sharesOf(row)) {
      const held = totals.get(shareKey(share));
      if (held === undefined) totals.set(shareKey(share), { ...share });
      else held.micro += share.micro;
    }
  }
  return totals;
}

function big(value: unknown): bigint {
  return BigInt(String(value));
}

type CallOutcome = { kind: "ok"; body: unknown } | { kind: "refused"; status: number } | { kind: "stopped"; reason: string; status: number };

async function callKernel(
  options: SpendFeedOptions,
  path: string,
  target: string,
  scope: string,
  body?: unknown,
): Promise<CallOutcome> {
  let response: Response;
  try {
    response = await fetchWithDeadline(`${options.kernelIssuer.replace(/\/+$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${await options.serviceToken({ scopes: [scope] })}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      deadlineMs: CALL_TIMEOUT_MS,
      // Every call here is idempotent: a report sets a total, a read reads, a receipt is monotonic.
      retry: { methods: "all" },
      target,
      logger: options.logger,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  } catch {
    return { kind: "stopped", reason: "kernel_unreachable", status: 0 };
  }
  if (!response.ok) {
    // `SEC-05`: a refusal's body is never parsed or logged.
    await response.body?.cancel().catch(() => undefined);
    return CONTENT_REFUSALS.has(response.status)
      ? { kind: "refused", status: response.status }
      : { kind: "stopped", reason: "kernel_refused", status: response.status };
  }
  const parsed: unknown = await response.json().catch(() => undefined);
  return parsed === undefined ? { kind: "stopped", reason: "kernel_answer_unread", status: response.status } : { kind: "ok", body: parsed };
}

/** The run reached its stop time with reports of the tuple left to send. */
const OUT_OF_TIME = { kind: "out_of_time" } as const;

/**
 * One tuple's moved reports sent and the rows they cover marked. `stopped` and
 * `out_of_time` leave the rows whose reports did not all land to the next run.
 */
async function sendTuple(
  options: SpendFeedOptions,
  db: Queryable,
  table: string,
  tuple: Tuple,
): Promise<"sent" | "refused" | Extract<CallOutcome, { kind: "stopped" }> | typeof OUT_OF_TIME> {
  const read = await db.query(
    `SELECT bucket, amount::text AS amount, reported_amount::text AS reported_amount, budget_subject,
            chat_amount::text AS chat_amount, background_amount::text AS background_amount
       FROM ${table}
      WHERE capability = $1 AND principal_sub = $2 AND window_day = $3::date AND currency = $4
      ORDER BY bucket`,
    [tuple.capability, tuple.principal_sub, tuple.window_day, tuple.currency],
  );
  const rows: LedgerRow[] = read.rows.map((row) => ({
    bucket: String(row["bucket"]),
    amount: big(row["amount"]),
    reported_amount: row["reported_amount"] === null || row["reported_amount"] === undefined ? null : big(row["reported_amount"]),
    budget_subject: row["budget_subject"] === null || row["budget_subject"] === undefined ? null : String(row["budget_subject"]),
    chat_amount: big(row["chat_amount"]),
    background_amount: big(row["background_amount"]),
  }));
  const moved = rows.filter((row) => row.reported_amount !== row.amount);
  const totals = totalsOf(rows);
  // The moved rows' reports, the shared unallocated one first so each owner's row is whole once its own reports land.
  const movedKeys = new Set(moved.flatMap((row) => sharesOf(row).map(shareKey)));
  const due = [...movedKeys].filter((key) => key === UNALLOCATED_KEY).concat([...movedKeys].filter((key) => key !== UNALLOCATED_KEY));
  const tupleFits = fits(tuple.capability, FITS.capability) && fits(tuple.principal_sub, FITS.principal_sub) && fits(tuple.currency, FITS.currency);
  const refuse = (status: number): void => {
    options.logger.internal("spend_report_refused", {
      capability: fits(tuple.capability, FITS.capability) ? tuple.capability : "unfit",
      window_day: tuple.window_day,
      status,
    });
  };

  /** Reports the kernel recorded or refused for their content: neither is sent again until a row of it moves. */
  const settled = new Set<string>();
  let refused = false;
  let ended: Extract<CallOutcome, { kind: "stopped" }> | typeof OUT_OF_TIME | undefined;
  if (!tupleFits) {
    refuse(0);
    refused = true;
    for (const key of due) settled.add(key);
  } else {
    for (const key of due) {
      if (options.now().getTime() >= options.stopAtMs) {
        ended = OUT_OF_TIME;
        break;
      }
      const share = totals.get(key)!;
      const report: Report = { ...tuple, amount: minorUnitsText(share.micro), budget_subject: share.subject, bucket: share.workload };
      const outcome = await callKernel(options, "/v1/spend/reports", "kernel_spend_report", SPEND_WRITE, { report });
      if (outcome.kind === "stopped") {
        ended = outcome;
        break;
      }
      if (outcome.kind === "refused") {
        refuse(outcome.status);
        refused = true;
      }
      settled.add(key);
    }
  }

  // The amounts this run read, never the column's value now: spend booked since is sent next run. Never below what a
  // newer overlapping run marked, which would re-send a total the kernel already holds.
  const whole = moved.filter((row) => sharesOf(row).every((share) => settled.has(shareKey(share))));
  if (whole.length > 0) {
    await db.query(
      `UPDATE ${table} AS spent SET reported_amount = GREATEST(spent.reported_amount, sent.amount)
         FROM unnest($5::text[], $6::bigint[]) AS sent(bucket, amount)
        WHERE spent.capability = $1 AND spent.principal_sub = $2 AND spent.window_day = $3::date AND spent.currency = $4
          AND spent.bucket = sent.bucket`,
      [tuple.capability, tuple.principal_sub, tuple.window_day, tuple.currency, whole.map((row) => row.bucket), whole.map((row) => row.amount.toString())],
    );
  }
  if (ended !== undefined) return ended;
  return refused ? "refused" : "sent";
}

const snapshotRow = (value: unknown): value is { bucket: string; currency: string; amount: string; subject?: string } => {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row["bucket"] === "string" && typeof row["currency"] === "string" && typeof row["amount"] === "string";
};

/**
 * An app not enrolled holds no caps: a past enrollment's are removed and its
 * revision reset, so a later enrollment stores whatever revision it is served.
 * One statement, and a no-op once clear.
 */
async function clearSpendPolicy(options: SpendFeedOptions, db: Queryable): Promise<void> {
  const names = spendPolicyTables(options.tables ?? RUNTIME_PG_TABLES);
  const capTable = assertTableName(names.cap, "tables.spend_policy_cap");
  const revisionTable = assertTableName(names.revision, "tables.spend_policy_revision");
  await db.query(
    `WITH gone AS (DELETE FROM ${capTable} RETURNING 1)
     UPDATE ${revisionTable} SET revision = 0, confirmed_revision = NULL
      WHERE singleton AND (revision > 0 OR confirmed_revision IS NOT NULL OR EXISTS (SELECT 1 FROM gone))`,
  );
}

/** The enrolled app's policy: a newer revision stored as its caps, then the stored revision confirmed once. */
async function syncSpendPolicy(
  options: SpendFeedOptions,
  db: Queryable,
): Promise<{ revision?: number; confirmed?: boolean }> {
  const names = spendPolicyTables(options.tables ?? RUNTIME_PG_TABLES);
  const capTable = assertTableName(names.cap, "tables.spend_policy_cap");
  const revisionTable = assertTableName(names.revision, "tables.spend_policy_revision");
  const stop = (reason: string, status: number, scope = ""): { revision?: number; confirmed?: boolean } => {
    options.logger.internal("spend_policy_sync_stopped", { reason, status, ...(status === 403 ? { missing_scope: scope } : {}) });
    return {};
  };

  const read = await callKernel(options, "/v1/spend/policy/snapshot", "kernel_spend_policy", SPEND_POLICY_READ);
  if (read.kind !== "ok") return stop(read.kind === "refused" ? "kernel_refused" : read.reason, read.status, SPEND_POLICY_READ);
  const snapshot = read.body as { revision?: unknown; defaults?: unknown; overrides?: unknown };
  const served = snapshot.revision;
  if (typeof served !== "number" || !Number.isSafeInteger(served) || served < 0 || !Array.isArray(snapshot.defaults) || !Array.isArray(snapshot.overrides)) {
    return stop("kernel_answer_unread", 200);
  }
  const caps: { subject: string; workload: string; currency: string; amount: bigint }[] = [];
  for (const [subjectOf, rows] of [
    [() => "*", snapshot.defaults],
    [(row: { subject?: string }) => row.subject, snapshot.overrides],
  ] as const) {
    for (const row of rows as unknown[]) {
      if (!snapshotRow(row) || (row.bucket !== "chat" && row.bucket !== "background")) continue;
      const subject = subjectOf(row);
      if (typeof subject !== "string" || subject === "") continue;
      caps.push({ subject, workload: row.bucket, currency: row.currency, amount: policyMicroUnits(row.amount) });
    }
  }

  const now = options.now();
  // One statement: the caps and the revision they hold land together, and only over an older revision.
  await db.query(
    `WITH older AS (
       SELECT NOT EXISTS (SELECT 1 FROM ${revisionTable} WHERE revision >= $5) AS go),
     incoming AS (
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[]) AS n(subject, workload, currency, amount)),
     gone AS (
       DELETE FROM ${capTable} AS held
        WHERE (SELECT go FROM older)
          AND NOT EXISTS (SELECT 1 FROM incoming WHERE incoming.subject = held.subject AND incoming.workload = held.workload)
       RETURNING 1),
     put AS (
       INSERT INTO ${capTable} AS held (subject, workload, currency, amount)
       SELECT subject, workload, currency, amount FROM incoming WHERE (SELECT go FROM older)
       ON CONFLICT (subject, workload) DO UPDATE SET currency = EXCLUDED.currency, amount = EXCLUDED.amount
       RETURNING 1),
     head AS (
       INSERT INTO ${revisionTable} AS head (singleton, revision, synced_at)
       SELECT true, $5, $6::timestamptz WHERE (SELECT go FROM older)
       ON CONFLICT (singleton) DO UPDATE SET revision = EXCLUDED.revision, synced_at = EXCLUDED.synced_at
       RETURNING 1)
     SELECT (SELECT count(*) FROM head)::int AS stored`,
    [caps.map((cap) => cap.subject), caps.map((cap) => cap.workload), caps.map((cap) => cap.currency), caps.map((cap) => cap.amount.toString()), served, now],
  );

  const heldRow = (await db.query(`SELECT revision, confirmed_revision FROM ${revisionTable} WHERE singleton`)).rows[0];
  if (heldRow === undefined) return stop("policy_unstored", 0);
  const held = Number(heldRow["revision"]);
  const confirmed = heldRow["confirmed_revision"] === null ? undefined : Number(heldRow["confirmed_revision"]);
  if (confirmed !== undefined && confirmed >= held) return { revision: held, confirmed: false };
  // Never a receipt ahead of what the kernel served.
  if (held > served) return { ...stop("policy_ahead_of_kernel", 0), revision: held };
  // Past the run's stop time the receipt waits for the next run.
  if (options.now().getTime() >= options.stopAtMs) return { revision: held, confirmed: false };

  const receipt = await callKernel(options, "/v1/spend/policy/receipts", "kernel_spend_policy_receipt", SPEND_POLICY_RECEIPT, { revision: held });
  // A `409` here is the kernel's replay: it already holds this revision or a newer one, so no receipt is owed.
  const recorded = receipt.kind === "ok" || (receipt.kind === "stopped" && receipt.status === 409);
  if (!recorded) {
    stop(receipt.kind === "refused" ? "kernel_refused" : receipt.reason, receipt.status, SPEND_POLICY_RECEIPT);
    return { revision: held, confirmed: false };
  }
  await db.query(
    `UPDATE ${revisionTable} SET confirmed_revision = $1
      WHERE singleton AND (confirmed_revision IS NULL OR confirmed_revision < $1)`,
    [held],
  );
  if (receipt.kind === "ok") options.logger.internal("spend_policy_confirmed", { revision: held });
  return { revision: held, confirmed: receipt.kind === "ok" };
}

/**
 * One run of the spend feed. Never throws: a failure is logged as
 * `spend_feed_failed` and the totals wait for the next run.
 */
export async function forwardSpendToKernel(options: SpendFeedOptions): Promise<SpendFeedReport> {
  const report: SpendFeedReport = { spend_tuples_sent: 0, spend_tuples_refused: 0, spend_stopped: false };
  const outOfTime = (): boolean => options.now().getTime() >= options.stopAtMs;
  try {
    const table = assertTableName(budgetSpendMicroTable(options.tables ?? RUNTIME_PG_TABLES), "tables.budget_spend_micro");
    const db = await options.client();
    const changed = await db.query(
      `SELECT capability, principal_sub, to_char(window_day, 'YYYY-MM-DD') AS window_day, currency
         FROM ${table}
        WHERE reported_amount IS DISTINCT FROM amount
        GROUP BY capability, principal_sub, window_day, currency
        ORDER BY window_day, capability, principal_sub, currency
        LIMIT $1::int`,
      [TUPLES_PER_RUN],
    );
    for (const row of changed.rows) {
      if (outOfTime()) {
        report.spend_stopped = true;
        break;
      }
      const tuple: Tuple = {
        capability: String(row["capability"]),
        principal_sub: String(row["principal_sub"]),
        window_day: String(row["window_day"]),
        currency: String(row["currency"]),
      };
      const outcome = await sendTuple(options, db, table, tuple);
      if (outcome === "sent") report.spend_tuples_sent += 1;
      else if (outcome === "refused") report.spend_tuples_refused += 1;
      else {
        report.spend_stopped = true;
        if (outcome.kind === "stopped") options.logger.internal("spend_feed_stopped", { reason: outcome.reason, status: outcome.status, ...(outcome.status === 403 ? { missing_scope: SPEND_WRITE } : {}) });
        break;
      }
    }
    if (options.spendPolicy === true) {
      // Past the stop time the read and receipt wait for the next run; the stored revision stays enforced.
      if (outOfTime()) return report;
      const policy = await syncSpendPolicy(options, db);
      if (policy.revision !== undefined) report.spend_policy_revision = policy.revision;
      if (policy.confirmed !== undefined) report.spend_policy_confirmed = policy.confirmed;
    } else {
      await clearSpendPolicy(options, db);
    }
  } catch (err) {
    // The audit drain's delivery and the app's capping stand; the totals are re-sent next run.
    options.logger.internal("spend_feed_failed", { error_name: err instanceof Error ? err.name : "unknown" });
    report.spend_stopped = true;
  }
  return report;
}
