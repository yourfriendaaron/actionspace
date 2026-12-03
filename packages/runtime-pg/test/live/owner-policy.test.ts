/**
 * `DATA-21`'s stock owner policy on a real server: a table rendered under
 * `renderOwnerPolicy`, read and written by a domain's runtime role through a
 * unit whose principal `createPgVisibilitySession` set. The owner form's
 * second check behind the pipeline's (`AUTHZ-10`).
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { UnitOfWork } from "@yourfriendaaron/capability";
import {
  assertIdentifier,
  createPgDomainHandles,
  createPgVisibilitySession,
  pgHandleOf,
  renderOwnerPolicy,
  splitOnBreakpoints,
} from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER } from "./support.js";

const ROLE = `owner_policy_notes_${randomBytes(4).toString("hex")}`;
const DDL = [
  "CREATE SCHEMA notes",
  "CREATE TABLE notes.notes (id text PRIMARY KEY, owner_sub text NOT NULL, body text NOT NULL)",
  "CREATE INDEX idx_notes_owner_sub ON notes.notes (owner_sub)",
  // The rendered statements, one per migration statement.
  ...splitOnBreakpoints(renderOwnerPolicy({ table: "notes.notes", column: "owner_sub" })),
  "INSERT INTO notes.notes VALUES ('note_1', 'usr_alice', 'a'), ('note_2', 'usr_bob', 'b'), ('note_3', 'usr_alice', 'c')",
];

let db: IsolatedDatabase;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(2, DDL);
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  const role = assertIdentifier(ROLE, "role");
  await db.raw(`CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT USAGE ON SCHEMA notes TO ${role}`);
  await db.raw(`GRANT SELECT, INSERT, UPDATE ON notes.notes TO ${role}`);
});

afterAll(async () => {
  await db?.close({ dropRoles: rolesMade ? [ROLE] : [] });
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({ connect: () => db.connect(), roleFor: () => ROLE });
const session = createPgVisibilitySession({ handleOf: pgHandleOf });

async function as<T>(who: { sub: string; bypass?: boolean }, work: (unit: UnitOfWork) => Promise<T>): Promise<T> {
  const unit = await handles.begin({ domain: "notes", read_only: false });
  try {
    await session.begin({ effectiveSub: who.sub, bypass: who.bypass === true, unit });
    return await work(unit);
  } finally {
    await unit.rollback();
  }
}

/** Every row the role reads, or the one named: no owner filter of its own. */
const ids = async (unit: UnitOfWork, id?: string): Promise<string[]> => {
  const found =
    id === undefined
      ? await pgHandleOf(unit).query("SELECT id FROM notes.notes ORDER BY id")
      : await pgHandleOf(unit).query("SELECT id FROM notes.notes WHERE id = $1", [id]);
  return found.rows.map((row) => String(row["id"]));
};

describe("the stock owner policy (DATA-21)", () => {
  it("the stock owner policy hides another owner's rows from the runtime role", async (ctx) => {
    needsRoles(ctx);
    // A statement that forgot its own owner filter still reads the caller's rows alone.
    expect(await as({ sub: "usr_alice" }, (unit) => ids(unit))).toEqual(["note_1", "note_3"]);
    expect(await as({ sub: "usr_bob" }, (unit) => ids(unit))).toEqual(["note_2"]);
    expect(await as({ sub: "usr_bob" }, (unit) => ids(unit, "note_1"))).toEqual([]);
    // No principal set reads nothing; the bypass holder reads every row.
    expect(await as({ sub: "" }, (unit) => ids(unit))).toEqual([]);
    expect(await as({ sub: "svc_admin", bypass: true }, (unit) => ids(unit))).toEqual(["note_1", "note_2", "note_3"]);
  });

  it("refuses a row written or moved to another owner", async (ctx) => {
    needsRoles(ctx);
    await expect(
      as({ sub: "usr_alice" }, (unit) => pgHandleOf(unit).query("INSERT INTO notes.notes VALUES ('note_4', 'usr_bob', 'x')")),
    ).rejects.toThrow(/row-level security/);
    await expect(
      as({ sub: "usr_alice" }, (unit) => pgHandleOf(unit).query("UPDATE notes.notes SET owner_sub = 'usr_bob' WHERE id = 'note_1'")),
    ).rejects.toThrow(/row-level security/);
    // Another owner's row is not there to update.
    const moved = await as({ sub: "usr_alice" }, (unit) =>
      pgHandleOf(unit).query("UPDATE notes.notes SET body = 'y' WHERE id = 'note_2' RETURNING id"),
    );
    expect(moved.rows).toEqual([]);
  });
});
