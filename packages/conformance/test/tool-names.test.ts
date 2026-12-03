import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { expectCites } from "./corpus.js";
import { checkToolNames, toolNameFindings, toolPrefixOf } from "../src/tool-names.js";
import { mcpToolName } from "../../capability/src/surfaces/mcp.js";

const snapshot = JSON.parse(readFileSync(new URL("./capability-snapshot.json", import.meta.url), "utf8"));

const cap = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  title: "A title",
  summary: `Does ${name}.`,
  required_scope: "desk:read",
  surfaces: ["mcp"],
  ...over,
});
const check = (summary: string, others: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) =>
  checkToolNames([cap("read_room", { summary, ...over }), ...others]);

describe("the committed fixture passes", () => {
  it("passes", () => {
    const v = checkToolNames(snapshot);
    expect(v.ok, v.report).toBe(true);
  });
});

describe("MCP-25 checkToolNames", () => {
  it("flags a registered tool the caller is not offered, citing the rule", () => {
    const v = check("Then call close_room.", [cap("close_room", { surfaces: [], required_scope: "desk:read" })]);
    expect(v.findings.map((f) => [f.capability, f.field, f.name])).toEqual([["read_room", "summary", "close_room"]]);
    expectCites(v.report, "report");
  });
  it("passes a same-scope mcp tool", () => {
    expect(check("Then call close_room.", [cap("close_room")]).ok).toBe(true);
  });
  it("passes a tool of another scope when no scope sets are declared", () => {
    expect(check("Then call close_room.", [cap("close_room", { required_scope: "desk:write" })]).ok).toBe(true);
  });
  it("flags a tool a declared scope set offering the caller leaves out", () => {
    const caps = [cap("read_room", { summary: "Then call close_room." }), cap("close_room", { required_scope: "desk:write" })];
    const v = checkToolNames(caps, { scopeSets: [["desk:read"], ["desk:read", "desk:write"]] });
    expect(v.findings.map((f) => f.name)).toEqual(["close_room"]);
    expect(checkToolNames(caps, { scopeSets: [["desk:read", "desk:write"]] }).ok).toBe(true);
  });
  it("flags a ui-only tool", () => {
    const v = check("Then call close_room.", [cap("close_room", { surfaces: ["ui"] })]);
    expect(v.findings.map((f) => f.name)).toEqual(["close_room"]);
  });
  it("flags name patterns", () => {
    const v = check("Use withdraw_*, read_pending_* or <x>_placeholder, never *_cancellation.", []);
    expect(v.findings.map((f) => f.name)).toEqual(["*_cancellation", "<x>_placeholder", "read_pending_*", "withdraw_*"]);
  });
  it("flags a prefixed name", () => {
    const v = checkToolNames([cap("read_room", { summary: "Then call desk_close_room." }), cap("close_room", { surfaces: [] })], { prefix: "desk_" });
    expect(v.findings.map((f) => f.name)).toEqual(["desk_close_room"]);
  });
  it("prefixes a hyphenated app's tools in MCP-02's shape, as capability's mcpToolName names them", () => {
    for (const app of ["desk", "lab-desk", "a-b-c"]) expect(`${toolPrefixOf(app)}close_room`).toBe(mcpToolName(app, "close_room"));
    const v = checkToolNames([cap("read_room", { summary: "Then call lab_desk_close_room." }), cap("close_room", { surfaces: [] })], { prefix: toolPrefixOf("lab-desk") });
    expect(v.findings.map((f) => f.name)).toEqual(["lab_desk_close_room"]);
  });
  it("flags a schema description with its path", () => {
    const v = check("Reads a room.", [cap("close_room", { surfaces: ["ui"] })], {
      input: { type: "object", properties: { note: { type: "string", description: "Same as close_room." } } },
      output: { type: "array", items: { anyOf: [{ description: "see close_room" }] } },
    });
    expect(v.findings.map((f) => [f.field, f.name])).toEqual([
      ["input.properties.note.description", "close_room"],
      ["output.items.anyOf[0].description", "close_room"],
    ]);
  });
  it("passes a capability naming itself, and never matches a title", () => {
    expect(check("Run read_room again.", [cap("close_room", { surfaces: [] })], { title: "close_room" }).ok).toBe(true);
  });
  it("does not read a name inside a longer word", () => {
    expect(check("Closes the close_room_now flow.", [cap("close_room", { surfaces: [] })]).ok).toBe(true);
  });
});

describe("MCP-25 toolNameFindings", () => {
  it("returns the offending names deduplicated and sorted", () => {
    const text = "withdraw_* then b_tool, a_tool, b_tool; read_placeholder";
    expect(toolNameFindings({ text, offered: [], registered: ["a_tool", "b_tool"] })).toEqual(["a_tool", "b_tool", "read_placeholder", "withdraw_*"]);
  });
  it("lets an offered name through", () => {
    expect(toolNameFindings({ text: "call a_tool", offered: ["a_tool"], registered: ["a_tool"] })).toEqual([]);
  });
});
