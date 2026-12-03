/**
 * What every `AgentStore` answers (as-fsy.3, as-fsy.4, as-8wp.6, `IDN-13`),
 * run against the memory store the unit tests use (`agent-store.test.ts`)
 * and the SQL store as the runtime role (`live/agent-store.test.ts`), so the
 * fake cannot drift from the store it stands in for. A definition registers
 * once; an agent is inserted in draft and every lifecycle change is one
 * conditional write a repeat leaves alone; a request and an envelope stand
 * until one revocation. Each case names its own rows, so the cases share a
 * database: what reads every row is checked on the case's own rows.
 */

import { describe, expect, it } from "vitest";
import type { AgentDefinitionRow, AgentEnvelopeRow, AgentStore, CloudAgentRow } from "../src/db/agents/store.js";
import { prefixedId } from "../src/id/ulid.js";
import { DEFINITION } from "./agent-fixture.js";

const NOW = new Date("2026-05-08T18:54:00.000Z");
const LATER = new Date(NOW.getTime() + 60_000);
const READ_SET = { resource_types: ["notes.note"], data_classes: ["internal" as const] };

let issued = 0;
/** A fresh id or hash for this run: the cases share one database where the store is SQL. */
function next(prefix: "agt" | "arq" | "env"): string {
  issued += 1;
  return prefixedId(prefix, NOW.getTime() + issued);
}
function hash(): string {
  issued += 1;
  return issued.toString(16).padStart(64, "a");
}

function definition(name: string, version = "1.0.0", grantScopes = ["notes:read", "notes:write"]): AgentDefinitionRow {
  return {
    hash: hash(),
    app: "notes",
    name,
    version,
    definition: { ...DEFINITION, name, version },
    grantScopes,
    capabilityMappings: [],
    registeredBy: "svc_contract",
    registeredAt: NOW,
  };
}

function agent(definitionHash: string, fields: Partial<CloudAgentRow> = {}): CloudAgentRow {
  return {
    id: next("agt"),
    definitionHash,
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
    ...fields,
  };
}

function ownAccountEnvelope(agentId: string, fields: Partial<AgentEnvelopeRow> = {}): AgentEnvelopeRow {
  return {
    id: next("env"),
    agentId,
    mode: "own_account",
    requestId: undefined,
    tenant: "default",
    capabilities: ["notes.list_notes"],
    readSet: READ_SET,
    expiresAt: new Date(NOW.getTime() + 3600_000),
    createdAt: NOW,
    revokedAt: undefined,
    revokedReason: undefined,
    ...fields,
  };
}

/** The suite, against the store `open` builds; `open` runs once per case. */
export function describeAgentStore(label: string, open: () => AgentStore | Promise<AgentStore>): void {
  describe(`${label}: the agent store`, () => {
    it("registers a definition once by its hash, and once per app, name and version", async () => {
      const store = await open();
      const row = definition("contract_once");
      expect(await store.insertDefinition(row)).toBe(true);
      expect(await store.insertDefinition(row)).toBe(false);
      expect(await store.insertDefinition({ ...row, hash: hash() })).toBe(false);
      expect(await store.findDefinition(row.hash)).toMatchObject({ app: "notes", version: "1.0.0", grantScopes: ["notes:read", "notes:write"], definition: row.definition });
      expect(await store.findDefinition(hash())).toBeUndefined();
    });

    it("inserts an agent in draft and changes its lifecycle only by conditional writes a repeat leaves alone", async () => {
      const store = await open();
      const row = definition("contract_lifecycle");
      await store.insertDefinition(row);
      const inserted = agent(row.hash, { lifecycle: "active", activatedAt: NOW });
      await store.insertAgent(inserted);
      const id = inserted.id;
      expect(await store.findAgent(id)).toMatchObject({ lifecycle: "draft", activatedAt: undefined, sponsorSub: "usr_sponsor" });
      expect(await store.agentsSponsoredBy("usr_sponsor")).toContain(id);

      // The principal takes the definition's grant, once.
      expect(await store.createAgentPrincipal({ id, name: "note tidier", clientSecretHash: "scrypt$x", clientSecretMac: "hmac-sha256$x" })).toMatchObject({
        id,
        scopes: ["notes:read", "notes:write"],
      });
      expect(await store.createAgentPrincipal({ id, name: "again", clientSecretHash: "scrypt$y", clientSecretMac: "hmac-sha256$y" })).toBeUndefined();

      expect(await store.activate(id, NOW)).toMatchObject({ lifecycle: "active", activatedAt: NOW });
      expect(await store.activate(id, NOW)).toBeUndefined();
      expect(await store.pause(id, NOW)).toMatchObject({ pausedAt: NOW, pauseReason: "paused" });
      expect(await store.pause(id, NOW)).toBeUndefined();
      // A person's pause stands through the sponsor's departure; no resume without a sponsor.
      expect(await store.removeSponsor(id, NOW)).toMatchObject({ sponsorSub: undefined, pauseReason: "paused" });
      expect(await store.removeSponsor(id, NOW)).toBeUndefined();
      expect(await store.resume(id)).toBeUndefined();
      expect(await store.nominate(id, "usr_nominee")).toMatchObject({ nomineeSub: "usr_nominee" });
      expect(await store.acceptSponsorship(id, "usr_other")).toBeUndefined();
      expect(await store.acceptSponsorship(id, "usr_nominee")).toMatchObject({ sponsorSub: "usr_nominee", nomineeSub: undefined, pauseReason: "paused" });
      expect(await store.resume(id)).toMatchObject({ pausedAt: undefined, pauseReason: undefined });
      expect(await store.agentsSponsoredBy("usr_nominee")).toContain(id);

      // The sponsor's departure alone pauses with its own reason, which the nominee's acceptance lifts.
      await store.removeSponsor(id, LATER);
      expect(await store.findAgent(id)).toMatchObject({ pausedAt: LATER, pauseReason: "sponsor_left" });
      await store.nominate(id, "usr_third");
      expect(await store.acceptSponsorship(id, "usr_third")).toMatchObject({ sponsorSub: "usr_third", pausedAt: undefined, pauseReason: undefined });

      expect(await store.retire(id, NOW)).toMatchObject({ lifecycle: "retired", retiredAt: NOW });
      expect(await store.retire(id, NOW)).toBeUndefined();
      expect(await store.pause(id, NOW)).toBeUndefined();
      expect(await store.nominate(id, "usr_late")).toBeUndefined();
      expect(await store.findAgent(next("agt"))).toBeUndefined();
    });

    it("keeps a request and its envelope until one revocation", async () => {
      const store = await open();
      const row = definition("contract_request");
      await store.insertDefinition(row);
      const inserted = agent(row.hash);
      await store.insertAgent(inserted);
      await store.activate(inserted.id, NOW);
      const requestId = next("arq");
      const endsAt = new Date(NOW.getTime() + 24 * 3600_000);
      await store.insertRequest({
        id: requestId,
        agentId: inserted.id,
        requesterSub: "usr_requester",
        app: "notes",
        capabilities: ["notes.write_note"],
        readSet: READ_SET,
        requiredRoles: ["notes.user"],
        endsAt,
        createdAt: NOW,
        revokedAt: undefined,
      });
      expect(await store.findRequest(requestId)).toMatchObject({ agentId: inserted.id, requesterSub: "usr_requester", requiredRoles: ["notes.user"], endsAt });
      expect(await store.hasRequestFrom(inserted.id, "usr_requester", NOW)).toBe(true);
      expect(await store.hasRequestFrom(inserted.id, "usr_stranger", NOW)).toBe(false);

      const envelope = ownAccountEnvelope(inserted.id, { mode: "on_request", requestId, capabilities: ["notes.write_note"], expiresAt: endsAt });
      await store.insertEnvelope(envelope);
      expect(await store.findEnvelope(envelope.id)).toMatchObject({ mode: "on_request", requestId, capabilities: ["notes.write_note"], revokedAt: undefined });
      expect(await store.revokeEnvelope(envelope.id, "take_over", NOW)).toMatchObject({ revokedAt: NOW, revokedReason: "take_over" });
      expect(await store.revokeEnvelope(envelope.id, "revoked", LATER)).toBeUndefined();
      expect(await store.findEnvelope(envelope.id)).toMatchObject({ revokedAt: NOW, revokedReason: "take_over" });
      expect(await store.findEnvelope(next("env"))).toBeUndefined();
    });

    it("lists a definition's active agents across versions, reads an orchestrator's workers and ends an agent's envelopes", async () => {
      const store = await open();
      const name = "contract_fleet";
      const ids: string[] = [];
      for (const version of ["1.0.0", "2.0.0"]) {
        const row = definition(name, version, ["notes:read"]);
        await store.insertDefinition(row);
        for (const active of [true, false]) {
          const inserted = agent(row.hash);
          await store.insertAgent(inserted);
          if (active) await store.activate(inserted.id, NOW);
          ids.push(inserted.id);
        }
      }
      const active = [ids[0] ?? "", ids[2] ?? ""];
      expect((await store.activeAgentsOfDefinition("notes", name)).map((row) => row.id)).toEqual([...active].sort());
      expect(await store.activeAgentsOfDefinition("notes", "contract_no_such_definition")).toEqual([]);
      // Another app's definition of the same name is another fleet.
      expect(await store.activeAgentsOfDefinition("crm", name)).toEqual([]);

      const agentId = active[0] ?? "";
      const parent = ownAccountEnvelope(agentId);
      await store.insertEnvelope(parent);
      const workers = [ownAccountEnvelope(agentId, { parentEnvelopeId: parent.id }), ownAccountEnvelope(agentId, { parentEnvelopeId: parent.id })];
      for (const worker of workers) await store.insertEnvelope(worker);
      expect((await store.childEnvelopes(parent.id)).map((row) => row.id)).toEqual(workers.map((row) => row.id));
      expect(await store.childEnvelopes(workers[0]?.id ?? "")).toEqual([]);

      await store.revokeEnvelope(workers[0]?.id ?? "", "revoked", NOW);
      expect(await store.revokeAgentEnvelopes(agentId, "paused_definition", NOW)).toBe(2);
      expect(await store.revokeAgentEnvelopes(agentId, "paused_definition", NOW)).toBe(0);
      expect((await store.findEnvelope(parent.id))?.revokedReason).toBe("paused_definition");
      expect((await store.findEnvelope(workers[0]?.id ?? ""))?.revokedReason).toBe("revoked");
    });

    it("lists every agent in id order with its pinned version, and pauses each active unpaused agent once", async () => {
      const store = await open();
      const row = definition("contract_registry", "3.1.0", ["notes:read"]);
      await store.insertDefinition(row);
      const ids = { draft: "", active: "", sponsorless: "", retired: "" };
      for (const state of ["draft", "active", "sponsorless", "retired"] as const) {
        const inserted = agent(row.hash, state === "active" ? { maintainerSub: "usr_maintainer" } : {});
        await store.insertAgent(inserted);
        if (state !== "draft") await store.activate(inserted.id, NOW);
        if (state === "sponsorless") await store.removeSponsor(inserted.id, NOW);
        if (state === "retired") await store.retire(inserted.id, NOW);
        ids[state] = inserted.id;
      }

      const listed = await store.listAgents();
      const listedIds = listed.map((entry) => entry.agent.id);
      expect(listedIds).toEqual([...listedIds].sort());
      expect(listedIds).toEqual(expect.arrayContaining(Object.values(ids)));
      expect(listed.find((entry) => entry.agent.id === ids.active)).toMatchObject({
        version: "3.1.0",
        agent: { lifecycle: "active", maintainerSub: "usr_maintainer" },
      });

      const presses = (await Promise.all([store.pauseAllActive(LATER), store.pauseAllActive(LATER)])).flat();
      // The active agent is paused by exactly one press, at the press's instant.
      expect(presses.filter((paused) => paused.id === ids.active)).toMatchObject([{ pausedAt: LATER, pauseReason: "paused" }]);
      expect(presses.every((paused) => paused.lifecycle === "active" && paused.pauseReason === "paused")).toBe(true);
      // An agent paused already keeps its pause and reason; a draft and a retired agent are left alone.
      const untouched = [ids.sponsorless, ids.draft, ids.retired];
      expect(presses.filter((paused) => untouched.includes(paused.id))).toEqual([]);
      expect(await store.findAgent(ids.sponsorless)).toMatchObject({ pauseReason: "sponsor_left", pausedAt: NOW });
      expect(await store.findAgent(ids.draft)).toMatchObject({ lifecycle: "draft", pausedAt: undefined });
      expect(await store.findAgent(ids.retired)).toMatchObject({ lifecycle: "retired", pausedAt: undefined });
      expect(await store.pauseAllActive(LATER)).toEqual([]);
    });
  });
}
