/**
 * `AgentSurface`: an interaction surface the server composed (`DSN-30`,
 * `MCP-34`), rendered in Carbon. It takes the A2UI 1.0 messages the server
 * sent for one surface and reports the person's press as one A2UI `action`
 * message. The model never writes these messages; the server composes them
 * from an interaction or a staged row.
 *
 * - **The catalog is the boundary, and it is the server's.** The messages
 *   are read by `Catalog.read` from `@yourfriendaaron/capability`, the same
 *   reader the server ran before it sent them. An unknown component or prop,
 *   a value outside its safe type, a link off the app's hosts, a binding
 *   outside the answer, a missing child or a cycle refuses the whole surface:
 *   it renders a refusal notice naming the code and the path, never a
 *   partial screen.
 * - **An adopter adds its own cards** with `defineSurfaceRenderer` over a
 *   component it defined with `defineCatalogComponent`, and passes
 *   `createRendererCatalog(catalog, [...BASE_RENDERERS, ...its own])`. A
 *   renderer receives its props already read to their types: text to render
 *   as text, a link already held to the app's origin or hosts. An app's
 *   staged-act card sends its own actions through `kit.send`, which takes
 *   only a name a `prop.action` of that component admits (`MCP-37`).
 * - **Text is text.** Every base renderer renders strings as text nodes (`DSN-27`).
 * - **Typing renders one field** (`DSN-19`): each bound key is its own field
 *   store; the frame reads them only on submit.
 * - **One press.** After a press the surface's actions hold until the app
 *   sends new messages, so a double press answers once; the server refuses a
 *   second answer anyway (`MCP-35`).
 */

import {
  Button,
  Checkbox,
  CheckboxGroup,
  DatePicker,
  DatePickerInput,
  InlineNotification,
  NumberInput,
  RadioButton,
  RadioButtonGroup,
  Select,
  SelectItem,
  Stack,
  TextInput,
  Tile,
  Toggle,
} from "@carbon/react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type { A2uiActionMessage } from "@yourfriendaaron/capability";
import { ACTION_NAMES, A2UI_VERSION, BASE_CATALOG, BASE_COMPONENTS } from "@yourfriendaaron/capability/interaction-catalog";
import type { AnswerValue, Catalog, CatalogComponent, PropsOf, Surface, SurfaceAction, SurfaceProp } from "@yourfriendaaron/capability/interaction-catalog";

import { ApprovalCard } from "./approval-card.js";
import { globalClock, type Clock } from "./clock.js";
import { createFieldStore, useFieldValue, type FieldStore } from "./field-store.js";
import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

/** What a renderer draws its component with. */
export interface SurfaceRenderKit {
  /** The component's id in its surface. */
  readonly id: string;
  /** A DOM id unique to this component on the page. */
  readonly inputId: string;
  /** Another component of the surface, by the id a `prop.child` or `prop.children` prop read. */
  child(id: string): ReactNode;
  children(ids: readonly string[]): ReactNode[];
  /** The field store of a bound answer key, by the key a `prop.binding` prop read. */
  field(key: string): FieldStore<AnswerValue>;
  /** Whether the surface's one press is spent. */
  readonly sent: boolean;
  /**
   * Reports the action a `prop.action` prop read (or a staged act's approve
   * or deny), once. An app action is one a `prop.action` of this component
   * admits; any other is a defect in the renderer, refused here.
   */
  send(action: SurfaceAction): void;
}

/** A component's renderer: the component it draws and how. */
export interface SurfaceRenderer<P extends Record<string, SurfaceProp> = Record<string, SurfaceProp>> {
  readonly component: CatalogComponent<string, P>;
  readonly render: (args: { props: PropsOf<P>; kit: SurfaceRenderKit }) => ReactNode;
}

/** A renderer for `component`. `render` is a React component: it may use hooks. */
export function defineSurfaceRenderer<const Name extends string, const P extends Record<string, SurfaceProp>>(
  component: CatalogComponent<Name, P>,
  render: (args: { props: PropsOf<P>; kit: SurfaceRenderKit }) => ReactNode,
): SurfaceRenderer<P> {
  return Object.freeze({ component, render });
}

/** A catalog with a renderer for each of its components. */
export interface RendererCatalog {
  readonly catalog: Catalog;
  readonly renderers: ReadonlyMap<string, SurfaceRenderer>;
}

/**
 * Pairs `catalog` with `renderers`: one for each of its components, and none
 * for a component it does not hold. Refused here, when the app's module
 * loads, rather than on a person's screen.
 */
export function createRendererCatalog(catalog: Catalog, renderers: readonly SurfaceRenderer[]): RendererCatalog {
  const byName = new Map<string, SurfaceRenderer>();
  for (const renderer of renderers) {
    const name = renderer.component.name;
    if (catalog.components.get(name) !== renderer.component) throw new DesignSystemRefusal(`A renderer draws <${name}>, which catalog ${catalog.id} does not hold.`);
    if (byName.has(name)) throw new DesignSystemRefusal(`Two renderers draw <${name}>.`);
    byName.set(name, renderer as SurfaceRenderer);
  }
  for (const name of catalog.components.keys()) {
    if (!byName.has(name)) throw new DesignSystemRefusal(`Catalog ${catalog.id} holds <${name}> and no renderer draws it.`);
  }
  return Object.freeze({ catalog, renderers: byName });
}

/** A text input's or select's change, as the field reads it; the package compiles without the DOM lib. */
function valueOf(event: { readonly target: unknown }): string {
  return String((event.target as { readonly value?: unknown }).value ?? "");
}

/** A local calendar date as YYYY-MM-DD: what the person picked, in no zone. */
function isoDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** YYYY-MM-DD as the start of that day where the browser is, so `isoDay` reads the same day back. */
function localDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, date);
}

const [TextC, HeadingC, CardC, RowC, ColumnC, ChoiceC, DatePickerC, TextFieldC, NumberFieldC, SelectC, ToggleC, ButtonC, StagedActC, NoticeC] = BASE_COMPONENTS;

/** The base catalog's renderers: A2UI's basic primitives in Carbon, and `StagedAct` over `ApprovalCard`. */
export const BASE_RENDERERS = [
  defineSurfaceRenderer(TextC, ({ props }) => (
    <p className="as-ds-agent-surface__text" data-variant={props.variant ?? "body"}>
      {props.text}
    </p>
  )),
  defineSurfaceRenderer(HeadingC, ({ props }) => <h3 className="as-ds-agent-surface__heading">{props.text}</h3>),
  defineSurfaceRenderer(CardC, ({ props, kit }) => (
    <Tile className="as-ds-agent-surface__card">
      <Stack gap={5}>{kit.children(props.children)}</Stack>
    </Tile>
  )),
  defineSurfaceRenderer(RowC, ({ props, kit }) => <div className="as-ds-agent-surface__row">{kit.children(props.children)}</div>),
  defineSurfaceRenderer(ColumnC, ({ props, kit }) => <Stack gap={3}>{kit.children(props.children)}</Stack>),
  defineSurfaceRenderer(ChoiceC, ({ props, kit }) => {
    const store = kit.field(props.value);
    const value = useFieldValue(store);
    if (props.multiple) {
      const picked = Array.isArray(value) ? value : [];
      return (
        <CheckboxGroup legendText={props.label}>
          {props.options.map((option) => (
            <Checkbox
              key={option.value}
              id={`${kit.inputId}-${option.value}`}
              labelText={option.label}
              checked={picked.includes(option.value)}
              onChange={(_event, { checked }) => store.set(checked ? [...picked, option.value] : picked.filter((each) => each !== option.value))}
            />
          ))}
        </CheckboxGroup>
      );
    }
    return (
      <RadioButtonGroup
        name={kit.inputId}
        legendText={props.label}
        orientation="vertical"
        valueSelected={typeof value === "string" ? value : ""}
        onChange={(selected) => store.set(String(selected))}
      >
        {props.options.map((option) => (
          <RadioButton key={option.value} id={`${kit.inputId}-${option.value}`} labelText={option.label} value={option.value} />
        ))}
      </RadioButtonGroup>
    );
  }),
  defineSurfaceRenderer(DatePickerC, ({ props, kit }) => {
    const store = kit.field(props.value);
    const value = useFieldValue(store);
    const range = props.mode === "range";
    const held = useMemo(() => (Array.isArray(value) ? value : [value]).filter((day): day is string => typeof day === "string" && day !== ""), [value]);
    // Dates, not text: Carbon rewrites a range's text through `new Date(text)`, which is the day before west of UTC.
    // One array for one answer, since the picker sets itself again for a new one.
    const days = useMemo(() => held.map(localDay), [held]);
    // The picker blanks a day outside its bounds, and the answer would still send it: a held day widens them.
    const min = props.min === undefined ? undefined : [props.min, ...held].sort()[0];
    const max = props.max === undefined ? undefined : [props.max, ...held].sort().at(-1);
    return (
      <DatePicker
        datePickerType={range ? "range" : "single"}
        dateFormat="Y-m-d"
        value={days}
        {...(min === undefined ? {} : { minDate: min })}
        {...(max === undefined ? {} : { maxDate: max })}
        onChange={(dates: Date[]) => store.set(range ? dates.map(isoDay) : dates[0] === undefined ? null : isoDay(dates[0]))}
      >
        {range
          ? [
              <DatePickerInput key="start" id={`${kit.inputId}-start`} labelText={`${props.label}: from`} placeholder="yyyy-mm-dd" />,
              <DatePickerInput key="end" id={`${kit.inputId}-end`} labelText={`${props.label}: to`} placeholder="yyyy-mm-dd" />,
            ]
          : <DatePickerInput id={kit.inputId} labelText={props.label} placeholder="yyyy-mm-dd" />}
      </DatePicker>
    );
  }),
  defineSurfaceRenderer(TextFieldC, ({ props, kit }) => {
    const store = kit.field(props.value);
    const value = useFieldValue(store);
    return (
      <TextInput
        id={kit.inputId}
        labelText={props.label}
        maxLength={props.maxLength}
        required={props.required}
        value={typeof value === "string" ? value : ""}
        onChange={(event) => store.set(valueOf(event))}
      />
    );
  }),
  defineSurfaceRenderer(NumberFieldC, ({ props, kit }) => {
    const store = kit.field(props.value);
    const value = useFieldValue(store);
    return (
      <NumberInput
        id={kit.inputId}
        label={props.label}
        required={props.required}
        allowEmpty
        hideSteppers
        {...(props.min === undefined ? {} : { min: props.min })}
        {...(props.max === undefined ? {} : { max: props.max })}
        value={typeof value === "number" ? value : ""}
        onChange={(_event, state) => {
          const next = Number(state.value);
          store.set(state.value === "" || !Number.isFinite(next) ? null : next);
        }}
      />
    );
  }),
  defineSurfaceRenderer(SelectC, ({ props, kit }) => {
    const store = kit.field(props.value);
    const value = useFieldValue(store);
    return (
      <Select
        id={kit.inputId}
        labelText={props.label}
        required={props.required}
        value={typeof value === "string" ? value : ""}
        onChange={(event) => store.set(valueOf(event) === "" ? null : valueOf(event))}
      >
        <SelectItem value="" text="Choose one" />
        {props.options.map((option) => (
          <SelectItem key={option.value} value={option.value} text={option.label} />
        ))}
      </Select>
    );
  }),
  defineSurfaceRenderer(ToggleC, ({ props, kit }) => {
    const store = kit.field(props.value);
    const value = useFieldValue(store);
    return <Toggle id={kit.inputId} labelText={props.label} labelA="No" labelB="Yes" toggled={value === true} onToggle={(checked) => store.set(checked)} />;
  }),
  defineSurfaceRenderer(ButtonC, ({ props, kit }) => (
    <Button kind={props.kind} size="md" disabled={kit.sent} onClick={() => kit.send(props.action)}>
      {props.label}
    </Button>
  )),
  defineSurfaceRenderer(StagedActC, ({ props, kit }) => (
    <ApprovalCard
      title={props.title}
      consequence={props.consequence}
      approveLabel={props.approveLabel}
      denyLabel={props.denyLabel}
      irreversible={props.irreversible}
      state={kit.sent && props.state === "pending" ? "working" : props.state}
      {...(props.outcome === undefined ? {} : { outcome: props.outcome })}
      onApprove={() => kit.send({ name: "approve" })}
      onDeny={() => kit.send({ name: "deny" })}
    >
      {props.fields === undefined ? (
        props.preview === undefined ? undefined : kit.child(props.preview)
      ) : (
        <Stack gap={5}>
          {props.preview === undefined ? undefined : kit.child(props.preview)}
          {kit.child(props.fields)}
        </Stack>
      )}
    </ApprovalCard>
  )),
  defineSurfaceRenderer(NoticeC, ({ props }) => (
    <InlineNotification
      kind={props.kind}
      lowContrast
      hideCloseButton
      title={props.title}
      {...(props.subtitle === undefined ? {} : { subtitle: props.subtitle })}
    />
  )),
] as const;

/** The base catalog and its renderers: what `AgentSurface` draws where the app passes no catalog of its own. */
export const BASE_RENDERER_CATALOG: RendererCatalog = createRendererCatalog(BASE_CATALOG, BASE_RENDERERS as unknown as readonly SurfaceRenderer[]);

export interface AgentSurfaceProps {
  /** The server's A2UI messages for one surface, in order, exactly as received. */
  messages: readonly unknown[];
  /** The person's press, as the A2UI `action` message the app posts to its answer route. */
  onAction: (message: A2uiActionMessage) => void;
  /** The catalog and its renderers: the app's, merged over the base; the base alone where none is given. */
  catalog?: RendererCatalog;
  /** The page's clock, for the action's timestamp; the global one where none is given. */
  clock?: Clock;
}

/** Whether a `prop.action` of `component` admits `name`. */
function admits(component: CatalogComponent | undefined, name: string): boolean {
  return Object.values(component?.props ?? {}).some((type) => type.kind === "action" && (type.actions ?? []).includes(name));
}

interface Frame {
  surface: Surface;
  catalog: Catalog;
  renderers: ReadonlyMap<string, SurfaceRenderer>;
  field: (key: string) => FieldStore<AnswerValue>;
  sent: boolean;
  send: (action: SurfaceAction, source: string) => void;
}

function SurfaceNode({ frame, id }: { frame: Frame; id: string }): ReactNode {
  const node = frame.surface.nodes.get(id);
  if (node === undefined) return null;
  const Render = frame.renderers.get(node.component)!.render as (args: { props: unknown; kit: SurfaceRenderKit }) => ReactNode;
  const kit: SurfaceRenderKit = {
    id: node.id,
    inputId: `${frame.surface.surfaceId}-${node.id}`,
    child: (child) => <SurfaceNode key={child} frame={frame} id={child} />,
    children: (ids) => ids.map((child) => <SurfaceNode key={child} frame={frame} id={child} />),
    field: frame.field,
    sent: frame.sent,
    send: (action) => {
      // An app action leaves only from a component whose `prop.action` admits it (`MCP-37`).
      if (!(ACTION_NAMES as readonly string[]).includes(action.name) && !admits(frame.catalog.components.get(node.component), action.name)) {
        throw new DesignSystemRefusal(`<${node.component}> sends "${action.name}", which none of its prop.action props admits.`);
      }
      frame.send(action, node.id);
    },
  };
  return <Render props={node.props} kit={kit} />;
}

/** One store per key the surface binds or seeds, keeping the stores a previous version of it held. */
function fieldStores(surface: Surface, kept?: ReadonlyMap<string, FieldStore<AnswerValue>>): ReadonlyMap<string, FieldStore<AnswerValue>> {
  const stores = new Map(kept);
  for (const key of new Set([...Object.keys(surface.answers), ...Object.keys(surface.answer)])) {
    if (!stores.has(key)) stores.set(key, createFieldStore<AnswerValue>(surface.answer[key] ?? null));
  }
  return stores;
}

function Rendered(props: { surface: Surface; messages: readonly unknown[]; catalog: RendererCatalog; onAction: AgentSurfaceProps["onAction"]; clock: Clock }): ReactNode {
  const { surface, onAction, clock } = props;
  const [stores, setStores] = useState(() => fieldStores(surface));
  const [sent, setSent] = useState(false);
  // Two presses in one frame see the same render: the ref, keyed to the messages pressed on, holds the second off.
  const spentOn = useRef<readonly unknown[] | null>(null);
  // New messages for the same surface release its one press, since the app has answered the last one, and bind any new keys.
  const [seen, setSeen] = useState(props.messages);
  if (seen !== props.messages) {
    setSeen(props.messages);
    setSent(false);
    setStores(fieldStores(surface, stores));
  }
  const field = (key: string): FieldStore<AnswerValue> => stores.get(key) ?? createFieldStore<AnswerValue>(null);
  const frame: Frame = {
    surface,
    catalog: props.catalog.catalog,
    renderers: props.catalog.renderers,
    field,
    sent,
    send: ({ name }, source) => {
      if (spentOn.current === props.messages) return;
      spentOn.current = props.messages;
      setSent(true);
      const context: Record<string, AnswerValue> = {};
      // An approve carries the values too, so the server refuses one the person changed without applying (`MCP-36c`).
      if (name === "submit" || name === "approve") for (const key of Object.keys(surface.answers)) context[key] = field(key).get();
      onAction({
        version: A2UI_VERSION,
        action: { name, surfaceId: surface.surfaceId, sourceComponentId: source, timestamp: new Date(clock.now()).toISOString(), context: context as A2uiActionMessage["action"]["context"] },
      });
    },
  };
  return (
    <div className="as-ds-agent-surface" data-cf="agent-surface" data-surface={surface.surfaceId}>
      <SurfaceNode frame={frame} id="root" />
    </div>
  );
}

export function AgentSurface(props: AgentSurfaceProps): ReactNode {
  refuseEscapeHatches("AgentSurface", props);
  if (typeof props.onAction !== "function") {
    throw new DesignSystemRefusal("<AgentSurface onAction> takes the function that posts the person's answer.");
  }
  const { messages } = props;
  const catalog = props.catalog ?? BASE_RENDERER_CATALOG;
  const read = useMemo(() => catalog.catalog.read(messages), [catalog, messages]);
  if ("refusal" in read) {
    return (
      <div className="as-ds-agent-surface" data-cf="agent-surface-refused" data-code={read.refusal.code}>
        <InlineNotification
          kind="error"
          lowContrast
          hideCloseButton
          title="This step could not be shown."
          subtitle={`The app sent a screen outside its catalog (${read.refusal.code} at ${read.refusal.path}). Nothing was answered.`}
        />
      </div>
    );
  }
  if (read.surface === null) return null;
  // A new surface starts a fresh frame: its own stores and its one press.
  return <Rendered key={read.surface.surfaceId} surface={read.surface} messages={messages} catalog={catalog} onAction={props.onAction} clock={props.clock ?? globalClock} />;
}
