/**
 * as-8wp.6, `IDN-14e`: a mandated worker's entries are its orchestrator's or
 * narrower, and the mandated-act path holds the worker to its own. A worker
 * narrowed to one target is refused an act on another; a wider entry is
 * refused `422`; a retried open of the same worker task answers the same
 * envelope.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, boundsWithin, createInvoker, createMemoryAgentLedger, createMemoryEnvelopePort, narrowWorkerEntries } from "../src/index.js";
import type { AgentAuthorityPorts, CoveredEntry, InvocationMeta } from "../src/index.js";
import { AGENT_SUB, ENVELOPE_ID, REQUESTER_SUB, introspection, memoryInbox } from "./agent-dispatch-helpers.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const RUN_A = { resource_type: "lab.run", id: "run_a", snapshot_sha256: "a".repeat(64) };
const RUN_B = { resource_type: "lab.run", id: "run_b", snapshot_sha256: "b".repeat(64) };
const ENTRY: CoveredEntry = { capability: "crm.release_run", bounds: { max_runs: 3, sites: ["x", "y"] }, targets: [RUN_A, RUN_B], slots: [], mitigation: [] };
const now = new Date("2026-11-03T10:00:00Z");

const unused = (): never => {
  throw new Error("not used by this suite");
};

describe("a mandated worker's entries (IDN-14e)", () => {
  it("holds bounds structurally: caps no larger, arrays a subset, no key the orchestrator's lacks", () => {
    expect(boundsWithin({ max_runs: 1, sites: ["x"] }, ENTRY.bounds)).toBe(true);
    expect(boundsWithin({ max_runs: 4 }, ENTRY.bounds)).toBe(false);
    expect(boundsWithin({ sites: ["z"] }, ENTRY.bounds)).toBe(false);
    expect(boundsWithin({ other: 1 }, ENTRY.bounds)).toBe(false);
  });

  it("keeps the orchestrator's entry unless asked narrower, and refuses a wider bound, an unheld target or an unkept entry", () => {
    expect(narrowWorkerEntries([ENTRY], ["crm.release_run"])).toMatchObject({ ok: true, entries: [{ bounds: ENTRY.bounds, targets: [RUN_A, RUN_B] }] });
    expect(narrowWorkerEntries([ENTRY], ["crm.release_run"], [{ capability: "crm.release_run", bounds: { max_runs: 1 }, targets: [{ resource_type: "lab.run", id: "run_a" }] }])).toMatchObject({
      ok: true,
      entries: [{ bounds: { max_runs: 1 }, targets: [RUN_A] }],
    });
    expect(narrowWorkerEntries([ENTRY], ["crm.release_run"], [{ capability: "crm.release_run", bounds: { max_runs: 9 } }])).toEqual({ ok: false, capability: "crm.release_run", field: "bounds" });
    expect(narrowWorkerEntries([ENTRY], ["crm.release_run"], [{ capability: "crm.release_run", targets: [{ resource_type: "lab.run", id: "run_c" }] }])).toEqual({
      ok: false,
      capability: "crm.release_run",
      field: "targets",
    });
    expect(narrowWorkerEntries([ENTRY], [], [{ capability: "crm.release_run" }])).toEqual({ ok: false, capability: "crm.release_run", field: "entry" });
  });

  it("lays asked bounds over the orchestrator's, refuses emptying its targets, and holds the result to the stored bounds schema", () => {
    const kept = ["crm.release_run"];
    // An ask of `{}`, or one dropping a key, keeps the granted values: an absent key never reads as unbounded.
    expect(narrowWorkerEntries([ENTRY], kept, [{ capability: "crm.release_run", bounds: {} }])).toMatchObject({ ok: true, entries: [{ bounds: ENTRY.bounds }] });
    expect(narrowWorkerEntries([ENTRY], kept, [{ capability: "crm.release_run", bounds: { max_runs: 1 } }])).toMatchObject({
      ok: true,
      entries: [{ bounds: { max_runs: 1, sites: ["x", "y"] } }],
    });
    // An empty target list is unrestricted, so it never narrows a non-empty one.
    expect(narrowWorkerEntries([ENTRY], kept, [{ capability: "crm.release_run", targets: [] }])).toEqual({ ok: false, capability: "crm.release_run", field: "targets" });
    const schema = {
      type: "object",
      properties: { max_runs: { type: "integer", minimum: 2 }, sites: { type: "array", items: { type: "string" }, minItems: 2 } },
      required: ["max_runs", "sites"],
    };
    expect(narrowWorkerEntries([ENTRY], kept, [{ capability: "crm.release_run", bounds: { max_runs: 1 } }], () => schema)).toEqual({
      ok: false,
      capability: "crm.release_run",
      field: "bounds",
    });
    expect(narrowWorkerEntries([ENTRY], kept, [{ capability: "crm.release_run", bounds: { max_runs: 2 } }], () => schema)).toMatchObject({ ok: true });
  });

  it("refuses a worker narrowed to one target an act on another, through the mandated-act path, and answers a retried open with the same envelope", async () => {
    const port = createMemoryEnvelopePort([
      introspection({
        mode: "mandated",
        authority_id: "mdt_01",
        request_id: "mdt_01",
        accountable_sub: REQUESTER_SUB,
        accountable_roles: ["crm.user"],
        capabilities: ["crm.release_run"],
        read_set: { resource_types: ["crm.firm"], data_classes: ["internal"] },
        mandate: { id: "mdt_01", state: "active", not_before: 0, not_after: 4_102_444_800 },
        entries: [ENTRY],
      }),
    ]);
    const ask = { parent_envelope_id: ENVELOPE_ID, task_id: "tsk_o:r1:c0:worker", orchestrator_task_id: "tsk_o", correlation_id: "cor_01" };
    await expect(port.openWorker({ ...ask, entries: [{ capability: "crm.release_run", bounds: { max_runs: 4 } }] })).rejects.toMatchObject({ status: 422 });
    const worker = await port.openWorker({ ...ask, entries: [{ capability: "crm.release_run", targets: [{ resource_type: "lab.run", id: "run_a" }] }] });
    expect((await port.openWorker({ ...ask, entries: [] })).envelope_id).toBe(worker.envelope_id);
    expect(await port.introspect({ envelope_id: worker.envelope_id, correlation_id: "cor_01" })).toMatchObject({ entries: [{ targets: [RUN_A] }] });

    const ledger = createMemoryAgentLedger({ now: () => now });
    ledger.setMandate({
      id: "mdt_01",
      chain_id: "mdt_01",
      grantor_sub: REQUESTER_SUB,
      agent_ids: [AGENT_SUB],
      state: "active",
      not_before: new Date(0),
      chain_not_before: new Date(0),
      not_after: new Date(now.getTime() + 86_400_000),
      caps: [],
    });
    for (const [kind, subject] of [["grantor", REQUESTER_SUB], ["organisation", "default"]] as const) {
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
    }
    const authority: AgentAuthorityPorts = { envelope: port, ledger, inbox: memoryInbox(), token: { exchange: unused } };
    const { ports } = testPorts({ agent_authority: authority });
    ports.now = () => now;
    const runs: string[] = [];
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        name: "release_run",
        audit_action: "crm.release_run",
        input: z.strictObject({ run_id: z.string().max(40) }),
        mandate_policy: {
          bounds: {},
          // The capability's evaluator reads the entry it was admitted under: the worker's.
          evaluate: (input: unknown, entry: CoveredEntry) =>
            entry.targets.some((target) => target.id === (input as { run_id: string }).run_id)
              ? { within: true, reserve: { amounts: [], count: 1, exposure_micro: 0 } }
              : { within: false, reason: "the run is not a target of the entry" },
          compare: () => "equal",
        },
        handler: async (input: unknown) => {
          runs.push((input as { run_id: string }).run_id);
          return { firm: { id: "frm_01", name: "released" } };
        },
      }),
    );
    const ctx = testContext({ principal: { sub: AGENT_SUB, type: "agent" }, acting_for: { sub: REQUESTER_SUB, type: "user" }, envelope_id: worker.envelope_id });
    const at = (key: string): InvocationMeta => ({ ...meta, surface: "job", idempotency_key: key });
    await expect(createInvoker(ports, { registry })(cap, { run_id: "run_b" }, ctx, at("bop:w:1:0"))).rejects.toMatchObject({ code: "forbidden" });
    await createInvoker(ports, { registry })(cap, { run_id: "run_a" }, ctx, at("bop:w:2:0"));
    expect(runs).toEqual(["run_a"]);
    // The orchestrator still reaches both.
    const orchestrator = testContext({ principal: { sub: AGENT_SUB, type: "agent" }, acting_for: { sub: REQUESTER_SUB, type: "user" }, envelope_id: ENVELOPE_ID });
    await createInvoker(ports, { registry })(cap, { run_id: "run_b" }, orchestrator, at("bop:o:1:0"));
    expect(runs).toEqual(["run_a", "run_b"]);
  });
});
