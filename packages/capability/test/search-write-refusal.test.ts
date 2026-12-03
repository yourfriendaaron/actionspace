/**
 * `capability.md` "The pipeline", step 5: a write on a searchable resource
 * type whose handler returns with no search write on its own unit, and none
 * declared not owed, is refused and rolled back (`CAP-20`, `DATA-01`,
 * `DATA-14`). A capability that is no such write is not watched at all.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AUDIT_EXTRA_MAX_KEYS, InternalError, Registry, createInvoker, defineSearch, recordSearchWrite, searchResourceType } from "../src/index.js";
import type { Capability, DomainHandles, InvocationContext, RegisteredCapability, SearchPort, SearchProjectionPort, UnitHandle } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

type Overrides = Partial<Capability<z.ZodType, z.ZodType>>;
type Act = (ctx: InvocationContext) => unknown;

const FIRM = { firm: { id: "frm_01", name: "N" } };
const ENTRY = {
  resource_type: "crm.firm",
  row_id: "frm_01",
  data_class: "internal" as const,
  title: "N",
  card_text: "N",
  deep_link: "/firms/frm_01",
  source_updated_at: new Date("2026-01-02T00:00:00Z"),
};
const RECORD = { resource_type: "crm.firm", row_id: "frm_01" };

const firm = searchResourceType<{ id: string; name: string }>({
  resource_type: "crm.firm",
  read_scope: "crm:firm.read",
  data_class: "internal",
  row_id: (record) => record.id,
  updated_at: () => new Date("2026-01-02T00:00:00Z"),
  card: (record) => ({ title: record.name, card_text: record.name }),
  deep_link: (record) => `/firms/${record.id}`,
});

const searchPort: SearchPort = {
  legs: [{ name: "keyword", reasons: ["keyword"], rank: () => undefined }],
  search: async (_tx, input) => ({ items: [], page: input.page ?? 1, page_size: input.page_size ?? 10, more: false }),
};

/** A projection port that reports each write on the unit it ran on, as a binding does. */
const projection: SearchProjectionPort = {
  project: async (tx) => recordSearchWrite(tx),
  markDeleted: async (tx) => {
    recordSearchWrite(tx);
    return 1;
  },
  remove: async (tx) => {
    recordSearchWrite(tx);
    return 1;
  },
};

/** A registry whose search names `crm.firm`, unless `searchable` is false. */
function app(searchable = true): Registry {
  const registry = new Registry();
  if (searchable) defineSearch({ resource_types: [firm], search: searchPort, registry });
  return registry;
}

const SHAPES: Record<"create" | "erase" | "archive", Overrides> = {
  create: {},
  erase: {
    name: "erase_firm",
    audit_action: "crm.erase_firm",
    side_effects: ["destructive"],
    rest: { method: "POST", path: "/v1/erase_firm", success: 200 },
  },
  archive: {
    name: "archive_firm",
    audit_action: "crm.archive_firm",
    side_effects: ["write", "idempotent"],
    rest: { method: "POST", path: "/v1/archive_firm", success: 200 },
  },
};

function acting(registry: Registry, act: Act, overrides: Overrides = {}): RegisteredCapability {
  return registry.define(
    descriptor({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await act(ctx);
        return FIRM;
      },
      ...overrides,
    }),
  );
}

async function run(cap: RegisteredCapability, runMeta = meta, handles?: DomainHandles) {
  const log = captureLogger();
  const { ports, rec } = testPorts({ logger: log, ...(handles === undefined ? {} : { handles }) });
  const invoke = createInvoker(ports);
  const outcome: unknown = await invoke(cap, { name: "N" }, testContext(), runMeta).catch((err: unknown) => err);
  return { outcome, rec, log, invoke };
}

const unitOf = (ctx: InvocationContext): UnitHandle => ({ handle: ctx.db });

describe("a write on a searchable resource type that made no search write (CAP-20)", () => {
  const forgotten: [string, keyof typeof SHAPES][] = [
    ["a create that forgot project", "create"],
    ["an erase that forgot remove", "erase"],
    ["a soft delete that forgot markDeleted", "archive"],
  ];
  for (const [what, shape] of forgotten) {
    it(`refuses ${what} with 500, rolls its unit back, writes the error row and logs the capability`, async () => {
      const cap = acting(app(), () => undefined, SHAPES[shape]);
      const { outcome, rec, log } = await run(cap);
      expect(outcome).toBeInstanceOf(InternalError);
      expect((outcome as InternalError).status).toBe(500);
      expect((outcome as InternalError).message).toContain(`${cap.name}: a write on the searchable resource type crm.firm made no search write on its unit`);
      expect(rec.units).toHaveLength(1);
      expect(rec.units[0]?.ended).toBe("rollback");
      expect(rec.rows).toHaveLength(1);
      expect(rec.rows[0]).toMatchObject({ action: cap.audit_action, result: "error", error_code: "internal_error" });
      // The row is written after the rollback, outside the unit that is gone.
      expect(rec.staged[0]?.atomic).toBe(false);
      expect(log.expectEvent("search_write_missing", { capability: cap.name, correlation_id: meta.correlation_id }).level).toBe("error");
      expect(log.events("search_write_missing")).toHaveLength(1);
    });
  }

  it("passes each of the three search writes made on the handler's own unit", async () => {
    const made: [keyof typeof SHAPES, Act][] = [
      ["create", (ctx) => projection.project(unitOf(ctx), ENTRY)],
      ["erase", (ctx) => projection.remove(unitOf(ctx), RECORD)],
      ["archive", (ctx) => projection.markDeleted(unitOf(ctx), RECORD)],
    ];
    for (const [shape, act] of made) {
      const { outcome, rec, log } = await run(acting(app(), act, SHAPES[shape]));
      expect(outcome).toEqual(FIRM);
      expect(rec.units[0]?.ended).toBe("commit");
      expect(rec.rows[0]).toMatchObject({ result: "success" });
      expect(rec.rows[0]?.extra).toBeUndefined();
      expect(log.lines).toEqual([]);
    }
  });

  it("releases the claimed key with the rollback, so the corrected write is not a conflict", async () => {
    const { rec } = await run(acting(app(), () => undefined), { ...meta, idempotency_key: "idem_01" });
    expect(rec.keys.map((call) => call.op)).toEqual(["claim", "release"]);
    expect(rec.held.size).toBe(0);
  });

  it("leaves a handler's own failure as the failure", async () => {
    const { outcome, log } = await run(
      acting(app(), () => {
        throw new Error("the insert failed");
      }),
    );
    expect((outcome as Error).message).toBe("the insert failed");
    expect(log.events("search_write_missing")).toEqual([]);
  });
});

describe("a search write on another unit", () => {
  it("does not count a write on a handle that is not the handler's unit", async () => {
    const { outcome, rec, log } = await run(acting(app(), () => projection.project({ handle: { uow: "a pool" } }, ENTRY)));
    expect(outcome).toBeInstanceOf(InternalError);
    expect(rec.units[0]?.ended).toBe("rollback");
    log.expectEvent("search_write_missing", { capability: "create_firm" });
  });

  it("does not count the write a capability reached through ctx.invoke makes on its own unit", async () => {
    const registry = app();
    const projecting = acting(registry, (ctx) => projection.project(unitOf(ctx), ENTRY), SHAPES.archive);
    const composing = acting(registry, (ctx) => ctx.invoke(projecting, { name: "N" }));
    const { outcome, rec, log } = await run(composing);
    expect(outcome).toBeInstanceOf(InternalError);
    // The outer unit opened first and rolled back; the composed capability's own committed.
    expect(rec.units.map((unit) => unit.ended)).toEqual(["rollback", "commit"]);
    expect(log.expectEvent("search_write_missing").fields["capability"]).toBe("create_firm");
    expect(log.events("search_write_missing")).toHaveLength(1);
  });

  it("does not count a write reported after the handler returned", async () => {
    let late: UnitHandle | undefined;
    const cap = acting(app(), (ctx) => {
      late = unitOf(ctx);
    });
    const { outcome } = await run(cap);
    expect(outcome).toBeInstanceOf(InternalError);
    // The watch ended with the handler, so a late report lands on nothing.
    expect(() => recordSearchWrite(late as UnitHandle)).not.toThrow();
    expect(() => recordSearchWrite({ handle: "no object" })).not.toThrow();
  });
});

describe("a unit whose handle cannot be told from another's", () => {
  /** A handle provider that hands every unit the same `handle`. */
  const sharing = (handle: unknown): { handles: DomainHandles; ended: string[] } => {
    const ended: string[] = [];
    return {
      ended,
      handles: {
        begin: async ({ domain, read_only }) => ({
          domain,
          read_only,
          handle,
          commit: async () => void ended.push("commit"),
          rollback: async () => void ended.push("rollback"),
        }),
      },
    };
  };

  it("refuses a correct write on a unit whose handle is no object, and names that as the cause", async () => {
    for (const handle of ["tx_1", 7, undefined, null]) {
      const { handles, ended } = sharing(handle);
      const { outcome, rec, log } = await run(acting(app(), (ctx) => projection.project(unitOf(ctx), ENTRY)), meta, handles);
      expect(outcome).toBeInstanceOf(InternalError);
      expect((outcome as InternalError).message).toBe(
        "This capability writes a searchable resource type and its unit's handle is not an object of that unit alone, so no search write can be read on it (CAP-20).",
      );
      expect(ended).toEqual(["rollback"]);
      expect(rec.rows).toHaveLength(1);
      expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
      expect(log.expectEvent("searchable_write_without_unit_handle", { capability: "create_firm" }).level).toBe("error");
      expect(log.events("search_write_missing")).toEqual([]);
    }
  });

  it("refuses the second of two open units that carry one object, and runs the first once the second has ended", async () => {
    const registry = app();
    const projecting = acting(registry, (ctx) => projection.project(unitOf(ctx), ENTRY), SHAPES.archive);
    let nested: unknown;
    const composing = acting(registry, async (ctx) => {
      nested = await ctx.invoke(projecting, { name: "N" }).catch((err: unknown) => err);
      await projection.project(unitOf(ctx), ENTRY);
    });
    const { handles, ended } = sharing({ shared: true });
    const { outcome, log, invoke } = await run(composing, meta, handles);
    expect(nested).toBeInstanceOf(InternalError);
    expect(log.expectEvent("unit_handle_shared").fields["capability"]).toBe("archive_firm");
    // The outer unit's watch stood through the refusal, and its own write is read on it.
    expect(outcome).toEqual(FIRM);
    expect(ended).toEqual(["rollback", "commit"]);
    // One unit at a time on the same object is told apart: each watch ends with its run.
    expect(await invoke(projecting, { name: "N" }, testContext(), meta)).toEqual(FIRM);
    expect(log.events("unit_handle_shared")).toHaveLength(1);
  });

  it("holds no such unit to anything where the capability is not a write on a searchable resource type", async () => {
    const { handles } = sharing("tx_1");
    const { outcome, log } = await run(acting(app(false), () => undefined), meta, handles);
    expect(outcome).toEqual(FIRM);
    expect(log.lines).toEqual([]);
  });

  it("ends the watch with a run that fails before or in its handler, so the next unit on that object is watched", async () => {
    const { handles } = sharing({ shared: true });
    const registry = app();
    const failing = acting(registry, () => {
      throw new Error("the insert failed");
    });
    const writing = acting(registry, (ctx) => projection.project(unitOf(ctx), ENTRY), SHAPES.archive);
    const first = await run(failing, meta, handles);
    expect((first.outcome as Error).message).toBe("the insert failed");
    expect(await first.invoke(writing, { name: "N" }, testContext(), meta)).toEqual(FIRM);
  });
});

describe("a run that declares its search write not owed", () => {
  it("passes, with the reason on its audit row", async () => {
    const cap = acting(app(), (ctx) => ctx.searchWriteNotOwed("no_card_field_changed"), SHAPES.archive);
    const { outcome, rec, log } = await run(cap);
    expect(outcome).toEqual(FIRM);
    expect(rec.units[0]?.ended).toBe("commit");
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "success", extra: { "crm.search_write_not_owed": "no_card_field_changed" } });
    expect(log.lines).toEqual([]);
  });

  it("passes a write whose record a composed capability writes, once it says so", async () => {
    const registry = app();
    const projecting = acting(registry, (ctx) => projection.project(unitOf(ctx), ENTRY), SHAPES.archive);
    const composing = acting(registry, async (ctx) => {
      await ctx.invoke(projecting, { name: "N" });
      ctx.searchWriteNotOwed("written_by_archive_firm");
    });
    const { outcome, rec } = await run(composing);
    expect(outcome).toEqual(FIRM);
    expect(rec.units.map((unit) => unit.ended)).toEqual(["commit", "commit"]);
    expect(rec.rows.find((row) => row.action === "crm.create_firm")?.extra).toEqual({ "crm.search_write_not_owed": "written_by_archive_firm" });
    expect(rec.rows.find((row) => row.action === "crm.archive_firm")?.extra).toBeUndefined();
  });

  it("refuses a reason that is no code, under the member the handler called (AUD-06e)", async () => {
    const cases: [string, string][] = [
      ["changes only the note, which no card renders", "value_not_identifier"],
      ["", "value_not_identifier"],
      [7 as unknown as string, "value_not_scalar"],
      [true as unknown as string, "value_not_scalar"],
    ];
    for (const [reason, refusal] of cases) {
      const { outcome, rec, log } = await run(acting(app(), (ctx) => ctx.searchWriteNotOwed(reason)));
      expect(outcome).toBeInstanceOf(InternalError);
      expect((outcome as InternalError).message).toContain("create_firm: ctx.searchWriteNotOwed takes a reason that is a code");
      expect(rec.units[0]?.ended).toBe("rollback");
      log.expectEvent("audit_annotation_refused", { capability: "create_firm", member: "searchWriteNotOwed", reason: refusal });
      expect(log.events("audit_annotation_refused").every((line) => line.fields["member"] === "searchWriteNotOwed")).toBe(true);
      expect(log.events("search_write_missing")).toEqual([]);
    }
  });

  it("refuses a handler's own auditExtra on the key the declaration writes, before and after the declaration", async () => {
    const acts: Act[] = [
      (ctx) => ctx.auditExtra("crm.search_write_not_owed", "mine"),
      (ctx) => {
        ctx.searchWriteNotOwed("no_card_field_changed");
        ctx.auditExtra("crm.search_write_not_owed", true);
      },
    ];
    for (const act of acts) {
      const { outcome, rec, log } = await run(acting(app(), act));
      expect(outcome).toBeInstanceOf(InternalError);
      expect((outcome as InternalError).message).toContain("ctx.auditExtra does not take crm.search_write_not_owed, which ctx.searchWriteNotOwed writes");
      expect(rec.units[0]?.ended).toBe("rollback");
      log.expectEvent("audit_annotation_refused", { member: "auditExtra", reason: "key_reserved" });
    }
    // Where the handler catches the refusal, its declaration stands as it made it.
    let refusal: unknown;
    const caught = await run(
      acting(app(), (ctx) => {
        ctx.searchWriteNotOwed("no_card_field_changed");
        try {
          ctx.auditExtra("crm.search_write_not_owed", "replaced");
        } catch (error) {
          refusal = error;
        }
      }),
    );
    expect(refusal).toBeInstanceOf(InternalError);
    expect(caught.outcome).toEqual(FIRM);
    expect(caught.rec.rows[0]?.extra).toEqual({ "crm.search_write_not_owed": "no_card_field_changed" });
  });

  it("fails a declaration on a row whose keys the handler has used, naming the cause, and takes it where one key is left", async () => {
    const fill = (ctx: InvocationContext, keys: number): void => {
      for (let index = 0; index < keys; index += 1) ctx.auditExtra(`crm.key_${String(index)}`, index);
    };
    const full = await run(
      acting(app(), (ctx) => {
        fill(ctx, AUDIT_EXTRA_MAX_KEYS);
        ctx.searchWriteNotOwed("no_card_field_changed");
      }),
    );
    expect(full.outcome).toBeInstanceOf(InternalError);
    expect((full.outcome as InternalError).message).toContain(
      `create_firm: ctx.searchWriteNotOwed records its reason as one of the ${String(AUDIT_EXTRA_MAX_KEYS)} keys a row holds, and ctx.auditExtra has used them all (AUD-06e).`,
    );
    full.log.expectEvent("audit_annotation_refused", { member: "searchWriteNotOwed", reason: "too_many_keys" });
    expect(full.log.events("search_write_missing")).toEqual([]);

    const room = await run(
      acting(app(), (ctx) => {
        fill(ctx, AUDIT_EXTRA_MAX_KEYS - 1);
        ctx.searchWriteNotOwed("no_card_field_changed");
        // A second declaration replaces the first and takes no further key.
        ctx.searchWriteNotOwed("note_only");
      }),
    );
    expect(room.outcome).toEqual(FIRM);
    expect(Object.keys(room.rec.rows[0]?.extra ?? {})).toHaveLength(AUDIT_EXTRA_MAX_KEYS);
    expect(room.rec.rows[0]?.extra?.["crm.search_write_not_owed"]).toBe("note_only");
  });

  it("is closed outside the handler's run", async () => {
    let kept: InvocationContext | undefined;
    const cap = acting(app(), (ctx) => {
      kept = ctx;
      return projection.project(unitOf(ctx), ENTRY);
    });
    const { outcome, log } = await run(cap);
    expect(outcome).toEqual(FIRM);
    expect(() => kept?.searchWriteNotOwed("too_late")).toThrow(/after its invocation settled/);
    log.expectEvent("audit_annotation_refused", { member: "searchWriteNotOwed", reason: "after_settlement" });
  });
});

describe("an idempotent replay (API-13)", () => {
  it("returns the stored response without the handler, and is not held to a search write", async () => {
    let runs = 0;
    const cap = acting(app(), (ctx) => {
      runs += 1;
      return projection.project(unitOf(ctx), ENTRY);
    });
    const keyed = { ...meta, idempotency_key: "idem_01" };
    const first = await run(cap, keyed);
    expect(first.outcome).toEqual(FIRM);
    const replayed: unknown = await first.invoke(cap, { name: "N" }, testContext(), keyed).catch((err: unknown) => err);
    expect(replayed).toEqual(FIRM);
    expect(runs).toBe(1);
    // The replay opened no unit, so nothing was there to watch.
    expect(first.rec.units).toHaveLength(1);
    first.log.expectEvent("idempotent_replay", { capability: "create_firm" });
    expect(first.log.events("search_write_missing")).toEqual([]);
    expect(first.rec.rows.map((row) => row.result)).toEqual(["success", "success"]);
  });
});

describe("a capability the rule does not hold", () => {
  /** What a run leaves behind, for comparing an app with search against one without. */
  const trace = async (registry: Registry, overrides: Overrides) => {
    const { outcome, rec, log } = await run(acting(registry, () => undefined, overrides));
    return { outcome, rows: rec.rows, units: rec.units, staged: rec.staged, keys: rec.keys, lines: log.lines };
  };

  it("leaves a write in an app that defines no search exactly as it runs: one unit, one row, no line", async () => {
    const seen = await trace(app(false), {});
    expect(seen.outcome).toEqual(FIRM);
    expect(seen.units).toEqual([{ domain: "crm", read_only: false, handle: { uow: "uow_1" }, ended: "commit" }]);
    expect(seen.rows).toHaveLength(1);
    expect(seen.rows[0]).toMatchObject({ result: "success" });
    expect(seen.rows[0]?.extra).toBeUndefined();
    expect(seen.lines).toEqual([]);
    // The destructive and the soft-delete shapes too.
    expect((await trace(app(false), SHAPES.erase)).outcome).toEqual(FIRM);
    expect((await trace(app(false), SHAPES.archive)).outcome).toEqual(FIRM);
  });

  it("leaves a write on a resource type search does not name, and a read on one it does, as an app without search runs them", async () => {
    const note: Overrides = { name: "create_note", audit_action: "crm.create_note", resource_type: "crm.note", rest: { method: "POST", path: "/v1/notes", success: 201 } };
    const read: Overrides = { name: "get_firm", audit_action: "crm.get_firm", side_effects: ["read"], rest: { method: "POST", path: "/v1/get_firm", success: 200 } };
    for (const overrides of [note, read]) {
      const held = await trace(app(), overrides);
      expect(held.outcome).toEqual(FIRM);
      expect(held).toEqual(await trace(app(false), overrides));
    }
  });

  it("adds the declaration to the row of a capability it does not hold, and changes nothing else", async () => {
    const { outcome, rec } = await run(acting(app(false), (ctx) => ctx.searchWriteNotOwed("not_searchable")));
    expect(outcome).toEqual(FIRM);
    expect(rec.rows[0]?.extra).toEqual({ "crm.search_write_not_owed": "not_searchable" });
  });
});
