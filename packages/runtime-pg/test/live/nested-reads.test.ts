/**
 * Nested read capabilities on a pool of `depth + 1` connections (`DATA-14`,
 * `ARCH-21d`). Each level reads, waits on a slowed connector, invokes the next
 * level through the pipeline, and reads again. `depth + 1` chains run at once,
 * more than the pool could hold if each level kept its connection across the
 * call. A read unit that releases between statements finishes every chain; the
 * same chains on units that each hold one snapshot fill the pool, and the
 * waiting statement is refused with `ServiceUnavailable` and `pool_exhausted`
 * once the pool's wait runs out, never hung.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, ServiceUnavailable, createInvoker } from "@yourfriendaaron/capability";
import type { DomainHandles, InvocationContext, RegisteredCapability } from "@yourfriendaaron/capability";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { Pool } from "pg";
import { descriptor, meta, testContext, testPorts } from "../../../capability/test/helpers.js";
import { createPgDomainHandles, pgHandleOf } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { driverConfig } from "../../src/test-support/isolated-database.js";
import { liveDbConfig } from "./env.js";
import { createPooledDb } from "./support.js";

const DEPTH = 3;
const CHAINS = DEPTH + 1;
/** The connector's latency at each level: long enough that every chain is inside it at once. */
const CONNECTOR_MS = 150;
/** The pool's wait for a free connection: the bound a held chain runs into. */
const POOL_WAIT_MS = 1_000;

let db: IsolatedDatabase;
let pool: Pool;

beforeAll(async () => {
  db = await createPooledDb(1);
  pool = new Pool({
    ...driverConfig(liveDbConfig, db.name, `actionspace-runtime-pg-nested/${db.name}`),
    max: DEPTH + 1,
    connectionTimeoutMillis: POOL_WAIT_MS,
  });
  pool.on("error", () => undefined);
});

afterAll(async () => {
  await pool?.end();
  await db?.close();
});

const connect = async () => {
  const held = await pool.connect();
  let released = false;
  return {
    query: async (text: string, values?: readonly unknown[]) => {
      const result = await held.query(text, values as unknown[] | undefined);
      return { rows: result.rows as Record<string, unknown>[] };
    },
    release: async () => {
      if (released) return;
      released = true;
      held.release();
    },
  };
};

const slowConnector = () => new Promise<void>((resolve) => setTimeout(resolve, CONNECTOR_MS));

/** Level `depth` down to 1: each reads, calls the connector, invokes the next, and reads again. */
function chain(): RegisteredCapability<z.ZodType, z.ZodType> {
  const registry = new Registry();
  let next: RegisteredCapability<z.ZodType, z.ZodType> | undefined;
  for (let level = 1; level <= DEPTH; level += 1) {
    const callee = next;
    next = registry.define(
      descriptor({
        name: `read_level_${String(level)}`,
        audit_action: `crm.read_level_${String(level)}`,
        required_scope: "crm:read",
        side_effects: ["read"],
        rest: { method: "GET", path: `/v1/levels/${String(level)}`, success: 200 },
        input: z.strictObject({}),
        output: z.object({ depth: z.number() }),
        handler: async (_input: unknown, ctx: InvocationContext) => {
          const handle = pgHandleOf({ handle: ctx.db });
          await handle.query("SELECT 1");
          await slowConnector();
          const below = callee === undefined ? 0 : ((await ctx.invoke(callee, {})) as { depth: number }).depth;
          await handle.query("SELECT 2");
          return { depth: below + 1 };
        },
      }),
    );
  }
  return next as RegisteredCapability<z.ZodType, z.ZodType>;
}

function run(handles: DomainHandles): Promise<unknown[]> {
  const top = chain();
  const { ports } = testPorts({ handles });
  const invoke = createInvoker(ports);
  return Promise.all(
    Array.from({ length: CHAINS }, (_, index) =>
      invoke(top, {}, testContext(), { ...meta, correlation_id: `cor_${String(index)}` }).catch((error: unknown) => error),
    ),
  );
}

describe("nested read capabilities on a pool of depth + 1 (DATA-14)", () => {
  it("finishes every chain when each read unit releases its connection between statements", async () => {
    const logger = captureLogger();
    const results = await run(createPgDomainHandles({ connect, logger }));
    expect(results).toEqual(Array.from({ length: CHAINS }, () => ({ depth: DEPTH })));
    expect(logger.events("pool_exhausted")).toEqual([]);
  });

  it("refuses, never hangs, when each unit holds one snapshot across the nested call (ARCH-21d)", async () => {
    const logger = captureLogger();
    const pg = createPgDomainHandles({ connect, logger });
    const holding: DomainHandles = { begin: (args) => pg.begin({ ...args, snapshot: true }) };
    // real time: the pool's wait and the connector's stall are real, and the case bounds the refusal by them.
    const started = Date.now();
    const results = await run(holding);
    expect(results.some((result) => result instanceof ServiceUnavailable)).toBe(true);
    expect(logger.events("pool_exhausted").length).toBeGreaterThan(0);
    // Bounded by the pool's wait, not by the suite's timeout.
    expect(Date.now() - started).toBeLessThan(POOL_WAIT_MS * (DEPTH + 2) + CONNECTOR_MS * DEPTH * 2);
  });
});
