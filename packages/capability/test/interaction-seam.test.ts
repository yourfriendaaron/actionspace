/**
 * The interaction seam (`MCP-34`, `MCP-35`, `DSN-30`): the A2UI 1.0 subset
 * is never wider than the 1.0 schemas, the catalog refuses what is not in it,
 * and the interaction tools' inputs refuse what the model must not send.
 * The A2UI project's own renderer-message cases run as fixtures
 * (`fixtures/a2ui`, Apache-2.0, NOTICE beside them).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  A2uiActionMessage,
  AskChoiceInput,
  AskDateInput,
  AskFieldsInput,
  BASE_CATALOG,
  BASE_COMPONENTS,
  CatalogDefinitionError,
  INTERACTION_CATALOG_ID,
  createCatalog,
  defineCatalogComponent,
  prop,
} from "../src/index.js";
import * as entry from "../src/interaction/catalog.js";

/** Whether the base catalog admits the messages: the one reader the server and the renderer share. */
const admits = (message: unknown, catalog = BASE_CATALOG) => "surface" in catalog.read([message]);

interface Case {
  description: string;
  valid: boolean;
  data: Record<string, unknown>;
}
const cases = (JSON.parse(readFileSync(new URL("./fixtures/a2ui/renderer_messages.json", import.meta.url), "utf8")) as { tests: Case[] }).tests;

const SURFACE = "isf_0123456789abcdef0123456789abcdef";
const OUTSIDE_SUBSET = ["userMessage", "metadata"];

describe("the action message against the A2UI 1.0 cases", () => {
  it("found the cases, so the comparison is not vacuous", () => {
    expect(cases.filter((c) => "action" in c.data).length).toBeGreaterThan(2);
  });

  for (const c of cases) {
    it(`never accepts what 1.0 refuses: ${c.description}`, () => {
      if (!c.valid) expect(A2uiActionMessage.safeParse(c.data).success).toBe(false);
    });
  }

  for (const c of cases.filter((each) => each.valid && "action" in each.data)) {
    it(`accepts a 1.0 action inside the subset: ${c.description}`, () => {
      const action = { ...(c.data["action"] as Record<string, unknown>), surfaceId: SURFACE };
      const outside = OUTSIDE_SUBSET.some((field) => field in action);
      expect(A2uiActionMessage.safeParse({ ...c.data, action }).success).toBe(!outside);
    });
  }

  it("refuses an action name outside the closed set, and a surface id it never issued the shape of", () => {
    const base = { version: "1.0", action: { name: "submit", surfaceId: SURFACE, sourceComponentId: "submit", timestamp: "2026-11-22T10:00:00Z", context: {} } };
    expect(A2uiActionMessage.safeParse(base).success).toBe(true);
    expect(A2uiActionMessage.safeParse({ ...base, action: { ...base.action, name: "openUrl" } }).success).toBe(false);
    expect(A2uiActionMessage.safeParse({ ...base, action: { ...base.action, surfaceId: "main" } }).success).toBe(false);
  });
});

const surface = (components: unknown[]) => ({
  version: "1.0",
  createSurface: { surfaceId: SURFACE, catalogId: INTERACTION_CATALOG_ID, components, dataModel: { answer: {} } },
});

describe("the catalog is closed", () => {
  it("parses a catalog component", () => {
    expect(admits(surface([{ id: "root", component: "Text", text: "Which one?" }]))).toBe(true);
  });

  it.each([
    ["an unknown component", { id: "root", component: "Image", url: "https://evil.example/x.png" }],
    ["an unknown prop", { id: "root", component: "Text", text: "Hi", href: "javascript:alert(1)" }],
    ["a function call where text goes", { id: "root", component: "Text", text: { "@call": "openUrl", args: { url: "javascript:alert(1)" } } }],
    ["a binding outside the answer", { id: "root", component: "Toggle", label: "On", value: { "@path": "/secrets/token" } }],
    ["a button that runs a function", { id: "root", component: "Button", label: "Go", kind: "primary", action: { functionCall: { "@call": "openUrl" } } }],
    ["the reserved Surface component", { id: "root", component: "Surface", child: "root" }],
  ])("refuses %s", (_name, component) => {
    expect(admits(surface([component]))).toBe(false);
  });

  it("refuses another catalog and the 1.0 messages outside the subset", () => {
    const other = { ...surface([{ id: "root", component: "Text", text: "Hi" }]) };
    expect(admits({ ...other, createSurface: { ...other.createSurface, catalogId: "https://a2ui.org/basic" } })).toBe(false);
    expect(admits({ version: "1.0", callRendererFunction: { functionCallId: "x", callFunction: { "@call": "openUrl", catalogId: "c" } } })).toBe(false);
    expect(admits({ version: "1.0", createSurface: { ...other.createSurface, sendDataModel: true } })).toBe(false);
  });

  it("applies an update and a delete to the surface it created, and refuses an update before the create", () => {
    const created = surface([{ id: "root", component: "Text", text: "Which one?" }]);
    const update = { version: "1.0", updateComponents: { surfaceId: SURFACE, components: [{ id: "root", component: "Text", text: "Which account?" }] } };
    const updated = BASE_CATALOG.read([created, update]);
    expect("surface" in updated && updated.surface?.nodes.get("root")).toMatchObject({ props: { text: "Which account?" } });
    expect(BASE_CATALOG.read([created, update, { version: "1.0", deleteSurface: { surfaceId: SURFACE } }])).toEqual({ surface: null });
    expect(BASE_CATALOG.read([update, created])).toMatchObject({ refusal: { code: "wrong_surface" } });
    expect(BASE_CATALOG.read([created, { ...update, updateComponents: { ...update.updateComponents, components: [{ id: "root", component: "Image" }] } }]))
      .toMatchObject({ refusal: {} });
  });
});

describe("the interaction tools' inputs", () => {
  it("takes a question and record ids", () => {
    expect(AskChoiceInput.parse({ question: "Which one?", options: ["m1", "m2"] })).toEqual({ question: "Which one?", options: ["m1", "m2"], multiple: false });
  });

  it("refuses one option, a repeated option, a long question and a control character", () => {
    expect(AskChoiceInput.safeParse({ question: "Which?", options: ["m1"] }).success).toBe(false);
    expect(AskChoiceInput.safeParse({ question: "Which?", options: ["m1", "m1"] }).success).toBe(false);
    expect(AskChoiceInput.safeParse({ question: "x".repeat(201), options: ["m1", "m2"] }).success).toBe(false);
    expect(AskChoiceInput.safeParse({ question: "Which\u0007?", options: ["m1", "m2"] }).success).toBe(false);
  });

  it("refuses a markup field the model might add", () => {
    expect(AskChoiceInput.safeParse({ question: "Which?", options: ["m1", "m2"], a2ui: "<a2ui-json>{}</a2ui-json>" }).success).toBe(false);
  });

  it("refuses bounds out of order, a select without options and a text field with them", () => {
    expect(AskDateInput.safeParse({ question: "When?", earliest: "2026-12-02", latest: "2026-12-01" }).success).toBe(false);
    expect(AskFieldsInput.safeParse({ question: "Details?", fields: [{ key: "who", label: "Who", kind: "select" }] }).success).toBe(false);
    expect(AskFieldsInput.safeParse({ question: "Details?", fields: [{ key: "note", label: "Note", kind: "text", options: ["a", "b"] }] }).success).toBe(false);
    expect(AskFieldsInput.safeParse({ question: "Details?", fields: [{ key: "a", label: "A", kind: "text" }, { key: "a", label: "B", kind: "number" }] }).success).toBe(false);
  });

});

describe("an adopter's component meets the safe value types (DSN-30)", () => {
  const ok = { title: prop.text(120) };

  it("defines a component from prop types alone", () => {
    expect(defineCatalogComponent({ name: "InvoiceSummary", props: { ...ok, link: prop.optional(prop.href()) } }).name).toBe("InvoiceSummary");
  });

  it.each([
    ["a free string where a link goes", { href: prop.text(200) }],
    ["a free string named for an image", { logoSrc: prop.text(200) }],
    ["a free string named url", { url: prop.text(200) }],
    ["a bare zod schema", { title: { parse: (value: unknown) => value } }],
    ["a forged prop type", { link: { kind: "href", required: true, read: (value: unknown) => value } }],
    ["a frozen forged prop type", { link: Object.freeze({ kind: "href", required: true, read: (value: unknown) => value }) }],
    ["a copy of a real prop type", { link: Object.freeze({ ...prop.text(200), kind: "href" }) }],
    // eslint-disable-next-line actionspace/no-unsanitized-html -- a prop name the catalog must refuse, never rendered
    ["raw HTML", { dangerouslySetInnerHTML: prop.text(200) }],
    ["an event handler", { onClick: prop.text(20) }],
    ["a style", { style: prop.text(20) }],
  ])("refuses %s", (_name, props) => {
    expect(() => defineCatalogComponent({ name: "InvoiceSummary", props: props as never })).toThrow(CatalogDefinitionError);
  });

  it("offers no HTML, markdown, style or free URL type", () => {
    expect(Object.keys(prop).sort()).toEqual(["action", "binding", "boolean", "child", "children", "date", "enum", "href", "image", "int", "lines", "number", "optional", "options", "pairs", "text"]);
  });

  it("admits a link to its own origin or a listed host, and nothing else", () => {
    const card = defineCatalogComponent({ name: "InvoiceSummary", props: { ...ok, link: prop.href() } });
    const catalog = createCatalog({ id: "invoices:interactions/1", components: [...BASE_COMPONENTS, card], hosts: ["files.invoices.example"] });
    const at = (link: string) => admits({ version: "1.0", createSurface: { surfaceId: SURFACE, catalogId: "invoices:interactions/1", components: [{ id: "root", component: "InvoiceSummary", title: "INV-7", link }], dataModel: { answer: {} } } }, catalog);
    expect(at("/invoices/7")).toBe(true);
    expect(at("https://files.invoices.example/7.pdf")).toBe(true);
    for (const link of ["javascript:alert(1)", "//evil.example/x", "https://evil.example/7.pdf", "http://files.invoices.example/7.pdf", "https://user@files.invoices.example/", "data:text/html,x", "/a b", "/\\evil.example"]) {
      expect(at(link), link).toBe(false);
    }
  });

  it("refuses a component of another catalog, and two of one name", () => {
    const card = defineCatalogComponent({ name: "InvoiceSummary", props: ok });
    expect(admits({ version: "1.0", createSurface: { surfaceId: SURFACE, catalogId: INTERACTION_CATALOG_ID, components: [{ id: "root", component: "InvoiceSummary", title: "INV-7" }], dataModel: { answer: {} } } })).toBe(false);
    expect(() => createCatalog({ id: "invoices:interactions/1", components: [card, card] })).toThrow(CatalogDefinitionError);
  });

  it("imports nothing, so a browser bundle takes the reader the server uses", () => {
    expect(Object.keys(entry)).toContain("createCatalog");
    expect(readFileSync(new URL("../src/interaction/catalog.ts", import.meta.url), "utf8")).not.toMatch(/^\s*(import|export .* from)\b/m);
  });
});
