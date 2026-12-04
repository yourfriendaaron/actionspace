/**
 * The outbox prune on a real server (`AUD-10`, `ARCH-21`): it removes only
 * delivered rows past the age given, in bounded batches read by the delivered
 * rows' partial index, and keeps every undelivered row, quarantined or not.
 * The packaged drain run delivers the queue to the kernel's ingest and then
 * prunes, under the drain role.
 */
import { auditIngestRequestSchema } from "@yourfriendaaron/capability";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { afterAll, describe, expect, it } from "vitest";
import { createPgAuditOutboxReader, createPgBudgetLedger, drainAuditOutboxToKernel, RUNTIME_PG_TABLES, settleQuarantinedAuditRows } from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import { closeLocalDb, createLocalDb, testClock } from "./support.js";
import { LIVE_ROLES } from "./template.js";
import type { LocalDb, RawQuery } from "./support.js";

afterAll(() => closeLocalDb());

const NOW = "2026-05-08T18:54:00.000Z";
const DAY = 24 * 60 * 60;

/** The drain job's reader, logged in as its role; `client` stands in for that connection when given. */
function outbox(db: LocalDb, client: Queryable = db.as(LIVE_ROLES.drain).client) {
  return createPgAuditOutboxReader({
    client: async () => client,
    table: RUNTIME_PG_TABLES.audit_outbox,
    now: testClock(NOW).now,
  });
}

/**
 * Rows staged two days before the clock: `old` delivered then, `recent`
 * delivered an hour ago, and `pending` and `quarantined` never delivered.
 */
async function seed(
  raw: RawQuery,
  counts: { old: number; recent: number; pending: number; quarantined: number },
): Promise<void> {
  const insert = `INSERT INTO runtime.audit_outbox (id, envelope, staged_at, delivered_at, quarantined_at, quarantine_status, quarantine_count)
    SELECT $1 || g, '{}'::jsonb, $2::timestamptz - interval '2 days', $3::timestamptz, $4::timestamptz,
           CASE WHEN $4::timestamptz IS NULL THEN NULL ELSE 422 END, CASE WHEN $4::timestamptz IS NULL THEN 0 ELSE 1 END
      FROM generate_series(1, $5::int) AS g`;
  const twoDaysAgo = new Date(new Date(NOW).getTime() - 2 * DAY * 1000);
  const hourAgo = new Date(new Date(NOW).getTime() - 3600 * 1000);
  await raw(insert, ["old-", NOW, twoDaysAgo, null, counts.old]);
  await raw(insert, ["recent-", NOW, hourAgo, null, counts.recent]);
  await raw(insert, ["pending-", NOW, null, null, counts.pending]);
  await raw(insert, ["quarantined-", NOW, null, twoDaysAgo, counts.quarantined]);
}

async function idsLeft(raw: RawQuery): Promise<Record<string, number>> {
  const result = await raw(
    `SELECT split_part(id, '-', 1) AS kind, count(*)::int AS n FROM runtime.audit_outbox GROUP BY 1 ORDER BY 1`,
  );
  return Object.fromEntries(result.rows.map((row) => [String(row["kind"]), Number(row["n"])]));
}

describe("AUD-10, pruneDelivered", () => {
  it("deletes delivered rows past the age in batches of the size given and returns the total", async () => {
    const sent: string[] = [];
    const db = createLocalDb();
    const counting: Queryable = {
      query: (text, values) => {
        sent.push(text);
        return db.as(LIVE_ROLES.drain).client.query(text, values);
      },
    };
    const reader = outbox(db, counting);
    await seed(db.raw, { old: 23, recent: 4, pending: 3, quarantined: 2 });

    expect(await reader.pruneDelivered(DAY, { batch_size: 10 })).toBe(23);
    // 10, 10, 3.
    expect(sent.filter((text) => text.includes("DELETE FROM")).length).toBe(3);
    expect(await idsLeft(db.raw)).toEqual({ pending: 3, quarantined: 2, recent: 4 });
  });

  it("keeps every undelivered row, quarantined or not, at any age", async () => {
    const db = createLocalDb();
    const reader = outbox(db);
    await seed(db.raw, { old: 2, recent: 2, pending: 5, quarantined: 5 });

    expect(await reader.pruneDelivered(0)).toBe(4);
    expect(await idsLeft(db.raw)).toEqual({ pending: 5, quarantined: 5 });
  });

  it("stops at max_rows and leaves the rest for the next run", async () => {
    const db = createLocalDb();
    const reader = outbox(db);
    await seed(db.raw, { old: 12, recent: 0, pending: 0, quarantined: 0 });

    expect(await reader.pruneDelivered(DAY, { batch_size: 5, max_rows: 8 })).toBe(8);
    expect(await reader.pruneDelivered(DAY, { batch_size: 5, max_rows: 8 })).toBe(4);
    expect(await reader.pruneDelivered(DAY, { batch_size: 5, max_rows: 8 })).toBe(0);
  });

  it("reads each batch by the delivered rows' partial index and deletes it by ctid, never a sequential scan", async () => {
    const db = createLocalDb();
    await seed(db.raw, { old: 5000, recent: 10_000, pending: 10_000, quarantined: 100 });
    await db.raw("ANALYZE runtime.audit_outbox");
    // The statement the prune sends, answered as an empty batch so nothing is deleted.
    const sent: string[] = [];
    const capture: Queryable = {
      query: async (text) => {
        sent.push(text);
        return { rows: [{ n: 0 }] };
      },
    };
    expect(await outbox(db, capture).pruneDelivered(DAY)).toBe(0);

    expect(sent).toHaveLength(1);
    const cutoff = new Date(new Date(NOW).getTime() - DAY * 1000);
    const explain = `EXPLAIN ${sent[0] ?? ""}`;
    const plan = (await db.raw(explain, [cutoff, 1000])).rows
      .map((row) => String(row["QUERY PLAN"]))
      .join("\n");
    expect(plan).toContain("idx_audit_outbox_delivered");
    // The delete itself locates the batch's rows by ctid.
    expect(plan).toContain("Tid Scan");
    expect(plan).not.toContain("Seq Scan");
  });
});

describe("AUD-10, drainAuditOutboxToKernel", () => {
  it("posts each pending row to the issuer's audit ingest with the service token, marks it, then prunes delivered rows past the retention", async () => {
    const db = createLocalDb();
    await seed(db.raw, { old: 3, recent: 2, pending: 0, quarantined: 1 });
    const envelope = auditIngestRequestSchema.parse({
      id: "aud_live_1",
      ts: NOW,
      app: "crm",
      build_stamp: "abcdef0.0123456789ab.0123456789ab",
      action: "crm.create_firm",
      result: "success",
      surface: "rest",
      principal: { sub: "usr_1", type: "user", jti: null },
      acting_for: { sub: "usr_1", type: "user" },
      resource: { type: "firm", id: "frm_1" },
      request: { id: "req_1", correlation_id: "cor_1" },
    });
    await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)", [
      envelope.id,
      JSON.stringify(envelope),
      NOW,
    ]);
    const posts: { url: string; authorization: string | null; id: unknown }[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      posts.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        id: (JSON.parse(String(init?.body)) as { id: unknown }).id,
      });
      return new Response(null, { status: 201 });
    }) as typeof globalThis.fetch;

    const report = await drainAuditOutboxToKernel({
      client: async () => db.as(LIVE_ROLES.drain).client,
      kernelIssuer: "https://kernel.example.test/",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      now: testClock(NOW).now,
      deliveredRetentionSeconds: DAY,
      fetch,
    });

    expect(posts).toEqual([{ url: "https://kernel.example.test/v1/audit/entries", authorization: "Bearer svc_tok", id: "aud_live_1" }]);
    expect(report).toMatchObject({ delivered: 1, quarantined: 0, quarantine_backlog: 1, delivered_pruned: 3 });
    // The row it delivered is inside the retention, so it stays beside the recent ones and the quarantined row.
    expect(await idsLeft(db.raw)).toEqual({ aud_live_1: 1, quarantined: 1, recent: 2 });
  });

  /** `count` valid envelopes, `aud_live_001` onwards, staged one second apart from ten minutes before the clock. */
  async function stageMany(raw: RawQuery, count: number): Promise<string[]> {
    const base = auditIngestRequestSchema.parse({
      id: "aud_live_000",
      ts: NOW,
      app: "crm",
      build_stamp: "abcdef0.0123456789ab.0123456789ab",
      action: "crm.get_firm",
      result: "success",
      surface: "rest",
      principal: { sub: "usr_1", type: "user", jti: null },
      acting_for: { sub: "usr_1", type: "user" },
      resource: { type: "firm", id: "frm_1" },
      request: { id: "req_1", correlation_id: "cor_1" },
    });
    await raw(
      `INSERT INTO runtime.audit_outbox (id, envelope, staged_at)
       SELECT 'aud_live_' || lpad(g::text, 3, '0'),
              jsonb_set($1::jsonb, '{id}', to_jsonb('aud_live_' || lpad(g::text, 3, '0'))),
              $2::timestamptz - interval '600 seconds' + g * interval '1 second'
         FROM generate_series(1, $3::int) AS g`,
      [JSON.stringify(base), NOW, count],
    );
    return Array.from({ length: count }, (_, i) => `aud_live_${String(i + 1).padStart(3, "0")}`);
  }

  /** The kernel's ingest: takes every row but `refuse`, which it refuses for its content (422). */
  function ingest(options: { refuse?: string; onPost?: () => void } = {}) {
    const posted: unknown[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const id = (JSON.parse(String(init?.body)) as { id: unknown }).id;
      posted.push(id);
      options.onPost?.();
      return new Response(null, { status: id === options.refuse ? 422 : 201 });
    }) as typeof globalThis.fetch;
    return { posted, fetch };
  }

  it("delivers a backlog past one batch in one run, in staging order, past a row quarantined inside a full batch", async () => {
    const db = createLocalDb();
    const ids = await stageMany(db.raw, 250);
    const kernel = ingest({ refuse: "aud_live_050" });
    const logger = captureLogger();

    const report = await drainAuditOutboxToKernel({
      client: async () => db.as(LIVE_ROLES.drain).client,
      kernelIssuer: "https://kernel.example.test",
      serviceToken: async () => "svc_tok",
      logger,
      now: testClock(NOW).now,
      deliveredRetentionSeconds: DAY,
      fetch: kernel.fetch,
    });

    expect(kernel.posted).toEqual(ids);
    expect(report).toMatchObject({ delivered: 249, quarantined: 1, quarantine_backlog: 1, oldest_lag_seconds: 0 });
    logger.expectEvent("audit_outbox_drained", { delivered: 249, quarantined: 1, pending: 250, oldest_lag_seconds: 0 });
    expect(await outbox(db).pending(10)).toEqual([]);
    const left = await db.raw("SELECT id FROM runtime.audit_outbox WHERE quarantined_at IS NOT NULL");
    expect(left.rows).toEqual([{ id: "aud_live_050" }]);
  });

  // The bug: the spend half restarted the run budget after the audit half had spent it, so one run could take twice its tick.
  it("starts no row past the default run budget, reports the oldest row it left, and leaves the spend feed nothing of the budget", async () => {
    const db = createLocalDb();
    const ids = await stageMany(db.raw, 250);
    const clock = testClock(NOW);
    const ledger = createPgBudgetLedger({ client: async () => db.runtime.client, handleOf: () => db.runtime.client, tables: RUNTIME_PG_TABLES, now: clock.now });
    await ledger.record({ capability: "draft_reply", principalSub: "svc_sync", spend: { currency: "USD", amount: 1 } });
    const kernel = ingest({ onPost: () => clock.advance(1) });

    const report = await drainAuditOutboxToKernel({
      client: async () => db.as(LIVE_ROLES.drain).client,
      kernelIssuer: "https://kernel.example.test",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      now: clock.now,
      deliveredRetentionSeconds: DAY,
      fetch: kernel.fetch,
    });

    // One post a second: 30 rows inside the 30 s budget. aud_live_031, staged
    // 569 s before the clock's start, is the oldest left when the run ends 30 s on.
    // The audit rows are the only posts: the spend feed started no report once the delivery spent the run's budget.
    expect(kernel.posted).toEqual(ids.slice(0, 30));
    expect(report).toMatchObject({ delivered: 30, oldest_lag_seconds: 599, spend_tuples_sent: 0, spend_stopped: true });
    expect((await outbox(db).pending(1))[0]?.id).toBe("aud_live_031");
  });
});

// The bug: a re-drive re-offers the same envelope, the kernel re-refuses it,
// and the standing backlog keeps the quarantine alarm firing for good.
describe("AUD-10, settleQuarantinedAuditRows", () => {
  const refused = (id: string, minutesAgo: number) => ({
    id,
    envelope: { id, app: "crm", action: "crm.create_firm", request: { correlation_id: `cor_${id}` } },
    staged_at: new Date(new Date(NOW).getTime() - minutesAgo * 60_000).toISOString(),
  });
  async function stage(db: LocalDb, rows: ReturnType<typeof refused>[]): Promise<void> {
    for (const row of rows) {
      await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)", [
        row.id,
        JSON.stringify(row.envelope),
        row.staged_at,
      ]);
    }
  }
  /** A kernel that records each settlement, or answers `status` from the call numbered `failFrom` on. */
  function kernel(options: { status?: number; failFrom?: number } = {}) {
    const posts: { url: string; authorization: string | null; body: Record<string, unknown> }[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posts.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), body });
      if (options.failFrom !== undefined && posts.length >= options.failFrom) {
        return new Response(JSON.stringify({ code: "forbidden" }), { status: options.status ?? 403, headers: { "content-type": "application/problem+json" } });
      }
      return Response.json({ outcome: "settled", id: body["id"], correlation_id: `cor_settle_${String(posts.length)}` });
    }) as typeof globalThis.fetch;
    return { posts, fetch };
  }
  const settle = (db: LocalDb, fetch: typeof globalThis.fetch, ids: readonly string[], logger = captureLogger(), reason = "as-zbha") =>
    settleQuarantinedAuditRows({
      client: async () => db.as(LIVE_ROLES.drain).client,
      kernelIssuer: "https://kernel.example.test/",
      serviceToken: async () => "svc_tok",
      logger,
      now: testClock(NOW).now,
      ids,
      reason,
      fetch,
    });
  /** A kernel holding `API-13`'s key rule: a key's repeat with its first body replays the first record; with another body it is 409. */
  function keyedKernel() {
    const records = new Map<string, { body: string; correlation_id: string }>();
    const keys: (string | null)[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("idempotency-key");
      keys.push(key);
      const body = String(init?.body);
      const first = key === null ? undefined : records.get(key);
      if (first !== undefined && first.body !== body) {
        return new Response(JSON.stringify({ code: "idempotency_conflict" }), { status: 409, headers: { "content-type": "application/problem+json" } });
      }
      const record = first ?? { body, correlation_id: `cor_settle_${String(records.size + 1)}` };
      if (key !== null) records.set(key, record);
      return Response.json({ outcome: "settled", id: (JSON.parse(body) as { id: string }).id, correlation_id: record.correlation_id });
    }) as typeof globalThis.fetch;
    return { records, keys, fetch };
  }
  /** The state a crash between the kernel's record and the outbox's mark leaves. */
  const unmark = (db: LocalDb, id: string) =>
    db.raw("UPDATE runtime.audit_outbox SET settled_at = NULL, settle_reason = NULL, settle_correlation_id = NULL WHERE id = $1", [id]);

  // The bug: the call was keyed on the row id alone, so after a crash between record and mark a re-refusal's
  // new status, or an operator's new reason, drew a 409 and stranded the row outside the settle path.
  it("keys each settlement on what it records, so a repeat replays the first record and a changed one is a new record, never a 409", async () => {
    const db = createLocalDb();
    await stage(db, [refused("aud_n1", 2)]);
    const reader = outbox(db);
    await reader.markQuarantined("aud_n1", 422);
    const { records, keys, fetch } = keyedKernel();

    await expect(settle(db, fetch, ["aud_n1"])).resolves.toMatchObject({ settled: ["aud_n1"] });
    await unmark(db, "aud_n1");
    // The same settlement again replays the kernel's first record.
    await expect(settle(db, fetch, ["aud_n1"])).resolves.toMatchObject({ settled: ["aud_n1"] });
    expect(keys[1]).toBe(keys[0]);
    expect(records.size).toBe(1);

    // A crash before the mark, then a re-drive the kernel refuses with another status.
    await unmark(db, "aud_n1");
    await reader.redriveQuarantined({ ids: ["aud_n1"] });
    await reader.markQuarantined("aud_n1", 400);
    await expect(settle(db, fetch, ["aud_n1"])).resolves.toEqual({ settled: ["aud_n1"], not_quarantined: [], unsettled: [] });

    // And an operator who settles it under another reason.
    await unmark(db, "aud_n1");
    await expect(settle(db, fetch, ["aud_n1"], captureLogger(), "as-other")).resolves.toEqual({ settled: ["aud_n1"], not_quarantined: [], unsettled: [] });
    expect(records.size).toBe(3);
    expect(new Set(keys).size).toBe(3);
    const kept = await db.raw("SELECT settle_reason, settle_correlation_id FROM runtime.audit_outbox WHERE id = 'aud_n1'");
    expect(kept.rows).toEqual([{ settle_reason: "as-other", settle_correlation_id: "cor_settle_3" }]);
  });

  // The bug: the settled line carried the refused envelope's correlation id verbatim, up to 256 characters of what failed validation.
  it("logs the refused row's correlation id only when it fits an identifier", async () => {
    const db = createLocalDb();
    await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)", [
      "aud_c1",
      JSON.stringify({ id: "aud_c1", app: "crm", action: "crm.create_firm", request: { correlation_id: "not an id, a sentence of prose" } }),
      refused("aud_c1", 1).staged_at,
    ]);
    await outbox(db).markQuarantined("aud_c1", 422);
    const logger = captureLogger();
    await expect(settle(db, kernel().fetch, ["aud_c1"], logger)).resolves.toMatchObject({ settled: ["aud_c1"] });
    const line = logger.expectEvent("audit_outbox_settled", { audit_id: "aud_c1", settle_correlation_id: "cor_settle_1" });
    expect(line.fields).not.toHaveProperty("correlation_id");
  });

  // The bug: the refused envelope's correlation id tagged the kernel call, so it landed verbatim on the outbound call's lines.
  it("writes no refused-envelope field that does not fit an identifier to any log line", async () => {
    const db = createLocalDb();
    const prose = "not an id, a sentence of prose";
    for (const id of ["aud_p1", `aud ${prose}`]) {
      await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)", [
        id,
        JSON.stringify({ id, app: "crm", action: `crm ${prose}`, request: { correlation_id: prose } }),
        refused("aud_p1", 1).staged_at,
      ]);
      await outbox(db).markQuarantined(id, 422);
    }
    const logger = captureLogger();
    await expect(settle(db, kernel().fetch, ["aud_p1", `aud ${prose}`], logger)).resolves.toMatchObject({ unsettled: [] });
    logger.expectEvent("outbound_call_finished", { target: "kernel_audit_settle" });
    expect(logger.lines.filter((line) => JSON.stringify(line).includes(prose))).toEqual([]);
    // The row's own id tags the call when it fits.
    logger.expectEvent("outbound_call_finished", { target: "kernel_audit_settle", correlation_id: "aud_p1" });
  });

  // The bug: a NULL status listed as NaN under a type that said number.
  it("lists a quarantined row with no readable status as null, and its unfit fields as empty", async () => {
    const db = createLocalDb();
    await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)", [
      "aud_l1",
      JSON.stringify({ id: "aud_l1", app: "crm", action: "crm prose action", request: { correlation_id: "prose correlation" } }),
      refused("aud_l1", 1).staged_at,
    ]);
    const reader = outbox(db);
    await reader.markQuarantined("aud_l1", 422);
    await db.raw("UPDATE runtime.audit_outbox SET quarantine_status = NULL WHERE id = 'aud_l1'");
    expect(await reader.listQuarantined()).toMatchObject([{ id: "aud_l1", status: null, action: "", correlation_id: "" }]);
  });

  // The bug: a NULL status was sent as 0, the kernel answered 422, and the run stopped before the rows after it.
  it("skips a row with no readable status without calling the kernel, and settles the rows after it", async () => {
    const db = createLocalDb();
    await stage(db, [refused("aud_q1", 2), refused("aud_q2", 1)]);
    const reader = outbox(db);
    await reader.markQuarantined("aud_q1", 422);
    await reader.markQuarantined("aud_q2", 422);
    await db.raw("UPDATE runtime.audit_outbox SET quarantine_status = NULL WHERE id = 'aud_q1'");
    const { posts, fetch } = kernel();
    const logger = captureLogger();
    await expect(settle(db, fetch, ["aud_q1", "aud_q2"], logger)).resolves.toEqual({ settled: ["aud_q2"], not_quarantined: [], unsettled: ["aud_q1"] });
    expect(posts.map((post) => post.body["id"])).toEqual(["aud_q2"]);
    logger.expectEvent("audit_outbox_settle_stopped", { audit_id: "aud_q1", reason: "status_unreadable" });
  });

  it("records each settlement in the kernel first, then marks the row settled: kept, out of the backlog and out of the re-drive", async () => {
    const db = createLocalDb();
    await stage(db, [refused("aud_s1", 3), refused("aud_s2", 2), refused("aud_pending", 1)]);
    const reader = outbox(db);
    await reader.markQuarantined("aud_s1", 422);
    await reader.markQuarantined("aud_s2", 422);
    const { posts, fetch } = kernel();
    const logger = captureLogger();

    const report = await settle(db, fetch, ["aud_s2", "aud_s1", "aud_pending", "aud_unknown"], logger);

    expect(report).toEqual({ settled: ["aud_s1", "aud_s2"], not_quarantined: ["aud_pending", "aud_unknown"], unsettled: [] });
    expect(posts.map((post) => [post.url, post.authorization, post.body])).toEqual([
      [
        "https://kernel.example.test/v1/audit/settlements",
        "Bearer svc_tok",
        { app: "crm", id: "aud_s1", action: "crm.create_firm", correlation_id: "cor_aud_s1", staged_at: refused("aud_s1", 3).staged_at, status: 422, reason: "as-zbha" },
      ],
      [
        "https://kernel.example.test/v1/audit/settlements",
        "Bearer svc_tok",
        { app: "crm", id: "aud_s2", action: "crm.create_firm", correlation_id: "cor_aud_s2", staged_at: refused("aud_s2", 2).staged_at, status: 422, reason: "as-zbha" },
      ],
    ]);
    logger.expectEvent("audit_outbox_settled", { audit_id: "aud_s1", correlation_id: "cor_aud_s1", settle_correlation_id: "cor_settle_1" });
    expect(await reader.quarantineBacklog()).toEqual({ count: 0, oldest_staged_at: null });
    expect(await reader.listQuarantined()).toEqual([]);
    expect(await reader.redriveQuarantined({ all: true })).toEqual({ redriven: [], not_quarantined: [] });
    expect((await reader.pending(10)).map((row) => row.id)).toEqual(["aud_pending"]);
    // Kept, never edited, deleted or marked delivered.
    const kept = await db.raw(
      "SELECT id, envelope->>'action' AS action, delivered_at, settle_reason, settle_correlation_id FROM runtime.audit_outbox WHERE settled_at IS NOT NULL ORDER BY id",
    );
    expect(kept.rows).toEqual([
      { id: "aud_s1", action: "crm.create_firm", delivered_at: null, settle_reason: "as-zbha", settle_correlation_id: "cor_settle_1" },
      { id: "aud_s2", action: "crm.create_firm", delivered_at: null, settle_reason: "as-zbha", settle_correlation_id: "cor_settle_2" },
    ]);
    expect(await reader.pruneDelivered(0)).toBe(0);

    // A second run settles nothing again and calls the kernel for nothing.
    expect(await settle(db, fetch, ["aud_s1"])).toEqual({ settled: [], not_quarantined: ["aud_s1"], unsettled: [] });
    expect(posts).toHaveLength(2);
  });

  it("leaves a row the kernel did not record in quarantine and stops there, so a re-run settles it", async () => {
    const db = createLocalDb();
    await stage(db, [refused("aud_f1", 3), refused("aud_f2", 2)]);
    const reader = outbox(db);
    await reader.markQuarantined("aud_f1", 422);
    await reader.markQuarantined("aud_f2", 422);

    await expect(settle(db, kernel({ failFrom: 2 }).fetch, ["aud_f1", "aud_f2"])).resolves.toEqual({
      settled: ["aud_f1"],
      not_quarantined: [],
      unsettled: ["aud_f2"],
    });
    expect((await reader.listQuarantined()).map((row) => row.id)).toEqual(["aud_f2"]);

    // A crash between the kernel's record and the mark leaves the row quarantined; the re-run records it again and marks it.
    await expect(settle(db, kernel().fetch, ["aud_f2"])).resolves.toEqual({ settled: ["aud_f2"], not_quarantined: [], unsettled: [] });
    expect(await reader.quarantineBacklog()).toEqual({ count: 0, oldest_staged_at: null });
  });

  // The bug: a repeated POST wrote a second kernel record, so the call could not be retried.
  it("keys each settlement on what it asks for, so a retry is the kernel's first record", async () => {
    const db = createLocalDb();
    await stage(db, [refused("aud_k1", 1)]);
    await outbox(db).markQuarantined("aud_k1", 422);
    const posts: (string | null)[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      posts.push(new Headers(init?.headers).get("idempotency-key"));
      // The first attempt fails on the path; the retry is the same keyed call.
      if (posts.length === 1) throw new TypeError("fetch failed");
      return Response.json({ outcome: "settled", id: "aud_k1", correlation_id: "cor_settle_k1" });
    }) as typeof globalThis.fetch;
    await expect(settle(db, fetch, ["aud_k1"])).resolves.toEqual({ settled: ["aud_k1"], not_quarantined: [], unsettled: [] });
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatch(/^stl_[0-9a-f]{64}$/);
    expect(posts[1]).toBe(posts[0]);
  });

  // The bug: a row whose refused envelope had no app, or an over-long field, drew a kernel 422 and stopped the run.
  it("sends a field the refused envelope cannot fill as empty, so the malformed row still settles", async () => {
    const db = createLocalDb();
    const long = "x".repeat(300);
    await db.raw("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ($1, $2::jsonb, $3::timestamptz)", [
      "aud_m1",
      JSON.stringify({ id: "aud_m1", action: long, request: { correlation_id: 7 } }),
      refused("aud_m1", 1).staged_at,
    ]);
    await outbox(db).markQuarantined("aud_m1", 422);
    const { posts, fetch } = kernel();
    await expect(settle(db, fetch, ["aud_m1"])).resolves.toEqual({ settled: ["aud_m1"], not_quarantined: [], unsettled: [] });
    expect(posts[0]?.body).toMatchObject({ app: "", action: "", correlation_id: "" });
  });

  // The bug: a row settled by a concurrent run was reported as released by a re-drive.
  it("tells a row re-driven between the read and the mark from one a concurrent settle marked first", async () => {
    const db = createLocalDb();
    await stage(db, [refused("aud_r1", 2), refused("aud_r2", 1)]);
    const reader = outbox(db);
    await reader.markQuarantined("aud_r1", 422);
    await reader.markQuarantined("aud_r2", 422);
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: string };
      if (body.id === "aud_r1") await reader.redriveQuarantined({ ids: ["aud_r1"] });
      if (body.id === "aud_r2") {
        await db.raw(
          "UPDATE runtime.audit_outbox SET settled_at = now(), settle_reason = 'as-other', settle_correlation_id = 'cor_other' WHERE id = 'aud_r2'",
        );
      }
      return Response.json({ outcome: "settled", id: body.id, correlation_id: `cor_${body.id}` });
    }) as typeof globalThis.fetch;
    const logger = captureLogger();
    await expect(settle(db, fetch, ["aud_r1", "aud_r2"], logger)).resolves.toEqual({
      settled: [],
      not_quarantined: ["aud_r2"],
      unsettled: ["aud_r1"],
    });
    logger.expectEvent("audit_outbox_settle_stopped", { audit_id: "aud_r1", reason: "released_before_mark" });
    logger.expectEvent("audit_outbox_settle_stopped", { audit_id: "aud_r2", reason: "settled_concurrently" });
    expect((await reader.pending(10)).map((row) => row.id)).toEqual(["aud_r1"]);
  });

  it("settles in the table it is given", async () => {
    const db = createLocalDb();
    await expect(
      settleQuarantinedAuditRows({
        client: async () => db.as(LIVE_ROLES.drain).client,
        table: "runtime.audit_outbox_elsewhere",
        kernelIssuer: "https://kernel.example.test",
        serviceToken: async () => "svc_tok",
        logger: captureLogger(),
        ids: ["aud_x"],
        reason: "as-zbha",
        fetch: kernel().fetch,
      }),
    ).rejects.toThrow(/audit_outbox_elsewhere/);
  });

  it("refuses a reason that is not an identifier before calling the kernel", async () => {
    const db = createLocalDb();
    const { posts, fetch } = kernel();
    await expect(
      settleQuarantinedAuditRows({
        client: async () => db.as(LIVE_ROLES.drain).client,
        kernelIssuer: "https://kernel.example.test",
        serviceToken: async () => "svc_tok",
        logger: captureLogger(),
        ids: ["aud_x"],
        reason: "the kernel refused it",
        fetch,
      }),
    ).rejects.toThrow(/reason/);
    expect(posts).toEqual([]);
  });
});
