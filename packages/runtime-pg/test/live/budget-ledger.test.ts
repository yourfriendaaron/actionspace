/**
 * The ledger's two keys over one set of rows (`CAP-18`), in micro-units of a
 * minor unit (`DATA-12`) and per owner bucket (`CAP-17`), on a real server, as
 * the invocation role; the day boundary is the injected clock's. The
 * whole-minor-unit row a release before migration 0004 reads, and the index
 * the principal-wide read runs on, are checked here too (`DATA-07`, `DATA-10`).
 * The audit drain's spend feed reads these rows as the drain role and reports
 * each moved day total to the kernel, and an enrolled app's policy is stored,
 * enforced and confirmed (`CAP-18`).
 */
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { afterAll, describe, expect, it } from "vitest";
import { createPgBudgetLedger, drainAuditOutboxToKernel, pruneBudgetSpend, RUNTIME_PG_TABLES } from "../../src/index.js";
import { closeLocalDb, createLocalDb, createPooledDb, testClock } from "./support.js";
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

  it.each([
    { from: "one bucket", bucket: "usr_a", whole: "1" },
    // The whole row rounds each bucket up, and the read takes the same ceilings off again.
    { from: "two buckets", bucket: "usr_a|usr_b", whole: "2" },
  ])("counts two reports that overlap from $from once each, in the whole-minor-unit row too", async ({ bucket, whole: expected }) => {
    const pool = await createPooledDb(3);
    const connection = await pool.connect();
    const storeOn = (client: Pick<typeof pool.client, "query">) =>
      createPgBudgetLedger({ client: async () => client, handleOf: () => client, tables: TABLES, now: testClock("2026-05-08T18:54:00.000Z").now });
    try {
      const report = { capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: 0.4 } };
      await connection.query("BEGIN");
      await storeOn(connection).record(report);
      const second = storeOn(pool.client).record({ ...report, bucket });
      // Asks who waits on this connection: another run's waits are on the server too.
      await expect
        .poll(async () => (await connection.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = 'transactionid' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))")).rows[0]?.["n"])
        .toBeGreaterThan(0);
      await connection.query("COMMIT");
      await second;
      // 0.8 of a minor unit was spent, so a cap of 1 has room.
      const whole = (await pool.raw("SELECT amount::text AS total FROM runtime.budget_spend")).rows;
      const room = await storeOn(pool.client).hasRoom({ key: { capability: "c" }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 1 } });
      expect({ whole, room }).toEqual({ whole: [{ total: expected }], room: true });
    } finally {
      await connection.release();
      await pool.close();
    }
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
          AND c.relname IN ('idx_budget_spend_micro_principal_day', 'idx_budget_spend_principal_day', 'idx_budget_spend_micro_unreported', 'idx_budget_spend_micro_owner_day')
        ORDER BY c.relname`,
    );
    expect(indexes.rows.map((row) => row["name"])).toEqual([
      "idx_budget_spend_micro_owner_day",
      "idx_budget_spend_micro_principal_day",
      "idx_budget_spend_micro_unreported",
      "idx_budget_spend_principal_day",
    ]);
    expect(indexes.rows.map((row) => row["valid"])).toEqual([true, true, true, true]);
    expect(indexes.rows.map((row) => row["definition"])).toEqual([
      // The owner's share read `ownerRoom` asks on every spend-capped call (CAP-18d).
      expect.stringContaining("ON runtime.budget_spend_micro USING btree (budget_subject, window_day)"),
      expect.stringContaining("ON runtime.budget_spend_micro USING btree (principal_sub, window_day, currency)"),
      // The spend feed's moved-row scan (CAP-18d) reads only the rows the kernel has not recorded.
      expect.stringMatching(/ON runtime\.budget_spend_micro USING btree \(window_day, capability, principal_sub, currency\) WHERE \(reported_amount IS DISTINCT FROM amount\)$/),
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

/** A user subject the kernel takes as an owner: `usr_` + a canonical ULID. */
const ALICE = "usr_01JA1ACE000000000000000000";
const NOW = "2026-05-08T18:54:00.000Z";

interface KernelCall {
  path: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

/**
 * The kernel's spend routes as the feed meets them: each report recorded, the
 * policy snapshot `policy` serves, and its receipts. `answer` overrides a
 * route's status; a `5xx` carries a `Retry-After` past the call's budget, so
 * it is answered once and not retried.
 */
function fakeKernel(options: {
  policy?: { revision: number; defaults?: unknown[]; overrides?: unknown[] };
  answer?: (path: string, body: unknown) => number | undefined;
} = {}) {
  const calls: KernelCall[] = [];
  const receipts: number[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown);
    calls.push({ path: url.pathname, method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization"), body });
    const status = options.answer?.(url.pathname, body);
    if (status !== undefined && status >= 300) {
      return new Response(JSON.stringify({ code: "refused" }), { status, headers: { "content-type": "application/problem+json", "retry-after": "600" } });
    }
    if (url.pathname === "/v1/spend/reports") return Response.json({ outcome: "recorded" });
    if (url.pathname === "/v1/spend/policy/snapshot" && options.policy !== undefined) {
      return Response.json({ app: "crm", defaults: [], overrides: [], authorized_subjects: [], ...options.policy });
    }
    if (url.pathname === "/v1/spend/policy/receipts") {
      const revision = (body as { revision: number }).revision;
      const held = receipts.at(-1) ?? -1;
      if (revision <= held) return new Response(JSON.stringify({ code: "kernel.spend_policy_receipt_replay" }), { status: 409 });
      receipts.push(revision);
      return Response.json({ revision, outcome: "recorded" });
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return {
    calls,
    receipts,
    fetch,
    reports: () => calls.filter((call) => call.path === "/v1/spend/reports").map((call) => (call.body as { report: unknown }).report),
  };
}

function feed() {
  const db = createLocalDb();
  const clock = testClock(NOW);
  const ledger = createPgBudgetLedger({
    client: async () => db.runtime.client,
    handleOf: () => db.runtime.client,
    tables: TABLES,
    now: clock.now,
  });
  // Each token the drain asks for, as the scopes it handed the minter.
  const minted: (readonly string[] | undefined)[] = [];
  const drain = (kernel: { fetch: typeof globalThis.fetch }, extra: { spendPolicy?: boolean; logger?: ReturnType<typeof captureLogger>; runBudgetMs?: number } = {}) =>
    drainAuditOutboxToKernel({
      client: async () => db.as(LIVE_ROLES.drain).client,
      kernelIssuer: "https://kernel.example.test/",
      serviceToken: async (request) => {
        minted.push(request?.scopes);
        return "svc_tok";
      },
      logger: extra.logger ?? captureLogger(),
      now: clock.now,
      deliveredRetentionSeconds: 24 * 60 * 60,
      ...(extra.spendPolicy === undefined ? {} : { spendPolicy: extra.spendPolicy }),
      ...(extra.runBudgetMs === undefined ? {} : { runBudgetMs: extra.runBudgetMs }),
      fetch: kernel.fetch,
    });
  return { db, clock, ledger, drain, minted };
}

const byJson = (rows: unknown[]) => [...rows].map((row) => JSON.stringify(row)).sort().map((row) => JSON.parse(row) as unknown);

// The bug: spend booked in an app's ledger never reached the kernel's spend
// record, so the kernel's spend page showed nothing an app spent.
describe("CAP-18, the audit drain reports the ledger's day totals to the kernel", () => {
  it("reports spend booked through BudgetLedger.record directly, one user's chat and background as two dimensioned totals, the rest unallocated, exact to the micro-unit", async () => {
    const { ledger, drain } = feed();
    // A job handler books straight into the ledger: no pipeline, no ctx.reportSpend.
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: "1.5" } });
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: "0.000001" } });
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "background" }, spend: { currency: "USD", amount: "0.25" } });
    await ledger.record({ capability: "sync_inbox", principalSub: "svc_sync", spend: { currency: "USD", amount: 2 } });
    const kernel = fakeKernel();

    const report = await drain(kernel);

    expect(kernel.calls.every((call) => call.method === "POST" && call.authorization === "Bearer svc_tok")).toBe(true);
    expect(byJson(kernel.reports())).toEqual(
      byJson([
        { capability: "draft_reply", principal_sub: ALICE, window_day: "2026-05-08", currency: "USD", amount: "1.500001", budget_subject: ALICE, bucket: "chat" },
        { capability: "draft_reply", principal_sub: ALICE, window_day: "2026-05-08", currency: "USD", amount: "0.25", budget_subject: ALICE, bucket: "background" },
        { capability: "sync_inbox", principal_sub: "svc_sync", window_day: "2026-05-08", currency: "USD", amount: "2", budget_subject: "unallocated", bucket: "unallocated" },
      ]),
    );
    expect(report).toMatchObject({ spend_tuples_sent: 2, spend_tuples_refused: 0, spend_stopped: false });
  });

  it("sends nothing when nothing moved, and a moved tuple again whole as its new cumulative totals, never an increment", async () => {
    const { ledger, drain } = feed();
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: 1 } });
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "background" }, spend: { currency: "USD", amount: 3 } });
    await drain(fakeKernel());

    const idle = fakeKernel();
    await drain(idle);
    expect(idle.calls).toEqual([]);

    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: 2 } });
    const moved = fakeKernel();
    await drain(moved);
    expect(byJson(moved.reports().map((row) => ({ bucket: (row as { bucket: string }).bucket, amount: (row as { amount: string }).amount })))).toEqual(
      byJson([
        { bucket: "chat", amount: "3" },
        { bucket: "background", amount: "3" },
      ]),
    );
  });

  // The bug: an older run's mark moved reported_amount back under a newer run's, so the next run re-sent a total the kernel already held.
  it("never marks a row back below what a newer overlapping run marked", async () => {
    const { ledger, drain } = feed();
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: 1 } });
    const inner = fakeKernel();
    const outer = fakeKernel();
    let overlapped = false;
    const overlapping = (async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
      if (!overlapped && String(input).endsWith("/v1/spend/reports")) {
        overlapped = true;
        // While this run's report is in flight, more spend lands and a second run reports and marks it.
        await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: 2 } });
        await drain(inner);
      }
      return outer.fetch(input, init);
    }) as typeof globalThis.fetch;
    await drain({ fetch: overlapping });
    expect(inner.reports()).toEqual([expect.objectContaining({ amount: "3" })]);

    const idle = fakeKernel();
    await drain(idle);
    expect(idle.calls).toEqual([]);
  });

  // The bug: a kernel outage lost the spend it was sent, or failed the audit drain with it.
  it("leaves every total to the next run when the kernel fails, and the audit drain still resolves", async () => {
    const { ledger, drain } = feed();
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: 1 } });
    const logger = captureLogger();
    const down = fakeKernel({ answer: (path) => (path === "/v1/spend/reports" ? 503 : undefined) });

    await expect(drain(down, { logger })).resolves.toMatchObject({ delivered: 0, spend_tuples_sent: 0, spend_stopped: true });
    logger.expectEvent("spend_feed_stopped", { reason: "kernel_refused", status: 503 });
    // The app's own capping reads its ledger, which the outage did not touch.
    expect(await ledger.hasRoom({ key: { capability: "draft_reply" }, principalSub: ALICE, cap: { currency: "USD", per_principal_per_day: 1 } })).toBe(false);

    const back = fakeKernel();
    await drain(back);
    expect(back.reports()).toEqual([
      { capability: "draft_reply", principal_sub: ALICE, window_day: "2026-05-08", currency: "USD", amount: "1", budget_subject: ALICE, bucket: "chat" },
    ]);
  });

  // The bug: a spend feed that failed on the ledger (a grant the app's role split lacks) failed the audit drain with it.
  it("logs a ledger the drain cannot read as spend_feed_failed and still resolves the audit drain", async () => {
    const { db, clock } = feed();
    const logger = captureLogger();
    const kernel = fakeKernel();

    const report = await drainAuditOutboxToKernel({
      client: async () => db.as(LIVE_ROLES.drain).client,
      kernelIssuer: "https://kernel.example.test/",
      serviceToken: async () => "svc_tok",
      logger,
      now: clock.now,
      deliveredRetentionSeconds: 24 * 60 * 60,
      spendTables: { ...TABLES, budget_spend_micro: "runtime.no_such_ledger" },
      fetch: kernel.fetch,
    });

    expect(report).toMatchObject({ delivered: 0, spend_tuples_sent: 0, spend_stopped: true });
    logger.expectEvent("spend_feed_failed", {});
    expect(kernel.calls).toEqual([]);
  });

  it("marks a total the kernel refuses for its content and logs it, so it is not re-sent until it moves", async () => {
    const { ledger, drain } = feed();
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, spend: { currency: "USD", amount: 1 } });
    const logger = captureLogger();

    await expect(drain(fakeKernel({ answer: () => 422 }), { logger })).resolves.toMatchObject({ spend_tuples_refused: 1, spend_stopped: false });
    logger.expectEvent("spend_report_refused", { capability: "draft_reply", status: 422 });
    const after = fakeKernel();
    await drain(after);
    expect(after.calls).toEqual([]);

    // The kernel takes no empty identifier (`report_budget_spend`), so such a tuple is refused here, never sent.
    await ledger.record({ capability: "", principalSub: ALICE, spend: { currency: "USD", amount: 1 } });
    const unfit = fakeKernel();
    const unfitLogger = captureLogger();
    await expect(drain(unfit, { logger: unfitLogger })).resolves.toMatchObject({ spend_tuples_refused: 1, spend_stopped: false });
    expect(unfit.calls).toEqual([]);
    unfitLogger.expectEvent("spend_report_refused", { capability: "unfit", status: 0 });
  });

  /** Users `usr_…1` to `usr_…n`, each a subject the kernel takes as an owner. */
  const users = (n: number) => Array.from({ length: n }, (_, i) => `usr_01JA1ACE00000000000000000${String(i + 1)}`);
  /** A delegated service principal books each user's chat spend in that user's own bucket of one tuple. */
  const bookEach = async (ledger: ReturnType<typeof feed>["ledger"], owners: readonly string[], amount: number) => {
    for (const owner of owners) {
      await ledger.record({ capability: "draft_reply", principalSub: "svc_desk", bucket: `svc_desk|${owner}`, owner: { budget_subject: owner, workload: "chat" }, spend: { currency: "USD", amount } });
    }
  };
  const owners = (reports: unknown[]) => reports.map((row) => `${(row as { budget_subject: string }).budget_subject}/${(row as { bucket: string }).bucket}=${(row as { amount: string }).amount}`);

  // The bug: one user's spend moving re-sent every user's total of the tuple, one kernel call each.
  it("re-sends only the reports a moved row counts toward, each as the tuple's cumulative total", async () => {
    const { ledger, drain } = feed();
    const team = users(5);
    await bookEach(ledger, team, 1);
    const first = fakeKernel();
    await drain(first);
    expect(first.reports()).toHaveLength(5);

    await bookEach(ledger, [team[2]!], 2);
    const moved = fakeKernel();
    await expect(drain(moved)).resolves.toMatchObject({ spend_tuples_sent: 1, spend_stopped: false });
    expect(owners(moved.reports())).toEqual([`${team[2]!}/chat=3`]);
  });

  // The bug: a run past its stop time kept sending a tuple's reports, and a stop marked nothing, so the next run began again from the tuple's head.
  it("starts no report past the run's stop time, marks only the rows whose reports landed, and sends the rest next run", async () => {
    const { ledger, clock, drain } = feed();
    const team = users(3);
    await bookEach(ledger, team, 1);
    // Each report takes a second of the run's 1.5 s budget, so the second starts at 1 s and the third would start at 2 s.
    const slow = fakeKernel({
      answer: (path) => {
        if (path === "/v1/spend/reports") clock.advance(1);
        return undefined;
      },
    });

    await expect(drain(slow, { runBudgetMs: 1500 })).resolves.toMatchObject({ spend_tuples_sent: 0, spend_stopped: true });
    expect(owners(slow.reports())).toEqual([`${team[0]!}/chat=1`, `${team[1]!}/chat=1`]);

    const next = fakeKernel();
    await expect(drain(next)).resolves.toMatchObject({ spend_tuples_sent: 1, spend_stopped: false });
    expect(owners(next.reports())).toEqual([`${team[2]!}/chat=1`]);
  });

  // The bug: a report refused for its content ended its tuple, and the tuple was marked, so its later reports were never sent.
  it("sends and marks a tuple's other reports past one the kernel refuses for its content", async () => {
    const { ledger, drain } = feed();
    const team = users(3);
    await bookEach(ledger, team, 1);
    const logger = captureLogger();
    const refusing = fakeKernel({
      answer: (path, body) => (path === "/v1/spend/reports" && (body as { report: { budget_subject: string } }).report.budget_subject === team[1] ? 422 : undefined),
    });

    await expect(drain(refusing, { logger })).resolves.toMatchObject({ spend_tuples_refused: 1, spend_stopped: false });
    expect(owners(refusing.reports())).toEqual([`${team[0]!}/chat=1`, `${team[1]!}/chat=1`, `${team[2]!}/chat=1`]);
    logger.expectEvent("spend_report_refused", { capability: "draft_reply", status: 422 });

    const after = fakeKernel();
    await drain(after);
    expect(after.calls).toEqual([]);
  });

  it("books another user's spend on a row a first user owns as the row's unallocated rest, and reports it so", async () => {
    const { db, ledger, drain } = feed();
    const [alice, bob] = users(2);
    await ledger.record({ capability: "draft_reply", principalSub: "svc_desk", owner: { budget_subject: alice!, workload: "chat" }, spend: { currency: "USD", amount: 1 } });
    await ledger.record({ capability: "draft_reply", principalSub: "svc_desk", owner: { budget_subject: alice!, workload: "background" }, spend: { currency: "USD", amount: "0.5" } });
    await ledger.record({ capability: "draft_reply", principalSub: "svc_desk", owner: { budget_subject: bob!, workload: "chat" }, spend: { currency: "USD", amount: 2 } });

    const row = await db.raw("SELECT budget_subject, amount::text AS amount, chat_amount::text AS chat, background_amount::text AS background FROM runtime.budget_spend_micro");
    expect(row.rows).toEqual([{ budget_subject: alice, amount: "3500000", chat: "1000000", background: "500000" }]);

    const kernel = fakeKernel();
    await drain(kernel);
    expect(byJson(owners(kernel.reports()))).toEqual(byJson([`${alice!}/chat=1`, `${alice!}/background=0.5`, "unallocated/unallocated=2"]));
  });
});

// The bug: an app the kernel enrolled in the spend policy never read it or
// confirmed it, so the policy stayed Pending and no user's limit applied.
describe("CAP-18, an enrolled app's spend policy", () => {
  const policy = (revision: number, chat: string) => ({
    revision,
    defaults: [
      { bucket: "chat", currency: "USD", amount: chat, revision },
      { bucket: "background", currency: "USD", amount: "1.00", revision },
    ],
    overrides: [],
  });

  it("stores the snapshot as the caps it enforces and confirms the revision once", async () => {
    const { ledger, drain } = feed();
    const kernel = fakeKernel({ policy: policy(2, "0.05") });

    await expect(drain(kernel, { spendPolicy: true })).resolves.toMatchObject({ spend_policy_revision: 2, spend_policy_confirmed: true });
    expect(kernel.receipts).toEqual([2]);

    // $0.05 is five cents: a chat call has room until five cents are booked.
    const chat = { budget_subject: ALICE, workload: "chat" as const };
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(true);
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: chat, spend: { currency: "USD", amount: "4.999999" } });
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(true);
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: chat, spend: { currency: "USD", amount: "0.000001" } });
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(false);
    // The background cap is its own.
    expect(await ledger.ownerRoom?.({ owner: { budget_subject: ALICE, workload: "background" } })).toBe(true);

    const again = fakeKernel({ policy: policy(2, "0.05") });
    await drain(again, { spendPolicy: true });
    expect(again.calls.map((call) => call.path)).not.toContain("/v1/spend/policy/receipts");
  });

  it("applies a user's override before the default", async () => {
    const { ledger, drain } = feed();
    await drain(
      fakeKernel({ policy: { ...policy(1, "5.00"), overrides: [{ subject: ALICE, bucket: "chat", currency: "USD", amount: "0", revision: 1 }] } }),
      { spendPolicy: true },
    );

    expect(await ledger.ownerRoom?.({ owner: { budget_subject: ALICE, workload: "chat" } })).toBe(false);
    expect(await ledger.ownerRoom?.({ owner: { budget_subject: "usr_01JB0B00000000000000000000", workload: "chat" } })).toBe(true);
  });

  it("picks up a newer revision on the next read and confirms it", async () => {
    const { ledger, drain } = feed();
    const kernel = fakeKernel({ policy: policy(2, "5.00") });
    await drain(kernel, { spendPolicy: true });
    const chat = { budget_subject: ALICE, workload: "chat" as const };
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: chat, spend: { currency: "USD", amount: 10 } });
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(true);

    const newer = fakeKernel({ policy: policy(3, "0.10") });
    newer.receipts.push(2);
    await expect(drain(newer, { spendPolicy: true })).resolves.toMatchObject({ spend_policy_revision: 3, spend_policy_confirmed: true });

    expect(newer.receipts).toEqual([2, 3]);
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(false);
  });

  it("never sends a receipt the kernel already holds", async () => {
    const { drain } = feed();
    // The kernel answers a replay (it already holds revision 4): the app records it confirmed and sends no other.
    const replayed = fakeKernel({ policy: policy(4, "1.00") });
    replayed.receipts.push(4);
    await expect(drain(replayed, { spendPolicy: true })).resolves.toMatchObject({ spend_policy_revision: 4, spend_policy_confirmed: false });
    const after = fakeKernel({ policy: policy(4, "1.00") });
    await drain(after, { spendPolicy: true });
    expect(after.calls.map((call) => call.path)).toEqual(["/v1/spend/policy/snapshot"]);

  });

  it("never sends a receipt for a revision ahead of the one the kernel serves", async () => {
    const { drain } = feed();
    // Revision 5 is stored but its receipt is refused, so it stays unconfirmed.
    await drain(fakeKernel({ policy: policy(5, "1.00"), answer: (path) => (path === "/v1/spend/policy/receipts" ? 503 : undefined) }), { spendPolicy: true });

    // A kernel serving an older revision (a replica behind, a restore) gets no receipt for the newer one the app holds.
    const behind = fakeKernel({ policy: policy(3, "1.00") });
    await expect(drain(behind, { spendPolicy: true })).resolves.toMatchObject({ spend_policy_revision: 5 });
    expect(behind.calls.map((call) => call.path)).toEqual(["/v1/spend/policy/snapshot"]);
  });

  it("retries an unconfirmed receipt on the next run after the kernel refused it", async () => {
    const { drain } = feed();
    const refusing = fakeKernel({ policy: policy(1, "1.00"), answer: (path) => (path === "/v1/spend/policy/receipts" ? 503 : undefined) });
    await expect(drain(refusing, { spendPolicy: true })).resolves.toMatchObject({ spend_policy_revision: 1, spend_policy_confirmed: false });

    const back = fakeKernel({ policy: policy(1, "1.00") });
    await drain(back, { spendPolicy: true });
    expect(back.receipts).toEqual([1]);
  });

  it("makes no policy read and sends no receipt for an app that is not enrolled, and its ledger enforces no policy", async () => {
    const { ledger, drain } = feed();
    const chat = { budget_subject: ALICE, workload: "chat" as const };
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: chat, spend: { currency: "USD", amount: 1 } });
    const kernel = fakeKernel({ policy: policy(1, "0") });

    const report = await drain(kernel);

    expect(kernel.calls.map((call) => call.path)).toEqual(["/v1/spend/reports"]);
    expect(report).not.toHaveProperty("spend_policy_revision");
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(true);
  });

  // The bug: an app the composition stopped enrolling kept enforcing the caps it last stored, refusing its users' calls under a policy the kernel no longer applies to it.
  it("clears the stored caps and revision once the app is no longer enrolled, so its ledger enforces nothing", async () => {
    const { db, ledger, drain } = feed();
    const chat = { budget_subject: ALICE, workload: "chat" as const };
    await drain(fakeKernel({ policy: policy(3, "0") }), { spendPolicy: true });
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(false);

    const kernel = fakeKernel({ policy: policy(3, "0") });
    await drain(kernel);

    expect(kernel.calls.map((call) => call.path)).not.toContain("/v1/spend/policy/snapshot");
    expect(await ledger.ownerRoom?.({ owner: chat })).toBe(true);
    const { rows } = await db.as(LIVE_ROLES.drain).client.query("SELECT revision, confirmed_revision FROM runtime.spend_policy_revision");
    expect(rows).toEqual([{ revision: 0, confirmed_revision: null }]);
  });

  // The bug: a minter that requests named scopes and left out kernel:spend.write had every report refused, logged only as a warning with no scope, so nothing alerted on it.
  it("hands each call's scope to serviceToken, and logs a 403 at error naming the scope the token lacked", async () => {
    const { ledger, drain, minted } = feed();
    await ledger.record({ capability: "draft_reply", principalSub: ALICE, owner: { budget_subject: ALICE, workload: "chat" }, spend: { currency: "USD", amount: 1 } });
    await drain(fakeKernel({ policy: policy(1, "1.00") }), { spendPolicy: true });
    expect(minted).toEqual([["kernel:spend.write"], ["kernel:spend_policy.read"], ["kernel:spend_policy.receipt"]]);

    const { ledger: other, drain: refusedDrain } = feed();
    await other.record({ capability: "draft_reply", principalSub: ALICE, spend: { currency: "USD", amount: 1 } });
    const logger = captureLogger();
    await refusedDrain(fakeKernel({ policy: policy(1, "1.00"), answer: () => 403 }), { spendPolicy: true, logger });
    logger.expectEvent("spend_feed_stopped", { reason: "kernel_refused", status: 403, missing_scope: "kernel:spend.write" });
    logger.expectEvent("spend_policy_sync_stopped", { reason: "kernel_refused", status: 403, missing_scope: "kernel:spend_policy.read" });
    expect([...logger.events("spend_feed_stopped"), ...logger.events("spend_policy_sync_stopped")].map((line) => line.level)).toEqual(["error", "error"]);
  });
});
