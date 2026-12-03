/**
 * The `lab` app's tick (`ARCH-22`, `ARCH-23`): the job capabilities its
 * host's schedule invokes under the lab service principal, each one run of a
 * drain. `drain_mitigations` runs each mandated allocation's recorded
 * mitigation once its mandate ended or its agent was paused (`CAP-31c`):
 * it reads the allocation's version and releases it under that version,
 * never over a newer one, as the agent under the kernel's mitigation
 * envelope, for the grantor.
 */
import { z } from "zod";
import { Conflict, MITIGATION_DRAIN, createMitigationDrain } from "@yourfriendaaron/capability";
import type { Capability, MitigationActArgs, MitigationDrainDeps, MitigationStep } from "@yourfriendaaron/capability";
import { LAB_NAMES as N, labQualified } from "./names.js";
import type { LabStore } from "./store.js";

/**
 * Runs `release_gpu_allocation` through the app's invoker as the agent under
 * `envelope_id`, with the kernel's token for it (`act.sub` the grantor).
 */
export type LabMitigationAct = (args: MitigationActArgs & { input: { paper_id: string; allocation_id: string; expected_version: number } }) => Promise<unknown>;

/** The mitigation step for each allocation a mandated act reserved: read its version, then release at it. */
export function labMitigationSteps(args: { store: LabStore; now: () => Date; release: LabMitigationAct }): MitigationStep[] {
  return [
    {
      capability: labQualified(N.release_gpu_allocation),
      async readVersion({ target, agent_sub }) {
        if (target === null || target.resource_type !== N.resource_allocation) return undefined;
        const allocation = args.store.allocationAt(target.id, args.now());
        // Closed on its own schedule, released already, or held since by another: nothing of this agent's is left to clean up.
        return allocation?.state === "held" && allocation.holder_sub === agent_sub ? String(allocation.version) : undefined;
      },
      async run(act) {
        const allocation = act.target === null ? undefined : args.store.allocations.get(act.target.id);
        if (allocation === undefined) return "version_mismatch";
        try {
          await args.release({ ...act, input: { paper_id: allocation.paper_id, allocation_id: allocation.id, expected_version: Number(act.version) } });
          return "done";
        } catch (err) {
          if (err instanceof Conflict) return "version_mismatch";
          throw err;
        }
      },
    },
  ];
}

const count = z.number().int().nonnegative();
const report = z.object({ open: count, ran: count, handed_off: count, closed: count, retry: count });

/** `drain_mitigations`: one run of the mitigation drain, its counts on the run's one audit row. */
export function defineDrainMitigations(drain: MitigationDrainDeps): Capability<z.ZodType<Record<string, never>>, typeof report> {
  const run = createMitigationDrain(drain);
  const input = z.strictObject({});
  return {
    name: MITIGATION_DRAIN.job,
    title: "Run the mitigation drain",
    summary: "Runs each ended mandate's recorded cleanup acts on their targets under a version check, handing a moved target to the sponsor.",
    required_scope: N.scope_reconcile,
    side_effects: ["write"],
    audit_action: `${N.app}.${MITIGATION_DRAIN.job}`,
    data_class: "internal",
    resource_type: N.resource_drain,
    surfaces: ["job"],
    failure_states: [],
    input,
    output: report,
    handler: async (_input, ctx) => {
      const out = await run({ correlation_id: ctx.correlation_id });
      for (const key of ["mandates", "open", "ran", "handed_off", "closed", "retry", "deferred"] as const) ctx.auditExtra(`${N.app}.mitigation_${key}`, out[key]);
      return { open: out.open, ran: out.ran, handed_off: out.handed_off, closed: out.closed, retry: out.retry };
    },
  };
}
