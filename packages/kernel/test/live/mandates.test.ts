/**
 * Mandates against a migrated database, as the runtime role (as-8wp.3,
 * `IDN-15`, `DATA-05b`): a definition keeps its mandate bounds; a draft is
 * inserted once and moves only by conditional writes (draft to active once,
 * active to replaced or revoked, an ended one to expired), each a repeat
 * leaves alone; the runtime role can neither edit a grant nor delete a
 * mandate; the tick's review, overdue and digest reads post each once; and
 * the inbox takes the new kinds.
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boundsSchemaSha256, mandateGrantSha256, mandateStanding, mandateStands } from "@yourfriendaaron/capability";
import type { MandateGrant } from "@yourfriendaaron/capability";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import type { SqlClient } from "../../src/db-client.js";
import { createAgentStore } from "../../src/db/agents/store.js";
import type { AgentStore } from "../../src/db/agents/store.js";
import { createMandateStore } from "../../src/db/agents/mandates.js";
import type { MandateState, MandateStore, NewMandate } from "../../src/db/agents/mandates.js";
import { createInboxStore } from "../../src/db/inbox/inbox.js";
import { MANDATE_NAMES, completeMandateReview, loadMandate, mandateChainId, runMandateTick } from "../../src/domain/mandates.js";
import type { MandateTransaction } from "../../src/domain/mandates.js";
import { introspectEnvelope, openMitigationEnvelope } from "../../src/domain/envelopes.js";
import { createGrantStore } from "../../src/db/identity/grants.js";
import { createServicePrincipalStore } from "../../src/db/identity/protocol.js";
import { prefixedId } from "../../src/id/ulid.js";
import { inTransaction } from "../../src/db-client.js";
import { createKernelLogger } from "../../src/log-events.js";
import { DEFINITION } from "../agent-fixture.js";
import { configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runtimeDatabase } from "./runtime-database.js";

const RUN = randomBytes(4).toString("hex");
/** Cluster-global, so named for this run too: two runs on one server share none, and `close` drops them. */
const ROLES: KernelDatabaseRoles = {
  owner: `kernel_mandates_live_owner_${RUN}`,
  runtime: `kernel_mandates_live_runtime_${RUN}`,
  operator: `kernel_mandates_live_operator_${RUN}`,
  readOnly: `kernel_mandates_live_readonly_${RUN}`,
};

const NOW = new Date("2026-11-02T09:00:00.000Z");
const DAY = 24 * 3600 * 1000;
const HASH = "d".repeat(64);
const GRANTOR = "usr_grantor";
const SPONSOR = "usr_sponsor";
const BOUNDS_SCHEMA = { type: "object", properties: { max_notes: { type: "integer", maximum: 50 } }, required: ["max_notes"] };

let db: IsolatedDatabase;
let runtime: SqlClient;
let agents: AgentStore;
let mandates: MandateStore;
let agentId: string;

beforeAll(async () => {
  configureFixtureIdentity();
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_mandates", maxConnections: 4 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toEqual(expect.arrayContaining(["0012_mandates.sql"]));
  runtime = {
    query: async (text, values) => {
      const connection = await db.connect();
      try {
        await connection.query(`SET ROLE ${ROLES.runtime}`);
        return await connection.query(text, values);
      } finally {
        await connection.query("RESET ROLE").catch(() => undefined);
        await connection.release();
      }
    },
  };
  agents = createAgentStore(runtime);
  mandates = createMandateStore(runtime);
  const sha256 = await boundsSchemaSha256(BOUNDS_SCHEMA);
  expect(
    await agents.insertDefinition({
      hash: HASH,
      app: "notes",
      name: DEFINITION.name,
      version: DEFINITION.version,
      definition: { ...DEFINITION, authority_modes: ["on_request", "mandated"] },
      grantScopes: ["notes:read", "notes:write"],
      capabilityMappings: [],
      mandateBounds: { "notes.write_note": { schema: BOUNDS_SCHEMA, sha256 } },
      registeredBy: "svc_live",
      registeredAt: NOW,
    }),
  ).toBe(true);
  agentId = prefixedId("agt", NOW.getTime());
  await agents.insertAgent({
    id: agentId,
    definitionHash: HASH,
    app: "notes",
    name: "note tidier",
    sponsorSub: SPONSOR,
    maintainerSub: undefined,
    nomineeSub: undefined,
    lifecycle: "active",
    pausedAt: undefined,
    pauseReason: undefined,
    createdBy: "usr_admin",
    createdAt: NOW,
    activatedAt: NOW,
    retiredAt: undefined,
  });
});

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

async function grantOf(overrides: Partial<MandateGrant> = {}): Promise<MandateGrant> {
  return {
    version: 1,
    grantor_sub: GRANTOR,
    agents: { definition_name: DEFINITION.name, definition_hash: HASH, agent_ids: [agentId] },
    entries: [
      {
        capability: "notes.write_note",
        bounds_schema_sha256: await boundsSchemaSha256(BOUNDS_SCHEMA),
        bounds: { max_notes: 5 },
        targets: [],
        caps: [{ window: "day", count: 10 }],
        mitigation: [],
      },
    ],
    caps: [],
    releasable_slots: [],
    assurance: "policy",
    task_limits: { max_concurrent_tasks: 1, max_tasks_per_day: 5, max_rounds_per_task: 5, wall_clock_seconds: 600 },
    not_before: NOW.toISOString(),
    not_after: new Date(NOW.getTime() + 30 * DAY).toISOString(),
    notification: "daily_digest",
    read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
    ...overrides,
  };
}

/** A new draft row, at `at`, optionally replacing `predecessor` on its chain. */
async function draftRow(at: Date, predecessor?: { id: string; chainId: string }): Promise<NewMandate> {
  const grant = await grantOf(predecessor === undefined ? {} : { replaces: predecessor.id });
  const id = prefixedId("mdt", at.getTime());
  return {
    id,
    chainId: predecessor?.chainId ?? id,
    predecessorId: predecessor?.id,
    grantorSub: GRANTOR,
    definitionName: DEFINITION.name,
    definitionHash: HASH,
    agentIds: [agentId],
    grant,
    grantSha256: await mandateGrantSha256(grant),
    notBefore: new Date(grant.not_before),
    notAfter: new Date(grant.not_after),
    challengeId: prefixedId("mch", at.getTime()),
    challengeExpiresAt: new Date(at.getTime() + DAY),
    createdBy: GRANTOR,
    createdAt: at,
  };
}

const signInput = (row: NewMandate, at: Date) => ({ challengeId: row.challengeId, at, requiredRoles: ["notes.user"], reviewDueAt: new Date(at.getTime() + 90 * DAY) });

describe("the mandate table as the runtime role (as-8wp.3)", () => {
  it("keeps a definition's mandate bounds", async () => {
    expect((await agents.findDefinition(HASH))?.mandateBounds).toEqual({
      "notes.write_note": { schema: BOUNDS_SCHEMA, sha256: await boundsSchemaSha256(BOUNDS_SCHEMA) },
    });
  });

  it("moves a draft to active once, then to replaced by a signed successor on its chain, or to revoked", async () => {
    const first = await draftRow(NOW);
    await mandates.insert(first);
    expect(await mandates.find(first.id)).toMatchObject({ state: "draft", chainId: first.id, requiredRoles: undefined, grant: first.grant });
    // A challenge that is not the draft's, or one past its life, signs nothing.
    expect(await mandates.sign(first.id, { ...signInput(first, NOW), challengeId: "mch_other" })).toBeUndefined();
    expect(await mandates.sign(first.id, signInput(first, new Date(NOW.getTime() + 2 * DAY)))).toBeUndefined();
    expect(await mandates.sign(first.id, signInput(first, NOW))).toMatchObject({ state: "active", requiredRoles: ["notes.user"], signedAt: NOW });
    expect(await mandates.sign(first.id, signInput(first, NOW))).toBeUndefined();

    const second = await draftRow(new Date(NOW.getTime() + 1000), { id: first.id, chainId: first.id });
    await mandates.insert(second);
    expect(await mandateChainId(mandates, second.id)).toBe(first.id);
    expect((await mandates.markReplaced(first.id))?.state).toBe("replaced");
    expect(await mandates.markReplaced(first.id)).toBeUndefined();
    expect(await mandates.revoke(first.id, GRANTOR, NOW)).toBeUndefined();
    expect((await mandates.sign(second.id, signInput(second, NOW)))?.state).toBe("active");
    expect(await mandates.revoke(second.id, SPONSOR, NOW)).toMatchObject({ state: "revoked", revokedBy: SPONSOR, revokedAt: NOW });
    expect(await mandates.revoke(second.id, SPONSOR, NOW)).toBeUndefined();
  });

  it("refuses the runtime role an edit of a grant, its window or its agents, and a delete", async () => {
    const row = await draftRow(new Date(NOW.getTime() + 2000));
    await mandates.insert(row);
    await expect(runtime.query(`UPDATE kernel.mandate SET "grant" = '{}'::jsonb WHERE id = $1`, [row.id])).rejects.toThrow();
    await expect(runtime.query(`UPDATE kernel.mandate SET not_after = not_after + interval '1 year' WHERE id = $1`, [row.id])).rejects.toThrow();
    await expect(runtime.query(`UPDATE kernel.mandate SET agent_ids = ARRAY['agt_other'] WHERE id = $1`, [row.id])).rejects.toThrow();
    await expect(runtime.query(`UPDATE kernel.mandate SET grant_sha256 = $2 WHERE id = $1`, [row.id, "e".repeat(64)])).rejects.toThrow();
    await expect(runtime.query(`DELETE FROM kernel.mandate WHERE id = $1`, [row.id])).rejects.toThrow();
    // The states the check allows, and only those.
    await expect(runtime.query(`UPDATE kernel.mandate SET state = 'paused' WHERE id = $1`, [row.id])).rejects.toThrow();
    expect((await mandates.find(row.id))?.grant).toEqual(row.grant);
  });

  it("expires a lapsed draft and an active mandate past not_after, and reads one expired before the tick writes it", async () => {
    const at = new Date(NOW.getTime() + 3000);
    const lapsed = await draftRow(at);
    await mandates.insert(lapsed);
    const ending = await draftRow(new Date(at.getTime() + 1));
    await mandates.insert(ending);
    await mandates.sign(ending.id, signInput(ending, at));
    const after = new Date(ending.notAfter.getTime() + 1000);
    expect((await loadMandate(mandates, ending.id, after))?.state).toBe("expired");
    const expired = (await mandates.expireDue(after, 50)).map((row) => row.id);
    expect(expired).toEqual(expect.arrayContaining([lapsed.id, ending.id]));
    expect((await mandates.find(lapsed.id))?.state).toBe("expired");
    expect((await mandates.find(ending.id))?.state).toBe("expired");
    expect((await mandates.expireDue(after, 50)).map((row) => row.id)).not.toContain(ending.id);
  });

  it("lists by grantor, by a sponsor's agents, by app and for an admin, newest first", async () => {
    const mine = await mandates.list({ kind: "person", subject: GRANTOR, agentIds: [] }, {}, { limit: 100, offset: 0 });
    expect(mine.total).toBeGreaterThan(0);
    expect(mine.items.every((row) => row.grantorSub === GRANTOR)).toBe(true);
    const sponsored = await mandates.list({ kind: "person", subject: SPONSOR, agentIds: [agentId] }, {}, { limit: 100, offset: 0 });
    expect(sponsored.total).toBe(mine.total);
    expect((await mandates.list({ kind: "person", subject: "usr_nobody", agentIds: [] }, {}, { limit: 100, offset: 0 })).total).toBe(0);
    expect((await mandates.list({ kind: "app", app: "notes" }, {}, { limit: 100, offset: 0 })).total).toBe(mine.total);
    expect((await mandates.list({ kind: "app", app: "crm" }, {}, { limit: 100, offset: 0 })).total).toBe(0);
    const all = await mandates.list({ kind: "all" }, { states: ["expired"] }, { limit: 100, offset: 0 });
    expect(all.items.every((row) => row.state === "expired")).toBe(true);
    const times = mine.items.map((row) => row.createdAt.getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it("posts each review, overdue mark and daily digest once, and records a completed review", async () => {
    const at = new Date(NOW.getTime() + 10_000);
    const row = await draftRow(at);
    await mandates.insert(row);
    const signed = await mandates.sign(row.id, signInput(row, at));
    const due = signed!.reviewDueAt!;
    expect((await mandates.reviewsDue(new Date(due.getTime() - 1000), 50)).map((r) => r.id)).not.toContain(row.id);
    expect((await mandates.reviewsDue(due, 50)).map((r) => r.id)).toContain(row.id);
    expect(await mandates.markReviewPosted(row.id, due)).toBe(true);
    expect(await mandates.markReviewPosted(row.id, due)).toBe(false);
    expect((await mandates.reviewsDue(due, 50)).map((r) => r.id)).not.toContain(row.id);
    const overdueAt = new Date(due.getTime() + 14 * DAY);
    expect((await mandates.reviewsOverdue(new Date(overdueAt.getTime() - 1000), 14 * 24 * 3600, 50)).map((r) => r.id)).not.toContain(row.id);
    expect((await mandates.reviewsOverdue(overdueAt, 14 * 24 * 3600, 50)).map((r) => r.id)).toContain(row.id);
    expect(await mandates.markReviewOverdue(row.id, overdueAt)).toBe(true);
    expect(await mandates.markReviewOverdue(row.id, overdueAt)).toBe(false);
    const next = new Date(overdueAt.getTime() + 90 * DAY);
    expect(await mandates.completeReview(row.id, overdueAt, next)).toMatchObject({ lastReviewedAt: overdueAt, reviewDueAt: next, reviewOverdueAt: undefined });

    const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
    expect((await mandates.digestsDue(at, day, 50)).map((r) => r.id)).toContain(row.id);
    expect(await mandates.markDigestPosted(row.id, at)).toBe(true);
    expect((await mandates.digestsDue(at, day, 50)).map((r) => r.id)).not.toContain(row.id);
    const tomorrow = new Date(day.getTime() + DAY);
    expect((await mandates.digestsDue(tomorrow, tomorrow, 50)).map((r) => r.id)).toContain(row.id);
    // Revoked after the tick listed it: no digest goes out for it.
    await mandates.revoke(row.id, GRANTOR, tomorrow);
    expect(await mandates.markDigestPosted(row.id, tomorrow)).toBe(false);
  });

  it("takes the new inbox kinds", async () => {
    const inbox = createInboxStore(runtime);
    for (const kind of ["mandate_review", "mandate_digest", "reconcile_unresolved"] as const) {
      const { inserted } = await inbox.insert({
        id: prefixedId("ibx", NOW.getTime()),
        kind,
        app: "kernel",
        refId: `ref_${kind}`,
        payloadHash: undefined,
        rendered: "A mandate item.",
        recipientSub: GRANTOR,
        deadline: new Date(NOW.getTime() + DAY),
        handoff: undefined,
        agentSub: undefined,
        requesterSub: undefined,
        capability: undefined,
        confirmerRole: undefined,
        fourEyes: undefined,
        onConfirm: undefined,
        postedAt: NOW,
        lapsesAt: undefined,
        lapsedFrom: undefined,
        correlationId: "cor_live",
      });
      expect(inserted).toBe(true);
    }
  });
});

describe("a mandate's review items (IDN-15c)", () => {
  const PEOPLE = ["usr_review_grantor", "usr_review_sponsor"] as const;
  const [REVIEWER, LEAVER] = PEOPLE;
  let transaction: MandateTransaction;
  let at = Date.parse("2028-01-03T09:00:00.000Z");

  beforeAll(async () => {
    for (const subject of PEOPLE) {
      await db.raw(`INSERT INTO kernel.kernel_user (subject, idp_sub, email) VALUES ($1, $1, $1 || '@fixture.test')`, [subject]);
    }
    const pool = runtimeDatabase(db, ROLES.runtime);
    transaction = (work) =>
      inTransaction(pool, (tx) =>
        work({
          mandates: createMandateStore(tx),
          agents: createAgentStore(tx),
          grants: createGrantStore(tx),
          inbox: createInboxStore(tx),
          isCloudAgent: async () => false,
          audit: async () => undefined,
        }),
      );
  });

  const tick = (now: Date) =>
    runMandateTick({ transaction, logger: createKernelLogger({ write: () => undefined }), reviewDays: 90, app: "kernel", build_stamp: "live" }, now);

  /** A signed mandate over an agent of its own whose review is posted and 14 days overdue: three open items. */
  async function overdueReview(): Promise<{ row: NewMandate; agent: string; now: Date }> {
    at += 10 * DAY;
    const signedAt = new Date(at);
    const agent = prefixedId("agt", at);
    await agents.insertAgent({
      ...(await agents.findAgent(agentId))!,
      id: agent,
      name: agent.toLowerCase(),
      sponsorSub: LEAVER,
    });
    const base = await draftRow(signedAt);
    const grant = {
      ...base.grant,
      grantor_sub: REVIEWER,
      agents: { ...base.grant.agents, agent_ids: [agent] },
      not_before: signedAt.toISOString(),
      not_after: new Date(at + 150 * DAY).toISOString(),
    };
    const row = { ...base, grant, grantorSub: REVIEWER, createdBy: REVIEWER, agentIds: [agent], notBefore: signedAt, notAfter: new Date(grant.not_after) };
    await mandates.insert(row);
    await mandates.sign(row.id, signInput(row, signedAt));
    await tick(new Date(at + 90 * DAY));
    await tick(new Date(at + 104 * DAY));
    expect(await reviewStatuses(row.id)).toEqual(["open", "open", "open"]);
    return { row, agent, now: new Date(at + 105 * DAY) };
  }

  const reviewStatuses = async (id: string) =>
    (await runtime.query(`SELECT status FROM kernel.inbox_item WHERE kind = 'mandate_review' AND ref_id LIKE $1 || ':%'`, [id])).rows.map((raw) => raw["status"]);

  it("closes every item of a review the grantor confirms, a since departed sponsor's among them", async () => {
    const { row, agent, now } = await overdueReview();
    const other = await overdueReview();
    await agents.removeSponsor(agent, now);
    await transaction((unit) => completeMandateReview(unit, { id: row.id, actorSub: REVIEWER, now, reviewDays: 90 }));
    expect(await reviewStatuses(row.id)).toEqual(["confirmed", "confirmed", "confirmed"]);
    expect(await reviewStatuses(other.row.id)).toEqual(["open", "open", "open"]);
  });

  it("closes the open items of a mandate that is revoked, replaced or expired", async () => {
    const revoked = await overdueReview();
    await mandates.revoke(revoked.row.id, LEAVER, revoked.now);
    expect(await reviewStatuses(revoked.row.id)).toEqual(["refused", "refused", "refused"]);

    const replaced = await overdueReview();
    const successor = { ...(await draftRow(replaced.now, { id: replaced.row.id, chainId: replaced.row.chainId })), grantorSub: REVIEWER };
    await mandates.insert(successor);
    expect(await reviewStatuses(replaced.row.id)).toEqual(["open", "open", "open"]);
    await transaction(async (unit) => {
      await unit.mandates.markReplaced(replaced.row.id);
      await unit.mandates.sign(successor.id, signInput(successor, replaced.now));
    });
    expect(await reviewStatuses(replaced.row.id)).toEqual(["lapsed", "lapsed", "lapsed"]);

    const expired = await overdueReview();
    await tick(expired.row.notAfter);
    expect(await reviewStatuses(expired.row.id)).toEqual(["lapsed", "lapsed", "lapsed"]);
    const closers = await db.raw("SELECT DISTINCT resolved_by FROM kernel.inbox_item WHERE kind = 'mandate_review' AND split_part(ref_id, ':', 1) = $1", [expired.row.id]);
    expect(closers.rows).toEqual([{ resolved_by: MANDATE_NAMES.operator }]);
  });

  it("posts no review for a mandate that ended after the tick listed it", async () => {
    at += 200 * DAY;
    const row = await draftRow(new Date(at));
    await mandates.insert(row);
    const due = (await mandates.sign(row.id, signInput(row, new Date(at))))!.reviewDueAt!;
    await mandates.revoke(row.id, GRANTOR, due);
    expect(await mandates.markReviewPosted(row.id, due)).toBe(false);
    expect(await mandates.markReviewOverdue(row.id, due)).toBe(false);
  });
});

describe("one mandate past not_after, the tick not yet run (as-7om.4, IDN-15, CAP-31c)", () => {
  const AT = new Date("2026-11-03T12:00:00.000Z");
  const S = AT.getTime() / 1000;
  const HOUR = 3600;

  /** A signed mandate row as the store holds it, in any state and window, over the live agent. */
  async function insertRow(label: string, state: MandateState, notBefore: number, notAfter: number, grantor = GRANTOR): Promise<string> {
    const id = prefixedId("mdt", AT.getTime()) + label;
    const base = await grantOf({ grantor_sub: grantor, not_before: new Date(notBefore * 1000).toISOString(), not_after: new Date(notAfter * 1000).toISOString() });
    // Each entry grants itself as its mitigation, so a mitigation envelope can open on it (`CAP-31c`).
    const grant = { ...base, entries: base.entries.map((entry) => ({ ...entry, mitigation: [entry.capability] })) };
    await db.raw(
      `INSERT INTO kernel.mandate (id, chain_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256, required_roles, state,
         not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at, revoked_at, revoked_by, created_by, created_at)
       VALUES ($1, $1, $2, $3, $4, ARRAY[$5], $6::jsonb, $7, ARRAY[]::text[], $8, $9, $10, $11, $13, $12, $12, $14, $15, $2, $12)`,
      [
        id,
        grantor,
        DEFINITION.name,
        HASH,
        agentId,
        JSON.stringify(grant),
        await mandateGrantSha256(grant),
        state,
        new Date(notBefore * 1000).toISOString(),
        new Date(notAfter * 1000).toISOString(),
        `mch_${id}`,
        new Date(AT.getTime() - 30 * DAY).toISOString(),
        new Date(AT.getTime() - 29 * DAY).toISOString(),
        state === "revoked" ? new Date(AT.getTime() - DAY).toISOString() : null,
        state === "revoked" ? grantor : null,
      ],
    );
    return id;
  }

  it("answers kernel.mandate_stands as mandateStanding does, over the same state and window rows", async () => {
    const rows: [string, MandateState, number, number][] = [
      ["inwindow", "active", S - HOUR, S + HOUR],
      ["atstart", "active", S, S + HOUR],
      ["notbegun", "active", S + 1, S + HOUR],
      ["atend", "active", S - HOUR, S],
      ["lapsed", "active", S - HOUR, S - 1],
      ["revoked", "revoked", S - HOUR, S + HOUR],
      ["expired", "expired", S - HOUR, S + HOUR],
      ["replaced", "replaced", S - HOUR, S + HOUR],
    ];
    const ids = new Map<string, [MandateState, number, number]>();
    for (const [label, state, notBefore, notAfter] of rows) ids.set(await insertRow(label, state, notBefore, notAfter), [state, notBefore, notAfter]);
    const { rows: answered } = await runtime.query(`SELECT m.id, kernel.mandate_stands(m, $1::timestamptz) AS stands FROM kernel.mandate m WHERE m.id = ANY($2::text[])`, [
      AT.toISOString(),
      [...ids.keys()],
    ]);
    const sql = new Map(answered.map((row) => [String(row["id"]), row["stands"] === true]));
    // A replaced row's standing turns on its replacement and the app's policies: TypeScript alone decides it, so it carries none here.
    const ts = new Map(
      [...ids].map(([id, [state, not_before, not_after]]) => [id, mandateStanding({ mandate: { id, state, not_before, not_after }, entries: [] }, AT, "notes", () => undefined).kind === "standing"]),
    );
    expect(sql).toEqual(ts);
    expect([...ts.values()]).toEqual([true, true, false, false, false, false, false, false]);
    // The row predicate the kernel's TypeScript readers share answers the same.
    for (const [id, [state, notBefore, notAfter]] of ids) {
      expect(mandateStands({ state, not_before: new Date(notBefore * 1000), not_after: new Date(notAfter * 1000) }, AT)).toBe(sql.get(id));
    }
  });

  it("vouches for no one in hasRequestFrom, owes its mitigation, and the mitigation envelope still stands for its act", async () => {
    const grantor = "usr_lapsed_grantor";
    const lapsed = await insertRow("vouch", "active", S - HOUR, S - 1, grantor);
    const store = agents;
    // No request vouches for this grantor: only the mandate could, and only inside its window.
    expect(await store.hasRequestFrom(agentId, grantor, new Date((S - HOUR / 2) * 1000))).toBe(true);
    expect(await store.hasRequestFrom(agentId, grantor, AT)).toBe(false);
    expect((await mandates.find(lapsed))?.state).toBe("active");

    const envelopeId = prefixedId("env", AT.getTime());
    await store.insertEnvelope({
      id: envelopeId,
      agentId,
      mode: "mandated",
      requestId: undefined,
      mandateId: lapsed,
      tenant: "default",
      capabilities: ["notes.write_note"],
      readSet: { resource_types: ["notes.note"], data_classes: ["internal"] },
      expiresAt: new Date((S - 1) * 1000),
      createdAt: new Date((S - HOUR) * 1000),
      revokedAt: undefined,
      revokedReason: undefined,
    });
    const reservationId = `rsv_${envelopeId.slice(4)}`;
    const mitigation = { capabilities: ["notes.write_note"], target: { resource_type: "notes.note", id: "note_1" } };
    await db.raw(
      `INSERT INTO kernel.agent_ledger_reservation (id, operation_id, agent_sub, envelope_id, app, currency, amount_micro, round_deadline,
         release_after, state, correlation_id, kind, mandate_chain_id, count, payload_hash, mitigation, resolved_at)
       VALUES ($1, 'bop:tsk_lapsed:1:0', $2, $3, 'notes', 'XXX', 0, $4, $4, 'settled', 'cor_live', 'act', $5, 1, $6, $7::jsonb, $4)`,
      [reservationId, agentId, envelopeId, new Date((S - HOUR / 2) * 1000).toISOString(), lapsed, "a".repeat(64), JSON.stringify(mitigation)],
    );
    // Due for mitigation: no mandate of its chain stands or waits to begin, though its state still reads active.
    expect(await store.openMitigations!([lapsed], { app: "notes", at: AT })).toEqual([{ reservationId, mandateId: lapsed, agentId, mitigation }]);
    expect((await store.dueMitigationMandates!({ app: "notes", at: AT }, { limit: 500, offset: 0 })).mandateIds).toContain(lapsed);
    // Inside its window it owes nothing yet.
    const inside = new Date((S - HOUR / 2) * 1000);
    expect(await store.openMitigations!([lapsed], { app: "notes", at: inside })).toEqual([]);
    expect((await store.dueMitigationMandates!({ app: "notes", at: inside }, { limit: 500, offset: 0 })).mandateIds).not.toContain(lapsed);

    // `CAP-31c`: the mitigation envelope opens past not_after and stands for its act, where the act's own envelope does not.
    const stores = { agents: store, mandates };
    const opened = await openMitigationEnvelope(stores, { reservationId, callerApp: "notes", now: AT });
    expect(opened).toMatchObject({ mode: "mandated", mandateId: lapsed, capabilities: ["notes.write_note"] });
    const stateStores = { agents: store, principals: createServicePrincipalStore(runtime), grants: createGrantStore(runtime), mandates };
    await store.createAgentPrincipal({ id: agentId, name: "note tidier", clientSecretHash: "scrypt$x", clientSecretMac: "hmac-sha256$x" });
    await store.activate(agentId, AT);
    const introspected = await introspectEnvelope(stateStores, { envelopeId: opened.id, callerApp: "notes", now: AT });
    expect(introspected).toMatchObject({ active: true, mitigation: { reservation_id: reservationId }, mandate: { id: lapsed, state: "expired", not_after: S - 1 } });
  });
});
