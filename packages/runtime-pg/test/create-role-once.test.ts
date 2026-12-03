/**
 * `createRoleOnce` takes a role another live test file created first as
 * standing, whether it found the role there (`42710`) or both inserted it at
 * the same moment (`23505` on `pg_authid_rolname_index`), and throws anything
 * else.
 */

import { describe, expect, it } from "vitest";
import { createRoleOnce } from "../src/test-support/index.js";

const failing = (code: string, message: string) => ({
  statements: [] as string[],
  async raw(text: string): Promise<unknown> {
    this.statements.push(text);
    throw Object.assign(new Error(message), { code });
  },
});

describe("createRoleOnce", () => {
  it("runs the statement", async () => {
    const statements: string[] = [];
    await createRoleOnce({ raw: async (text) => statements.push(text) }, "CREATE ROLE live_owner NOLOGIN");
    expect(statements).toEqual(["CREATE ROLE live_owner NOLOGIN"]);
  });

  it("takes the role as standing when another session created it first, or at the same moment", async () => {
    await expect(createRoleOnce(failing("42710", 'role "live_owner" already exists'), "CREATE ROLE live_owner NOLOGIN")).resolves.toBeUndefined();
    const raced = failing("23505", 'duplicate key value violates unique constraint "pg_authid_rolname_index"');
    await expect(createRoleOnce(raced, "CREATE ROLE live_owner NOLOGIN")).resolves.toBeUndefined();
  });

  it("throws any other failure", async () => {
    await expect(createRoleOnce(failing("42501", "permission denied to create role"), "CREATE ROLE live_owner NOLOGIN")).rejects.toThrow(
      "permission denied to create role",
    );
  });
});
