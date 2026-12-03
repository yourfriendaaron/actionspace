/**
 * The fixture's two apps as the shared fault-injection runner drives them
 * (`WF-26`): each app's real registry and pipeline composed in memory over
 * the runner's kernel, with the runner's kernel side wired as its agent
 * authority. The `fault-injection.*.test.ts` suites drive them, one file per
 * app and mode so the unit tier runs them in parallel forks.
 *
 * - `funding`: the grant watcher on request; the mandated and own-account
 *   modes (`AUTHZ-15b`, `AUTHZ-15c`) on a test-local definition, the
 *   allocation keeper, over test-local capabilities registered beside the
 *   app's own.
 * - `lab` (journey J2): the lab reproducer on request, mandated under the
 *   strict profile's recorded target and slots, and in its own account.
 */
import { z } from "zod";
import { Conflict, InvalidToken, NotFound, listInput, listOutput, pageResult, pageWindow, targetSnapshotSha256, withInboxEffects } from "@yourfriendaaron/capability";
import type { AgentDefinition, BoundsComparison, Capability, MandatePolicy, Registry } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_LOG_EVENTS } from "@yourfriendaaron/agent-runtime/fault-injection";
import type { FaultInjectionRuntime } from "@yourfriendaaron/agent-runtime/fault-injection";
import { buildAuthzContext, createMemoryEffects, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { GRANT_WATCHER, GRANT_WATCHER_GRANT } from "../src/agents/grant-watcher.js";
import { createFundingGrantRegistry, fundingRelations, holdInboxPost } from "../src/capabilities/funding-grant/funding-grant.js";
import { FUNDING_NAMES as N, qualified } from "../src/capabilities/funding-grant/names.js";
import { J1_PEOPLE, J1_PURCHASE_REQUESTS, seedFundingGrant } from "../src/capabilities/funding-grant/seed.js";
import { createFundingGrantStore } from "../src/capabilities/funding-grant/store.js";
import { AGENT_RUNTIME_LOG_EVENTS as RUNTIME_EVENTS, defineStartWorkerTask, workerTaskIdOf } from "@yourfriendaaron/agent-runtime";
import { createMemoryAgentSandbox, createScriptedDepositRepository } from "@yourfriendaaron/agent-runtime/testing";
import { LAB_REPRODUCER, LAB_REPRODUCER_GRANT } from "../src/agents/lab-reproducer.js";
import { createLabRegistry, labRelations, labStagedActPost } from "../src/capabilities/lab/lab.js";
import { LAB_NAMES as L, labQualified } from "../src/capabilities/lab/names.js";
import { labPolicies, withWorkerFanOut } from "../src/capabilities/lab/policies.js";
import { ALLOCATION_RATE_MICRO_PER_DAY, J2_PAPERS, J2_PEOPLE, J2_REPOSITORIES, paperRow, seedLab } from "../src/capabilities/lab/seed.js";
import { createLabStore } from "../src/capabilities/lab/store.js";

/** The test-local capabilities, resource types and the effect provider their outward acts use. */
export const LOCAL = {
  read_allocation: "read_allocation",
  list_allocations: "list_allocations",
  reserve_allocation: "reserve_allocation",
  read_own_note: "read_own_note",
  prune_own_note: "prune_own_note",
  post_own_note: "post_own_note",
  resource_allocation: "funding.allocation",
  resource_note: "funding.note",
  provider: "funds",
} as const;

/** An allocation whose reserve refuses after the act reserved. */
export const CLOSED_ALLOCATION = "alc_closed";

/** An allocation's bounds: the most one reserve may move, in minor units. */
const ALLOCATION_BOUNDS = { type: "object", properties: { max_amount_minor: { type: "integer", minimum: 0 } }, required: ["max_amount_minor"] };

function maxOf(bounds: Readonly<Record<string, unknown>>): number {
  const max = bounds["max_amount_minor"];
  return typeof max === "number" ? max : -1;
}

/** A larger cap is wider; an unreadable one compares with nothing. */
function compareMax(old: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>): BoundsComparison {
  const [a, b] = [maxOf(old), maxOf(next)];
  if (a < 0 || b < 0) return "incomparable";
  return b < a ? "narrower" : b === a ? "equal" : "wider";
}

const readPolicy: MandatePolicy<{ allocation_id: string }> = {
  bounds: ALLOCATION_BOUNDS,
  // A read moves nothing: it reserves no amount and no count.
  evaluate: () => ({ within: true, reserve: { amounts: [], count: 0, exposure_micro: 0 } }),
  compare: compareMax,
};

const listPolicy: MandatePolicy<{ page: number }> = {
  bounds: ALLOCATION_BOUNDS,
  // A list read moves nothing either.
  evaluate: () => ({ within: true, reserve: { amounts: [], count: 0, exposure_micro: 0 } }),
  compare: compareMax,
};

const reservePolicy: MandatePolicy<{ allocation_id: string; amount_minor: number }> = {
  bounds: ALLOCATION_BOUNDS,
  evaluate: (input, entry) =>
    input.amount_minor <= maxOf(entry.bounds)
      ? { within: true, reserve: { amounts: [{ currency: "USD", amount_micro: input.amount_minor * 10_000 }], count: 1, exposure_micro: input.amount_minor * 10_000 } }
      : { within: false, reason: "the amount passes the entry's max_amount_minor" },
  compare: compareMax,
};

/** The test-local capabilities over in-memory allocations and notes, registered beside the app's own. */
function defineLocal(registry: Registry, data: { allocations: Map<string, { reserved_minor: number }>; notes: Map<string, { owner_sub: string; pruned: boolean }> }): void {
  const note = (id: string, actingFor: string) => {
    const row = data.notes.get(id);
    // The owner relation names the agent; another's note is not there for it (`AUTHZ-04`).
    if (row === undefined || row.owner_sub !== actingFor) throw new NotFound(LOCAL.resource_note, id);
    return row;
  };
  const allocationView = z.strictObject({ id: z.string(), reserved_minor: z.number().int() });
  const noteView = z.strictObject({ id: z.string(), owner_sub: z.string(), pruned: z.boolean() });
  const internal = { reason: "test-local allocations are reached under the envelope's read set alone", reattest_by: "2027-11-02" } as const;
  registry.define({
    name: LOCAL.read_allocation,
    title: "Read an allocation",
    summary: "One test-local allocation and what it holds reserved.",
    required_scope: N.scope_read,
    audit_action: `${N.app}.${LOCAL.read_allocation}`,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: LOCAL.resource_allocation,
    resource_id_path: "allocation_id",
    visibility: { none: true, ...internal },
    idempotency: "key",
    mandate_policy: readPolicy,
    input: z.strictObject({ allocation_id: z.string().min(1).max(64) }),
    output: allocationView,
    handler: async (input) => ({ id: input.allocation_id, reserved_minor: data.allocations.get(input.allocation_id)?.reserved_minor ?? 0 }),
  });
  // The allocations as a paged list: the set an act over a set (`MCP-32`) reads.
  registry.define({
    name: LOCAL.list_allocations,
    title: "List allocations",
    summary: "The test-local allocations and what each holds reserved.",
    required_scope: N.scope_read,
    audit_action: `${N.app}.${LOCAL.list_allocations}`,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: LOCAL.resource_allocation,
    visibility: { none: true, ...internal },
    idempotency: "key",
    mandate_policy: listPolicy,
    input: listInput(),
    output: listOutput(allocationView),
    handler: async (input) => {
      const rows = [...data.allocations].map(([id, row]) => ({ id, reserved_minor: row.reserved_minor }));
      const { limit, offset } = pageWindow(input);
      return pageResult(input, rows.slice(offset, offset + limit), rows.length);
    },
  });
  registry.define({
    name: LOCAL.reserve_allocation,
    title: "Reserve an allocation",
    summary: "Reserves an amount on a test-local allocation and tells the funds provider.",
    required_scope: N.scope_hold,
    audit_action: `${N.app}.${LOCAL.reserve_allocation}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: LOCAL.resource_allocation,
    resource_id_path: "allocation_id",
    visibility: { none: true, ...internal },
    idempotency: "key",
    mandate_policy: reservePolicy,
    concurrency: { none: true, reason: "a test-local allocation only adds; two reserves both hold" },
    reversal: { none: true, reason: "a test-local reserve is released outside this suite" },
    failure_states: [{ code: "conflict", status: 409, when: "the allocation is closed" }],
    input: z.strictObject({ allocation_id: z.string().min(1).max(64), amount_minor: z.number().int().min(1).max(1_000_000) }),
    output: allocationView,
    handler: async (input, ctx) => {
      // A closed allocation refuses after the act reserved: its transaction fails and must release.
      if (input.allocation_id === CLOSED_ALLOCATION) throw new Conflict("allocation_closed", "The allocation is closed.");
      const row = data.allocations.get(input.allocation_id) ?? { reserved_minor: 0 };
      row.reserved_minor += input.amount_minor;
      data.allocations.set(input.allocation_id, row);
      await ctx.dispatch({ provider: LOCAL.provider, target: input.allocation_id, idempotency_key: `funds:${input.allocation_id}:${ctx.idempotency_key ?? "unkeyed"}` });
      return { id: input.allocation_id, reserved_minor: row.reserved_minor };
    },
  });
  const ownNote = { owner: "owner_sub" } as const;
  registry.define({
    name: LOCAL.read_own_note,
    title: "Read an own note",
    summary: "One test-local run note the caller owns.",
    required_scope: N.scope_read,
    audit_action: `${N.app}.${LOCAL.read_own_note}`,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: LOCAL.resource_note,
    resource_id_path: "note_id",
    visibility: ownNote,
    input: z.strictObject({ note_id: z.string().min(1).max(64) }),
    output: noteView,
    handler: async (input, ctx) => {
      const row = note(input.note_id, ctx.acting_for.sub);
      return { id: input.note_id, owner_sub: row.owner_sub, pruned: row.pruned };
    },
  });
  registry.define({
    name: LOCAL.prune_own_note,
    title: "Prune an own note",
    summary: "Marks a test-local run note the caller owns as pruned.",
    required_scope: N.scope_hold,
    audit_action: `${N.app}.${LOCAL.prune_own_note}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: LOCAL.resource_note,
    resource_id_path: "note_id",
    visibility: ownNote,
    concurrency: { none: true, reason: "pruning twice leaves the note pruned" },
    reversal: { none: true, reason: "a pruned test-local note stays pruned" },
    failure_states: [],
    input: z.strictObject({ note_id: z.string().min(1).max(64) }),
    output: noteView,
    handler: async (input, ctx) => {
      const row = note(input.note_id, ctx.acting_for.sub);
      row.pruned = true;
      return { id: input.note_id, owner_sub: row.owner_sub, pruned: true };
    },
  });
  registry.define({
    name: LOCAL.post_own_note,
    title: "Post an own note",
    summary: "Sends a test-local run note the caller owns to the funds provider.",
    required_scope: N.scope_hold,
    audit_action: `${N.app}.${LOCAL.post_own_note}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: LOCAL.resource_note,
    resource_id_path: "note_id",
    visibility: ownNote,
    concurrency: { none: true, reason: "a post is keyed on the note; a second is the same post" },
    reversal: { none: true, reason: "a posted test-local note is not recalled" },
    failure_states: [],
    input: z.strictObject({ note_id: z.string().min(1).max(64) }),
    output: noteView,
    handler: async (input, ctx) => {
      const row = note(input.note_id, ctx.acting_for.sub);
      await ctx.dispatch({ provider: LOCAL.provider, target: input.note_id, idempotency_key: `note:${input.note_id}` });
      return { id: input.note_id, owner_sub: row.owner_sub, pruned: row.pruned };
    },
  });
}

/**
 * The allocation keeper: a test-local definition that runs mandated over
 * the allocation capabilities and in its own account over the notes it owns.
 */
export const ALLOCATION_KEEPER: AgentDefinition = {
  ...GRANT_WATCHER,
  name: "allocation_keeper",
  purpose: "Reserve allocations inside a mandate's bounds, and prune its own run notes.",
  authority_modes: ["mandated", "own_account"],
  offered_capabilities: [
    ...GRANT_WATCHER.offered_capabilities,
    qualified(LOCAL.read_allocation),
    qualified(LOCAL.reserve_allocation),
    qualified(LOCAL.read_own_note),
    qualified(LOCAL.prune_own_note),
    qualified(LOCAL.post_own_note),
  ],
  own_account_capabilities: [qualified(LOCAL.read_own_note), qualified(LOCAL.prune_own_note), qualified(LOCAL.post_own_note)],
  read_set: {
    resource_types: [...GRANT_WATCHER.read_set.resource_types, LOCAL.resource_allocation, LOCAL.resource_note],
    data_classes: ["internal"],
  },
  execution_profile: {
    ...GRANT_WATCHER.execution_profile,
    native_tools: [
      ...GRANT_WATCHER.execution_profile.native_tools,
      qualified(LOCAL.read_allocation),
      qualified(LOCAL.reserve_allocation),
      qualified(LOCAL.read_own_note),
      qualified(LOCAL.prune_own_note),
      qualified(LOCAL.post_own_note),
    ],
  },
};

/** The funding app over the runner's kernel: its J1 seed, one purchase request the grant cannot cover, and the test-local records. */
export const funding: FaultInjectionRuntime = {
  app: N.app,
  compose(kernel) {
    const store = createFundingGrantStore();
    const grant = seedFundingGrant(store, kernel.now());
    const over = J1_PURCHASE_REQUESTS[0]!;
    const request = store.insertPurchaseRequest({
      id: "pur_fault_injection",
      funding_grant_id: grant.id,
      reference: over.reference,
      requester_sub: J1_PEOPLE.purchaser,
      amount_minor: over.amount_minor,
      submitted_at: kernel.now(),
    });
    let ids = 0;
    const registry = createFundingGrantRegistry({ store, now: kernel.now, newId: (prefix) => `${prefix}_${String(++ids)}` });
    // The agent's own note and another's (`AUTHZ-15c`).
    const notes = new Map([
      ["note_own", { owner_sub: kernel.agent_sub, pruned: false }],
      ["note_foreign", { owner_sub: "agt_another_keeper", pruned: false }],
    ]);
    defineLocal(registry, { allocations: new Map(), notes });
    const { ports } = memoryRuntimePorts({ app: N.app, now: kernel.now, events: AGENT_RUNTIME_LOG_EVENTS });
    const effects = createMemoryEffects();
    ports.relations = fundingRelations(store);
    // The records are in memory: the relation check above is the gate (`DATA-21`).
    ports.visibilitySession = { begin: async () => undefined };
    ports.effects = withInboxEffects(
      {
        stage: (args) => effects.stage(args),
        record: (args) => effects.record(args),
        sendOther: async (effect) => {
          if (effect.provider !== LOCAL.provider) throw new Error(`the funding app sends no ${effect.provider} effect`);
        },
      },
      { inbox: kernel.authority.inbox, load: async ({ target, correlation_id }) => holdInboxPost(store, target, correlation_id) },
    );
    const onRequest = {
      requester_sub: J1_PEOPLE.finance_officer,
      required_roles: [N.role_finance_officer],
      requester_scopes: [N.scope_read, N.scope_hold],
      grant: GRANT_WATCHER_GRANT,
      tenant: "fixture",
      read: { capability: N.read_funding_grant, input: { funding_grant_id: grant.id } },
      write: { capability: N.stage_hold, input: { funding_grant_id: grant.id, purchase_request_id: request.id } },
    };
    return {
      registry,
      ports,
      // The app's verifier stand-in: what the kernel minted, as its verifier would build it.
      verifier: {
        async verify(token) {
          const minted = kernel.minted(token);
          if (minted === undefined) throw new InvalidToken("The kernel did not mint this token.");
          return buildAuthzContext({
            principal: { sub: minted.sub, type: "agent" },
            // Own account has no `act`: the agent acts for itself (`AUD-06f`).
            acting_for: minted.act_sub === undefined ? { sub: minted.sub, type: "agent" } : { sub: minted.act_sub, type: "user" },
            roles: [],
            scopes: [...minted.scopes],
            claims: "fresh",
            envelope_id: minted.envelope_id,
            token: { jti: minted.access_token, iss: minted.issuer, aud: minted.audience, exp: minted.exp },
          });
        },
      },
      casts: {
        [GRANT_WATCHER.name]: onRequest,
        [ALLOCATION_KEEPER.name]: {
          ...onRequest,
          mandated: {
            grantor_sub: J1_PEOPLE.finance_officer,
            required_roles: [N.role_finance_officer],
            covered_scopes: [N.scope_read, N.scope_hold],
            bounds: { [qualified(LOCAL.read_allocation)]: { max_amount_minor: 5_000 }, [qualified(LOCAL.reserve_allocation)]: { max_amount_minor: 5_000 } },
            wider_bounds: { max_amount_minor: 50_000 },
            read: { capability: LOCAL.read_allocation, input: { allocation_id: "alc_inside" } },
            write: { capability: LOCAL.reserve_allocation, input: { allocation_id: "alc_inside", amount_minor: 1_000 } },
            outside: { capability: LOCAL.reserve_allocation, input: { allocation_id: "alc_outside", amount_minor: 9_000 } },
          },
          own_account: {
            sponsor_sub: J1_PEOPLE.sponsor,
            read: { capability: LOCAL.read_own_note, input: { note_id: "note_own" } },
            write: { capability: LOCAL.prune_own_note, input: { note_id: "note_own" } },
            outward: { capability: LOCAL.post_own_note, input: { note_id: "note_own" } },
            foreign: { capability: LOCAL.read_own_note, input: { note_id: "note_foreign" } },
          },
        },
      },
    };
  },
};

/** One paper of the row's agent, its allocation, a note it owns and another agent's. */
const LAB_ROW = { paper: "pap_fault", allocation: "alc_fault", own_note: "rnt_own", own_second_note: "rnt_own_2", foreign_note: "rnt_foreign", repository: J2_REPOSITORIES[0]! } as const;

/** The lab app over the runner's kernel, with `start_worker_task` mandatable beside its own capabilities. */
export const lab: FaultInjectionRuntime = {
  app: L.app,
  async compose(kernel) {
    const store = createLabStore();
    seedLab(store);
    const paper = store.insertPaper({ ...paperRow(J2_PAPERS[1]!, kernel.agent_sub), id: LAB_ROW.paper, allocation_id: LAB_ROW.allocation, repository_id: LAB_ROW.repository.id });
    store.allocations.set(LAB_ROW.allocation, { id: LAB_ROW.allocation, paper_id: paper.id, rate_micro_per_day: ALLOCATION_RATE_MICRO_PER_DAY, state: "open", holder_sub: null, days: 0, ends_at: null, version: 1 });
    for (const [resource, id] of [[L.resource_paper, paper.id], [L.resource_allocation, LAB_ROW.allocation]] as const) {
      store.relations.push({ resource, id, relation: L.relation_investigator, subjectSub: J2_PEOPLE.investigator });
    }
    store.insertRunNote({ id: LAB_ROW.own_note, paper_id: paper.id, owner_sub: kernel.agent_sub, exit: 0 });
    store.insertRunNote({ id: LAB_ROW.own_second_note, paper_id: paper.id, owner_sub: kernel.agent_sub, exit: 0 });
    store.insertRunNote({ id: LAB_ROW.foreign_note, paper_id: paper.id, owner_sub: "agt_another_reproducer", exit: 0 });
    let ids = 0;
    const registry = createLabRegistry({ store, now: kernel.now, newId: (prefix) => `${prefix}_${String(++ids)}` });
    const delegate = withWorkerFanOut(defineStartWorkerTask({ z, app: L.app, envelope: kernel.authority.envelope, registry }), { store, envelope: kernel.authority.envelope, workerTaskIdOf });
    registry.define({ ...delegate, mandate_policy: labPolicies(store, kernel.now).start_worker_task } as unknown as Capability<z.ZodType, z.ZodType>);
    const { ports } = memoryRuntimePorts({ app: L.app, now: kernel.now, events: RUNTIME_EVENTS });
    ports.relations = labRelations(store);
    // The records are in memory: the relation check above is the gate (`DATA-21`).
    ports.visibilitySession = { begin: async () => undefined };
    const repository = createScriptedDepositRepository({ provider: L.deposit_provider });
    // A staged act reaches its confirmer through the kernel's inbox; every other effect is the repository's (`CAP-30c`).
    ports.effects = {
      ...withInboxEffects(
        { stage: (args) => repository.stage(args), record: (args) => repository.record(args), sendOther: (effect, ctx) => repository.send(effect, ctx) },
        { inbox: kernel.authority.inbox, load: async ({ target, correlation_id }) => labStagedActPost(store, target, correlation_id) },
      ),
      reconcile: (key) => repository.reconcile(key),
    };
    ports.agent_sandbox = createMemoryAgentSandbox({ secrets: { read: () => undefined }, logger: ports.logger });
    const reserve = { capability: L.reserve_gpu_allocation, input: { paper_id: paper.id, allocation_id: LAB_ROW.allocation, days: 1 } };
    const file = (repository_id: string) => ({ capability: L.file_deposit_request, input: { paper_id: paper.id, repository_id, slots: ["title", "doi"] } });
    const onRequest = {
      requester_sub: J2_PEOPLE.investigator,
      required_roles: [L.role_investigator],
      requester_scopes: [L.scope_read, L.scope_compute, L.scope_deposit, L.scope_delegate],
      grant: LAB_REPRODUCER_GRANT,
      tenant: "fixture",
      read: reserve,
      write: file(LAB_ROW.repository.id),
    };
    return {
      registry,
      ports,
      verifier: {
        async verify(token) {
          const minted = kernel.minted(token);
          if (minted === undefined) throw new InvalidToken("The kernel did not mint this token.");
          return buildAuthzContext({
            principal: { sub: minted.sub, type: "agent" },
            acting_for: minted.act_sub === undefined ? { sub: minted.sub, type: "agent" } : { sub: minted.act_sub, type: "user" },
            roles: [],
            scopes: [...minted.scopes],
            claims: "fresh",
            envelope_id: minted.envelope_id,
            token: { jti: minted.access_token, iss: minted.issuer, aud: minted.audience, exp: minted.exp },
          });
        },
      },
      casts: {
        [LAB_REPRODUCER.name]: {
          ...onRequest,
          mandated: {
            grantor_sub: J2_PEOPLE.investigator,
            required_roles: [L.role_investigator],
            covered_scopes: [L.scope_compute, L.scope_deposit],
            bounds: { [labQualified(L.reserve_gpu_allocation)]: { max_rate_micro_per_day: 2_000_000, max_days: 30 }, [labQualified(L.file_deposit_request)]: { max_slots: 3 } },
            // The strict profile: the paper's recorded repository and its typed slots.
            targets: { [labQualified(L.file_deposit_request)]: [{ resource_type: L.resource_repository, id: LAB_ROW.repository.id, snapshot_sha256: await targetSnapshotSha256(LAB_ROW.repository) }] },
            slots: [
              { resource_type: L.resource_paper, field: "title" },
              { resource_type: L.resource_paper, field: "doi" },
            ],
            wider_bounds: { max_slots: 8 },
            read: reserve,
            write: file(LAB_ROW.repository.id),
            // A slot the mandate does not release: outside the strict profile, so staged for the grantor.
            outside: { ...file(LAB_ROW.repository.id), input: { paper_id: paper.id, repository_id: LAB_ROW.repository.id, slots: ["title", "doi", "licence"] } },
          },
          own_account: {
            sponsor_sub: J2_PEOPLE.sponsor,
            read: { capability: L.prune_run_notes, input: { run_note_id: LAB_ROW.own_note } },
            write: { capability: L.prune_run_notes, input: { run_note_id: LAB_ROW.own_second_note } },
            // Refused at admission: no deposit request is owner-visible, so the deposit never runs.
            outward: file(LAB_ROW.repository.id),
            foreign: { capability: L.prune_run_notes, input: { run_note_id: LAB_ROW.foreign_note } },
          },
        },
      },
    };
  },
};
