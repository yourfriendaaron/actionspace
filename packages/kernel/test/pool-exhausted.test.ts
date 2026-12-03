/**
 * The kernel's pool when it is full (`ARCH-21d`): a caller that waited out
 * the connection timeout, or met a server with no connection slot free, gets
 * `ServiceUnavailable` (`503` with `Retry-After`) and one `pool_exhausted`
 * line, on `connect` and on `query`
 * alike; any other driver failure is rethrown as it came. `pg` is replaced so
 * no server is needed and no wait is real.
 */
import { describe, expect, it, vi } from "vitest";
import { ServiceUnavailable, statusFor } from "@yourfriendaaron/capability";
import { captureLogger } from "@yourfriendaaron/capability/testing";

const state = vi.hoisted(() => ({ failure: new Error("timeout exceeded when trying to connect"), options: {} as Record<string, unknown> }));

vi.mock("pg", () => ({
  Pool: class {
    constructor(options: Record<string, unknown>) {
      state.options = options;
    }
    on(): void {}
    connect(): Promise<never> {
      return Promise.reject(state.failure);
    }
    query(): Promise<never> {
      return Promise.reject(state.failure);
    }
    end(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

const { KERNEL_POOL_MAX, openPool } = await import("../src/database.js");
const { createStaticCredential } = await import("../src/adapters/static-credential/credential.js");

const open = (logger = captureLogger()) =>
  openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), logger });

describe("a full kernel pool (ARCH-21d)", () => {
  it("is bounded by KERNEL_POOL_MAX, the constant the connection budget reads (ARCH-25)", () => {
    open();
    expect(state.options["max"]).toBe(KERNEL_POOL_MAX);
  });

  it("opens at most the warmth's max, and keeps KERNEL_POOL_MAX when the warmth names none", () => {
    openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: { max: 3 }, logger: captureLogger() });
    expect(state.options["max"]).toBe(3);
    openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: { min: 1 }, logger: captureLogger() });
    expect(state.options["max"]).toBe(KERNEL_POOL_MAX);
    // A composition that spreads an unset setting still gets the default, not pg's.
    const unset = { max: undefined } as unknown as { max: number };
    openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: unset, logger: captureLogger() });
    expect(state.options["max"]).toBe(KERNEL_POOL_MAX);
  });

  it.each([3.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses a max of %s, which is no whole count of connections", (max) => {
    expect(() =>
      openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: { max }, logger: captureLogger() }),
    ).toThrow(/max .* whole/);
  });

  it.each([-1, 0, 1, 2])("refuses a max of %s, below the three connections one request can hold, so a request would wait on itself", (max) => {
    expect(() =>
      openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: { max }, logger: captureLogger() }),
    ).toThrow(/max .* at least 3/);
  });

  it("refuses a min above the max, a floor the pool could never hold", () => {
    expect(() =>
      openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: { min: 4, max: 3 }, logger: captureLogger() }),
    ).toThrow(/min/);
  });

  it("keeps opening a pool whose min is above the default max when the warmth names no max, as before the max option", async () => {
    const { close } = openPool({ url: "postgres://kernel@db.example.test/kernel", credential: createStaticCredential(), warmth: { min: 12 }, logger: captureLogger() });
    await close();
  });

  it("answers ServiceUnavailable, a 503, and logs pool_exhausted on connect and on query", async () => {
    const logger = captureLogger();
    const { db } = open(logger);
    const connect = await db.connect().catch((error: unknown) => error);
    const query = await db.query("SELECT 1").catch((error: unknown) => error);
    for (const refused of [connect, query]) {
      expect(refused).toBeInstanceOf(ServiceUnavailable);
      expect(statusFor(refused)).toBe(503);
    }
    expect(logger.events("pool_exhausted")).toHaveLength(2);
  });

  it("answers ServiceUnavailable when the server has no connection slot free (53300), on connect and on query", async () => {
    state.failure = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
    const logger = captureLogger();
    const { db } = open(logger);
    await expect(db.connect()).rejects.toBeInstanceOf(ServiceUnavailable);
    await expect(db.query("SELECT 1")).rejects.toBeInstanceOf(ServiceUnavailable);
    expect(logger.events("pool_exhausted")).toHaveLength(2);
  });

  it("rethrows any other driver failure and logs nothing for it", async () => {
    state.failure = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const logger = captureLogger();
    const { db } = open(logger);
    await expect(db.connect()).rejects.toBe(state.failure);
    expect(logger.events("pool_exhausted")).toEqual([]);
  });
});
