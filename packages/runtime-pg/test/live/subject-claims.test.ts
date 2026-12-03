/**
 * A job's lease per subject (`ARCH-22l`) and a quota check's subject lock
 * (`DATA-27`) on a real server. The claims run as the live split's invocation
 * role, so `controlTableGrants` is proven to cover them. The quota cases count
 * then insert in two concurrent units, the first holding its transaction open
 * between its count and its insert: without the lock both pass the count, with
 * it the second counts the first's row.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { claimSubject, createPgDomainHandles, lockSubject, pgHandleOf } from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import type { IsolatedDatabase, RuntimeRoleDatabase } from "../../src/test-support/index.js";
import { LIVE_ROLES } from "./template.js";
import { createPooledDb, createRoleDb } from "./support.js";

let roles: RuntimeRoleDatabase;
let quota: IsolatedDatabase;
let jobs: Queryable;

beforeAll(async () => {
  roles = await createRoleDb(LIVE_ROLES.invocation, { runtimeConnections: 4 });
  jobs = roles.runtime.client;
  quota = await createPooledDb(4, ["CREATE TABLE public.upload (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner_sub text NOT NULL)"]);
});

afterAll(async () => {
  await roles?.close();
  await quota?.close();
});

/** A crashed run's leases outlive it: their expiry moves an hour back on the database's clock, where a claim reads it. */
const expire = (job: string, subjects: readonly string[]) =>
  roles.seed.raw("UPDATE runtime.job_subject_lease SET expires_at = expires_at - interval '1 hour' WHERE job = $1 AND subject = ANY($2)", [job, subjects]);

/** A gate: a promise and the call that opens it. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe("claimSubject (ARCH-22l)", () => {
  it("gives one subject to one of two runs claiming it at once, and the subject to the other job too", async () => {
    const claims = await Promise.all([
      claimSubject(jobs, { job: "digest", subject: "usr_a", leaseSeconds: 60 }),
      claimSubject(jobs, { job: "digest", subject: "usr_a", leaseSeconds: 60 }),
    ]);
    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
    const other = await claimSubject(jobs, { job: "reminders", subject: "usr_a", leaseSeconds: 60 });
    expect(other).toBeDefined();
    for (const release of [...claims, other]) await release?.();
  });

  it("frees the subject on release, and twice is once", async () => {
    const release = await claimSubject(jobs, { job: "digest", subject: "usr_b", leaseSeconds: 60 });
    expect(await claimSubject(jobs, { job: "digest", subject: "usr_b", leaseSeconds: 60 })).toBeUndefined();
    await release?.();
    await release?.();
    const again = await claimSubject(jobs, { job: "digest", subject: "usr_b", leaseSeconds: 60 });
    expect(again).toBeDefined();
    await again?.();
  });

  it("lets the next run take an expired lease, and a late release never frees the new holder's", async () => {
    const crashed = await claimSubject(jobs, { job: "digest", subject: "usr_c", leaseSeconds: 0.2 });
    expect(crashed).toBeDefined();
    const { rows: lease } = await roles.seed.raw("SELECT extract(epoch FROM expires_at - claimed_at)::float8 AS seconds FROM runtime.job_subject_lease WHERE job = 'digest' AND subject = 'usr_c'");
    expect(lease).toEqual([{ seconds: 0.2 }]);
    await expire("digest", ["usr_c"]);
    const next = await claimSubject(jobs, { job: "digest", subject: "usr_c", leaseSeconds: 60 });
    expect(next).toBeDefined();
    await crashed?.();
    expect(await claimSubject(jobs, { job: "digest", subject: "usr_c", leaseSeconds: 60 })).toBeUndefined();
    await next?.();
  });

  it("deletes the job's other expired leases as it claims, so a crashed run's row does not stand for ever", async () => {
    const crashed = await claimSubject(jobs, { job: "sweep", subject: "usr_gone", leaseSeconds: 0.2 });
    const held = await claimSubject(jobs, { job: "sweep", subject: "usr_held", leaseSeconds: 60 });
    const otherJob = await claimSubject(jobs, { job: "sweep_other", subject: "usr_gone", leaseSeconds: 0.2 });
    expect([crashed, held, otherJob].every((claim) => claim !== undefined)).toBe(true);
    await expire("sweep", ["usr_gone"]);
    await expire("sweep_other", ["usr_gone"]);
    const next = await claimSubject(jobs, { job: "sweep", subject: "usr_next", leaseSeconds: 60 });
    const { rows } = await roles.seed.raw("SELECT job, subject FROM runtime.job_subject_lease WHERE job LIKE 'sweep%' ORDER BY job, subject");
    // This job's expired row is gone; its live one stays, and another job's expired row waits for that job's claim.
    expect(rows).toEqual([
      { job: "sweep", subject: "usr_held" },
      { job: "sweep", subject: "usr_next" },
      { job: "sweep_other", subject: "usr_gone" },
    ]);
    for (const release of [crashed, held, otherJob, next]) await release?.();
  });

  it("takes two distinct expired subjects in two concurrent claims, each sweeping the other's, without a deadlock", async () => {
    for (let round = 0; round < 10; round += 1) {
      const subjects = ["usr_r1", "usr_r2", "usr_r3", "usr_r4"];
      for (const subject of subjects) await claimSubject(jobs, { job: "race", subject, leaseSeconds: 0.05 });
      await expire("race", subjects);
      const claims = await Promise.all([
        claimSubject(jobs, { job: "race", subject: "usr_r1", leaseSeconds: 60 }),
        claimSubject(jobs, { job: "race", subject: "usr_r2", leaseSeconds: 60 }),
      ]);
      expect(claims.every((claim) => claim !== undefined), `round ${String(round)}`).toBe(true);
      for (const release of claims) await release?.();
    }
    const { rows } = await roles.seed.raw("SELECT subject FROM runtime.job_subject_lease WHERE job = 'race'");
    expect(rows).toEqual([]);
  });

  it("refuses a lease that is not a positive number and an empty name", async () => {
    await expect(claimSubject(jobs, { job: "digest", subject: "usr_d", leaseSeconds: 0 })).rejects.toThrow(/leaseSeconds/);
    await expect(claimSubject(jobs, { job: "digest", subject: "", leaseSeconds: 60 })).rejects.toThrow(/subject/);
  });
});

describe("lockSubject (DATA-27)", () => {
  const handles = () => createPgDomainHandles({ connect: () => quota.connect() });
  const LIMIT = 1;

  /** One upload under a quota of `LIMIT` per owner: count, then insert while under it; `counted` runs between the two. */
  const upload = async (owner: string, options: { lock: boolean; counted?: () => Promise<void> | void }): Promise<boolean> => {
    const unit = await handles().begin({ domain: "files", read_only: false });
    try {
      const db = pgHandleOf(unit);
      if (options.lock) await lockSubject(db, { resource_type: "files.upload", subject: owner });
      const counted = await db.query("SELECT count(*)::int AS n FROM public.upload WHERE owner_sub = $1", [owner]);
      if (Number(counted.rows[0]?.["n"]) >= LIMIT) {
        await unit.rollback();
        return false;
      }
      await options.counted?.();
      await db.query("INSERT INTO public.upload (owner_sub) VALUES ($1)", [owner]);
      await unit.commit();
      return true;
    } catch (error) {
      await unit.rollback();
      throw error;
    }
  };

  const rows = async (owner: string): Promise<number> =>
    Number((await quota.raw("SELECT count(*)::int AS n FROM public.upload WHERE owner_sub = $1", [owner])).rows[0]?.["n"]);

  it("lets two concurrent checks both pass the count without it", async () => {
    // The first inserts only once the second has counted.
    const first = gate();
    const second = gate();
    await Promise.all([
      upload("usr_race", {
        lock: false,
        counted: async () => {
          first.open();
          await second.opened;
        },
      }),
      first.opened.then(() => upload("usr_race", { lock: false, counted: second.open })),
    ]);
    expect(await rows("usr_race")).toBe(2);
  });

  it("passes one of two concurrent checks with it, the other counting the first's row", async () => {
    // The first inserts only once the second waits on the subject's lock in this database.
    const first = gate();
    const waitingOnLock = () =>
      vi.waitFor(
        async () => {
          const { rows: waiting } = await quota.raw(
            "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
          );
          expect(waiting).toEqual([{ n: 1 }]);
        },
        { timeout: 20_000, interval: 10 },
      );
    const passed = await Promise.all([
      upload("usr_held", {
        lock: true,
        counted: async () => {
          first.open();
          await waitingOnLock();
        },
      }),
      first.opened.then(() => upload("usr_held", { lock: true })),
    ]);
    expect(passed.filter(Boolean)).toHaveLength(1);
    expect(await rows("usr_held")).toBe(LIMIT);
  });

  it("refuses a read unit that releases its connection between statements", async () => {
    const unit = await handles().begin({ domain: "files", read_only: true });
    await expect(lockSubject(pgHandleOf(unit), { resource_type: "files.upload", subject: "usr_a" })).rejects.toThrow(/DATA-27/);
    await unit.rollback();
  });
});
