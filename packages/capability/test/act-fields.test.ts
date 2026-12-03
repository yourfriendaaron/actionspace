/**
 * Editable staged acts (`MCP-36`) over the memory store: a capability opts
 * fields in with no core change, the edit is read against its record and
 * the capability's own input schema, the restage runs once, and a confirm
 * carrying values the staging was not composed with is refused.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  A2uiActionMessage as ActionMessage,
  ACT_EDIT_INTERACTION,
  ITEM_CEILING,
  InvalidInput,
  BASE_CATALOG,
  BASE_COMPONENTS,
  actField,
  askChoice,
  createCatalog,
  defineCatalogComponent,
  issueInteraction,
  prop,
  createMemoryInteractionStore,
  readStagedActDecision,
  defineActEditor,
  defineEditableAct,
  issueStagedActEdit,
  requireEditsApplied,
  reviseStagedAct,
  composeStagedAct,
  StagedActView,
} from "../src/index.js";
import type { A2uiActionMessage, ActEdit, AnswerValue, StagedActInput } from "../src/index.js";
import { createMemoryDomainHandles } from "../src/testing.js";
import { TEXT_MAX } from "../src/interaction/catalog.js";

const T0 = new Date("2026-11-22T10:00:00Z");
const unit = { handle: {} };
const ALICE = "usr_alice";

/** An adopter's capability, shaped as a registered one: the editor reads only these three. */
const bookRoom = {
  name: "book_room",
  required_scope: "rooms:book",
  input: z.strictObject({
    room_id: z.string().startsWith("rm_"),
    title: z.string().min(1).max(80),
    seats: z.number().int().min(1).max(40),
    on: z.iso.date(),
    notify: z.boolean().optional(),
    note: z.string().max(200).optional(),
  }),
};
const editor = defineActEditor({
  acts: [defineEditableAct(bookRoom, {
    room: actField.select("room_id", "Room"),
    title: actField.text("title", "Title", { max: 80 }),
    seats: actField.number("seats", "Seats", { min: 1, max: 40 }),
    on: actField.date("on", "Date", { earliest: "2026-11-22" }),
    notify: actField.boolean("notify", "Tell attendees"),
    note: actField.text("note", "Note", { max: 200, required: false }),
  })],
});
// `pine` is a record the app offers that the capability's own input refuses: its id is not a room id.
const LABELS = new Map([["rm_oak", "Oak room"], ["rm_elm", "Elm room"], ["pine", "Pine room (retired)"]]);
const STAGED = { room_id: "rm_oak", title: "Planning", seats: 6, on: "2026-11-30", notify: true };
const VIEW = {
  staged_id: "stg00001", title: "Book a room", consequence: "One booking, for your confirmation.", approve_label: "Book it", deny_label: "Not now",
  irreversible: false, state: "pending" as const, preview: ["Planning, Oak room, 30 November"],
};

async function issued(input: StagedActInput["input"] = STAGED) {
  const store = createMemoryInteractionStore();
  const { surface, interaction_id } = await issueStagedActEdit({
    store, unit, editor, subject: ALICE, context_id: "cnv_1:acts", view: VIEW,
    acts: [{ capability: "book_room", input, choices: { room: ["rm_oak", "rm_elm", "pine"] } }], records: LABELS, now: T0,
  });
  return { store, surface, id: interaction_id! };
}

const action = (surfaceId: string, context: Record<string, AnswerValue>, name: A2uiActionMessage["action"]["name"] = "submit"): A2uiActionMessage => ({
  version: "1.0",
  action: { name, surfaceId, sourceComponentId: name, timestamp: T0.toISOString(), context: context as A2uiActionMessage["action"]["context"] },
});

const revise = (store: ReturnType<typeof createMemoryInteractionStore>, message: A2uiActionMessage, scopes = ["rooms:book"]) => {
  const restaged: ActEdit[] = [];
  const run = reviseStagedAct({ store, unit, editor, subject: ALICE, scopes, message, now: T0, restage: async (edit) => { restaged.push(edit); return "stg_2"; } });
  return { run, restaged };
};

describe("an adopter's capability opts staged-act fields in with no core change", () => {
  it("shows each declared field present in the staged input, seeded from it, inside the catalog", async () => {
    const { surface, id } = await issued();
    expect(id).toMatch(/^isf_[0-9a-f]{32}$/);
    expect("surface" in BASE_CATALOG.read(surface)).toBe(true);
    const created = (surface[0] as { createSurface: { components: { component: string; id: string }[]; dataModel: { answer: unknown } } }).createSurface;
    expect(created.components.map((c) => c.component)).toEqual(expect.arrayContaining(["StagedAct", "Select", "TextField", "NumberField", "DatePicker", "Toggle", "Button"]));
    // The absent `note` shows no control: setting it would build an act the person was not shown.
    expect(created.dataModel.answer).toEqual({ a0_room: "option_0", a0_title: "Planning", a0_seats: 6, a0_on: "2026-11-30", a0_notify: true });
    expect(JSON.stringify(surface)).not.toContain("rm_");
  });

  it("gives the plain staged act when no declared field is present", async () => {
    const store = createMemoryInteractionStore();
    const out = await issueStagedActEdit({
      store, unit, editor, subject: ALICE, context_id: "cnv_1:acts", view: VIEW, acts: [{ capability: "cancel_room", input: { booking_id: "bk_1" } }], records: LABELS, now: T0,
    });
    expect(out.interaction_id).toBeNull();
    expect(store.records.size).toBe(0);
  });

  it("refuses at definition a path the input does not hold, a field not built by actField, a bad key and a doubled path", () => {
    expect(() => defineEditableAct(bookRoom, { floor: actField.text("room.floor", "Floor") })).toThrow(/holds no "room.floor"/);
    expect(() => defineEditableAct(bookRoom, { title: { kind: "text", path: ["title"], label: "Title", required: true } as never })).toThrow(/not built with actField/);
    expect(() => defineEditableAct(bookRoom, { Title: actField.text("title", "Title") })).toThrow(/snake_case/);
    expect(() => defineEditableAct(bookRoom, { a: actField.text("title", "A"), b: actField.text("title", "B") })).toThrow(/twice/);
    expect(() => defineEditableAct(bookRoom, {})).toThrow(/1 to/);
  });

  it("refuses at definition a field on a path the app names as the act's identity, or under one", () => {
    expect(() => defineEditableAct(bookRoom, { room: actField.select("room_id", "Room") }, { identity: ["room_id"] })).toThrow(/identity "room_id"/);
    const nested = { name: "forward", input: z.strictObject({ message_id: z.string(), to: z.strictObject({ contact_id: z.string() }) }) };
    expect(() => defineEditableAct(nested, { to: actField.select("to.contact_id", "To") }, { identity: ["to"] })).toThrow(/identity "to"/);
    expect(() => defineEditableAct(nested, { to: actField.select("to.contact_id", "To") }, { identity: ["message_id"] })).not.toThrow();
    expect(() => defineEditableAct(nested, { to: actField.select("to.contact_id", "To") }, { identity: ["to.contact"] })).toThrow(/holds no "to.contact"/);
  });
});

describe("the edit is read against its record and the capability's input (MCP-36a)", () => {
  it("refuses an edit record from another context as not found when the caller names its context, and leaves it open", async () => {
    const { store, id } = await issued();
    const restaged: ActEdit[] = [];
    const inContext = (context_id: string) =>
      reviseStagedAct({ store, unit, editor, subject: ALICE, context_id, scopes: ["rooms:book"], message: action(id, { a0_seats: 8 }), now: T0, restage: async (edit) => { restaged.push(edit); } });
    await expect(inContext("cnv_2:acts")).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(store.records.get(id)?.status).toBe("issued");
    expect(restaged).toEqual([]);
    await expect(inContext("cnv_1:acts")).resolves.toMatchObject({ replayed: false });
  });

  it("hands the restage the adjusted input, parsed by the capability's schema, once", async () => {
    const { store, id } = await issued();
    const first = revise(store, action(id, { a0_room: "option_1", a0_seats: 8 }));
    await expect(first.run).resolves.toMatchObject({ restaged: "stg_2", replayed: false });
    expect(first.restaged).toEqual([{
      kind: "act_edit", staged_id: "stg00001", changed: ["a0_room", "a0_seats"],
      acts: [{ capability: "book_room", input: { ...STAGED, room_id: "rm_elm", seats: 8 } }],
    }]);
    const again = revise(store, action(id, { a0_room: "option_1", a0_seats: 8 }));
    await expect(again.run).resolves.toMatchObject({ restaged: null, replayed: true });
    expect(again.restaged).toEqual([]);
    // Another edit of the surface the first one replaced is the superseded surface's, not a conflict (`MCP-36b`).
    await expect(revise(store, action(id, { a0_seats: 9 })).run).rejects.toMatchObject({ code: "superseded", status: 410, extensions: undefined });
  });

  // C14: of two revisions racing on one surface, the loser was 409 conflict; its surface is the one the winner replaced, so it is 410 superseded carrying the new surface's id.
  it("answers the losing one of two racing edits 410 superseded with the winner's new surface id, as an edit after it", async () => {
    const { store, id } = await issued();
    // As on PostgreSQL: both read the record open, and the loser's conditional write waits until the winner's unit, restage included, is done.
    let reads = 0;
    let bothRead = (): void => undefined;
    const read = new Promise<void>((resolve) => { bothRead = resolve; });
    let winnerDone = (): void => undefined;
    const done = new Promise<void>((resolve) => { winnerDone = resolve; });
    let writes = 0;
    const racing = {
      ...store,
      get: async (u: typeof unit, key: string) => {
        const found = await store.get(u, key);
        if (key === id && ++reads === 4) bothRead();
        return found;
      },
      answer: async (u: typeof unit, args: Parameters<typeof store.answer>[1]) => {
        await read;
        if (++writes === 2) await done;
        return store.answer(u, args);
      },
    };
    const fresh: string[] = [];
    const edit = (seats: number) => reviseStagedAct({
      store: racing, unit, editor, subject: ALICE, context_id: "cnv_1:acts", scopes: ["rooms:book"], message: action(id, { a0_seats: seats }), now: T0,
      restage: async (made) => {
        const { interaction_id } = await issueStagedActEdit({
          store, unit, editor, subject: ALICE, context_id: "cnv_1:acts", view: { ...VIEW, staged_id: "stg00002" },
          acts: [{ capability: "book_room", input: made.acts[0]!.input as StagedActInput["input"], choices: { room: ["rm_oak", "rm_elm", "pine"] } }], records: LABELS, now: T0,
        });
        fresh.push(interaction_id!);
        winnerDone();
        return interaction_id;
      },
    });
    const results = await Promise.allSettled([edit(8), edit(9)]);
    expect(results.filter((each) => each.status === "fulfilled")).toHaveLength(1);
    expect(fresh).toHaveLength(1);
    const lost = results.flatMap((each) => (each.status === "rejected" ? [each.reason as unknown] : []));
    expect(lost).toEqual([expect.objectContaining({ code: "superseded", status: 410, extensions: { surface_id: fresh[0] } })]);
    await expect(revise(store, action(id, { a0_seats: 10 })).run).rejects.toMatchObject({ code: "superseded", status: 410, extensions: { surface_id: fresh[0] } });
    // The decision path names the same surface.
    await expect(readStagedActDecision({ store, unit, subject: ALICE, context_id: "cnv_1:acts", message: action(id, {}, "approve"), now: T0 }))
      .rejects.toMatchObject({ code: "superseded", status: 410, extensions: { surface_id: fresh[0] } });
  });

  it.each([
    ["an undeclared field", { a0_room_id: "rm_elm" }, "context.a0_room_id", "not_asked"],
    ["a field absent from the staged act", { a0_note: "hi" }, "context.a0_note", "not_asked"],
    ["an option never issued", { a0_room: "option_9" }, "context.a0_room", "option_not_issued"],
    ["a raw record id in place of an option", { a0_room: "rm_elm" }, "context.a0_room", "option_not_issued"],
    ["a value the field refuses", { a0_seats: 41 }, "context.a0_seats", "not_a_number"],
    ["a date before the earliest", { a0_on: "2026-11-01" }, "context.a0_on", undefined],
  ])("refuses %s with 422 and runs no restage, leaving the record open", async (_name, context, path, code) => {
    const { store, id } = await issued();
    const attempt = revise(store, action(id, context as Record<string, AnswerValue>));
    await expect(attempt.run).rejects.toMatchObject({ code: "invalid_input", status: 422, issues: [expect.objectContaining({ path, ...(code === undefined ? {} : { code }) })] });
    expect(attempt.restaged).toEqual([]);
    expect(store.records.get(id)?.status).toBe("issued");
  });

  it("refuses an input the capability's own schema refuses, at the field's answer key", async () => {
    const { store, id } = await issued();
    // The field takes any option the record issued; the capability takes only a room id.
    const attempt = revise(store, action(id, { a0_room: "option_2" }));
    await expect(attempt.run).rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ path: "context.a0_room", code: "invalid_format" })] });
    expect(attempt.restaged).toEqual([]);
    expect(store.records.get(id)?.status).toBe("issued");
  });

  it("refuses a caller without the act's scope with 403, another subject's or a forged surface with 404, and an approve as an edit", async () => {
    const { store, id } = await issued();
    await expect(revise(store, action(id, { a0_seats: 8 }), []).run).rejects.toMatchObject({ code: "forbidden", status: 403 });
    const bob = reviseStagedAct({ store, unit, editor, subject: "usr_bob", scopes: ["rooms:book"], message: action(id, { a0_seats: 8 }), now: T0, restage: async () => null });
    await expect(bob).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(revise(store, action("isf_0123456789abcdef0123456789abcdef", {})).run).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(revise(store, action(id, {}, "approve")).run).rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ code: "not_an_edit" })] });
    expect(store.records.get(id)?.status).toBe("issued");
  });

  it("refuses a superseded or expired surface with 410", async () => {
    const { store, id } = await issued();
    await store.supersede(unit, { subject: ALICE, context_id: "cnv_1:acts" });
    await expect(revise(store, action(id, { a0_seats: 8 })).run).rejects.toMatchObject({ code: "superseded", status: 410, detail: expect.stringContaining("Nothing was changed") });
    const fresh = await issued();
    const late = reviseStagedAct({
      store: fresh.store, unit, editor, subject: ALICE, scopes: ["rooms:book"], message: action(fresh.id, { a0_seats: 8 }), now: new Date(T0.getTime() + 86_400_000), restage: async () => null,
    });
    await expect(late).rejects.toMatchObject({ code: "expired", status: 410, detail: expect.stringContaining("expired. Nothing was changed") });
  });
});

describe("a confirm runs only the values the staging was composed with (MCP-36c)", () => {
  it("decides an approve carrying the composed values, and refuses one carrying others or not all of them with 409", async () => {
    const { store, id } = await issued();
    const decide = (message: A2uiActionMessage) => readStagedActDecision({ store, unit, subject: ALICE, context_id: "cnv_1:acts", message, now: T0 });
    const composed = { a0_room: "option_0", a0_title: "Planning", a0_seats: 6, a0_on: "2026-11-30", a0_notify: true };
    await expect(decide(action(id, composed, "approve"))).resolves.toEqual({ staged_id: "stg00001", decision: "approve" });
    await expect(decide(action(id, {}, "approve"))).rejects.toMatchObject({ code: "conflict", status: 409, detail: expect.stringContaining("edits_not_applied") });
    await expect(decide(action(id, { a0_seats: 6, a0_room: "option_0" }, "approve"))).rejects.toMatchObject({ code: "conflict", status: 409 });
    await expect(decide(action(id, { ...composed, a0_seats: 9 }, "approve"))).rejects.toMatchObject({ code: "conflict", status: 409, detail: expect.stringContaining("Apply the changes") });
    await expect(decide(action(id, { a0_bogus: 1 }, "approve"))).rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ code: "not_asked" })] });
    await expect(decide(action(id, { a0_seats: 9 }, "deny"))).resolves.toEqual({ staged_id: "stg00001", decision: "deny" });
    await expect(readStagedActDecision({ store, unit, subject: "usr_bob", context_id: "cnv_1:acts", message: action(id, {}, "approve"), now: T0 })).rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it("refuses a decision on a surface an edit replaced with 410, and context on the plain surface with 422", async () => {
    const { store, id } = await issued();
    await revise(store, action(id, { a0_seats: 8 })).run;
    await expect(readStagedActDecision({ store, unit, subject: ALICE, context_id: "cnv_1:acts", message: action(id, {}, "approve"), now: T0 })).rejects.toMatchObject({ code: "superseded", status: 410 });
    await expect(readStagedActDecision({ store, unit, subject: ALICE, context_id: "cnv_1:acts", message: action("sta_stg00001", { a0_seats: 8 }, "approve"), now: T0 }))
      .rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ code: "not_asked" })] });
    expect(store.records.get(id)?.tool).toBe(ACT_EDIT_INTERACTION);
  });

  it("refuses an approve of the plain surface, or a confirm with no surface, while the staging's edit is open, with 409", async () => {
    const { store, id } = await issued();
    const base = { store, unit, subject: ALICE, context_id: "cnv_1:acts", now: T0 };
    await expect(readStagedActDecision({ ...base, message: action("sta_stg00001", {}, "approve") })).rejects.toMatchObject({
      code: "conflict", status: 409, detail: expect.stringContaining("edits_not_applied"),
    });
    await expect(requireEditsApplied({ ...base, staged_id: "stg00001" })).rejects.toMatchObject({ code: "conflict", status: 409, detail: expect.stringContaining("edits_not_applied") });
    // A deny runs nothing, and a staging with no edit record, or one in another context, is unaffected.
    await expect(readStagedActDecision({ ...base, message: action("sta_stg00001", {}, "deny") })).resolves.toEqual({ staged_id: "stg00001", decision: "deny" });
    await expect(readStagedActDecision({ ...base, message: action("sta_stg00002", {}, "approve") })).resolves.toEqual({ staged_id: "stg00002", decision: "approve" });
    await expect(requireEditsApplied({ ...base, staged_id: "stg00002" })).resolves.toBeUndefined();
    await expect(requireEditsApplied({ ...base, context_id: "cnv_2:acts", staged_id: "stg00001" })).resolves.toBeUndefined();
    // Another context's edit record is not this one's surface.
    await expect(readStagedActDecision({ ...base, context_id: "cnv_2:acts", message: action(id, {}, "deny") })).rejects.toMatchObject({ code: "not_found", status: 404 });
  });
});

describe("a staging's surface stays inside the catalog within the editor's own bounds (MCP-36)", () => {
  const NOTED = { ...STAGED, note: "Bring the Q3 deck" };
  const many = (count: number, input: StagedActInput["input"] = NOTED): StagedActInput[] =>
    Array.from({ length: count }, () => ({ capability: "book_room", input, choices: { room: ["rm_oak", "rm_elm"] } }));
  const stage = (store: ReturnType<typeof createMemoryInteractionStore>, acts: StagedActInput[], on = editor, records: ReadonlyMap<string, string> = LABELS) =>
    issueStagedActEdit({ store, unit, editor: on, subject: ALICE, context_id: "cnv_1:acts", view: VIEW, acts, records, now: T0 });
  type Created = { createSurface: { components: Record<string, unknown>[]; dataModel: { answer: Record<string, unknown> } } };
  const created = (surface: unknown) => (surface as Created[])[0]!.createSurface;

  it("groups each act's fields, so 5 acts of 6 fields (30) and 13 acts of 6 compose inside the catalog", async () => {
    for (const count of [5, 13]) {
      const { surface } = await stage(createMemoryInteractionStore(), many(count));
      expect("surface" in BASE_CATALOG.read(surface)).toBe(true);
      expect(created(surface).components.filter((c) => typeof c["label"] === "string" && String(c["label"]).endsWith(`, change ${String(count)}`))).toHaveLength(6);
    }
  });

  it("cuts a 200-character label to the catalog's bound when two acts show it, keeping each act's suffix", async () => {
    const wide = defineActEditor({ acts: [defineEditableAct(bookRoom, { title: actField.text("title", "L".repeat(200), { max: 80 }) })] });
    const { surface } = await stage(createMemoryInteractionStore(), many(2, STAGED), wide);
    expect("surface" in BASE_CATALOG.read(surface)).toBe(true);
    const labels = created(surface).components.filter((c) => c["component"] === "TextField").map((c) => String(c["label"]));
    expect(labels.map((label) => label.length)).toEqual([200, 200]);
    expect(labels.map((label) => label.slice(-10))).toEqual([", change 1", ", change 2"]);
  });

  it("refuses a staging whose fields no surface holds with 422 staging_too_large, naming the bound, and issues nothing", async () => {
    const store = createMemoryInteractionStore();
    await expect(stage(store, many(14))).rejects.toMatchObject({
      code: "invalid_input", status: 422, issues: [expect.objectContaining({ path: "acts", code: "staging_too_large", message: expect.stringContaining("100") })],
    });
    expect(store.records.size).toBe(0);
  });

  it("cuts a long preview line and keeps the first 20 lines on the edit surface as on the plain one, so the stored view meets its schema", async () => {
    const long = `Forward: Q3 figures, to ${"a".repeat(2500)}@example.com`;
    const view = { ...VIEW, preview: [long, ...Array.from({ length: 21 }, (_, index) => `Line ${String(index)}`)] };
    const store = createMemoryInteractionStore();
    const { surface, interaction_id } = await issueStagedActEdit({ store, unit, editor, subject: ALICE, context_id: "cnv_1:acts", view, acts: many(1, STAGED), records: LABELS, now: T0 });
    expect("surface" in BASE_CATALOG.read(surface)).toBe(true);
    const texts = (shown: unknown) => (shown as Created[])[0]!.createSurface.components.filter((c) => c["component"] === "Text").map((c) => String(c["text"]));
    expect(texts(surface)).toEqual(texts(composeStagedAct(view)));
    expect(texts(surface)).toHaveLength(20);
    expect(texts(surface)[0]).toHaveLength(TEXT_MAX);
    expect(texts(surface)[0]?.endsWith("…")).toBe(true);
    expect(StagedActView.safeParse((store.records.get(interaction_id!)?.spec.input as { view: unknown }).view).success).toBe(true);
  });

  it("refuses a staged value its own field would refuse, such as 2500 characters of text, with 422 naming the field and its bound, and issues nothing", async () => {
    const plain = defineActEditor({ acts: [defineEditableAct(bookRoom, { title: actField.text("title", "Title") })] });
    const store = createMemoryInteractionStore();
    await expect(stage(store, many(1, { ...STAGED, title: "t".repeat(2500) }), plain)).rejects.toMatchObject({
      code: "invalid_input", status: 422,
      issues: [expect.objectContaining({ path: "acts.0.input.title", code: "staged_value_unfit", message: expect.stringContaining("500") })],
    });
    expect(store.records.size).toBe(0);
  });

  it("offers a select at most 20 of the app's records, always keeping the one the act holds", async () => {
    const rooms = Array.from({ length: 25 }, (_, index) => `rm_r${String(index).padStart(2, "0")}`);
    const labels = new Map(rooms.map((room) => [room, `Room ${room}`]));
    for (const held of ["rm_r03", "rm_r22"]) {
      const store = createMemoryInteractionStore();
      const { surface, interaction_id } = await stage(store, [{ capability: "book_room", input: { ...STAGED, room_id: held }, choices: { room: rooms } }], editor, labels);
      expect("surface" in BASE_CATALOG.read(surface)).toBe(true);
      const select = created(surface).components.find((c) => c["component"] === "Select") as { options: { value: string; label: string }[] };
      expect(select.options).toHaveLength(20);
      const seeded = created(surface).dataModel.answer["a0_room"];
      expect(select.options.find((option) => option.value === seeded)?.label).toBe(`Room ${held}`);
      // The held record round-trips: applying it unchanged stages the act as it was.
      const attempt = revise(store, action(interaction_id!, { a0_room: seeded as string }));
      await expect(attempt.run).resolves.toMatchObject({ replayed: false });
      expect(attempt.restaged[0]?.acts[0]?.input["room_id"]).toBe(held);
    }
  });
});

describe("the memory store holds to the caller's unit", () => {
  it("rolls an answered edit back with the unit when the restage is refused, and keeps it once the unit commits", async () => {
    const { store, id } = await issued();
    const handles = createMemoryDomainHandles();
    const refused = await handles.begin({ domain: "rooms", read_only: false });
    const attempt = reviseStagedAct({
      store, unit: refused, editor, subject: ALICE, scopes: ["rooms:book"], message: action(id, { a0_seats: 8 }), now: T0,
      restage: async () => {
        throw new InvalidInput([{ path: "acts.0", code: "recipient_not_recorded", message: "The app does not hold that record." }]);
      },
    });
    await expect(attempt).rejects.toMatchObject({ code: "invalid_input" });
    await refused.rollback();
    expect(store.records.get(id)?.status).toBe("issued");
    const kept = await handles.begin({ domain: "rooms", read_only: false });
    await reviseStagedAct({ store, unit: kept, editor, subject: ALICE, scopes: ["rooms:book"], message: action(id, { a0_seats: 8 }), now: T0, restage: async () => "stg_2" });
    await kept.commit();
    expect(store.records.get(id)?.status).toBe("answered");
  });
});

// An adopter's own approval card and field kind, written against the published API alone (`MCP-37`).
describe("an adopter's own approval card and field kind, with no core change (MCP-37)", () => {
  const NoticeCard = defineCatalogComponent({
    name: "NoticeCard",
    props: {
      title: prop.text(200),
      consequence: prop.text(500),
      approveLabel: prop.text(80),
      denyLabel: prop.text(80),
      irreversible: prop.boolean(),
      state: prop.enum(["pending", "working", "approved", "denied", "failed", "superseded", "held"]),
      outcome: prop.optional(prop.text(500)),
      preview: prop.optional(prop.child()),
      fields: prop.optional(prop.child()),
      body: prop.text(10_000),
      history: prop.lines(365),
      facts: prop.pairs(6),
      source: prop.href(),
      undo: prop.optional(prop.action(["undo"])),
    },
  });
  const RecipientList = defineCatalogComponent({ name: "RecipientList", props: { value: prop.binding(), groups: prop.lines(2, 10), most: prop.int(1, 1000) } });
  const catalog = createCatalog({ id: "notices:interactions/1", components: [...BASE_COMPONENTS, NoticeCard, RecipientList] });

  // The adopter's own reading of a recipient list: "to:" or "cc:" then an address, at least one To.
  const RECIPIENT = /^(to|cc):[^@\s]{1,64}@[^@\s]{1,189}$/;
  const Recipients = z.array(z.string().max(257).regex(RECIPIENT)).min(1).max(500).superRefine((list, ctx) => {
    if (!list.some((each) => each.startsWith("to:"))) ctx.addIssue({ code: "custom", message: "Name at least one To recipient.", params: { code: "no_to_recipient" } });
  });
  const sendNotice = {
    name: "send_notice",
    required_scope: "notices:send",
    input: z.strictObject({ notice_id: z.string().max(40), recipients: z.array(z.string().max(257)).max(500) }),
  };
  const editor = defineActEditor({
    catalog,
    acts: [defineEditableAct(sendNotice, {
      recipients: actField.custom("recipients", "Recipients", { component: "RecipientList", value: Recipients, props: { groups: ["To", "Cc"], most: 500 } }),
    })],
  });

  /** A 254-character address, distinct per index. */
  const address = (index: number) => `${`n${String(index).padStart(3, "0")}`.padEnd(64, "x")}@${"d".repeat(185)}.org`;
  const LIST = Array.from({ length: 500 }, (_, index) => `${index < 250 ? "to" : "cc"}:${address(index)}`);
  const VIEW = {
    staged_id: "stg00042", title: "Send the winter notice", consequence: "Every recipient gets the notice by email.", approve_label: "Send it", deny_label: "Hold it",
    irreversible: true, state: "pending" as const, preview: ["Winter notice, 500 recipients"],
  };
  const CARD = {
    component: "NoticeCard",
    props: {
      state: "held",
      body: "Winter hours begin on 1 December. ".repeat(300).slice(0, 10_000),
      history: Array.from({ length: 365 }, (_, day) => `Day ${String(day + 1)}: no notice sent`),
      facts: [{ label: "Audience", value: "Tenants, east wing" }, { label: "Channel", value: "Email" }],
      source: "/notices/ntc_winter",
      undo: { event: { name: "undo" } },
    },
    actions: ["undo"],
  };
  const DAY = 86_400;
  const later = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const stage = (store: ReturnType<typeof createMemoryInteractionStore>, context_id = "stg:stg00042", card: unknown = CARD) =>
    issueStagedActEdit({
      store, unit, editor, subject: ALICE, context_id, view: VIEW, card: card as never, ttl_seconds: DAY,
      acts: [{ capability: "send_notice", input: { notice_id: "ntc_winter", recipients: LIST } }], records: new Map(), now: T0,
    });
  type Created = { createSurface: { components: Record<string, unknown>[]; dataModel: { answer: Record<string, unknown> } } };
  const created = (surface: unknown) => (surface as Created[])[0]!.createSurface;
  const decide = (store: ReturnType<typeof createMemoryInteractionStore>, message: A2uiActionMessage, now = T0, context_id = "stg:stg00042") =>
    readStagedActDecision({ store, unit, subject: ALICE, context_id, message, now });

  // Catches a card that loses the app's long body, its year of history, its facts or its link, or a field drawn as a base input.
  it("draws the app's card with a 10,000-character body, 365 lines, its facts and link, and 500 addresses in its own field", async () => {
    const { surface } = await stage(createMemoryInteractionStore());
    expect("surface" in catalog.read(surface)).toBe(true);
    const [root, ...rest] = created(surface).components;
    expect(root).toMatchObject({ component: "NoticeCard", state: "held", fields: "edit", source: "/notices/ntc_winter", undo: { event: { name: "undo" } } });
    expect(String(root!["body"])).toHaveLength(10_000);
    expect(root!["history"]).toHaveLength(365);
    expect(rest.find((each) => each["component"] === "RecipientList")).toEqual({
      id: "field_a0_recipients", component: "RecipientList", groups: ["To", "Cc"], most: 500, value: { "@path": "/answer/a0_recipients" },
    });
    expect(created(surface).dataModel.answer["a0_recipients"]).toEqual(LIST);
    expect(LIST.every((each) => each.length === 257)).toBe(true);
  });

  // Catches an app field whose value skips the app's own schema or the capability's, or loses the app's refusal code.
  it("reads an edit of the addresses with the app's schema, then the capability's input, and restages the new list", async () => {
    const store = createMemoryInteractionStore();
    const { interaction_id } = await stage(store);
    const edit = (recipients: unknown) => {
      const restaged: ActEdit[] = [];
      const run = reviseStagedAct({ store, unit, editor, subject: ALICE, scopes: ["notices:send"], message: action(interaction_id!, { a0_recipients: recipients as AnswerValue }), now: T0, restage: async (made) => { restaged.push(made); return "stg00043"; } });
      return { run, restaged };
    };
    await expect(edit(LIST.filter((each) => each.startsWith("cc:"))).run).rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ code: "no_to_recipient" })] });
    await expect(edit(["bcc:someone@example.org"]).run).rejects.toMatchObject({ code: "invalid_input", status: 422 });
    await expect(edit([...LIST, "to:one.more@example.org"]).run).rejects.toMatchObject({ code: "invalid_input", status: 422 });
    await expect(edit("to:someone@example.org").run).rejects.toMatchObject({ code: "invalid_input", status: 422 });
    expect(store.records.get(interaction_id!)?.status).toBe("issued");
    const trimmed = ["to:ilsa.marrow@example.org", "cc:odo.fenn@example.org"];
    const accepted = edit(trimmed);
    await accepted.run;
    expect(accepted.restaged).toMatchObject([{ acts: [{ capability: "send_notice", input: { notice_id: "ntc_winter", recipients: trimmed } }] }]);
  });

  // Catches an app action read against the act's state, which would refuse the undo of a send the person already approved.
  it("takes the card's undo on a surface already approved and still issued, and keeps approve's own checks", async () => {
    const store = createMemoryInteractionStore();
    const { interaction_id } = await stage(store);
    const shown = { a0_recipients: LIST };
    await expect(decide(store, action(interaction_id!, { a0_recipients: LIST.slice(1) }, "approve"))).rejects.toMatchObject({ code: "conflict", status: 409, detail: expect.stringContaining("edits_not_applied") });
    await expect(decide(store, action(interaction_id!, shown, "approve"))).resolves.toEqual({ staged_id: "stg00042", decision: "approve" });
    await expect(decide(store, action(interaction_id!, {}, "undo"), later(60))).resolves.toEqual({ staged_id: "stg00042", decision: "undo" });
    expect(store.records.get(interaction_id!)?.status).toBe("issued");
  });

  // Catches an app action taken on a surface a newer one replaced or whose time ran out, and the two 410s being told apart.
  it("refuses the undo once the surface is superseded, with 410 superseded, or expired, with 410 expired", async () => {
    const replaced = createMemoryInteractionStore();
    const { interaction_id: old } = await stage(replaced);
    await reviseStagedAct({ store: replaced, unit, editor, subject: ALICE, scopes: ["notices:send"], message: action(old!, { a0_recipients: ["to:ilsa.marrow@example.org"] }), now: T0, restage: async () => "stg00043" });
    await expect(decide(replaced, action(old!, {}, "undo"))).rejects.toMatchObject({ code: "superseded", status: 410 });
    const lapsed = createMemoryInteractionStore();
    const { interaction_id } = await stage(lapsed);
    await expect(decide(lapsed, action(interaction_id!, {}, "undo"), later(DAY - 1))).resolves.toMatchObject({ decision: "undo" });
    await expect(decide(lapsed, action(interaction_id!, {}, "undo"), later(DAY))).rejects.toMatchObject({ code: "expired", status: 410 });
  });

  // Catches a surface taking an action its card never declared, or values riding on an app action.
  it("refuses an action the card did not declare, and an app action carrying values, with 422", async () => {
    const store = createMemoryInteractionStore();
    const { interaction_id } = await stage(store);
    await expect(decide(store, action(interaction_id!, {}, "snooze"))).rejects.toMatchObject({ code: "invalid_input", status: 422, issues: [expect.objectContaining({ code: "action_not_declared" })] });
    await expect(decide(store, action(interaction_id!, { a0_recipients: LIST }, "undo"))).rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ code: "not_asked" })] });
    const plain = createMemoryInteractionStore();
    const { interaction_id: none } = await stage(plain, "stg:stg00042", { ...CARD, actions: undefined });
    await expect(decide(plain, action(none!, {}, "undo"))).rejects.toMatchObject({ issues: [expect.objectContaining({ code: "action_not_declared" })] });
  });

  // Catches a card or field the catalog cannot draw reaching the person, instead of failing where the app composes it.
  it("refuses a card past its props' bounds, one whose action its component does not admit, and a field the catalog lacks", async () => {
    const store = createMemoryInteractionStore();
    await expect(stage(store, "stg:stg00042", { ...CARD, props: { ...CARD.props, body: "b".repeat(10_001) } })).rejects.toThrow(/outside its catalog|falls outside/);
    await expect(stage(store, "stg:stg00042", { ...CARD, props: { ...CARD.props, history: [...CARD.props.history, "Day 366"] } })).rejects.toThrow(/outside its catalog|falls outside/);
    await expect(stage(store, "stg:stg00042", { ...CARD, actions: ["snooze"] })).rejects.toThrow(/no prop\.action of it admits/);
    await expect(stage(store, "stg:stg00042", { ...CARD, props: { ...CARD.props, fields: "elsewhere" } })).rejects.toThrow(/may not set fields/);
    await expect(stage(store, "stg:stg00042", { component: "StagedAct" })).resolves.toBeDefined();
    await expect(stage(store, "stg:stg00042", { component: "Notice" })).rejects.toThrow(/does not declare/);
    expect(() => defineActEditor({ acts: [defineEditableAct(sendNotice, { recipients: actField.custom("recipients", "Recipients", { component: "RecipientList", value: Recipients }) })] })).toThrow(/does not hold/);
    expect(() => actField.custom("recipients", "Recipients", { component: "RecipientList", value: Recipients, props: { value: [] } })).toThrow(/may not set value/);
  });

  // Catches a staged act's decision depending on a paused turn, or a newer ask in the conversation closing a card the app keeps open.
  it("decides from a per-staging context with no paused turn, after a newer ask in the conversation closed what it issued there", async () => {
    const store = createMemoryInteractionStore();
    const { interaction_id: kept } = await stage(store, "stg:stg00042");
    const { interaction_id: closed } = await stage(store, "cnv_1");
    await issueInteraction({
      store, unit, catalog: BASE_CATALOG, interaction: askChoice, subject: ALICE, context_id: "cnv_1",
      input: { question: "Which notice?", options: ["ntc_winter", "ntc_spring"], multiple: false }, records: new Map([["ntc_winter", "Winter notice"], ["ntc_spring", "Spring notice"]]), now: later(5),
    });
    await expect(decide(store, action(closed!, {}, "undo"), later(10), "cnv_1")).rejects.toMatchObject({ code: "superseded", status: 410 });
    await expect(decide(store, action(kept!, { a0_recipients: LIST }, "approve"), later(10))).resolves.toEqual({ staged_id: "stg00042", decision: "approve" });
    await expect(decide(store, action(kept!, {}, "undo"), later(20))).resolves.toEqual({ staged_id: "stg00042", decision: "undo" });
  });

  // Catches a plain surface (no field shown) taking an app action the app's card never declared.
  it("takes a plain card's app action only when the app names the card's actions", async () => {
    const plainEditor = defineActEditor({ catalog, acts: [] });
    const { surface, interaction_id } = await issueStagedActEdit({
      store: createMemoryInteractionStore(), unit, editor: plainEditor, subject: ALICE, context_id: "stg:stg00042", view: VIEW, card: CARD,
      acts: [{ capability: "send_notice", input: { notice_id: "ntc_winter", recipients: LIST } }], records: new Map(), now: T0,
    });
    expect(interaction_id).toBeNull();
    expect(JSON.stringify(surface)).toBe(JSON.stringify(composeStagedAct(VIEW, catalog, CARD)));
    const base = { store: undefined, unit, subject: ALICE, context_id: "stg:stg00042", now: T0 };
    await expect(readStagedActDecision({ ...base, message: action("sta_stg00042", {}, "undo"), actions: CARD.actions })).resolves.toEqual({ staged_id: "stg00042", decision: "undo" });
    await expect(readStagedActDecision({ ...base, message: action("sta_stg00042", {}, "undo") })).rejects.toMatchObject({ issues: [expect.objectContaining({ code: "action_not_declared" })] });
    await expect(readStagedActDecision({ ...base, message: action("sta_stg00042", {}, "approve"), actions: CARD.actions })).resolves.toEqual({ staged_id: "stg00042", decision: "approve" });
  });
});

// An adopter's field whose value is structured JSON, as an attendee list of { name, address } (`MCP-37`).
describe("a custom field whose value is any JSON its schema takes, within the ceilings (MCP-37)", () => {
  const AttendeeList = defineCatalogComponent({ name: "AttendeeList", props: { value: prop.binding(), most: prop.int(1, 1000) } });
  const catalog = createCatalog({ id: "desk:interactions/1", components: [...BASE_COMPONENTS, AttendeeList] });
  const Attendee = z.strictObject({ name: z.string().min(1).max(120), address: z.email() });
  const invite = { name: "send_invite", required_scope: "events:invite", input: z.strictObject({ event_id: z.string().max(40), attendees: z.array(Attendee).max(200) }) };
  const deskEditor = defineActEditor({
    catalog,
    acts: [defineEditableAct(invite, {
      attendees: actField.custom("attendees", "Attendees", { component: "AttendeeList", value: z.array(Attendee).min(1).max(200), props: { most: 200 } }),
    }, { identity: ["event_id"] })],
  });
  const PEOPLE = [{ name: "Ilsa Marrow", address: "ilsa@example.org" }, { name: "Odo Fenn", address: "odo@example.org" }];
  const VIEW = {
    staged_id: "stg00050", title: "Invite 2 people", consequence: "Each attendee gets the invite.", approve_label: "Send it", deny_label: "Not now",
    irreversible: false, state: "pending" as const, preview: ["Planning, 2 attendees"],
  };
  const CONTEXT = "stg:stg00050";
  const stage = (store: ReturnType<typeof createMemoryInteractionStore>, attendees: unknown = PEOPLE) =>
    issueStagedActEdit({
      store, unit, editor: deskEditor, subject: ALICE, context_id: CONTEXT, view: VIEW,
      acts: [{ capability: "send_invite", input: { event_id: "evt_1", attendees } as StagedActInput["input"] }], records: new Map(), now: T0,
    });
  const created = (surface: unknown) => (surface as { createSurface: { dataModel: { answer: Record<string, unknown> } } }[])[0]!.createSurface;

  // Catches desk's attendee card failing to issue, 422 staged_value_unfit, because its value is a list of objects rather than strings.
  it("issues the card seeded with the objects, confirms them unchanged, and restages an edit of them read off the wire", async () => {
    const store = createMemoryInteractionStore();
    const { surface, interaction_id } = await stage(store);
    expect("surface" in catalog.read(surface)).toBe(true);
    expect(created(surface).dataModel.answer["a0_attendees"]).toEqual(PEOPLE);
    expect(store.records.get(interaction_id!)?.spec.input).toMatchObject({ acts: [{ input: { attendees: PEOPLE } }] });
    // An approve carrying the shown objects, keys in any order, is the composed value.
    const reordered = PEOPLE.map(({ name, address }) => ({ address, name }));
    await expect(readStagedActDecision({ store, unit, subject: ALICE, context_id: CONTEXT, message: action(interaction_id!, { a0_attendees: reordered }, "approve"), now: T0 }))
      .resolves.toEqual({ staged_id: "stg00050", decision: "approve" });
    await expect(readStagedActDecision({ store, unit, subject: ALICE, context_id: CONTEXT, message: action(interaction_id!, { a0_attendees: PEOPLE.slice(1) }, "approve"), now: T0 }))
      .rejects.toMatchObject({ code: "conflict", status: 409 });
    const fewer = [{ name: "Odo Fenn", address: "odo@example.org" }];
    const message = ActionMessage.parse(action(interaction_id!, { a0_attendees: fewer }));
    const restaged: ActEdit[] = [];
    await reviseStagedAct({ store, unit, editor: deskEditor, subject: ALICE, context_id: CONTEXT, scopes: ["events:invite"], message, now: T0, restage: async (edit) => { restaged.push(edit); } });
    expect(restaged).toEqual([{ kind: "act_edit", staged_id: "stg00050", changed: ["a0_attendees"], acts: [{ capability: "send_invite", input: { event_id: "evt_1", attendees: fewer } }] }]);
    expect(store.records.get(interaction_id!)?.answer).toMatchObject({ acts: [{ input: { attendees: fewer } }] });
  });

  // Catches an object value past the ceilings reaching the app's schema, or the app's own schema skipped for one.
  it("refuses an edit its schema refuses with the schema's code, one past the ceilings with too_big, and a staged value past them as staged_value_unfit", async () => {
    const store = createMemoryInteractionStore();
    const { interaction_id } = await stage(store);
    const edit = (value: unknown) => reviseStagedAct({
      store, unit, editor: deskEditor, subject: ALICE, scopes: ["events:invite"], message: action(interaction_id!, { a0_attendees: value as AnswerValue }), now: T0, restage: async () => null,
    });
    await expect(edit([{ name: "Ilsa", address: "not an address" }])).rejects.toMatchObject({
      code: "invalid_input", issues: [expect.objectContaining({ path: "context.a0_attendees.0.address", code: "invalid_format" })],
    });
    await expect(edit([{ name: "a".repeat(ITEM_CEILING + 1), address: "ilsa@example.org" }])).rejects.toMatchObject({
      code: "invalid_input", issues: [expect.objectContaining({ path: "context.a0_attendees", code: "too_big" })],
    });
    expect(store.records.get(interaction_id!)?.status).toBe("issued");
    const unfit = createMemoryInteractionStore();
    await expect(stage(unfit, [{ name: "a".repeat(ITEM_CEILING + 1), address: "x@example.org" }])).rejects.toMatchObject({
      code: "invalid_input", issues: [expect.objectContaining({ path: "acts.0.input.attendees", code: "staged_value_unfit", message: expect.stringContaining(String(ITEM_CEILING)) })],
    });
    expect(unfit.records.size).toBe(0);
  });
});
