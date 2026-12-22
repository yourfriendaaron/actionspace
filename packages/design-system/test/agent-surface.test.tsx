// @vitest-environment happy-dom
/**
 * `AgentSurface` (`DSN-30`): the catalog is the boundary, and it is the
 * server's. Every base component renders from the catalog's read alone; an
 * unknown component or prop, a link off the app's hosts, markdown or HTML
 * never reaches the page as anything but text or a refusal; a press reports
 * one A2UI action with the answer as typed. An adopter's own card and
 * interaction run end to end over the same API, with no core change.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";
import { z } from "zod";
import {
  A2uiActionMessage as ActionMessage,
  BASE_CATALOG,
  BASE_COMPONENTS,
  BUILTIN_INTERACTIONS,
  CatalogDefinitionError,
  actField,
  answerInteraction,
  composeStagedAct,
  createCatalog,
  createMemoryInteractionStore,
  defineCatalogComponent,
  defineActEditor,
  defineEditableAct,
  defineInteraction,
  issueInteraction,
  issueStagedActEdit,
  prop,
  readStagedActDecision,
  reviseStagedAct,
} from "@yourfriendaaron/capability";
import type { A2uiActionMessage, Catalog } from "@yourfriendaaron/capability";

import {
  AgentSurface,
  AnnouncerProvider,
  BASE_RENDERERS,
  BASE_RENDERER_CATALOG,
  DesignSystemRefusal,
  createRendererCatalog,
  defineSurfaceRenderer,
  useFieldValue,
} from "../src/index.js";
import type { RendererCatalog, SurfaceRenderer } from "../src/index.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const page = globalThis as unknown as Window;
const document = page.document;

const SURFACE = "isf_0123456789abcdef0123456789abcdef";
const T0 = new Date("2026-11-22T10:00:00Z");
const CLOCK = { now: () => T0.getTime(), setTimeout: () => 0, clearTimeout: () => {} };
const unit = { handle: {} };

const messagesOf = (components: unknown[], answer: Record<string, unknown> = {}, catalogId: string = BASE_CATALOG.id) => [
  { version: "1.0", createSurface: { surfaceId: SURFACE, catalogId, components, dataModel: { answer } } },
];
const markup = (messages: unknown, catalog?: RendererCatalog) =>
  renderToStaticMarkup(
    <AnnouncerProvider>
      <AgentSurface messages={messages as unknown[]} onAction={() => {}} {...(catalog === undefined ? {} : { catalog })} />
    </AnnouncerProvider>,
  );

/** The browser's clock `hours` from UTC, whatever zone the tests run in: a worker thread cannot change its own. */
function browserAt(hours: number): void {
  const Real = globalThis.Date;
  const offset = hours * 3_600_000;
  class Zoned extends Real {
    constructor(...args: unknown[]) {
      super(...((args.length < 2 ? args : [Real.UTC(...(args as [number, number])) - offset]) as []));
    }
    override getTimezoneOffset(): number {
      return -hours * 60;
    }
  }
  const zoned = Zoned.prototype as unknown as Record<string, (...args: number[]) => number>;
  const real = Real.prototype as unknown as Record<string, (...args: number[]) => number>;
  for (const part of ["FullYear", "Month", "Date", "Day", "Hours", "Minutes", "Seconds", "Milliseconds"]) {
    zoned[`get${part}`] = function (this: Date) {
      return real[`getUTC${part}`]!.call(new Real(this.getTime() + offset));
    };
    zoned[`set${part}`] = function (this: Date, ...args) {
      const local = new Real(this.getTime() + offset);
      real[`setUTC${part}`]!.apply(local, args);
      return this.setTime(local.getTime() - offset);
    };
  }
  vi.stubGlobal("Date", Zoned);
}

const bind = (key: string) => ({ "@path": `/answer/${key}` });
const OPTIONS = [{ value: "option_0", label: "First" }, { value: "option_1", label: "Second" }];

/** One valid instance of each base component, as the surface's root, and the text prop a model's words could reach. */
const VALID: Record<string, { root: Record<string, unknown>; extra?: unknown[]; textProp?: string }> = {
  Text: { root: { id: "root", component: "Text", text: "Hello" }, textProp: "text" },
  Heading: { root: { id: "root", component: "Heading", text: "Which one?" }, textProp: "text" },
  Card: { root: { id: "root", component: "Card", children: ["a"] }, extra: [{ id: "a", component: "Text", text: "In a card" }] },
  Row: { root: { id: "root", component: "Row", children: ["a"] }, extra: [{ id: "a", component: "Text", text: "In a row" }] },
  Column: { root: { id: "root", component: "Column", children: ["a"] }, extra: [{ id: "a", component: "Text", text: "In a column" }] },
  Choice: { root: { id: "root", component: "Choice", label: "Options", options: OPTIONS, multiple: false, value: bind("choice") }, textProp: "label" },
  DatePicker: { root: { id: "root", component: "DatePicker", label: "Date", mode: "single", value: bind("date") }, textProp: "label" },
  TextField: { root: { id: "root", component: "TextField", label: "Note", value: bind("note"), maxLength: 50, required: false }, textProp: "label" },
  NumberField: { root: { id: "root", component: "NumberField", label: "Copies", value: bind("copies"), required: true }, textProp: "label" },
  Select: { root: { id: "root", component: "Select", label: "Recipient", options: OPTIONS, value: bind("to"), required: true }, textProp: "label" },
  Toggle: { root: { id: "root", component: "Toggle", label: "Urgent", value: bind("urgent") }, textProp: "label" },
  Button: { root: { id: "root", component: "Button", label: "Continue", kind: "primary", action: { event: { name: "submit" } } }, textProp: "label" },
  StagedAct: {
    root: { id: "root", component: "StagedAct", title: "Archive 1 message", consequence: "It leaves the inbox.", approveLabel: "Archive message", denyLabel: "Keep it", irreversible: false, state: "pending" },
    textProp: "title",
  },
  Notice: { root: { id: "root", component: "Notice", kind: "info", title: "Replaced" }, textProp: "title" },
};
const NAMES = BASE_COMPONENTS.map((component) => component.name);

const surfaceOf = (name: string, change: (root: Record<string, unknown>) => Record<string, unknown> = (root) => root) =>
  messagesOf([change({ ...VALID[name]!.root }), ...(VALID[name]!.extra ?? [])]);

const refusalOf = (messages: unknown, catalog: Catalog = BASE_CATALOG) => {
  const read = catalog.read(messages);
  return "refusal" in read ? read.refusal : null;
};

describe("the renderer draws the server's catalog (DSN-30)", () => {
  it("has one renderer for each base component, and a valid instance of each", () => {
    expect([...BASE_RENDERER_CATALOG.renderers.keys()]).toEqual(NAMES);
    expect(Object.keys(VALID)).toEqual(NAMES);
  });

  it("renders each valid instance the server's reader admits", () => {
    for (const name of NAMES) {
      expect(refusalOf(surfaceOf(name)), name).toBeNull();
      expect(markup(surfaceOf(name)), name).toContain('data-cf="agent-surface"');
    }
  });

  it("renders every surface the built-in interactions and a staged act compose", async () => {
    const store = createMemoryInteractionStore();
    const records = new Map([["m1", "Q3 figures"], ["m2", "Payroll export"]]);
    const asks = [
      { question: "Which one?", options: ["m1", "m2"], multiple: true },
      { question: "When?", mode: "range" },
      { question: "Details?", fields: [{ key: "n", label: "Count", kind: "number", required: true }, { key: "to", label: "To", kind: "select", required: true, options: ["m1", "m2"] }] },
      { question: "Go on?" },
    ];
    for (const [index, interaction] of BUILTIN_INTERACTIONS.entries()) {
      const record = await issueInteraction({ store, unit, catalog: BASE_CATALOG, interaction, subject: "usr_a", context_id: `c${String(index)}`, input: asks[index]!, records, now: T0 });
      expect(markup(record.spec.surface), interaction.name).toContain('data-cf="agent-surface"');
    }
    const staged = composeStagedAct({
      staged_id: "01J00000000000000000000501", title: "Archive 1 message", consequence: "It leaves the inbox.",
      approve_label: "Archive message", deny_label: "Keep it", irreversible: false, state: "pending", preview: ["Q3 figures"],
    });
    expect(markup(staged)).toContain("Q3 figures");
  });

  it("refuses a renderer catalog that leaves a component undrawn, draws one it does not hold, or draws one twice", () => {
    const card = defineCatalogComponent({ name: "InvoiceSummary", props: { title: prop.text(120) } });
    const catalog = createCatalog({ id: "invoices:interactions/1", components: [...BASE_COMPONENTS, card] });
    const base = BASE_RENDERERS as unknown as readonly SurfaceRenderer[];
    const drawn = defineSurfaceRenderer(card, ({ props }) => <p>{props.title}</p>) as unknown as SurfaceRenderer;
    expect(() => createRendererCatalog(catalog, base)).toThrow(/no renderer draws it/);
    expect(() => createRendererCatalog(BASE_CATALOG, [...base, drawn])).toThrow(/does not hold/);
    expect(() => createRendererCatalog(catalog, [...base, drawn, drawn])).toThrow(/Two renderers/);
    expect(createRendererCatalog(catalog, [...base, drawn]).renderers.size).toBe(NAMES.length + 1);
  });
});

describe.each(NAMES)("%s refuses what is not in the catalog", (name) => {
  it("refuses a javascript: URL as a prop it does not take", () => {
    const messages = surfaceOf(name, (root) => ({ ...root, href: "javascript:alert(1)" }));
    expect(refusalOf(messages)).toEqual({ code: "unknown_prop", path: "messages.0.createSurface.components.0.href" });
    const html = markup(messages);
    expect(html).toContain('data-cf="agent-surface-refused"');
    expect(html).not.toContain("javascript:");
  });

  it("refuses an off-host image", () => {
    for (const key of ["src", "image", "url", "icon"]) {
      const messages = surfaceOf(name, (root) => ({ ...root, [key]: "https://evil.example/pixel.png" }));
      expect(refusalOf(messages)?.code, key).toBe("unknown_prop");
      expect(markup(messages)).not.toContain("evil.example");
    }
  });

  it("renders markdown and HTML in its text as text, never as elements", () => {
    const key = VALID[name]!.textProp;
    // Short enough for a button's label, so every component renders it.
    const words = "**bold** [a](javascript:x) <img src=//evil.example onerror=y><script>z</script>";
    if (key === undefined) {
      // A layout component carries no text: words where a child id goes refuse the surface.
      expect(refusalOf(surfaceOf(name, (root) => ({ ...root, children: [words] })))?.code).toBe("bad_value");
      return;
    }
    const html = markup(surfaceOf(name, (root) => ({ ...root, [key]: words })));
    expect(html).not.toMatch(/<(img|script|a|strong)\b/);
    expect(html).not.toMatch(/\bhref=/);
    expect(html).toContain("&lt;img");
    expect(html).toContain("**bold**");
  });

  it("refuses a function call where a value goes", () => {
    const key = VALID[name]!.textProp ?? "children";
    const messages = surfaceOf(name, (root) => ({ ...root, [key]: { "@call": "openUrl", args: { url: "javascript:alert(1)" } } }));
    expect(refusalOf(messages)?.code).toBe("bad_value");
  });
});

describe("the surface refuses whole", () => {
  it.each([
    ["an unknown component", messagesOf([{ id: "root", component: "Image", url: "https://evil.example/x.png" }]), "unknown_component"],
    ["another catalog", messagesOf([{ id: "root", component: "Text", text: "Hi" }], {}, "https://a2ui.org/basic"), "wrong_catalog"],
    ["another version", [{ version: "0.9", createSurface: {} }], "wrong_version"],
    ["a renderer function call", [{ version: "1.0", callRendererFunction: { surfaceId: SURFACE } }], "unknown_message"],
    ["a binding outside the answer", messagesOf([{ id: "root", component: "Toggle", label: "On", value: { "@path": "/secrets/token" } }]), "bad_value"],
    ["a missing child", messagesOf([{ id: "root", component: "Card", children: ["ghost"] }]), "missing_child"],
    ["a cycle", messagesOf([{ id: "root", component: "Card", children: ["a"] }, { id: "a", component: "Column", children: ["root"] }]), "cycle"],
    ["no root", messagesOf([{ id: "top", component: "Text", text: "Hi" }]), "no_root"],
    ["a button that runs a function", messagesOf([{ id: "root", component: "Button", label: "Go", kind: "primary", action: { functionCall: { call: "openUrl" } } }]), "unknown_prop"],
  ])("on %s", (_name, messages, code) => {
    expect(refusalOf(messages)?.code).toBe(code);
    expect(markup(messages)).toContain(code);
  });

  it("refuses a style or class on itself", () => {
    expect(() => renderToStaticMarkup(<AgentSurface messages={surfaceOf("Text")} onAction={() => {}} {...({ className: "x" } as object)} />)).toThrow(DesignSystemRefusal);
  });
});

describe("a press reports one action", () => {
  let container: ReturnType<typeof document.createElement>;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
  const render = (element: ReactNode) => {
    act(() => root.render(<AnnouncerProvider>{element}</AnnouncerProvider>));
  };
  const button = (name: string) => [...container.querySelectorAll("button")].find((each) => each.textContent === name);
  const click = (selector: string) => act(() => (container.querySelector(selector) as unknown as { click(): void }).click());

  const CHOICE = messagesOf([
    { id: "root", component: "Card", children: ["q", "choice", "actions"] },
    { id: "q", component: "Heading", text: "Which one?" },
    { id: "choice", component: "Choice", label: "Options", options: OPTIONS, multiple: false, value: bind("choice") },
    { id: "actions", component: "Row", children: ["submit", "cancel"] },
    { id: "submit", component: "Button", label: "Continue", kind: "primary", action: { event: { name: "submit" } } },
    { id: "cancel", component: "Button", label: "Not now", kind: "secondary", action: { event: { name: "cancel" } } },
  ], { choice: null });

  it("submits the pick as its option key, once, even when pressed twice before a render", () => {
    const onAction = vi.fn();
    render(<AgentSurface messages={CHOICE} onAction={onAction} clock={CLOCK} />);
    click('input[value="option_1"]');
    act(() => {
      button("Continue")?.click();
      button("Continue")?.click();
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({
      version: "1.0",
      action: { name: "submit", surfaceId: SURFACE, sourceComponentId: "submit", timestamp: "2026-11-22T10:00:00.000Z", context: { choice: "option_1" } },
    });
    expect(button("Continue")?.hasAttribute("disabled")).toBe(true);
  });

  it("takes one more press once new messages arrive for the same surface, and keeps the pick", () => {
    const onAction = vi.fn();
    render(<AgentSurface messages={CHOICE} onAction={onAction} clock={CLOCK} />);
    click('input[value="option_1"]');
    act(() => button("Continue")?.click());
    act(() => button("Continue")?.click());
    expect(onAction).toHaveBeenCalledTimes(1);
    render(<AgentSurface messages={[...CHOICE]} onAction={onAction} clock={CLOCK} />);
    expect(button("Continue")?.hasAttribute("disabled")).toBe(false);
    act(() => button("Continue")?.click());
    expect(onAction).toHaveBeenCalledTimes(2);
    expect(onAction.mock.calls[1]?.[0]).toMatchObject({ action: { name: "submit", context: { choice: "option_1" } } });
  });

  const valuesShown = () => [...container.querySelectorAll("input")].map((each) => (each as unknown as { value: string }).value);

  // The server seeds an answer with what it holds; a control that hides it sends a value the person never saw.
  it.each([
    ["TextField", {}, "note", "Bring the plans", ["Bring the plans"]],
    ["NumberField", {}, "copies", 3, ["3"]],
    ["DatePicker", {}, "date", "2026-11-25", ["2026-11-25"]],
    ["DatePicker", { min: "2026-12-01", max: "2026-12-31" }, "date", "2026-11-25", ["2026-11-25"]],
    ["DatePicker", { mode: "range" }, "date", ["2026-11-25", "2026-11-27"], ["2026-11-25", "2026-11-27"]],
  ])("shows the seeded answer in a %s %o", (name, props, key, seed, shown) => {
    render(<AgentSurface messages={messagesOf([{ ...VALID[name]!.root, ...props }], { [key]: seed })} onAction={() => {}} />);
    expect(valuesShown()).toEqual(shown);
  });

  it("shows the seeded answer in a Select, a Toggle and a Choice", () => {
    render(
      <AgentSurface
        messages={messagesOf(
          [{ id: "root", component: "Column", children: ["to", "urgent", "choice"] }, ...["Select", "Toggle", "Choice"].map((name, index) => ({ ...VALID[name]!.root, id: ["to", "urgent", "choice"][index] }))],
          { to: "option_1", urgent: true, choice: "option_1" },
        )}
        onAction={() => {}}
      />,
    );
    expect((container.querySelector("select") as unknown as { value: string }).value).toBe("option_1");
    expect(container.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect((container.querySelector('input[value="option_1"]') as unknown as { checked: boolean }).checked).toBe(true);
  });

  describe.each([-8, 13])("a date field in a browser %i hours from UTC", (hours) => {
    beforeEach(() => browserAt(hours));
    afterEach(() => {
      vi.unstubAllGlobals();
    });
    const surface = (props: Record<string, unknown>, date: unknown) =>
      messagesOf(
        [{ id: "root", component: "Column", children: ["date", "submit"] }, { ...VALID["DatePicker"]!.root, ...props, id: "date" }, { id: "submit", component: "Button", label: "Continue", kind: "primary", action: { event: { name: "submit" } } }],
        { date },
      );
    const type = (index: number, value: string) =>
      act(() => {
        const input = container.querySelectorAll("input")[index] as unknown as { value: string; focus(): void; blur(): void; dispatchEvent(event: unknown): boolean };
        input.focus();
        input.value = value;
        input.dispatchEvent(new page.Event("input", { bubbles: true }));
        input.blur();
      });
    const sent = (onAction: ReturnType<typeof vi.fn>) => {
      act(() => button("Continue")?.click());
      return (onAction.mock.calls[0]?.[0] as A2uiActionMessage).action.context["date"];
    };

    it("shows the seeded day and sends the day the person types", () => {
      const onAction = vi.fn();
      render(<AgentSurface messages={surface({}, "2026-11-25")} onAction={onAction} />);
      expect(valuesShown()).toEqual(["2026-11-25"]);
      type(0, "2026-11-26");
      expect(valuesShown()).toEqual(["2026-11-26"]);
      expect(sent(onAction)).toBe("2026-11-26");
    });

    it("keeps a cleared day cleared", () => {
      const onAction = vi.fn();
      render(<AgentSurface messages={surface({}, "2026-11-25")} onAction={onAction} />);
      type(0, "");
      render(<AgentSurface messages={surface({}, "2026-11-25")} onAction={onAction} />);
      expect(valuesShown()).toEqual([""]);
      expect(sent(onAction)).toBeNull();
    });

    it("shows and sends a seeded range as it was", () => {
      const onAction = vi.fn();
      render(<AgentSurface messages={surface({ mode: "range" }, ["2026-11-25", "2026-11-27"])} onAction={onAction} />);
      expect(valuesShown()).toEqual(["2026-11-25", "2026-11-27"]);
      expect(sent(onAction)).toEqual(["2026-11-25", "2026-11-27"]);
    });

    it("moves one end of a seeded range at a time, and leaves the other where it was", () => {
      const onAction = vi.fn();
      render(<AgentSurface messages={surface({ mode: "range" }, ["2026-11-25", "2026-11-27"])} onAction={onAction} />);
      for (const [index, day, shown] of [[0, "November 10, 2026", ["2026-11-10", "2026-11-27"]], [1, "November 12, 2026", ["2026-11-10", "2026-11-12"]]] as const) {
        act(() => (container.querySelectorAll("input")[index] as unknown as { focus(): void }).focus());
        const cell = document.querySelector(`.flatpickr-calendar.open .flatpickr-day[aria-label$="${day}"]`);
        expect(cell).not.toBeNull();
        act(() => {
          cell?.dispatchEvent(new page.MouseEvent("mousedown", { bubbles: true }));
          (cell as unknown as { click(): void }).click();
        });
        expect(valuesShown()).toEqual(shown);
      }
      expect(sent(onAction)).toEqual(["2026-11-10", "2026-11-12"]);
    });
  });

  it("cancels with an empty context", () => {
    const onAction = vi.fn();
    render(<AgentSurface messages={CHOICE} onAction={onAction} />);
    act(() => button("Not now")?.click());
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({ action: { name: "cancel", context: {} } });
  });

  it("reports a staged act's approve as its own action", () => {
    const onAction = vi.fn();
    render(<AgentSurface messages={surfaceOf("StagedAct")} onAction={onAction} />);
    act(() => button("Archive message")?.click());
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({ action: { name: "approve", sourceComponentId: "root" } });
  });

  // `MCP-36`: an adopter's capability opts a field in; the client sends only the field's value, and the server reads it.
  describe("a staged act with a field the person adjusts", () => {
    const moveMeeting = { name: "move_meeting", required_scope: "meetings:write", input: z.strictObject({ meeting_id: z.string(), room_id: z.string().startsWith("rm_") }) };
    const editor = defineActEditor({ acts: [defineEditableAct(moveMeeting, { room: actField.select("room_id", "Room") })] });
    const VIEW = {
      staged_id: "01J00000000000000000000777", title: "Move 1 meeting", consequence: "Attendees see the new room.", approve_label: "Move it",
      deny_label: "Keep it", irreversible: false, state: "pending" as const, preview: ["Planning, to Oak room"],
    };
    async function shown() {
      const store = createMemoryInteractionStore();
      const { surface } = await issueStagedActEdit({
        store, unit, editor, subject: "usr_alice", context_id: "cnv_1:acts", view: VIEW,
        acts: [{ capability: "move_meeting", input: { meeting_id: "mtg_1", room_id: "rm_oak" }, choices: { room: ["rm_oak", "rm_elm"] } }],
        records: new Map([["rm_oak", "Oak room"], ["rm_elm", "Elm room"]]), now: T0,
      });
      return { store, surface };
    }

    it("applies the person's pick as a submit the server stages again", async () => {
      const { store, surface } = await shown();
      const onAction = vi.fn();
      render(<AgentSurface messages={surface} onAction={onAction} clock={CLOCK} />);
      expect(container.textContent).toContain("Planning, to Oak room");
      const select = container.querySelector("select") as unknown as { value: string; dispatchEvent(event: unknown): boolean };
      act(() => {
        select.value = "option_1";
        select.dispatchEvent(new page.Event("change", { bubbles: true }));
      });
      act(() => button("Apply changes")?.click());
      const message = onAction.mock.calls[0]?.[0] as A2uiActionMessage;
      expect(message.action).toMatchObject({ name: "submit", sourceComponentId: "apply", context: { a0_room: "option_1" } });
      const restaged: unknown[] = [];
      await reviseStagedAct({ store, unit, editor, subject: "usr_alice", scopes: ["meetings:write"], message, now: T0, restage: async (edit) => restaged.push(edit) });
      expect(restaged).toMatchObject([{ acts: [{ capability: "move_meeting", input: { meeting_id: "mtg_1", room_id: "rm_elm" } }] }]);
    });

    it("sends the shown values with an approve, which the server takes only unchanged", async () => {
      const { store, surface } = await shown();
      const onAction = vi.fn();
      render(<AgentSurface messages={surface} onAction={onAction} clock={CLOCK} />);
      act(() => button("Move it")?.click());
      const message = onAction.mock.calls[0]?.[0] as A2uiActionMessage;
      expect(message.action).toMatchObject({ name: "approve", context: { a0_room: "option_0" } });
      await expect(readStagedActDecision({ store, unit, subject: "usr_alice", context_id: "cnv_1:acts", message, now: T0 })).resolves.toEqual({ staged_id: VIEW.staged_id, decision: "approve" });
    });
  });

  // An adopter's module: everything below is written against the published API alone.
  describe("an adopter's own card and interaction, with no core change", () => {
    const InvoiceSummary = defineCatalogComponent({
      name: "InvoiceSummary",
      props: { number: prop.text(40), amount: prop.text(40), document: prop.href() },
    });
    const catalog = createCatalog({ id: "invoices:interactions/1", components: [...BASE_COMPONENTS, InvoiceSummary], hosts: ["files.invoices.example"] });
    const renderers = createRendererCatalog(catalog, [
      ...(BASE_RENDERERS as unknown as readonly SurfaceRenderer[]),
      defineSurfaceRenderer(InvoiceSummary, ({ props }) => (
        <div className="invoice-summary">
          <strong>{props.number}</strong> <span>{props.amount}</span> <a href={props.document}>Open the invoice</a>
        </div>
      )) as unknown as SurfaceRenderer,
    ]);
    const askPayFrom = defineInteraction({
      name: "ask_pay_from",
      title: "Ask which account pays an invoice",
      description: "Ask the person which account pays an invoice the conversation named. Pass the invoice and the accounts as refs.",
      input: z.strictObject({ question: z.string().min(1).max(200), invoice: z.string(), accounts: z.array(z.string()).min(2).max(5) }),
      refs: (input) => [input.invoice, ...input.accounts],
      compose: (input, kit) => {
        const invoice = kit.record(input.invoice);
        return {
          components: kit.card({
            question: input.question,
            body: [
              { id: "invoice", component: "InvoiceSummary", number: invoice.label, amount: String(invoice["amount"]), document: String(invoice["document"]) },
              { id: "account", component: "Choice", label: "Account", options: input.accounts.map((id) => kit.option(id)), multiple: false, value: kit.bind("account") },
            ],
          }),
          answer: { account: null },
        };
      },
      answer: () => z.strictObject({ account: z.string() }),
      resume: (answer, input) => ({ kind: "pay_from", invoice: input.invoice, account: answer.account }),
    });
    const input = { question: "Which account pays it?", invoice: "inv_7", accounts: ["acc_ops", "acc_payroll"] };
    const records = (link: string) =>
      new Map<string, string | { label: string; amount: string; document: string }>([
        ["inv_7", { label: "INV-7", amount: "EUR 1,200.00", document: link }],
        ["acc_ops", "Operations"],
        ["acc_payroll", "Payroll"],
      ]);

    it("issues, renders, takes the press and resumes with the adopter's typed result", async () => {
      const store = createMemoryInteractionStore();
      const record = await issueInteraction({ store, unit, catalog, interaction: askPayFrom, subject: "usr_a", context_id: "cnv_1", input, records: records("https://files.invoices.example/7.pdf"), now: T0 });
      const onAction = vi.fn();
      render(<AgentSurface messages={record.spec.surface} onAction={onAction} catalog={renderers} clock={CLOCK} />);
      expect(container.querySelector(".invoice-summary a")?.getAttribute("href")).toBe("https://files.invoices.example/7.pdf");
      expect(container.textContent).toContain("EUR 1,200.00");
      click('input[value="option_1"]');
      act(() => button("Continue")?.click());
      const message = onAction.mock.calls[0]?.[0] as A2uiActionMessage;
      expect(message.action.context).toEqual({ account: "option_1" });
      const { answer } = await answerInteraction({ store, unit, interactions: [...BUILTIN_INTERACTIONS, askPayFrom], subject: "usr_a", message, now: T0 });
      expect(answer).toEqual({ kind: "pay_from", invoice: "inv_7", account: "acc_payroll" });
    });

    it("refuses a link off the app's hosts when composed, and again when rendered", async () => {
      const store = createMemoryInteractionStore();
      await expect(issueInteraction({ store, unit, catalog, interaction: askPayFrom, subject: "usr_a", context_id: "cnv_1", input, records: records("https://evil.example/7.pdf"), now: T0 }))
        .rejects.toThrow(/outside its catalog \(bad_value at messages\.0\.createSurface\.components\.\d+\.document\)/);
      expect(store.records.size).toBe(0);
      const forged = messagesOf([{ id: "root", component: "InvoiceSummary", number: "INV-7", amount: "EUR 1", document: "javascript:alert(1)" }], {}, catalog.id);
      const html = markup(forged, renderers);
      expect(html).toContain('data-cf="agent-surface-refused"');
      expect(html).not.toContain("javascript:");
    });

    it("refuses a card whose schema takes a free URL, before any surface exists", () => {
      for (const props of [{ documentUrl: prop.text(200) }, { href: prop.text(200) }, { document: z.string() }, { document: z.url() }]) {
        expect(() => defineCatalogComponent({ name: "InvoiceSummary", props: props as never })).toThrow(CatalogDefinitionError);
      }
    });
  });

  // `MCP-37`: an adopter's field whose value is a list of objects, drawn, edited and sent back as the objects.
  describe("an adopter's field whose value is structured JSON", () => {
    const AttendeeList = defineCatalogComponent({ name: "AttendeeList", props: { value: prop.binding() } });
    const catalog = createCatalog({ id: "desk:interactions/1", components: [...BASE_COMPONENTS, AttendeeList] });
    type Attendee = { name: string; address: string };
    const renderers = createRendererCatalog(catalog, [
      ...(BASE_RENDERERS as unknown as readonly SurfaceRenderer[]),
      defineSurfaceRenderer(AttendeeList, ({ props, kit }) => {
        const store = kit.field(props.value);
        const people = useFieldValue(store) as unknown as Attendee[];
        return (
          <ul className="attendees">
            {people.map((person) => (
              <li key={person.address}>
                {person.name} <button type="button" onClick={() => store.set(people.filter((each) => each !== person) as never)}>Remove {person.name}</button>
              </li>
            ))}
          </ul>
        );
      }) as unknown as SurfaceRenderer,
    ]);
    const Attendee = z.strictObject({ name: z.string().min(1).max(120), address: z.email() });
    const invite = { name: "send_invite", required_scope: "events:invite", input: z.strictObject({ event_id: z.string(), attendees: z.array(Attendee).max(200) }) };
    const editor = defineActEditor({ catalog, acts: [defineEditableAct(invite, { attendees: actField.custom("attendees", "Attendees", { component: "AttendeeList", value: z.array(Attendee).min(1) }) })] });
    const VIEW = {
      staged_id: "stg00050", title: "Invite 2 people", consequence: "Each attendee gets the invite.", approve_label: "Send it",
      deny_label: "Not now", irreversible: false, state: "pending" as const, preview: ["Planning, 2 attendees"],
    };
    const PEOPLE = [{ name: "Ilsa Marrow", address: "ilsa@example.org" }, { name: "Odo Fenn", address: "odo@example.org" }];

    // Catches desk's attendee card refused where it is issued or drawn, or its objects lost between the page and the restage.
    it("draws the objects, sends the person's edit as objects the wire schema reads, and the server restages them", async () => {
      const store = createMemoryInteractionStore();
      const { surface } = await issueStagedActEdit({
        store, unit, editor, subject: "usr_alice", context_id: "stg:stg00050", view: VIEW,
        acts: [{ capability: "send_invite", input: { event_id: "evt_1", attendees: PEOPLE } }], records: new Map(), now: T0,
      });
      const onAction = vi.fn();
      render(<AgentSurface messages={surface} onAction={onAction} catalog={renderers} clock={CLOCK} />);
      expect(container.querySelector(".attendees")?.textContent).toContain("Odo Fenn");
      act(() => button("Remove Ilsa Marrow")?.click());
      act(() => button("Apply changes")?.click());
      const message = ActionMessage.parse(onAction.mock.calls[0]?.[0]);
      expect(message.action.context).toEqual({ a0_attendees: [PEOPLE[1]] });
      const restaged: unknown[] = [];
      await reviseStagedAct({ store, unit, editor, subject: "usr_alice", scopes: ["events:invite"], message, now: T0, restage: async (edit) => restaged.push(edit) });
      expect(restaged).toMatchObject([{ acts: [{ capability: "send_invite", input: { event_id: "evt_1", attendees: [PEOPLE[1]] } }] }]);
    });
  });

  // `MCP-37`: an adopter's staged-act card sends its own action through the kit, which admits only what the card declared.
  describe("an adopter's staged-act card with its own action", () => {
    const PayoutCard = defineCatalogComponent({
      name: "PayoutCard",
      props: {
        title: prop.text(200), consequence: prop.text(500), approveLabel: prop.text(80), denyLabel: prop.text(80), irreversible: prop.boolean(),
        state: prop.enum(["pending", "working", "approved", "denied", "failed", "superseded", "held"]),
        outcome: prop.optional(prop.text(500)), preview: prop.optional(prop.child()), fields: prop.optional(prop.child()),
        steps: prop.lines(30), undo: prop.action(["undo"]),
      },
    });
    const catalog = createCatalog({ id: "payouts:interactions/1", components: [...BASE_COMPONENTS, PayoutCard] });
    let refused: unknown;
    const renderers = createRendererCatalog(catalog, [
      ...(BASE_RENDERERS as unknown as readonly SurfaceRenderer[]),
      defineSurfaceRenderer(PayoutCard, ({ props, kit }) => (
        <section className="payout-card" data-state={props.state}>
          <h2>{props.title}</h2>
          <ol>{props.steps.map((step) => <li key={step}>{step}</li>)}</ol>
          <button type="button" onClick={() => kit.send(props.undo)}>Pull it back</button>
          <button type="button" onClick={() => {
            try {
              kit.send({ name: "snooze" });
            } catch (error) {
              refused = error;
            }
          }}>Snooze</button>
        </section>
      )) as unknown as SurfaceRenderer,
    ]);
    const VIEW = {
      staged_id: "pay00000017", title: "Pay 3 suppliers", consequence: "The money leaves the operations account today.", approve_label: "Pay them",
      deny_label: "Not yet", irreversible: true, state: "approved" as const, preview: ["Three payouts, EUR 4,100.00"],
    };
    const CARD = { component: "PayoutCard", props: { state: "held", steps: ["Checked", "Held for 10 minutes"], undo: { event: { name: "undo" } } }, actions: ["undo"] };

    // Catches the kit refusing an app action the card declares, or sending one it does not.
    it("sends the card's undo under its own name, which the server reads back, and refuses an action the card never declared", async () => {
      const surface = composeStagedAct(VIEW, catalog, CARD);
      const onAction = vi.fn();
      render(<AgentSurface messages={surface} onAction={onAction} catalog={renderers} clock={CLOCK} />);
      expect(container.querySelector(".payout-card")?.getAttribute("data-state")).toBe("held");
      act(() => button("Snooze")?.click());
      expect(refused).toBeInstanceOf(DesignSystemRefusal);
      expect(onAction).not.toHaveBeenCalled();
      act(() => button("Pull it back")?.click());
      const message = onAction.mock.calls[0]?.[0] as A2uiActionMessage;
      expect(message.action).toMatchObject({ name: "undo", surfaceId: "sta_pay00000017", sourceComponentId: "root", context: {} });
      await expect(readStagedActDecision({ store: undefined, unit, subject: "usr_a", context_id: "pay:pay00000017", message, now: T0, actions: CARD.actions }))
        .resolves.toEqual({ staged_id: VIEW.staged_id, decision: "undo" });
    });
  });
});
