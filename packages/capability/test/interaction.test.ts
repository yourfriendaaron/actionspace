/**
 * The action path (`MCP-35`) and the composer (`MCP-34`, `DSN-30`) over the
 * memory store: every refusal the stored record carries, and every surface
 * the composer builds parses inside the catalog.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BASE_CATALOG,
  BASE_COMPONENTS,
  BUILTIN_INTERACTIONS,
  A2uiActionMessage as ActionMessageSchema,
  CatalogDefinitionError,
  DEPTH_CEILING,
  ITEM_CEILING,
  LIST_CEILING,
  TEXT_CEILING,
  answerInteraction as answerWith,
  createCatalog,
  defineCatalogComponent,
  isAnswerValue,
  prop,
  askChoice,
  askConfirm,
  askDate,
  askFields,
  composeStagedAct,
  createMemoryInteractionStore,
  defineInteraction,
  issueInteraction,
  stagedActDecision,
} from "../src/index.js";
import type { A2uiActionMessage, AnswerValue, InteractionRecord } from "../src/index.js";

/** An ask of one of the built-ins, by kind. */
type AskInput = { kind: "choice" | "date" | "fields" | "confirm"; input: Record<string, unknown> };
const BUILTIN = { choice: askChoice, date: askDate, fields: askFields, confirm: askConfirm };
const askArgs = (ask: AskInput) => ({ catalog: BASE_CATALOG, interaction: BUILTIN[ask.kind], input: ask.input, records: LABELS });
const answerInteraction = (args: Omit<Parameters<typeof answerWith>[0], "interactions">) => answerWith({ ...args, interactions: BUILTIN_INTERACTIONS });
const admits = (messages: unknown) => "surface" in BASE_CATALOG.read(messages);

const T0 = new Date("2026-11-22T10:00:00Z");
const later = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const unit = { handle: {} };
const ALICE = "usr_alice";
const LABELS = new Map([
  ["msg_1", "Rowan Brannoch: Q3 figures"],
  ["msg_2", "Rowan Brannoch: Payroll export"],
  ["ctc_ilsa", "Ilsa Marrow, analyst"],
  ["ctc_odo", "Odo Fenn, counsel"],
]);

async function issued(ask: AskInput, args: { context_id?: string; subject?: string } = {}) {
  const store = createMemoryInteractionStore();
  const record = await issueInteraction({
    store, unit, subject: args.subject ?? ALICE, context_id: args.context_id ?? "cnv_1", ...askArgs(ask), now: T0,
  });
  return { store, record };
}

const action = (record: InteractionRecord | string, context: Record<string, AnswerValue>, name: A2uiActionMessage["action"]["name"] = "submit"): A2uiActionMessage => ({
  version: "1.0",
  action: {
    name,
    surfaceId: typeof record === "string" ? record : record.id,
    sourceComponentId: name,
    timestamp: T0.toISOString(),
    context: context as A2uiActionMessage["action"]["context"],
  },
});

const choice: AskInput = { kind: "choice", input: { question: "Which message?", options: ["msg_1", "msg_2"], multiple: false } };

describe("answering an interaction (MCP-35)", () => {
  it("answers a choice with the record id its key stands for", async () => {
    const { store, record } = await issued(choice);
    const result = await answerInteraction({ store, unit, subject: ALICE, message: action(record, { choice: "option_1" }), now: later(1) });
    expect(result).toMatchObject({ answer: { kind: "choice", chosen: ["msg_2"] }, replayed: false });
    expect(store.records.get(record.id)).toMatchObject({ status: "answered", answer: { kind: "choice", chosen: ["msg_2"] } });
  });

  it("refuses a forged id as not found", async () => {
    const { store } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action("isf_ffffffffffffffffffffffffffffffff", { choice: "option_0" }), now: later(1) }))
      .rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it("refuses another subject's interaction as not found, and leaves it open", async () => {
    const { store, record } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: "usr_mallory", message: action(record, { choice: "option_0" }), now: later(1) }))
      .rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(store.records.get(record.id)?.status).toBe("issued");
  });

  it("refuses an interaction asked in another conversation as not found, and leaves it open", async () => {
    const { store, record } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: ALICE, context_id: "cnv_other", message: action(record, { choice: "option_0" }), now: later(1) }))
      .rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(store.records.get(record.id)?.status).toBe("issued");
    await expect(answerInteraction({ store, unit, subject: ALICE, context_id: record.context_id, message: action(record, { choice: "option_0" }), now: later(1) }))
      .resolves.toMatchObject({ replayed: false });
  });

  it("replays the same answer and refuses a different second one", async () => {
    const { store, record } = await issued(choice);
    await answerInteraction({ store, unit, subject: ALICE, message: action(record, { choice: "option_0" }), now: later(1) });
    const again = await answerInteraction({ store, unit, subject: ALICE, message: action(record, { choice: "option_0" }), now: later(2) });
    expect(again).toMatchObject({ answer: { kind: "choice", chosen: ["msg_1"] }, replayed: true });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { choice: "option_1" }), now: later(2) }))
      .rejects.toMatchObject({ code: "conflict", status: 409 });
  });

  it("refuses a superseded interaction with 410 superseded, so a client can tell it from one that ran out", async () => {
    const store = createMemoryInteractionStore();
    const first = await issueInteraction({ store, unit, subject: ALICE, context_id: "cnv_1", ...askArgs(choice), now: T0 });
    const second = await issueInteraction({ store, unit, subject: ALICE, context_id: "cnv_1", ...askArgs(choice), now: later(1) });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(first, { choice: "option_0" }), now: later(2) }))
      .rejects.toMatchObject({ code: "superseded", status: 410 });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(second, { choice: "option_0" }), now: later(2) }))
      .resolves.toMatchObject({ replayed: false });
  });

  it("does not supersede another subject's or another conversation's ask", async () => {
    const store = createMemoryInteractionStore();
    const mine = await issueInteraction({ store, unit, subject: ALICE, context_id: "cnv_1", ...askArgs(choice), now: T0 });
    await issueInteraction({ store, unit, subject: ALICE, context_id: "cnv_2", ...askArgs(choice), now: T0 });
    await issueInteraction({ store, unit, subject: "usr_bob", context_id: "cnv_1", ...askArgs(choice), now: T0 });
    expect(store.records.get(mine.id)?.status).toBe("issued");
  });

  it("refuses an expired interaction with 410 expired", async () => {
    const { store, record } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { choice: "option_0" }), now: later(31) }))
      .rejects.toMatchObject({ code: "expired", status: 410 });
    expect(store.records.get(record.id)?.status).toBe("issued");
  });

  it.each([
    ["an option it never issued", { choice: "option_7" }, "option_not_issued"],
    ["a record id in place of a key", { choice: "msg_1" }, "option_not_issued"],
    ["two picks on a single choice", { choice: ["option_0", "option_1"] }, "wrong_pick_count"],
    ["no pick", {}, "required"],
    ["a key it never asked", { choice: "option_0", note: "hi" }, "not_asked"],
  ])("refuses %s, and leaves the interaction open", async (_name, context, code) => {
    const { store, record } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, context), now: later(1) }))
      .rejects.toMatchObject({ code: "invalid_input", status: 422, issues: [expect.objectContaining({ code })] });
    expect(store.records.get(record.id)?.status).toBe("issued");
  });

  // An adopter's answer schema may be lax: the record, not the schema, holds what may come back.
  const askLax = defineInteraction({
    name: "ask_lax",
    title: "Ask loosely",
    description: "An adopter's interaction whose answer schema takes any string.",
    input: z.strictObject({ question: z.string(), options: z.array(z.string()) }),
    refs: (input) => input.options,
    compose: (input, kit) => ({
      components: kit.card({ question: input.question, body: [{ id: "pick", component: "Choice", label: "Pick", options: input.options.map((id) => kit.option(id)), multiple: false, value: kit.bind("pick") }] }),
    }),
    answer: () => z.looseObject({ pick: z.unknown() }),
    resume: (answer) => ({ kind: "lax", pick: String(answer.pick) }),
  });

  it.each([
    ["an option it never issued", { pick: "option_7" }, "option_not_issued"],
    ["a record id in place of a key", { pick: "msg_2" }, "option_not_issued"],
    ["a key it never bound", { pick: "option_0", admin: true }, "not_asked"],
  ])("refuses %s even when the interaction's own schema would take it", async (_name, context, code) => {
    const store = createMemoryInteractionStore();
    const record = await issueInteraction({ store, unit, subject: ALICE, context_id: "cnv_1", catalog: BASE_CATALOG, interaction: askLax, input: { question: "Which?", options: ["msg_1", "msg_2"] }, records: LABELS, now: T0 });
    await expect(answerWith({ store, unit, interactions: [askLax], subject: ALICE, message: action(record, context), now: later(1) }))
      .rejects.toMatchObject({ status: 422, issues: [expect.objectContaining({ code })] });
    await expect(answerWith({ store, unit, interactions: [askLax], subject: ALICE, message: action(record, { pick: "option_1" }), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "lax", pick: "msg_2" } });
  });

  it("refuses a staged act's decision on an interaction", async () => {
    const { store, record } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, {}, "approve"), now: later(1) }))
      .rejects.toMatchObject({ code: "invalid_input" });
  });

  it("takes a cancel as declined", async () => {
    const { store, record } = await issued(choice);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, {}, "cancel"), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "declined" } });
  });

  it("answers many picks on a multiple choice", async () => {
    const { store, record } = await issued({ kind: "choice", input: { ...choice.input, multiple: true } } as AskInput);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { choice: ["option_0", "option_1"] }), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "choice", chosen: ["msg_1", "msg_2"] } });
  });
});

describe("dates, fields and yes or no", () => {
  const date: AskInput = { kind: "date", input: { question: "When?", mode: "date", earliest: "2026-12-01", latest: "2026-12-31" } };
  const range: AskInput = { kind: "date", input: { question: "Which days?", mode: "range", earliest: "2026-12-01" } };
  const fields: AskInput = {
    kind: "fields",
    input: {
      question: "The details?",
      fields: [
        { key: "note", label: "Note", kind: "text", required: false },
        { key: "copies", label: "Copies", kind: "number", required: true },
        { key: "due", label: "Due", kind: "date", required: true },
        { key: "urgent", label: "Urgent", kind: "boolean", required: true },
        { key: "to", label: "Recipient", kind: "select", required: true, options: ["ctc_ilsa", "ctc_odo"] },
      ],
    },
  };

  it("answers a date inside its bounds and refuses one outside", async () => {
    const { store, record } = await issued(date);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { date: "2027-01-01" }), now: later(1) }))
      .rejects.toMatchObject({ status: 422 });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { date: "2026-12-05" }), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "date", date: "2026-12-05" } });
  });

  it("answers a range in order and refuses one reversed", async () => {
    const { store, record } = await issued(range);
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { range: ["2026-12-09", "2026-12-02"] }), now: later(1) }))
      .rejects.toMatchObject({ status: 422 });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { range: ["2026-12-02", "2026-12-09"] }), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "range", start: "2026-12-02", end: "2026-12-09" } });
  });

  it("answers typed fields, with a select's record id, and refuses a missing required one", async () => {
    const { store, record } = await issued(fields);
    const good = { note: null, copies: 2, due: "2026-12-03", urgent: true, to: "option_1" };
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { ...good, copies: null }), now: later(1) }))
      .rejects.toMatchObject({ status: 422 });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { ...good, copies: "2" }), now: later(1) }))
      .rejects.toMatchObject({ status: 422 });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { ...good, to: "ctc_odo" }), now: later(1) }))
      .rejects.toMatchObject({ status: 422 });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, good), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "fields", values: { note: null, copies: 2, due: "2026-12-03", urgent: true, to: "ctc_odo" } } });
  });

  it("reads a field the action leaves out as blank, one keyed by a name every object inherits included", async () => {
    const { store, record } = await issued({
      kind: "fields",
      input: {
        question: "The site?",
        fields: [
          { key: "constructor", label: "Builder", kind: "text", required: false },
          { key: "note", label: "Note", kind: "text", required: false },
          { key: "site", label: "Site", kind: "text", required: true },
        ],
      },
    });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, { note: "Gate 2" }), now: later(1) }))
      .rejects.toMatchObject({ status: 422, issues: [{ path: "context.site", code: "required" }] });
    const { answer } = await answerInteraction({ store, unit, subject: ALICE, message: action(record, { site: "Mill Lane" }), now: later(1) });
    expect(answer).toEqual({ kind: "fields", values: { constructor: null, note: null, site: "Mill Lane" } });
  });

  it("answers yes or no with submit or cancel", async () => {
    const { store, record } = await issued({ kind: "confirm", input: { question: "Send it now?" } });
    await expect(answerInteraction({ store, unit, subject: ALICE, message: action(record, {}, "cancel"), now: later(1) }))
      .resolves.toMatchObject({ answer: { kind: "confirm", confirmed: false } });
  });

  it.each([["choice", choice], ["date", date], ["range", range], ["fields", fields], ["confirm", { kind: "confirm", input: { question: "Go on?" } } as AskInput]])(
    "composes a %s surface inside the catalog, with the app's labels and no record id",
    async (_kind, ask) => {
      const { record } = await issued(ask);
      const messages = record.spec.surface;
      expect(admits(messages)).toBe(true);
      const wire = JSON.stringify(messages);
      for (const id of ["msg_1", "msg_2", "ctc_ilsa", "ctc_odo"]) expect(wire).not.toContain(`"${id}"`);
      if (ask.kind === "choice") expect(wire).toContain("Rowan Brannoch: Q3 figures");
    },
  );

  it.each([
    ["control characters", "Q3\u0000figures\r", "Q3 figures "],
    ["a whole character at the cut", `${"a".repeat(298)}\u{1F4C4}${"b".repeat(9)}`, `${"a".repeat(298)}…`],
  ])("offers a record whose own label holds %s", async (_what, held, shown) => {
    const store = createMemoryInteractionStore();
    const record = await issueInteraction({
      store, unit, subject: ALICE, context_id: "cnv_1", ...askArgs(choice), records: new Map([["msg_1", held], ["msg_2", "Payroll"]]), now: T0,
    });
    expect(JSON.stringify(record.spec.surface)).toContain(`"label":${JSON.stringify(shown)}`);
  });

  it("refuses an ask that names a record the app holds no label for, and stores nothing", async () => {
    const store = createMemoryInteractionStore();
    await expect(issueInteraction({ store, unit, subject: ALICE, context_id: "cnv_1", ...askArgs(choice), records: new Map([["msg_1", "Q3 figures"]]), now: T0 }))
      .rejects.toMatchObject({ status: 422, issues: [{ code: "option_not_recorded" }] });
    expect(store.records.size).toBe(0);
  });
});

describe("a staged act as a surface (DSN-30)", () => {
  const view = {
    staged_id: "01J00000000000000000000501",
    title: "Archive 1 message",
    consequence: "It leaves the inbox and stays in the mailbox.",
    approve_label: "Archive message",
    deny_label: "Keep it",
    irreversible: false,
    state: "pending" as const,
    preview: ["Rowan Brannoch: Q3 figures"],
  };

  it("composes from the row, inside the catalog, and reads the decision back", () => {
    const messages = composeStagedAct(view);
    expect(admits(messages)).toBe(true);
    const surfaceId = "sta_01J00000000000000000000501";
    expect(messages[0]).toMatchObject({ createSurface: { surfaceId } });
    expect(stagedActDecision(action(surfaceId, {}, "approve"))).toEqual({ staged_id: view.staged_id, decision: "approve" });
    expect(() => stagedActDecision(action(surfaceId, {}, "submit"))).toThrow();
    expect(() => stagedActDecision(action("isf_0123456789abcdef0123456789abcdef", {}, "approve"))).toThrow();
  });

  it("cuts a preview line past the Text bound with an ellipsis instead of failing", () => {
    const long = `Forward: Q3 figures, to ${"a".repeat(2500)}@example.com`;
    const messages = composeStagedAct({ ...view, preview: [long] });
    expect(admits(messages)).toBe(true);
    const line = JSON.stringify(messages).match(/"text":"(Forward[^"]*)"/)?.[1] ?? "";
    expect(line).toHaveLength(2000);
    expect(line.endsWith("…")).toBe(true);
  });

  it("cuts a preview line on a whole character", () => {
    const messages = composeStagedAct({ ...view, preview: [`${"a".repeat(1998)}\u{1F4C4}${"b".repeat(50)}`] });
    expect(JSON.stringify(messages)).toContain(`"text":"${"a".repeat(1998)}…"`);
  });

  it("draws a preview whose lines hold control characters or nothing, one line for each that says something", () => {
    const messages = composeStagedAct({ ...view, preview: ["Forward: Q3\u0000figures\r", "", " \r", "To: Ilsa\nMarrow"] });
    expect(admits(messages)).toBe(true);
    expect([...JSON.stringify(messages).matchAll(/"id":"line_\d+","component":"Text","text":"([^"]*)"/g)].map((match) => match[1]))
      .toEqual(["Forward: Q3 figures ", "To: Ilsa\\nMarrow"]);
  });

  // Catches a card or ceiling change leaking into the default surface every adopter already renders.
  it("composes today's surface byte for byte when the app gives no card", () => {
    const booking = {
      staged_id: "stg00001", title: "Book a room", consequence: "One booking, for your confirmation.", approve_label: "Book it", deny_label: "Not now",
      irreversible: false, state: "pending" as const, preview: ["Planning, Oak room, 30 November"],
    };
    expect(JSON.stringify(composeStagedAct(booking))).toBe(
      '[{"version":"1.0","createSurface":{"surfaceId":"sta_stg00001","catalogId":"actionspace:interactions/1","components":[{"id":"root","component":"StagedAct","title":"Book a room","consequence":"One booking, for your confirmation.","approveLabel":"Book it","denyLabel":"Not now","irreversible":false,"state":"pending","preview":"preview"},{"id":"preview","component":"Column","children":["line_0"]},{"id":"line_0","component":"Text","text":"Planning, Oak room, 30 November"}],"dataModel":{"answer":{}}}}]',
    );
  });
});

describe("the framework's ceilings and app actions (MCP-37)", () => {
  const Ledger = defineCatalogComponent({
    name: "Ledger",
    props: {
      body: prop.text(50_000),
      log: prop.lines(365, 120),
      facts: prop.optional(prop.pairs(4)),
      action: prop.optional(prop.action(["approve", "snooze"])),
    },
  });
  const catalog = createCatalog({ id: "ledger:interactions/1", components: [...BASE_COMPONENTS, Ledger] });
  const surface = (root: Record<string, unknown>) => [{
    version: "1.0",
    createSurface: { surfaceId: "isf_0123456789abcdef", catalogId: catalog.id, components: [{ id: "root", component: "Ledger", body: "Hi", log: [], ...root }], dataModel: { answer: {} } },
  }];
  const refusal = (root: Record<string, unknown>) => {
    const read = catalog.read(surface(root));
    return "refusal" in read ? read.refusal.code : "admitted";
  };

  // Catches prop.text honouring a declared bound past the ceiling, which would let one prop carry an unbounded body.
  it("clamps a text prop at 20,000 characters whatever bound the app declares", () => {
    expect(refusal({ body: "b".repeat(TEXT_CEILING) })).toBe("admitted");
    expect(refusal({ body: "b".repeat(TEXT_CEILING + 1) })).toBe("bad_value");
  });

  // Catches a lines or pairs prop admitting more than it declared, markup-shaped controls, or a key it never named.
  it("reads 365 lines and four facts as one prop each, and refuses one line or fact more, a long line, a control character or an extra key", () => {
    const year = Array.from({ length: 365 }, (_, day) => `Day ${String(day + 1)}: 4 bookings`);
    const facts = [{ label: "Room", value: "Oak" }, { label: "Seats", value: "6" }, { label: "Floor", value: "2" }, { label: "Owner", value: "Planning" }];
    expect(refusal({ log: year, facts })).toBe("admitted");
    expect(refusal({ log: [...year, "Day 366"] })).toBe("bad_value");
    expect(refusal({ log: ["x".repeat(121)] })).toBe("bad_value");
    expect(refusal({ log: ["bell\u0007"] })).toBe("bad_value");
    expect(refusal({ log: [], facts: [...facts, { label: "Wing", value: "East" }] })).toBe("bad_value");
    expect(refusal({ log: [], facts: [{ label: "Room", value: "Oak", html: "<b>" }] })).toBe("unknown_prop");
    expect(refusal({ log: [], facts: [{ label: "L".repeat(201), value: "Oak" }] })).toBe("bad_value");
  });

  // Catches a definition that declares a bound the reader would never enforce.
  it("refuses a lines or pairs bound past its ceiling, and an action name outside the pattern, when the app defines it", () => {
    for (const make of [
      () => prop.lines(LIST_CEILING + 1),
      () => prop.lines(10, ITEM_CEILING + 1),
      () => prop.lines(0),
      () => prop.pairs(LIST_CEILING + 1),
      () => prop.action([]),
      () => prop.action(["Undo"]),
      () => prop.action(["undo-it"]),
      () => prop.action(["u".repeat(33)]),
    ]) {
      expect(make).toThrow(CatalogDefinitionError);
    }
    expect(prop.action(["undo", "approve"]).actions).toEqual(["undo", "approve"]);
  });

  // Catches a button sending an app action its component never declared.
  it("admits an app action only on a component that declares it", () => {
    expect(refusal({ action: { event: { name: "snooze" } } })).toBe("admitted");
    expect(refusal({ action: { event: { name: "undo" } } })).toBe("bad_value");
    const button = [{
      version: "1.0",
      createSurface: { surfaceId: "isf_0123456789abcdef", catalogId: catalog.id, components: [{ id: "root", component: "Button", label: "Snooze", kind: "ghost", action: { event: { name: "snooze" } } }], dataModel: { answer: {} } },
    }];
    expect("refusal" in catalog.read(button)).toBe(true);
  });

  // Catches the action path refusing an app action's name before the surface's record is read, or taking a name the pattern refuses.
  it("carries an app action's name in the action message, within the pattern", () => {
    const message = (name: string) => ({ version: "1.0", action: { name, surfaceId: "sta_stg00001", sourceComponentId: "root", timestamp: T0.toISOString(), context: {} } });
    expect(ActionMessageSchema.safeParse(message("undo")).success).toBe(true);
    for (const name of ["Undo", "undo!", "", "u".repeat(33)]) expect(ActionMessageSchema.safeParse(message(name)).success).toBe(false);
  });

  // Catches an answer value past the ceilings reaching an app's schema, or a widened bound refusing what the ceilings allow.
  it("takes an answer value up to the ceilings and refuses one past them", () => {
    expect(isAnswerValue("a".repeat(TEXT_CEILING))).toBe(true);
    expect(isAnswerValue("a".repeat(TEXT_CEILING + 1))).toBe(false);
    expect(isAnswerValue(Array.from({ length: LIST_CEILING }, () => "a".repeat(ITEM_CEILING)))).toBe(true);
    expect(isAnswerValue(Array.from({ length: LIST_CEILING + 1 }, () => "a"))).toBe(false);
    expect(isAnswerValue(["a".repeat(ITEM_CEILING + 1)])).toBe(false);
  });

  // Catches a custom field's structured value, a list of { name, address }, refused as no answer value, or one past the ceilings taken.
  it("takes a structured value within the ceilings, on the wire too, and refuses one past them with too_big", () => {
    const attendee = (index: number) => ({ name: `Guest ${String(index)}`, address: `guest${String(index)}@example.org` });
    const nest = (depth: number): unknown => (depth === 0 ? "x" : [nest(depth - 1)]);
    const taken = [
      Array.from({ length: LIST_CEILING }, (_, index) => attendee(index)),
      { room: "Oak", seats: 6, remote: false, note: null, tags: ["a", "b"] },
      [1, true, null, "a".repeat(ITEM_CEILING)],
      nest(DEPTH_CEILING),
    ];
    const refused = [
      Array.from({ length: LIST_CEILING + 1 }, (_, index) => attendee(index)),
      [{ name: "a".repeat(ITEM_CEILING + 1) }],
      Object.fromEntries(Array.from({ length: LIST_CEILING + 1 }, (_, index) => [`k${String(index)}`, 1])),
      nest(DEPTH_CEILING + 1),
      // 1,000 items of 1,000 characters is a million: past the size a structured value may serialize to.
      Array.from({ length: LIST_CEILING }, () => ({ name: "a".repeat(ITEM_CEILING) })),
    ];
    for (const value of taken) expect(isAnswerValue(value)).toBe(true);
    for (const value of refused) expect(isAnswerValue(value)).toBe(false);
    for (const value of [[{ at: new Date(0) }], { n: Number.NaN }, [undefined], { f: () => 1 }]) expect(isAnswerValue(value)).toBe(false);
    const message = (value: unknown) => ({ version: "1.0", action: { name: "submit", surfaceId: "sta_stg00001", sourceComponentId: "apply", timestamp: T0.toISOString(), context: { a0_people: value } } });
    for (const value of taken) expect(ActionMessageSchema.safeParse(message(value)).success).toBe(true);
    for (const value of refused) {
      const parsed = ActionMessageSchema.safeParse(message(value));
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues).toEqual([expect.objectContaining({ code: "too_big", path: ["action", "context", "a0_people"] })]);
    }
    // A flat string list keeps today's bounds: a million characters of it is still one answer value.
    expect(ActionMessageSchema.safeParse(message(Array.from({ length: LIST_CEILING }, () => "a".repeat(ITEM_CEILING)))).success).toBe(true);
  });
});
