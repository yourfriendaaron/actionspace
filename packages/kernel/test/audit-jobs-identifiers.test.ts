import { describe, expect, it } from "vitest";

import { provisionPartitions } from "../src/db/audit/jobs.js";
import type { SqlClient } from "../src/db-client.js";

function stub(partitions: Array<{ name: string; owner: string }> = []) {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      return { rows: sql.includes("pg_inherits") ? partitions : [] };
    },
  } as unknown as SqlClient;
  return { client, statements };
}

const opts = { now: "2026-09-15T00:00:00Z", ahead_months: 1 };

describe("provisionPartitions identifiers", () => {
  it.each([
    ["longer than 63 characters", "a".repeat(64)],
    ["an uppercase letter", "Kernel_audit_operator"],
    ["a quote", 'kernel"audit'],
  ])("refuses an owner with %s before issuing a statement", async (_label, owner) => {
    const { client, statements } = stub();
    await expect(provisionPartitions(client, { ...opts, owner })).rejects.toThrow(
      /not a lowercase identifier/,
    );
    expect(statements).toEqual([]);
  });

  it("does not re-own a partition whose catalogue name is not a lowercase identifier", async () => {
    const { client, statements } = stub([
      { name: 'audit_log_2026_08"; DROP TABLE kernel.audit_log; --', owner: "someone" },
      { name: "Audit_Log_2026_08", owner: "someone" },
    ]);
    await provisionPartitions(client, opts);
    expect(statements.filter((s) => s.includes("OWNER TO") && s.includes("DROP"))).toEqual([]);
    expect(statements.some((s) => s.includes("Audit_Log"))).toBe(false);
  });

  it("names only kernel.audit_log_YYYY_MM tables with a valid owner", async () => {
    const { client, statements } = stub([{ name: "audit_log_2026_08", owner: "someone" }]);
    await provisionPartitions(client, opts);
    const ddl = statements.filter((s) => /^(CREATE|ALTER) TABLE/.test(s));
    expect(ddl.length).toBeGreaterThan(0);
    for (const sql of ddl) {
      const names = [...sql.matchAll(/kernel\.[A-Za-z0-9_]+/g)].map((m) => m[0]);
      for (const name of names) {
        expect(name).toMatch(/^kernel\.(audit_log|audit_log_\d{4}_\d{2})$/);
      }
    }
    expect(ddl.some((s) => s.includes("kernel.audit_log_2026_08 OWNER TO kernel_audit_operator"))).toBe(
      true,
    );
  });
});
