/**
 * The change read and the pipeline's mark (`CAP-07`, `CAP-29`, `AUD-05`,
 * `DATA-14`): `define()` holds a watched type to a read capability's scope,
 * a caller is admitted by any watched scope and answered only the types it may
 * read, and every write leaves one mark on its unit for its resource type and
 * each type it touches, while a rolled-back write leaves none.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Forbidden,
  NotFound,
  Registry,
  createInvoker,
  defineListChanges,
  listChangesInput,
} from "../src/index.js";
import type { Capability, QualifiedResourceType, WatchDeclaration, WatchedType } from "../src/index.js";
import { defineListChangesCapability } from "../src/registry.js";
import { restInput } from "../src/surfaces/rest.js";
import { createMemoryChangeMarks } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const WATCH = [
  { resource_type: "crm.firm", read_scope: "crm:firm.read" },
  { resource_type: "crm.contact", read_scope: "crm:contact.read" },
] as const;

/** A read capability whose scope a watch entry must name. */
function listCapability(name: string, resource_type: QualifiedResourceType, read_scope: string): Capability<z.ZodType, z.ZodType> {
  return {
    name,
    title: `List ${resource_type}`,
    summary: `List ${resource_type} records.`,
    required_scope: read_scope,
    side_effects: ["read"],
    data_class: "internal",
    resource_type,
    rest: { method: "GET", path: `/v1/${resource_type.replaceAll(".", "/")}` },
    input: z.strictObject({}),
    output: z.object({ ids: z.array(z.string()) }),
    handler: async () => ({ ids: [] }),
  } as Capability<z.ZodType, z.ZodType>;
}

/** A write capability on one resource type, with its own rest route. */
function writeCapability(
  name: string,
  resource_type: QualifiedResourceType,
  scope: string,
  handler?: Capability["handler"],
): Capability<z.ZodType, z.ZodType> {
  return {
    ...descriptor({
      name,
      title: `Create ${resource_type}`,
      summary: `Create a ${resource_type} record.`,
      required_scope: scope,
      resource_type,
      audit_action: `${resource_type.slice(0, resource_type.indexOf("."))}.${name}`,
      rest: { method: "POST", path: `/v1/${resource_type.replaceAll(".", "/")}`, success: 201 },
      input: z.strictObject({ name: z.string().min(1).max(200) }),
      output: z.object({ id: z.string() }),
      handler: handler ?? (async () => ({ id: "rec_01" })),
    }),
  } as Capability<z.ZodType, z.ZodType>;
}

function watching(options: { watch?: readonly WatchedType[] } = {}) {
  const marks = createMemoryChangeMarks();
  const registry = new Registry();
  registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
  registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
  const changes = defineListChanges({
    watch: options.watch ?? WATCH,
    changes: marks,
    registry,
  });
  return { registry, marks, changes };
}

describe("defineListChanges", () => {
  it("takes the live client's comma-separated types over REST", () => {
    const { registry } = watching();
    const cap = registry.get("list_changes");
    if (cap === undefined) throw new Error("list_changes is not registered");
    const input = restInput(cap, { body: {}, query: { types: "crm.firm,crm.contact" }, path: {} });
    expect(cap.input.safeParse(input)).toMatchObject({ success: true, data: { types: ["crm.firm", "crm.contact"] } });
  });

  it("declares a read of the change marks: internal, audit none, no single scope, rest only", () => {
    const { registry } = watching();
    const row = registry.serialize().find((entry) => entry.name === "list_changes");
    expect(row).toMatchObject({
      name: "list_changes",
      required_scope: null,
      data_class: "internal",
      audit: "none",
      side_effects: ["read"],
      resource_type: "changes.change",
      surfaces: ["rest"],
      rest: { method: "GET", path: "/v1/changes", success: 200 },
    });
    // Sorted by type: the snapshot does not move on a source reshuffle (CAP-14).
    expect(row?.watch).toEqual({
      types: [
        { resource_type: "crm.contact", read_scope: "crm:contact.read" },
        { resource_type: "crm.firm", read_scope: "crm:firm.read" },
      ],
    });
  });

  it("refuses a watch whose read scope is no read capability's required_scope", () => {
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    expect(() =>
      defineListChanges({
        watch: [{ resource_type: "crm.firm", read_scope: "crm:firm.write" }],
        changes: createMemoryChangeMarks(),
        registry,
      }),
    ).toThrow(/no read capability's required_scope/);
  });

  it("refuses a watched type with no read capability", () => {
    const registry = new Registry();
    expect(() =>
      defineListChanges({
        watch: [{ resource_type: "crm.firm", read_scope: "crm:firm.read" }],
        changes: createMemoryChangeMarks(),
        registry,
      }),
    ).toThrow(/has no read capability/);
  });

  it("refuses required_scope and visibility beside watch", () => {
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    const withScope = {
      ...descriptor({
        name: "list_changes",
        required_scope: "crm:firm.read",
        side_effects: ["read"],
        watch: { types: WATCH },
      }),
    } as unknown as Capability;
    expect(() => defineListChangesCapability(withScope as never, registry)).toThrow(/declares no required_scope/);

    const withVisibility = {
      ...descriptor({
        name: "list_changes",
        side_effects: ["read"],
        visibility: { none: true, reason: "the change read watches types, not rows", reattest_by: "2027-01-01" },
        watch: { types: WATCH },
      }),
    } as unknown as Capability;
    expect(() => defineListChangesCapability(withVisibility as never, registry)).toThrow(/declares no visibility/);
  });

  it("refuses watch on a write, and a duplicate watched type", () => {
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    /** A bare descriptor with watch and no required_scope, so the watch checks are reached. */
    const bare = (side_effects: Capability["side_effects"], types: WatchDeclaration["types"]) =>
      ({
        name: "list_changes",
        title: "List changes",
        summary: "Which types changed since a cursor.",
        side_effects,
        data_class: "internal",
        resource_type: "changes.change",
        watch: { types },
        input: z.strictObject({}),
        output: z.object({}),
        handler: async () => ({}),
      }) as unknown as Capability;

    expect(() => defineListChangesCapability(bare(["write"], [WATCH[0]]) as never, registry)).toThrow(
      /side_effects \["read"\] alone/,
    );
    expect(() => defineListChangesCapability(bare(["read"], [WATCH[0], WATCH[0]]) as never, registry)).toThrow(/twice/);
  });

  it("is the one way a change read descriptor is registered: define() refuses one", () => {
    const registry = new Registry();
    expect(() => registry.define({ ...descriptor(), watch: { types: WATCH } } as never)).toThrow(
      /the change read is defined by defineListChanges\(\), never by define\(\) \(CAP-29\)/,
    );
  });

  it("refuses a second change read in one app", () => {
    const { registry, marks } = watching();
    expect(() => defineListChanges({ watch: WATCH, changes: marks, registry })).toThrow(
      /this app already defines its change read, list_changes; an app defines at most one \(CAP-29\)/,
    );
    expect(registry.all().filter((cap) => cap.watch !== undefined)).toHaveLength(1);
  });
});

describe("the change read", () => {
  it("answers the horizon and no type when called without a cursor", async () => {
    const { registry, marks } = watching();
    const { ports } = testPorts({ changeMarks: marks });
    const invoke = createInvoker(ports, { registry });
    const answer = await invoke(
      registry.all().find((cap) => cap.name === "list_changes")!,
      { types: ["crm.firm", "crm.contact"] },
      testContext({ scopes: ["crm:firm.read"] }),
      meta,
    );
    // The in-memory horizon starts at 1 and no mark is committed.
    expect(answer).toEqual({ cursor: "1", changed: [] });
  });

  it("answers only the requested type whose read scope the caller holds", async () => {
    const marks = createMemoryChangeMarks();
    const { ports, rec } = testPorts({ changeMarks: marks });
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    registry.define(writeCapability("create_firm", "crm.firm", "crm:firm.create"));
    registry.define(writeCapability("create_contact", "crm.contact", "crm:contact.create"));
    const changes = defineListChanges({ watch: WATCH, changes: marks, registry });
    const invoke = createInvoker(ports, { registry });
    const writes = testContext({ scopes: ["crm:firm.create", "crm:contact.create"] });
    const cap = (name: string) => registry.all().find((entry) => entry.name === name)!;
    // The page's first call takes the cursor before the writes it must notice.
    const first = await invoke(changes, { types: ["crm.firm", "crm.contact"] }, testContext({ scopes: ["crm:firm.read"] }), meta);
    expect(first.changed).toEqual([]);
    await invoke(cap("create_firm"), { name: "N" }, writes, meta);
    await invoke(cap("create_contact"), { name: "N" }, writes, meta);
    expect(marks.marks.map((mark) => mark.resource_type).sort()).toEqual(["crm.contact", "crm.firm"]);

    const next = await invoke(
      changes,
      { cursor: first.cursor, types: ["crm.firm", "crm.contact"] },
      testContext({ scopes: ["crm:firm.read"] }),
      meta,
    );
    expect(next.changed).toEqual(["crm.firm"]);
    // `audit: "none"` (AUD-05): the change read writes no success row.
    expect(rec.rows.some((row) => row.action === "changes.list_changes")).toBe(false);
  });

  it("denies a caller holding no watched type's read scope, with a denied row", async () => {
    const { registry, marks } = watching();
    const { ports, rec } = testPorts({ changeMarks: marks });
    const invoke = createInvoker(ports, { registry });
    await expect(
      invoke(
        registry.all().find((cap) => cap.name === "list_changes")!,
        { types: ["crm.firm"] },
        testContext({ scopes: ["crm:other.read"] }),
        meta,
      ),
    ).rejects.toBeInstanceOf(Forbidden);
    expect(rec.rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "missing_scope" });
  });

  it("never names a type the caller cannot read, even from a store that answers it", async () => {
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    defineListChanges({
      watch: WATCH,
      changes: {
        read: async () => ({ cursor: "9", changed: ["crm.firm", "crm.contact", "crm.secret"] }),
      },
      registry,
    });
    const { ports } = testPorts();
    const invoke = createInvoker(ports, { registry });
    const answer = await invoke(
      registry.all().find((cap) => cap.name === "list_changes")!,
      { types: ["crm.firm", "crm.contact"] },
      testContext({ scopes: ["crm:firm.read"] }),
      meta,
    );
    expect(answer).toEqual({ cursor: "9", changed: ["crm.firm"] });
  });

  it("asks the store only for the requested types whose read scope the caller holds", async () => {
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    const typesSeen: string[][] = [];
    defineListChanges({
      watch: WATCH,
      changes: {
        read: async (_tx, query) => {
          typesSeen.push([...query.types]);
          return { cursor: "9", changed: [] };
        },
      },
      registry,
    });
    const { ports } = testPorts();
    const invoke = createInvoker(ports, { registry });
    const changes = registry.all().find((cap) => cap.name === "list_changes")!;

    // Both types requested, one read scope held: the store is asked for that one.
    await invoke(changes, { types: ["crm.firm", "crm.contact"] }, testContext({ scopes: ["crm:firm.read"] }), meta);
    expect(typesSeen).toEqual([["crm.firm"]]);

    // Admitted by another watched scope, none of the requested types readable: nothing.
    await invoke(changes, { types: ["crm.firm"] }, testContext({ scopes: ["crm:contact.read"] }), meta);
    expect(typesSeen).toEqual([["crm.firm"], []]);
  });

  it("answers every requested readable type for a cursor below the prune watermark", async () => {
    const marks = createMemoryChangeMarks();
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    registry.define(writeCapability("create_firm", "crm.firm", "crm:firm.create"));
    const changes = defineListChanges({ watch: WATCH, changes: marks, registry });
    const { ports } = testPorts({ changeMarks: marks });
    const invoke = createInvoker(ports, { registry });
    await invoke(registry.all().find((cap) => cap.name === "create_firm")!, { name: "N" }, testContext(), meta);
    // The marks are gone, so a cursor below the watermark may name any of them.
    expect(marks.prune(new Date("2030-01-01T00:00:00.000Z"))).toBe(1);
    const answer = await invoke(
      changes,
      { cursor: "1", types: ["crm.firm", "crm.contact"] },
      testContext({ scopes: ["crm:firm.read", "crm:contact.read"] }),
      meta,
    );
    expect(answer.changed).toEqual(["crm.contact", "crm.firm"]);
  });

  it("answers a cursor newer than the newest pruned mark exactly after a prune", async () => {
    const marks = createMemoryChangeMarks({
      marks: [
        { resource_type: "crm.contact", xid: 1n, at: new Date("2026-01-01T00:00:00.000Z") },
        { resource_type: "crm.firm", xid: 2n, at: new Date("2026-01-01T06:00:00.000Z") },
        { resource_type: "crm.firm", xid: 4n, at: new Date("2026-01-02T00:00:00.000Z") },
      ],
    });
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    const changes = defineListChanges({ watch: WATCH, changes: marks, registry });
    const { ports } = testPorts({ changeMarks: marks });
    const invoke = createInvoker(ports, { registry });
    // Cursor 3 is above the two marks the prune removes, and below the firm mark kept since.
    expect(marks.prune(new Date("2026-01-01T12:00:00.000Z"))).toBe(2);
    expect(marks.watermark()).toBe(2n);
    const exact = await invoke(
      changes,
      { cursor: "3", types: ["crm.firm", "crm.contact"] },
      testContext({ scopes: ["crm:firm.read", "crm:contact.read"] }),
      meta,
    );
    expect(exact).toEqual({ cursor: "5", changed: ["crm.firm"] });
    // A cursor at or below a deleted mark answers every requested readable type.
    const below = await invoke(
      changes,
      { cursor: "1", types: ["crm.firm", "crm.contact"] },
      testContext({ scopes: ["crm:firm.read", "crm:contact.read"] }),
      meta,
    );
    expect(below.changed).toEqual(["crm.contact", "crm.firm"]);
  });

  it("is not offered on mcp: the call is a 404 before any row", async () => {
    const { registry, marks } = watching();
    const { ports, rec } = testPorts({ changeMarks: marks });
    const invoke = createInvoker(ports, { registry });
    await expect(
      invoke(
        registry.all().find((cap) => cap.name === "list_changes")!,
        { types: ["crm.firm"] },
        testContext({ scopes: ["crm:firm.read"] }),
        { ...meta, surface: "mcp" },
      ),
    ).rejects.toBeInstanceOf(NotFound);
    expect(rec.rows).toHaveLength(0);
  });

  it("validates the cursor and the type list", () => {
    expect(listChangesInput.safeParse({ types: [] }).success).toBe(false);
    expect(listChangesInput.safeParse({ types: Array.from({ length: 51 }, () => "crm.firm") }).success).toBe(false);
    expect(listChangesInput.safeParse({ types: ["crm.firm"], cursor: "01" }).success).toBe(false);
    expect(listChangesInput.safeParse({ types: ["crm.firm"], cursor: "abc" }).success).toBe(false);
    expect(listChangesInput.safeParse({ types: ["crm.firm"], cursor: "18446744073709551616" }).success).toBe(false);
    expect(listChangesInput.safeParse({ types: ["crm.firm"], cursor: "18446744073709551615" }).success).toBe(true);
  });
});

describe("the pipeline's change mark (DATA-14)", () => {
  it("inserts exactly one mark, naming the write's resource type, where it declares no touches", async () => {
    const marks = createMemoryChangeMarks();
    const { ports } = testPorts({ changeMarks: marks });
    const cap = new Registry().define(descriptor());
    await createInvoker(ports)(cap, { name: "Northwind" }, testContext(), meta);
    expect(marks.marks).toHaveLength(1);
    expect(marks.marks[0]?.resource_type).toBe("crm.firm");
  });

  it("leaves no mark for a read, and none for a write that rolled back", async () => {
    const marks = createMemoryChangeMarks();
    const reads = new Registry().define(listCapability("read_firm", "crm.firm", "crm:firm.read"));
    const fails = new Registry().define(
      descriptor({
        name: "create_firm_failing",
        handler: async () => {
          throw new Error("handler failed");
        },
      }),
    );
    const invoke = createInvoker(testPorts({ changeMarks: marks }).ports);
    await invoke(reads, {}, testContext({ scopes: ["crm:firm.read"] }), meta);
    expect(marks.marks).toHaveLength(0);
    await expect(invoke(fails, { name: "N" }, testContext(), meta)).rejects.toThrow(/handler failed/);
    expect(marks.marks).toHaveLength(0);
  });

  it("leaves no mark when a failure after the insert rolls the unit back", async () => {
    const marks = createMemoryChangeMarks();
    const { ports } = testPorts({
      changeMarks: marks,
      outbox: {
        stage: async () => {
          throw new Error("outbox unavailable");
        },
      },
    });
    const cap = new Registry().define(descriptor());
    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toThrow(/outbox unavailable/);
    expect(marks.marks).toHaveLength(0);
  });

  it("marks once per invocation, not once per row a handler touched", async () => {
    const marks = createMemoryChangeMarks();
    const { ports } = testPorts({ changeMarks: marks });
    const cap = new Registry().define(
      descriptor({
        output: z.object({ ids: z.array(z.string()) }),
        handler: async () => ({ ids: ["a", "b", "c"] }),
      }),
    );
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(marks.marks).toHaveLength(1);
  });

  it("marks its own type and each type it touches, and a change read watching a touched type sees the write", async () => {
    // Bug caught: a write that also updates another type's rows leaves that type's open lists stale.
    const marks = createMemoryChangeMarks();
    const { ports } = testPorts({ changeMarks: marks });
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    registry.define({ ...writeCapability("create_firm", "crm.firm", "crm:firm.create"), touches: ["crm.contact"] });
    const changes = defineListChanges({ watch: WATCH, changes: marks, registry });
    const invoke = createInvoker(ports, { registry });
    const reader = testContext({ scopes: ["crm:contact.read"] });
    const first = await invoke(changes, { types: ["crm.contact"] }, reader, meta);

    await invoke(registry.get("create_firm")!, { name: "N" }, testContext({ scopes: ["crm:firm.create"] }), meta);
    expect(marks.marks.map((mark) => mark.resource_type).sort()).toEqual(["crm.contact", "crm.firm"]);
    const next = await invoke(changes, { cursor: first.cursor, types: ["crm.contact"] }, reader, meta);
    expect(next.changed).toEqual(["crm.contact"]);
  });

  it("leaves no mark of any touched type when the write rolls back", async () => {
    // Bug caught: a touched type's mark written outside the write's unit survives its rollback.
    const marks = createMemoryChangeMarks();
    const { ports } = testPorts({
      changeMarks: marks,
      outbox: {
        stage: async () => {
          throw new Error("outbox unavailable");
        },
      },
    });
    const cap = new Registry().define(descriptor({ touches: ["crm.contact"] }));
    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toThrow(/outbox unavailable/);
    expect(marks.marks).toHaveLength(0);
  });

  it("refuses at define time a touches entry that is no resource type of its own domain, a repeat, or on a read", () => {
    // Bug caught: a malformed or foreign touched type reaches the marks table, where no reader ever watches it.
    const refused = (fields: Record<string, unknown>) => () => new Registry().define(descriptor(fields as never));
    expect(refused({ touches: [] })).toThrow(/touches is empty/);
    expect(refused({ touches: ["Contact"] })).toThrow(/touches names "Contact", which is not <domain>\.<resource>/);
    expect(refused({ touches: ["billing.invoice"] })).toThrow(/touches names "billing.invoice", outside its own domain "crm"/);
    expect(refused({ touches: ["crm.firm"] })).toThrow(/touches names "crm.firm", its own resource_type/);
    expect(refused({ touches: ["crm.contact", "crm.contact"] })).toThrow(/touches names "crm.contact" twice/);
    expect(refused({ touches: [`crm.${"a".repeat(200)}`] })).toThrow(/over the audit log's/);
    expect(refused({ touches: "crm.contact" })).toThrow(/touches is a list/);
    expect(() =>
      new Registry().define({ ...listCapability("list_firms", "crm.firm", "crm:firm.read"), touches: ["crm.contact"] } as never),
    ).toThrow(/touches is declared on a write/);
  });

  it("serializes the touched types sorted, and no touches field where none is declared", () => {
    const registry = new Registry();
    registry.define(descriptor({ touches: ["crm.note", "crm.contact"] }));
    registry.define(descriptor({ name: "import_firm", audit_action: "crm.import_firm", rest: { method: "POST", path: "/v1/firm-imports", success: 201 } }));
    const rows = registry.serialize();
    expect(rows.find((row) => row.name === "create_firm")?.touches).toEqual(["crm.contact", "crm.note"]);
    expect(Object.hasOwn(rows.find((row) => row.name === "import_firm")!, "touches")).toBe(false);
  });

  it("refuses a write when the app defines a change read and no store is wired", async () => {
    const registry = new Registry();
    registry.define(listCapability("list_firms", "crm.firm", "crm:firm.read"));
    registry.define(listCapability("list_contacts", "crm.contact", "crm:contact.read"));
    registry.define(writeCapability("create_firm", "crm.firm", "crm:firm.create"));
    defineListChanges({ watch: WATCH, changes: createMemoryChangeMarks(), registry });
    const { ports } = testPorts({ changeMarks: undefined });

    // The composition root refuses at boot…
    expect(() => createInvoker(ports, { registry })).toThrow(/needs a change-mark store/);
    // …and the call path refuses even where the registry was not handed to it.
    const invoke = createInvoker(ports);
    await expect(
      invoke(registry.all().find((cap) => cap.name === "create_firm")!, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/no change-mark store is wired/);
  });
});

describe("the watched context", () => {
  it("admits a caller holding any watched scope, whichever type it asks for", async () => {
    const { registry, marks } = watching();
    const { ports } = testPorts({ changeMarks: marks });
    const invoke = createInvoker(ports, { registry });
    const answer = await invoke(
      registry.all().find((cap) => cap.name === "list_changes")!,
      { types: ["crm.contact"] },
      testContext({ scopes: ["crm:firm.read"] }),
      meta,
    );
    expect(answer).toEqual({ cursor: expect.any(String), changed: [] });
  });
});
