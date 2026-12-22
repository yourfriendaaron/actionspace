/** The rate limiter's sliding windows and advisory lock on a real server (`CAP-17`). */
import { afterAll, describe, expect, it } from "vitest";
import { createPgRateLimiter, pruneRateLimitAdmits } from "../../src/index.js";
import { RUNTIME_PG_TABLES } from "../../src/types.js";
import { closeLocalDb, createLocalDb, testClock } from "./support.js";
import { LIVE_ROLES } from "./template.js";

afterAll(() => closeLocalDb());

const TABLES = RUNTIME_PG_TABLES;

type Db = ReturnType<typeof createLocalDb>;

function limiterFor(db: Db, clock: ReturnType<typeof testClock>) {
  return createPgRateLimiter({
    client: async () => db.runtime.client,
    connect: () => db.runtime.connect(),
    handleOf: () => db.runtime.client,
    tables: TABLES,
    now: clock.now,
  });
}

async function rows(db: Db, capability: string, principalSub: string): Promise<number> {
  const result = await db.raw(
    "SELECT count(*)::int AS n FROM runtime.rate_limit_admit WHERE capability = $1 AND principal_sub = $2",
    [capability, principalSub],
  );
  return Number(result.rows[0]?.["n"] ?? 0);
}

describe("CAP-17, the window is genuinely sliding per capability and acting principal", () => {
  it("admits the limit through and refuses the next, naming the oldest admit's exit", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);

    expect((await limiter.take({ capability: "erase_user_data", principalSub: "usr_a", limit: "2/minute" })).allowed).toBe(true);
    clock.advance(30);
    expect((await limiter.take({ capability: "erase_user_data", principalSub: "usr_a", limit: "2/minute" })).allowed).toBe(true);
    clock.advance(1);

    const refused = await limiter.take({ capability: "erase_user_data", principalSub: "usr_a", limit: "2/minute" });
    expect(refused.allowed).toBe(false);
    // Oldest admit t0 exits at t0+60; now is t0+31, so the wait is 29.
    expect(refused.retry_after_seconds).toBe(29);
  });

  it("does not reset a day tier at midnight", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T23:59:30.000Z");
    const limiter = limiterFor(db, clock);

    expect((await limiter.take({ capability: "request_send", principalSub: "usr_a", limit: "1/day" })).allowed).toBe(true);
    // A sliding day window, not a calendar bucket, still holds the 23:59:30 admit.
    clock.advance(90);
    const refused = await limiter.take({ capability: "request_send", principalSub: "usr_a", limit: "1/day" });
    expect(refused.allowed).toBe(false);
    // 23:59:30 + 24h − 00:01:00 = 86,310 seconds.
    expect(refused.retry_after_seconds).toBe(86310);
  });

  it("enforces every declared tier, not just the shortest", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:00:00.000Z");
    const limiter = limiterFor(db, clock);
    const limit = "2/minute, 2/hour";

    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit })).allowed).toBe(true);
    clock.advance(120);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit })).allowed).toBe(true);
    clock.advance(120);
    const refused = await limiter.take({ capability: "c", principalSub: "usr_a", limit });
    expect(refused.allowed).toBe(false);
    // Oldest admit is t0; 3600 − 240 = 3360 seconds until the hour tier frees.
    expect(refused.retry_after_seconds).toBe(3360);
  });

  it("inserts no row on a refusal, so a refused loop cannot grow the log", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);
    for (let i = 0; i < 3; i += 1) {
      await limiter.take({ capability: "c", principalSub: "usr_a", limit: "3/minute" });
    }
    for (let i = 0; i < 5; i += 1) {
      expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "3/minute" })).allowed).toBe(false);
    }
    expect(await rows(db, "c", "usr_a")).toBe(3);
  });

  it("prunes rows older than the longest declared window", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "2/minute" })).allowed).toBe(true);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "2/minute" })).allowed).toBe(true);
    expect(await rows(db, "c", "usr_a")).toBe(2);

    clock.advance(61);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "2/minute" })).allowed).toBe(true);
    expect(await rows(db, "c", "usr_a")).toBe(1);
  });

  it("keeps a separate log per acting principal and per capability", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "1/minute" })).allowed).toBe(true);
    // Keyed on the acting principal (`CAP-17`) and on the capability.
    expect((await limiter.take({ capability: "c", principalSub: "usr_b", limit: "1/minute" })).allowed).toBe(true);
    expect((await limiter.take({ capability: "other", principalSub: "usr_a", limit: "1/minute" })).allowed).toBe(true);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "1/minute" })).allowed).toBe(false);
  });

  // This key's lock in this database only: concurrent live files take advisory locks too, and another run takes this one.
  const HELD_KEY = `SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND objsubid = 1
      AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0::bigint)
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;

  it("takes the transaction-scoped advisory lock, and holds nothing after the commit", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);

    // The limiter's lock statement, run literally to prove the engine supports it.
    await db.raw("BEGIN");
    await db.raw("SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))", ["c:usr_a"]);
    const held = await db.raw(HELD_KEY, ["c:usr_a"]);
    expect(Number(held.rows[0]?.["n"])).toBeGreaterThan(0);
    await db.raw("COMMIT");
    // Transaction-scoped: a pooled connection carries no lock to the next caller.
    const released = await db.raw(HELD_KEY, ["c:usr_a"]);
    expect(Number(released.rows[0]?.["n"])).toBe(0);

    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "1/minute" })).allowed).toBe(true);
    const after = await db.raw(HELD_KEY, ["c:usr_a"]);
    expect(Number(after.rows[0]?.["n"])).toBe(0);
  });

  it("names the exit of the admit that brings the count below a LOWERED limit", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);
    for (let i = 0; i < 3; i += 1) {
      expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "3/minute" })).allowed).toBe(true);
      clock.advance(10);
    }
    // Admits at t0, t0+10, t0+20, limit lowered to 1, now t0+30: the wait is
    // until the third-oldest exits (50s), not the oldest (30s).
    const refused = await limiter.take({ capability: "c", principalSub: "usr_a", limit: "1/minute" });
    expect(refused).toEqual({ allowed: false, retry_after_seconds: 50 });
    clock.advance(49);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "1/minute" })).allowed).toBe(false);
    clock.advance(1);
    expect((await limiter.take({ capability: "c", principalSub: "usr_a", limit: "1/minute" })).allowed).toBe(true);
  });
});

describe("CAP-17, pruning what keys that never return leave behind", () => {
  it("removes admits older than a day across every key, and nothing newer", async () => {
    const db = createLocalDb();
    const clock = testClock("2026-05-08T18:54:00.000Z");
    const limiter = limiterFor(db, clock);
    await limiter.take({ capability: "c", principalSub: "usr_gone", limit: "5/day" });
    clock.advance(12 * 60 * 60);
    await limiter.take({ capability: "c", principalSub: "usr_recent", limit: "5/day" });
    clock.advance(12 * 60 * 60);

    expect(await pruneRateLimitAdmits({ client: async () => db.as(LIVE_ROLES.prune).client, tables: TABLES, now: clock.now })).toBe(1);
    expect(await rows(db, "c", "usr_gone")).toBe(0);
    expect(await rows(db, "c", "usr_recent")).toBe(1);
  });
});
