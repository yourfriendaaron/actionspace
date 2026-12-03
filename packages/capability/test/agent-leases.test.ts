/**
 * as-8wp.6, `CAP-32`: one writer per target at the pipeline. An agent
 * task's act on the record its `resource_id_path` names takes the task's
 * fenced lease before the handler (an owner-form one after its owner check, so a
 * record outside the caller's visibility answers `404` whoever leases it);
 * another task's lease refuses it `409
 * conflict` with a denied row and nothing run; a capability with no
 * `resource_id_path`, a read, a call from no agent task and a nested call
 * take none; an app that wires no leases refuses the act `500` and logs it.
 */
import { describe, expect, it } from "vitest";
import { AgentLeaseRefused, Registry, createInvoker } from "../src/index.js";
import type { AgentAuthorityPorts, AgentLeaseStore, AgentTaskRef, InvocationMeta } from "../src/index.js";
import { captureLogger, createMemoryAgentLeaseStore } from "../src/testing.js";
import { AGENT_SUB, ENVELOPE_ID, REQUESTER_SUB, memoryEnvelope, memoryInbox } from "./agent-dispatch-helpers.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";
import { z } from "zod";

const unused = (): never => {
  throw new Error("not used by this suite");
};

const agentContext = () =>
  testContext({ principal: { sub: AGENT_SUB, type: "agent" }, acting_for: { sub: REQUESTER_SUB, type: "user" }, envelope_id: ENVELOPE_ID });

// The ports' clock, which the pipeline judges a lease by: every time here derives from it.
const NOW = testPorts().ports.now();
const TASK: AgentTaskRef = { task_id: "tsk_mine", expires_at: new Date(NOW.getTime() + 3600_000) };
const taskMeta: InvocationMeta = { ...meta, surface: "job", idempotency_key: "tsk_mine:r1:c0", agent_task: TASK };

function setup(options: { leases?: AgentLeaseStore | null; capability?: Record<string, unknown>; visibility?: boolean } = {}) {
  const leases = options.leases === null ? undefined : (options.leases ?? createMemoryAgentLeaseStore());
  const logger = captureLogger();
  const authority: AgentAuthorityPorts = {
    envelope: memoryEnvelope({
      capabilities: ["crm.rename_firm", "crm.read_firm", "crm.create_firm", "crm.prune_note"],
      read_set: { resource_types: ["crm.firm", "crm.note"], data_classes: ["internal"] },
    }),
    ledger: { reserve: unused, settle: unused, release: unused },
    inbox: memoryInbox(),
    token: { exchange: unused },
    ...(leases === undefined ? {} : { leases }),
  };
  const { ports, rec } = testPorts({ logger, agent_authority: authority });
  if (options.visibility === true) {
    // The records are in memory: no session to set, and no relation row names the caller.
    ports.visibilitySession = { begin: async () => undefined };
    ports.relations = { isRelated: async () => false };
  }
  const runs: string[] = [];
  const registry = new Registry();
  const cap = registry.define(
    descriptor({
      name: "rename_firm",
      audit_action: "crm.rename_firm",
      resource_id_path: "firm_id",
      input: z.strictObject({ firm_id: z.string().max(40), name: z.string().max(200) }),
      handler: async (input: unknown) => {
        runs.push((input as { firm_id: string }).firm_id);
        return { firm: { id: (input as { firm_id: string }).firm_id, name: "renamed" } };
      },
      // Test overrides, an absent field among them, held to the descriptor by `define()` itself.
      ...(options.capability as object),
    }),
  );
  const invoke = (input: unknown, at: InvocationMeta = taskMeta) => createInvoker(ports, { registry })(cap, input, agentContext(), at);
  return { leases: leases as ReturnType<typeof createMemoryAgentLeaseStore> | undefined, logger, rows: rec.rows, runs, invoke };
}

describe("one writer per target at the pipeline (CAP-32)", () => {
  it("takes the task's lease before the handler, at a fence that rises on each acquire", async () => {
    const { leases, runs, invoke } = setup();
    await invoke({ firm_id: "frm_01", name: "Northwind" });
    await invoke({ firm_id: "frm_01", name: "Northwind II" }, { ...taskMeta, idempotency_key: "tsk_mine:r2:c0" });
    expect(runs).toEqual(["frm_01", "frm_01"]);
    expect(leases?.acquires.map((one) => [one.task_id, one.resource_id, one.verdict])).toEqual([
      ["tsk_mine", "frm_01", { ok: true, fence: 1 }],
      ["tsk_mine", "frm_01", { ok: true, fence: 2 }],
    ]);
    expect(leases?.rows()[0]?.expires_at).toEqual(TASK.expires_at);
  });

  it("refuses a second task's act on a leased target 409, writing a denied row and running nothing", async () => {
    const { leases, rows, runs, invoke } = setup();
    await leases?.acquire({ resource_type: "crm.firm", resource_id: "frm_01", task_id: "tsk_other", expires_at: TASK.expires_at, now: NOW });
    const refused = invoke({ firm_id: "frm_01", name: "Northwind" });
    await expect(refused).rejects.toBeInstanceOf(AgentLeaseRefused);
    await expect(refused).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(runs).toEqual([]);
    expect(rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "business_rule" });
    // Another target is free.
    await invoke({ firm_id: "frm_02", name: "Southwind" });
    expect(runs).toEqual(["frm_02"]);
  });

  it("takes no lease for a capability with no resource_id_path, a read, a call from no agent task, or no agent", async () => {
    const plain = setup({ capability: { resource_id_path: undefined, input: z.strictObject({ firm_id: z.string().max(40), name: z.string().max(200) }) } });
    await plain.invoke({ firm_id: "frm_01", name: "Northwind" });
    expect(plain.leases?.acquires).toEqual([]);

    const read = setup({ capability: { name: "read_firm", audit_action: "crm.read_firm", side_effects: ["read"], idempotency: undefined, concurrency: undefined, reversal: undefined } });
    await read.invoke({ firm_id: "frm_01", name: "x" });
    expect(read.leases?.acquires).toEqual([]);

    const untasked = setup();
    await untasked.invoke({ firm_id: "frm_01", name: "Northwind" }, { ...meta, idempotency_key: "k1" });
    expect(untasked.leases?.acquires).toEqual([]);
  });

  it("refuses an agent task's act on a target 500 when the app wires no leases, and logs agent_leases_unwired", async () => {
    const { logger, runs, invoke } = setup({ leases: null });
    await expect(invoke({ firm_id: "frm_01", name: "Northwind" })).rejects.toMatchObject({ code: "internal_error" });
    expect(runs).toEqual([]);
    logger.expectEvent("agent_leases_unwired", { capability: "rename_firm" });
    expect(JSON.stringify(logger.lines)).not.toContain(REQUESTER_SUB);
  });
});

describe("a lease never answers for a record outside the caller's visibility (AUTHZ-04, CAP-32)", () => {
  /** An owner-form note: its owner is in the returned record, so visibility is held only after the handler. */
  const ownedNote = (owner: string) => ({
    name: "prune_note",
    audit_action: "crm.prune_note",
    resource_type: "crm.note",
    resource_id_path: "note_id",
    visibility: { owner: "owner_sub" },
    input: z.strictObject({ note_id: z.string().max(40) }),
    output: z.object({ note_id: z.string(), owner_sub: z.string() }),
    handler: async (input: unknown) => ({ note_id: (input as { note_id: string }).note_id, owner_sub: owner }),
  });

  it("answers 404, not 409, to a caller who cannot see a record another task leases", async () => {
    const { leases, rows, invoke } = setup({ capability: ownedNote("usr_someone_else"), visibility: true });
    await leases?.acquire({ resource_type: "crm.note", resource_id: "nte_01", task_id: "tsk_other", expires_at: TASK.expires_at, now: NOW });
    await expect(invoke({ note_id: "nte_01" })).rejects.toMatchObject({ code: "not_found", status: 404 });
    // No lease was asked for on its behalf.
    expect(leases?.acquires.filter((one) => one.task_id === TASK.task_id)).toEqual([]);
    expect(rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("still refuses 409 a caller who can see the record while another task leases it, its handler's writes taken back", async () => {
    const { leases, rows, invoke } = setup({ capability: ownedNote(REQUESTER_SUB), visibility: true });
    await leases?.acquire({ resource_type: "crm.note", resource_id: "nte_01", task_id: "tsk_other", expires_at: TASK.expires_at, now: NOW });
    await expect(invoke({ note_id: "nte_01" })).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "business_rule" });
    expect(rows.some((row) => row.result === "success")).toBe(false);
  });

  it("answers 404, not 409, under the relation form, whose check comes before the lease", async () => {
    const { leases, invoke } = setup({ capability: { visibility: { resource: "crm.firm", relation: ["owner"], id: "firm_id" } }, visibility: true });
    await leases?.acquire({ resource_type: "crm.firm", resource_id: "frm_01", task_id: "tsk_other", expires_at: TASK.expires_at, now: NOW });
    await expect(invoke({ firm_id: "frm_01", name: "Northwind" })).rejects.toMatchObject({ status: 404 });
    expect(leases?.acquires.filter((one) => one.task_id === TASK.task_id)).toEqual([]);
  });
});
