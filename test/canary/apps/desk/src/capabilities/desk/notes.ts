/**
 * desk: an app with learning writes and no agents. Its notes are written,
 * listed and erased for good; it learns a member's tone from their own notes;
 * its screens poll the change read. The store is the app's own, in memory.
 */
import { z } from "zod";
import {
  LEARNING_FAILURE_STATES,
  NotFound,
  Registry,
  defineDerivedRecord,
  defineListChanges,
  listInput,
  listOutput,
  pageResult,
  pageWindow,
} from "@yourfriendaaron/capability";
import type { ChangeMarkReader } from "@yourfriendaaron/capability";

export const SCOPES = {
  NOTES_READ: "desk:notes.read",
  NOTES_WRITE: "desk:notes.write",
  NOTES_ERASE: "desk:notes.erase",
  TONE_LEARN: "desk:tone.learn",
} as const;

export const NOTE = "desk.note";
export const TONE = "desk.tone";

const Note = z.strictObject({ id: z.string(), text: z.string() });

/**
 * desk has activated visibility (`CAP-19`), so every capability declares one,
 * but the change read, which each watched type's read scope admits (`CAP-29`).
 */
const EVERY_MEMBER = {
  none: true,
  reason: "every note and tone is visible to every member of the desk",
  reattest_by: "2027-10-01",
} as const;

export interface DeskStore {
  notes: Map<string, string>;
  tones: Map<string, string>;
}

/** The app's registry over a store; the change read is bound to the change marks' read side. */
export function createDeskRegistry(changes: ChangeMarkReader, store: DeskStore = { notes: new Map(), tones: new Map() }): Registry {
  const registry = new Registry();
  let next = 0;

  registry.define({
    name: "list_notes",
    title: "List notes",
    summary: "The desk's notes, oldest first.",
    required_scope: SCOPES.NOTES_READ,
    visibility: EVERY_MEMBER,
    audit: "none",
    side_effects: ["read"],
    data_class: "internal",
    resource_type: NOTE,
    surfaces: ["rest"],
    rest: { method: "GET", path: "/v1/notes" },
    input: listInput({ sort: ["id"] }),
    output: listOutput(Note),
    handler: async (input) => {
      const { limit, offset } = pageWindow(input);
      const all = [...store.notes].map(([id, text]) => ({ id, text }));
      return pageResult(input, all.slice(offset, offset + limit), all.length);
    },
  });

  registry.define({
    name: "record_note",
    title: "Record a note",
    summary: "Write one note as its author typed it.",
    required_scope: SCOPES.NOTES_WRITE,
    visibility: EVERY_MEMBER,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: NOTE,
    resource_id: ({ output }) => output.id,
    surfaces: ["rest", "job"],
    rest: { method: "POST", path: "/v1/notes" },
    input: z.strictObject({ text: z.string().min(1).max(500) }),
    output: Note,
    handler: async (input) => {
      next += 1;
      const id = `note_${String(next)}`;
      store.notes.set(id, input.text);
      return { id, text: input.text };
    },
  });

  registry.define({
    name: "erase_note",
    title: "Erase a note",
    summary: "Remove one note for good.",
    required_scope: SCOPES.NOTES_ERASE,
    visibility: EVERY_MEMBER,
    side_effects: ["destructive"],
    data_class: "internal",
    resource_type: NOTE,
    resource_id_path: "id",
    surfaces: ["rest"],
    rest: { method: "DELETE", path: "/v1/notes/{id}" },
    concurrency: { none: true, reason: "an erasure removes the note whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    failure_states: [{ code: "not_found", status: 404, when: "no note carries that id" }],
    input: z.strictObject({ id: z.string().max(40) }),
    output: z.object({ id: z.string() }),
    handler: async (input) => {
      if (!store.notes.delete(input.id)) throw new NotFound(NOTE, input.id);
      return { id: input.id };
    },
  });

  // desk learns, and runs no agent: the derived type carries no remover and no lineage (`DATA-25`).
  defineDerivedRecord(registry, { domain: "desk", resource_type: TONE, data_class: "internal" });
  registry.define({
    name: "learn_tone",
    title: "Learn a tone",
    summary: "Store the tone the app derived from a member's own notes.",
    required_scope: SCOPES.TONE_LEARN,
    visibility: EVERY_MEMBER,
    side_effects: ["write", "learning"],
    data_class: "internal",
    resource_type: TONE,
    resource_id: ({ output }) => output.id,
    surfaces: ["job"],
    idempotency: "key",
    failure_states: [...LEARNING_FAILURE_STATES],
    input: z.strictObject({ member: z.string().max(40), tone: z.string().max(200) }),
    output: z.object({ id: z.string() }),
    handler: async (input) => {
      store.tones.set(input.member, input.tone);
      return { id: `tone_${input.member}` };
    },
  });

  defineListChanges({ watch: [{ resource_type: NOTE, read_scope: SCOPES.NOTES_READ }], changes, registry });
  return registry;
}
