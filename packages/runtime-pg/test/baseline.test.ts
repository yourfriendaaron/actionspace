/**
 * The per-object comparison a baseline is adopted against, with no server:
 * each difference names its object, and objects on tables outside the
 * package's set are not compared. The live proof is `live/baseline.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { assertSchemaObjects, compareSchemaObjects } from "../src/index.js";
import type { SchemaObjects } from "../src/index.js";

const OWNED: SchemaObjects = {
  schema: "kernel",
  tables: [
    {
      name: "account",
      partitionKey: null,
      columns: [
        { name: "id", type: "text", nullable: false, default: null, identity: null, generated: null, collation: null },
        { name: "status", type: "text", nullable: false, default: "'active'::text", identity: null, generated: null, collation: null },
      ],
    },
  ],
  indexes: [{ table: "account", name: "account_pkey", definition: "CREATE UNIQUE INDEX account_pkey ON kernel.account USING btree (id)" }],
  constraints: [{ table: "account", name: "account_pkey", definition: "PRIMARY KEY (id)" }],
};

function live(change: (objects: { -readonly [K in keyof SchemaObjects]: SchemaObjects[K] }) => void): SchemaObjects {
  const copy = structuredClone(OWNED) as { -readonly [K in keyof SchemaObjects]: SchemaObjects[K] };
  change(copy);
  return copy;
}

describe("compareSchemaObjects", () => {
  it("finds nothing when every owned object matches, and ignores objects on tables outside the set", () => {
    const found = live((objects) => {
      objects.indexes = [...objects.indexes, { table: "desk_invite", name: "desk_invite_pkey", definition: "x" }];
      objects.constraints = [...objects.constraints, { table: "desk_invite", name: "desk_invite_fk", definition: "y" }];
    });
    expect(compareSchemaObjects(OWNED, found)).toEqual([]);
  });

  it("names a missing table, column, index and constraint", () => {
    expect(compareSchemaObjects(OWNED, live((objects) => void (objects.tables = [])))).toEqual(["table kernel.account is missing"]);
    const found = live((objects) => {
      objects.tables = [{ ...objects.tables[0]!, columns: objects.tables[0]!.columns.slice(0, 1) }];
      objects.indexes = [];
      objects.constraints = [];
    });
    expect(compareSchemaObjects(OWNED, found)).toEqual([
      "column kernel.account.status is missing",
      "index account_pkey on kernel.account is missing",
      "constraint account_pkey on kernel.account is missing",
    ]);
  });

  it("names a column whose type, nullability or default differs, an extra column, and a column order", () => {
    const found = live((objects) => {
      const [id, status] = objects.tables[0]!.columns;
      objects.tables = [
        {
          ...objects.tables[0]!,
          columns: [{ ...status!, default: "'open'::text" }, id!, { name: "extra", type: "integer", nullable: true, default: null, identity: null, generated: null, collation: null }],
        },
      ];
    });
    expect(compareSchemaObjects(OWNED, found)).toEqual([
      "column kernel.account.status is text NOT NULL DEFAULT 'open'::text, expected text NOT NULL DEFAULT 'active'::text",
      "column kernel.account.extra is not in the baseline",
      "table kernel.account has its columns in the order status, id, expected id, status",
    ]);
  });

  it("names an index or constraint that differs, or that stands on an owned table without being in the baseline", () => {
    const found = live((objects) => {
      objects.indexes = [
        { ...objects.indexes[0]!, definition: "CREATE INDEX account_pkey ON kernel.account USING btree (id)" },
        { table: "account", name: "account_status", definition: "CREATE INDEX account_status ON kernel.account USING btree (status)" },
      ];
      objects.constraints = [{ ...objects.constraints[0]!, definition: "PRIMARY KEY (id, status)" }];
    });
    expect(compareSchemaObjects(OWNED, found)).toEqual([
      'index account_pkey on kernel.account is "CREATE INDEX account_pkey ON kernel.account USING btree (id)", expected "CREATE UNIQUE INDEX account_pkey ON kernel.account USING btree (id)"',
      "index account_status on kernel.account is not in the baseline",
      'constraint account_pkey on kernel.account is "PRIMARY KEY (id, status)", expected "PRIMARY KEY (id)"',
    ]);
  });
});

describe("a column's identity, generation and collation", () => {
  const drifted = (column: Partial<SchemaObjects["tables"][number]["columns"][number]>) =>
    live((objects) => {
      const [id, status] = objects.tables[0]!.columns;
      objects.tables = [{ ...objects.tables[0]!, columns: [{ ...id!, ...column }, status!] }];
    });

  it("names each as a difference", () => {
    expect(compareSchemaObjects(OWNED, drifted({ type: "bigint", identity: "always" }))[0]).toBe(
      "column kernel.account.id is bigint NOT NULL GENERATED ALWAYS AS IDENTITY, expected text NOT NULL",
    );
    expect(compareSchemaObjects(OWNED, drifted({ identity: "by_default" }))).toEqual([
      "column kernel.account.id is text NOT NULL GENERATED BY DEFAULT AS IDENTITY, expected text NOT NULL",
    ]);
    expect(compareSchemaObjects(OWNED, drifted({ generated: "stored", default: "lower(status)" }))).toEqual([
      "column kernel.account.id is text NOT NULL GENERATED ALWAYS AS (lower(status)) STORED, expected text NOT NULL",
    ]);
    expect(compareSchemaObjects(OWNED, drifted({ collation: "C" }))).toEqual([
      "column kernel.account.id is text COLLATE C NOT NULL, expected text NOT NULL",
    ]);
  });
});

describe("assertSchemaObjects", () => {
  it("refuses a description naming an index on a table it does not list, or no table", () => {
    expect(() => assertSchemaObjects(live((objects) => void (objects.indexes = [{ table: "other", name: "i", definition: "" }])))).toThrow(
      /"i" on table "other"/,
    );
    expect(() => assertSchemaObjects(live((objects) => void (objects.tables = [])))).toThrow(/no table/);
    expect(() => assertSchemaObjects(live((objects) => void (objects.schema = "Kernel")))).toThrow(/lowercase identifier/);
  });
});
