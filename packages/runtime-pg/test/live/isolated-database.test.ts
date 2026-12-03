/**
 * `createIsolatedDatabase` against the real server: one private database, a
 * bounded connection count, a real session, and removal that does not depend
 * on every test releasing what it took. Generic by design (`contracts/data.md`).
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { assertIdentifier, createIsolatedDatabase, LiveDbConfigError } from "../../src/test-support/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";

const opened: IsolatedDatabase[] = [];

async function open(
  options: Parameters<typeof createIsolatedDatabase>[1] = {},
): Promise<IsolatedDatabase> {
  const database = await createIsolatedDatabase(liveDbConfig, options);
  opened.push(database);
  return database;
}

afterAll(async () => {
  for (const database of opened) await database.close();
});

describe("an isolated database is private to its caller", () => {
  it("gives each call a differently named database, never the configured one", async () => {
    const first = await open();
    const second = await open();
    expect(first.name).not.toBe(second.name);
    expect(first.name).not.toBe(liveDbConfig.database);
    expect(first.name).toMatch(/^actionspace_test_[0-9a-f]{16}$/);
  });

  it("keeps one database's tables invisible to another", async () => {
    const first = await open();
    const second = await open();

    await first.raw("CREATE TABLE probe (id int PRIMARY KEY)");
    await first.raw("INSERT INTO probe (id) VALUES (1)");

    const seen = await second.raw(
      "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = 'probe'",
    );
    expect(Number(seen.rows[0]?.["n"])).toBe(0);

    const own = await first.raw("SELECT count(*)::int AS n FROM probe");
    expect(Number(own.rows[0]?.["n"])).toBe(1);
  });

  it("applies the caller's DDL and nothing else", async () => {
    const database = await open({ ddl: ["CREATE TABLE caller_owned (id int PRIMARY KEY)"] });
    const tables = await database.raw(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    expect(tables.rows.map((row) => row["tablename"])).toEqual(["caller_owned"]);
  });
});

describe("a caller may not ask the helper to touch a database it does not own", () => {
  it("refuses the configured database", async () => {
    await expect(createIsolatedDatabase(liveDbConfig, { name: liveDbConfig.database })).rejects.toThrow(
      LiveDbConfigError,
    );
  });

  it("refuses a server database", async () => {
    await expect(createIsolatedDatabase(liveDbConfig, { name: "postgres" })).rejects.toThrow(
      LiveDbConfigError,
    );
  });

  it("refuses a name an identifier rule would have to interpolate blindly", async () => {
    await expect(createIsolatedDatabase(liveDbConfig, { name: 'x"; DROP DATABASE app_live_test; --' })).rejects.toThrow(
      LiveDbConfigError,
    );
  });
});

describe("the connection count is bounded by the pool, not by the calls", () => {
  it("holds at most the pool's max backends under more concurrent work than that", async () => {
    const bounds = 2;
    const database = await open({ maxConnections: bounds });
    const observer = await open();

    const backends = async (): Promise<number> => {
      const counted = await observer.raw(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1",
        [database.name],
      );
      return Number(counted.rows[0]?.["n"]);
    };

    // Six statements, a pool of two: the server must never see more than two backends.
    const running = Array.from({ length: 6 }, () => database.raw("SELECT pg_sleep(1)"));
    let peak = 0;
    // Wait until the pool is full, then sample again while the queued statements still wait for it.
    await vi.waitFor(async () => {
      peak = Math.max(peak, await backends());
      expect(peak).toBeGreaterThanOrEqual(bounds);
    }, { timeout: 10_000 });
    peak = Math.max(peak, await backends());
    await Promise.all(running);

    expect(peak).toBe(bounds);
  });
});

describe("the session is one backend", () => {
  it("rolls a transaction back across separate statements", async () => {
    const database = await open({ ddl: ["CREATE TABLE session_probe (id int PRIMARY KEY)"] });
    await database.raw("BEGIN");
    await database.raw("INSERT INTO session_probe (id) VALUES (1)");
    await database.raw("ROLLBACK");
    const rows = await database.raw("SELECT count(*)::int AS n FROM session_probe");
    expect(Number(rows.rows[0]?.["n"])).toBe(0);
  });

  it("holds a transaction-scoped advisory lock until the transaction ends", async () => {
    // pg_locks is server-wide and live files run in parallel; count this database only.
    const database = await open();
    const held = await database.connect();
    try {
      await held.query("BEGIN");
      await held.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))", ["contract"]);
      // On the SAME held connection: the pool's one connection is checked out.
      const granted = await held.query(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      );
      expect(Number(granted.rows[0]?.["n"])).toBeGreaterThan(0);
      await held.query("COMMIT");
    } finally {
      await held.release();
    }
    const released = await database.raw(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    );
    expect(Number(released.rows[0]?.["n"])).toBe(0);
  });
});

describe("cleanup removes this file's database, whatever state a test left behind", () => {
  it("drops the database even with a session still checked out", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);

    // A connection never released must not block cleanup.
    await subject.connect();

    await subject.close();

    const gone = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
      subject.name,
    ]);
    expect(Number(gone.rows[0]?.["n"])).toBe(0);

    await subject.close();
  });

  it("never removes the configured database", async () => {
    const observer = await open();
    const gone = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
      liveDbConfig.database,
    ]);
    expect(Number(gone.rows[0]?.["n"])).toBe(1);
  });
});

describe("cleanup failure is loud and the handle retries", () => {
  it("fails loudly when the drop cannot reach the server, and succeeds on retry with a fresh connection", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);
    try {
      // Fault injection: kill the helper's own admin connection so the first
      // cleanup finds a dead socket.
      const adminName = `actionspace-runtime-pg-admin/${subject.name}`;
      const found = await observer.raw(
        "SELECT pid FROM pg_stat_activity WHERE datname = $1 AND application_name = $2",
        [liveDbConfig.database, adminName],
      );
      const pid = Number(found.rows[0]?.["pid"]);
      expect(Number.isInteger(pid)).toBe(true);

      const killed = await observer.raw("SELECT pg_terminate_backend($1) AS killed", [pid]);
      expect(killed.rows[0]?.["killed"]).toBe(true);
      // Wait until the backend is gone, so the failure cannot race the termination.
      await vi.waitFor(async () => {
        const still = await observer.raw("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid]);
        expect(still.rows).toEqual([]);
      }, { timeout: 10_000 });

      await expect(subject.close()).rejects.toThrow();
      const leaked = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(leaked.rows[0]?.["n"])).toBe(1);

      await subject.close();
      const gone = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(gone.rows[0]?.["n"])).toBe(0);
    } finally {
      await subject.close().catch(() => undefined);
    }
  });

  it("retries role cleanup after a failure and drops the role once the obstruction is gone", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);
    const database = assertIdentifier(liveDbConfig.database);
    try {
      await observer.raw("DROP ROLE IF EXISTS as_oim_retry_role");
      await observer.raw("CREATE ROLE as_oim_retry_role NOLOGIN");
      // A grant in the CONFIGURED database (never dropped) blocks `DROP ROLE`
      // after the isolated database is gone.
      await observer.raw(`GRANT CONNECT ON DATABASE ${database} TO as_oim_retry_role`);

      await expect(subject.close({ dropRoles: ["as_oim_retry_role"] })).rejects.toThrow(
        /cannot be dropped because some objects depend on it/,
      );
      const gone = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(gone.rows[0]?.["n"])).toBe(0);

      await observer.raw(`REVOKE CONNECT ON DATABASE ${database} FROM as_oim_retry_role`);
      await subject.close({ dropRoles: ["as_oim_retry_role"] });
      const roleGone = await observer.raw("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'as_oim_retry_role'");
      expect(Number(roleGone.rows[0]?.["n"])).toBe(0);
    } finally {
      await observer.raw(`REVOKE CONNECT ON DATABASE ${database} FROM as_oim_retry_role`).catch(() => undefined);
      await observer.raw("DROP ROLE IF EXISTS as_oim_retry_role").catch(() => undefined);
      await subject.close().catch(() => undefined);
    }
  });

  it("shares one attempt between concurrent close calls", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);
    await Promise.all([subject.close(), subject.close(), subject.close()]);
    const gone = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
      subject.name,
    ]);
    expect(Number(gone.rows[0]?.["n"])).toBe(0);
  });
});

describe("the role list refuses targets nobody may drop", () => {
  it("refuses the configured role before dropping anything, and still removes the database", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);
    await observer.raw("DROP ROLE IF EXISTS as_oim_guard_role");
    await observer.raw("CREATE ROLE as_oim_guard_role NOLOGIN");
    try {
      // Droppable entry FIRST: proves the whole list is validated before any drop.
      await expect(
        subject.close({ dropRoles: ["as_oim_guard_role", liveDbConfig.user] }),
      ).rejects.toThrow(LiveDbConfigError);

      // The database is removed before the role list is examined.
      const database = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(database.rows[0]?.["n"])).toBe(0);

      const guard = await observer.raw("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'as_oim_guard_role'");
      expect(Number(guard.rows[0]?.["n"])).toBe(1);
      const configured = await observer.raw("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1", [
        liveDbConfig.user,
      ]);
      expect(Number(configured.rows[0]?.["n"])).toBe(1);

      await subject.close({ dropRoles: ["as_oim_guard_role"] });
      const after = await observer.raw("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'as_oim_guard_role'");
      expect(Number(after.rows[0]?.["n"])).toBe(0);
    } finally {
      await subject.close().catch(() => undefined);
      await observer.raw("DROP ROLE IF EXISTS as_oim_guard_role").catch(() => undefined);
    }
  });

  it("refuses the server's bootstrap name, and can still be closed afterwards", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);
    try {
      await expect(subject.close({ dropRoles: ["postgres"] })).rejects.toThrow(LiveDbConfigError);
      const database = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(database.rows[0]?.["n"])).toBe(0);
      await subject.close();
      const closed = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(closed.rows[0]?.["n"])).toBe(0);
    } finally {
      await subject.close().catch(() => undefined);
    }
  });

  it("refuses a predefined pg_* role and leaves it in place", async () => {
    const observer = await open();
    const subject = await createIsolatedDatabase(liveDbConfig);
    try {
      await expect(subject.close({ dropRoles: ["pg_monitor"] })).rejects.toThrow(LiveDbConfigError);
      const database = await observer.raw("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [
        subject.name,
      ]);
      expect(Number(database.rows[0]?.["n"])).toBe(0);
      const role = await observer.raw("SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'pg_monitor'");
      expect(Number(role.rows[0]?.["n"])).toBe(1);
      await subject.close();
    } finally {
      await subject.close().catch(() => undefined);
    }
  });
});
