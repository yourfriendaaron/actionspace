import { describe, expect, it } from "vitest";
import { expectCites } from "./corpus.js";
import { checkVisibilityOption } from "../src/visibility-option.js";

const form = { resource: "deal_room", relation: ["owner"], id: "deal_room_id" };
const optOut = { none: true, reason: "r", reattest_by: "2027-01-01" };
const row = (name: string, visibility: unknown) => ({ name, visibility });

describe("checkVisibilityOption", () => {
  it("fails a resource type the option omits, citing CAP-19", () => {
    for (const registered of [undefined, ["error", { resources: [] }], ["error", { resources: ["other"] }]]) {
      const v = checkVisibilityOption({ snapshot: [row("a", form)], registered });
      expect(v.ok).toBe(false);
      expect(v.findings[0]?.kind).toBe("unregistered_resource");
      expectCites(v.report, "report");
    }
  });
  it("fails a null row once any row declares, citing CAP-19", () => {
    const v = checkVisibilityOption({
      snapshot: [row("a", form), row("b", null), row("c", optOut)],
      registered: ["deal_room"],
    });
    expect(v.findings.map((f) => f.capability)).toEqual(["b"]);
    expectCites(v.report, "report");
  });
  it("reads the change read's watched read scopes as its answer, and no other null row's (CAP-29)", () => {
    const changeRead = { name: "list_changes", visibility: null, watch: { types: [{ resource_type: "desk.deal_room", read_scope: "desk:read" }] } };
    expect(checkVisibilityOption({ snapshot: [row("a", form), changeRead], registered: ["deal_room"] }).ok).toBe(true);
    const v = checkVisibilityOption({ snapshot: [row("a", form), { ...changeRead, watch: null }, row("b", null)], registered: ["deal_room"] });
    expect(v.findings.map((f) => [f.kind, f.capability])).toEqual([
      ["visibility_absent", "list_changes"],
      ["visibility_absent", "b"],
    ]);
    expectCites(v.report, "report");
  });
  it("reads the search's per-type read scopes and visibility as its answer, and no other null row's (CAP-20)", () => {
    const search = {
      name: "search_records",
      visibility: null,
      search: { resource_types: [{ resource_type: "desk.deal_room", read_scope: "desk:read", visibility: { resource: "deal_room" } }] },
    };
    expect(checkVisibilityOption({ snapshot: [row("a", form), search], registered: ["deal_room"] }).ok).toBe(true);
    const v = checkVisibilityOption({ snapshot: [row("a", form), { ...search, search: null }, row("b", null)], registered: ["deal_room"] });
    expect(v.findings.map((f) => [f.kind, f.capability])).toEqual([
      ["visibility_absent", "search_records"],
      ["visibility_absent", "b"],
    ]);
    expectCites(v.report, "report");
  });
  it("reads the upload tool's binding to its issuer as its answer, and no other null row's (SEC-29a)", () => {
    const upload = { name: "upload_attachment", visibility: null, file_intake: "upload_ticket" };
    expect(checkVisibilityOption({ snapshot: [row("a", form), upload], registered: ["deal_room"] }).ok).toBe(true);
    const v = checkVisibilityOption({ snapshot: [row("a", form), { ...upload, file_intake: null }], registered: ["deal_room"] });
    expect(v.findings.map((f) => [f.kind, f.capability])).toEqual([["visibility_absent", "upload_attachment"]]);
  });
  it("passes when nothing declares and the option is empty (SEC-11)", () => {
    expect(checkVisibilityOption({ snapshot: [row("a", null)], registered: undefined }).ok).toBe(true);
  });
  it("passes a registered resource, bare or resolved, and treats off as empty", () => {
    const snapshot = [row("a", form), row("c", optOut)];
    expect(checkVisibilityOption({ snapshot, registered: ["deal_room"] }).ok).toBe(true);
    expect(checkVisibilityOption({ snapshot, registered: ["error", { resources: ["deal_room"] }] }).ok).toBe(true);
    expect(checkVisibilityOption({ snapshot, registered: ["off", { resources: ["deal_room"] }] }).ok).toBe(false);
  });
  it("reads the owner form's resource type as the resource the option registers", () => {
    const owned = { name: "get_note", resource_type: "notes.note", visibility: { owner: "owner_sub" } };
    expect(checkVisibilityOption({ snapshot: [owned], registered: ["note"] }).ok).toBe(true);
    const v = checkVisibilityOption({ snapshot: [owned, row("b", null)], registered: [] });
    expect(v.findings.map((f) => [f.kind, f.resource ?? f.capability])).toEqual([
      ["unregistered_resource", "note"],
      ["visibility_absent", "b"],
    ]);
  });
  it("fails an unparseable snapshot", () => {
    expect(checkVisibilityOption({ snapshot: "{", registered: [] }).ok).toBe(false);
  });
  it("fails an empty object, which is no serialized registry", () => {
    const v = checkVisibilityOption({ snapshot: {}, registered: [] });
    expect(v.ok).toBe(false);
    expect(v.findings[0]?.message).toContain("not a serialized registry");
  });
});
