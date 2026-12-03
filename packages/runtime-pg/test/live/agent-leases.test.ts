/**
 * The agent leases on a real server (`CAP-32`, `DATA-05b`): one writer per
 * target, the fence increments on every acquire, also under concurrent
 * acquires, and a fence check locks the row. The runtime role takes, releases
 * and checks leases and deletes nothing.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestContext } from "vitest";
import {
  AGENT_LEASES_TABLES,
  agentLeasesTableGrants,
  applyMigrations,
  assertIdentifier,
  createPgAgentLeaseStore,
  createPgDomainHandles,
  renderAgentLeasesMigration,
} from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const RUNTIME = `lease_runtime_${suffix}`;
const T0 = new Date("2026-05-08T18:00:00Z");
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);
const TARGET = { resource_type: "firm", resource_id: "frm_01" };

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(12);
  dir = mkdtempSync(join(tmpdir(), "actionspace-agent-leases-"));
  writeFileSync(join(dir, "0001_agent_leases.sql"), renderAgentLeasesMigration());
  rolesMade = await canManageRoles(db.raw);
  if (rolesMade) {
    await db.raw(`CREATE ROLE ${assertIdentifier(RUNTIME, "role")} NOLOGIN`);
    writeFileSync(join(dir, "role-split.sql"), agentLeasesTableGrants({ runtime: RUNTIME }).map((statement) => `${statement};\n`).join(""));
  }
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? [RUNTIME] : [] });
});

beforeEach(async () => {
  await db.raw(`TRUNCATE ${AGENT_LEASES_TABLES.agent_leases}`);
});

/** Every statement on its own pooled connection, so concurrent calls race for real. */
const pooled: Queryable = {
  query: async (text, values) => {
    const connection = await db.connect();
    try {
      return await connection.query(text, values);
    } finally {
      await connection.release();
    }
  },
};
const store = createPgAgentLeaseStore({ client: async () => pooled });

const acquire = (task_id: string, now: Date, ttlMinutes = 30) =>
  store.acquire({ ...TARGET, task_id, expires_at: new Date(now.getTime() + ttlMinutes * 60_000), now });
/** An act's own unit, as the pipeline holds one: the fence check runs inside its transaction. */
const handles = (roleFor?: () => string) => createPgDomainHandles({ connect: () => db.connect(), ...(roleFor === undefined ? {} : { roleFor }) });
const inUnit = async <T>(run: (handle: unknown) => Promise<T>, roleFor?: () => string): Promise<T> => {
  const unit = await handles(roleFor).begin({ domain: "firms", read_only: false });
  try {
    return await run(unit.handle);
  } finally {
    await unit.commit();
  }
};
const check = (task_id: string, fence: number, now: Date) => inUnit((handle) => store.checkFence({ ...TARGET, task_id, fence, now, db: handle }));

describe("the agent-lease store on a real server", () => {
  it("answers fence 1 on a first acquire and increments it on a re-acquire after a release", async () => {
    expect(await acquire("tsk_a", T0)).toEqual({ ok: true, fence: 1 });
    expect(await store.release({ task_id: "tsk_a", now: minutes(1) })).toBe(1);
    expect(await store.release({ task_id: "tsk_a", now: minutes(2) })).toBe(0);
    const kept = await db.raw(`SELECT fence FROM ${AGENT_LEASES_TABLES.agent_leases}`);
    expect(Number(kept.rows[0]?.["fence"])).toBe(1);
    expect(await acquire("tsk_a", minutes(3))).toEqual({ ok: true, fence: 2 });
    expect(await acquire("tsk_a", minutes(4))).toEqual({ ok: true, fence: 3 });
  });

  it("refuses a second task while the lease stands, and lets it take over once the lease expires", async () => {
    await acquire("tsk_a", T0, 30);
    expect(await acquire("tsk_b", minutes(10))).toEqual({ ok: false, holder_task_id: "tsk_a" });
    expect(await acquire("tsk_b", minutes(31))).toEqual({ ok: true, fence: 2 });
    expect(await acquire("tsk_a", minutes(32))).toEqual({ ok: false, holder_task_id: "tsk_b" });
  });

  it("lets another task take a released target at once", async () => {
    await acquire("tsk_a", T0);
    await store.release({ task_id: "tsk_a", now: minutes(1) });
    expect(await acquire("tsk_b", minutes(1))).toEqual({ ok: true, fence: 2 });
  });

  it("holds a fence only for its holder, at its fence, before its expiry", async () => {
    await acquire("tsk_a", T0, 30);
    expect(await check("tsk_a", 1, minutes(5))).toBe(true);
    expect(await check("tsk_a", 2, minutes(5))).toBe(false);
    expect(await check("tsk_b", 1, minutes(5))).toBe(false);
    expect(await check("tsk_a", 1, minutes(30))).toBe(false);
    await store.release({ task_id: "tsk_a", now: minutes(6) });
    expect(await check("tsk_a", 1, minutes(7))).toBe(false);
    await acquire("tsk_a", minutes(8));
    expect(await check("tsk_a", 1, minutes(9))).toBe(false);
    expect(await check("tsk_a", 2, minutes(9))).toBe(true);
  });

  it("locks the row for the act's transaction, so an acquire waits for it", async () => {
    await acquire("tsk_a", T0, 30);
    const act = await handles().begin({ domain: "firms", read_only: false });
    try {
      expect(await store.checkFence({ ...TARGET, task_id: "tsk_a", fence: 1, now: minutes(1), db: act.handle })).toBe(true);
      let settled = false;
      const racing = acquire("tsk_b", minutes(40)).then((verdict) => {
        settled = true;
        return verdict;
      });
      // The acquire's backend waits on the row lock the fence check took.
      await vi.waitFor(async () => {
        const waiting = await db.raw("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        expect(waiting.rows[0]?.["n"]).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      expect(settled).toBe(false);
      await act.commit();
      expect(await racing).toEqual({ ok: true, fence: 2 });
    } finally {
      await act.rollback();
    }
  });

  it("increments the fence under concurrent acquires by one task", async () => {
    const verdicts = await Promise.all(Array.from({ length: 8 }, () => acquire("tsk_a", T0)));
    const fences = verdicts.map((verdict) => (verdict.ok ? verdict.fence : -1)).sort((a, b) => a - b);
    expect(fences).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("grants one of several racing tasks the lease", async () => {
    const verdicts = await Promise.all(Array.from({ length: 8 }, (_, i) => acquire(`tsk_${i}`, T0)));
    expect(verdicts.filter((verdict) => verdict.ok)).toHaveLength(1);
    const winner = await db.raw(`SELECT task_id FROM ${AGENT_LEASES_TABLES.agent_leases}`);
    for (const verdict of verdicts) {
      if (!verdict.ok) expect(verdict.holder_task_id).toBe(winner.rows[0]?.["task_id"]);
    }
  });

  it("lets the runtime role work the leases and delete none", async (ctx: TestContext) => {
    if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
    const asRuntime = createPgAgentLeaseStore({ client: async () => queryAs(() => db.connect(), RUNTIME) });
    expect(await asRuntime.acquire({ ...TARGET, task_id: "tsk_a", expires_at: minutes(30), now: T0 })).toEqual({ ok: true, fence: 1 });
    expect(await inUnit((handle) => asRuntime.checkFence({ ...TARGET, task_id: "tsk_a", fence: 1, now: minutes(1), db: handle }), () => RUNTIME)).toBe(true);
    expect(await asRuntime.release({ task_id: "tsk_a", now: minutes(2) })).toBe(1);
    const runtime = queryAs(() => db.connect(), RUNTIME);
    await expect(runtime.query(`DELETE FROM ${AGENT_LEASES_TABLES.agent_leases}`)).rejects.toThrow(/permission denied/);
    await expect(runtime.query(`UPDATE ${AGENT_LEASES_TABLES.agent_leases} SET resource_id = 'x'`)).rejects.toThrow(/permission denied/);
  });
});
