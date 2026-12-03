/**
 * as-vuf.4, the read set (as-vuf "Read set"): a read — done or staged —
 * grows the task's read set from what the runtime names, never from what the model says: a
 * read capability's `resource_type` with the id at its `resource_id_path`,
 * a list output's row ids, search's returned `(resource_type, row_id)`, and
 * `{ resource_type, id: "*" }` for a read it cannot name by id. A write adds
 * nothing. The set is kept on the task's row, deduplicated and sorted
 * (`DATA-20`); the PostgreSQL column is `test/live/agent-tasks.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry } from "@yourfriendaaron/capability";
import type { Capability, Invoke } from "@yourfriendaaron/capability";
import { UNNAMED_READ, createAgentTaskActivities, mergeReadSet, readSetEntriesOf } from "../src/index.js";
import { APP, appFixture, taskSpec } from "./support/fixture.js";

const common = {
  data_class: "internal",
  surfaces: ["job", "mcp"],
  failure_states: [],
  concurrency: { none: true, reason: "the fixture reads" },
  reversal: { none: true, reason: "the fixture reads" },
  title: "A fixture capability",
  summary: "A fixture capability.",
  handler: async () => ({}),
} as const;

/** Four reads, one of each kind the read set names, and a write. */
function registry(): Registry {
  const caps = [
    { name: "read_grant", required_scope: `${APP}:read`, side_effects: ["read"], resource_type: `${APP}.grant`, resource_id_path: "grant.id", input: z.strictObject({ grant: z.strictObject({ id: z.string().max(40) }) }), output: z.object({ state: z.string().max(40) }) },
    { name: "list_notes", required_scope: `${APP}:read`, side_effects: ["read"], resource_type: `${APP}.note`, input: z.strictObject({}), output: z.object({ items: z.array(z.object({})).max(10) }) },
    { name: "find_records", required_scope: `${APP}:read`, side_effects: ["read"], resource_type: `${APP}.grant`, input: z.strictObject({ q: z.string().max(40) }), output: z.object({ items: z.array(z.object({})).max(10) }) },
    { name: "count_grants", required_scope: `${APP}:read`, side_effects: ["read"], resource_type: `${APP}.grant`, input: z.strictObject({}), output: z.object({ count: z.number() }) },
    { name: "peek_audit", required_scope: `${APP}:read`, side_effects: ["read"], resource_type: `${APP}.audit`, resource_id_path: "audit.id", confirmation: { confirmer_role: "grants.lead", four_eyes: true, on_confirm: "open_audit" }, input: z.strictObject({ audit: z.strictObject({ id: z.string().max(40) }) }), output: z.object({ state: z.string().max(40) }) },
    { name: "record_note", required_scope: `${APP}:notes.create`, side_effects: ["write"], resource_type: `${APP}.note`, idempotency: "key", input: z.strictObject({ text: z.string().max(200) }), output: z.object({ note_id: z.string().max(40) }) },
  ];
  const made = new Registry();
  made.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [] } }]);
  for (const cap of caps) made.define({ ...common, ...cap, audit_action: `${APP}.${cap.name}` } as unknown as Capability<z.ZodType, z.ZodType>);
  return made;
}

const OUTPUTS: Record<string, unknown> = {
  read_grant: { state: "open" },
  list_notes: { items: [{ id: "n-1" }, { note_id: "n-2" }, { text: "an item with no id" }] },
  find_records: { items: [{ resource_type: `${APP}.grant`, row_id: "g-3", title: "a card" }] },
  count_grants: { count: 2 },
  peek_audit: { state: "sealed" },
  record_note: { note_id: "n-9" },
};

describe("the read set's entries", () => {
  const cap = (fields: Partial<Parameters<typeof readSetEntriesOf>[0]>) =>
    ({ side_effects: ["read"], search: undefined, resource_type: `${APP}.grant`, resource_id_path: undefined, ...fields }) as Parameters<typeof readSetEntriesOf>[0];

  it("names a read by its resource_id_path, a list by its row ids, search by its cards, and the whole type otherwise", () => {
    expect(readSetEntriesOf(cap({ resource_id_path: "grant.id" }), { grant: { id: "g-1" } }, { state: "open" })).toEqual([{ resource_type: `${APP}.grant`, id: "g-1" }]);
    expect(readSetEntriesOf(cap({ resource_type: `${APP}.note` }), {}, OUTPUTS["list_notes"])).toEqual([
      { resource_type: `${APP}.note`, id: "n-1" },
      { resource_type: `${APP}.note`, id: "n-2" },
      { resource_type: `${APP}.note`, id: UNNAMED_READ },
    ]);
    expect(readSetEntriesOf(cap({}), { q: "x" }, OUTPUTS["find_records"])).toEqual([{ resource_type: `${APP}.grant`, id: "g-3" }]);
    expect(readSetEntriesOf(cap({}), {}, { count: 2 })).toEqual([{ resource_type: `${APP}.grant`, id: "*" }]);
    // A path the input does not fill names no id: the whole type, never a guess.
    expect(readSetEntriesOf(cap({ resource_id_path: "grant.id" }), { grant: {} }, {})).toEqual([{ resource_type: `${APP}.grant`, id: "*" }]);
    expect(readSetEntriesOf(cap({ side_effects: ["write"] }), {}, OUTPUTS["list_notes"])).toEqual([]);
  });

  it("merges sets deduplicated and sorted by type, then id", () => {
    const a = { resource_type: "b.x", id: "2" };
    const b = { resource_type: "a.y", id: "*" };
    expect(mergeReadSet([a], [b, a, { resource_type: "b.x", id: "10" }])).toEqual([b, { resource_type: "b.x", id: "10" }, a]);
  });
});

describe("an agent task's read set", () => {
  it("grows from each done read and is kept on the task's row; a write adds nothing", async () => {
    const app = appFixture();
    const caps = registry();
    const invoke = (async (cap: { name: string }) => OUTPUTS[cap.name]) as unknown as Invoke;
    const activities = createAgentTaskActivities({ ...app.deps, registry: caps, invoke });
    const spec = taskSpec();
    await activities.beginTask({ spec, trigger_id: "trg_read_set" });
    const calls = [
      { name: "read_grant", input: { grant: { id: "g-1" } } },
      { name: "list_notes", input: {} },
      { name: "find_records", input: { q: "grant" } },
      { name: "count_grants", input: {} },
      { name: "record_note", input: { text: "noted" } },
    ];
    const offered = calls.map((call) => `${APP}_${call.name}`);
    for (const [index, call] of calls.entries()) {
      const outcome = await activities.act({ spec, round: 1, index, step: index + 1, call: { name: `${APP}_${call.name}`, input: call.input }, offered });
      expect(outcome).toMatchObject({ kind: "result", result: { outcome: "done" } });
    }
    expect(app.store.tasks.get(spec.task_id)?.read_set).toEqual([
      { resource_type: `${APP}.grant`, id: "*" },
      { resource_type: `${APP}.grant`, id: "g-1" },
      { resource_type: `${APP}.grant`, id: "g-3" },
      { resource_type: `${APP}.note`, id: "*" },
      { resource_type: `${APP}.note`, id: "n-1" },
      { resource_type: `${APP}.note`, id: "n-2" },
    ]);
    expect(await app.store.readSet({ task_id: spec.task_id })).toEqual(app.store.tasks.get(spec.task_id)?.read_set);
  });

  it("grows the read set from a read that staged for a confirmer: its output is answered either way (CAP-30)", async () => {
    const app = appFixture();
    const caps = registry();
    // The pipeline's step 5a answer for an act outside its mandate's bounds: staged (`AUTHZ-15b`).
    const invoke = (async (cap: { name: string }, _input: unknown, _ctx: unknown, meta: { onMandatedAct?: (standing: { within: boolean }) => void }) => {
      if (cap.name === "peek_audit") meta.onMandatedAct?.({ within: false });
      return OUTPUTS[cap.name];
    }) as unknown as Invoke;
    const activities = createAgentTaskActivities({ ...app.deps, registry: caps, invoke });
    const spec = taskSpec();
    await activities.beginTask({ spec, trigger_id: "trg_read_set_staged" });
    const outcome = await activities.act({
      spec,
      round: 1,
      index: 0,
      step: 1,
      call: { name: `${APP}_peek_audit`, input: { audit: { id: "a-1" } } },
      offered: [`${APP}_peek_audit`],
    });
    expect(outcome).toMatchObject({ kind: "result", result: { outcome: "staged" } });
    expect(app.store.tasks.get(spec.task_id)?.acts).toEqual([expect.objectContaining({ capability: "peek_audit", outcome: "staged" })]);
    expect(app.store.tasks.get(spec.task_id)?.read_set).toEqual([{ resource_type: `${APP}.audit`, id: "a-1" }]);
  });
});
