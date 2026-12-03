/**
 * The staged-act surface (`DSN-30`, `SEC-21e`): a staged row as A2UI
 * messages over the base catalog's `StagedAct`. Every string on it is the
 * app's, from the row; none is the model's. The person's approve or deny
 * comes back as an action the app routes to its own confirm path.
 */
import { z } from "zod";
import { InternalError, InvalidInput } from "../errors.js";
import type { A2uiActionMessage } from "./a2ui.js";
import type { A2uiServerMessage, Catalog, SurfaceComponent } from "./catalog.js";
import { A2UI_VERSION, BASE_CATALOG, COMPONENT_NAME_PATTERN, isAppActionName, TEXT_MAX } from "./catalog.js";
import { fitPreview, PREVIEW_MAX } from "./preview.js";

/** The prefix of a staged act's surface id; the rest is the staged row's own id. */
export const STAGED_ACT_SURFACE_PREFIX = "sta_";

/**
 * A staged act as its row holds it: every string the app's, never the
 * model's (`SEC-21e`), within the bounds the `StagedAct` component reads.
 */
export const StagedActView = z.strictObject({
  /** The staged row's id: letters and digits, 8 to 64. */
  staged_id: z.string().regex(/^[0-9A-Za-z]{8,64}$/),
  title: z.string().min(1).max(200),
  consequence: z.string().min(1).max(500),
  approve_label: z.string().min(1).max(80),
  deny_label: z.string().min(1).max(80),
  irreversible: z.boolean(),
  state: z.enum(["pending", "working", "approved", "denied", "failed", "superseded"]),
  outcome: z.string().min(1).max(500).optional(),
  /** What would change, one plain line each, from the record, within what the surface draws (`fitPreview`). */
  preview: z.array(z.string().min(1).max(TEXT_MAX)).max(PREVIEW_MAX).readonly(),
}).readonly();
export type StagedActView = z.infer<typeof StagedActView>;

export function stagedActSurfaceId(stagedId: string): string {
  return `${STAGED_ACT_SURFACE_PREFIX}${stagedId}`;
}

/**
 * The app's own card for a staged act's surface (`MCP-37`): a component in
 * the app's catalog that declares every base `StagedAct` prop and its own,
 * in the catalog's safe types. `props` are the app's own values from its
 * row, never model text (`SEC-21e`), merged over the base props. `actions`
 * are the app actions the card's buttons send beyond approve and deny; each
 * is one a `prop.action` of the component admits.
 */
export interface StagedActCard {
  readonly component: string;
  readonly props?: Readonly<Record<string, unknown>>;
  readonly actions?: readonly string[];
}

/** The most app actions one card declares. */
const CARD_ACTIONS_MAX = 10;
/** Props the core composes on a card's root: the app's `props` may not set them. */
const CARD_OWN = ["id", "component", "preview", "fields"];

/** A card as an edit record stores it. */
export const StagedActCardSchema = z.strictObject({
  component: z.string().regex(COMPONENT_NAME_PATTERN),
  props: z.record(z.string(), z.json()).optional(),
  actions: z.array(z.string().refine(isAppActionName)).max(CARD_ACTIONS_MAX).optional(),
});

/**
 * Refuses a card `catalog` cannot draw as a staged act: a component it does
 * not hold, one missing a base `StagedAct` prop, props that set what the core
 * composes, or an action no `prop.action` of the component admits. A defect
 * in the app's code, thrown where it composes.
 */
export function checkStagedActCard(card: StagedActCard, catalog: Catalog): void {
  const component = catalog.components.get(card.component);
  if (component === undefined) throw new InternalError(`The staged act's card <${card.component}> is not in catalog ${catalog.id}.`);
  const base = BASE_CATALOG.components.get("StagedAct")!;
  const missing = Object.keys(base.props).filter((name) => !Object.hasOwn(component.props, name));
  if (missing.length > 0) throw new InternalError(`The staged act's card <${card.component}> does not declare ${missing.join(", ")}.`);
  const own = Object.keys(card.props ?? {}).filter((name) => CARD_OWN.includes(name));
  if (own.length > 0) throw new InternalError(`The staged act's card props may not set ${own.join(", ")}: the core composes them.`);
  const admitted = new Set(Object.values(component.props).flatMap((type) => (type.kind === "action" ? (type.actions ?? []) : [])));
  const parsed = StagedActCardSchema.safeParse(card);
  if (!parsed.success) throw new InternalError(`The staged act's card is malformed: ${parsed.error.issues.map((issue) => issue.path.join(".") || issue.message).join(", ")}.`);
  const unsent = (card.actions ?? []).filter((name) => !admitted.has(name));
  if (unsent.length > 0) throw new InternalError(`The staged act's card <${card.component}> declares ${unsent.join(", ")}, which no prop.action of it admits.`);
}

/**
 * The surface for a staged act, composed from its row: a `StagedAct` over its
 * preview lines, or the app's own `card` (`MCP-37`), read against `catalog`
 * (the base one where none is given) before it is sent.
 */
export function composeStagedAct(view: StagedActView, catalog: Catalog = BASE_CATALOG, card?: StagedActCard): A2uiServerMessage[] {
  if (card !== undefined) checkStagedActCard(card, catalog);
  const messages: A2uiServerMessage[] = [{
    version: A2UI_VERSION,
    createSurface: { surfaceId: stagedActSurfaceId(view.staged_id), catalogId: catalog.id, components: stagedActComponents(view, undefined, card), dataModel: { answer: {} } },
  }];
  const read = catalog.read(messages);
  if ("refusal" in read) throw new InternalError(`The staged act's surface falls outside the catalog (${read.refusal.code} at ${read.refusal.path}).`);
  return messages;
}

/**
 * A staged act's components from its row: the `StagedAct` root, or the
 * app's `card` with its props merged over the base ones, and its preview
 * lines. `fields` names the component holding its editable fields, where it
 * has any (`MCP-36`).
 */
export function stagedActComponents(view: StagedActView, fields?: string, card?: StagedActCard): SurfaceComponent[] {
  const lines = fitPreview(view.preview).map((text, index): SurfaceComponent => ({ id: `line_${String(index)}`, component: "Text", text }));
  return [
    {
      id: "root",
      component: card?.component ?? "StagedAct",
      title: view.title,
      consequence: view.consequence,
      approveLabel: view.approve_label,
      denyLabel: view.deny_label,
      irreversible: view.irreversible,
      state: view.state,
      ...(view.outcome === undefined ? {} : { outcome: view.outcome }),
      ...(lines.length === 0 ? {} : { preview: "preview" }),
      ...card?.props,
      ...(fields === undefined ? {} : { fields }),
    },
    ...(lines.length === 0 ? [] : [{ id: "preview", component: "Column", children: lines.map((line) => line.id) }, ...lines]),
  ];
}

/**
 * A staged act's decision from its surface's action: the staged id and
 * approve or deny. The app then runs its own confirm path with them, which
 * holds the act's checks (lapsed, superseded, already confirmed); nothing in
 * the message is read beyond the two.
 */
export function stagedActDecision(message: A2uiActionMessage): { staged_id: string; decision: "approve" | "deny" } {
  const { name, surfaceId } = message.action;
  if (!surfaceId.startsWith(STAGED_ACT_SURFACE_PREFIX) || (name !== "approve" && name !== "deny")) {
    throw new InvalidInput([{ path: "action", code: "not_a_staged_act", message: "This action does not decide a staged act." }]);
  }
  return { staged_id: surfaceId.slice(STAGED_ACT_SURFACE_PREFIX.length), decision: name };
}
