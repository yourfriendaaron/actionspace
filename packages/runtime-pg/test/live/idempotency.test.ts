/**
 * The `IdempotencyStore` obligations (`ports.ts`, `API-13`, `CAP-23`) on a
 * real server: the composite key, the atomic standalone claim, the lease and
 * retention window, and the claim token that `complete` and `release` must
 * present.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { IdempotencyClaim, UnitOfWork } from "@yourfriendaaron/capability";
import {
  createPgIdempotencyStore,
  IdempotencyClaimLost,
  pruneIdempotencyKeys,
  RUNTIME_PG_TABLES,
} from "../../src/index.js";
import type { IdempotencyConfig, Queryable } from "../../src/index.js";
import { closeLocalDb, createLocalDb, createPooledDb, testClock } from "./support.js";
import { LIVE_ROLES } from "./template.js";

afterAll(() => closeLocalDb());

const TABLES = RUNTIME_PG_TABLES;

function store(lease_seconds?: number) {
  const db = createLocalDb();
  const clock = testClock("2026-05-08T18:54:00.000Z");
  const config: IdempotencyConfig = {
    client: async () => db.runtime.client,
    handleOf: () => db.runtime.client,
    tables: TABLES,
    now: clock.now,
    ...(lease_seconds === undefined ? {} : { lease_seconds }),
  };
  // The prune job logs in as its own role.
  const prune: IdempotencyConfig = { ...config, client: async () => db.as(LIVE_ROLES.prune).client };
  return { clock, db, config, prune, store: createPgIdempotencyStore(config) };
}

const args = { capability: "erase_user_data", principalSub: "usr_a", key: "k-1", intent_hash: "h-1" };

function tokenOf(claim: IdempotencyClaim): string {
  expect(claim.status).toBe("claimed");
  return claim.status === "claimed" ? claim.claim_token : "";
}

describe("API-13, the claim", () => {
  it("claims a free key, reports a live claim in flight, and frees it on release", async () => {
    const { store: idem } = store();
    const claim_token = tokenOf(await idem.claim(args));
    expect(await idem.claim(args)).toEqual({ status: "in_flight", intent_hash: "h-1" });
    await idem.release({ ...args, claim_token });
    expect((await idem.claim(args)).status).toBe("claimed");
  });

  it("hands every claim a fresh token", async () => {
    const { store: idem } = store();
    const first = tokenOf(await idem.claim(args));
    await idem.release({ ...args, claim_token: first });
    expect(tokenOf(await idem.claim(args))).not.toBe(first);
  });

  it("keys on the acting principal as well as the capability and the key", async () => {
    const { store: idem } = store();
    expect((await idem.claim(args)).status).toBe("claimed");
    expect((await idem.claim({ ...args, principalSub: "usr_b" })).status).toBe("claimed");
    expect((await idem.claim({ ...args, capability: "other" })).status).toBe("claimed");
  });

  it("takes a claim over once its lease has passed", async () => {
    const { store: idem, clock } = store(60);
    await idem.claim(args);
    clock.advance(59);
    expect(await idem.claim(args)).toMatchObject({ status: "in_flight" });
    clock.advance(2);
    expect((await idem.claim(args)).status).toBe("claimed");
  });

  it("lets exactly one of many concurrent claims win", async () => {
    const pooled = await createPooledDb(8);
    try {
      const idem = createPgIdempotencyStore({
        client: async () => pooled.client,
        handleOf: () => pooled.client,
        tables: TABLES,
      });
      const claims = await Promise.all(Array.from({ length: 16 }, () => idem.claim(args)));
      expect(claims.filter((claim) => claim.status === "claimed")).toHaveLength(1);
      expect(claims.filter((claim) => claim.status === "in_flight")).toHaveLength(15);
    } finally {
      await pooled.close();
    }
  });
});

describe("API-13, the claim token", () => {
  it("refuses a stale holder's complete and release after its lease was taken over", async () => {
    const { store: idem, clock } = store(60);
    const stale = tokenOf(await idem.claim(args));
    clock.advance(61);
    const current = tokenOf(await idem.claim(args));

    await expect(idem.complete({ ...args, claim_token: stale, output: { stale: true } })).rejects.toBeInstanceOf(
      IdempotencyClaimLost,
    );
    await expect(idem.release({ ...args, claim_token: stale })).rejects.toBeInstanceOf(IdempotencyClaimLost);

    // The new holder's claim is untouched and completes normally.
    expect(await idem.claim(args)).toMatchObject({ status: "in_flight" });
    await idem.complete({ ...args, claim_token: current, output: { current: true } });
    expect(await idem.claim(args)).toMatchObject({ status: "completed", output: { current: true } });
  });

  it("refuses a release of a completed response, which a later retry is owed", async () => {
    const { store: idem } = store();
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: { ok: true } });
    await expect(idem.release({ ...args, claim_token })).rejects.toBeInstanceOf(IdempotencyClaimLost);
    expect(await idem.claim(args)).toMatchObject({ status: "completed", output: { ok: true } });
  });

  it("refuses a second complete under the same token", async () => {
    const { store: idem } = store();
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: { n: 1 } });
    await expect(idem.complete({ ...args, claim_token, output: { n: 2 } })).rejects.toBeInstanceOf(
      IdempotencyClaimLost,
    );
  });
});

describe("API-13, complete and the retention window", () => {
  it("replays the stored output for a retry inside the window", async () => {
    const { store: idem, clock } = store();
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: { deleted: 3 } });
    clock.advance(23 * 60 * 60);
    expect(await idem.claim(args)).toEqual({
      status: "completed",
      intent_hash: "h-1",
      output: { deleted: 3 },
    });
  });

  // Catches: a completion jsonb refuses, which rolls back the write its output describes.
  it("completes a claim whose output holds a NUL or half a surrogate pair", async () => {
    const { store: idem } = store();
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: { subject: "a\u0000b\ud83d" } });
    expect(await idem.claim(args)).toMatchObject({ status: "completed", output: { subject: "a\ufffdb\ufffd" } });
  });

  it("keeps an unobserved mark with the response and returns it to a retry (AUD-17)", async () => {
    const { store: idem } = store();
    const unobserved = { provider: "stripe", idempotency_key: "inv_01:capture:3" };
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: { deleted: 3 }, unobserved });
    expect(await idem.claim(args)).toEqual({
      status: "completed",
      intent_hash: "h-1",
      output: { deleted: 3 },
      unobserved,
    });
  });

  it("clears a mark when the key is claimed again past retention", async () => {
    const { store: idem, clock } = store();
    const first = tokenOf(await idem.claim(args));
    await idem.complete({
      ...args,
      claim_token: first,
      output: { deleted: 3 },
      unobserved: { provider: "stripe", idempotency_key: "inv_01:capture:3" },
    });
    clock.advance(24 * 60 * 60 + 60);
    const second = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token: second, output: { deleted: 0 } });
    expect(await idem.claim(args)).toEqual({ status: "completed", intent_hash: "h-1", output: { deleted: 0 } });
  });

  it("stops replaying past twenty-four hours, so a legitimate retry runs", async () => {
    const { store: idem, clock } = store();
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: { deleted: 3 } });
    clock.advance(24 * 60 * 60 + 60);
    expect((await idem.claim(args)).status).toBe("claimed");
  });

  it("writes the record on the unit's handle, so it commits with the business write", async () => {
    const ran: string[] = [];
    const { store: idem } = store();
    const unit: UnitOfWork = {
      domain: "crm",
      read_only: false,
      handle: {
        query: async (text: string) => {
          ran.push(text);
          return { rows: [{ done: 1 }] };
        },
      } satisfies Queryable,
      commit: async () => undefined,
      rollback: async () => undefined,
    };
    const config = createPgIdempotencyStore({
      client: async () => {
        throw new Error("the standalone connection must not see the record");
      },
      handleOf: (u: UnitOfWork) => u.handle as Queryable,
      tables: TABLES,
    });
    const claim_token = tokenOf(await idem.claim(args));
    await config.complete({ ...args, claim_token, output: { ok: true }, unit });
    expect(ran).toHaveLength(1);
    expect(ran[0]).toContain("SET status = 'completed'");
    expect(await idem.claim(args)).toMatchObject({ status: "in_flight" });
  });
});

describe("API-13a, DATA-20: the stored response of a record that was erased", () => {
  const DAY = 24 * 60 * 60;
  const created = { person: { id: "per_1", full_name: "Ysabeau Thornquist" } };
  /** The rows whose stored response holds the erased record's name. */
  const holding = async (db: ReturnType<typeof store>["db"]): Promise<string[]> => {
    const found = await db.raw("SELECT key FROM runtime.idempotency_key WHERE output::text LIKE '%Ysabeau Thornquist%' ORDER BY key");
    return found.rows.map((row) => String(row["key"]));
  };

  it("replays it until its retention ends, never after, and holds its text until the prune runs or the key is claimed again", async () => {
    const { store: idem, clock, prune, db } = store();
    // Two keyed creates of the record, completed at the same instant; nothing the erasure does reaches either row.
    for (const key of ["retried", "left"]) {
      const claim_token = tokenOf(await idem.claim({ ...args, key }));
      await idem.complete({ ...args, key, claim_token, output: created });
    }

    // Inside retention: a repeat is answered with the stored response, to its last second.
    clock.advance(DAY - 1);
    expect(await idem.claim({ ...args, key: "retried" })).toEqual({ status: "completed", intent_hash: "h-1", output: created });
    expect(await pruneIdempotencyKeys(prune)).toBe(0);
    expect(await holding(db)).toEqual(["left", "retried"]);

    // Retention over, no prune yet: the text is still in the table, and no repeat is answered with it.
    clock.advance(1);
    expect(await holding(db)).toEqual(["left", "retried"]);
    const fresh = tokenOf(await idem.claim({ ...args, key: "retried" }));
    // The claim that took the key over cleared the stored response.
    expect(await holding(db)).toEqual(["left"]);
    expect(await idem.claim({ ...args, key: "retried" })).toEqual({ status: "in_flight", intent_hash: "h-1" });
    await idem.release({ ...args, key: "retried", claim_token: fresh });

    // The prune removes the row no one claimed again, and a repeat of its request is a fresh one.
    expect(await pruneIdempotencyKeys(prune)).toBe(1);
    expect(await holding(db)).toEqual([]);
    expect((await db.raw("SELECT 1 FROM runtime.idempotency_key")).rows).toEqual([]);
    expect((await idem.claim({ ...args, key: "left" })).status).toBe("claimed");
  });

  it("holds a longer retention the same way: the window is the one the app configures", async () => {
    const { clock, db } = store();
    const config: IdempotencyConfig = { client: async () => db.runtime.client, handleOf: () => db.runtime.client, tables: TABLES, now: clock.now, retention_seconds: 2 * DAY };
    const prune: IdempotencyConfig = { ...config, client: async () => db.as(LIVE_ROLES.prune).client };
    const idem = createPgIdempotencyStore(config);
    const claim_token = tokenOf(await idem.claim(args));
    await idem.complete({ ...args, claim_token, output: created });
    clock.advance(2 * DAY - 1);
    expect(await idem.claim(args)).toMatchObject({ status: "completed", output: created });
    expect(await pruneIdempotencyKeys(prune)).toBe(0);
    clock.advance(1);
    expect(await pruneIdempotencyKeys(prune)).toBe(1);
    expect(await holding(db)).toEqual([]);
  });
});

describe("pruning", () => {
  it("removes completed rows past retention and dead claims, and keeps live ones", async () => {
    const { store: idem, clock, prune, db } = store(60);
    const done = tokenOf(await idem.claim({ ...args, key: "done" }));
    await idem.complete({ ...args, key: "done", claim_token: done, output: {} });
    await idem.claim({ ...args, key: "dead" });
    clock.advance(24 * 60 * 60 + 61);
    await idem.claim({ ...args, key: "live" });

    expect(await pruneIdempotencyKeys(prune)).toBe(2);
    const left = await db.raw("SELECT key FROM runtime.idempotency_key ORDER BY key");
    expect(left.rows.map((row) => row["key"])).toEqual(["live"]);
  });

  it("deletes in batches of the size given and returns the total across both predicates", async () => {
    const { prune, db } = store(60);
    await seed(db.raw, { completed: 25, dead: 7, live: 3 });
    const recorded = recording(db.as(LIVE_ROLES.prune).client);

    expect(await pruneIdempotencyKeys({ ...prune, client: async () => recorded.client }, { batch_size: 10 })).toBe(32);
    // Completed: 10, 10, 5. Dead claims: 7.
    expect(recorded.deletes()).toBe(4);
    const left = await db.raw("SELECT count(*)::int AS n FROM runtime.idempotency_key");
    expect(left.rows[0]?.["n"]).toBe(3);
  });

  it("stops at max_rows and leaves the rest for the next run", async () => {
    const { prune, db } = store(60);
    await seed(db.raw, { completed: 12, dead: 4, live: 0 });

    expect(await pruneIdempotencyKeys(prune, { batch_size: 5, max_rows: 10 })).toBe(10);
    expect(await pruneIdempotencyKeys(prune, { batch_size: 5, max_rows: 10 })).toBe(6);
    expect(await pruneIdempotencyKeys(prune, { batch_size: 5, max_rows: 10 })).toBe(0);
  });

  it("refuses a batch size or cap that is not a whole number of rows", async () => {
    const { prune } = store(60);
    await expect(pruneIdempotencyKeys(prune, { batch_size: 0 })).rejects.toThrow(/batch_size/);
    await expect(pruneIdempotencyKeys(prune, { max_rows: 1.5 })).rejects.toThrow(/max_rows/);
  });

  it("reads each batch by its predicate's partial index and deletes it by ctid, never a sequential scan", async () => {
    const { config, db } = store(60);
    await seed(db.raw, { completed: 5000, dead: 5000, live: 20_000 });
    await db.raw("ANALYZE runtime.idempotency_key");
    // Each statement the prune sends, answered as an empty batch so it moves on and nothing is deleted.
    const sent: string[] = [];
    const capture: Queryable = {
      query: async (text) => {
        sent.push(text);
        return { rows: [{ n: 0 }] };
      },
    };
    expect(await pruneIdempotencyKeys({ ...config, client: async () => capture })).toBe(0);

    const [completed, dead] = sent;
    expect(completed).toBeDefined();
    expect(dead).toBeDefined();
    const plan = async (sql: string) => {
      const explain = `EXPLAIN ${sql}`;
      return (await db.raw(explain, [new Date("2026-05-07T18:54:00.000Z"), 1000])).rows
        .map((row) => String(row["QUERY PLAN"]))
        .join("\n");
    };
    const completedPlan = await plan(completed ?? "");
    expect(completedPlan).toContain("idx_idempotency_key_completed");
    // The delete itself locates the batch's rows by ctid.
    expect(completedPlan).toContain("Tid Scan");
    expect(completedPlan).not.toContain("Seq Scan");
    const deadPlan = await plan(dead ?? "");
    expect(deadPlan).toContain("idx_idempotency_key_lease");
    expect(deadPlan).toContain("Tid Scan");
    expect(deadPlan).not.toContain("Seq Scan");
  });
});

/**
 * Rows relative to the store's clock (2026-05-08T18:54Z, so the cutoff at the
 * default retention is 2026-05-07T18:54Z): completed past retention, claims
 * whose lease expired past it, and live rows (half completed inside
 * retention, half claims with a lease still running) that no prune removes.
 */
async function seed(
  raw: (text: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
  counts: { completed: number; dead: number; live: number },
): Promise<void> {
  const insert = `INSERT INTO runtime.idempotency_key
      (capability, principal_sub, key, intent_hash, claim_token, status, output, claimed_at, lease_expires_at, completed_at)
    SELECT 'cap', 'usr', $1 || g, 'h', 't' || g, $2, CASE WHEN $2 = 'completed' THEN '{}'::jsonb END,
           $3::timestamptz, CASE WHEN $2 = 'in_flight' THEN $3::timestamptz + interval '1 minute' END,
           CASE WHEN $2 = 'completed' THEN $3::timestamptz END
      FROM generate_series(1, $4::int) AS g`;
  await raw(insert, ["completed-", "completed", "2026-05-06T00:00:00.000Z", counts.completed]);
  await raw(insert, ["dead-", "in_flight", "2026-05-06T00:00:00.000Z", counts.dead]);
  const live = Math.floor(counts.live / 2);
  await raw(insert, ["live-done-", "completed", "2026-05-08T18:00:00.000Z", live]);
  await raw(insert, ["live-claim-", "in_flight", "2026-05-08T18:54:00.000Z", counts.live - live]);
}

/** Counts the batches a prune runs. */
function recording(client: Queryable) {
  const sent: string[] = [];
  return {
    client: {
      query: (text: string, values?: readonly unknown[]) => {
        sent.push(text);
        return client.query(text, values);
      },
    } satisfies Queryable,
    deletes: () => sent.filter((text) => text.includes("DELETE FROM")).length,
  };
}
