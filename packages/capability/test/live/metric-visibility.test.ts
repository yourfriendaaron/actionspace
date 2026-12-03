/**
 * The metrics example's numbers never cross readers, on a real server
 * (`CAP-19`, `DATA-21`, `AUTHZ-04`, `AUTHZ-13`): `checkMetricVisibility` over
 * the example's registry, its composed pipeline and its seed, with the two
 * people of the seed's disjoint regions and the bypass holder;
 * `count_attached_files` held to a count the test writes by hand from the
 * seed for each asker; and `describe_dashboard`'s billing overview, whose
 * panels follow the reader's scopes and whose every input, passed to its
 * metric, answers what a direct call of that metric answers. Every call goes
 * through the REST routes with a minted token. Needs a superuser live role,
 * since it creates roles, and otherwise skips.
 */
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { checkMetricVisibility } from "../../../conformance/src/metric-visibility.js";
import { metricOf } from "../../src/index.js";
import type { RegisteredCapability } from "../../src/index.js";
import { SCOPES } from "../../src/examples/invoice-approval/capability.js";
import { LISTED_STATES } from "../../src/examples/invoice-approval/files.js";
import { DASHBOARD_READ_SCOPE } from "../../src/examples/metrics/capability.js";
import {
  DISJOINT_FILES,
  DISJOINT_INVOICES,
  SEED_FILES,
  SEED_INVOICES,
  SEED_USERS,
  insertSeed,
  insertSeedFiles,
} from "../../src/examples/metrics/seed.js";
import type { SeedUser } from "../../src/examples/metrics/seed.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { canManageRoles, NEEDS_SUPERUSER } from "../../../runtime-pg/test/live/support.js";
import { applyExample, composeMetrics, rolesOf } from "./metrics-compose.js";
import type { Composed } from "./metrics-compose.js";

/** The dashboard's clock: 25 March 2026, so "this quarter" is the seed's first quarter to date. */
const NOW = new Date("2026-03-25T12:00:00Z");
const QUARTER_TO_DATE = { start: "2026-01-01", end: "2026-03-25" } as const;

/** Reads invoices and dashboards, and neither metric. */
const NEITHER: SeedUser = { sub: "usr_frank", principal_type: "user", scopes: [DASHBOARD_READ_SCOPE] };

/** Roles are cluster-global: this file's own prefix, so it runs beside the other metrics files. */
const ROLES = rolesOf("metvis");

let db: IsolatedDatabase;
let rolesMade = false;
let dir: string | undefined;
let composed: Composed;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 8 });
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  dir = await applyExample(db, ROLES);
  const run = (sql: string, values: readonly unknown[]) => db.raw(sql, [...values]);
  await insertSeed(run);
  await insertSeed(run, DISJOINT_INVOICES);
  await insertSeedFiles(run);
  await insertSeedFiles(run, DISJOINT_FILES);
  composed = await composeMetrics(db, { roles: ROLES, now: () => NOW });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {});
});

function needRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

/** A refusal over REST, as the check reads one: its code and detail. */
class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
  ) {
    super(detail);
    this.name = "Refused";
  }
}

/** `GET <path>?<input>` as `user`, through the composed REST surface and pipeline. */
async function get(user: SeedUser, path: string, input: Record<string, unknown>): Promise<unknown> {
  const token = await composed.tokens.mint({
    sub: user.sub,
    ...(user.principal_type === "service" ? { principal_type: "service" as const } : {}),
    scopes: [...user.scopes],
  });
  const query = new URLSearchParams(Object.entries(input).map(([key, value]) => [key, String(value)]));
  const response = await composed.rest.request(`${path}?${query}`, { headers: { authorization: `Bearer ${token}` } });
  const body = (await response.json()) as Record<string, unknown>;
  if (response.status !== 200) throw new Refused(response.status, String(body["code"]), String(body["detail"]));
  return body;
}

/** Calls a capability by name on its REST route, as the check's adapter does. */
async function invoke(user: SeedUser, capability: string, input: Record<string, unknown>): Promise<unknown> {
  const path = composed.app.registry.get(capability)?.rest?.path;
  if (path === undefined) throw new Error(`${capability} has no REST route.`);
  return get(user, path, input);
}

/** For a principal, each dimension's values its own invoices hold. */
function regionsOf(user: SeedUser): Record<string, readonly string[]> {
  return { region: [...new Set(DISJOINT_INVOICES.filter((i) => i.members.includes(user.sub)).map((i) => i.region))] };
}

describe("checkMetricVisibility over the example", () => {
  it("passes over its registry, pipeline and seed: no label crosses, both counts add up", async (ctx) => {
    needRoles(ctx);
    const metrics = composed.app.registry.all().filter((cap) => metricOf(cap) !== undefined).map((cap) => cap.name).sort();
    expect(metrics).toEqual(["count_attached_files", "count_overdue_invoices"]);
    const verdict = await checkMetricVisibility<SeedUser, RegisteredCapability>({
      registry: composed.app.registry,
      metricOf,
      invoke,
      principals: { a: SEED_USERS.dave, b: SEED_USERS.erin, bypass: SEED_USERS.reporter },
      dimension_values: { a: regionsOf(SEED_USERS.dave), b: regionsOf(SEED_USERS.erin) },
      additive: metrics,
      // The disjoint set's two months; the previous two hold no record of either set.
      period: { start: "2025-06-01", end: "2025-07-31", time_zone: "UTC" },
    });
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });
});

// The oracle: counted by hand from the seed, in plain dates, never through the query under test.

/** The files an asker counts: on an invoice they work on, or any invoice for the bypass holder, still on its list. */
function filesSeenBy(user: SeedUser) {
  const bypass = user.scopes.includes(SCOPES.VISIBILITY_BYPASS);
  const seen = new Set([...SEED_INVOICES, ...DISJOINT_INVOICES].filter((i) => bypass || i.members.includes(user.sub)).map((i) => i.id));
  return [...SEED_FILES, ...DISJOINT_FILES].filter(
    (file) => seen.has(file.invoice_id) && file.deleted_at === undefined && (LISTED_STATES as readonly string[]).includes(file.state),
  );
}

interface Numbers {
  value: number | null;
  previous: number | null;
  series: { bucket: string; dimension?: string | null; value: number | null }[];
  visibility: "asker" | "all";
}

describe("count_attached_files", () => {
  const MONTHS = ["2026-01-01", "2026-02-01", "2026-03-01"];

  for (const name of ["alice", "bob", "carol", "reporter"] as const) {
    it(`counts for ${name} only the files on invoices ${name} may see, each month as counted by hand`, async (ctx) => {
      needRoles(ctx);
      const user: SeedUser = name === "bob" ? { ...SEED_USERS.bob, scopes: [...SEED_USERS.bob.scopes, SCOPES.FILE_READ] } : SEED_USERS[name];
      const files = filesSeenBy(user);
      const inMonth = (month: string) => files.filter((f) => f.created_at.slice(0, 7) === month.slice(0, 7)).length;
      const answer = (await invoke(user, "count_attached_files", {
        start: "2026-01-01",
        end: "2026-03-31",
        grain: "month",
        time_zone: "UTC",
      })) as Numbers;
      expect(answer.value).toBe(MONTHS.reduce((sum, month) => sum + inMonth(month), 0));
      expect(answer.previous).toBe(files.filter((f) => f.created_at >= "2025-10-03" && f.created_at < "2026-01-01").length);
      expect(answer.series).toEqual(MONTHS.map((bucket) => ({ bucket, value: inMonth(bucket) })));
      expect(answer.visibility).toBe(name === "reporter" ? "all" : "asker");
    });
  }

  it("hand counts that differ between askers, so the comparison above is not vacuous", () => {
    const q1 = (user: SeedUser) => filesSeenBy(user).filter((f) => f.created_at >= "2026-01-01" && f.created_at < "2026-04-01").length;
    // fil_01, 02, 04, 07 for Alice; fil_01, 03, 08 for Bob; and fil_09, which no one works on, for the bypass holder alone.
    expect([q1(SEED_USERS.alice), q1(SEED_USERS.bob), q1(SEED_USERS.carol), q1(SEED_USERS.reporter)]).toEqual([4, 3, 0, 7]);
  });

  it("refuses an asker without billing:file.read", async (ctx) => {
    needRoles(ctx);
    await expect(
      invoke(SEED_USERS.bob, "count_attached_files", { start: "2026-01-01", end: "2026-03-31", grain: "month", time_zone: "UTC" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

interface Described {
  name: string;
  title: string;
  panels: { metric: string; label: string; view: string; input: Record<string, string> }[];
}

describe("describe_dashboard billing_overview", () => {
  const describeAs = (user: SeedUser) => get(user, "/v1/dashboards/billing_overview", { time_zone: "UTC" }) as Promise<Described>;

  it("gives a reader of invoices and files every panel, and each input answers what a direct metric call answers", async (ctx) => {
    needRoles(ctx);
    const described = await describeAs(SEED_USERS.alice);
    expect(described).toMatchObject({ name: "billing_overview", title: "Billing overview" });
    expect(described.panels.map((p) => `${p.metric} ${p.view}`)).toEqual([
      "count_overdue_invoices tile",
      "count_overdue_invoices chart",
      "count_overdue_invoices table",
      "count_attached_files tile",
      "count_attached_files chart",
    ]);
    const direct: Record<string, string>[] = [
      { ...QUARTER_TO_DATE, grain: "quarter", time_zone: "UTC" },
      { ...QUARTER_TO_DATE, grain: "week", time_zone: "UTC", dimension: "region" },
      { ...QUARTER_TO_DATE, grain: "month", time_zone: "UTC", dimension: "region" },
      { ...QUARTER_TO_DATE, grain: "quarter", time_zone: "UTC" },
      { ...QUARTER_TO_DATE, grain: "week", time_zone: "UTC" },
    ];
    for (const [index, panel] of described.panels.entries()) {
      expect(panel.input).toEqual(direct[index]);
      const viaPanel = (await invoke(SEED_USERS.alice, panel.metric, panel.input)) as Numbers;
      const viaDirect = (await invoke(SEED_USERS.alice, panel.metric, direct[index]!)) as Numbers;
      expect({ value: viaPanel.value, previous: viaPanel.previous, series: viaPanel.series }).toEqual({
        value: viaDirect.value,
        previous: viaDirect.previous,
        series: viaDirect.series,
      });
    }
    // Alice's own quarter to date, by hand: six overdue invoices (inv_01, 02, 13, 05, 07, 06) and four files.
    const tiles = await Promise.all([0, 3].map((index) => invoke(SEED_USERS.alice, described.panels[index]!.metric, described.panels[index]!.input)));
    expect(tiles.map((tile) => (tile as Numbers).value)).toEqual([6, 4]);
  });

  it("gives a reader without billing:file.read the three overdue panels alone", async (ctx) => {
    needRoles(ctx);
    const described = await describeAs(SEED_USERS.bob);
    expect(described.panels.map((p) => `${p.metric} ${p.view}`)).toEqual([
      "count_overdue_invoices tile",
      "count_overdue_invoices chart",
      "count_overdue_invoices table",
    ]);
    // The same inputs as the full reader's overdue panels: a panel left out moves no other.
    expect(described.panels.map((p) => p.input)).toEqual([
      { ...QUARTER_TO_DATE, grain: "quarter", time_zone: "UTC" },
      { ...QUARTER_TO_DATE, grain: "week", time_zone: "UTC", dimension: "region" },
      { ...QUARTER_TO_DATE, grain: "month", time_zone: "UTC", dimension: "region" },
    ]);
  });

  it("answers forbidden to a reader of neither metric", async (ctx) => {
    needRoles(ctx);
    await expect(describeAs(NEITHER)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});
