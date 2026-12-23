/**
 * The role split against a live app (`DATA-05`): its statements commit
 * together, and the locks it needs never hold up the app for the whole run.
 * Each wait is for a state the server reports, never for time.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, applyRoleSplit } from "../../src/index.js";
import { createIsolatedDatabase } from "../../src/test-support/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";
import { runRoles } from "./run-roles.js";

const { RUNTIME, OWNER } = runRoles({ RUNTIME: "rolesplit_tx_runtime", OWNER: "rolesplit_tx_owner" }).roles;

const SPLIT = `CREATE ROLE ${OWNER} NOLOGIN;
CREATE ROLE ${RUNTIME} NOLOGIN;
ALTER TABLE split.one OWNER TO ${OWNER};
ALTER TABLE split.two OWNER TO ${OWNER};
GRANT USAGE ON SCHEMA split TO ${RUNTIME};
GRANT SELECT ON split.two TO ${RUNTIME};
GRANT SELECT, INSERT ON split.one TO ${RUNTIME};
REVOKE UPDATE ON split.one FROM ${RUNTIME};
GRANT UPDATE (value) ON split.one TO ${RUNTIME};`;

/** A split that needs its exclusive locks on every run, `one` before `two`. */
const POLICY_SPLIT = `${SPLIT}
DROP POLICY IF EXISTS everyone ON split.one;
CREATE POLICY everyone ON split.one USING (true);
DROP POLICY IF EXISTS everyone ON split.two;
CREATE POLICY everyone ON split.two USING (true);`;

type Session = Awaited<ReturnType<IsolatedDatabase["connect"]>>;

const made: string[] = [];
const open: IsolatedDatabase[] = [];

afterEach(async () => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const db of open.splice(0)) await db.close();
});

afterAll(async () => {
  const last = await createIsolatedDatabase(liveDbConfig, { prefix: "rolesplit_tx" });
  await last.close({ dropRoles: [RUNTIME, OWNER] });
});

function splitDir(sql: string): string {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-role-split-tx-"));
  made.push(dir);
  writeFileSync(join(dir, "role-split.sql"), sql);
  return dir;
}

async function withSession<T>(db: IsolatedDatabase, use: (session: Session) => Promise<T>): Promise<T> {
  const session = await db.connect();
  try {
    return await use(session);
  } finally {
    await session.release();
  }
}

async function splitDb(): Promise<IsolatedDatabase> {
  const db = await createIsolatedDatabase(liveDbConfig, { prefix: "rolesplit_tx", maxConnections: 6 });
  open.push(db);
  await db.raw("CREATE SCHEMA split");
  await db.raw("CREATE TABLE split.one (id int PRIMARY KEY, value int)");
  await db.raw("CREATE TABLE split.two (id int PRIMARY KEY)");
  await db.raw("INSERT INTO split.one VALUES (1, 0)");
  await withSession(db, (session) => applyRoleSplit(session, splitDir(SPLIT)));
  return db;
}

/** What the app does: one update of the granted column, as the runtime role. */
async function appUpdates(db: IsolatedDatabase): Promise<void> {
  await withSession(db, async (session) => {
    await session.query(`SET ROLE ${RUNTIME}`);
    try {
      await session.query("UPDATE split.one SET value = value + 1 WHERE id = 1");
    } finally {
      await session.query("RESET ROLE");
    }
  });
}

/** Whether a session of this database waits for a lock of this type, asked once. */
async function waits(db: IsolatedDatabase, locktype: string): Promise<boolean> {
  const { rows } = await db.raw(
    `SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
      WHERE d.datname = current_database() AND NOT l.granted AND l.locktype = $1`,
    [locktype],
  );
  return rows.length > 0;
}

const SOON = { timeout: 10_000, interval: 5 };

/** Stops the split before the column grant, after the table-wide revoke, while another session holds advisory lock 7701. */
async function holdAtColumnGrant(db: IsolatedDatabase): Promise<void> {
  await db.raw(`CREATE FUNCTION public.hold_at_column_grant() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT has_column_privilege('${RUNTIME}', 'split.one', 'value', 'UPDATE') THEN
        PERFORM pg_advisory_xact_lock_shared(7701);
      END IF;
    END $$`);
  await db.raw(
    "CREATE EVENT TRIGGER hold_at_column_grant ON ddl_command_start WHEN TAG IN ('GRANT') EXECUTE FUNCTION public.hold_at_column_grant()",
  );
}

describe("a role split re-applied against a live app", () => {
  it("never shows the app a privilege revoked and not yet granted again", async () => {
    const db = await splitDb();
    await holdAtColumnGrant(db);
    await withSession(db, (splitter) =>
      withSession(db, async (holder) => {
        await holder.query("SELECT pg_advisory_lock(7701)");
        const run = applyRoleSplit(splitter, splitDir(SPLIT));
        run.catch(() => undefined);
        try {
          await vi.waitUntil(() => waits(db, "advisory"), SOON);
          await appUpdates(db);
        } finally {
          await holder.query("SELECT pg_advisory_unlock(7701)");
          await run.catch(() => undefined);
        }
        await run;
      }),
    );
    await appUpdates(db);
  });

  it("leaves every grant as it stood when it fails partway", async () => {
    const db = await splitDb();
    const failing = `${SPLIT.slice(0, SPLIT.indexOf("GRANT UPDATE"))}GRANT SELECT ON split.missing TO ${RUNTIME};`;
    await withSession(db, async (session) => {
      await expect(applyRoleSplit(session, splitDir(failing))).rejects.toMatchObject({ code: "42P01" });
      // Out of the transaction, with the session's own lock timeout back.
      const { rows } = await session.query("SELECT current_setting('lock_timeout') AS value");
      expect(rows).toEqual([{ value: "0" }]);
    });
    await appUpdates(db);
  });

  it("takes no exclusive lock on a table whose owner stands, so a reader does not hold it up", async () => {
    const db = await splitDb();
    await withSession(db, async (reader) => {
      await reader.query("BEGIN");
      try {
        await reader.query("SELECT * FROM split.one");
        await withSession(db, async (session) => {
          // Only ends a failing run: a split that takes no exclusive lock never waits.
          await session.query("SET lock_timeout = '1s'");
          try {
            await applyMigrations(session, { app: "fixture", dir: splitDir(SPLIT), lockTimeoutMs: 100 });
          } finally {
            await session.query("RESET lock_timeout");
          }
        });
      } finally {
        await reader.query("ROLLBACK");
      }
    });
  });

  it("hands over a table whose owner differs", async () => {
    const db = await splitDb();
    await db.raw("ALTER TABLE split.two OWNER TO CURRENT_USER");
    await withSession(db, (session) => applyRoleSplit(session, splitDir(SPLIT)));
    const { rows } = await db.raw("SELECT tableowner FROM pg_tables WHERE schemaname = 'split' AND tablename = 'two'");
    expect(rows).toEqual([{ tableowner: OWNER }]);
  });

  it("lets go of what it holds while it waits for a lock, so a transaction using both tables finishes", async () => {
    const db = await splitDb();
    await withSession(db, (splitter) =>
      withSession(db, async (app) => {
        await app.query("BEGIN");
        await app.query("SELECT * FROM split.two");
        const run = applyRoleSplit(splitter, splitDir(POLICY_SPLIT));
        run.catch(() => undefined);
        try {
          await vi.waitUntil(() => waits(db, "relation"), SOON);
          // The split holds `one` and waits for `two`: kept, this is a deadlock the server breaks by failing one side.
          await app.query("SELECT * FROM split.one");
        } finally {
          await app.query("ROLLBACK");
          await run.catch(() => undefined);
        }
        await run;
      }),
    );
    const { rows } = await db.raw("SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'split'");
    expect(rows).toEqual([{ n: 2 }]);
  });

  it("fails with the lock's own error when the lock never comes, and changes nothing", async () => {
    const db = await splitDb();
    await withSession(db, async (app) => {
      await app.query("BEGIN");
      try {
        await app.query("SELECT * FROM split.two");
        await withSession(db, async (session) => {
          await session.query("SET lock_timeout = '1s'");
          try {
            await expect(
              applyMigrations(session, { app: "fixture", dir: splitDir(POLICY_SPLIT), lockTimeoutMs: 20 }),
            ).rejects.toMatchObject({ code: "55P03" });
          } finally {
            await session.query("RESET lock_timeout");
          }
        });
        const { rows } = await db.raw("SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'split'");
        expect(rows).toEqual([{ n: 0 }]);
      } finally {
        await app.query("ROLLBACK");
      }
    });
  });
});
