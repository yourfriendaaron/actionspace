/**
 * The cloud-agent tables against a migrated database, as the runtime role
 * (as-fsy.3, as-fsy.4, `DATA-05b`): a definition registers once by hash; an
 * agent's principal row is written only through the migration owner's
 * function, with its definition's grant and never twice; every lifecycle
 * change is one conditional write a repeat leaves alone; a request record and
 * its envelope stand until revoked, and the runtime role cannot delete either.
 * What every agent store answers, the memory one included, is the suite in
 * `agent-store-contract.ts` (`live/agent-store.test.ts`).
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedDatabase, createRoleOnce } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { migrateKernel } from "../../src/commands/migrate.js";
import type { KernelDatabaseRoles } from "../../src/commands/role-split.js";
import { inTransaction } from "../../src/db-client.js";
import { pauseAllCloudAgents, pauseCloudAgentsOfDefinition } from "../../src/domain/cloud-agents.js";
import type { SqlClient } from "../../src/db-client.js";
import { createAgentStore } from "../../src/db/agents/store.js";
import type { AgentStore } from "../../src/db/agents/store.js";
import { createGrantStore } from "../../src/db/identity/grants.js";
import { createServicePrincipalStore } from "../../src/db/identity/protocol.js";
import { createMandateStore } from "../../src/db/agents/mandates.js";
import { introspectEnvelope, openMitigationEnvelope, openWorkerEnvelope, readEnvelope } from "../../src/domain/envelopes.js";
import { prefixedId } from "../../src/id/ulid.js";
import { DEFINITION } from "../agent-fixture.js";
import { configureFixtureIdentity } from "../identity-fixture.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runtimeDatabase } from "./runtime-database.js";

const RUN = randomBytes(4).toString("hex");
/** Cluster-global, so named for this run too: two runs on one server share none, and `close` drops them. */
const ROLES: KernelDatabaseRoles = {
  owner: `kernel_agents_live_owner_${RUN}`,
  runtime: `kernel_agents_live_runtime_${RUN}`,
  operator: `kernel_agents_live_operator_${RUN}`,
  readOnly: `kernel_agents_live_readonly_${RUN}`,
};

const NOW = new Date("2026-05-08T18:54:00.000Z");
const HASH = "b".repeat(64);

let db: IsolatedDatabase;
let runtime: SqlClient;
let store: AgentStore;

beforeAll(async () => {
  configureFixtureIdentity();
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "kernel_agents", maxConnections: 4 });
  for (const role of Object.values(ROLES)) await createRoleOnce(db, `CREATE ROLE ${role} NOLOGIN`);
  await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${ROLES.owner}`);
  const migrated = await migrateKernel(db.client, { roles: ROLES });
  expect(migrated.applied).toEqual(expect.arrayContaining(["0010_cloud_agents.sql", "0011_agent_envelopes.sql", "0014_agent_envelope_modes.sql"]));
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
  store = createAgentStore(runtime);
});

afterAll(async () => {
  await db?.close({ dropRoles: Object.values(ROLES) });
});

describe("the cloud-agent tables as the runtime role (as-fsy.3, as-fsy.4)", () => {
  it("keeps a definition, an agent, its principal, a request and an envelope through their conditional writes", async () => {
    const row = {
      hash: HASH,
      app: "notes",
      name: DEFINITION.name,
      version: DEFINITION.version,
      definition: DEFINITION,
      grantScopes: ["notes:read", "notes:write"],
      capabilityMappings: [],
      registeredBy: "svc_live",
      registeredAt: NOW,
    };
    expect(await store.insertDefinition(row)).toBe(true);
    expect(await store.insertDefinition(row)).toBe(false);
    expect(await store.insertDefinition({ ...row, hash: "c".repeat(64) })).toBe(false);
    expect(await store.findDefinition(HASH)).toMatchObject({ app: "notes", grantScopes: ["notes:read", "notes:write"], definition: DEFINITION });

    const id = prefixedId("agt", NOW.getTime());
    await store.insertAgent({
      id,
      definitionHash: HASH,
      app: "notes",
      name: "note tidier",
      sponsorSub: "usr_sponsor",
      maintainerSub: undefined,
      nomineeSub: undefined,
      lifecycle: "draft",
      pausedAt: undefined,
      pauseReason: undefined,
      createdBy: "usr_admin",
      createdAt: NOW,
      activatedAt: undefined,
      retiredAt: undefined,
    });
    const principal = await store.createAgentPrincipal({ id, name: "note tidier", clientSecretHash: "scrypt$x", clientSecretMac: "hmac-sha256$x" });
    expect(principal).toMatchObject({ id, scopes: ["notes:read", "notes:write"] });
    expect(await store.createAgentPrincipal({ id, name: "again", clientSecretHash: "scrypt$y", clientSecretMac: "hmac-sha256$y" })).toBeUndefined();
    // Never a direct write on the principal table.
    await expect(runtime.query(`INSERT INTO kernel.service_principal (id, name) VALUES ('agt_direct', 'x')`)).rejects.toThrow();

    expect((await store.activate(id, NOW))?.lifecycle).toBe("active");
    expect(await store.activate(id, NOW)).toBeUndefined();
    expect((await store.pause(id, NOW))?.pauseReason).toBe("paused");
    expect(await store.pause(id, NOW)).toBeUndefined();
    expect((await store.removeSponsor(id, NOW))).toMatchObject({ sponsorSub: undefined, pauseReason: "paused" });
    expect(await store.resume(id)).toBeUndefined();
    await store.nominate(id, "usr_nominee");
    expect(await store.acceptSponsorship(id, "usr_other")).toBeUndefined();
    // A person's pause stands through the departure and the acceptance; only a resume lifts it.
    expect(await store.acceptSponsorship(id, "usr_nominee")).toMatchObject({ sponsorSub: "usr_nominee", pauseReason: "paused" });
    expect(await store.resume(id)).toMatchObject({ pausedAt: undefined, pauseReason: undefined });

    const readSet = { resource_types: ["notes.note"], data_classes: ["internal" as const] };
    const requestId = prefixedId("arq", NOW.getTime());
    const envelopeId = prefixedId("env", NOW.getTime());
    const endsAt = new Date(NOW.getTime() + 24 * 3600 * 1000);
    await store.insertRequest({
      id: requestId,
      agentId: id,
      requesterSub: "usr_requester",
      app: "notes",
      capabilities: ["notes.write_note"],
      readSet,
      requiredRoles: ["notes.user"],
      endsAt,
      createdAt: NOW,
      revokedAt: undefined,
    });
    await store.insertEnvelope({
      id: envelopeId,
      agentId: id,
      mode: "on_request",
      requestId,
      tenant: "default",
      capabilities: ["notes.write_note"],
      readSet,
      expiresAt: endsAt,
      createdAt: NOW,
      revokedAt: undefined,
      revokedReason: undefined,
    });
    const stores = { agents: store, principals: createServicePrincipalStore(runtime), grants: createGrantStore(runtime) };
    expect(await readEnvelope(stores, envelopeId, NOW)).toMatchObject({ active: true, request: { requiredRoles: ["notes.user"] } });

    expect(await store.revokeEnvelope(envelopeId, "take_over", NOW)).toMatchObject({ revokedReason: "take_over" });
    expect(await store.revokeEnvelope(envelopeId, "revoked", NOW)).toBeUndefined();
    expect(await readEnvelope(stores, envelopeId, NOW)).toMatchObject({ active: false });
    await expect(runtime.query(`DELETE FROM kernel.agent_envelope WHERE id = $1`, [envelopeId])).rejects.toThrow();
    await expect(runtime.query(`UPDATE kernel.agent_envelope SET capabilities = ARRAY['notes.delete_note'] WHERE id = $1`, [envelopeId])).rejects.toThrow();

    expect((await store.retire(id, NOW))?.lifecycle).toBe("retired");
    expect(await store.pause(id, NOW)).toBeUndefined();
  });
});

describe("envelopes for the mandated and own-account modes (as-8wp.5, 0014_agent_envelope_modes.sql)", () => {
  it("ties each mode to its one founding record, keeps parent_envelope_id nullable and bound, and widens the revoked reasons", async () => {
    const hash = "d".repeat(64);
    await store.insertDefinition({
      hash,
      app: "notes",
      name: "mode_keeper",
      version: "1.0.0",
      definition: { ...DEFINITION, name: "mode_keeper", authority_modes: ["on_request", "mandated", "own_account"] },
      grantScopes: ["notes:read", "notes:write"],
      capabilityMappings: [],
      registeredBy: "svc_live",
      registeredAt: NOW,
    });
    const agentId = prefixedId("agt", NOW.getTime() + 1);
    await store.insertAgent({
      id: agentId,
      definitionHash: hash,
      app: "notes",
      name: "mode keeper",
      sponsorSub: "usr_sponsor",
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
    // A mandate, as the owner writes one: the envelope's foreign key needs it.
    const mandateId = prefixedId("mdt", NOW.getTime());
    await db.raw(
      `INSERT INTO kernel.mandate (id, chain_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256, state,
         not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at, required_roles, created_by, created_at)
       VALUES ($1, $1, 'usr_grantor', 'mode_keeper', $2, ARRAY[$3], '{}'::jsonb, $4, 'active', $5, $6, 'mch_live', $6, $5, $5, ARRAY[]::text[],
               'usr_grantor', $5)`,
      [mandateId, hash, agentId, "e".repeat(64), NOW.toISOString(), new Date(NOW.getTime() + 86_400_000).toISOString()],
    );
    const readSet = { resource_types: ["notes.note"], data_classes: ["internal" as const] };
    const base = {
      agentId,
      tenant: "default",
      capabilities: ["notes.write_note"],
      readSet,
      expiresAt: new Date(NOW.getTime() + 3600_000),
      createdAt: NOW,
      revokedAt: undefined,
      revokedReason: undefined,
    };
    const mandated = prefixedId("env", NOW.getTime() + 1);
    await store.insertEnvelope({ ...base, id: mandated, mode: "mandated", requestId: undefined, mandateId });
    expect(await store.findEnvelope(mandated)).toMatchObject({ mode: "mandated", requestId: undefined, mandateId, parentEnvelopeId: undefined });
    const own = prefixedId("env", NOW.getTime() + 2);
    await store.insertEnvelope({ ...base, id: own, mode: "own_account", requestId: undefined, parentEnvelopeId: mandated });
    expect(await store.findEnvelope(own)).toMatchObject({ mode: "own_account", parentEnvelopeId: mandated });

    // `ck_agent_envelope_authority`: a mandated row without its mandate, an own-account row with a request.
    await expect(store.insertEnvelope({ ...base, id: prefixedId("env", NOW.getTime() + 3), mode: "mandated", requestId: undefined })).rejects.toThrow(
      /ck_agent_envelope_authority/,
    );
    const requestId = prefixedId("arq", NOW.getTime() + 3);
    await store.insertRequest({ id: requestId, agentId, requesterSub: "usr_requester", app: "notes", capabilities: ["notes.write_note"], readSet, requiredRoles: [], endsAt: base.expiresAt, createdAt: NOW, revokedAt: undefined });
    await expect(store.insertEnvelope({ ...base, id: prefixedId("env", NOW.getTime() + 4), mode: "own_account", requestId })).rejects.toThrow(
      /ck_agent_envelope_authority/,
    );
    await expect(store.insertEnvelope({ ...base, id: prefixedId("env", NOW.getTime() + 5), mode: "on_request", requestId, mandateId })).rejects.toThrow(
      /ck_agent_envelope_authority/,
    );
    // `parent_envelope_id` names an envelope the kernel holds.
    await expect(
      store.insertEnvelope({ ...base, id: prefixedId("env", NOW.getTime() + 6), mode: "own_account", requestId: undefined, parentEnvelopeId: "env_01K9N0SUCHENVELOPE0000000" }),
    ).rejects.toThrow(/agent_envelope_parent_envelope_id_fkey/);

    // The widened revoked reasons, through the runtime's one updatable pair.
    expect(await store.revokeEnvelope(mandated, "replaced_wider", NOW)).toMatchObject({ revokedReason: "replaced_wider" });
    expect(await store.revokeEnvelope(own, "paused_definition", NOW)).toMatchObject({ revokedReason: "paused_definition" });
    await expect(runtime.query(`UPDATE kernel.agent_envelope SET revoked_reason = 'forgotten' WHERE id = $1`, [own])).rejects.toThrow(
      /ck_agent_envelope_revoked_reason/,
    );

    // A grantor of an active mandate stands as the requester a staged act names; anyone else does not.
    expect(await store.hasRequestFrom(agentId, "usr_grantor", NOW)).toBe(true);
    expect(await store.hasRequestFrom(agentId, "usr_stranger", NOW)).toBe(false);
    // Only inside its window: past `not_after`, or before `not_before`, a mandate the tick has not expired vouches for no one.
    expect(await store.hasRequestFrom(agentId, "usr_grantor", new Date(NOW.getTime() + 86_400_000))).toBe(false);
    expect(await store.hasRequestFrom(agentId, "usr_grantor", new Date(NOW.getTime() - 1))).toBe(false);
  });
});

// The signed grant's entry and the mitigation it authorises: what a mitigation envelope is limited to.

// The mitigation act is an entry of its own too, so a mitigation envelope's introspection could answer it, and must not.
const SLOT_GRANT = JSON.stringify({
  entries: [
    { capability: "notes.hold_note", bounds: {}, targets: [], mitigation: ["notes.release_note"] },
    { capability: "notes.release_note", bounds: { max_notes: 50 }, targets: [], mitigation: [] },
  ],
  releasable_slots: [],
});
describe("mitigation envelopes (as-8wp.8, 0015_mitigation_envelope.sql, CAP-31c)", () => {
  it("opens one for an act's recorded mitigation once its mandate ended, stands through it, and closes once revoked", async () => {
    const hash = "f".repeat(64);
    await store.insertDefinition({
      hash,
      app: "notes",
      name: "slot_keeper",
      version: "1.0.0",
      definition: { ...DEFINITION, name: "slot_keeper", authority_modes: ["mandated"] },
      grantScopes: ["notes:read", "notes:write"],
      capabilityMappings: [],
      registeredBy: "svc_live",
      registeredAt: NOW,
    });
    const agentId = prefixedId("agt", NOW.getTime() + 20);
    await store.insertAgent({
      id: agentId,
      definitionHash: hash,
      app: "notes",
      name: "slot keeper",
      sponsorSub: "usr_sponsor",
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
    const mandateId = prefixedId("mdt", NOW.getTime() + 20);
    await db.raw(
      `INSERT INTO kernel.mandate (id, chain_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256, state,
         not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at, required_roles, created_by, created_at)
       VALUES ($1, $1, 'usr_grantor', 'slot_keeper', $2, ARRAY[$3], $7::jsonb, $4, 'active', $5, $6, 'mch_live_slots', $6, $5, $5, ARRAY[]::text[],
               'usr_grantor', $5)`,
      [mandateId, hash, agentId, "e".repeat(64), NOW.toISOString(), new Date(NOW.getTime() + 86_400_000).toISOString(), SLOT_GRANT],
    );
    const readSet = { resource_types: ["notes.note"], data_classes: ["internal" as const] };
    const actEnvelope = prefixedId("env", NOW.getTime() + 20);
    await store.insertEnvelope({
      id: actEnvelope,
      agentId,
      mode: "mandated",
      requestId: undefined,
      mandateId,
      tenant: "default",
      capabilities: ["notes.hold_note"],
      readSet,
      expiresAt: new Date(NOW.getTime() + 86_400_000),
      createdAt: NOW,
      revokedAt: undefined,
      revokedReason: undefined,
    });
    // The act's reservation, as the ledger books one, recording the mitigation its mandate grants.
    const reservationId = `rsv_${prefixedId("env", NOW.getTime() + 20).slice(4)}`;
    const mitigation = { capabilities: ["notes.release_note"], target: { resource_type: "notes.note", id: "note_1" } };
    await db.raw(
      `INSERT INTO kernel.agent_ledger_reservation (id, operation_id, agent_sub, envelope_id, app, currency, amount_micro, round_deadline,
         release_after, state, correlation_id, kind, mandate_chain_id, count, payload_hash, mitigation, resolved_at)
       VALUES ($1, 'bop:tsk_slots:1:0', $2, $3, 'notes', 'XXX', 0, $4, $4, 'settled', 'cor_live', 'act', $5, 1, $6, $7::jsonb, $4)`,
      [reservationId, agentId, actEnvelope, NOW.toISOString(), mandateId, "a".repeat(64), JSON.stringify(mitigation)],
    );
    const mandates = createMandateStore(runtime);
    const stores = { agents: store, mandates };
    const at = new Date(NOW.getTime() + 60_000);

    // While the mandate stands and the agent runs, nothing is due.
    await expect(openMitigationEnvelope(stores, { reservationId, callerApp: "notes", now: at })).rejects.toMatchObject({ status: 409 });
    expect(await store.openMitigations!([mandateId])).toEqual([{ reservationId, mandateId, agentId, mitigation }]);
    // Another app learns nothing of it.
    await expect(openMitigationEnvelope(stores, { reservationId, callerApp: "crm", now: at })).rejects.toMatchObject({ status: 404 });

    await db.raw(`UPDATE kernel.mandate SET state = 'revoked', revoked_at = $2, revoked_by = 'usr_grantor' WHERE id = $1`, [mandateId, at.toISOString()]);
    const opened = await openMitigationEnvelope(stores, { reservationId, callerApp: "notes", now: at });
    expect(opened).toMatchObject({ mode: "mandated", mandateId, capabilities: ["notes.release_note"], readSet });
    // An open one is answered again.
    expect((await openMitigationEnvelope(stores, { reservationId, callerApp: "notes", now: at })).id).toBe(opened.id);
    expect(await store.mitigationReservationOf!(opened.id)).toBe(reservationId);

    // It stands through the mandate's end, limited to the act's mitigation and target; the act's own envelope does not.
    const stateStores = { agents: store, principals: createServicePrincipalStore(runtime), grants: createGrantStore(runtime), mandates };
    await store.createAgentPrincipal({ id: agentId, name: "slot keeper", clientSecretHash: "scrypt$x", clientSecretMac: "hmac-sha256$x" });
    await store.activate(agentId, NOW);
    const mitigated = await readEnvelope(stateStores, opened.id, at);
    expect(mitigated).toMatchObject({ active: true, accountableSub: "usr_grantor", mitigation: { reservationId, capabilities: ["notes.release_note"], target: mitigation.target } });
    expect((await readEnvelope(stateStores, actEnvelope, at))?.active).toBe(false);
    // Its introspection answers its own mitigation act's entry alone, for that act's caps, never the act's hold_note entry: the mitigation field is its whole authority.
    const introspected = await introspectEnvelope(stateStores, { envelopeId: opened.id, callerApp: "notes", now: at });
    expect(introspected).toMatchObject({ active: true, mitigation: { reservation_id: reservationId, capabilities: ["notes.release_note"] } });
    expect(introspected.entries?.map((entry) => [entry.capability, entry.bounds])).toEqual([["notes.release_note", { max_notes: 50 }]]);

    // Two racing opens found one authority: revoked, neither answer stands.
    await db.raw(`DELETE FROM kernel.agent_envelope WHERE id = $1`, [opened.id]);
    const pool = runtimeDatabase(db, ROLES.runtime);
    const openOn = (tx: SqlClient) =>
      openMitigationEnvelope({ agents: createAgentStore(tx), mandates: createMandateStore(tx) }, { reservationId, callerApp: "notes", now: at });
    let settled = false;
    const [first, second] = await inTransaction(pool, async (tx) => {
      const mine = await openOn(tx);
      const other = inTransaction(pool, openOn).finally(() => {
        settled = true;
      });
      await expect
        .poll(async () => settled || (await db.raw(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND l.locktype IN ('transactionid', 'tuple') AND a.datname = current_database()`)).rows.length > 0)
        .toBe(true);
      return [mine, other] as const;
    }).then(async ([mine, other]) => [mine, await other] as const);
    await store.revokeEnvelope(first.id, "revoked", at);
    expect((await readEnvelope(stateStores, second.id, at))?.active).toBe(false);

    // Revoked, the mitigation is closed: reported open no more, and never opened again.
    expect(await store.openMitigations!([mandateId])).toEqual([]);
    await expect(openMitigationEnvelope(stores, { reservationId, callerApp: "notes", now: at })).rejects.toMatchObject({ status: 409 });

    // `ck_agent_envelope_mitigation`: only a mandated envelope names a reservation.
    await expect(
      db.raw(
        `INSERT INTO kernel.agent_envelope (id, agent_id, mode, tenant, capabilities, read_set, expires_at, created_at, mitigation_reservation_id)
         VALUES ($1, $2, 'own_account', 'default', ARRAY['notes.release_note'], '{}'::jsonb, $3, $3, $4)`,
        [prefixedId("env", NOW.getTime() + 21), agentId, at.toISOString(), reservationId],
      ),
    ).rejects.toThrow(/ck_agent_envelope_mitigation/);
  });

  it("is due once a replaced mandate's replacement ends too, and is the reserving app's to open for a cross-app act", async () => {
    const hash = "c".repeat(64);
    await store.insertDefinition({
      hash,
      app: "notes",
      name: "slot_keeper",
      version: "2.0.0",
      definition: { ...DEFINITION, name: "slot_keeper", version: "2.0.0", authority_modes: ["mandated"] },
      grantScopes: ["notes:read", "notes:write"],
      capabilityMappings: [],
      registeredBy: "svc_live",
      registeredAt: NOW,
    });
    const agentId = prefixedId("agt", NOW.getTime() + 40);
    await store.insertAgent({
      id: agentId,
      definitionHash: hash,
      app: "notes",
      name: "slot keeper two",
      sponsorSub: "usr_sponsor",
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
    const first = prefixedId("mdt", NOW.getTime() + 40);
    const second = prefixedId("mdt", NOW.getTime() + 41);
    const grant = JSON.stringify({ entries: [{ capability: "crm.hold_slot", mitigation: ["crm.release_slot"] }] });
    for (const [id, predecessor, state] of [[first, null, "replaced"], [second, first, "active"]] as const) {
      await db.raw(
        `INSERT INTO kernel.mandate (id, chain_id, predecessor_id, grantor_sub, definition_name, definition_hash, agent_ids, "grant", grant_sha256, state,
           not_before, not_after, challenge_id, challenge_expires_at, challenge_spent_at, signed_at, required_roles, created_by, created_at)
         VALUES ($1, $2, $3, 'usr_grantor', 'slot_keeper', $4, ARRAY[$5], $6::jsonb, $7, $8, $9, $10, $11, $10, $9, $9, ARRAY[]::text[], 'usr_grantor', $9)`,
        [id, first, predecessor, hash, agentId, grant, "e".repeat(64), state, NOW.toISOString(), new Date(NOW.getTime() + 86_400_000).toISOString(), `mch_${id}`],
      );
    }
    // The notes agent's act on a crm capability: crm booked the reservation.
    const actEnvelope = prefixedId("env", NOW.getTime() + 40);
    await store.insertEnvelope({
      id: actEnvelope,
      agentId,
      mode: "mandated",
      requestId: undefined,
      mandateId: first,
      tenant: "default",
      capabilities: ["crm.hold_slot"],
      readSet: { resource_types: ["crm.slot"], data_classes: ["internal"] },
      expiresAt: new Date(NOW.getTime() + 86_400_000),
      createdAt: NOW,
      revokedAt: undefined,
      revokedReason: undefined,
    });
    const reservationId = `rsv_${prefixedId("env", NOW.getTime() + 40).slice(4)}`;
    const mitigation = { capabilities: ["crm.release_slot"], target: { resource_type: "crm.slot", id: "slot_1" } };
    await db.raw(
      `INSERT INTO kernel.agent_ledger_reservation (id, operation_id, agent_sub, envelope_id, app, currency, amount_micro, round_deadline,
         release_after, state, correlation_id, kind, mandate_chain_id, count, payload_hash, mitigation, resolved_at)
       VALUES ($1, 'bop:tsk_cross:1:0', $2, $3, 'crm', 'XXX', 0, $4, $4, 'settled', 'cor_live', 'act', $5, 1, $6, $7::jsonb, $4)`,
      [reservationId, agentId, actEnvelope, NOW.toISOString(), first, "a".repeat(64), JSON.stringify(mitigation)],
    );
    const stores = { agents: store, mandates: createMandateStore(runtime) };
    const at = new Date(NOW.getTime() + 60_000);
    const page = { limit: 50, offset: 0 };

    // The replacement stands: nothing is due.
    await expect(openMitigationEnvelope(stores, { reservationId, callerApp: "crm", now: at })).rejects.toMatchObject({ status: 409 });
    expect(await store.dueMitigationMandates!({ app: "crm", at }, page)).toEqual({ mandateIds: [], total: 0 });

    // The replacement ends: the chain has no active mandate, though the act's own row reads `replaced`.
    await db.raw(`UPDATE kernel.mandate SET state = 'expired' WHERE id = $1`, [second]);
    expect(await store.dueMitigationMandates!({ app: "crm", at }, page)).toEqual({ mandateIds: [first], total: 1 });
    expect(await store.openMitigations!([first], { app: "crm", at })).toEqual([{ reservationId, mandateId: first, agentId, mitigation }]);
    // The agent's own app booked nothing here.
    expect(await store.openMitigations!([first], { app: "notes", at })).toEqual([]);
    await expect(openMitigationEnvelope(stores, { reservationId, callerApp: "notes", now: at })).rejects.toMatchObject({ status: 404 });
    const opened = await openMitigationEnvelope(stores, { reservationId, callerApp: "crm", now: at });
    expect(opened).toMatchObject({ mode: "mandated", agentId, mandateId: first, capabilities: ["crm.release_slot"] });
    // Its introspection answers neither the mandate's entries nor its replacement's: the mitigation is its whole authority.
    const stateStores = { ...stores, principals: createServicePrincipalStore(runtime), grants: createGrantStore(runtime) };
    await store.createAgentPrincipal({ id: agentId, name: "slot keeper two", clientSecretHash: "scrypt$x", clientSecretMac: "hmac-sha256$x" });
    await store.activate(agentId, NOW);
    const introspected = await introspectEnvelope(stateStores, { envelopeId: opened.id, callerApp: "crm", now: at });
    expect(introspected).toMatchObject({ active: true, entries: [], mitigation: { capabilities: ["crm.release_slot"] } });
    expect(introspected).not.toHaveProperty("mandate.replacement");
    // A pause of the agent ends its envelopes but this one, which stands through it.
    await store.revokeAgentEnvelopes(agentId, "paused_definition", at);
    expect((await store.findEnvelope(opened.id))?.revokedAt).toBeUndefined();
    expect((await store.findEnvelope(actEnvelope))?.revokedReason).toBe("paused_definition");
  });
});

describe("a worker envelope's record and its orchestrator's lock (as-8wp.6, 0016_worker_envelope_bounds.sql)", () => {
  /** One open transaction as the runtime role: the unit an `open_worker_envelope` invocation runs on. */
  async function unit(): Promise<{ client: SqlClient; commit: () => Promise<void>; rollback: () => Promise<void> }> {
    const connection = await db.connect();
    await connection.query("BEGIN");
    await connection.query(`SET LOCAL ROLE ${ROLES.runtime}`);
    const end = async (statement: string) => {
      try {
        await connection.query(statement);
      } finally {
        await connection.release();
      }
    };
    return { client: { query: (text, values) => connection.query(text, values) }, commit: () => end("COMMIT"), rollback: () => end("ROLLBACK") };
  }

  async function ownAccountOrchestrator(suffix: number): Promise<{ agentId: string; envelopeId: string }> {
    const hash = String(suffix).repeat(64).slice(0, 64);
    await store.insertDefinition({
      hash,
      app: "notes",
      name: `worker_keeper_${String(suffix)}`,
      version: "1.0.0",
      definition: { ...DEFINITION, name: `worker_keeper_${String(suffix)}`, authority_modes: ["own_account"], own_account_capabilities: ["notes.list_notes"] },
      grantScopes: ["notes:read"],
      capabilityMappings: [],
      registeredBy: "svc_live",
      registeredAt: NOW,
    });
    const agentId = prefixedId("agt", NOW.getTime() + 300 + suffix);
    await store.insertAgent({
      id: agentId,
      definitionHash: hash,
      app: "notes",
      name: `worker keeper ${String(suffix)}`,
      sponsorSub: "usr_sponsor",
      maintainerSub: undefined,
      nomineeSub: undefined,
      lifecycle: "draft",
      pausedAt: undefined,
      pauseReason: undefined,
      createdBy: "usr_admin",
      createdAt: NOW,
      activatedAt: undefined,
      retiredAt: undefined,
    });
    await store.activate(agentId, NOW);
    const envelopeId = prefixedId("env", NOW.getTime() + 300 + suffix);
    await store.insertEnvelope({
      id: envelopeId,
      agentId,
      mode: "own_account",
      requestId: undefined,
      tenant: "default",
      capabilities: ["notes.list_notes"],
      readSet: { resource_types: ["notes.note"], data_classes: ["internal"] },
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: NOW,
      revokedAt: undefined,
      revokedReason: undefined,
    });
    return { agentId, envelopeId };
  }

  /** The envelope stores over one unit; the agent's principal stands as the owner's function would leave it. */
  const storesOver = (client: SqlClient) => ({
    agents: createAgentStore(client),
    principals: { findById: async (id: string) => ({ id, name: "agent", scopes: [], clientSecretHash: undefined, clientSecretMac: undefined, revokedAt: undefined, suspendedAt: undefined }) },
    grants: { listRoleNamesForSubject: async () => [] },
  });
  const open = (client: SqlClient, parentEnvelopeId: string, taskId: string) =>
    openWorkerEnvelope(storesOver(client), { parentEnvelopeId, taskId, orchestratorTaskId: "tsk_orchestrator", callerApp: "notes", now: new Date() });

  it("keeps a worker's record once per worker task, with its narrowed entries, and refuses a second record for the same task", async () => {
    const { envelopeId } = await ownAccountOrchestrator(5);
    const first = await open(runtime, envelopeId, "tsk_orchestrator:r1:c0:worker");
    expect((await open(runtime, envelopeId, "tsk_orchestrator:r1:c0:worker")).id).toBe(first.id);
    expect(await store.findWorkerEnvelope(first.id)).toMatchObject({ parentEnvelopeId: envelopeId, taskId: "tsk_orchestrator:r1:c0:worker", entries: undefined });
    const entries = [{ capability: "notes.write_note", bounds: { max_notes: 1 }, targets: [{ resource_type: "notes.note", id: "note_a", snapshot_sha256: "a".repeat(64) }] }];
    const second = await open(runtime, envelopeId, "tsk_orchestrator:r1:c1:worker");
    await expect(
      store.insertWorkerEnvelope({ envelopeId: second.id, parentEnvelopeId: envelopeId, taskId: "tsk_orchestrator:r1:c0:worker", entries, createdAt: NOW }),
    ).rejects.toThrow();
    const third = await open(runtime, envelopeId, "tsk_orchestrator:r1:c2:worker");
    expect(await store.findWorkerByTask(envelopeId, "tsk_orchestrator:r1:c2:worker")).toMatchObject({ envelopeId: third.id });
    // The runtime role inserts and reads a worker's record and never changes or deletes it.
    await expect(runtime.query(`UPDATE kernel.agent_worker_envelope SET task_id = 'x' WHERE envelope_id = $1`, [third.id])).rejects.toThrow(/permission denied/);
    await expect(runtime.query(`DELETE FROM kernel.agent_worker_envelope WHERE envelope_id = $1`, [third.id])).rejects.toThrow(/permission denied/);
  });

  it("counts an orchestrator's workers under its row lock, so two concurrent opens never pass fan-out 10", async () => {
    const { envelopeId } = await ownAccountOrchestrator(6);
    for (let n = 0; n < 9; n += 1) await open(runtime, envelopeId, `tsk_orchestrator:r1:c${String(n)}:worker`);
    const first = await unit();
    const second = await unit();
    try {
      await open(first.client, envelopeId, "tsk_orchestrator:r2:c0:worker");
      // The second waits on the orchestrator's row until the first commits, then counts its worker.
      const racing = open(second.client, envelopeId, "tsk_orchestrator:r2:c1:worker").then(
        () => "opened",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      // real time: the second's chance to reach the orchestrator's row lock before the first commits.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await first.commit();
      expect(await racing).toMatch(/worker_fanout_reached/);
    } finally {
      await second.rollback();
    }
    expect(await store.childEnvelopes(envelopeId)).toHaveLength(10);
  });
});

describe("two emergency stops at once (IDN-13)", () => {
  it("pauses a fleet while every agent is being paused, without a deadlock", async () => {
    const hash = "9".repeat(64);
    await store.insertDefinition({
      hash,
      app: "notes",
      name: "stop_racer",
      version: "1.0.0",
      definition: { ...DEFINITION, name: "stop_racer", version: "1.0.0" },
      grantScopes: ["notes:read"],
      capabilityMappings: [],
      registeredBy: "svc_live",
      registeredAt: NOW,
    });
    const ids = [prefixedId("agt", NOW.getTime() + 900), prefixedId("agt", NOW.getTime() + 901)];
    // Written highest id first, so the table's own order is not the id order.
    for (const id of [...ids].reverse()) {
      await store.insertAgent({
        id,
        definitionHash: hash,
        app: "notes",
        name: id.toLowerCase(),
        sponsorSub: "usr_sponsor",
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
      await store.activate(id, NOW);
    }
    const pool = runtimeDatabase(db, ROLES.runtime);
    let everyAgent: Promise<unknown> | undefined;
    let settled = false;
    const outcomes = await inTransaction(pool, (tx) => {
      const agents = createAgentStore(tx);
      const pause = async (id: string, at: Date) => {
        if (id === ids[1]) {
          everyAgent = inTransaction(pool, (other) => pauseAllCloudAgents(createAgentStore(other), { now: NOW })).finally(() => {
            settled = true;
          });
          everyAgent.catch(() => undefined);
          await expect
            .poll(async () => settled || (await db.raw(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND l.locktype IN ('transactionid', 'tuple') AND a.datname = current_database()`)).rows.length > 0)
            .toBe(true);
        }
        return agents.pause(id, at);
      };
      return pauseCloudAgentsOfDefinition({ ...agents, pause }, { app: "notes", definitionName: "stop_racer", actor: { sub: "usr_admin", admin: true }, now: NOW });
    });
    await everyAgent;
    expect(outcomes.map((row) => row.outcome)).toEqual(["paused", "paused"]);
  });
});
