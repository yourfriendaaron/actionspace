/**
 * `AgentSurface`: a step the agent asked the person to take, composed by the
 * server from a typed interaction tool or a staged row and rendered from the
 * catalog alone. Read `Choice` for a pick among records, `Fields` for the
 * form components, `StagedAct` for an act waiting on approval, and `Refused`
 * for what a surface outside the catalog shows, and `AdopterCard` for an
 * app's own component over the same API. Each story renders inside the
 * app's announcer, as an app does.
 */

import { Link, Stack } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { BASE_COMPONENTS, createCatalog, defineCatalogComponent, prop } from "@yourfriendaaron/capability/interaction-catalog";
import { AgentSurface, BASE_RENDERERS, createRendererCatalog, defineSurfaceRenderer, type AgentSurfaceProps, type SurfaceRenderer } from "../agent-surface.js";
import { AnnouncerProvider } from "../announce.js";

const meta = {
  component: AgentSurface,
  title: "Agent screens/AgentSurface",
} satisfies Meta<typeof AgentSurface>;

export default meta;
type Story = StoryObj<typeof meta>;

const SURFACE = "isf_0123456789abcdef0123456789abcdef";

const surface = (components: unknown[], answer: Record<string, unknown> = {}, surfaceId = SURFACE): AgentSurfaceProps => ({
  messages: [{ version: "1.0", createSurface: { surfaceId, catalogId: "actionspace:interactions/1", components, dataModel: { answer } } }],
  onAction: () => {},
});

const inProvider = (props: AgentSurfaceProps) => (
  <AnnouncerProvider>
    <AgentSurface {...props} />
  </AnnouncerProvider>
);

const BUTTONS = (submit = "Continue", cancel = "Not now") => [
  { id: "actions", component: "Row", children: ["submit", "cancel"] },
  { id: "submit", component: "Button", label: submit, kind: "primary", action: { event: { name: "submit" } } },
  { id: "cancel", component: "Button", label: cancel, kind: "secondary", action: { event: { name: "cancel" } } },
];

const card = (body: unknown[], question: string, buttons = BUTTONS()) => [
  { id: "root", component: "Card", children: ["question", ...body.map((each) => (each as { id: string }).id), "actions"] },
  { id: "question", component: "Heading", text: question },
  ...body,
  ...buttons,
];

const OPTIONS = [
  { value: "option_0", label: "Rowan Brannoch: Q3 figures (14 Oct)" },
  { value: "option_1", label: "Rowan Brannoch: Payroll export (1 Sep)" },
  { value: "option_2", label: "Tasselby Weekly: the October issue (14 Oct)" },
];

const CHOICE = surface(card([{ id: "choice", component: "Choice", label: "Options", options: OPTIONS, multiple: false, value: { "@path": "/answer/choice" } }], "Which message should I forward?"), { choice: null });

/** One pick among records the turn showed, each labelled from the app's own record. */
export const Choice: Story = { args: CHOICE, render: () => inProvider(CHOICE) };

const CHOICE_MANY = surface(
  card([
    { id: "help", component: "Text", text: "Pick every message you meant.", variant: "helper" },
    { id: "choice", component: "Choice", label: "Options", options: OPTIONS, multiple: true, value: { "@path": "/answer/choice" } },
  ], "Which messages should I archive?"),
  { choice: ["option_0"] },
);

/** Several picks, with a helper line. */
export const ChoiceMultiple: Story = { args: CHOICE_MANY, render: () => inProvider(CHOICE_MANY) };

const DATE = surface(card([{ id: "date", component: "DatePicker", label: "Date", mode: "single", min: "2026-12-01", max: "2026-12-31", value: { "@path": "/answer/date" } }], "Which day should the meeting move to?"), { date: null });

/** A date within the bounds the agent set. */
export const OneDate: Story = { args: DATE, render: () => inProvider(DATE) };

const RANGE = surface(card([{ id: "date", component: "DatePicker", label: "Dates", mode: "range", value: { "@path": "/answer/range" } }], "Which days are you away?"), { range: [] });

/** A start and an end. */
export const DateRange: Story = { args: RANGE, render: () => inProvider(RANGE) };

const FIELDS = surface(
  card([
    { id: "field_note", component: "TextField", label: "Note to add", value: { "@path": "/answer/note" }, maxLength: 500, required: false },
    { id: "field_copies", component: "NumberField", label: "Copies", value: { "@path": "/answer/copies" }, min: 1, max: 10, required: true },
    { id: "field_to", component: "Select", label: "Recipient", options: [{ value: "option_0", label: "Ilsa Marrow, analyst" }, { value: "option_1", label: "Odo Fenn, counsel" }], value: { "@path": "/answer/to" }, required: true },
    { id: "field_urgent", component: "Toggle", label: "Mark as urgent", value: { "@path": "/answer/urgent" } },
  ], "A few details for the forward"),
  { note: null, copies: 1, to: null, urgent: false },
);

/** A small form: text, a number, a select among records and a yes or no. */
export const Fields: Story = { args: FIELDS, render: () => inProvider(FIELDS) };

const CONFIRM = surface(card([{ id: "detail", component: "Text", text: "The figures change if the export runs first." }], "Should I wait for the payroll export?", BUTTONS("Yes", "No")));

/** Yes or no on a stated question. */
export const Confirm: Story = { args: CONFIRM, render: () => inProvider(CONFIRM) };

const STAGED = surface(
  [
    { id: "root", component: "StagedAct", title: "Forward 1 message", consequence: "Ilsa Marrow receives a copy from your address. A sent email cannot be recalled.", approveLabel: "Forward message", denyLabel: "Don't forward", irreversible: true, state: "pending", preview: "preview" },
    { id: "preview", component: "Column", children: ["line_0", "line_1"] },
    { id: "line_0", component: "Text", text: "Rowan Brannoch: Q3 figures" },
    { id: "line_1", component: "Text", text: "To Ilsa Marrow <ilsa.marrow@firm.example>", variant: "helper" },
  ],
  {},
  "sta_01J00000000000000000000501",
);

/** A staged act from its row: the app's confirm path decides it. */
export const StagedAct: Story = { args: STAGED, render: () => inProvider(STAGED) };

const STAGED_EDITABLE = surface(
  [
    { id: "root", component: "StagedAct", title: "Forward 1 message", consequence: "Ilsa Marrow receives a copy from your address. A sent email cannot be recalled.", approveLabel: "Forward message", denyLabel: "Don't forward", irreversible: true, state: "pending", preview: "preview", fields: "edit" },
    { id: "preview", component: "Column", children: ["line_0"] },
    { id: "line_0", component: "Text", text: "Forward: Q3 figures, to Ilsa Marrow" },
    { id: "edit", component: "Column", children: ["field_a0_to", "apply"] },
    { id: "field_a0_to", component: "Select", label: "Forward to", options: [{ value: "option_0", label: "Ilsa Marrow, analyst" }, { value: "option_1", label: "Odo Fenn, counsel" }], value: { "@path": "/answer/a0_to" }, required: true },
    { id: "apply", component: "Button", label: "Change recipient", kind: "secondary", action: { event: { name: "submit" } } },
  ],
  { a0_to: "option_0" },
);

/** A staged act with a field the person can adjust: applying it stages the act again (`MCP-36`). */
export const StagedActEditable: Story = { args: STAGED_EDITABLE, render: () => inProvider(STAGED_EDITABLE) };

const NOTICE = surface([
  { id: "root", component: "Column", children: ["notice"] },
  { id: "notice", component: "Notice", kind: "warning", title: "This question was replaced.", subtitle: "Answer the newer one below." },
]);

/** A notice in the surface. */
export const Notice: Story = { args: NOTICE, render: () => inProvider(NOTICE) };

const REFUSED = surface([{ id: "root", component: "Image", url: "https://cdn.example/x.png" }]);

/** A surface outside the catalog: the refusal, never a partial screen. */
export const Refused: Story = { args: REFUSED, render: () => inProvider(REFUSED) };

// An app's own card: defined from safe value types, drawn by its own renderer, merged over the base.
const InvoiceSummary = defineCatalogComponent({
  name: "InvoiceSummary",
  props: { number: prop.text(40), payee: prop.text(120), amount: prop.text(40), document: prop.href() },
});
const INVOICES = createRendererCatalog(createCatalog({ id: "invoices:interactions/1", components: [...BASE_COMPONENTS, InvoiceSummary], hosts: ["files.invoices.example"] }), [
  ...(BASE_RENDERERS as unknown as readonly SurfaceRenderer[]),
  defineSurfaceRenderer(InvoiceSummary, ({ props }) => (
    <Stack gap={2}>
      <p className="as-ds-agent-surface__text">
        {props.number}: {props.payee}
      </p>
      <p className="as-ds-agent-surface__text">{props.amount}</p>
      <Link href={props.document}>Open the invoice</Link>
    </Stack>
  )) as unknown as SurfaceRenderer,
]);
const ADOPTER: AgentSurfaceProps = {
  messages: [{
    version: "1.0",
    createSurface: {
      surfaceId: SURFACE,
      catalogId: "invoices:interactions/1",
      components: card([
        { id: "invoice", component: "InvoiceSummary", number: "INV-2207", payee: "Harrow & Pike Ltd", amount: "EUR 1,200.00", document: "/invoices/2207" },
        { id: "account", component: "Choice", label: "Account", options: [{ value: "option_0", label: "Operations" }, { value: "option_1", label: "Payroll" }], multiple: false, value: { "@path": "/answer/account" } },
      ], "Which account pays this invoice?"),
      dataModel: { answer: { account: null } },
    },
  }],
  onAction: () => {},
  catalog: INVOICES,
};

/** An app's own card (`InvoiceSummary`) beside a base `Choice`: the app's catalog and renderers, no core change. */
export const AdopterCard: Story = { args: ADOPTER, render: () => inProvider(ADOPTER) };
