/**
 * The audit outbox reader's entry checks, with no server: what `pending`
 * refuses before it takes a client or sends a statement, and what it binds
 * when it reads. The drain against a real PostgreSQL server is the live tier.
 */
import { captureLogger } from "@yourfriendaaron/capability/testing";
import { describe, expect, it } from "vitest";
import { createPgAuditOutboxReader, drainAuditOutboxToKernel } from "../src/index.js";

function makeReader(): { reader: ReturnType<typeof createPgAuditOutboxReader>; sent: { text: string; values?: readonly unknown[] }[]; clients: () => number } {
  const sent: { text: string; values?: readonly unknown[] }[] = [];
  let taken = 0;
  const made = createPgAuditOutboxReader({
    client: async () => {
      taken += 1;
      return {
        query: async (text: string, values?: readonly unknown[]) => {
          sent.push(values === undefined ? { text } : { text, values });
          return { rows: [] };
        },
      };
    },
    table: "audit.audit_outbox",
  });
  return { reader: made, sent, clients: () => taken };
}

describe("the audit outbox reader's delivered prune", () => {
  it("refuses a negative or non-finite window before it takes a client", async () => {
    const { reader, sent, clients } = makeReader();
    for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(reader.pruneDelivered(seconds)).rejects.toThrow(/olderThanSeconds/);
    }
    expect(clients()).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe("the audit outbox reader's pending read", () => {
  it("refuses a limit that is not a positive integer before it takes a client", async () => {
    const { reader, sent, clients } = makeReader();
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(reader.pending(limit)).rejects.toThrow(
        `runtime-pg: the audit outbox's pending limit "${String(limit)}" is not a positive integer.`,
      );
    }
    expect(clients()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("binds the limit it accepted, oldest first", async () => {
    const { reader, sent } = makeReader();
    await reader.pending(5);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.values).toEqual([5]);
    expect(sent[0]?.text).toContain("ORDER BY staged_at, id LIMIT $1::int");
  });
});

describe("drainAuditOutboxToKernel", () => {
  /** A run over a client whose pending read fails, and a kernel that counts its calls. */
  const run = async (deliveredRetentionSeconds: number) => {
    const seen = { taken: 0, sent: [] as string[], posts: 0 };
    const outcome = drainAuditOutboxToKernel({
      client: async () => {
        seen.taken += 1;
        return {
          query: async (text: string) => {
            seen.sent.push(text);
            throw new Error("connection reset");
          },
        };
      },
      kernelIssuer: "https://kernel.example.test",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      deliveredRetentionSeconds,
      fetch: (async () => {
        seen.posts += 1;
        return new Response(null, { status: 201 });
      }) as typeof globalThis.fetch,
    });
    return { seen, error: await outcome.then(() => undefined, (err: unknown) => err) };
  };

  it("refuses a negative or non-finite retention before it takes a client or calls the kernel", async () => {
    for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { seen, error } = await run(seconds);
      expect(String(error)).toContain("deliveredRetentionSeconds");
      expect(seen).toEqual({ taken: 0, sent: [], posts: 0 });
    }
  });

  it("rethrows a drain that fails and prunes nothing", async () => {
    const { seen, error } = await run(60);
    expect(String(error)).toContain("connection reset");
    expect(seen.sent.some((text) => text.includes("DELETE FROM"))).toBe(false);
  });
});

describe("the audit outbox reader's delivered mark", () => {
  it("leaves a quarantined row alone", async () => {
    const { reader, sent } = makeReader();
    await reader.markDelivered("aud_1");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("delivered_at IS NULL AND quarantined_at IS NULL");
  });
});
