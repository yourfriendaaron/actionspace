/**
 * The ledger's statements over a recording connection, with no server: the
 * exact micro-unit row and the whole-minor-unit row a release before migration
 * 0004 reads, written in one statement, and the principal-wide read's binds
 * (`CAP-18`, `DATA-07`). The arithmetic itself runs on a real server in the
 * live tier.
 */
import { describe, expect, it } from "vitest";
import { RUNTIME_PG_TABLES, createPgBudgetLedger } from "../src/index.js";
import type { Queryable } from "../src/index.js";

const DAY = "2026-05-08";

type Sent = { text: string; values?: readonly unknown[] };

/** Every statement the ledger sends, answering the read with `total` micro-units. */
function recorder(total = "0"): { client: Queryable; sent: Sent[] } {
  const sent: Sent[] = [];
  const client: Queryable = {
    query: async (text, values) => {
      sent.push(values === undefined ? { text } : { text, values });
      return { rows: text.includes("AS total") ? [{ total }] : [] };
    },
  };
  return { client, sent };
}

function ledger(client: Queryable) {
  return createPgBudgetLedger({
    client: async () => client,
    handleOf: () => client,
    tables: RUNTIME_PG_TABLES,
    now: () => new Date(`${DAY}T18:54:00.000Z`),
  });
}

/** The SQL with its whitespace flattened, so an assertion reads the statement and not its indentation. */
function flattened(sent: Sent): string {
  return sent.text.replace(/\s+/g, " ").trim();
}

/** The one statement `record` sends; a second round trip would split the two rows across commits. */
function sole(sent: readonly Sent[]): Sent {
  const [statement] = sent;
  if (statement === undefined || sent.length !== 1) throw new Error(`expected one statement, got ${sent.length}`);
  return statement;
}

describe("CAP-18, record writes both ledgers in one statement", () => {
  it("writes the exact micro-unit row and the whole-minor-unit row of the same tuple", async () => {
    const { client, sent } = recorder();
    await ledger(client).record({
      capability: "draft_reply",
      principalSub: "usr_a",
      spend: { currency: "USD", amount: "2.5" },
    });

    const statement = flattened(sole(sent));
    expect(statement).toContain("INSERT INTO runtime.budget_spend_micro AS spent");
    expect(statement).toContain("INSERT INTO runtime.budget_spend AS whole");
    // The exact row is keyed on the owner bucket; the row a previous release reads has no bucket.
    expect(statement).toContain("ON CONFLICT (capability, principal_sub, bucket, window_day, currency)");
    expect(statement).toContain("ON CONFLICT (capability, principal_sub, window_day, currency)");
    // A spend with no bucket is filed under the principal's own, and the day is the injected clock's.
    // A spend booked with no owner leaves the owner columns unset: the whole amount is unallocated.
    expect(sole(sent).values).toEqual(["draft_reply", "usr_a", "usr_a", DAY, "USD", "2500000", null, null]);
  });

  it("rounds the whole-minor-unit row up from every bucket of the tuple, never down", async () => {
    const { client, sent } = recorder();
    await ledger(client).record({
      capability: "draft_reply",
      principalSub: "usr_a",
      bucket: "svc_desk|usr_alice",
      spend: { currency: "USD", amount: "0.004" },
    });

    const statement = flattened(sole(sent));
    expect(statement).toContain(
      "SELECT COALESCE(SUM(amount), 0)::bigint AS micro FROM runtime.budget_spend_micro WHERE capability = $1 AND principal_sub = $2 AND window_day = $4::date AND currency = $5",
    );
    // Both the ceiling and the ceiling before this report are rounded up, so the rounded
    // difference never falls below the spend it stands for.
    expect(statement).toContain("CEIL(((SELECT micro FROM tuple_before) + $6::bigint)::numeric / 1000000)::bigint");
    expect(statement).toContain("CEIL((SELECT micro FROM tuple_before)::numeric / 1000000)::bigint");
    expect(statement).not.toMatch(/\b(?:FLOOR|ROUND)\(/);
  });
});

describe("CAP-18, hasRoom's principal-wide key", () => {
  it("passes no capability and no bucket", async () => {
    const { client, sent } = recorder("0");
    await ledger(client).hasRoom({
      key: { principal_wide: true },
      principalSub: "usr_a",
      cap: { currency: "USD", per_principal_per_day: 1 },
    });

    expect(sole(sent).values).toEqual(["usr_a", DAY, "USD", null, null]);
  });
});
