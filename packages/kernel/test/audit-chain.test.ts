/**
 * The audit chain (`AUD-13`) and the kernel's own rows: an in-memory store
 * links each row to the one before it, the verifier names the first row a
 * rewrite breaks, a redelivered id changes nothing (`AUD-01`), and every row
 * the kernel builds for itself passes the write path's validation.
 */

import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { describe, expect, it } from "vitest";
import type { AuditRow } from "../src/db/audit/chain.js";
import { chainHash, GENESIS_PREV_HASH, verifyChain } from "../src/db/audit/chain.js";
import type { AuditStore, InsertOutcome } from "../src/db/audit/write.js";
import { RESOURCE_ID_MAX, validateEnvelope } from "../src/db/audit/write.js";
import {
  appendAuditEntry,
  consentRenewalEnvelope,
  consentSubmissionEnvelope,
  inviteRedemptionEnvelope,
  queryAuditLog,
  sessionEndEnvelope,
  signInRefusalEnvelope,
  withBoundedResourceId,
} from "../src/domain/audit.js";
import { prefixedId } from "../src/id/ulid.js";

const STAMP = "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a";
const TS = "2026-09-15T10:00:00.000Z";

function envelope(overrides: Partial<AuditEnvelope> = {}): AuditEnvelope {
  return {
    id: prefixedId("aud"),
    ts: TS,
    app: "kernel",
    build_stamp: STAMP,
    action: "kernel.grant_role",
    result: "success",
    surface: "rest",
    principal: { sub: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA", type: "user", jti: "tok_01K5AAAAAAAAAAAAAAAAAAAAAA" },
    acting_for: { sub: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA", type: "user" },
    resource: { type: "kernel.grant", id: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA:kernel:admin" },
    request: { id: "req_1", correlation_id: "cor_1" },
    ...overrides,
  };
}

/** The chained insert's contract over memory: dedup, link to the head, advance it. */
function memoryStore(): AuditStore & { rows: AuditRow[] } {
  const rows: AuditRow[] = [];
  return {
    rows,
    async insertChained(entry: AuditEnvelope): Promise<InsertOutcome> {
      if (rows.some((row) => row.id === entry.id)) return { kind: "duplicate", id: entry.id };
      const prev_hash = rows.at(-1)?.hash ?? GENESIS_PREV_HASH;
      const row = { id: entry.id, seq: rows.length + 1, prev_hash, hash: await chainHash(entry, prev_hash), envelope: entry };
      rows.push(row);
      return { kind: "inserted", row };
    },
    async list(opts = {}) {
      const after = opts.cursor === undefined ? 0 : Number(opts.cursor);
      return rows.filter((row) => row.seq > after).slice(0, opts.limit ?? 100);
    },
  };
}

describe("the audit chain (AUD-13)", () => {
  it("links each appended row to the one before it, and verifies", async () => {
    const store = memoryStore();
    for (let i = 0; i < 3; i += 1) await appendAuditEntry(store, envelope());
    expect(store.rows[0]!.prev_hash).toBe(GENESIS_PREV_HASH);
    expect(store.rows[2]!.prev_hash).toBe(store.rows[1]!.hash);
    expect(await verifyChain(store.rows)).toEqual({
      ok: true,
      head: { seq: 3, hash: store.rows[2]!.hash },
      rows: 3,
    });
  });

  it("names the first row a rewrite breaks", async () => {
    const store = memoryStore();
    for (let i = 0; i < 3; i += 1) await appendAuditEntry(store, envelope());
    const rewritten = store.rows.map((row) =>
      row.seq === 2 ? { ...row, envelope: { ...row.envelope, action: "kernel.revoke_role" } } : row,
    );
    const verification = await verifyChain(rewritten);
    expect(verification.ok).toBe(false);
    expect(verification.broken_at).toEqual({ seq: 2, id: store.rows[1]!.id });
  });

  it("reports a redelivered id as a duplicate and stores it once (AUD-01)", async () => {
    const store = memoryStore();
    const entry = envelope();
    await appendAuditEntry(store, entry);
    expect(await appendAuditEntry(store, entry)).toEqual({ kind: "duplicate", id: entry.id });
    expect(store.rows).toHaveLength(1);
  });

  it("stores and hashes a caller-copied value with the code points jsonb refuses replaced", async () => {
    const store = memoryStore();
    await appendAuditEntry(store, envelope({ resource: { type: "kernel.grant", id: "grt_\ud800\u0000" } }));
    const row = store.rows[0]!;
    expect(row.envelope.resource.id).toBe("grt_��");
    expect(await verifyChain(store.rows)).toMatchObject({ ok: true });
  });

  it("refuses a caller-supplied chain field before the store sees it", async () => {
    const store = memoryStore();
    await expect(appendAuditEntry(store, { ...envelope(), hash: "x" } as AuditEnvelope)).rejects.toThrow(
      /only the kernel assigns \(AUD-13\)/,
    );
    expect(store.rows).toHaveLength(0);
  });

  it("pages the log by sequence, with a cursor only while rows wait", async () => {
    const store = memoryStore();
    for (let i = 0; i < 3; i += 1) await appendAuditEntry(store, envelope());
    const first = await queryAuditLog(store, { limit: 2 });
    expect(first.rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(first.next_cursor).toBe("2");
    const second = await queryAuditLog(store, { limit: 2, cursor: first.next_cursor });
    expect(second.rows.map((row) => row.seq)).toEqual([3]);
    expect(second.next_cursor).toBeUndefined();
  });
});

describe("the kernel's own rows", () => {
  const base = { id: prefixedId("aud"), ts: TS, app: "kernel", build_stamp: STAMP, requestId: "req_1", correlationId: "cor_1" };

  it("each passes the write path's validation", async () => {
    const rows = [
      await signInRefusalEnvelope({
        ...base,
        refusal: { reason: "guest", idpSub: "idp-subject", emailDomain: "example.com", providerTokenId: undefined },
      }),
      inviteRedemptionEnvelope({
        ...base,
        subject: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA",
        grantId: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA:kernel:admin",
        roleName: "kernel.admin",
        invitedBy: "usr_01K5BBBBBBBBBBBBBBBBBBBBBB",
        granted: true,
      }),
      sessionEndEnvelope({ ...base, subject: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA" }),
      sessionEndEnvelope({ ...base, subject: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA", kind: "renewed" }),
      consentRenewalEnvelope({ ...base, subject: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA", clientId: "example-client" }),
      consentSubmissionEnvelope({
        ...base,
        subject: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA",
        clientId: "example-client",
        grantedScopeCount: 2,
      }),
    ];
    for (const row of rows) expect(() => validateEnvelope(row)).not.toThrow();
  });

  it("keeps a 200-character provider subject inside the log's bounds", async () => {
    const row = await signInRefusalEnvelope({
      ...base,
      refusal: { reason: "guest", idpSub: "x".repeat(200), emailDomain: "example.com", providerTokenId: "y".repeat(200) },
    });
    expect(row.principal.sub).toMatch(/^idp:sha256:[0-9a-f]{64}$/);
    expect(row.principal.jti).toMatch(/^idp:sha256:[0-9a-f]{64}$/);
    expect(() => validateEnvelope(row)).not.toThrow();
  });

  it("records an over-long resource id as its hash, so the row is still written", async () => {
    const long = "x".repeat(RESOURCE_ID_MAX + 1);
    const fitted = await withBoundedResourceId(envelope({ resource: { type: "kernel.grant", id: long } }));
    expect(fitted.resource.id).toMatch(/^hashed:sha256:[0-9a-f]{64}$/);
    expect(() => validateEnvelope(fitted)).not.toThrow();
  });

  it("fits a consent renewal whose client is a long metadata document URL", async () => {
    const clientId = `https://client.example/${"m".repeat(600)}`;
    const row = consentRenewalEnvelope({
      id: prefixedId("aud"),
      ts: TS,
      app: "kernel",
      build_stamp: STAMP,
      requestId: "req_1",
      correlationId: "cor_1",
      subject: "usr_01K5AAAAAAAAAAAAAAAAAAAAAA",
      clientId,
    });
    const fitted = await withBoundedResourceId(row);
    expect(fitted.resource.id).toMatch(/^hashed:sha256:[0-9a-f]{64}$/);
    expect(() => validateEnvelope(fitted)).not.toThrow();
  });
});
