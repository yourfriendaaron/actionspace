/**
 * The reference unit of work over a recording connection: when it takes its
 * connection and what it sends, with no server (`DATA-05`, `DATA-14`).
 */
import { describe, expect, it } from "vitest";
import { ServiceUnavailable, statusFor } from "@yourfriendaaron/capability";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import {
  connectionsOf,
  createPgDomainHandles,
  createPgVisibilitySession,
  enclosedIn,
  FirstStatementInFlight,
  forwardGroup,
  pgBeforeFirstStatement,
  pgHandleOf,
  pgOneTransaction,
  POOL_WAIT_TIMEOUT_MESSAGE,
} from "../src/index.js";
import type { Queryable, RuntimePgConnection } from "../src/index.js";

interface Pool {
  sent: string[];
  taken: number;
  released: number;
  connect: () => Promise<RuntimePgConnection>;
}

function pool(options: { failOn?: string; connectFails?: boolean; slowConnect?: boolean; commitRollsBack?: boolean } = {}): Pool {
  const state: Pool = {
    sent: [],
    taken: 0,
    released: 0,
    connect: async () => {
      state.taken += 1;
      if (options.slowConnect === true) await new Promise((resolve) => setTimeout(resolve, 5));
      if (options.connectFails === true) throw new Error("the pool is exhausted");
      return {
        query: async (text) => {
          state.sent.push(text);
          if (options.failOn !== undefined && text.startsWith(options.failOn)) throw new Error(`refused: ${text}`);
          return { rows: [], ...(options.commitRollsBack === true && text === "COMMIT" ? { command: "ROLLBACK" } : {}) };
        },
        release: async () => {
          state.released += 1;
        },
      };
    },
  };
  return state;
}

const handlesOf = (held: Pool, role = true) =>
  createPgDomainHandles({ connect: held.connect, ...(role ? { roleFor: ({ read_only }) => (read_only ? "crm_ro" : "crm_rw") } : {}) });

describe("a unit of work", () => {
  it("takes no connection and sends nothing when it runs no statement, on commit and on rollback", async () => {
    const held = pool();
    const handles = handlesOf(held);
    const read = await handles.begin({ domain: "crm", read_only: true });
    const write = await handles.begin({ domain: "crm", read_only: false });
    expect(held.taken).toBe(0);
    await read.commit();
    await write.rollback();
    // Ending twice is still nothing.
    await read.rollback();
    expect(held).toMatchObject({ taken: 0, released: 0, sent: [] });
    await expect(pgHandleOf(read).query("SELECT 1")).rejects.toThrow(/has ended/);
    expect(held.taken).toBe(0);
  });

  it("sends BEGIN, the role, then the statement at its first statement, and ends on the same connection", async () => {
    const held = pool();
    const read = await handlesOf(held).begin({ domain: "crm", read_only: true, snapshot: true });
    await pgHandleOf(read).query("SELECT 1");
    await pgHandleOf(read).query("SELECT 2");
    expect(held.sent).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "SET LOCAL ROLE crm_ro", "SELECT 1", "SELECT 2"]);
    await read.commit();
    expect(held.sent.at(-1)).toBe("COMMIT");
    expect(held).toMatchObject({ taken: 1, released: 1 });

    const other = pool();
    const write = await handlesOf(other, false).begin({ domain: "crm", read_only: false });
    await pgHandleOf(write).query("INSERT 1");
    await write.rollback();
    expect(other.sent).toEqual(["BEGIN", "INSERT 1", "ROLLBACK"]);
    expect(other).toMatchObject({ taken: 1, released: 1 });
  });

  it("takes no connection for a savepoint whose work sends nothing, and sends it ahead of the first statement of work that does (DATA-14)", async () => {
    const held = pool({ failOn: "BAD" });
    const write = await handlesOf(held, false).begin({ domain: "crm", read_only: false });
    const handle = pgHandleOf(write);
    expect(await write.savepoint!(async () => "read elsewhere")).toBe("read elsewhere");
    await expect(write.savepoint!(() => Promise.reject(new Error("the reader failed")))).rejects.toThrow("the reader failed");
    expect(held).toMatchObject({ taken: 0, sent: [] });
    await expect(write.savepoint!(() => handle.query("BAD"))).rejects.toThrow("refused: BAD");
    await write.savepoint!(() => handle.query("SELECT 1"));
    await handle.query("INSERT 1");
    await write.commit();
    const [take, back, done] = ["SAVEPOINT unit_part", "ROLLBACK TO SAVEPOINT unit_part", "RELEASE SAVEPOINT unit_part"];
    expect(held.sent).toEqual(["BEGIN", take, "BAD", back, done, take, "SELECT 1", done, "INSERT 1", "COMMIT"]);
    expect(held).toMatchObject({ taken: 1, released: 1 });
  });

  it("opens once for first statements awaited in parallel", async () => {
    const held = pool({ slowConnect: true });
    const unit = await handlesOf(held).begin({ domain: "crm", read_only: false });
    const handle = pgHandleOf(unit);
    await Promise.all([handle.query("SELECT 1"), handle.query("SELECT 2"), handle.query("SELECT 3")]);
    expect(held.taken).toBe(1);
    expect(held.sent.slice(0, 2)).toEqual(["BEGIN", "SET LOCAL ROLE crm_rw"]);
    expect(held.sent.filter((text) => text.startsWith("BEGIN"))).toHaveLength(1);
    expect([...held.sent.slice(2)].sort()).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    await unit.commit();
    expect(held.released).toBe(1);
  });

  it("fails the first statement when no connection can be taken, and then ends with nothing to send", async () => {
    const held = pool({ connectFails: true });
    const unit = await handlesOf(held).begin({ domain: "crm", read_only: false });
    await expect(pgHandleOf(unit).query("INSERT 1")).rejects.toThrow(/pool is exhausted/);
    // A commit never reports as kept what did not run; a rollback has nothing to take back.
    const again = await handlesOf(held).begin({ domain: "crm", read_only: false });
    await expect(pgHandleOf(again).query("INSERT 1")).rejects.toThrow(/pool is exhausted/);
    await expect(unit.commit()).rejects.toThrow(/pool is exhausted/);
    await expect(again.rollback()).resolves.toBeUndefined();
    expect(held.sent).toEqual([]);
  });

  it("rolls back and returns the connection when the role cannot be assumed", async () => {
    const held = pool({ failOn: "SET LOCAL ROLE" });
    const unit = await handlesOf(held).begin({ domain: "crm", read_only: true });
    await expect(pgHandleOf(unit).query("SELECT 1")).rejects.toThrow(/refused: SET LOCAL ROLE/);
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SET LOCAL ROLE crm_ro", "ROLLBACK"]);
    expect(held.released).toBe(1);
    await unit.rollback();
    expect(held.released).toBe(1);
  });

  it("refuses a statement still opening when the unit ends, and a setting deferred behind a statement in flight", async () => {
    const held = pool({ slowConnect: true });
    const unit = await handlesOf(held).begin({ domain: "crm", read_only: true });
    const handle = pgHandleOf(unit);
    const opening = handle.query("SELECT 1");
    // The first statement is in flight, not awaited: a setting set to run
    // before it would land behind it, so it is refused rather than queued.
    const deferred = pgBeforeFirstStatement(handle, "SELECT set_config('app.x', 'y', true)");
    await expect(deferred).rejects.toThrow(FirstStatementInFlight);
    await unit.rollback();
    await expect(opening).rejects.toThrow(/has ended/);
    await expect(pgBeforeFirstStatement(handle, "SELECT set_config('app.x', 'y', true)")).rejects.toThrow(/has ended/);
    // The connection opened, was rolled back and returned; no statement of the ended unit ran on it.
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SET LOCAL ROLE crm_ro", "ROLLBACK"]);
    expect(held).toMatchObject({ taken: 1, released: 1 });
  });

  it("refuses a statement still opening when a holding unit ends, write and snapshot alike, and returns the connection", async () => {
    for (const args of [{ read_only: false }, { read_only: true, snapshot: true }]) {
      const held = pool({ slowConnect: true });
      const unit = await handlesOf(held, false).begin({ domain: "crm", ...args });
      const opening = pgHandleOf(unit).query("SELECT 1");
      await unit.rollback();
      await expect(opening).rejects.toThrow(/has ended/);
      // The connection opened, was rolled back and returned; no statement of the ended unit ran on it.
      expect(held.sent.slice(1)).toEqual(["ROLLBACK"]);
      expect(held).toMatchObject({ taken: 1, released: 1 });

      const committed = pool({ slowConnect: true });
      const other = await handlesOf(committed, false).begin({ domain: "crm", ...args });
      const late = pgHandleOf(other).query("SELECT 1");
      await other.commit();
      await expect(late).rejects.toThrow(/has ended/);
      expect(committed.sent.slice(1)).toEqual(["COMMIT"]);
      expect(committed).toMatchObject({ taken: 1, released: 1 });
    }
  });

  it("answers a full pool with ServiceUnavailable and logs pool_exhausted (ARCH-21d)", async () => {
    const logger = captureLogger();
    const handles = createPgDomainHandles({
      connect: () => Promise.reject(new Error(POOL_WAIT_TIMEOUT_MESSAGE)),
      logger,
    });
    for (const read_only of [true, false]) {
      const unit = await handles.begin({ domain: "crm", read_only });
      const refused = await pgHandleOf(unit).query("SELECT 1").catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ServiceUnavailable);
      expect(statusFor(refused)).toBe(503);
      await unit.rollback();
    }
    expect(logger.events("pool_exhausted")).toHaveLength(2);
  });
});

describe("a read unit, which releases its connection between statements (DATA-14)", () => {
  it("runs each statement in its own read-only transaction and returns the connection after it", async () => {
    const held = pool();
    const read = await handlesOf(held).begin({ domain: "crm", read_only: true });
    await pgHandleOf(read).query("SELECT 1");
    expect(held).toMatchObject({ taken: 1, released: 1 });
    await pgHandleOf(read).query("SELECT 2");
    expect(held).toMatchObject({ taken: 2, released: 2 });
    await read.commit();
    expect(held.sent).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL ROLE crm_ro",
      "SELECT 1",
      "COMMIT",
      "BEGIN READ ONLY",
      "SET LOCAL ROLE crm_ro",
      "SELECT 2",
      "COMMIT",
    ]);
    // The unit's own end has nothing left to send.
    expect(held.released).toBe(2);
  });

  it("rolls back and returns the connection of a statement that fails, and refuses a statement after its end", async () => {
    const held = pool({ failOn: "SELECT 2" });
    const read = await handlesOf(held, false).begin({ domain: "crm", read_only: true });
    await expect(pgHandleOf(read).query("SELECT 2")).rejects.toThrow(/refused: SELECT 2/);
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SELECT 2", "ROLLBACK"]);
    expect(held).toMatchObject({ taken: 1, released: 1 });
    await read.commit();
    await expect(pgHandleOf(read).query("SELECT 1")).rejects.toThrow(/has ended/);
    expect(held.taken).toBe(1);
  });

  it("runs a statement still taking its connection when the unit ends on nothing, and returns the connection", async () => {
    const held = pool({ slowConnect: true });
    const read = await handlesOf(held).begin({ domain: "crm", read_only: true });
    const opening = pgHandleOf(read).query("SELECT 1");
    await read.rollback();
    await expect(opening).rejects.toThrow(/has ended/);
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SET LOCAL ROLE crm_ro", "ROLLBACK"]);
    expect(held).toMatchObject({ taken: 1, released: 1 });
  });

  it("runs a group on one connection in one transaction (pgOneTransaction)", async () => {
    const held = pool();
    const read = await handlesOf(held).begin({ domain: "crm", read_only: true });
    const handle = pgHandleOf(read);
    await pgOneTransaction(handle, async (session) => {
      await session.query("SELECT set_config('statement_timeout', '5s', true)");
      return session.query("SELECT 1");
    });
    await handle.query("SELECT 2");
    await read.commit();
    expect(held.sent).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL ROLE crm_ro",
      "SELECT set_config('statement_timeout', '5s', true)",
      "SELECT 1",
      "COMMIT",
      "BEGIN READ ONLY",
      "SET LOCAL ROLE crm_ro",
      "SELECT 2",
      "COMMIT",
    ]);
    expect(held).toMatchObject({ taken: 2, released: 2 });

    // On a holding unit the group is the unit's own transaction; a foreign handle is passed through.
    const other = pool();
    const write = await handlesOf(other, false).begin({ domain: "crm", read_only: false });
    await pgOneTransaction(pgHandleOf(write), (session) => session.query("INSERT 1"));
    await write.commit();
    expect(other.sent).toEqual(["BEGIN", "INSERT 1", "COMMIT"]);
    const foreign = { query: async () => ({ rows: [{ one: 1 }] }) };
    expect(await pgOneTransaction(foreign, (session) => session.query("SELECT 1"))).toEqual({ rows: [{ one: 1 }] });
  });

  it("fails a group PostgreSQL rolled back at its COMMIT, and returns the connection", async () => {
    const held = pool({ commitRollsBack: true });
    const read = await handlesOf(held).begin({ domain: "crm", read_only: true });
    await expect(pgOneTransaction(pgHandleOf(read), (session) => session.query("SELECT 1"))).rejects.toThrow(/rolled the transaction back at COMMIT/);
    expect(held).toMatchObject({ taken: 1, released: 1 });
  });

  it("runs statements awaited in parallel one at a time, on one connection after another, in the order issued", async () => {
    const held = pool({ slowConnect: true });
    let open = 0;
    let most = 0;
    const connect = async (): Promise<RuntimePgConnection> => {
      open += 1;
      most = Math.max(most, open);
      const taken = await held.connect();
      return {
        query: taken.query,
        release: async () => {
          open -= 1;
          await taken.release();
        },
      };
    };
    const read = await createPgDomainHandles({ connect }).begin({ domain: "crm", read_only: true });
    const handle = pgHandleOf(read);
    await Promise.all([handle.query("SELECT 1"), handle.query("SELECT 2"), pgOneTransaction(handle, (session) => session.query("SELECT 3"))]);
    expect(most).toBe(1);
    expect(held.sent.filter((text) => text.startsWith("SELECT"))).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    // A failed statement does not stop the ones queued behind it.
    const failing = await handlesOf(pool({ failOn: "SELECT 1" }), false).begin({ domain: "crm", read_only: true });
    const results = await Promise.allSettled([pgHandleOf(failing).query("SELECT 1"), pgHandleOf(failing).query("SELECT 2")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    await read.commit();
  });

  it("keeps a group one transaction through a wrapper that forwards it (forwardGroup), and refuses the unit's handle inside a group", async () => {
    const held = pool();
    const read = await handlesOf(held, false).begin({ domain: "crm", read_only: true });
    const inner = pgHandleOf(read);
    const recorded: string[] = [];
    const record = (session: Queryable): Queryable => ({
      query: (text, values) => {
        recorded.push(text);
        return session.query(text, values);
      },
    });
    const wrapper = forwardGroup(record(inner), inner, record);
    await pgOneTransaction(wrapper, async (session) => {
      await session.query("SELECT set_config('statement_timeout', '5s', true)");
      return session.query("SELECT 1");
    });
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SELECT set_config('statement_timeout', '5s', true)", "SELECT 1", "COMMIT"]);
    expect(recorded).toEqual(["SELECT set_config('statement_timeout', '5s', true)", "SELECT 1"]);
    expect(pgBeforeFirstStatement(wrapper, "SELECT set_config('app.x', 'y', true)")).not.toBe(false);

    // Without forwarding, the wrapper is a foreign handle: each statement is its own transaction.
    const bare = record(inner);
    await pgOneTransaction(bare, async (session) => {
      await session.query("SELECT set_config('statement_timeout', '5s', true)");
      return session.query("SELECT 2");
    });
    expect(held.sent.filter((text) => text === "COMMIT")).toHaveLength(3);

    await expect(pgOneTransaction(inner, () => inner.query("SELECT 3"))).rejects.toThrow(/query the session pgOneTransaction gives/);
    await read.commit();
  });

  it("runs a group nested in a group of the same unit on the outer session, directly and through a forwarding wrapper", async () => {
    const held = pool();
    const read = await handlesOf(held, false).begin({ domain: "crm", read_only: true });
    const handle = pgHandleOf(read);
    const wrapper = forwardGroup({ query: (text, values) => handle.query(text, values) }, handle);
    const answer = await pgOneTransaction(handle, async (session) => {
      await session.query("SELECT set_config('app.x', 'y', true)");
      await pgOneTransaction(handle, (inner) => inner.query("SELECT 1"));
      return pgOneTransaction(wrapper, (inner) => inner.query("SELECT 2"));
    });
    expect(answer).toEqual({ rows: [] });
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SELECT set_config('app.x', 'y', true)", "SELECT 1", "SELECT 2", "COMMIT"]);
    expect(held).toMatchObject({ taken: 1, released: 1 });
    // Once the group settled, a later group is its own transaction again.
    await pgOneTransaction(handle, (session) => session.query("SELECT 3"));
    expect(held).toMatchObject({ taken: 2, released: 2 });
    await read.commit();
  });

  it("refuses a statement of a nested group that outlives its outer group, and of the outer session kept past it", async () => {
    const held = pool();
    const read = await handlesOf(held, false).begin({ domain: "crm", read_only: true });
    const handle = pgHandleOf(read);
    let nested: Promise<unknown> | undefined;
    let kept: Queryable | undefined;
    let between: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      between = resolve;
    });
    await pgOneTransaction(handle, async (session) => {
      kept = session;
      // Not awaited: the outer group settles while it waits between its statements.
      nested = pgOneTransaction(handle, async (inner) => {
        await inner.query("SELECT 1");
        await paused;
        return inner.query("SELECT 2");
      });
      await Promise.resolve();
    });
    expect(held).toMatchObject({ taken: 1, released: 1 });
    between();
    await expect(nested).rejects.toThrow(/group has settled/);
    await expect(kept?.query("SELECT 3")).rejects.toThrow(/group has settled/);
    expect(held.sent).toEqual(["BEGIN READ ONLY", "SELECT 1", "COMMIT"]);
    await read.commit();
  });

  it("holds one connection in one REPEATABLE READ transaction when it declares snapshot: true", async () => {
    const held = pool();
    const read = await handlesOf(held, false).begin({ domain: "crm", read_only: true, snapshot: true });
    await pgHandleOf(read).query("SELECT 1");
    await pgHandleOf(read).query("SELECT 2");
    expect(held).toMatchObject({ taken: 1, released: 0 });
    await read.commit();
    expect(held.sent).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "SELECT 1", "SELECT 2", "COMMIT"]);
    expect(held.released).toBe(1);
  });
});

describe("a unit opened at begin, with reads not enforced (one runtime role)", () => {
  const eager = (held: Pool) => createPgDomainHandles({ connect: held.connect, openAt: "begin", readOnly: "ignored" });

  it("takes its connection and sends BEGIN at begin, read-write, and reports read_only false", async () => {
    const held = pool();
    const unit = await eager(held).begin({ domain: "kernel", read_only: true });
    expect(unit.read_only).toBe(false);
    expect(held).toMatchObject({ taken: 1, sent: ["BEGIN"] });
    await pgHandleOf(unit).query("INSERT 1");
    await unit.commit();
    await unit.rollback();
    expect(held.sent).toEqual(["BEGIN", "INSERT 1", "COMMIT"]);
    expect(held.released).toBe(1);
  });

  it("fails begin when BEGIN fails, and returns the connection", async () => {
    const held = pool({ failOn: "BEGIN" });
    await expect(eager(held).begin({ domain: "kernel", read_only: false })).rejects.toThrow(/refused: BEGIN/);
    expect(held).toMatchObject({ taken: 1, released: 1 });
  });

  it("nests units on an enclosing connection in the order they began", async () => {
    const sent: string[] = [];
    // `enclosedIn`'s own reads and restores of the role and settings are not the units' statements.
    const outer = {
      query: async (text: string) => {
        if (!/^SELECT (name, current_setting|set_config)/.test(text)) sent.push(text);
        return { rows: [] };
      },
    };
    const handles = createPgDomainHandles({ connect: connectionsOf(enclosedIn(outer)), openAt: "begin", readOnly: "ignored" });
    const first = await handles.begin({ domain: "kernel", read_only: false });
    const second = await handles.begin({ domain: "kernel", read_only: true });
    await pgHandleOf(second).query("INSERT 2");
    await pgHandleOf(first).query("INSERT 1");
    await second.commit();
    await first.rollback();
    expect(sent).toEqual([
      "SAVEPOINT enclosed_unit",
      "SAVEPOINT enclosed_unit",
      "INSERT 2",
      "INSERT 1",
      "RELEASE SAVEPOINT enclosed_unit",
      "ROLLBACK TO SAVEPOINT enclosed_unit",
      "RELEASE SAVEPOINT enclosed_unit",
    ]);
  });
});

describe("the visibility session on such a unit", () => {
  const session = createPgVisibilitySession({ handleOf: pgHandleOf });

  it("opens nothing: its settings run first in the transaction, ahead of the unit's first statement", async () => {
    const held = pool();
    const idle = await handlesOf(held).begin({ domain: "crm", read_only: true });
    await session.begin({ effectiveSub: "usr_a", bypass: false, unit: idle });
    await idle.commit();
    expect(held).toMatchObject({ taken: 0, sent: [] });

    const unit = await handlesOf(held).begin({ domain: "crm", read_only: true });
    await session.begin({ effectiveSub: "usr_a", bypass: false, unit });
    expect(held.taken).toBe(0);
    await pgHandleOf(unit).query("SELECT 1");
    const opened = ["BEGIN READ ONLY", "SET LOCAL ROLE crm_ro", "SELECT set_config($1, $2, true), set_config($3, $4, true)"];
    expect(held.sent).toEqual([...opened, "SELECT 1", "COMMIT"]);
    // A read unit that releases between statements sends them again in each statement's transaction.
    await pgHandleOf(unit).query("SELECT 2");
    expect(held.sent).toEqual([...opened, "SELECT 1", "COMMIT", ...opened, "SELECT 2", "COMMIT"]);
  });

  it("sets them at once on a unit already open, and queries a handle of another kind itself", async () => {
    const held = pool();
    const unit = await handlesOf(held).begin({ domain: "crm", read_only: true, snapshot: true });
    await pgHandleOf(unit).query("SELECT 1");
    await session.begin({ effectiveSub: "usr_a", bypass: true, unit });
    expect(held.sent.at(-1)).toMatch(/^SELECT set_config/);

    const sent: string[] = [];
    const foreign = { query: async (text: string) => (sent.push(text), { rows: [] }) };
    expect(pgBeforeFirstStatement(foreign, "SELECT 1")).toBe(false);
    const other = createPgVisibilitySession({ handleOf: () => foreign });
    await other.begin({ effectiveSub: "usr_a", bypass: false, unit: { domain: "crm", read_only: true, handle: foreign, commit: async () => undefined, rollback: async () => undefined } });
    expect(sent).toHaveLength(1);
  });
});
