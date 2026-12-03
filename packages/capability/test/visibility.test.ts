/**
 * Within-app resource visibility (`AUTHZ-10` to `AUTHZ-13`, `CAP-19`,
 * `DATA-21`). Dormant under the reference threat model, but must resolve in
 * the right order the day an app needs it.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, listInput, listOutput } from "../src/index.js";
import type { RelationStore, VisibilitySession } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

/** A capability over one deal room, gated on the relations that can see it. */
const room = (extra: Parameters<typeof descriptor>[0] = {}) =>
  define({
    name: "get_deal_room",
    audit_action: "crm.get_deal_room",
    required_scope: "crm:read",
    side_effects: ["read"],
    resource_type: "crm.deal_room",
    visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" },
    resource_id_path: "deal_room_id",
    rest: { method: "GET", path: "/v1/deal-rooms/{deal_room_id}" },
    input: z.strictObject({ deal_room_id: z.uuid() }),
    output: z.object({ id: z.string() }),
    handler: async (input: unknown) => ({ id: (input as { deal_room_id: string }).deal_room_id }),
    ...extra,
  });

/** Stands for anything a credential carries: it must reach no line (`OBS-10`). */
const CANARY = "canary-7c1e-credential";
const ROOM_ID = "0199a5c8-1c2f-7a3b-9d4e-5f6071829300";

function relationStore(answer: boolean) {
  const calls: Array<{ resource: string; id: unknown; relations: readonly string[]; subjectSub: string }> = [];
  const relations: RelationStore = {
    isRelated: async (args) => {
      calls.push(args);
      return answer;
    },
  };
  return { relations, calls };
}

/** `DATA-21` requires a session for any activated visibility form; these cases need only a no-op. */
const noopSession: VisibilitySession = { begin: async () => {} };

describe("a capability that declares no visibility", () => {
  it("never consults the relation store", async () => {
    const { relations, calls } = relationStore(false);
    const { ports } = testPorts({ relations, visibilitySession: noopSession });
    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);
    expect(calls).toEqual([]);
  });
});

describe("the single-resource form", () => {
  it("allows a related principal", async () => {
    const { relations, calls } = relationStore(true);
    const { ports, rec } = testPorts({ relations, visibilitySession: noopSession });
    const out = await createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, testContext(), meta);

    expect(out).toEqual({ id: ROOM_ID });
    expect(calls[0]).toMatchObject({
      resource: "deal_room",
      id: ROOM_ID,
      relations: ["owner", "member"],
    });
    expect(rec.rows[0]?.result).toBe("success");
  });

  it("denies an unrelated principal with 404, never 403, and leaks no identifier in the detail (AUTHZ-04)", async () => {
    const { relations } = relationStore(false);
    const { ports, rec } = testPorts({ relations, visibilitySession: noopSession });
    // The caller holds crm:read, which never stands in for the bypass scope (AUTHZ-13).
    const err = await createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, testContext(), meta)
      .then(() => null)
      .catch((e: unknown) => e as { detail: string });

    expect(err).toMatchObject({ code: "not_found", status: 404 });
    expect(err?.detail).not.toContain(ROOM_ID);
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
  });

  it("resolves visibility BEFORE input validation, so a malformed id is a 404 and not a 422", async () => {
    // authz.md step 2: an unrelated caller learns nothing; a malformed id is absent like a foreign one, not a 422.
    const { relations, calls } = relationStore(false);
    const { ports } = testPorts({ relations, visibilitySession: noopSession });
    await expect(
      createInvoker(ports)(room(), { deal_room_id: "not-a-uuid" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(calls[0]?.id).toBe("not-a-uuid");
  });

  it("resolves against the EFFECTIVE principal under delegation (AUTHZ-10)", async () => {
    const { relations, calls } = relationStore(true);
    const { ports } = testPorts({ relations, visibilitySession: noopSession });
    const delegated = testContext({
      principal: { sub: "svc_agent", type: "service" },
      acting_for: { sub: "usr_alice", type: "user" },
    });
    await createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, delegated, meta);

    // The principal that matters is the one authorization applies to.
    expect(calls[0]?.subjectSub).toBe("usr_alice");
  });

  it("does not run the handler on a visibility denial", async () => {
    let ran = false;
    const { relations } = relationStore(false);
    const { ports } = testPorts({ relations, visibilitySession: noopSession });
    const cap = room({
      handler: async () => {
        ran = true;
        return { id: "x" };
      },
    });
    await expect(
      createInvoker(ports)(cap, { deal_room_id: ROOM_ID }, testContext(), meta),
    ).rejects.toThrow();
    expect(ran).toBe(false);
  });
});

describe("the bypass scope (AUTHZ-13)", () => {
  it("passes the check without consulting the store", async () => {
    const { relations, calls } = relationStore(false);
    const { ports } = testPorts({ relations, visibilitySession: noopSession });
    const ctx = testContext({ scopes: ["crm:read", "crm:visibility.bypass"] });
    const out = await createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, ctx, meta);

    expect(out).toEqual({ id: ROOM_ID });
    expect(calls).toEqual([]);
  });
});

describe("failing closed", () => {
  it("refuses when visibility is declared and no relation store is wired", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    await expect(
      createInvoker(ports)(
        room({ input: z.strictObject({ deal_room_id: z.uuid(), note: z.string().max(200) }) }),
        { deal_room_id: ROOM_ID, note: CANARY },
        testContext(),
        meta,
      ),
    ).rejects.toMatchObject({ code: "internal_error" });

    // An unconfigured store is not "everyone is related".
    expect(log.lines[0]?.event).toBe("visibility_declared_without_relation_store");
    log.expectEvent("visibility_declared_without_relation_store");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });
});

describe("the list form", () => {
  const listCap = () =>
    define({
      name: "list_deal_rooms",
      audit_action: "crm.list_deal_rooms",
      required_scope: "crm:read",
      side_effects: ["read"],
      resource_type: "crm.deal_room",
      visibility: { resource: "deal_room", relation: ["owner", "member"], list: true },
      rest: { method: "GET", path: "/v1/deal-rooms" },
      input: listInput(),
      output: listOutput(z.string()),
      handler: async (_input: unknown, ctx: unknown) => {
        const predicate = (ctx as {
          visible: (r: string) => { subject: string; relations: readonly string[]; bypass: boolean } | undefined;
        }).visible("deal_room");
        return {
          items: predicate === undefined ? [] : [predicate.subject, ...predicate.relations],
          page: 1,
          page_size: 10,
          total_items: predicate === undefined ? 0 : 1 + predicate.relations.length,
        };
      },
    });

  it("hands the repository a predicate carrying the effective subject", async () => {
    const { ports } = testPorts({ relations: relationStore(true).relations, visibilitySession: noopSession });
    const out = await createInvoker(ports)(listCap(), {}, testContext(), meta);
    expect(out).toEqual({
      items: ["usr_alice", "owner", "member"],
      page: 1,
      page_size: 10,
      total_items: 3,
    });
  });

  it("returns nothing for a resource this capability does not gate", async () => {
    const { ports } = testPorts({ relations: relationStore(true).relations, visibilitySession: noopSession });
    const cap = define({
      name: "list_rooms_other",
      audit_action: "crm.list_rooms_other",
      required_scope: "crm:read",
      side_effects: ["read"],
      resource_type: "crm.deal_room",
      visibility: { resource: "deal_room", relation: ["owner"], list: true },
      input: z.strictObject({}),
      output: z.object({ hit: z.boolean() }),
      surfaces: ["rest"],
      rest: { method: "GET", path: "/v1/x" },
      handler: async (_i: unknown, ctx: unknown) => ({
        hit: (ctx as { visible: (r: string) => unknown }).visible("invoice") !== undefined,
      }),
    });
    await expect(createInvoker(ports)(cap, {}, testContext(), meta)).resolves.toEqual({
      hit: false,
    });
  });

  it("never consults the relation store for a list", async () => {
    // A list cannot be pre-checked; the repository's predicate and row-level security apply.
    const { relations, calls } = relationStore(true);
    const { ports } = testPorts({ relations, visibilitySession: noopSession });
    await createInvoker(ports)(listCap(), {}, testContext(), meta);
    expect(calls).toEqual([]);
  });
});

describe("the owner form (AUTHZ-10)", () => {
  /** One person's notes: each row holds its owner's sub in `owner_sub`. */
  const NOTES = [
    { id: "note_1", owner_sub: "usr_alice", body: "alice's" },
    { id: "note_2", owner_sub: "usr_bob", body: "bob's" },
    { id: "note_3", owner_sub: "usr_alice", body: "alice's again" },
  ];
  const Note = z.object({ id: z.string(), owner_sub: z.string(), body: z.string() });
  type Predicate = { owner?: string; subject: string; bypass: boolean; relations: readonly string[] };
  const visibleOf = (ctx: unknown, resource: string) =>
    (ctx as { visible: (r: string) => Predicate | undefined }).visible(resource);

  /** Reads by id with no filter of its own, so the pipeline's comparison is what decides. */
  const getNote = (handler?: (input: unknown, ctx: unknown) => Promise<unknown>) =>
    define({
      name: "get_note",
      audit_action: "notes.get_note",
      required_scope: "crm:read",
      side_effects: ["read"],
      resource_type: "notes.note",
      visibility: { owner: "owner_sub" },
      resource_id_path: "note_id",
      rest: { method: "GET", path: "/v1/notes/{note_id}" },
      input: z.strictObject({ note_id: z.string().max(20) }),
      output: Note,
      handler: handler ?? (async (input: unknown) => NOTES.find((n) => n.id === (input as { note_id: string }).note_id)),
    });

  const listNotes = () =>
    define({
      name: "list_notes",
      audit_action: "notes.list_notes",
      required_scope: "crm:read",
      side_effects: ["read"],
      resource_type: "notes.note",
      visibility: { owner: "owner_sub", list: true },
      rest: { method: "GET", path: "/v1/notes" },
      input: listInput(),
      output: listOutput(Note),
      // The repository's WHERE clause, as a query applies it.
      handler: async (_input: unknown, ctx: unknown) => {
        const predicate = visibleOf(ctx, "note");
        const rows = NOTES.filter(
          (n) => predicate !== undefined && (predicate.bypass || n[predicate.owner as "owner_sub"] === predicate.subject),
        );
        return { items: rows, page: 1, page_size: 10, total_items: rows.length };
      },
    });

  it("owner visibility refuses another principal's row as 404", async () => {
    const { relations, calls } = relationStore(true);
    const { ports, rec } = testPorts({ relations, visibilitySession: noopSession });
    const invoke = createInvoker(ports);

    await expect(invoke(getNote(), { note_id: "note_1" }, testContext(), meta)).resolves.toMatchObject({ id: "note_1" });
    const err = await invoke(getNote(), { note_id: "note_2" }, testContext(), meta).then(
      () => null,
      (e: unknown) => e as { code: string; status: number; detail: string },
    );
    expect(err).toMatchObject({ code: "not_found", status: 404 });
    expect(err?.detail).not.toContain("note_2");
    expect(rec.rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "out_of_scope" });
    // Its unit rolled back: nothing the handler did commits.
    expect(rec.units.at(-1)?.ended).toBe("rollback");
    // The owner's own row is the relation: no relation store is read.
    expect(calls).toEqual([]);
  });

  it("answers indeterminate, not 404, when an outcome nobody observed came before the owner check (ERR-03a, AUD-17)", async () => {
    const STRIPE = { provider: "stripe", idempotency_key: "note_2:read:1" };
    const { ports, rec } = testPorts({ visibilitySession: noopSession });
    const cap = getNote(async (_input, ctx) => {
      (ctx as { markIndeterminate: (ref: typeof STRIPE) => void }).markIndeterminate(STRIPE);
      return NOTES[1];
    });
    await expect(createInvoker(ports)(cap, { note_id: "note_2" }, testContext(), meta)).rejects.toMatchObject({
      code: "indeterminate",
      status: 504,
    });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "indeterminate", error_code: "indeterminate", external: STRIPE });
    expect(rec.units.at(-1)?.ended).toBe("rollback");
  });

  it("compares the EFFECTIVE principal under delegation, and the bypass holder passes", async () => {
    const { ports } = testPorts({ visibilitySession: noopSession });
    const invoke = createInvoker(ports);
    const delegated = testContext({
      principal: { sub: "svc_agent", type: "service" },
      acting_for: { sub: "usr_bob", type: "user" },
    });
    await expect(invoke(getNote(), { note_id: "note_2" }, delegated, meta)).resolves.toMatchObject({ id: "note_2" });
    await expect(invoke(getNote(), { note_id: "note_1" }, delegated, meta)).rejects.toMatchObject({ status: 404 });
    const holder = testContext({ scopes: ["crm:read", "crm:visibility.bypass"] });
    await expect(invoke(getNote(), { note_id: "note_2" }, holder, meta)).resolves.toMatchObject({ id: "note_2" });
  });

  it("hands the single form's repository the same predicate", async () => {
    let seen: Predicate | undefined;
    const { ports } = testPorts({ visibilitySession: noopSession });
    const cap = getNote(async (_input, ctx) => {
      seen = visibleOf(ctx, "note");
      return NOTES[0];
    });
    await createInvoker(ports)(cap, { note_id: "note_1" }, testContext(), meta);
    expect(seen).toEqual({ resource: "note", relations: [], owner: "owner_sub", subject: "usr_alice", bypass: false });
  });

  it("owner visibility lists only the caller's rows", async () => {
    const { ports } = testPorts({ visibilitySession: noopSession });
    const invoke = createInvoker(ports);
    const alice = await invoke(listNotes(), {}, testContext(), meta);
    expect(alice).toMatchObject({ total_items: 2 });
    expect((alice as { items: { owner_sub: string }[] }).items.map((n) => n.owner_sub)).toEqual(["usr_alice", "usr_alice"]);
    const bob = testContext({ principal: { sub: "usr_bob", type: "user" }, acting_for: { sub: "usr_bob", type: "user" } });
    expect(await invoke(listNotes(), {}, bob, meta)).toMatchObject({ items: [{ id: "note_2" }], total_items: 1 });
  });

  it("needs the visibility session the stock policy reads, and refuses without one (DATA-21)", async () => {
    const { ports } = testPorts({});
    await expect(createInvoker(ports)(listNotes(), {}, testContext(), meta)).rejects.toMatchObject({ status: 500 });
  });
});

describe("the row-level security half (DATA-21)", () => {
  function session() {
    const began: Array<{ effectiveSub: string; bypass: boolean; unit?: { handle: unknown } }> = [];
    const order: string[] = [];
    const visibilitySession: VisibilitySession = {
      begin: async (args) => {
        began.push(args);
        order.push("set_local");
      },
    };
    return { visibilitySession, began, order };
  }

  it("writes the transaction-local settings inside the unit, before the handler", async () => {
    const { visibilitySession, began, order } = session();
    const { ports, rec } = testPorts({
      relations: relationStore(true).relations,
      visibilitySession,
    });
    const cap = room({
      handler: async () => {
        order.push("handler");
        return { id: ROOM_ID };
      },
    });
    await createInvoker(ports)(cap, { deal_room_id: ROOM_ID }, testContext(), meta);

    expect(began).toHaveLength(1);
    expect(began[0]).toMatchObject({ effectiveSub: "usr_alice", bypass: false });
    expect(order).toEqual(["set_local", "handler"]);

    // Inside the unit: `SET LOCAL` outside a transaction applies only to its own statement (`DATA-21`).
    expect(rec.units).toHaveLength(1);
    expect(began[0]?.unit?.handle).toBe(rec.units[0]?.handle);
  });

  it("passes the bypass flag the policy reads, and only for a holder", async () => {
    const { visibilitySession, began } = session();
    const { ports } = testPorts({ relations: relationStore(true).relations, visibilitySession });
    const ctx = testContext({ scopes: ["crm:read", "crm:visibility.bypass"] });
    await createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, ctx, meta);
    expect(began[0]?.bypass).toBe(true);
  });

  it("IS begun for a capability that declares no visibility, because the app wired it", async () => {
    // The gate is the wired port, not the declaration: `DATA-21` policies on
    // the tables starve any statement without the setting, including a handler-checked
    // rule. `visibility-session-gate.test.ts` holds both directions.
    const { visibilitySession, began } = session();
    const { ports } = testPorts({ visibilitySession });
    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);
    expect(began).toHaveLength(1);
  });
});

describe("define: the declaration itself (CAP-19)", () => {
  const reg = () => new Registry();

  it("refuses an opt-out with no reason in the field", () => {
    expect(() =>
      reg().define(descriptor({ visibility: { none: true, reason: "  ", reattest_by: "2027-01-01" } })),
    ).toThrow(/visibility opt-out needs a reason/);
  });

  it("refuses an opt-out with no re-attest date", () => {
    expect(() =>
      reg().define(descriptor({ visibility: { none: true, reason: "visible to all" } as never })),
    ).toThrow(/visibility opt-out carries reattest_by/);
  });

  it("accepts an opt-out whose reason reaches the snapshot", () => {
    const r = reg();
    r.define(
      descriptor({
        visibility: {
          none: true,
          reason: "the room index is visible to every signed-in user",
          reattest_by: "2027-01-01",
        },
      }),
    );
    expect(r.serialize()[0]?.visibility).toEqual({
      none: true,
      reason: "the room index is visible to every signed-in user",
      reattest_by: "2027-01-01",
    });
  });

  it("refuses a declaration naming no relation, which would hide the resource from everyone", () => {
    expect(() =>
      reg().define(
        descriptor({ visibility: { resource: "deal_room", relation: [], id: "deal_room_id" } }),
      ),
    ).toThrow(/at least one relation/);
  });

  it("refuses a single-resource form naming no input field", () => {
    expect(() =>
      reg().define(
        descriptor({ visibility: { resource: "deal_room", relation: ["owner"], id: "" } }),
      ),
    ).toThrow(/names the input field/);
  });

  it("accepts the owner form and carries it into the snapshot", () => {
    const r = reg();
    r.define(descriptor({ visibility: { owner: "owner_sub" }, output: z.object({ id: z.string(), owner_sub: z.string() }) }));
    r.define(descriptor({ name: "list_firms", rest: { method: "POST", path: "/v1/firm-lists", success: 201 }, visibility: { owner: "owner_sub", list: true } }));
    expect(r.serialize().map((c) => c.visibility)).toEqual([{ owner: "owner_sub" }, { owner: "owner_sub", list: true }]);
  });

  it("refuses an owner form whose column is no identifier, or that mixes in the relation form", () => {
    const out = z.object({ owner_sub: z.string() });
    expect(() => reg().define(descriptor({ visibility: { owner: "Owner Sub" }, output: out }))).toThrow(/lowercase snake_case/);
    expect(() =>
      reg().define(descriptor({ visibility: { owner: "owner_sub", relation: ["owner"] } as never, output: out })),
    ).toThrow(/owner and list only/);
    expect(() => reg().define(descriptor({ visibility: { owner: "owner_sub", list: false } as never, output: out }))).toThrow(
      /list is true or absent/,
    );
  });

  it("refuses a single owner form whose output carries no owner column to compare", () => {
    expect(() => reg().define(descriptor({ visibility: { owner: "owner_sub" } }))).toThrow(/output object carries that field/);
  });

  it("carries the declaration into the snapshot, so a widened relation list is a diff", () => {
    const r = reg();
    r.define(
      descriptor({
        visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" },
      }),
    );
    expect(r.serialize()[0]?.visibility).toEqual({
      resource: "deal_room",
      relation: ["owner", "member"],
      id: "deal_room_id",
    });
  });
});
