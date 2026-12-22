/**
 * The interactions table on a real server (`MCP-35`): the rendered table
 * under its grants, every refusal of the action path against it, one winner
 * when two answers race, and a runtime role that cannot rewrite what was asked.
 * Code under test runs as the domain's runtime role; the seed side only sets
 * up and inspects.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  BASE_CATALOG, BUILTIN_INTERACTIONS, InvalidInput, actField, answerInteraction as answerWith, askChoice, defineActEditor, defineEditableAct, issueInteraction, issueStagedActEdit, reviseStagedAct,
} from "../../../capability/src/index.js";
import type { A2uiActionMessage, InteractionStore, UnitOfWork } from "../../../capability/src/index.js";
import {
  createPgDomainHandles,
  createPgInteractions,
  interactionsTable,
  interactionsTableGrants,
  pgHandleOf,
  renderInteractionsMigration,
  splitOnSemicolons,
} from "../../src/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER } from "./support.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";

const suffix = randomBytes(4).toString("hex");
const RUNTIME = `mail_runtime_${suffix}`;
const TABLE = interactionsTable("mail");
const T0 = new Date("2026-11-22T10:00:00Z");
const later = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const CHOICE = { catalog: BASE_CATALOG, interaction: askChoice, input: { question: "Which message?", options: ["msg_1", "msg_2"], multiple: false }, records: new Map([["msg_1", "Q3 figures"], ["msg_2", "Payroll export"]]) };
const answerInteraction = (args: Omit<Parameters<typeof answerWith>[0], "interactions">) => answerWith({ ...args, interactions: BUILTIN_INTERACTIONS });

let db: IsolatedDatabase;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(6, ["CREATE SCHEMA mail"]);
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  await db.raw(`CREATE ROLE ${RUNTIME} NOLOGIN`);
  for (const statement of splitOnSemicolons(renderInteractionsMigration({ schema: "mail" }))) await db.raw(statement);
  for (const grant of interactionsTableGrants({ runtime: RUNTIME }, TABLE)) await db.raw(grant);
});

afterAll(() => db?.close({ dropRoles: rolesMade ? [RUNTIME] : [] }));

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const store: InteractionStore = createPgInteractions({ handleOf: pgHandleOf, table: TABLE });

async function inUnit<T>(work: (unit: UnitOfWork) => Promise<T>): Promise<T> {
  const handles = createPgDomainHandles({ connect: () => db.connect(), roleFor: () => RUNTIME });
  const unit = await handles.begin({ domain: "mail", read_only: false });
  try {
    const result = await work(unit);
    await unit.commit();
    return result;
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

const action = (id: string, choice: string): A2uiActionMessage => ({
  version: "1.0",
  action: { name: "submit", surfaceId: id, sourceComponentId: "submit", timestamp: T0.toISOString(), context: { choice } },
});

const issue = (subject = "usr_alice", context_id = "cnv_1", now = T0) =>
  inUnit((unit) => issueInteraction({ store, unit, subject, context_id, ...CHOICE, now }));

describe("the interactions table (MCP-35)", () => {
  it("stores an interaction and takes its answer once, replaying the same answer", async (ctx) => {
    needsRoles(ctx);
    const record = await issue();
    const first = await inUnit((unit) => answerInteraction({ store, unit, subject: "usr_alice", message: action(record.id, "option_1"), now: later(1) }));
    expect(first).toMatchObject({ answer: { kind: "choice", chosen: ["msg_2"] }, replayed: false });
    const again = await inUnit((unit) => answerInteraction({ store, unit, subject: "usr_alice", message: action(record.id, "option_1"), now: later(2) }));
    expect(again.replayed).toBe(true);
    await expect(inUnit((unit) => answerInteraction({ store, unit, subject: "usr_alice", message: action(record.id, "option_0"), now: later(2) })))
      .rejects.toMatchObject({ status: 409 });
  });

  it("stores a question and an answer whose text holds a NUL or half a surrogate pair", async (ctx) => {
    needsRoles(ctx);
    const issued = await issue("usr_nul", "cnv_nul");
    const spec = { ...issued.spec, note: "a\u0000b" } as unknown as typeof issued.spec;
    const id = `isf_${randomBytes(16).toString("hex")}`;
    await inUnit((unit) => store.insert(unit, { ...issued, id, spec }));
    expect(await inUnit((unit) => store.answer(unit, { id, subject: "usr_nul", now: later(1), answer: { text: "\ud83d" } as never }))).toBe(true);
    const [row] = (await db.raw(`SELECT spec->>'note' AS note, answer FROM ${TABLE} WHERE id = $1`, [id])).rows;
    expect(row).toEqual({ note: "a\ufffdb", answer: { text: "\ufffd" } });
  });

  it("refuses another subject's, a superseded and an expired interaction", async (ctx) => {
    needsRoles(ctx);
    const first = await issue("usr_alice", "cnv_2");
    await expect(inUnit((unit) => answerInteraction({ store, unit, subject: "usr_mallory", message: action(first.id, "option_0"), now: later(1) })))
      .rejects.toMatchObject({ status: 404 });
    const second = await issue("usr_alice", "cnv_2", later(1));
    await expect(inUnit((unit) => answerInteraction({ store, unit, subject: "usr_alice", message: action(first.id, "option_0"), now: later(2) })))
      .rejects.toMatchObject({ status: 410 });
    await expect(inUnit((unit) => answerInteraction({ store, unit, subject: "usr_alice", message: action(second.id, "option_0"), now: later(60) })))
      .rejects.toMatchObject({ status: 410 });
  });

  it("leaves one winner when two different answers race", async (ctx) => {
    needsRoles(ctx);
    const record = await issue("usr_alice", "cnv_3");
    // Both answers read the record open before either writes, so only the conditional write decides.
    let read = 0;
    let bothRead: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => {
      bothRead = resolve;
    });
    const racing: InteractionStore = {
      ...store,
      get: async (unit, id) => {
        const found = await store.get(unit, id);
        if (++read === 2) bothRead();
        return found;
      },
      answer: async (unit, args) => {
        await barrier;
        return store.answer(unit, args);
      },
    };
    const results = await Promise.allSettled(["option_0", "option_1"].map((choice) =>
      inUnit((unit) => answerInteraction({ store: racing, unit, subject: "usr_alice", message: action(record.id, choice), now: later(1) }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason)).toEqual([expect.objectContaining({ status: 409 })]);
  });

  it("holds the runtime role off what was asked and its subject", async (ctx) => {
    needsRoles(ctx);
    const record = await issue("usr_alice", "cnv_4");
    for (const column of ["tool = 'ask_confirm'", "spec = '{}'::jsonb", "subject = 'usr_mallory'"]) {
      await expect(inUnit((unit) => pgHandleOf(unit).query(`UPDATE ${TABLE} SET ${column} WHERE id = $1`, [record.id])))
        .rejects.toThrow(/permission denied/);
    }
  });

  it("lists the subject's open records in a context, and nothing superseded, expired or another's", async (ctx) => {
    needsRoles(ctx);
    const first = await issue("usr_alice", "cnv_6");
    const second = await issue("usr_alice", "cnv_6", later(1));
    await issue("usr_bob", "cnv_6");
    const open = (subject: string, now: Date) => inUnit((unit) => store.issued(unit, { subject, context_id: "cnv_6", now }));
    expect((await open("usr_alice", later(2))).map((record) => record.id)).toEqual([second.id]);
    expect((await open("usr_alice", later(2))).map((record) => record.id)).not.toContain(first.id);
    expect(await open("usr_alice", later(60 * 24 * 30))).toEqual([]);
    expect(await open("usr_mallory", later(2))).toEqual([]);
  });

  it("leaves an edit record open when its restage is refused, since the answer rolls back with the unit (MCP-36)", async (ctx) => {
    needsRoles(ctx);
    const forward = { name: "forward_message", input: z.strictObject({ message_id: z.string(), to: z.strictObject({ contact_id: z.string().startsWith("ctc_") }) }) };
    const editor = defineActEditor({ acts: [defineEditableAct(forward, { to: actField.select("to.contact_id", "Forward to") })] });
    const view = { staged_id: "stg00001", title: "Forward a message", consequence: "One copy, sent.", approve_label: "Send", deny_label: "Not now", irreversible: true, state: "pending" as const, preview: ["Forward: Q3 figures, to Ilsa"] };
    const { interaction_id } = await inUnit((unit) => issueStagedActEdit({
      store, unit, editor, subject: "usr_alice", context_id: "cnv_7:acts", view,
      acts: [{ capability: "forward_message", input: { message_id: "msg_1", to: { contact_id: "ctc_ilsa" } }, choices: { to: ["ctc_ilsa", "ctc_odo"] } }],
      records: new Map([["ctc_ilsa", "Ilsa"], ["ctc_odo", "Odo"]]), now: T0,
    }));
    const edit: A2uiActionMessage = { version: "1.0", action: { name: "submit", surfaceId: interaction_id!, sourceComponentId: "apply", timestamp: T0.toISOString(), context: { a0_to: "option_1" } } };
    await expect(inUnit((unit) => reviseStagedAct({
      store, unit, editor, subject: "usr_alice", scopes: [], message: edit, now: later(1),
      restage: async () => {
        throw new InvalidInput([{ path: "acts.0", code: "recipient_not_recorded", message: "The app does not hold that record." }]);
      },
    }))).rejects.toMatchObject({ code: "invalid_input" });
    expect(await inUnit((unit) => store.get(unit, interaction_id!))).toMatchObject({ status: "issued", answer: null });
  });

  // C14: the loser of two edits racing on one surface was 409 conflict; it is 410 superseded carrying the winner's new surface id (MCP-36b).
  it("answers the losing one of two racing edits 410 superseded with the new surface's id, once the winner's unit commits", async (ctx) => {
    needsRoles(ctx);
    const forward = { name: "forward_message", input: z.strictObject({ message_id: z.string(), to: z.strictObject({ contact_id: z.string().startsWith("ctc_") }) }) };
    const editor = defineActEditor({ acts: [defineEditableAct(forward, { to: actField.select("to.contact_id", "Forward to") })] });
    const view = { staged_id: "stg00001", title: "Forward a message", consequence: "One copy, sent.", approve_label: "Send", deny_label: "Not now", irreversible: true, state: "pending" as const, preview: ["Forward: Q3 figures, to Ilsa"] };
    const records = new Map([["ctc_ilsa", "Ilsa"], ["ctc_odo", "Odo"], ["ctc_rowan", "Rowan"]]);
    const stage = (unit: UnitOfWork, contact_id: string, staged_id: string) => issueStagedActEdit({
      store, unit, editor, subject: "usr_alice", context_id: "cnv_8:acts", view: { ...view, staged_id },
      acts: [{ capability: "forward_message", input: { message_id: "msg_1", to: { contact_id } }, choices: { to: ["ctc_ilsa", "ctc_odo", "ctc_rowan"] } }], records, now: T0,
    });
    const { interaction_id } = await inUnit((unit) => stage(unit, "ctc_ilsa", "stg00001"));
    // Both edits read the record open before either writes, so only the conditional write, and its row lock, decide.
    let reads = 0;
    let bothRead: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => {
      bothRead = resolve;
    });
    const racing: InteractionStore = {
      ...store,
      get: async (unit, id) => {
        const found = await store.get(unit, id);
        if (id === interaction_id && ++reads === 4) bothRead();
        return found;
      },
      answer: async (unit, args) => {
        await barrier;
        return store.answer(unit, args);
      },
    };
    const fresh: string[] = [];
    const edit = (option: string, staged_id: string) => inUnit((unit) => reviseStagedAct({
      store: racing, unit, editor, subject: "usr_alice", context_id: "cnv_8:acts", scopes: [], now: later(1),
      message: { version: "1.0", action: { name: "submit", surfaceId: interaction_id!, sourceComponentId: "apply", timestamp: T0.toISOString(), context: { a0_to: option } } },
      restage: async (made) => {
        const { interaction_id: next } = await stage(unit, (made.acts[0]!.input["to"] as { contact_id: string }).contact_id, staged_id);
        fresh.push(next!);
        return next;
      },
    }));
    const results = await Promise.allSettled([edit("option_1", "stg00002"), edit("option_2", "stg00003")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(fresh).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason))
      .toEqual([expect.objectContaining({ code: "superseded", status: 410, extensions: { surface_id: fresh[0] } })]);
  });

  it("prunes what has expired, and nothing open", async (ctx) => {
    needsRoles(ctx);
    const open = await issue("usr_bob", "cnv_5", later(120));
    const pruned = await inUnit((unit) => store.prune(unit, { before: later(100), limit: 100 }));
    expect(pruned).toBeGreaterThan(0);
    expect(await inUnit((unit) => store.get(unit, open.id))).toMatchObject({ status: "issued" });
  });
});
