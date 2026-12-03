/**
 * assist: an app that runs an agent. The agent reads firms and learns notes
 * from them, so the domain holds the derived erasure (`DATA-20a`): erasing a
 * firm chains `erase_derived`, which removes the notes learned from it and
 * the transcript rows that read it.
 */
import { z } from "zod";
import {
  LEARNING_FAILURE_STATES,
  NotFound,
  Registry,
  createMemoryLineageStore,
  defineDerivedRecord,
  defineEraseDerived,
} from "@yourfriendaaron/capability";
import type { DerivedTranscripts, ErasableLineageStore } from "@yourfriendaaron/capability";

export const SCOPES = {
  FIRMS_READ: "assist:firms.read",
  FIRMS_ERASE: "assist:firms.erase",
  NOTES_LEARN: "assist:notes.learn",
  DERIVED_ERASE: "assist:derived.erase",
} as const;

export const FIRM = "assist.firm";
export const NOTE = "assist.note";

/** The agent the app runs: it reads firms (`CAP-30e`). */
export const AGENTS = [{ name: "firm_researcher", read_set: { resource_types: [FIRM] } }] as const;

export interface AssistStore {
  firms: Map<string, string>;
  notes: Map<string, string>;
}

export interface AssistPorts {
  lineage: ErasableLineageStore;
  transcripts: DerivedTranscripts;
}

/**
 * The derived erasure carries a visibility opt-out of its own, which activates
 * visibility for the app (`CAP-19`), so each capability declares one.
 */
const EVERY_MEMBER = {
  none: true,
  reason: "every firm and every learned note is visible to every member of the team",
  reattest_by: "2027-10-01",
} as const;

const unwiredTranscripts: DerivedTranscripts = {
  removeDerivedFrom: async () => 0,
};

export function createAssistRegistry(
  store: AssistStore = { firms: new Map(), notes: new Map() },
  ports: AssistPorts = { lineage: createMemoryLineageStore(), transcripts: unwiredTranscripts },
): Registry {
  const registry = new Registry();
  registry.registerAgentDefinitions(AGENTS);

  defineDerivedRecord(registry, {
    domain: "assist",
    resource_type: NOTE,
    data_class: "internal",
    remover: async (ids) => ids.filter((id) => store.notes.delete(id)).length,
  });
  defineEraseDerived(registry, {
    domain: "assist",
    required_scope: SCOPES.DERIVED_ERASE,
    store: ports.lineage,
    search: { none: true, reason: "assist searches none of its notes" },
    transcripts: ports.transcripts,
    logger: { internal: () => undefined },
    reattest_by: "2027-10-01",
  });

  registry.define({
    name: "read_firm",
    title: "Read a firm",
    summary: "One firm the agent researches.",
    required_scope: SCOPES.FIRMS_READ,
    visibility: EVERY_MEMBER,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: FIRM,
    resource_id_path: "id",
    surfaces: ["job"],
    failure_states: [{ code: "not_found", status: 404, when: "no firm carries that id" }],
    input: z.strictObject({ id: z.string().max(40) }),
    output: z.object({ id: z.string(), name: z.string() }),
    handler: async (input) => {
      const name = store.firms.get(input.id);
      if (name === undefined) throw new NotFound(FIRM, input.id);
      return { id: input.id, name };
    },
  });

  registry.define({
    name: "learn_note",
    title: "Learn a note",
    summary: "Store a note the agent derived from the firms it read.",
    required_scope: SCOPES.NOTES_LEARN,
    visibility: EVERY_MEMBER,
    side_effects: ["write", "learning"],
    data_class: "internal",
    resource_type: NOTE,
    resource_id: ({ output }) => output.id,
    surfaces: ["job"],
    idempotency: "key",
    failure_states: [...LEARNING_FAILURE_STATES],
    input: z.strictObject({ text: z.string().max(400) }),
    output: z.object({ id: z.string() }),
    handler: async (input) => {
      const id = `note_${String(store.notes.size + 1)}`;
      store.notes.set(id, input.text);
      return { id };
    },
  });

  registry.define({
    name: "erase_firm",
    title: "Erase a firm",
    summary: "Remove one firm for good, and what was learned from it.",
    required_scope: SCOPES.FIRMS_ERASE,
    visibility: EVERY_MEMBER,
    side_effects: ["destructive"],
    data_class: "internal",
    resource_type: FIRM,
    resource_id_path: "id",
    surfaces: ["job"],
    concurrency: { none: true, reason: "an erasure removes the firm whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    failure_states: [{ code: "not_found", status: 404, when: "no firm carries that id" }],
    input: z.strictObject({ id: z.string().max(40) }),
    output: z.object({ id: z.string() }),
    handler: async (input) => {
      if (!store.firms.delete(input.id)) throw new NotFound(FIRM, input.id);
      return { id: input.id };
    },
  });

  return registry;
}
