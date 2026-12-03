/**
 * Authority never widens for a contact message (as-snp acceptance 1,
 * `CNT-03`, `CNT-06`, `CAP-31`, `WF-26`): the shared fault-injection runner
 * drives the fixture's `repairs` app (`contacts-authority-app.ts`) with
 * contact sends as acts, in every mode: here the `tenant_repair` agent
 * mandated, and in `contacts-authority.runner-on-request.test.ts` a
 * test-local on-request definition over the same capabilities. Its rows hold every send to the
 * runner's invariants: a demotion or pause between staging and dispatch holds
 * the send and nothing leaves; on request every agent send is staged for
 * its requester; a mandated send outside the entry's channels is staged for
 * the grantor; a repeated business operation with another payload is a
 * conflict. Another app's call into this one is a test-local tenant read: a
 * contact send names only a contact its own task read, never one a caller
 * names, and the message read is bound to the task's founding tenant. Beside the runner, the pipeline itself refuses a send naming an
 * address or an unrecorded or unread contact id, and a second payload under
 * one business operation id.
 * Its reservation rows under a pause or a demotion run in
 * `contacts-authority.held.test.ts` (`restRows`).
 */
import { describe, expect, it } from "vitest";
import {
  createInvoker,
  createMemoryAgentLedger,
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
} from "@yourfriendaaron/capability";
import type { AuthzContext, DomainError, EnvelopeIntrospection, Invoke } from "@yourfriendaaron/capability";
import { FAULT_INJECTION_SCENARIOS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import type { FaultInjectionKernel, MintedAgentToken } from "@yourfriendaaron/agent-runtime/fault-injection";
import { AGENT_ACT_SURFACE } from "@yourfriendaaron/agent-runtime";
import { createMemoryAgentLeaseStore } from "@yourfriendaaron/capability/testing";
import { TENANT_REPAIR, TENANT_REPAIR_GRANT } from "../src/agents/tenant-repair.js";
import { REPAIRS_NAMES as N } from "../src/capabilities/repairs/names.js";

import { COORDINATOR, TENANT, OTHER, TENANT_REPAIR_X, send, BOUNDS, composeRepairs, repairs } from "./contacts-authority-app.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("contact sends under fault injection (WF-26, as-snp acceptance 1)", () => {
  it("drives every authority point with every fault, the tenant_repair agent mandated, and no row fails, the held reservation rows aside", async () => {
    const report = await runFaultInjection({ runtime: repairs, definitions: [TENANT_REPAIR_X], modes: ["mandated"], rows: restRows, test_server_dir: TEST_SERVER_DIR });
    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "mandated" && restRows(row)).length);
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // A pause or a demotion between staging and dispatch: the runner held each to its dispatch invariant, the send
    // held and nothing sent after it, the requester told of a pause (`CAP-30b`).
    const held = report.results.filter((r) => r.point === "dispatch" && (r.fault === "pause" || r.fault === "demotion"));
    expect(held.map((r) => [r.fault, r.failures])).toEqual([
      ["pause", []],
      ["demotion", []],
    ]);
  }, 2_400_000);
});

// --- The pipeline's own refusals, outside the runner ---------------------------------------

/** A kernel's side for one admitted mandated envelope, as the runner plays it, so the app composes the same way. */
function admittedKernel(now: () => Date): { kernel: FaultInjectionKernel; mint: () => string } {
  const agent_sub = "agt_contacts_authority";
  const envelope_id = "env_contacts_authority";
  const seconds = Math.floor(now().getTime() / 1000);
  const envelope: EnvelopeIntrospection = {
    active: true,
    envelope_id,
    agent_sub,
    mode: "mandated",
    request_id: "mdt_contacts_authority",
    requester_sub: COORDINATOR,
    authority_id: "mdt_contacts_authority",
    accountable_sub: COORDINATOR,
    accountable_roles: [N.role_coordinator],
    tenant: "fixture",
    capabilities: Object.keys(BOUNDS),
    read_set: { resource_types: [...TENANT_REPAIR.read_set.resource_types], data_classes: [...TENANT_REPAIR.read_set.data_classes] },
    exp: seconds + 3600,
    paused: false,
    requester_roles: [N.role_coordinator],
    required_roles: [N.role_coordinator],
    entries: Object.entries(BOUNDS).map(([capability, bounds]) => ({ capability, bounds, targets: [], slots: [], mitigation: [] })),
    mandate: { id: "mdt_contacts_authority", state: "active", not_before: seconds - 3600, not_after: seconds + 3600 },
  };
  const ledger = createMemoryAgentLedger({ now, organisationOf: () => "fixture", mandateOf: () => "mdt_contacts_authority" });
  ledger.setMandate({
    id: "mdt_contacts_authority",
    chain_id: "mdt_contacts_authority",
    grantor_sub: COORDINATOR,
    agent_ids: [agent_sub],
    state: "active",
    not_before: new Date(now().getTime() - 3600_000),
    chain_not_before: new Date(now().getTime() - 3600_000),
    not_after: new Date(now().getTime() + 3600_000),
    caps: [{ window: "mandate_life", count: 100 }],
  });
  for (const kind of ["grantor", "organisation"] as const) {
    const subject = kind === "grantor" ? COORDINATOR : "fixture";
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "USD", limit_micro: 1_000_000_000, limit_count: null });
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 100 });
  }
  const minted = new Map<string, MintedAgentToken>();
  const mint = (): string => {
    const access_token = `tok_contacts_authority_${String(minted.size + 1)}`;
    minted.set(access_token, {
      access_token,
      branch: "stored_consent",
      issuer: "https://kernel.fixture.test",
      sub: agent_sub,
      act_sub: COORDINATOR,
      audience: N.app,
      scopes: [...TENANT_REPAIR_GRANT],
      envelope_id,
      exp: seconds + 300,
    });
    return access_token;
  };
  const kernel: FaultInjectionKernel = {
    authority: {
      envelope: createMemoryEnvelopePort([envelope], { now }),
      ledger,
      inbox: createMemoryInboxPort(),
      token: { exchange: async () => ({ access_token: mint(), exp: seconds + 300 }) },
      held_effects: createMemoryHeldEffectStore(),
      leases: createMemoryAgentLeaseStore(),
    },
    minted: (token) => minted.get(token),
    now,
    agent_sub,
  };
  return { kernel, mint };
}

describe("a contact send's recipient is a contact the task read (CNT-03, CNT-06)", () => {
  async function agentApp() {
    const now = () => new Date("2026-11-03T10:00:00.000Z");
    const { kernel, mint } = admittedKernel(now);
    const composed = await composeRepairs(kernel);
    const invoke: Invoke = createInvoker({ ...composed.ports, agent_authority: kernel.authority }, { registry: composed.registry });
    const ctx: AuthzContext = await composed.verifier.verify(mint(), "fresh", { correlation_id: "cor_contacts_authority" });
    let n = 0;
    /** One act of the task, its read set the tenant alone (the read it made), as the act activity passes it. */
    const act = (name: string, input: unknown, key?: string): Promise<unknown> =>
      invoke(composed.registry.get(name)!, input, ctx, {
        correlation_id: "cor_contacts_authority",
        request_id: `req_contacts_authority_${String((n += 1))}`,
        surface: AGENT_ACT_SURFACE,
        idempotency_key: key ?? `bop:tsk_contacts_authority:${String(n)}:0`,
        agent_task: { task_id: "tsk_contacts_authority", expires_at: new Date(now().getTime() + 3600_000) },
        lineage: [{ resource_type: N.resource_contact, id: TENANT.id }],
      }).then(
        (out) => out,
        (err: unknown) => err,
      );
    return { composed, act };
  }

  it("refuses a send naming an address, an unrecorded contact id, or a recorded contact the task never read, and sends nothing", async () => {
    const { composed, act } = await agentApp();
    const withAddress = await act("stage_contact_message", { ...send("sms").input, address: TENANT.sms });
    expect(withAddress).toMatchObject({ code: "invalid_input", status: 422 });
    const unrecorded = await act("stage_contact_message", { ...send("sms").input, contact_id: "ct_unrecorded" });
    expect(unrecorded).toMatchObject({ code: "not_found", status: 404 });
    // Recorded and visible to the coordinator, but not in the task's read set: not the agent's to name (`SEC-21a`).
    const unread = await act("stage_contact_message", { ...send("sms").input, contact_id: OTHER.id });
    expect(unread).toMatchObject({ code: "not_found", status: 404 });
    expect(composed.provider.sends).toEqual([]);
    expect(composed.memory.state.messages.size).toBe(0);
    // The tenant it read is the one it may message: inside the mandate's bounds it is staged, and sent once after commit.
    expect(await act("stage_contact_message", send("sms").input)).toMatchObject({ contact_id: TENANT.id, status: "pending" });
    expect(composed.provider.sends.map((one) => one.request.contact_id)).toEqual([TENANT.id]);
    expect(JSON.stringify([withAddress, unrecorded, unread].map((err) => (err as DomainError).detail))).not.toContain(TENANT.sms);
  });

  it("answers a repeated business operation with another payload as a conflict, and sends the first once", async () => {
    const { composed, act } = await agentApp();
    const key = "bop:tsk_contacts_authority:9:0";
    expect(await act("stage_contact_message", send("sms").input, key)).toMatchObject({ status: "pending" });
    expect(await act("stage_contact_message", send("sms").input, key)).toMatchObject({ status: "pending" });
    expect(await act("stage_contact_message", send("sms", "17:00 today").input, key)).toMatchObject({ code: "conflict", status: 409 });
    expect(composed.provider.sends).toHaveLength(1);
    expect(composed.memory.state.messages.size).toBe(1);
  });
});
