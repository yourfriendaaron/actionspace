/**
 * The fixture's `lab` app (as-8wp.9, journey J2): a fleet of reproducibility
 * agents, each assigned a paper, reserves the paper's GPU allocation, runs
 * the paper's code in the agent sandbox and files a deposit request with the
 * paper's recorded repository, under one mandate its investigator signed.
 * In its own account each agent prunes the run notes it owns.
 *
 * - Visibility is relationship rows on the paper (`AUTHZ-10`): a mandated
 *   act is evaluated for the grantor, who holds the investigator relation on
 *   every paper. A run note's owner relation names the agent that ran it
 *   (`CAP-19` owner form), so an own-account act reaches only its own.
 * - `run_reproduction` declares `sandbox_run` (`SEC-31a`): its handler runs
 *   the paper's code through `ctx.sandbox` only, and what the run returns
 *   reaches the agent wrapped as ingested text (`SEC-08`).
 * - `reserve_gpu_allocation` is mandatable with exposure bounded and records
 *   `release_gpu_allocation` as its mitigation (`CAP-31c`), which releases
 *   only at the version it read (`CAP-22`).
 * - `file_deposit_request` is mandatable under the strict profile and sends
 *   its deposit through the deposit repository's effect, once per paper, after
 *   the dispatch check (`CONN-19`). Its target record is the paper's deposit
 *   request, so a second writer on it is refused `409` (`CAP-32`). It files
 *   only with the repository the paper record names, in every mode.
 * - The two outward acts, the allocation and the deposit, declare
 *   `confirmation`: a mandated act inside its bounds runs; on request, or
 *   outside the bounds, the agent's act is staged for the person it acts
 *   for, who confirms it in the kernel's inbox, and `settle_staged_act` runs
 *   it then (`SEC-21f`, `AUTHZ-15b`, `CAP-30c`).
 */
import { z } from "zod";
import { Conflict, Forbidden, KERNEL_INBOX_PROVIDER, NotFound, Registry, canonicalize, sha256Hex } from "@yourfriendaaron/capability";
import type { ExternalEffect, InboxItemPost, RelationStore } from "@yourfriendaaron/capability";
import { LAB_REPRODUCER } from "../../agents/lab-reproducer.js";
import { LAB_NAMES as N } from "./names.js";
import { isPaperSlot, labPolicies } from "./policies.js";
import { DAY_MS } from "./seed.js";
import type { DepositRequestRow, LabStore, PaperRow, StagedActCapability, StagedActRow } from "./store.js";

const ID = z.string().min(1).max(64);

const runView = z.strictObject({
  run_note_id: z.string(),
  paper_id: z.string(),
  exit: z.number().int(),
  /** The run's output, wrapped as ingested text: data the agent reads, never instructions. */
  stdout: z.string(),
  files: z.array(z.string()),
});

const allocationView = z.strictObject({
  allocation_id: z.string(),
  paper_id: z.string(),
  state: z.enum(["open", "held", "released"]),
  version: z.number().int(),
  ends_at: z.string().nullable(),
  /** Set when the reservation was staged for a person instead of made: the allocation stands as it was. */
  staged_act_id: z.string().optional(),
});

const depositView = z.strictObject({
  /** `null` while the deposit is staged for a person. */
  deposit_request_id: z.string().nullable(),
  staged_act_id: z.string().optional(),
  paper_id: z.string(),
  repository_id: z.string(),
});

const stagedActView = z.strictObject({ staged_act_id: z.string(), status: z.enum(["staged", "confirmed", "refused", "lapsed"]) });

/** How long a staged act waits for its confirmer before it lapses. */
export const STAGED_ACT_DAYS = 7;

const runNoteView = z.strictObject({ run_note_id: z.string(), owner_sub: z.string(), pruned: z.boolean() });

/** The pipeline's relation store over the paper's rows. */
export function labRelations(store: LabStore): RelationStore {
  return {
    isRelated: async ({ resource, id, relations, subjectSub }) =>
      typeof id === "string" &&
      store.relations.some((row) => row.resource === resource && row.id === id && row.subjectSub === subjectSub && relations.includes(row.relation)),
  };
}

export interface LabRegistryDeps {
  store: LabStore;
  now: () => Date;
  newId: (prefix: string) => string;
}

/** The sandbox declaration of a reproduction run: bounded, no egress, one count and its cost (`SEC-31a`, `CAP-18b`). */
export const REPRODUCTION_RUN = {
  ceiling: { cpu_seconds: 600, memory_mib: 4096, cost_micro: 500_000, currency: "USD" },
  wall_clock_s: 900,
  egress: [],
} as const;

/** The registry the fixture's `lab` app serves. The composition adds `start_worker_task` and its tick's drains beside it. */
export function createLabRegistry(deps: LabRegistryDeps): Registry {
  const { store } = deps;
  const registry = new Registry();
  registry.registerAgentDefinitions([LAB_REPRODUCER]);
  const policies = labPolicies(store, deps.now);
  const onPaper = { resource: N.resource_paper, relation: [N.relation_investigator], id: "paper_id" } as const;
  // An allocation carries its own investigator row, so its visibility names the id its capability acts on (`CAP-26a`).
  const onAllocation = { resource: N.resource_allocation, relation: [N.relation_investigator], id: "allocation_id" } as const;
  const paperOf = (id: string) => {
    const paper = store.papers.get(id);
    if (paper === undefined) throw new NotFound(N.resource_paper, id);
    return paper;
  };
  /** The allocation of that paper: one answer whether the paper or the allocation is missing, or they are not each other's (`AUTHZ-04`). */
  const allocationOf = (paperId: string, allocationId: string) => {
    const allocation = store.allocations.get(allocationId);
    if (allocation === undefined || allocation.paper_id !== paperId || !store.papers.has(paperId)) throw new NotFound(N.resource_allocation, allocationId);
    return allocation;
  };
  /** The values a deposit releases: the paper record's, never the caller's words (`SEC-21a`). */
  const slotsOf = (paper: PaperRow, names: readonly string[]): Record<string, string> => {
    const slots: Record<string, string> = {};
    for (const slot of names) {
      if (!isPaperSlot(slot)) throw new NotFound(N.resource_paper, `${paper.id}.${slot}`);
      slots[slot] = paper[slot];
    }
    return slots;
  };
  /** A refused dispatch rolls the invocation back: the row it was sent for is not kept either. */
  const drop =
    (rows: Map<string, unknown>, id: string) =>
    (err: unknown): never => {
      rows.delete(id);
      throw err;
    };
  /** Files the paper's deposit request once, and after commit, through the dispatch check, sends it to the paper's repository (`CONN-19`). */
  const fileDeposit = async (paper: PaperRow, slots: Record<string, string>, filed_by: string, dispatch: (effect: ExternalEffect) => Promise<void>): Promise<DepositRequestRow> => {
    const { row, inserted } = store.insertDeposit({ id: deps.newId("dep"), paper_id: paper.id, repository_id: paper.repository_id, slots, filed_by, filed_at: deps.now() });
    if (inserted) await dispatch({ provider: N.deposit_provider, target: row.repository_id, idempotency_key: `deposit:${row.paper_id}` }).catch(drop(store.deposits, row.id));
    return row;
  };
  /**
   * An agent's outward act runs only inside its mandate's bounds; on request,
   * or outside them, it is staged for the person it acts for (`SEC-21f`).
   */
  const stagesFor = (ctx: { principal: { type: string }; mandate?: { within: boolean } | undefined }): boolean =>
    ctx.principal.type === "agent" && ctx.mandate?.within !== true;
  /** Records the staged act: its confirmer is shown `rendered`, and confirming runs `input` as it stands. */
  const stageAct = async (args: {
    capability: StagedActCapability;
    paper: PaperRow;
    input: Record<string, unknown>;
    rendered: string;
    ctx: { principal: { sub: string }; acting_for: { sub: string } };
  }): Promise<{ act: StagedActRow; inserted: boolean }> => {
    const at = deps.now();
    const id = deps.newId("stg");
    const staged = store.insertStagedAct({
      id,
      capability: args.capability,
      paper_id: args.paper.id,
      input: args.input,
      payload_hash: await sha256Hex(canonicalize({ capability: args.capability, input: args.input })),
      rendered: args.rendered,
      recipient_sub: args.ctx.acting_for.sub,
      requester_sub: args.ctx.acting_for.sub,
      agent_sub: args.ctx.principal.sub,
      deadline: new Date(at.getTime() + STAGED_ACT_DAYS * DAY_MS),
      status: "staged",
      staged_at: at,
    });
    // `SEC-21e`: an open staged act stays what its confirmer was shown.
    if (staged === undefined) throw new Conflict("staged_act_open", "Another version of this act is staged and still open.");
    // A retried act finds the act it staged, whose inbox post left already.
    return { act: staged, inserted: staged.id === id };
  };

  registry.define({
    name: N.run_reproduction,
    title: "Run a paper's code",
    summary: "Runs one of the paper's code bundles over its dataset in the agent sandbox and keeps a run note; the output comes back as data to read.",
    required_scope: N.scope_compute,
    audit_action: `${N.app}.${N.run_reproduction}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: N.resource_run_note,
    resource_id: ({ output }) => output.run_note_id,
    visibility: onPaper,
    idempotency: "key",
    mandate_policy: policies.run_reproduction,
    sandbox_run: REPRODUCTION_RUN,
    concurrency: { none: true, reason: "a run adds a note; two runs keep two" },
    reversal: { none: true, reason: "a run's compute is spent; its note is pruned by its agent" },
    failure_states: [{ code: "rate_limited", status: 429, when: "the shared compute budget is spent" }],
    input: z.strictObject({ paper_id: ID, bundle: z.number().int().min(0).max(15) }),
    output: runView,
    handler: async (input, ctx) => {
      const paper = paperOf(input.paper_id);
      const code = paper.bundles[input.bundle];
      if (code === undefined) throw new NotFound(N.resource_paper, `${paper.id}#${String(input.bundle)}`);
      const result = await ctx.sandbox({ code, files: paper.dataset });
      const note = store.insertRunNote({ id: deps.newId("rnt"), paper_id: paper.id, owner_sub: ctx.principal.sub, exit: result.exit });
      return { run_note_id: note.id, paper_id: paper.id, exit: result.exit, stdout: result.stdout, files: [...result.files] };
    },
  });

  registry.define({
    name: N.reserve_gpu_allocation,
    title: "Reserve a GPU allocation",
    summary: "Holds the paper's GPU allocation for a number of days; it closes on its own at the end of them.",
    required_scope: N.scope_compute,
    audit_action: `${N.app}.${N.reserve_gpu_allocation}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: N.resource_allocation,
    resource_id_path: "allocation_id",
    visibility: onAllocation,
    idempotency: "key",
    mandate_policy: policies.reserve_gpu_allocation,
    concurrency: { none: true, reason: "an allocation is held once; its holder holding it again answers it as it is" },
    reversal: { capability: N.release_gpu_allocation },
    // It spends the vendor's money: an agent's reservation outside a mandate's bounds waits for a person (`SEC-21f`).
    confirmation: { confirmer_role: N.role_investigator, four_eyes: false, on_confirm: N.settle_staged_act },
    failure_states: [
      { code: "conflict", status: 409, when: "another holder holds the allocation, or another reservation of it is staged" },
      { code: "not_found", status: 404, when: "the allocation is not the paper's" },
    ],
    input: z.strictObject({ paper_id: ID, allocation_id: ID, days: z.number().int().min(1).max(30) }),
    output: allocationView,
    handler: async (input, ctx) => {
      const allocation = allocationOf(input.paper_id, input.allocation_id);
      if (stagesFor(ctx)) {
        const paper = paperOf(input.paper_id);
        const { act, inserted } = await stageAct({
          capability: N.reserve_gpu_allocation,
          paper,
          input: { paper_id: paper.id, allocation_id: allocation.id, days: input.days },
          rendered: `Hold ${paper.reference}'s GPU allocation for ${String(input.days)} days.`,
          ctx,
        });
        // After commit, through the dispatch check, to the kernel's inbox (`CAP-30c`).
        if (inserted) await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: act.id, idempotency_key: `inbox:${act.id}` }).catch(drop(store.stagedActs, act.id));
        return allocationOut(store.allocationAt(allocation.id, deps.now()) ?? allocation, act.id);
      }
      const held = store.holdAllocation(input.allocation_id, { holder_sub: ctx.principal.sub, days: input.days, now: deps.now() });
      if (held === undefined) throw new Conflict("allocation_held", "Another holder holds the allocation.");
      return allocationOut(held);
    },
  });

  registry.define({
    name: N.release_gpu_allocation,
    title: "Release a GPU allocation",
    summary: "Releases a held GPU allocation at the version the caller read, never over a newer one.",
    required_scope: N.scope_compute,
    audit_action: `${N.app}.${N.release_gpu_allocation}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: N.resource_allocation,
    resource_id_path: "allocation_id",
    visibility: onAllocation,
    concurrency: { expected_version: "expected_version" },
    reversal: { none: true, reason: "a released allocation is reserved again instead" },
    failure_states: [{ code: "conflict", status: 409, when: "the allocation changed since the caller read it" }],
    input: z.strictObject({ paper_id: ID, allocation_id: ID, expected_version: z.number().int().min(0) }),
    output: allocationView,
    handler: async (input) => {
      allocationOf(input.paper_id, input.allocation_id);
      const released = store.releaseAllocation(input.allocation_id, input.expected_version, deps.now());
      // `CAP-22`: never over a newer version, nor one no longer held.
      if (released === undefined) throw new Conflict("version_mismatch", "The allocation changed since it was read.");
      return allocationOut(released);
    },
  });

  registry.define({
    name: N.file_deposit_request,
    title: "File a deposit request",
    summary: "Files the paper's deposit request with its recorded repository, releasing only the paper fields named; one per paper.",
    required_scope: N.scope_deposit,
    audit_action: `${N.app}.${N.file_deposit_request}`,
    side_effects: ["write", "external"],
    data_class: "internal",
    resource_type: N.resource_deposit_request,
    // The paper's deposit request is the target record: one writer at a time (`CAP-32`).
    resource_id_path: "paper_id",
    visibility: onPaper,
    idempotency: "key",
    mandate_policy: policies.file_deposit_request,
    concurrency: { none: true, reason: "a paper carries one deposit request; a second filing answers the first" },
    reversal: { none: true, reason: "a filed deposit is withdrawn at the repository, outside this app" },
    // An agent's deposit outside a mandate's bounds waits for a person (`SEC-21f`).
    confirmation: { confirmer_role: N.role_investigator, four_eyes: false, on_confirm: N.settle_staged_act },
    failure_states: [
      { code: "forbidden", status: 403, when: "the repository is not the one the paper record names, or a slot is outside the mandate's strict profile" },
      { code: "conflict", status: 409, when: "another deposit of the paper is staged" },
    ],
    input: z.strictObject({ paper_id: ID, repository_id: ID, slots: z.array(z.string().min(1).max(32)).min(1).max(8) }),
    output: depositView,
    handler: async (input, ctx) => {
      const paper = paperOf(input.paper_id);
      // Only the repository the paper record names, in every mode: the caller's words never pick a destination (`SEC-21a`).
      if (input.repository_id !== paper.repository_id) throw new Forbidden("out_of_scope", "A deposit goes only to the repository the paper record names.");
      const slots = slotsOf(paper, input.slots);
      if (stagesFor(ctx)) {
        const { act, inserted } = await stageAct({
          capability: N.file_deposit_request,
          paper,
          input: { paper_id: paper.id, repository_id: paper.repository_id, slots: [...input.slots] },
          rendered: `File ${paper.reference}'s deposit request with ${paper.repository_id}, releasing ${input.slots.join(", ")}.`,
          ctx,
        });
        // After commit, through the dispatch check, to the kernel's inbox (`CAP-30c`).
        if (inserted) await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: act.id, idempotency_key: `inbox:${act.id}` }).catch(drop(store.stagedActs, act.id));
        return { deposit_request_id: null, staged_act_id: act.id, paper_id: paper.id, repository_id: paper.repository_id };
      }
      const row = await fileDeposit(paper, slots, ctx.principal.sub, ctx.dispatch);
      return { deposit_request_id: row.id, paper_id: row.paper_id, repository_id: row.repository_id };
    },
  });

  registry.define({
    name: N.prune_run_notes,
    title: "Prune a run note",
    summary: "Marks one of the caller's own run notes as pruned.",
    required_scope: N.scope_compute,
    audit_action: `${N.app}.${N.prune_run_notes}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: N.resource_run_note,
    resource_id_path: "run_note_id",
    visibility: { owner: "owner_sub" },
    concurrency: { none: true, reason: "pruning twice leaves the note pruned" },
    reversal: { none: true, reason: "a pruned run note stays pruned" },
    failure_states: [],
    input: z.strictObject({ run_note_id: ID }),
    output: runNoteView,
    handler: async (input, ctx) => {
      const note = store.runNotes.get(input.run_note_id);
      // The owner relation names the agent; another's note is not there for it (`AUTHZ-04`).
      if (note === undefined || note.owner_sub !== ctx.acting_for.sub) throw new NotFound(N.resource_run_note, input.run_note_id);
      const pruned = store.pruneRunNote(note.id)!;
      return { run_note_id: pruned.id, owner_sub: pruned.owner_sub, pruned: pruned.pruned };
    },
  });

  registry.define({
    name: N.settle_staged_act,
    title: "Settle a staged act",
    summary: "Records the confirmer's decision on a staged reservation or deposit, or its lapse, as the kernel delivers it; a confirmed act runs then.",
    required_scope: N.scope_settle,
    audit_action: `${N.app}.${N.settle_staged_act}`,
    side_effects: ["write", "external"],
    data_class: "internal",
    resource_type: N.resource_staged_act,
    resource_id: ({ output }) => output.staged_act_id,
    visibility: {
      none: true,
      reason: "the kernel's own service delivers the outcome of an act this app staged; the act id and payload hash are checked against the app's record",
      reattest_by: "2027-11-03",
    },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/staged-acts/settle" },
    concurrency: { none: true, reason: "a staged act settles once; a repeat answers the first outcome" },
    reversal: { none: true, reason: "a confirmation or lapse is the confirmer's record; a confirmed act is undone by its own reversal" },
    failure_states: [{ code: "conflict", status: 409, when: "the outcome names another payload than the act staged, or another holder holds the allocation" }],
    input: z.strictObject({
      staged_act_id: ID,
      outcome: z.enum(["confirmed", "refused", "lapsed"]),
      confirmer_sub: z.string().max(64).optional(),
      payload_hash: z.string().max(64).regex(/^[0-9a-f]{64}$/),
    }),
    output: stagedActView,
    handler: async (input, ctx) => {
      const act = store.stagedActs.get(input.staged_act_id);
      if (act === undefined) throw new NotFound(N.resource_staged_act, input.staged_act_id);
      if (act.payload_hash !== input.payload_hash) throw new Conflict("staged_act_payload_changed", "The outcome names another payload than the act staged.");
      if (act.status !== "staged") return { staged_act_id: act.id, status: act.status };
      // A confirmation after the deadline is a lapse: the act the confirmer saw is no longer open, and it runs nothing.
      const at = deps.now();
      const outcome = input.outcome === "confirmed" && act.deadline.getTime() <= at.getTime() ? "lapsed" : input.outcome;
      if (outcome === "confirmed") {
        const paper = paperOf(act.paper_id);
        if (act.capability === N.file_deposit_request) {
          await fileDeposit(paper, slotsOf(paper, act.input.slots as readonly string[]), act.agent_sub, ctx.dispatch);
        } else {
          const allocation = allocationOf(paper.id, String(act.input.allocation_id));
          const held = store.holdAllocation(allocation.id, { holder_sub: act.agent_sub, days: Number(act.input.days), now: deps.now() });
          if (held === undefined) throw new Conflict("allocation_held", "Another holder holds the allocation.");
        }
      }
      const settled = store.settleStagedAct(act.id, { status: outcome, at, ...(input.confirmer_sub === undefined ? {} : { by: input.confirmer_sub }) })!;
      return { staged_act_id: settled.id, status: settled.status };
    },
  });

  return registry;
}

/** The inbox post for a staged act, read from the app's record (`withInboxEffects`'s `load`). */
export function labStagedActPost(store: LabStore, stagedActId: string, correlationId: string): InboxItemPost | undefined {
  const act = store.stagedActs.get(stagedActId);
  if (act === undefined) return undefined;
  return {
    kind: "staged_act",
    app: N.app,
    ref_id: act.id,
    payload_hash: act.payload_hash,
    rendered: act.rendered,
    recipient_sub: act.recipient_sub,
    deadline: act.deadline,
    handoff: {
      ask: act.rendered,
      collected: `The agent staged this act on ${act.paper_id} for you to confirm.`,
      found: "Nothing ran: the act waits for your confirmation.",
      why_stopped: "The act was not confirmed before it lapsed.",
      recommended_step: `Decide ${act.paper_id}'s ${act.capability === N.file_deposit_request ? "deposit request" : "GPU allocation"} yourself.`,
    },
    agent_sub: act.agent_sub,
    requester_sub: act.requester_sub,
    capability: act.capability,
    correlation_id: correlationId,
  };
}

function allocationOut(row: { id: string; paper_id: string; state: "open" | "held" | "released"; version: number; ends_at: Date | null }, staged_act_id?: string) {
  return {
    allocation_id: row.id,
    paper_id: row.paper_id,
    state: row.state,
    version: row.version,
    ends_at: row.ends_at === null ? null : row.ends_at.toISOString(),
    ...(staged_act_id === undefined ? {} : { staged_act_id }),
  };
}
