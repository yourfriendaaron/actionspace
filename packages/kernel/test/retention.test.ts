/**
 * The tick's retention deletes, over a recording client: each names only the
 * kernel's own tables and dates its cutoff from the instant the tick passes.
 */

import { DEFAULT_PRUNE_BATCH_SIZE } from "@yourfriendaaron/runtime-pg";
import { describe, expect, it } from "vitest";
import type { SqlClient } from "../src/db-client.js";
import { createTokenRetention } from "../src/db/identity/token-retention.js";
import { createBudgetSpendReportRetention } from "../src/db/runtime/budget-spend-report-retention.js";
import { createBudgetSpendRetention } from "../src/db/runtime/budget-spend-retention.js";
import { createIdempotencyRetention } from "../src/db/runtime/idempotency-retention.js";

const AT = new Date("2026-09-26T12:00:00.000Z");

function recorder(n = 0): { client: SqlClient; calls: { text: string; values: readonly unknown[] }[] } {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  return {
    calls,
    client: {
      query: async (text, values = []) => {
        calls.push({ text, values });
        return { rows: [{ n }] };
      },
    },
  };
}

function tablesIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\bkernel\.[a-z_]+/g)].map((match) => match[0]))].sort();
}

describe("idempotency retention (API-13)", () => {
  it("prunes kernel.idempotency_key 24 hours behind the tick", async () => {
    const { client, calls } = recorder();
    expect(await createIdempotencyRetention(client)(AT)).toBe(0);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(tablesIn(call.text)).toEqual(["kernel.idempotency_key"]);
      expect(call.values[0]).toEqual(new Date("2026-09-25T12:00:00.000Z"));
    }
  });
});

describe("budget spend retention (CAP-18)", () => {
  it("prunes both ledger tables before the date twelve months back", async () => {
    const { client, calls } = recorder(3);
    expect(await createBudgetSpendRetention(client)(AT)).toBe(3);
    expect(calls).toHaveLength(1);
    expect(tablesIn(calls[0]!.text)).toEqual(["kernel.budget_spend", "kernel.budget_spend_micro"]);
    expect(calls[0]!.values).toEqual(["2025-09-26"]);
  });

  it("prunes the cross-app spend record on the same window", async () => {
    const calls: { text: string; values: readonly unknown[] }[] = [];
    const client: SqlClient = {
      query: async (text, values = []) => {
        calls.push({ text, values });
        return { rows: [{ n: 2 }] };
      },
    };
    expect(await createBudgetSpendReportRetention(client)(AT)).toBe(2);
    expect(tablesIn(calls[0]!.text)).toEqual(["kernel.budget_spend_report"]);
    expect(calls[0]!.values).toEqual(["2025-09-26", DEFAULT_PRUNE_BATCH_SIZE]);
  });

  it("clamps a leap day's cutoff to the target month's last day", async () => {
    const { client, calls } = recorder(0);
    expect(await createBudgetSpendReportRetention(client)(new Date("2028-02-29T12:00:00.000Z"))).toBe(0);
    expect(calls[0]!.values[0]).toBe("2027-02-28");
  });
});

describe("token retention (JWT-16)", () => {
  it("prunes whole expired families one bounded batch at a time", async () => {
    const calls: { text: string; values: readonly unknown[] }[] = [];
    const batches = [DEFAULT_PRUNE_BATCH_SIZE, 5];
    const client: SqlClient = {
      query: async (text, values = []) => {
        calls.push({ text, values });
        if (text.includes("WITH gone")) return { rows: [{ n: batches.shift() ?? 0 }] };
        return { rows: [{}, {}] };
      },
    };
    expect(await createTokenRetention(client)(AT)).toEqual({
      refreshTokens: DEFAULT_PRUNE_BATCH_SIZE + 5,
      refreshFamilyRevocations: 2,
      authorizationCodes: 2,
      displayRefreshTokens: 0,
      displayRefreshFamilyRevocations: 2,
      displayCodes: 0,
      identityAssertionIds: 2,
    });

    // Catches: spent assertion ids kept forever, or deleted before the assertion
    // expired plus one more skew, which a replica with a trailing clock still accepts.
    const spent = calls.find((call) => tablesIn(call.text).includes("kernel.identity_assertion_jti"));
    expect(spent?.text).toContain("expires_at < $1::timestamptz - make_interval(secs => $2::int)");
    expect(spent?.values).toEqual([AT, 60]);

    const prune = calls.filter(
      (call) => call.text.includes("WITH gone") && tablesIn(call.text).includes("kernel.refresh_token"),
    );
    expect(prune).toHaveLength(2);
    for (const call of prune) {
      expect(tablesIn(call.text)).toEqual(["kernel.refresh_token"]);
      expect(call.values[0]).toEqual(new Date("2026-06-28T12:00:00.000Z"));
      // The expires_at bound is what drives the index's range, on the
      // candidate read and again on the delete; the batch orders by it.
      expect(call.text).toContain("c.expires_at < $1::timestamptz");
      expect(call.text).toContain("t.expires_at < $1::timestamptz");
      expect(call.text).toContain("ORDER BY c.expires_at");
    }
    expect(prune[0]!.values[1]).toBe(DEFAULT_PRUNE_BATCH_SIZE);
  });

  it("prunes display codes a day behind and display families on the person window", async () => {
    const calls: { text: string; values: readonly unknown[] }[] = [];
    const client: SqlClient = {
      query: async (text, values = []) => {
        calls.push({ text, values });
        return text.includes("WITH gone") ? { rows: [{ n: 0 }] } : { rows: [{}] };
      },
    };
    expect(await createTokenRetention(client)(AT)).toMatchObject({
      displayRefreshTokens: 0,
      displayRefreshFamilyRevocations: 1,
      displayCodes: 0,
    });

    const displayCodePrune = calls.find(
      (call) => call.text.includes("WITH gone") && tablesIn(call.text).includes("kernel.display_code"),
    );
    expect(displayCodePrune?.values[0]).toEqual(new Date("2026-09-25T12:00:00.000Z"));
    expect(displayCodePrune?.text).toContain("COALESCE(d.consumed_at, d.expires_at)");

    const displayRefreshPrune = calls.find(
      (call) =>
        call.text.includes("WITH gone") &&
        tablesIn(call.text).includes("kernel.display_refresh_token"),
    );
    expect(displayRefreshPrune?.values[0]).toEqual(new Date("2026-06-28T12:00:00.000Z"));
    expect(displayRefreshPrune?.text).toContain("ORDER BY COALESCE(c.revoked_at, c.expires_at)");
    expect(displayRefreshPrune?.text).toContain("member.revoked_at IS NULL");

    const displayRevocationPrune = calls.find((call) =>
      tablesIn(call.text).includes("kernel.display_refresh_family_revocation"),
    );
    expect(displayRevocationPrune?.values).toEqual([new Date("2026-06-28T12:00:00.000Z")]);
    expect(tablesIn(displayRevocationPrune?.text ?? "")).toEqual([
      "kernel.display_refresh_family_revocation",
      "kernel.display_refresh_token",
    ]);
  });
});
