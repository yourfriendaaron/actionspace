/**
 * TEMPLATE — an environment's connections fit its database server
 * (`contracts/architecture.md` `ARCH-25`). Copy to
 * `apps/<app>/test/connection-budget.test.ts` and fill in `ENVIRONMENTS`: per
 * environment, the server's user-connection ceiling (the platform-adapters
 * "User-connection ceiling" row: the limit for app logins after reserved and
 * superuser slots) and every pool that opens connections on that server,
 * each with the most replicas the host may run (its scale-out maximum, not
 * the minimum) and the pool's `max`. A scheduled job's replicas are the most
 * of its runs that can be open at once: at least 2 for a tick that can
 * overlap the next (`ARCH-22`), since each run opens its own pool. Name a
 * pool's max by the constant its code reads (`KERNEL_POOL_MAX` for the
 * kernel, or the composition's own constant where it sets `poolWarmth.max`),
 * so a change to the code moves the budget.
 *
 * The kernel row reads `KERNEL_POOL_MAX` from `@yourfriendaaron/kernel`: add
 * it to the app's `devDependencies` where the kernel's database is on the same
 * server, or drop the row and the import where it is not.
 *
 * Fails when pool max times replicas, summed over the environment's apps and
 * jobs, passes 80% of the ceiling: past it, a scale-out or a deploy's overlap
 * of old and new replicas exhausts the server, and every app on it answers
 * `503` (`ARCH-21d`). The other 20% is the headroom for that overlap, the
 * migration command and an operator's session.
 */

import { describe, expect, it } from "vitest";
// An app dependency: `@yourfriendaaron/kernel` in the app's devDependencies (see above).
import { KERNEL_POOL_MAX } from "@yourfriendaaron/kernel/database";

/** The share of the server's user connections the pools may claim (`ARCH-25`). */
const BUDGET_SHARE = 0.8;

interface Pool {
  /** The app or job, as the host names it. */
  name: string;
  /** The most replicas the host may run at once. */
  replicas: number;
  /** The pool's `max`, the constant its code reads. */
  pool_max: number;
}

interface Environment {
  /** The server's limit for app logins, after reserved and superuser slots. */
  user_connection_ceiling: number;
  pools: readonly Pool[];
}

// FILL IN: every environment, and every pool on its database server. The
// kernel row applies where the kernel's database is on the same server; a
// job's replicas are its most overlapping runs.
const ENVIRONMENTS: Readonly<Record<string, Environment>> = {
  production: {
    user_connection_ceiling: 100,
    pools: [
      { name: "kernel", replicas: 2, pool_max: KERNEL_POOL_MAX },
      { name: "app", replicas: 3, pool_max: 10 },
      { name: "app-job-digest", replicas: 2, pool_max: 2 },
    ],
  },
};

const isCount = (value: number): boolean => Number.isInteger(value) && value >= 1;

describe.each(Object.entries(ENVIRONMENTS))("the %s environment's connections (ARCH-25)", (_name, environment) => {
  it("declares every pool with whole, positive replicas and pool max, and the ceiling", () => {
    expect(isCount(environment.user_connection_ceiling)).toBe(true);
    expect(environment.pools.length).toBeGreaterThan(0);
    const malformed = environment.pools.filter((pool) => !isCount(pool.replicas) || !isCount(pool.pool_max)).map((pool) => pool.name);
    expect(malformed).toEqual([]);
  });

  it(`fits ${String(BUDGET_SHARE * 100)}% of the server's user-connection ceiling`, () => {
    const claimed = environment.pools.reduce((sum, pool) => sum + pool.replicas * pool.pool_max, 0);
    const budget = Math.floor(environment.user_connection_ceiling * BUDGET_SHARE);
    const breakdown = environment.pools.map((pool) => `${pool.name}: ${String(pool.replicas)} x ${String(pool.pool_max)}`).join(", ");
    expect(claimed, `${String(claimed)} connections (${breakdown}) against a budget of ${String(budget)}`).toBeLessThanOrEqual(budget);
  });
});
