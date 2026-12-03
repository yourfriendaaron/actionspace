/**
 * `controlTableGrants` on a real server, one role's grant set at a time. A
 * superuser bypasses every check, so under one the subject is a created role;
 * otherwise it is the login, which first revokes its own owner privileges.
 */
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  controlTableGrants,
  createPgAuditOutbox,
  createPgAuditOutboxReader,
  createPgBudgetLedger,
  createPgIdempotencyStore,
  createPgRateLimiter,
  pruneBudgetSpend,
  pruneIdempotencyKeys,
  pruneRateLimitAdmits,
  RUNTIME_PG_TABLES,
} from "../../src/index.js";
import type { AuditEnvelope } from "@yourfriendaaron/capability";
import { assertIdentifier } from "../../src/index.js";
import type { Queryable, RuntimePgConnection } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";
import { canManageRoles, connectAs, createPooledDb, queryAs } from "./support.js";

const tables = RUNTIME_PG_TABLES;
const login = liveDbConfig.user;
const PLACEHOLDERS = { invocation: "as_invocation", domains: ["as_domain"], drain: "as_drain", prune: "as_prune" };
const rendered = controlTableGrants(PLACEHOLDERS);
const DENIED = /permission denied/;

const made: IsolatedDatabase[] = [];
/** `null` when the login is the subject. */
let created: string | null | undefined;

afterAll(async () => {
  const dropRoles = typeof created === "string" ? [created] : [];
  const dbs = made.splice(0);
  // The role holds grants in every database, so it goes with the last one.
  for (const [index, db] of dbs.entries()) await db.close(index === dbs.length - 1 ? { dropRoles } : {});
});

interface Subject {
  db: IsolatedDatabase;
  client: Queryable;
  connect: () => Promise<RuntimePgConnection>;
}

/** Seeded as the owner; the subject then holds only `role`'s grants. */
async function holding(role: string, seed: readonly string[] = []): Promise<Subject> {
  const db = await createPooledDb(3);
  made.push(db);
  for (const statement of seed) await db.raw(statement);
  if (created === undefined) {
    created = (await canManageRoles(db.raw)) ? `grants_subject_${randomBytes(4).toString("hex")}` : null;
    if (created !== null) {
      const role = assertIdentifier(created, "role");
      await db.raw(`CREATE ROLE ${role} NOLOGIN`);
    }
  }
  const subject = created ?? login;
  if (created === null) {
    const configured = assertIdentifier(login, "role");
    await db.raw(`REVOKE ALL ON ALL TABLES IN SCHEMA runtime FROM ${configured}`);
    await db.raw(`REVOKE ALL ON SCHEMA runtime FROM ${configured}`);
  }
  for (const grant of rendered.filter((statement) => statement.endsWith(` TO ${role}`))) {
    await db.raw(grant.replace(` TO ${role}`, ` TO ${subject}`));
  }
  if (created === null) return { db, client: db.client, connect: () => db.connect() };
  const connect = () => db.connect();
  return { db, client: queryAs(connect, created), connect: () => connectAs(connect, created as string) };
}

function stores(subject: Subject) {
  const config = { client: async () => subject.client, handleOf: () => subject.client, tables };
  return {
    config,
    limiter: createPgRateLimiter({ ...config, connect: subject.connect }),
    budget: createPgBudgetLedger(config),
    idempotency: createPgIdempotencyStore(config),
    outbox: createPgAuditOutbox({ ...config, table: tables.audit_outbox }),
    reader: createPgAuditOutboxReader({ client: config.client, table: tables.audit_outbox }),
  };
}

const head = { capability: "issue_invoice", principalSub: "usr_a" };
const envelope = { id: "aud_1" } as unknown as AuditEnvelope;

describe("controlTableGrants", () => {
  it("refuses a role name it would have to interpolate blindly, and a role used twice", () => {
    expect(() => controlTableGrants({ ...PLACEHOLDERS, drain: 'x"; DROP TABLE t; --' })).toThrow(/lowercase identifier/);
    expect(() => controlTableGrants({ ...PLACEHOLDERS, prune: "as_drain" })).toThrow(/distinct/);
  });
});

describe("the invocation grants", () => {
  it("run the limiter, the ledger, a claim, complete and release, and a staged row", async () => {
    const { limiter, budget, idempotency, outbox } = stores(await holding("as_invocation"));
    await expect(limiter.take({ ...head, limit: "5/minute" })).resolves.toEqual({ allowed: true });
    await budget.record({ ...head, spend: { currency: "USD", amount: 4 } });
    await budget.record({ ...head, spend: { currency: "USD", amount: 4 } });
    const cap = { currency: "USD", per_principal_per_day: 100 };
    await expect(budget.hasRoom({ key: { capability: head.capability }, principalSub: head.principalSub, cap })).resolves.toBe(true);
    const first = await idempotency.claim({ ...head, key: "k-1", intent_hash: "h" });
    if (first.status !== "claimed") throw new Error("expected a claim");
    await idempotency.complete({ ...head, key: "k-1", claim_token: first.claim_token, output: { ok: true } });
    await expect(idempotency.claim({ ...head, key: "k-1", intent_hash: "h" })).resolves.toMatchObject({ status: "completed" });
    const second = await idempotency.claim({ ...head, key: "k-2", intent_hash: "h" });
    if (second.status !== "claimed") throw new Error("expected a claim");
    await idempotency.release({ ...head, key: "k-2", claim_token: second.claim_token });
    await outbox.stage({ envelope });
  });

  it("refuse reading, marking or deleting the outbox, and deleting spend", async () => {
    const subject = await holding("as_invocation");
    await expect(subject.client.query("SELECT id FROM runtime.audit_outbox")).rejects.toThrow(DENIED);
    await expect(subject.client.query("UPDATE runtime.audit_outbox SET delivered_at = now()")).rejects.toThrow(DENIED);
    await expect(subject.client.query("DELETE FROM runtime.audit_outbox")).rejects.toThrow(DENIED);
    await expect(subject.client.query("DELETE FROM runtime.budget_spend")).rejects.toThrow(DENIED);
  });
});

describe("a domain's grants", () => {
  it("complete a claim and stage a row, and read nothing else", async () => {
    // The claim is the invocation role's to write; the owner plants it.
    const subject = await holding("as_domain", [
      `INSERT INTO runtime.idempotency_key (capability, principal_sub, key, intent_hash, claim_token, lease_expires_at)
       VALUES ('issue_invoice', 'usr_a', 'k-1', 'h', 'tok', now() + interval '1 minute')`,
    ]);
    const { idempotency, outbox } = stores(subject);
    await idempotency.complete({ ...head, key: "k-1", claim_token: "tok", output: { ok: true } });
    await outbox.stage({ envelope });
    for (const statement of [
      "SELECT output FROM runtime.idempotency_key",
      "SELECT intent_hash FROM runtime.idempotency_key",
      "DELETE FROM runtime.idempotency_key",
      "SELECT id FROM runtime.audit_outbox",
      "SELECT id FROM runtime.rate_limit_admit",
      "SELECT amount FROM runtime.budget_spend",
    ]) {
      await expect(subject.client.query(statement), statement).rejects.toThrow(DENIED);
    }
  });
});

describe("the drain's and the prune role's grants", () => {
  it("let the drain read, mark and prune the outbox and refuse it a forged row", async () => {
    const subject = await holding("as_drain", [
      "INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ('aud_1', '{}', now())",
    ]);
    const { reader } = stores(subject);
    expect((await reader.pending(10)).map((row) => row.id)).toEqual(["aud_1"]);
    await reader.markDelivered("aud_1");
    expect(await reader.pending(10)).toEqual([]);
    expect(await reader.pruneDelivered(0)).toBe(1);
    await expect(
      subject.client.query("INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES ('forged', '{}', now())"),
    ).rejects.toThrow(DENIED);
    await expect(subject.client.query("UPDATE runtime.audit_outbox SET envelope = '{}'")).rejects.toThrow(DENIED);
    await expect(subject.client.query("SELECT key FROM runtime.idempotency_key")).rejects.toThrow(DENIED);
  });

  it("let the drain quarantine a refused row, report it, and re-drive it, never editing the envelope", async () => {
    const subject = await holding("as_drain", [
      `INSERT INTO runtime.audit_outbox (id, envelope, staged_at) VALUES
         ('aud_1', '{"action":"crm.create_firm","request":{"correlation_id":"cor_1"}}', now() - interval '2 minutes'),
         ('aud_2', '{}', now() - interval '1 minute')`,
    ]);
    const { reader } = stores(subject);
    await reader.markQuarantined("aud_1", 422);
    expect((await reader.pending(10)).map((row) => row.id)).toEqual(["aud_2"]);
    expect(await reader.quarantineBacklog()).toMatchObject({ count: 1 });
    expect(await reader.listQuarantined()).toEqual([
      expect.objectContaining({
        id: "aud_1",
        action: "crm.create_firm",
        correlation_id: "cor_1",
        status: 422,
        quarantine_count: 1,
        redriven_at: null,
      }),
    ]);

    expect(await reader.redriveQuarantined({ ids: ["aud_1", "aud_2", "aud_unknown"] })).toEqual({
      redriven: ["aud_1"],
      not_quarantined: ["aud_2", "aud_unknown"],
    });
    expect((await reader.pending(10)).map((row) => row.id)).toEqual(["aud_1", "aud_2"]);
    expect(await reader.quarantineBacklog()).toEqual({ count: 0, oldest_staged_at: null });

    // Refused again after a re-drive: back in quarantine, and counted.
    await reader.markQuarantined("aud_1", 422);
    expect(await reader.listQuarantined()).toEqual([
      expect.objectContaining({ id: "aud_1", quarantine_count: 2, redriven_at: expect.any(String) }),
    ]);
    expect(await reader.redriveQuarantined({ all: true })).toEqual({ redriven: ["aud_1"], not_quarantined: [] });
    await expect(subject.client.query("UPDATE runtime.audit_outbox SET envelope = '{}'")).rejects.toThrow(DENIED);
  });

  it("let the prune role run every prune and read no content", async () => {
    const subject = await holding("as_prune");
    const { config } = stores(subject);
    await expect(pruneIdempotencyKeys(config)).resolves.toBe(0);
    await expect(pruneRateLimitAdmits(config)).resolves.toBe(0);
    await expect(pruneBudgetSpend(config, { retain_days: 1 })).resolves.toBe(0);
    await expect(subject.client.query("SELECT output FROM runtime.idempotency_key")).rejects.toThrow(DENIED);
    await expect(subject.client.query("SELECT amount FROM runtime.budget_spend")).rejects.toThrow(DENIED);
    await expect(subject.client.query("SELECT id FROM runtime.audit_outbox")).rejects.toThrow(DENIED);
    await expect(
      subject.client.query("INSERT INTO runtime.rate_limit_admit (capability, principal_sub, admitted_at) VALUES ('c', 'p', now())"),
    ).rejects.toThrow(DENIED);
  });
});
