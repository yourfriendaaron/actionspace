/**
 * `count_overdue_invoices` measured at scale on a real server: the example's
 * migrations and role split applied by the runner, then 100,000 synthetic
 * invoices and the members that give four callers their breadth, and the
 * metric called over REST, through the pipeline and the billing runtime role
 * with the invoices under row-level security. The callers are narrow (a
 * member of 0.5% of the invoices), middle (10%), half (50%) and wide (the
 * bypass holder, who sees every invoice), the breadths `contracts/guides/scale.md`
 * names. One markdown table is printed, labelled with the machine; the p95s
 * are reported against the 300 ms tolerance, not gated.
 *
 * The measurement runs when `LIVE_METRICS_AT_SCALE` is set, once, on a quiet
 * machine (load under 10, 6 GB available), and prints the table:
 *
 *   LIVE_METRICS_AT_SCALE=1 pnpm exec vitest run --project test-live packages/capability/test/live/metrics.at-scale.test.ts
 *
 * Unset, the file runs a guard of a few thousand invoices through the same
 * steps with the assertions that do not depend on the machine, which is what
 * the live tier runs. In both, every caller's value is held to a count read
 * by plain SQL over the members table, not through `queryMetric`. Role names
 * carry a prefix of their own, so the run never meets the roles another live
 * file creates.
 */
// real time: the measurement times a real seed and real requests against a real server.
import { rmSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { SCOPES } from "../../src/examples/invoice-approval/capability.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { canManageRoles, NEEDS_SUPERUSER } from "../../../runtime-pg/test/live/support.js";
import { LIVE_METRICS_AT_SCALE_ENV, liveMetricsAtScaleInvoices } from "./env.js";
import { applyExample, composeMetrics, rolesOf } from "./metrics-compose.js";
import type { Composed } from "./metrics-compose.js";

const GUARD_INVOICES = 2_000;
const MEASURED = liveMetricsAtScaleInvoices !== undefined;
const INVOICES = liveMetricsAtScaleInvoices ?? GUARD_INVOICES;
const WARMUP = 3;
const CALLS = MEASURED ? 40 : 3;
const ROLES = rolesOf("metricsscale");
/** The period spans every due date the seed writes, at a month grain by region: the widest series a caller asks for. */
const PERIOD = { start: "2025-01-01", end: "2026-08-31", grain: "month", time_zone: "UTC", dimension: "region" } as const;

/** `every`: the caller works on every this-many-th invoice (from the first), 0 for the bypass holder. */
const CALLERS = [
  { name: "narrow", share: "0.5%", sub: "usr_narrow", every: 200 },
  { name: "middle", share: "10%", sub: "usr_middle", every: 10 },
  { name: "half", share: "50%", sub: "usr_half", every: 2 },
  { name: "wide", share: "every invoice (bypass)", sub: "svc_wide", every: 0 },
] as const;

let db: IsolatedDatabase;
let rolesMade = false;
let dir: string | undefined;
let composed: Composed;
let seedMs = 0;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 8 });
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  dir = await applyExample(db, ROLES);
  const started = performance.now();
  // Invoice g is due on one of 600 days from 2025-01-01, in one of five regions; one in five is approved.
  await db.raw(
    `INSERT INTO billing.invoices (id, state, region, due_at)
     SELECT 'inv_' || g,
            CASE WHEN g % 5 = 0 THEN 'approved' WHEN g % 2 = 0 THEN 'draft' ELSE 'submitted' END,
            (ARRAY['emea', 'apac', 'amer', 'latam', 'mena'])[g % 5 + 1],
            timestamptz '2025-01-01 12:00+00' + (g % 600) * interval '1 day'
       FROM generate_series(1, $1::int) g`,
    [INVOICES],
  );
  for (const caller of CALLERS) {
    if (caller.every === 0) continue;
    await db.raw(
      `INSERT INTO billing.invoice_members (invoice_id, user_sub) SELECT 'inv_' || g, $2 FROM generate_series(1, $1::int) g WHERE g % $3::int = 1`,
      [INVOICES, caller.sub, caller.every],
    );
  }
  await db.raw("ANALYZE billing.invoices");
  await db.raw("ANALYZE billing.invoice_members");
  seedMs = performance.now() - started;
  composed = await composeMetrics(db, ROLES);
}, 600_000);

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {});
});

function needRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

async function call(caller: (typeof CALLERS)[number]): Promise<{ status: number; value: number | null; ms: number }> {
  const token = await composed.tokens.mint({
    sub: caller.sub,
    ...(caller.every === 0
      ? { principal_type: "service", scopes: [SCOPES.INVOICE_READ, SCOPES.VISIBILITY_BYPASS] }
      : { scopes: [SCOPES.INVOICE_READ] }),
  });
  const started = performance.now();
  const response = await composed.rest.request(`/v1/metrics/overdue-invoices?${new URLSearchParams(PERIOD)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as { value: number | null };
  return { status: response.status, value: body.value, ms: performance.now() - started };
}

/** The caller's count by plain SQL over the members table, written apart from `queryMetric`. */
async function counted(caller: (typeof CALLERS)[number]): Promise<number> {
  const found = await db.raw(
    `SELECT count(*)::int AS n FROM billing.invoices i
      WHERE i.state <> 'approved' AND i.due_at < now()
        AND i.due_at >= timestamptz '2025-01-01 00:00+00' AND i.due_at < timestamptz '2026-09-01 00:00+00'
        AND ($1::boolean OR EXISTS (SELECT 1 FROM billing.invoice_members m WHERE m.invoice_id = i.id AND m.user_sub = $2 AND m.revoked_at IS NULL))`,
    [caller.every === 0, caller.sub],
  );
  return Number(found.rows[0]?.["n"]);
}

function percentile(sorted: readonly number[], share: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? Number.NaN;
}

describe(`count_overdue_invoices over ${INVOICES.toLocaleString("en")} invoices (${LIVE_METRICS_AT_SCALE_ENV} ${MEASURED ? "set" : "unset: the guard"})`, () => {
  it("answers each caller the count of their own invoices, and times the call", async (ctx) => {
    needRoles(ctx);
    const rows: string[][] = [];
    for (const caller of CALLERS) {
      for (let i = 0; i < WARMUP; i++) expect((await call(caller)).status).toBe(200);
      const times: number[] = [];
      let value: number | null = null;
      for (let i = 0; i < CALLS; i++) {
        const answer = await call(caller);
        expect(answer.status).toBe(200);
        value = answer.value;
        times.push(answer.ms);
      }
      const expected = await counted(caller);
      expect(expected, caller.name).toBeGreaterThan(0);
      expect(value, caller.name).toBe(expected);
      const sorted = [...times].sort((a, b) => a - b);
      rows.push([caller.name, caller.share, String(expected), String(CALLS), percentile(sorted, 0.5).toFixed(1), percentile(sorted, 0.95).toFixed(1)]);
    }
    const server = await db.raw("SELECT current_setting('server_version') AS pg, current_setting('shared_buffers') AS shared_buffers");
    const head = ["caller", "sees", "overdue value", "calls", "p50 ms", "p95 ms"];
    const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
    process.stdout.write(
      [
        "",
        `## count_overdue_invoices, ${INVOICES.toLocaleString("en")} invoices${MEASURED ? "" : " (guard, not the measurement)"}`,
        "",
        `Machine: ${cpus().length} threads, ${(totalmem() / 2 ** 30).toFixed(0)} GB RAM, ` +
          `PostgreSQL ${String(server.rows[0]?.["pg"])}, shared_buffers ${String(server.rows[0]?.["shared_buffers"])}.`,
        `Seed: ${INVOICES.toLocaleString("en")} invoices over 600 due dates and five regions, one in five approved; loaded in ${(seedMs / 1000).toFixed(1)} s. ` +
          `Each call is REST through the pipeline as the billing runtime role, ${PERIOD.start} to ${PERIOD.end} by ${PERIOD.grain} and ${PERIOD.dimension} ` +
          `(${WARMUP} untimed calls first).`,
        "",
        [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n"),
        "",
      ].join("\n"),
    );
  }, 600_000);
});
