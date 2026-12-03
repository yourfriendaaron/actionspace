/**
 * The metrics example on a real server (`CAP-19`, `DATA-21`): its migrations
 * applied behind invoice-approval's, the invoices under row-level security,
 * and `count_overdue_invoices` called over REST as three askers who see
 * different invoices. Each asker's value, previous value and every series
 * bucket are held to a count the test writes by hand from the seed, with no
 * call to `queryMetric`. Every answer carries the declared definition, an
 * `as_of` and whose invoices it counts: `"asker"` for a member, `"all"` for
 * the bypass holder. Needs a superuser live role, since it creates roles, and
 * otherwise skips.
 */
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { SCOPES } from "../../src/examples/invoice-approval/capability.js";
import { OVERDUE } from "../../src/examples/metrics/capability.js";
import { ALICE, BOB, DAVE, DISJOINT_INVOICES, ERIN, SEED_INVOICES, insertSeed } from "../../src/examples/metrics/seed.js";
import type { SeedInvoice } from "../../src/examples/metrics/seed.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { canManageRoles, NEEDS_SUPERUSER } from "../../../runtime-pg/test/live/support.js";
import { ROLES, applyExample, composeMetrics } from "./metrics-compose.js";
import type { Composed } from "./metrics-compose.js";

let db: IsolatedDatabase;
let rolesMade = false;
let dir: string | undefined;
let composed: Composed;

const CAROL = "usr_carol";
const REPORTER = "svc_overdue_report";
const ASKERS = {
  alice: { sub: ALICE, claims: { scopes: [SCOPES.INVOICE_READ] } },
  bob: { sub: BOB, claims: { scopes: [SCOPES.INVOICE_READ] } },
  /** Works on no invoice. */
  carol: { sub: CAROL, claims: { scopes: [SCOPES.INVOICE_READ] } },
  dave: { sub: DAVE, claims: { scopes: [SCOPES.INVOICE_READ] } },
  erin: { sub: ERIN, claims: { scopes: [SCOPES.INVOICE_READ] } },
  /** A service that holds the bypass (`AUTHZ-13`): it sees every invoice. */
  reporter: { sub: REPORTER, claims: { principal_type: "service", scopes: [SCOPES.INVOICE_READ, SCOPES.VISIBILITY_BYPASS] } },
} as const;
type Asker = keyof typeof ASKERS;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 8 });
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  dir = await applyExample(db);
  await insertSeed((sql, values) => db.raw(sql, [...values]));
  await insertSeed((sql, values) => db.raw(sql, [...values]), DISJOINT_INVOICES);
  composed = await composeMetrics(db);
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {});
});

function needRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

interface Row {
  bucket: string;
  dimension?: string | null;
  value: number | null;
}
interface Answer {
  label: string;
  unit: string;
  better: string;
  definition: { text: string; owner: string; version: number };
  as_of: string;
  visibility: "asker" | "all";
  value: number | null;
  previous: number | null;
  series: Row[];
}

async function ask(as: Asker, query: Record<string, string>): Promise<{ status: number; body: Answer }> {
  const token = await composed.tokens.mint({ sub: ASKERS[as].sub, ...ASKERS[as].claims });
  const response = await composed.rest.request(`/v1/metrics/overdue-invoices?${new URLSearchParams(query)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: (await response.json()) as Answer };
}

// The oracle: counted by hand from the seed, in plain dates, never through the query under test.

/** The invoices an asker sees: a member whose membership has not ended, or every invoice for the bypass holder. */
function seenBy(as: Asker): readonly SeedInvoice[] {
  if (as === "reporter") return SEED_INVOICES;
  return SEED_INVOICES.filter((invoice) => invoice.members.includes(ASKERS[as].sub));
}

const DAY = 86_400_000;

/** The local calendar date of an instant in a zone that is a whole number of hours from UTC all year. */
function localDate(instant: string, offsetHours: number): string {
  return new Date(Date.parse(instant) + offsetHours * 3_600_000).toISOString().slice(0, 10);
}

interface Period {
  start: string;
  end: string;
  offsetHours: number;
}

function expectedFor(as: Asker, period: Period, withRegion: boolean): Omit<Answer, "label" | "unit" | "better" | "definition" | "as_of" | "visibility"> {
  const overdue = seenBy(as).filter((invoice) => invoice.state !== "approved");
  const dates = overdue.map((invoice) => ({ invoice, date: localDate(invoice.due_at, period.offsetHours) }));
  const days = (Date.parse(period.end) - Date.parse(period.start)) / DAY + 1;
  const before = new Date(Date.parse(period.start) - days * DAY).toISOString().slice(0, 10);
  const inPeriod = dates.filter(({ date }) => date >= period.start && date <= period.end);
  const previous = dates.filter(({ date }) => date >= before && date < period.start);
  const months = [...new Set(inPeriod.map(({ date }) => `${date.slice(0, 7)}-01`))];
  const first = Number(period.start.slice(5, 7));
  const last = Number(period.end.slice(5, 7));
  const buckets = Array.from({ length: last - first + 1 }, (_, i) => `${period.start.slice(0, 5)}${String(first + i).padStart(2, "0")}-01`);
  expect(months.every((month) => buckets.includes(month))).toBe(true);
  const regions = [...new Set(inPeriod.map(({ invoice }) => invoice.region))].sort();
  const series: Row[] = withRegion
    ? buckets.flatMap((bucket) =>
        regions.map((region) => ({
          bucket,
          dimension: region,
          value: inPeriod.filter(({ invoice, date }) => date.startsWith(bucket.slice(0, 7)) && invoice.region === region).length,
        })),
      )
    : buckets.map((bucket) => ({ bucket, value: inPeriod.filter(({ date }) => date.startsWith(bucket.slice(0, 7))).length }));
  return { value: inPeriod.length, previous: previous.length, series };
}

/** The declared literals and provenance every answer carries; `as_of` is the database's clock, read at the call. */
const declared = (as: Asker) => ({
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: { text: OVERDUE.definition, owner: "Finance operations", version: 1 },
  as_of: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) as unknown as string,
  visibility: as === "reporter" ? "all" : "asker",
});

const UTC: Period = { start: "2026-03-01", end: "2026-04-30", offsetHours: 0 };
const DUBAI: Period = { ...UTC, offsetHours: 4 };
const query = (period: Period, zone: string, dimension?: string): Record<string, string> => ({
  start: period.start,
  end: period.end,
  grain: "month",
  time_zone: zone,
  ...(dimension === undefined ? {} : { dimension }),
});

describe("count_overdue_invoices: each asker's number is a count of the invoices they see", () => {
  it("the seed gives the askers different invoices, so the check below can tell them apart", () => {
    const totals = (["alice", "bob", "carol", "reporter"] as const).map((as) => expectedFor(as, UTC, false).value);
    expect(totals).toEqual([3, 7, 0, 10]);
  });

  for (const as of ["alice", "bob", "carol", "reporter"] as const) {
    it(`${as}: the value, the previous value and every month, in UTC`, async (ctx) => {
      needRoles(ctx);
      const answer = await ask(as, query(UTC, "UTC"));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body).toEqual({ ...declared(as), ...expectedFor(as, UTC, false) });
    });

    it(`${as}: every region of every month, in UTC`, async (ctx) => {
      needRoles(ctx);
      const answer = await ask(as, query(UTC, "UTC", "region"));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body).toEqual({ ...declared(as), ...expectedFor(as, UTC, true) });
    });
  }

  it("buckets at local midnight in the asker's zone: a row due at 21:00 UTC is the next day in Asia/Dubai", async (ctx) => {
    needRoles(ctx);
    for (const as of ["alice", "bob", "reporter"] as const) {
      const answer = await ask(as, query(DUBAI, "Asia/Dubai", "region"));
      expect(answer.body, as).toEqual({ ...declared(as), ...expectedFor(as, DUBAI, true) });
    }
    // The zone moves rows across the period's edges and the month's, so the two answers differ.
    expect((await ask("bob", query(DUBAI, "Asia/Dubai"))).body.series).not.toEqual((await ask("bob", query(UTC, "UTC"))).body.series);
  });

  it("an ended membership counts nothing: Alice's number leaves the invoice she no longer works on", async (ctx) => {
    needRoles(ctx);
    const alice = await ask("alice", query(UTC, "UTC", "region"));
    // inv_09 (apac, April) is Bob's alone since Alice's membership ended; apac is a region of hers in March.
    expect(alice.body.series.find((row) => row.bucket === "2026-04-01" && row.dimension === "apac")?.value).toBe(0);
    expect((await ask("bob", query(UTC, "UTC", "region"))).body.series.find((row) => row.bucket === "2026-04-01" && row.dimension === "apac")?.value).toBe(2);
  });
});

describe("count_overdue_invoices: two askers with disjoint regions each count their own invoices (AUTHZ-13)", () => {
  const JUNE: Record<string, string> = { start: "2025-06-01", end: "2025-06-30", grain: "month", time_zone: "UTC", dimension: "region" };

  it("says asker to each, with a total equal to a count written by hand", async (ctx) => {
    needRoles(ctx);
    const before = Date.now();
    const dave = await ask("dave", JUNE);
    const erin = await ask("erin", JUNE);
    expect(dave.status, JSON.stringify(dave.body)).toBe(200);
    expect(erin.status, JSON.stringify(erin.body)).toBe(200);
    // Dave: inv_d1 and inv_d2 fell due in June unapproved; inv_d3 is approved.
    expect(dave.body).toMatchObject({ visibility: "asker", value: 2, series: [{ bucket: "2025-06-01", dimension: "latam", value: 2 }] });
    // Erin: inv_e1, inv_e2 and inv_e3 in June; inv_e4 falls due in July.
    expect(erin.body).toMatchObject({ visibility: "asker", value: 3, series: [{ bucket: "2025-06-01", dimension: "nordics", value: 3 }] });
    // The bypass holder counts both, and says so.
    const reporter = await ask("reporter", JUNE);
    expect(reporter.body).toMatchObject({ visibility: "all", value: 5 });
    for (const answer of [dave, erin, reporter]) {
      expect(answer.body.definition).toEqual({ text: OVERDUE.definition, owner: "Finance operations", version: 1 });
      expect(Math.abs(Date.parse(answer.body.as_of) - before)).toBeLessThan(60_000);
    }
  });
});
