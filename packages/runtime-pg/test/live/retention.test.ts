/**
 * The idempotency and spend-ledger retention deletes as a kernel's daily run
 * calls them, on a real server as the prune role: the clock is the run's
 * instant, the idempotency window is `API-13`'s 24 hours, and spend is kept
 * twelve calendar months (`CAP-18`). A completed row is dated by its
 * completion and a dead claim by its lease's end; spend's cutoff is a date
 * and strictly less-than, so the day on it survives.
 */
import { afterAll, describe, expect, it } from "vitest";
import { pruneBudgetSpend, pruneIdempotencyKeys, RUNTIME_PG_TABLES } from "../../src/index.js";
import { closeLocalDb, createLocalDb } from "./support.js";
import type { LocalDb } from "./support.js";
import { LIVE_ROLES } from "./template.js";

afterAll(() => closeLocalDb());

const NOW = new Date("2026-09-26T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;

function prune(db: LocalDb) {
  return { client: async () => db.as(LIVE_ROLES.prune).client, tables: RUNTIME_PG_TABLES, now: () => NOW };
}

describe("idempotency retention (API-13)", () => {
  function ago(hours: number): string {
    return new Date(NOW.getTime() - hours * HOUR_MS).toISOString();
  }

  interface Seeded {
    key: string;
    status: "in_flight" | "completed";
    claimedHoursAgo: number;
    completedHoursAgo?: number;
  }

  /** As the store writes a claim: its lease ends an hour after it was taken. */
  async function seed(db: LocalDb, row: Seeded): Promise<void> {
    await db.raw(
      `INSERT INTO runtime.idempotency_key
         (capability, principal_sub, key, intent_hash, claim_token, status, output,
          claimed_at, lease_expires_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz, $9::timestamptz, $10::timestamptz)`,
      [
        "read_audit_log",
        "svc_retention",
        row.key,
        `h-${row.key}`,
        `claim-${row.key}`,
        row.status,
        row.status === "completed" ? JSON.stringify({ ok: true }) : null,
        ago(row.claimedHoursAgo),
        ago(row.claimedHoursAgo - 1),
        row.completedHoursAgo === undefined ? null : ago(row.completedHoursAgo),
      ],
    );
  }

  async function keys(db: LocalDb): Promise<string[]> {
    const result = await db.raw("SELECT key FROM runtime.idempotency_key ORDER BY key ASC");
    return result.rows.map((r) => String(r["key"]));
  }

  it("keeps a row on the cutoff and deletes one past it", async () => {
    const db = createLocalDb();
    await seed(db, { key: "k-on-cutoff", status: "in_flight", claimedHoursAgo: 24 });
    await seed(db, { key: "k-past-cutoff", status: "in_flight", claimedHoursAgo: 25 });
    expect(await pruneIdempotencyKeys(prune(db))).toBe(1);
    expect(await keys(db)).toEqual(["k-on-cutoff"]);
  });

  // A completed row is dated by its completion, so the young one with an old claim stays: the replay API-13 protects.
  it("sweeps only expired rows across a mixed table, and reports the count", async () => {
    const db = createLocalDb();
    await seed(db, { key: "k-old-completed", status: "completed", claimedHoursAgo: 30, completedHoursAgo: 30 });
    await seed(db, { key: "k-old-inflight", status: "in_flight", claimedHoursAgo: 40 });
    await seed(db, { key: "k-young-completed", status: "completed", claimedHoursAgo: 48, completedHoursAgo: 2 });
    await seed(db, { key: "k-young-inflight", status: "in_flight", claimedHoursAgo: 2 });
    expect(await pruneIdempotencyKeys(prune(db))).toBe(2);
    expect(await keys(db)).toEqual(["k-young-completed", "k-young-inflight"]);
  });
});

describe("budget-spend retention (CAP-18), twelve calendar months", () => {
  /** The UTC calendar day `months` before NOW, as the `date` column stores it. */
  function dayMonthsAgo(months: number): string {
    const d = new Date(NOW.getTime());
    d.setUTCMonth(d.getUTCMonth() - months);
    return d.toISOString().slice(0, 10);
  }

  /** The day before `day`: the first day past the cutoff. */
  function dayBefore(day: string): string {
    const d = new Date(`${day}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }

  /** One row in each spend table: the whole-minor-unit row and the exact micro-unit row. */
  async function seed(db: LocalDb, row: { capability: string; day: string }): Promise<void> {
    await db.raw(
      `INSERT INTO runtime.budget_spend (capability, principal_sub, window_day, currency, amount)
       VALUES ($1, 'svc_retention', $2::date, 'USD', 9)`,
      [row.capability, row.day],
    );
    await db.raw(
      `INSERT INTO runtime.budget_spend_micro (capability, principal_sub, bucket, window_day, currency, amount)
       VALUES ($1, 'svc_retention', 'svc_retention', $2::date, 'USD', 9000000)`,
      [row.capability, row.day],
    );
  }

  /** The rows left, the same in both spend tables, or the tables disagree. */
  async function remaining(db: LocalDb): Promise<string[]> {
    const labels = async (table: string): Promise<string[]> =>
      (await db.raw(`SELECT capability || '@' || window_day::text AS label FROM ${table} ORDER BY label ASC`)).rows.map((r) => String(r["label"]));
    const whole = await labels("runtime.budget_spend");
    expect(await labels("runtime.budget_spend_micro")).toEqual(whole);
    return whole;
  }

  const TWELVE_MONTHS = { retain_months: 12 } as const;

  it("keeps a row exactly on the cutoff, because the predicate is strictly less-than", async () => {
    const db = createLocalDb();
    await seed(db, { capability: "cap-on", day: dayMonthsAgo(12) });
    await seed(db, { capability: "cap-past", day: dayBefore(dayMonthsAgo(12)) });
    expect(await pruneBudgetSpend(prune(db), TWELVE_MONTHS)).toBe(2);
    expect(await remaining(db)).toEqual(["cap-on@2025-09-26"]);
  });

  it("sweeps only expired rows across a mixed table, and reports the count", async () => {
    const db = createLocalDb();
    await seed(db, { capability: "cap-old", day: dayMonthsAgo(13) });
    await seed(db, { capability: "cap-past", day: dayBefore(dayMonthsAgo(12)) });
    await seed(db, { capability: "cap-on", day: dayMonthsAgo(12) });
    await seed(db, { capability: "cap-live", day: dayMonthsAgo(1) });
    expect(await pruneBudgetSpend(prune(db), TWELVE_MONTHS)).toBe(4);
    expect(await remaining(db)).toEqual(["cap-live@2026-08-26", "cap-on@2025-09-26"]);
  });

  it("refuses a month count that is not a whole number of at least one", async () => {
    const db = createLocalDb();
    await expect(pruneBudgetSpend(prune(db), { retain_months: 0 })).rejects.toThrow(/retain_months/);
  });
});
