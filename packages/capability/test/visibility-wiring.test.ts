/**
 * A declared visibility form needs its wiring (`AUTHZ-10`, `DATA-21`): each
 * form is refused when its collaborator is absent or no transaction can carry
 * `SET LOCAL`, since skipping the identity setting is fail-open.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, listInput, listOutput } from "../src/index.js";
import type { VisibilitySession } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

/** Stands for anything a credential carries: it must reach no line (`OBS-10`). */
const CANARY = "canary-7c1e-credential";
const ROOM_ID = "0199a5c8-1c2f-7a3b-9d4e-5f6071829300";

const room = (o: Parameters<typeof descriptor>[0] = {}) =>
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
    ...o,
  });

const noteRoom = () =>
  room({ input: z.strictObject({ deal_room_id: z.uuid(), note: z.string().max(200) }) });

const listCap = (o: Parameters<typeof descriptor>[0] = {}) =>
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
    handler: async () => ({ items: [], page: 1, page_size: 10, total_items: 0 }),
    ...o,
  });

const relations = { isRelated: async () => true };

/** A session that records its calls, so "was it begun" is observable. */
function session() {
  const began: unknown[] = [];
  const visibilitySession: VisibilitySession = {
    begin: async (args) => {
      began.push(args);
    },
  };
  return { visibilitySession, began };
}

describe("AUTHZ-10, a declared visibility form is refused when unwired", () => {
  it.each([
    ["single-resource", () => ({ cap: noteRoom(), input: { deal_room_id: ROOM_ID, note: CANARY } })],
    ["list", () => ({ cap: listCap({ input: listInput({ filters: { q: z.string().max(200).optional() } }) }), input: { q: CANARY } })],
  ])("refuses the %s form with no visibility session", async (_form, form) => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ relations, logger: log });
    const { cap, input } = form();
    await expect(createInvoker(ports)(cap, input, testContext(), meta)).rejects.toMatchObject({ code: "internal_error", status: 500 });

    log.expectEvent("visibility_declared_without_visibility_session");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("refuses both forms when there is no unit to carry SET LOCAL (DATA-21)", async () => {
    const singleLog = captureLogger();
    const single = testPorts({ relations, visibilitySession: session().visibilitySession, handles: undefined, logger: singleLog });
    await expect(
      createInvoker(single.ports)(noteRoom(), { deal_room_id: ROOM_ID, note: CANARY }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error" });
    singleLog.expectEvent("visibility_declared_without_unit");
    expect(JSON.stringify(singleLog.lines)).not.toContain(CANARY);

    const listLog = captureLogger();
    const list = testPorts({ relations, visibilitySession: session().visibilitySession, handles: undefined, logger: listLog });
    await expect(
      createInvoker(list.ports)(listCap({ input: listInput({ filters: { q: z.string().max(200).optional() } }) }), { q: CANARY }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error" });
    listLog.expectEvent("visibility_declared_without_unit");
    expect(JSON.stringify(listLog.lines)).not.toContain(CANARY);
  });

  it("does not refuse an explicit opt-out that carries its reason", async () => {
    const { ports } = testPorts();
    const out = await createInvoker(ports)(
      room({
        visibility: { none: true, reason: "the room index is visible to signed-in users", reattest_by: "2027-01-01" },
      }),
      { deal_room_id: ROOM_ID },
      testContext(),
      meta,
    );
    expect(out).toEqual({ id: ROOM_ID });
  });

  it("begins the session and the unit when both are wired", async () => {
    const { visibilitySession, began } = session();
    const { ports } = testPorts({ relations, visibilitySession });
    await createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, testContext(), meta);
    expect(began).toHaveLength(1);
  });
});
