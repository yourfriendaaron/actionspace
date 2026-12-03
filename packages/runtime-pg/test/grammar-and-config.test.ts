/** Server-free checks: rate-limit grammar (`CAP-17`), identifier allowlist (`SEC-06`), config refusals. */
import { describe, expect, it } from "vitest";
import type { RateLimit } from "@yourfriendaaron/capability";
import {
  assertRateLimitGrammar,
  assertIdentifier,
  assertTableName,
  createPgAuditOutbox,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgRateLimiter,
  createPgVisibilitySession,
  parseLimit,
  pruneBudgetSpend,
  RUNTIME_PG_TABLES,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";

const unreachable = async (): Promise<Queryable> => {
  throw new Error("no database should be reached");
};
const base = {
  client: unreachable,
  handleOf: (): Queryable => ({ query: () => Promise.reject(new Error("no database should be reached")) }),
  tables: RUNTIME_PG_TABLES,
};

describe("CAP-17, the descriptor's limit string parses or throws", () => {
  it("reads the four units, as a one-element tier list", () => {
    expect(parseLimit("3/minute")).toEqual([{ limit: 3, window_seconds: 60 }]);
    expect(parseLimit("1000/hour")).toEqual([{ limit: 1000, window_seconds: 3600 }]);
    expect(parseLimit("5/second")).toEqual([{ limit: 5, window_seconds: 1 }]);
    expect(parseLimit("10/day")).toEqual([{ limit: 10, window_seconds: 86400 }]);
  });

  it("reads the rolling multi-tier grammar, trimming each segment", () => {
    expect(parseLimit("  10/minute ,100/hour,  400/day  ")).toEqual([
      { limit: 10, window_seconds: 60 },
      { limit: 100, window_seconds: 3600 },
      { limit: 400, window_seconds: 86400 },
    ]);
  });

  it("refuses a form it does not know rather than allowing everything", () => {
    for (const bad of [
      "30",
      "3/fortnight",
      "three/minute",
      "0/minute",
      "-1/minute",
      "10/minute, 20/minute",
      "10/minute,",
      "",
      "10/minute, 20/hour, 30/day, 40/second",
    ]) {
      expect(() => parseLimit(bad), bad).toThrow();
    }
  });
});

describe("CAP-17, the boot-time grammar check the composition roots run", () => {
  const good: { name: string; rate_limit?: RateLimit }[] = [
    { name: "erase_user_data", rate_limit: { per_principal: "3/minute" } },
    { name: "request_send", rate_limit: { per_principal: "10/minute, 100/hour, 400/day" } },
    // An opt-out is `checkAttestations`' subject, not the grammar's.
    { name: "transmit_pending_send", rate_limit: { none: true, reason: "the queue bounds it", reattest_by: "2027-01-01" } },
    { name: "get_message" },
  ];

  it("accepts every well-formed declaration, and skips the ones with no string", () => {
    expect(() => assertRateLimitGrammar(good)).not.toThrow();
  });

  it("refuses a malformed declaration at boot, naming the capability and the string", () => {
    // Caught at boot, or every invocation would fail at the pipeline's `guard` step.
    expect(() =>
      assertRateLimitGrammar([
        { name: "request_send", rate_limit: { per_principal: "10/min, 100/hour" } },
      ]),
    ).toThrow(/request_send/);

    expect(() =>
      assertRateLimitGrammar([
        { name: "erase_user_data", rate_limit: { per_principal: "10/minute, 20/minute" } },
      ]),
    ).toThrow(/erase_user_data/);
  });

  it("reads a search's typing-ahead rate by the same grammar, and names it", () => {
    const search = (per_principal: string) => [{ name: "search_records", rate_limit: { per_principal: "30/minute" }, search: { typing_ahead: { rate_limit: { per_principal } } } }];
    expect(() => assertRateLimitGrammar(search("600/minute"))).not.toThrow();
    expect(() => assertRateLimitGrammar([{ name: "search_records", search: {} }])).not.toThrow();
    expect(() => assertRateLimitGrammar(search("600 a minute"))).toThrow(/search_records.*search\.typing_ahead\.rate_limit\.per_principal "600 a minute"/);
  });

  it("does not stop at the first capability: it reads every one and throws on the bad one", () => {
    // The throw names the malformed entry whatever its position.
    const malformed: { name: string; rate_limit?: RateLimit }[] = [
      ...good.slice(0, 1),
      { name: "correct_message_tier", rate_limit: { per_principal: "3/day, 3/day" } },
    ];
    expect(() => assertRateLimitGrammar(malformed)).toThrow(/correct_message_tier/);
  });
});


describe("ARCH-06, an interpolated name is one validated identifier", () => {
  it("accepts a lowercase name", () => {
    expect(assertIdentifier("app_rw")).toBe("app_rw");
    expect(assertIdentifier("a".repeat(63))).toBe("a".repeat(63));
  });

  it("refuses anything else", () => {
    for (const bad of ["App", "runtime.key", 'app"', "app rw", "app;", "", "a".repeat(64)]) {
      expect(() => assertIdentifier(bad, "role"), bad).toThrow(/role .* is not a lowercase identifier/);
    }
  });
});

describe("SEC-06, table names from configuration are identifiers", () => {
  it("accepts a schema-qualified lowercase name", () => {
    expect(assertTableName("runtime.idempotency_key")).toBe("runtime.idempotency_key");
  });

  it("refuses anything else", () => {
    for (const bad of [
      "idempotency_key",
      "runtime.idempotency_key; DROP TABLE x",
      'runtime."Key"',
      "a.b.c",
      "Runtime.key",
      "runtime.",
      "",
    ]) {
      expect(() => assertTableName(bad), bad).toThrow(/schema-qualified/);
    }
  });

  it("is checked by every store at construction, before any connection", () => {
    const hostile = "runtime.x; DROP SCHEMA runtime";
    const tables = (name: keyof typeof RUNTIME_PG_TABLES) => ({ ...base, tables: { ...RUNTIME_PG_TABLES, [name]: hostile } });
    expect(() => createPgIdempotencyStore(tables("idempotency_key"))).toThrow(/idempotency_key/);
    expect(() => createPgBudgetLedger(tables("budget_spend"))).toThrow(/budget_spend/);
    expect(() =>
      createPgRateLimiter({ ...tables("rate_limit_admit"), connect: () => Promise.reject(new Error("unreached")) }),
    ).toThrow(/rate_limit_admit/);
    expect(() => createPgAuditOutbox({ ...base, table: hostile })).toThrow(/audit outbox/);
  });
});

describe("configuration refusals", () => {
  it("refuses a lease that is not a positive whole number and a retention under API-13's 24 hours", () => {
    expect(() => createPgIdempotencyStore({ ...base, lease_seconds: 0 })).toThrow(/lease_seconds/);
    expect(() => createPgIdempotencyStore({ ...base, lease_seconds: 1.5 })).toThrow(/lease_seconds/);
    expect(() => createPgIdempotencyStore({ ...base, retention_seconds: 3600 })).toThrow(/retention_seconds/);
    expect(() => createPgIdempotencyStore({ ...base, lease_seconds: 300, retention_seconds: 172800 })).not.toThrow();
  });

  it("refuses a negative amount before reaching the ledger (DATA-12)", async () => {
    const ledger = createPgBudgetLedger(base);
    await expect(
      ledger.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: -1 } }),
    ).rejects.toThrow(/minor units/);
    await expect(
      ledger.hasRoom({ key: { principal_wide: true }, principalSub: "usr_a", cap: { currency: "USD", per_principal_per_day: 2.5 } }),
    ).rejects.toThrow(/minor units/);
    await expect(pruneBudgetSpend(base, { retain_days: 0 })).rejects.toThrow(/retain_days/);
  });

  it("refuses a string amount that is not a plain decimal exact to six places, without echoing it (DATA-12)", async () => {
    const ledger = createPgBudgetLedger(base);
    for (const amount of ["0.0000001", "1.", "-1", "+1", "1e3", "", " 1", "1\n", "007", "1,000", "0x10", "NaN", "9223372036854.775808"]) {
      const refused = await ledger
        .record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount } })
        .then(
          () => null,
          (err: unknown) => err,
        );
      expect(refused, JSON.stringify(amount)).toBeInstanceOf(Error);
      // One fixed sentence for every input: the string is arbitrary text and is not quoted back.
      expect((refused as Error).message).toBe(
        "runtime-pg: a reported spend is not a non-negative amount of minor units exact to six decimal places, within a bigint of micro-units (DATA-12).",
      );
    }
  });

  it("rounds a number amount up to a whole micro-unit once its float noise is dropped (CAP-18, DATA-12)", async () => {
    const written: unknown[] = [];
    const db: Queryable = {
      query: async (_sql, values) => {
        written.push(values?.[5]);
        return { rows: [] };
      },
    };
    const capturing = { ...base, client: async () => db };
    const ledger = createPgBudgetLedger(capturing);
    for (const amount of [5 * 0.0003, 0.0015, 1e-7, 0.0000004, 0.0000015, 2]) {
      await ledger.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount } });
    }
    expect(written).toEqual(["1500", "1500", "1", "1", "2", "2000000"]);
  });

  it("passes a decimal string amount on to the database", async () => {
    // `base.client` refuses every connection, so reaching it means the amount was accepted.
    const ledger = createPgBudgetLedger(base);
    await expect(
      ledger.record({ capability: "c", principalSub: "usr_a", spend: { currency: "USD", amount: "9223372036854.775807" } }),
    ).rejects.toThrow(/no database should be reached/);
  });

  it("prunes from the target month's last day, so a month-end now keeps the shorter month it reaches", async () => {
    const cutoffs: unknown[] = [];
    const db: Queryable = {
      query: async (_sql, values) => {
        cutoffs.push(values?.[0]);
        return { rows: [{ n: 0 }] };
      },
    };
    const capturing = { ...base, client: async () => db, now: () => new Date("2026-03-31T12:00:00.000Z") };
    await pruneBudgetSpend(capturing, { retain_months: 1 });
    await pruneBudgetSpend(capturing, { retain_months: 12 });
    expect(cutoffs).toEqual(["2026-02-28", "2025-03-31"]);
  });

  it("refuses a role or setting name that is not an identifier", async () => {
    const handles = createPgDomainHandles({
      connect: () => Promise.reject(new Error("unreached")),
      roleFor: () => "crm_rw; RESET ROLE",
    });
    await expect(handles.begin({ domain: "crm", read_only: false })).rejects.toThrow(/not a lowercase identifier/);
    expect(() => createPgVisibilitySession({ handleOf: base.handleOf, subjectSetting: "x'; --" })).toThrow(
      /custom setting/,
    );
  });

  it("refuses a visibility session with no unit to be local to", async () => {
    const session = createPgVisibilitySession({ handleOf: base.handleOf });
    await expect(session.begin({ effectiveSub: "usr_a", bypass: false })).rejects.toThrow(/unit of work/);
  });
});
