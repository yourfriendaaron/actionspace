/**
 * TEMPLATE — two runs of one job never work the same subject at once
 * (`contracts/architecture.md` `ARCH-22l`). Copy to
 * `apps/<app>/test/live/job-claim.test.ts` and replace `tick` and `seed` with
 * the job's own: its tick over the database the test gives it, and a backlog
 * it finds owed. It runs on the live tier, reading `LIVE_DB_*` through `test/live/env.ts`.
 *
 * The scheduler's period is no promise (`ARCH-22`): a late tick overlaps the
 * next, and both walk one backlog. Two ticks run here at once over one
 * backlog, each dispatch held until the other tick is dispatching too or has
 * finished, so they overlap at any machine's speed, and every subject must be
 * dispatched exactly once. The shape that holds it, as `tick` below shows: a
 * run claims each subject (`claimSubject`), skips one another run holds,
 * reads again under the claim whether the subject is still owed, dispatches,
 * marks it done, and releases.
 *
 * The database is the one production runs: runtime-pg's control tables, then
 * the app's numbered migrations and its `role-split.sql`, built once as a
 * template. The ticks run logged in as the job's own role (`DATA-05b`), so a
 * grant its role split lacks (`jobSubjectLeaseGrants`, the backlog's) fails
 * here as it would fail the first scheduled run; the backlog is seeded as the
 * configured role.
 */

import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claimSubject, RUNTIME_PG_MIGRATIONS } from "@yourfriendaaron/runtime-pg";
import type { Queryable } from "@yourfriendaaron/runtime-pg";
import { createRuntimeRoleDatabase, prepareTemplateDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { RuntimeRoleDatabase } from "@yourfriendaaron/runtime-pg/test-support";
// FILL IN: the live tier's env accessor beside this file, the one door to `LIVE_DB_*` (`SEC-04`).
import { liveDbConfig } from "./env.js";

// FILL IN: the app's ledger key, its migrations directory (with its
// `role-split.sql`), and the login role the job runs as, which the role split
// creates and grants `jobSubjectLeaseGrants({ job })` and the backlog.
const APP = "app";
const MIGRATIONS = fileURLToPath(new URL("../../src/db/migrations/", import.meta.url));
const JOB_ROLE = "app_job";

const config = liveDbConfig;
const JOB = "digest";
const SUBJECTS = ["usr_a", "usr_b", "usr_c", "usr_d", "usr_e", "usr_f"];

// FILL IN: the job's own backlog, a table the app's migrations create, and its tick in place of these.
async function seed(db: Queryable): Promise<void> {
  for (const subject of SUBJECTS) await db.query("INSERT INTO public.digest_owed (subject) VALUES ($1)", [subject]);
}

/** One run: each owed subject under its lease, owed still once claimed, dispatched once and marked. */
async function tick(db: Queryable, dispatch: (subject: string) => Promise<void>): Promise<void> {
  const owed = await db.query("SELECT subject FROM public.digest_owed WHERE dispatched_at IS NULL ORDER BY subject");
  for (const row of owed.rows) {
    const subject = String(row["subject"]);
    const release = await claimSubject(db, { job: JOB, subject, leaseSeconds: 300 });
    if (release === undefined) continue;
    try {
      // Another run may have finished the subject between the read above and the claim.
      const still = await db.query("SELECT 1 FROM public.digest_owed WHERE subject = $1 AND dispatched_at IS NULL", [subject]);
      if (still.rows.length === 0) continue;
      await dispatch(subject);
      await db.query("UPDATE public.digest_owed SET dispatched_at = now() WHERE subject = $1", [subject]);
    } finally {
      await release();
    }
  }
}

let db: RuntimeRoleDatabase;

beforeAll(async () => {
  const template = await prepareTemplateDatabase(config, {
    family: `${APP}_job_claim`,
    sets: [
      { app: `${APP}-runtime`, dir: RUNTIME_PG_MIGRATIONS, roleSplit: false },
      { app: APP, dir: MIGRATIONS },
    ],
  });
  // Two ticks at once, each holding at most one connection.
  db = await createRuntimeRoleDatabase(config, { role: JOB_ROLE, template: template.name, prefix: "job_claim", runtimeConnections: 2 });
  await seed(db.seed.client);
});

afterAll(async () => {
  await db?.close();
});

describe(`two ${JOB} ticks at once (ARCH-22l)`, () => {
  it("dispatch each owed subject exactly once", async () => {
    const dispatched: string[] = [];
    // A dispatch holds until the other tick is dispatching too or has finished: the two ticks are always inside each other.
    let holding = 0;
    let finished = 0;
    const held: (() => void)[] = [];
    const wakeWhenBothIn = () => {
      if (holding + finished >= 2) for (const wake of held.splice(0)) wake();
    };
    const dispatch = async (subject: string): Promise<void> => {
      dispatched.push(subject);
      holding += 1;
      wakeWhenBothIn();
      if (holding + finished < 2) await new Promise<void>((resolve) => held.push(resolve));
      holding -= 1;
    };
    const run = () =>
      tick(db.runtime.client, dispatch).finally(() => {
        finished += 1;
        wakeWhenBothIn();
      });
    await Promise.all([run(), run()]);
    expect([...dispatched].sort()).toEqual([...SUBJECTS].sort());
  });
});
