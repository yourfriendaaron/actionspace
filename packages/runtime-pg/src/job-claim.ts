/**
 * A scheduled job's lease on one subject (`ARCH-22l`): two runs of one job
 * never claim the same subject at once, so a backlog two overlapping ticks
 * both walk is dispatched once per subject, and a model call is paid for once.
 *
 * A claim is one upsert on `runtime.job_subject_lease` (migration 0006),
 * outside any transaction: it takes the row when it is absent or its lease has
 * expired, and answers a release; while another run holds it, it answers
 * `undefined` and the run skips the subject. The release deletes the row only
 * while this claim's token still holds it, so a run whose lease ran out and
 * was taken over never frees the new holder's. A run that crashed leaves a
 * lease the next run takes once it expires, and after every claim of the job
 * a second statement deletes up to `SWEEP_LIMIT` of the job's other expired
 * leases, so a crashed run's row on a subject no run claims again does not
 * stand for ever. The sweep skips a row another session has locked (`FOR
 * UPDATE SKIP LOCKED`), so two claims sweeping at once never wait on each
 * other, and the claim's upsert locks only its own row. Every time is the database's
 * clock (`clock_timestamp()`), one for every replica. `subject` is an
 * identifier, never content (`OBS-09`).
 */

import { randomUUID } from "node:crypto";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { RUNTIME_PG_TABLES } from "./types.js";
import { isUnitHandle } from "./unit-of-work.js";
import type { Queryable } from "./types.js";

/** Ends a claim early; safe to call more than once. */
export type SubjectRelease = () => Promise<void>;

export interface ClaimSubjectArgs {
  /** The job's name, as it is scheduled. */
  job: string;
  /** The subject the run is about to work: a user's sub, a record id. */
  subject: string;
  /** How long the claim holds if it is never released: longer than one run's work on the subject. */
  leaseSeconds: number;
  /** Default `RUNTIME_PG_TABLES.job_subject_lease`. */
  table?: string;
}

/**
 * `DATA-05a`. The grants a job's login role needs for its claims and
 * releases on the lease table, for the app's `role-split.sql`: without
 * terminators, safe to repeat. The migration owner owns the table.
 */
export function jobSubjectLeaseGrants(roles: { job: string }, table: string = RUNTIME_PG_TABLES.job_subject_lease): string[] {
  const job = assertIdentifier(roles.job, "job role");
  const lease = assertTableName(table, "job subject lease table");
  const schema = lease.split(".")[0] as string;
  return [
    `GRANT USAGE ON SCHEMA ${schema} TO ${job}`,
    `GRANT SELECT, INSERT, DELETE ON TABLE ${lease} TO ${job}`,
    `GRANT UPDATE (claim_token, claimed_at, expires_at) ON TABLE ${lease} TO ${job}`,
  ];
}

const MAX_NAME_LENGTH = 200;

/** The most expired leases one claim's sweep deletes; the next claim takes the rest. */
export const SWEEP_LIMIT = 100;

function checkedName(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_NAME_LENGTH) {
    throw new Error(`runtime-pg: a subject claim's ${what} is a non-empty string of at most ${String(MAX_NAME_LENGTH)} characters.`);
  }
  return value;
}

/**
 * Claims `subject` for one run of `job` (`ARCH-22l`). `db` runs each
 * statement on its own: a pool, never a unit of work, so the lease outlives
 * no transaction and holds no connection. A unit's handle is refused, as
 * `lockSubject` refuses a read unit's: a lease inside a unit would be taken
 * back with it, and seen by no other run until it commits.
 */
export async function claimSubject(db: Queryable, args: ClaimSubjectArgs): Promise<SubjectRelease | undefined> {
  const job = checkedName(args.job, "job");
  const subject = checkedName(args.subject, "subject");
  if (typeof args.leaseSeconds !== "number" || !Number.isFinite(args.leaseSeconds) || args.leaseSeconds <= 0) {
    throw new Error(`runtime-pg: a subject claim's leaseSeconds is a positive number; refusing ${String(args.leaseSeconds)}.`);
  }
  if (isUnitHandle(db)) {
    throw new Error("runtime-pg: claimSubject runs on a pool, never a unit of work's handle: the lease would live and die with the unit's transaction (ARCH-22l).");
  }
  const table = assertTableName(args.table ?? RUNTIME_PG_TABLES.job_subject_lease, "job subject lease table");
  const token = randomUUID();
  const taken = await db.query(
    `INSERT INTO ${table} AS l (job, subject, claim_token, claimed_at, expires_at)
     SELECT $1, $2, $3, c.at, c.at + make_interval(secs => $4::float8) FROM (SELECT clock_timestamp() AS at) AS c
     ON CONFLICT (job, subject) DO UPDATE
       SET claim_token = EXCLUDED.claim_token, claimed_at = EXCLUDED.claimed_at, expires_at = EXCLUDED.expires_at
     WHERE l.expires_at <= EXCLUDED.claimed_at
     RETURNING 1`,
    [job, subject, token, args.leaseSeconds],
  );
  let released: Promise<void> | undefined;
  const release: SubjectRelease = () =>
    (released ??= db
      .query(`DELETE FROM ${table} WHERE job = $1 AND subject = $2 AND claim_token = $3`, [job, subject, token])
      .then(
        () => undefined,
        (error: unknown) => {
          // A release that failed may be tried again; the lease expires either way.
          released = undefined;
          throw error;
        },
      ));
  // The job's other expired leases, in a statement of their own: this subject's row is the upsert's.
  try {
    await db.query(
      `DELETE FROM ${table} WHERE ctid IN (
         SELECT ctid FROM ${table}
          WHERE job = $1 AND subject <> $2 AND expires_at <= clock_timestamp()
          LIMIT $3::integer
          FOR UPDATE SKIP LOCKED)`,
      [job, subject, SWEEP_LIMIT],
    );
  } catch (error) {
    // A claim that cannot answer its release gives the subject back before it fails.
    if (taken.rows.length > 0) await release().catch(() => undefined);
    throw error;
  }
  return taken.rows.length === 0 ? undefined : release;
}
