/**
 * The ledger's two keys over one set of rows (`CAP-18`), in micro-units of a
 * minor unit (`DATA-12`) and per owner bucket (`CAP-17`), on a real server, as
 * the invocation role; the day boundary is the injected clock's. The
 * whole-minor-unit row a release before migration 0004 reads, and the index
 * the principal-wide read runs on, are checked here too (`DATA-07`, `DATA-10`).
 */
import { afterAll, describe, expect, it } from "vitest";
import { createPgBudgetLedger, pruneBudgetSpend, RUNTIME_PG_TABLES } from "../../src/index.js";
import { closeLocalDb, createLocalDb, testClock } from "./support.js";
import { LIVE_ROLES } from "./template.js";

afterAll(() => closeLocalDb());

const TABLES = RUNTIME_PG_TABLES;

const USD = { currency: "USD", per_principal_per_day: 10 };

function ledger() {
  const db = createLocalDb();
  const clock = testClock("2026-05-08T18:54:00.000Z");
  return {
    clock,
    db,
    store: createPgBudgetLedger({
      client: async () => db.runtime.client,
      handleOf: () => db.runtime.client,
      tables: TABLES,
      now: clock.now,
    }),
  };
}

describe("CAP-18, the per-capability key", () => {
  it("has room until the reported spend reaches the cap", async () => {
    const { store } = ledger();
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(true);
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: 6 } });
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(true);
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: 4 } });
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(false);
    expect(await store.hasRoom({ key: { capability: "other" }, principalSub: "usr_a", cap: USD })).toBe(true);
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_b", cap: USD })).toBe(true);
  });

  it("is denominated: a spend in another currency does not count against this cap", async () => {
    const { store } = ledger();
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "EUR", amount: 50 } });
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(true);
  });

  it("opens a new day when the clock crosses midnight UTC", async () => {
    const { store, clock } = ledger();
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: 10 } });
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(false);
    clock.advance(6 * 60 * 60);
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(true);
  });
});

describe("CAP-18, the principal-wide key is a sum over the same rows", () => {
  it("counts every capability the principal spent on", async () => {
    const { store } = ledger();
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: 4 } });
    await store.record({ capability: "summarize_thread", principalSub: "usr_a", spend: { currency: "USD", amount: 4 } });
    expect(await store.hasRoom({ key: { principal_wide: true }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 10 } })).toBe(true);
    await store.record({ capability: "summarize_thread", principalSub: "usr_a", spend: { currency: "USD", amount: 2 } });
    expect(await store.hasRoom({ key: { principal_wide: true }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 10 } })).toBe(false);
    // Same rows, different question (`CAP-18`): the per-capability key has room.
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "usr_a", cap: USD })).toBe(true);
    expect(await store.hasRoom({ key: { principal_wide: true }, principalSub: "usr_b", cap: { currency: "USD", per_principal_per_day: 10 } })).toBe(true);
  });

  it("an unreported ledger has room", async () => {
    const { store } = ledger();
    expect(await store.hasRoom({ key: { principal_wide: true }, principalSub: "usr_a", cap: USD })).toBe(true);
  });
});

describe("DATA-12, amounts are micro-units end to end", () => {
  it("records a 0.004 minor-unit call exactly", async () => {
    const { store, db } = ledger();
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 0.004 } });
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "0.004" } });
    const total = await db.raw("SELECT amount::text AS total FROM runtime.budget_spend_micro");
    expect(total.rows[0]?.["total"]).toBe("8000");
    // 0.008 of a cap of 1 minor unit: room left, where floored whole units would have counted nothing at all.
    expect(await store.hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 1 } })).toBe(true);
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "0.992" } });
    expect(await store.hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 1 } })).toBe(false);
  });

  it("throws on a string finer than six decimal places and records nothing, and rounds a number up to the next micro-unit", async () => {
    const { store, db } = ledger();
    await expect(store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "0.0000001" } })).rejects.toThrow(/six decimal places/);
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "1.2500000" } });
    let total = await db.raw("SELECT amount::text AS total FROM runtime.budget_spend_micro");
    expect(total.rows.map((row) => row["total"])).toEqual(["1250000"]);
    // A float-computed cost is counted, never refused: 1e-7 is one micro-unit, 5 * 0.0003 is exactly 1500.
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 1e-7 } });
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 5 * 0.0003 } });
    total = await db.raw("SELECT amount::text AS total FROM runtime.budget_spend_micro");
    expect(total.rows.map((row) => row["total"])).toEqual(["1251501"]);
  });

  it("stores a bigint total past 2^53 micro-units exactly, and still compares it to the cap", async () => {
    const { store, db } = ledger();
    const minor = 9_007_199_255;
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: minor } });
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: minor } });
    const total = await db.raw("SELECT amount::text AS total FROM runtime.budget_spend_micro");
    expect(total.rows[0]?.["total"]).toBe("18014398510000000");
    expect(await store.hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 2 * minor } })).toBe(false);
    expect(await store.hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 2 * minor + 1 } })).toBe(true);
  });

  it("stores a string amount digit for digit, past what a double holds", async () => {
    const { store, db } = ledger();
    // 9007199254740993000 micro-units: odd past 2^53 before the scale, so no double holds it.
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "9007199254740.993" } });
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "2" } });
    const total = await db.raw("SELECT amount::text AS total FROM runtime.budget_spend_micro");
    expect(total.rows[0]?.["total"]).toBe("9007199254742993000");
  });
});

describe("CAP-18, spend is held per owner bucket", () => {
  it("two principals on one delegated client hold separate buckets", async () => {
    const { store } = ledger();
    const cap = { currency: "USD", per_principal_per_day: 10 };
    const alice = "svc_desk|usr_alice";
    const bob = "svc_desk|usr_bob";
    await store.record({ capability: "draft_reply", principalSub: "svc_desk", bucket: alice, spend: { currency: "USD", amount: 10 } });
    expect(await store.hasRoom({ key: { capability: "draft_reply", bucket: alice }, principalSub: "svc_desk", cap })).toBe(false);
    expect(await store.hasRoom({ key: { capability: "draft_reply", bucket: bob }, principalSub: "svc_desk", cap })).toBe(true);
    expect(await store.hasRoom({ key: { principal_wide: true, bucket: bob }, principalSub: "svc_desk", cap })).toBe(true);
    await store.record({ capability: "draft_reply", principalSub: "svc_desk", bucket: bob, spend: { currency: "USD", amount: 4 } });
    // Without a bucket a key sums every bucket of the client.
    expect(await store.hasRoom({ key: { capability: "draft_reply" }, principalSub: "svc_desk", cap: { currency: "USD", per_principal_per_day: 14 } })).toBe(false);
    expect(await store.hasRoom({ key: { capability: "draft_reply", bucket: bob }, principalSub: "svc_desk", cap })).toBe(true);
  });

  it("files a spend recorded with no bucket under the principal's own", async () => {
    const { store, db } = ledger();
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 1 } });
    const rows = await db.raw("SELECT bucket FROM runtime.budget_spend_micro");
    expect(rows.rows).toEqual([{ bucket: "usr_a" }]);
    expect(await store.hasRoom({ key: { capability: "c", bucket: "usr_a" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 1 } })).toBe(false);
  });
});

describe("DATA-07, the deploy window of migration 0004", () => {
  it("spend the previous release records during the deploy window still counts against the cap", async () => {
    const { store, db } = ledger();
    const cap = { currency: "USD", per_principal_per_day: 10 };
    // The release before 0004 writes whole minor units to the old table, with no bucket.
    await db.raw(
      "INSERT INTO runtime.budget_spend (capability, principal_sub, window_day, currency, amount) VALUES ('draft_reply', 'usr_a', '2026-05-08', 'USD', 7)",
    );
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: "2.5" } });
    expect(await store.hasRoom({ key: { capability: "draft_reply", bucket: "usr_a" }, principalSub: "usr_a", cap })).toBe(true);
    // The old row gained the ceiling of this release's 2.5, so a previous release's reader sees 7 + 3.
    const halfway = await db.raw("SELECT amount::text AS amount FROM runtime.budget_spend");
    expect(halfway.rows).toEqual([{ amount: "10" }]);
    await store.record({ capability: "draft_reply", principalSub: "usr_a", spend: { currency: "USD", amount: "0.5" } });
    // 7 old + 3 new: the cap is reached under the principal's own bucket and under every bucket.
    expect(await store.hasRoom({ key: { capability: "draft_reply", bucket: "usr_a" }, principalSub: "usr_a", cap })).toBe(false);
    expect(await store.hasRoom({ key: { principal_wide: true }, principalSub: "usr_a", cap })).toBe(false);
    // An old row is its principal's own bucket, never a delegated user's.
    expect(await store.hasRoom({ key: { capability: "draft_reply", bucket: "usr_a|usr_b" }, principalSub: "usr_a", cap })).toBe(true);
    // The whole-minor-unit row did not add the 2.5 a second time: 7 + ceil(3) stands.
    const old = await db.raw("SELECT amount::text AS amount FROM runtime.budget_spend");
    expect(old.rows).toEqual([{ amount: "10" }]);
  });

  it("rounds the whole-minor-unit row up, so a previous release's reader never under-counts a fraction", async () => {
    const { store, db } = ledger();
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "0.004" } });
    const rounded = await db.raw("SELECT amount::text AS amount FROM runtime.budget_spend");
    expect(rounded.rows).toEqual([{ amount: "1" }]);
    // The cap is still compared in exact micro-units: 0.004 of a 1-unit cap is room.
    expect(await store.hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 1 } })).toBe(true);
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "0.997" } });
    // 1.001 units of spend, which the old row rounds up to 2 for the release before this one.
    const atCap = await db.raw("SELECT amount::text AS amount FROM runtime.budget_spend");
    expect(atCap.rows).toEqual([{ amount: "2" }]);
    expect(await store.hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 1 } })).toBe(false);
  });
});

describe("DATA-10, the principal-wide read runs on an index", () => {
  it("both spend ledgers carry a valid index on principal, day and currency", async () => {
    const db = createLocalDb();
    const indexes = await db.raw(
      `SELECT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(c.oid) AS definition
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'runtime'
          AND c.relname IN ('idx_budget_spend_micro_principal_day', 'idx_budget_spend_principal_day')
        ORDER BY c.relname`,
    );
    expect(indexes.rows.map((row) => row["name"])).toEqual([
      "idx_budget_spend_micro_principal_day",
      "idx_budget_spend_principal_day",
    ]);
    expect(indexes.rows.map((row) => row["valid"])).toEqual([true, true]);
    expect(indexes.rows.map((row) => row["definition"])).toEqual([
      expect.stringContaining("ON runtime.budget_spend_micro USING btree (principal_sub, window_day, currency)"),
      expect.stringContaining("ON runtime.budget_spend USING btree (principal_sub, window_day, currency)"),
    ]);
  });
});

describe("CAP-18, pruning past days", () => {
  it("removes days before the retained window and keeps today", async () => {
    const { store, clock, db } = ledger();
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 1 } });
    clock.advance(24 * 60 * 60);
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 1 } });
    clock.advance(24 * 60 * 60);
    await store.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 1 } });

    await db.raw(
      "INSERT INTO runtime.budget_spend (capability, principal_sub, window_day, currency, amount) VALUES ('c', 'usr_a', '2026-05-07', 'USD', 1)",
    );
    const config = { client: async () => db.as(LIVE_ROLES.prune).client, tables: TABLES, now: clock.now };
    // The old table's 2026-05-07 row goes with its rows for 05-08 and the new table's of 05-08.
    expect(await pruneBudgetSpend(config, { retain_days: 2 })).toBe(3);
    // Then 05-09 goes from both tables.
    expect(await pruneBudgetSpend(config, { retain_days: 1 })).toBe(2);
    const left = await db.raw("SELECT window_day::text AS day FROM runtime.budget_spend_micro");
    expect(left.rows.map((row) => row["day"])).toEqual(["2026-05-10"]);
    const leftOld = await db.raw("SELECT window_day::text AS day FROM runtime.budget_spend");
    expect(leftOld.rows.map((row) => row["day"])).toEqual(["2026-05-10"]);
  });
});
