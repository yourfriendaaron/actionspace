/**
 * Editable act fields (`MCP-36`): a staged act's surface shows some of the
 * act's input fields as controls, the person adjusts them, and the server
 * stages the act again with the adjusted input. Nothing the client sends
 * patches a staged row.
 *
 * - **The capability opts its fields in** with `defineEditableAct`, beside
 *   its own definition in the app's repository: each field a path into the
 *   capability's input and one of `ask_fields`' kinds (`actField.*`), drawn
 *   with the base catalog's inputs, whose props are the catalog's safe types.
 *   A path the input schema does not hold is refused when the module loads.
 * - **The surface is an interaction record** (`issueStagedActEdit`): the
 *   staged row's view, each act's input as staged and each select's issued
 *   options. A field shows only where its path is present in the staged
 *   input, so it never builds an act of a shape the person was not shown.
 * - **An edit is read against that record** (`reviseStagedAct`), through
 *   the action path (`MCP-35`): only bound keys, only issued options, each
 *   value of its kind, and the adjusted input must pass the capability's own
 *   input schema. The caller must hold the act's scope. The app's `restage`
 *   then stages it again through its own staging, so it is admitted and
 *   previewed again from the record. The record is answered first, in the
 *   caller's unit, and a restage that fails throws inside that unit, so its
 *   rollback leaves the record open: the PostgreSQL store and the memory one
 *   both hold to the unit.
 * - **The surface stays inside the catalog** at any staging the editor
 *   takes: each act's fields are grouped in a column of their own, a label
 *   is cut to the catalog's bound, the preview is cut and stored as the
 *   plain surface draws it (`fitPreview`), and a select offers at most
 *   `OPTIONS_MAX` records, the one the act holds always among them. A
 *   staging whose fields no surface holds is refused when it is shown.
 * - **An approve confirms only what was previewed** (`readStagedActDecision`):
 *   while a staging's edit record is open, a decision must come from that
 *   surface carrying every value it was composed with; any other approve,
 *   and a confirm with no surface (`requireEditsApplied`), is refused. A
 *   revised or superseded surface, an edit that lost a race included, is
 *   `410 superseded` naming the surface that replaced it (`surface_id`),
 *   an expired one `410 expired`. An app action its card declares is
 *   checked against the surface alone (`MCP-37`).
 */
import { z } from "zod";
import { canonicalize } from "../canonical.js";
import { Conflict, Forbidden, Gone, InternalError, InvalidInput, NotFound } from "../errors.js";
import type { ProblemIssue } from "../errors.js";
import type { UnitHandle } from "../ports.js";
import type { A2uiActionMessage } from "./a2ui.js";
import { IsoDate } from "./a2ui.js";
import { FIELDS_MAX, TEXT_FIELD_MAX } from "./builtins.js";
import type { FieldKind } from "./builtins.js";
import type { A2uiServerMessage, AnswerValue, Catalog, SurfaceComponent } from "./catalog.js";
import { answerValueRefusal, BASE_CATALOG, COMPONENT_NAME_PATTERN, COMPONENTS_MAX, isAppActionName, OPTIONS_MAX, TEXT_CEILING } from "./catalog.js";
import { checkStagedActCard, composeStagedAct, STAGED_ACT_SURFACE_PREFIX, StagedActCardSchema, stagedActComponents, stagedActDecision, StagedActView } from "./compose.js";
import type { StagedActCard } from "./compose.js";
import { defineInteraction } from "./define.js";
import { fitPreview } from "./preview.js";
import type { Interaction, RecordLabels } from "./define.js";
import { INTERACTION_ID_PATTERN, INTERACTION_NAME_PATTERN, RecordId } from "./interaction.js";
import type { InteractionRecord, InteractionResult, InteractionStore } from "./interaction.js";
import { answerInteraction, INTERACTION_RESOURCE, issueInteraction } from "./issue.js";

/** The interaction an editable staged act's surface is stored as. */
export const ACT_EDIT_INTERACTION = "edit_staged_act";
/** The apply button's words, where the app names none: the app's, never the model's. */
export const ACT_EDIT_APPLY = "Apply changes";
/** A field's key: short, so `a<position>_<key>` fits an answer key. */
const FIELD_KEY = /^[a-z][a-z0-9_]{0,23}$/;
const LABEL_MAX = 200;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** One editable field of an act: a path into the capability's input, a kind, and the app's label. */
export interface ActField {
  /** One of `ask_fields`' kinds, or `custom`: the app's own component (`actField.custom`). */
  readonly kind: FieldKind | "custom";
  readonly path: readonly string[];
  readonly label: string;
  readonly required: boolean;
  /** `text`: the longest value. `number`: the bounds. `date`: the bounds, as dates. */
  readonly max?: number | string;
  readonly min?: number | string;
  /** `custom`: the app's component, in the editor's catalog, that takes a `value` binding. */
  readonly component?: string;
  /** `custom`: the component's other props, the app's own values. */
  readonly props?: Readonly<Record<string, unknown>>;
  /** `custom`: the schema the field's value meets before the capability's input schema. */
  readonly value?: z.ZodType;
}

const ISSUED = new WeakSet<ActField>();
/** Props a custom field's component takes from the core: the app's `props` may not set them. */
const CUSTOM_OWN = ["id", "component", "value"];

function field(
  kind: ActField["kind"],
  path: string,
  label: string,
  required: boolean,
  bounds: { min?: number | string; max?: number | string } = {},
  custom: Pick<ActField, "component" | "props" | "value"> = {},
): ActField {
  if (typeof label !== "string" || label.trim() === "" || label.length > LABEL_MAX || CONTROL.test(label)) {
    throw new InternalError(`An editable field's label is plain text of 1 to ${String(LABEL_MAX)} characters; "${String(label)}" is not.`);
  }
  const segments = typeof path === "string" ? path.split(".") : [];
  if (segments.length === 0 || segments.some((segment) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(segment))) {
    throw new InternalError(`An editable field's path names input keys joined by dots; "${String(path)}" does not.`);
  }
  const made: ActField = Object.freeze({
    kind,
    path: Object.freeze(segments),
    label,
    required,
    ...(bounds.min === undefined ? {} : { min: bounds.min }),
    ...(bounds.max === undefined ? {} : { max: bounds.max }),
    ...(custom.component === undefined ? {} : { component: custom.component }),
    ...(custom.props === undefined ? {} : { props: Object.freeze({ ...custom.props }) }),
    ...(custom.value === undefined ? {} : { value: custom.value }),
  });
  ISSUED.add(made);
  return made;
}

/** The kinds an editable field takes: `ask_fields`' kinds, each drawn with a base catalog input, and the app's own (`custom`). */
export const actField = {
  /** Plain text, at most `max` characters (500 where none is given, at most `TEXT_CEILING`). */
  text: (path: string, label: string, options: { max?: number; required?: boolean } = {}) =>
    field("text", path, label, options.required ?? true, { max: Math.min(options.max ?? TEXT_FIELD_MAX, TEXT_CEILING) }),
  number: (path: string, label: string, options: { min?: number; max?: number; required?: boolean } = {}) =>
    field("number", path, label, options.required ?? true, { ...(options.min === undefined ? {} : { min: options.min }), ...(options.max === undefined ? {} : { max: options.max }) }),
  /** A calendar date, YYYY-MM-DD, within optional bounds. */
  date: (path: string, label: string, options: { earliest?: string; latest?: string; required?: boolean } = {}) => {
    for (const bound of [options.earliest, options.latest]) {
      if (bound !== undefined && !IsoDate.safeParse(bound).success) throw new InternalError(`A date field's bound is YYYY-MM-DD; "${bound}" is not.`);
    }
    return field("date", path, label, options.required ?? true, {
      ...(options.earliest === undefined ? {} : { min: options.earliest }),
      ...(options.latest === undefined ? {} : { max: options.latest }),
    });
  },
  boolean: (path: string, label: string) => field("boolean", path, label, true),
  /** One of the records the app offers for it when it stages the act: the value is the record's id. */
  select: (path: string, label: string, options: { required?: boolean } = {}) => field("select", path, label, options.required ?? true),
  /**
   * The app's own field kind (`MCP-37`): `component` is in the editor's
   * catalog and takes a `value` binding; `props` are its other props, the
   * app's own values. The person's value is read with `value`, then with the
   * capability's input schema (`MCP-36a`); `label` names the field in a
   * refusal.
   */
  custom: (path: string, label: string, options: { component: string; value: z.ZodType; props?: Readonly<Record<string, unknown>>; required?: boolean }) => {
    if (typeof options.component !== "string" || !COMPONENT_NAME_PATTERN.test(options.component)) {
      throw new InternalError(`A custom field's component is a component name; "${String(options.component)}" is not.`);
    }
    if (!(options.value instanceof z.ZodType)) throw new InternalError(`Custom field "${label}" reads its value with a zod schema.`);
    const own = Object.keys(options.props ?? {}).filter((name) => CUSTOM_OWN.includes(name));
    if (own.length > 0) throw new InternalError(`Custom field "${label}"'s props may not set ${own.join(", ")}: the editor composes them.`);
    return field("custom", path, label, options.required ?? true, {}, {
      component: options.component,
      value: options.value,
      ...(options.props === undefined ? {} : { props: options.props }),
    });
  },
} as const;

/** A capability's editable fields, by key. */
export interface EditableAct {
  readonly capability: string;
  /** The scope the act's capability requires, if any: a caller without it may not stage the act again. */
  readonly required_scope: string | undefined;
  readonly input: z.ZodType;
  readonly fields: Readonly<Record<string, ActField>>;
}

const defOf = (schema: unknown): Record<string, unknown> | undefined => {
  const def = (schema as { _zod?: { def?: unknown } } | undefined)?._zod?.def;
  return typeof def === "object" && def !== null ? (def as Record<string, unknown>) : undefined;
};

/** Whether `path` reaches a value in `schema`: through objects, optionals, defaults, nullables, unions and pipes. */
function schemaHolds(schema: unknown, path: readonly string[]): boolean {
  const def = defOf(schema);
  if (def === undefined) return false;
  if (path.length === 0) return true;
  switch (def["type"]) {
    case "object": {
      const shape = def["shape"] as Record<string, unknown>;
      return Object.hasOwn(shape, path[0]!) && schemaHolds(shape[path[0]!], path.slice(1));
    }
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
      return schemaHolds(def["innerType"], path);
    case "pipe":
      return schemaHolds(def["in"], path);
    case "union":
      return (def["options"] as unknown[]).some((option) => schemaHolds(option, path));
    default:
      return false;
  }
}

/**
 * Opts some of `capability`'s input fields into its staged act's surface
 * (`MCP-36`). Each is built with `actField` and its path must reach a value
 * in the capability's input schema; anything else is refused here, when
 * the app's module loads. `identity` names the input paths that say which
 * act this is, such as the message a forward sends: a field on one, or
 * under one, is refused, so an edit changes how the act is done and never
 * which act it is.
 */
export function defineEditableAct(
  capability: { readonly name: string; readonly required_scope?: string | undefined; readonly input: z.ZodType },
  fields: Record<string, ActField>,
  options: { readonly identity?: readonly string[] } = {},
): EditableAct {
  if (!INTERACTION_NAME_PATTERN.test(capability.name)) throw new InternalError(`"${capability.name}" is not a capability name.`);
  const entries = Object.entries(fields);
  if (entries.length === 0 || entries.length > FIELDS_MAX) throw new InternalError(`${capability.name} opts in 1 to ${String(FIELDS_MAX)} fields.`);
  const identity = (options.identity ?? []).map((path) => {
    const segments = path.split(".");
    if (!schemaHolds(capability.input, segments)) throw new InternalError(`${capability.name}'s input holds no "${path}" for its identity.`);
    return segments;
  });
  const paths = new Set<string>();
  for (const [key, each] of entries) {
    const under = identity.find((segments) => segments.every((segment, index) => each.path[index] === segment));
    if (under !== undefined) throw new InternalError(`${capability.name}'s field "${key}" edits "${each.path.join(".")}", which is under its identity "${under.join(".")}".`);
    if (!FIELD_KEY.test(key)) throw new InternalError(`${capability.name}'s editable field key "${key}" is not snake_case of at most 24 characters.`);
    if (!ISSUED.has(each)) throw new InternalError(`${capability.name}'s field "${key}" is not built with actField.*.`);
    const joined = each.path.join(".");
    if (paths.has(joined)) throw new InternalError(`${capability.name} opts "${joined}" in twice.`);
    paths.add(joined);
    if (!schemaHolds(capability.input, each.path)) throw new InternalError(`${capability.name}'s input holds no "${joined}" for field "${key}".`);
  }
  return Object.freeze({ capability: capability.name, required_scope: capability.required_scope, input: capability.input, fields: Object.freeze({ ...fields }) });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function readPath(value: unknown, path: readonly string[]): unknown {
  let at: unknown = value;
  for (const segment of path) {
    if (!isRecord(at) || !Object.hasOwn(at, segment)) return undefined;
    at = at[segment];
  }
  return at;
}

/** A copy of `value` with `path` set to `next`, or removed where `next` is `undefined`. */
function writePath(value: Record<string, unknown>, path: readonly string[], next: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  const copy = { ...value };
  if (rest.length === 0) {
    if (next === undefined) delete copy[head!];
    else copy[head!] = next;
    return copy;
  }
  copy[head!] = writePath(isRecord(value[head!]) ? (value[head!] as Record<string, unknown>) : {}, rest, next);
  return copy;
}

/**
 * One act of a staging as the record keeps it: its capability, its input as
 * staged, and each select's offered records. `issueStagedActEdit` takes any
 * number of records for a select and keeps the first `OPTIONS_MAX`, the one
 * the act holds always among them.
 */
export const StagedActInput = z.strictObject({
  capability: z.string().regex(INTERACTION_NAME_PATTERN),
  input: z.record(z.string(), z.json()),
  choices: z.record(z.string().regex(FIELD_KEY), z.array(RecordId).min(1).max(OPTIONS_MAX)).optional(),
});
export type StagedActInput = z.infer<typeof StagedActInput>;

/** The most acts one staging's edit surface takes. */
const ACTS_MAX = 20;
/** `card`: the app's own staged-act card, where it shows one; its `actions` are the app actions the record admits. */
const EditInput = z.strictObject({ view: StagedActView, acts: z.array(StagedActInput).min(1).max(ACTS_MAX), card: StagedActCardSchema.optional() });
type EditInput = z.infer<typeof EditInput>;

/** What a revision resumes with: the staging it revises, and each act's adjusted input, checked. */
export interface ActEdit {
  readonly kind: "act_edit";
  readonly staged_id: string;
  readonly acts: readonly { readonly capability: string; readonly input: Record<string, unknown> }[];
  /** The answer keys whose value moved. */
  readonly changed: readonly string[];
}

/** An app's editor: its editable acts, the interaction their surfaces are stored as, and the catalog they read against. */
export interface ActEditor {
  readonly acts: ReadonlyMap<string, EditableAct>;
  readonly interaction: Interaction;
  readonly catalog: Catalog;
}

const answerKey = (position: number, key: string): string => `a${String(position)}_${key}`;
const check = (code: string, message: string) => ({ message, params: { code }, abort: true });
const blank = (each: unknown) => each === undefined || each === null || each === "";

const KIND_CHECKS: Record<FieldKind, (field: ActField) => [(each: unknown) => boolean, ReturnType<typeof check>]> = {
  text: (f) => [(each) => typeof each === "string" && each.length <= Number(f.max ?? TEXT_FIELD_MAX) && !CONTROL.test(each.replace(/[\t\n]/g, "")), check("not_text", "Plain text, within the field's length.")],
  number: (f) => [
    (each) => typeof each === "number" && Number.isFinite(each) && (f.min === undefined || each >= Number(f.min)) && (f.max === undefined || each <= Number(f.max)),
    check("not_a_number", "A number within the field's bounds."),
  ],
  date: (f) => [
    (each) => typeof each === "string" && IsoDate.safeParse(each).success && (f.min === undefined || each >= String(f.min)) && (f.max === undefined || each <= String(f.max)),
    check("not_a_date", "A date, YYYY-MM-DD, within the field's bounds."),
  ],
  boolean: () => [(each) => typeof each === "boolean", check("not_a_boolean", "Yes or no.")],
  // The action path already mapped the option key to the record id it was issued for.
  select: () => [(each) => typeof each === "string", check("required", "Pick one.")],
};

function fieldSchema(each: ActField): z.ZodType {
  const needed = z.any().refine((value) => !(each.required && blank(value)), check("required", "This value is needed."));
  if (each.kind === "custom") {
    // The app's schema reads the value, and its own issues are the refusal's, under the field's key.
    const schema = each.value!;
    return needed.superRefine((value, ctx) => {
      if (blank(value)) return;
      // Any JSON the app's schema takes, within the interaction ceilings (`MCP-37`).
      const refused = answerValueRefusal(value);
      if (refused !== undefined) {
        ctx.addIssue({ code: "custom", message: refused.message, params: { code: refused.code } });
        return;
      }
      const parsed = schema.safeParse(value);
      if (parsed.success) return;
      // A custom issue names its refusal in `params.code`; any other carries zod's own code.
      for (const issue of parsed.error.issues) {
        const named = (issue as { params?: { code?: unknown } }).params?.code;
        ctx.addIssue({ code: "custom", message: issue.message, path: issue.path, params: { code: typeof named === "string" ? named : issue.code } });
      }
    });
  }
  const [valid, refusal] = KIND_CHECKS[each.kind](each);
  return needed.refine((value) => blank(value) || valid(value), refusal);
}

/** What a field takes, in words, for a refusal that names its bound. */
function boundOf(each: ActField): string {
  const range = each.min === undefined && each.max === undefined ? "" : ` from ${String(each.min ?? "any")} to ${String(each.max ?? "any")}`;
  switch (each.kind) {
    case "text":
      return `plain text of at most ${String(each.max ?? TEXT_FIELD_MAX)} characters.`;
    case "number":
      return `a number${range}.`;
    case "date":
      return `a date, YYYY-MM-DD${range}.`;
    case "boolean":
      return "yes or no.";
    case "select":
      return "a record id.";
    case "custom":
      return "a value its field takes.";
  }
}

/** Each field the staged act shows: where its path is present in the staged input. */
function shownFields(editor: ReadonlyMap<string, EditableAct>, acts: readonly StagedActInput[]): { position: number; key: string; field: ActField; act: StagedActInput }[] {
  const shown: { position: number; key: string; field: ActField; act: StagedActInput }[] = [];
  acts.forEach((act, position) => {
    const editable = editor.get(act.capability);
    if (editable === undefined) return;
    for (const [key, each] of Object.entries(editable.fields)) {
      if (readPath(act.input, each.path) !== undefined) shown.push({ position, key, field: each, act });
    }
  });
  return shown;
}

/** The positions of the acts that show a field, in order. */
const groupsOf = (shown: ReturnType<typeof shownFields>): number[] => [...new Set(shown.map((each) => each.position))];

/** A field's label among several acts': the act's number kept, the label cut to the catalog's bound. */
function numbered(label: string, position: number): string {
  const suffix = `, change ${String(position + 1)}`;
  return `${label.slice(0, LABEL_MAX - suffix.length)}${suffix}`;
}

/** The components an edit surface composes: the staged act's own, the edit column and apply button, each act's column where several show fields, and the controls. */
function editComponentCount(view: StagedActView, shown: ReturnType<typeof shownFields>): number {
  const groups = groupsOf(shown).length;
  return stagedActComponents(view, "edit").length + 2 + (groups > 1 ? groups : 0) + shown.length;
}

/**
 * Each select's offered records cut to `OPTIONS_MAX`, in the app's order,
 * the one the act holds always among them: the surface offers no more than
 * a select carries, whatever the app's directory holds.
 */
function offeredActs(editor: ReadonlyMap<string, EditableAct>, acts: readonly StagedActInput[]): StagedActInput[] {
  return acts.map((act) => {
    const editable = editor.get(act.capability);
    if (act.choices === undefined || editable === undefined) return act;
    const choices = Object.fromEntries(Object.entries(act.choices).map(([key, ids]) => {
      const each = editable.fields[key];
      const held = each?.kind === "select" ? readPath(act.input, each.path) : undefined;
      const all = [...new Set([...ids, ...(typeof held === "string" ? [held] : [])])];
      if (all.length <= OPTIONS_MAX) return [key, all];
      const kept = new Set(all.filter((id) => id !== held).slice(0, typeof held === "string" ? OPTIONS_MAX - 1 : OPTIONS_MAX));
      return [key, all.filter((id) => id === held || kept.has(id))];
    }));
    return { ...act, choices };
  });
}

/** Where a zod issue on an adjusted input falls: the shown field whose path it is under, else the act as a whole. */
function issuePath(shown: ReturnType<typeof shownFields>, position: number, path: readonly PropertyKey[]): string {
  const at = path.map(String);
  const under = (outer: readonly string[], inner: readonly string[]) => outer.every((segment, index) => inner[index] === segment);
  const match = at.length === 0 ? undefined : shown.find((each) => each.position === position && (under(each.field.path, at) || under(at, each.field.path)));
  return match === undefined ? `context.${answerKey(position, "input")}` : `context.${answerKey(position, match.key)}`;
}

/**
 * The app's editor over its editable acts (`MCP-36`): one per app, passed to
 * `issueStagedActEdit` when it stages and to `reviseStagedAct` and
 * `readStagedActDecision` when the person edits or decides. `apply_label` is the
 * apply button's words.
 */
export function defineActEditor(options: { acts: readonly EditableAct[]; catalog?: Catalog; apply_label?: string }): ActEditor {
  const acts = new Map<string, EditableAct>();
  const catalog = options.catalog ?? BASE_CATALOG;
  for (const act of options.acts) {
    if (acts.has(act.capability)) throw new InternalError(`The editor names ${act.capability} twice.`);
    acts.set(act.capability, act);
    for (const [key, each] of Object.entries(act.fields)) {
      if (each.kind !== "custom") continue;
      const value = catalog.components.get(each.component!)?.props["value"];
      if (value?.kind !== "binding") {
        throw new InternalError(`${act.capability}'s field "${key}" draws <${each.component!}>, which catalog ${catalog.id} does not hold with a value binding.`);
      }
    }
  }
  const applyLabel = options.apply_label ?? ACT_EDIT_APPLY;
  const interaction = defineInteraction({
    name: ACT_EDIT_INTERACTION,
    title: "Adjust a staged act",
    description: "The person adjusts a staged act's fields. Issued by the app when it stages an act, never offered to a model.",
    input: EditInput,
    refs: (input: EditInput) =>
      shownFields(acts, input.acts).flatMap(({ key, field: each, act }) => {
        if (each.kind !== "select") return [];
        const current = readPath(act.input, each.path);
        return [...(typeof current === "string" ? [current] : []), ...(act.choices?.[key] ?? [])];
      }),
    compose: (input: EditInput, kit) => {
      const shown = shownFields(acts, input.acts);
      if (shown.length === 0) throw new InternalError("An editable staged act shows no field.");
      const positions = groupsOf(shown);
      const many = positions.length > 1;
      const answer: Record<string, AnswerValue> = {};
      const controls = shown.map(({ position, key, field: each, act }): SurfaceComponent => {
        const bound = answerKey(position, key);
        const id = `field_${bound}`;
        const label = many ? numbered(each.label, position) : each.label;
        const current = readPath(act.input, each.path);
        const value = kit.bind(bound);
        switch (each.kind) {
          case "text":
            answer[bound] = typeof current === "string" ? current : null;
            return { id, component: "TextField", label, value, maxLength: Number(each.max ?? TEXT_FIELD_MAX), required: each.required };
          case "number":
            answer[bound] = typeof current === "number" ? current : null;
            return {
              id, component: "NumberField", label, value, required: each.required,
              ...(each.min === undefined ? {} : { min: each.min }), ...(each.max === undefined ? {} : { max: each.max }),
            };
          case "date":
            answer[bound] = typeof current === "string" ? current : null;
            return { id, component: "DatePicker", label, mode: "single", value, ...(each.min === undefined ? {} : { min: each.min }), ...(each.max === undefined ? {} : { max: each.max }) };
          case "boolean":
            answer[bound] = current === true;
            return { id, component: "Toggle", label, value };
          case "select": {
            // The app's order, so an option keeps its place across stagings; the held value joins it if the app no longer lists it.
            const ids = [...new Set([...(act.choices?.[key] ?? []), ...(typeof current === "string" ? [current] : [])])];
            const offered = ids.map((record) => ({ record, option: kit.option(record) }));
            answer[bound] = offered.find((each) => each.record === current)?.option.value ?? null;
            return { id, component: "Select", label, options: offered.map((each) => each.option), value, required: each.required };
          }
          case "custom":
            // Seeded from the staged input, which the issue already read with the field's own schema.
            answer[bound] = (current ?? null) as AnswerValue;
            return { id, component: each.component!, ...each.props, value };
        }
      });
      // One act's fields sit straight in the edit column; several acts' each sit in a column of their own, so no column passes `CHILDREN_MAX`.
      const groups = many
        ? positions.map((position): SurfaceComponent => ({
          id: `act_${String(position)}`,
          component: "Column",
          children: shown.flatMap((each, index) => (each.position === position ? [controls[index]!.id] : [])),
        }))
        : [];
      return {
        components: [
          ...stagedActComponents(input.view, "edit", input.card as StagedActCard | undefined),
          { id: "edit", component: "Column", children: [...(many ? groups : controls).map((each) => each.id), "apply"] },
          ...groups,
          ...controls,
          { id: "apply", component: "Button", label: applyLabel, kind: "secondary", action: { event: { name: "submit" } } },
        ],
        answer,
      };
    },
    answer: (input: EditInput) =>
      z.strictObject(Object.fromEntries(shownFields(acts, input.acts).map(({ position, key, field: each }) => [answerKey(position, key), fieldSchema(each).optional()]))),
    resume: (values, input: EditInput): InteractionResult => {
      const given = values as Record<string, unknown>;
      const shown = shownFields(acts, input.acts);
      const changed: string[] = [];
      const issues: ProblemIssue[] = [];
      const adjusted = input.acts.map((act, position) => {
        const editable = acts.get(act.capability);
        if (editable === undefined) return { capability: act.capability, input: act.input };
        let next: Record<string, unknown> = act.input;
        for (const { key, field: each } of shown.filter((entry) => entry.position === position)) {
          const bound = answerKey(position, key);
          if (!Object.hasOwn(given, bound)) continue;
          const value = blank(given[bound]) ? undefined : given[bound];
          if (canonicalize(value ?? null) !== canonicalize(readPath(act.input, each.path) ?? null)) changed.push(bound);
          next = writePath(next, each.path, value);
        }
        // `MCP-36a`: the adjusted input meets the capability's own input schema.
        const parsed = editable.input.safeParse(next);
        if (!parsed.success) {
          for (const issue of parsed.error.issues) issues.push({ path: issuePath(shown, position, issue.path), code: issue.code, message: issue.message });
          return { capability: act.capability, input: next };
        }
        return { capability: act.capability, input: parsed.data as Record<string, unknown> };
      });
      if (issues.length > 0) throw new InvalidInput(issues);
      return { kind: "act_edit", staged_id: input.view.staged_id, acts: adjusted, changed } as unknown as InteractionResult;
    },
  });
  return Object.freeze({ acts, interaction, catalog });
}

/**
 * A staged act's surface (`MCP-36`): where a field the editor declares is
 * present in a staged act's input, an interaction record of the staging
 * and its fields, stored in `context_id` (superseding any open one there);
 * otherwise the plain `StagedAct` surface `composeStagedAct` gives, with no
 * record. `records` labels every record a select offers or holds. A
 * staging of more than 20 acts, or whose fields need more components than
 * the catalog lets one surface hold, is `422 staging_too_large`.
 */
export async function issueStagedActEdit(args: {
  store: InteractionStore;
  unit: UnitHandle;
  editor: ActEditor;
  subject: string;
  context_id: string;
  view: StagedActView;
  acts: readonly StagedActInput[];
  records: RecordLabels;
  now: Date;
  ttl_seconds?: number;
  /** The app's own card for the surface, in the editor's catalog (`MCP-37`); the base `StagedAct` where none is given. */
  card?: StagedActCard;
}): Promise<{ surface: A2uiServerMessage[]; interaction_id: string | null }> {
  const shown = shownFields(args.editor.acts, args.acts);
  if (shown.length === 0) return { surface: composeStagedAct(args.view, args.editor.catalog, args.card), interaction_id: null };
  if (args.card !== undefined) checkStagedActCard(args.card, args.editor.catalog);
  // A field is seeded with the staged value, so one its own field would refuse is the app's staging to fix, named here.
  const unfit = shown.flatMap(({ position, field: each, act }) => {
    const parsed = fieldSchema(each).safeParse(readPath(act.input, each.path));
    if (parsed.success) return [];
    // A custom field's bound is the app's schema and the ceilings, so its refusal names which.
    const why = each.kind === "custom" ? `${boundOf(each)} ${parsed.error.issues[0]?.message ?? ""}`.trim() : boundOf(each);
    return [{ path: `acts.${String(position)}.input.${each.path.join(".")}`, code: "staged_value_unfit", message: `"${each.label}" cannot show the staged value: ${why}` }];
  });
  if (unfit.length > 0) throw new InvalidInput(unfit);
  // The view is stored as the surface draws it, so a long line is cut here as on the plain surface.
  const view: StagedActView = { ...args.view, preview: fitPreview(args.view.preview) };
  const needed = editComponentCount(view, shown);
  if (args.acts.length > ACTS_MAX || needed > COMPONENTS_MAX) {
    throw new InvalidInput([{
      path: "acts",
      code: "staging_too_large",
      message: `One surface shows at most ${String(ACTS_MAX)} acts and ${String(COMPONENTS_MAX)} components; these acts' fields need ${String(needed)}. Stage fewer acts at once.`,
    }]);
  }
  const record = await issueInteraction({
    store: args.store,
    unit: args.unit,
    catalog: args.editor.catalog,
    interaction: args.editor.interaction,
    subject: args.subject,
    context_id: args.context_id,
    input: { view, acts: offeredActs(args.editor.acts, args.acts), ...(args.card === undefined ? {} : { card: storedCard(args.card) }) },
    records: args.records,
    now: args.now,
    ...(args.ttl_seconds === undefined ? {} : { ttl_seconds: args.ttl_seconds }),
  });
  return { surface: record.spec.surface as unknown as A2uiServerMessage[], interaction_id: record.id };
}

/** A card as its record keeps it: JSON, with a key left out where the app gave none. */
function storedCard(card: StagedActCard): StagedActCard {
  return {
    component: card.component,
    ...(card.props === undefined ? {} : { props: card.props }),
    ...(card.actions === undefined ? {} : { actions: card.actions }),
  };
}

/** The edit record behind a surface id, the caller's: anything else is one the caller cannot see. */
async function editRecord(store: InteractionStore | undefined, unit: UnitHandle, subject: string, id: string) {
  const record = store !== undefined && INTERACTION_ID_PATTERN.test(id) ? await store.get(unit, id) : undefined;
  if (record === undefined || record.subject !== subject || record.tool !== ACT_EDIT_INTERACTION) throw new NotFound(INTERACTION_RESOURCE, id);
  return record;
}

/**
 * `410 superseded` for an edit record a newer surface replaced (`MCP-36b`),
 * carrying as `surface_id` the newest edit surface still open in its context,
 * the one the app retries against, where there is one.
 */
async function supersededBy(store: InteractionStore, unit: UnitHandle, record: InteractionRecord, now: Date, detail: string): Promise<Gone> {
  const open = await store.issued(unit, { subject: record.subject, context_id: record.context_id, now });
  const newest = open
    .filter((each) => each.tool === ACT_EDIT_INTERACTION && each.id !== record.id && each.issued_at >= record.issued_at)
    .sort((a, b) => b.issued_at.getTime() - a.issued_at.getTime())[0];
  return new Gone(detail, "superseded", newest === undefined ? undefined : { surface_id: newest.id });
}

/**
 * Takes the person's edit of a staged act (`MCP-36`): the surface's
 * `submit`, read against its record. Once the record is answered, in the
 * caller's unit, `restage` stages the act again through the app's own
 * staging with the checked edit, and supersedes the staging it revises.
 * The same edit again replays and stages nothing. Given `context_id`, an
 * edit record issued in any other context is `404`, as `answerInteraction`
 * holds an answer to its conversation.
 */
export async function reviseStagedAct<R>(args: {
  store: InteractionStore;
  unit: UnitHandle;
  editor: ActEditor;
  subject: string;
  /** The context the caller's surface was issued in, as `issueStagedActEdit` was given it. */
  context_id?: string;
  /** The caller's scopes: each editable act's own is needed to stage it again. */
  scopes: readonly string[];
  message: A2uiActionMessage;
  now: Date;
  restage: (edit: ActEdit) => Promise<R>;
}): Promise<{ edit: ActEdit; restaged: R | null; replayed: boolean }> {
  const { name, surfaceId } = args.message.action;
  if (name !== "submit") throw new InvalidInput([{ path: "action.name", code: "not_an_edit", message: "This action does not edit a staged act." }]);
  const record = await editRecord(args.store, args.unit, args.subject, surfaceId);
  if (args.context_id !== undefined && record.context_id !== args.context_id) throw new NotFound(INTERACTION_RESOURCE, surfaceId);
  const input = EditInput.parse(record.spec.input);
  for (const act of input.acts) {
    const editable = args.editor.acts.get(act.capability);
    if (editable?.required_scope !== undefined && !args.scopes.includes(editable.required_scope)) throw new Forbidden("missing_scope", "The caller may not take this act.");
  }
  const replaced = "A newer version of this act replaced it. Nothing was changed.";
  if (record.status === "superseded") throw await supersededBy(args.store, args.unit, record, args.now, replaced);
  if (record.status === "issued" && record.expires_at <= args.now) throw new Gone("This act's surface expired. Nothing was changed.", "expired");
  // The record is answered first, in one conditional write, so of two
  // concurrent edits one stages; the restage's own issue then supersedes
  // the rest of the context. A refused restage throws inside the unit,
  // which rolls the answer back with it.
  let answered: Awaited<ReturnType<typeof answerInteraction>>;
  try {
    answered = await answerInteraction({
      store: args.store, unit: args.unit, interactions: [args.editor.interaction], subject: args.subject,
      ...(args.context_id === undefined ? {} : { context_id: args.context_id }), message: args.message, now: args.now,
    });
  } catch (error) {
    // `MCP-36b`: an edit record answered with another edit is the surface that
    // edit replaced, whether it lost the race or came after; by the time the
    // conditional write refuses it, the winner's unit, restage included, is done.
    if (error instanceof Conflict) throw await supersededBy(args.store, args.unit, record, args.now, replaced);
    throw error;
  }
  const { answer, replayed } = answered;
  const edit = answer as unknown as ActEdit;
  return { edit, restaged: replayed ? null : await args.restage(edit), replayed };
}


/**
 * Refuses a decision that does not come from a staging's editable surface
 * while its edit record is open (`MCP-36c`): the person may have changed a
 * value there without applying it, so a confirm by staged id alone, or an
 * approve of the plain surface, is `409 edits_not_applied`. A staging with
 * no editable field has no record, and nothing here refuses it.
 */
export async function requireEditsApplied(args: {
  /** The app's interaction store; an app without one has no edit records. */
  store: InteractionStore | undefined;
  unit: UnitHandle;
  subject: string;
  /** The context the app issues its staging surfaces in. */
  context_id: string;
  staged_id: string;
  now: Date;
}): Promise<void> {
  if (args.store === undefined) return;
  const open = await args.store.issued(args.unit, { subject: args.subject, context_id: args.context_id, now: args.now });
  if (open.some((record) => record.tool === ACT_EDIT_INTERACTION && EditInput.parse(record.spec.input).view.staged_id === args.staged_id)) {
    throw new Conflict("edits_not_applied", "This act can be adjusted on its surface: confirm it there, with the values it shows. Nothing was done.");
  }
}

/**
 * A staged act's decision from its surface's approve or deny, for the plain
 * surface and the editable one alike (`MCP-36c`). On an editable surface the
 * approve must carry every value the staging was composed with, unchanged:
 * one missing or changing any is `409`, since the person would confirm what
 * the preview did not show. An approve of the plain surface is `409` while
 * the staging's edit record is open (`requireEditsApplied`). A revised or
 * superseded surface is `410 superseded`, an expired one `410 expired`, and
 * an edit record outside `context_id` is `404`. The app's confirm path then
 * holds its own checks.
 *
 * An app action the surface's card declares (`StagedActCard.actions`) comes
 * back as `{ staged_id, decision: <name> }`, checked against the surface
 * alone: issued to this subject in `context_id`, neither superseded nor
 * expired, and carrying no values. The act's state is never read, so an
 * action such as an undo is taken on a surface already approved; the app's
 * route decides what it does, and the core never runs the act (`MCP-37`).
 * An edit surface's actions are its record's; a plain `sta_` surface keeps
 * no record, so it admits the `actions` the app passes, the same list its
 * card declares.
 */
export async function readStagedActDecision(args: {
  /** The app's interaction store; an app without one has only plain staged-act surfaces. */
  store: InteractionStore | undefined;
  unit: UnitHandle;
  subject: string;
  /** The context the app issues its staging surfaces in. */
  context_id: string;
  message: A2uiActionMessage;
  now: Date;
  /** The app actions a plain `sta_` surface's card declares; an edit surface reads its own from its record. */
  actions?: readonly string[];
}): Promise<{ staged_id: string; decision: "approve" | "deny" | (string & {}) }> {
  const { name, surfaceId, context } = args.message.action;
  const noValues = (): void => {
    if (Object.keys(context).length > 0) throw new InvalidInput(Object.keys(context).map((key) => ({ path: `context.${key}`, code: "not_asked", message: "This act shows no such field." })));
  };
  const undeclared = (): never => {
    throw new InvalidInput([{ path: "action.name", code: "action_not_declared", message: "This act's surface declares no such action." }]);
  };
  if (surfaceId.startsWith(STAGED_ACT_SURFACE_PREFIX)) {
    noValues();
    if (name !== "approve" && name !== "deny" && isAppActionName(name)) {
      if (!(args.actions ?? []).includes(name)) return undeclared();
      return { staged_id: surfaceId.slice(STAGED_ACT_SURFACE_PREFIX.length), decision: name };
    }
    const decided = stagedActDecision(args.message);
    if (decided.decision === "approve") await requireEditsApplied({ ...args, staged_id: decided.staged_id });
    return decided;
  }
  if (name === "submit" || name === "cancel") {
    throw new InvalidInput([{ path: "action", code: "not_a_staged_act", message: "This action does not decide a staged act." }]);
  }
  const record = await editRecord(args.store, args.unit, args.subject, surfaceId);
  if (record.context_id !== args.context_id) throw new NotFound(INTERACTION_RESOURCE, surfaceId);
  if (record.status !== "issued") throw await supersededBy(args.store!, args.unit, record, args.now, "A newer version of this act replaced it. Nothing was done.");
  if (record.expires_at <= args.now) throw new Gone("This act's surface expired. Nothing was done.", "expired");
  const input = EditInput.parse(record.spec.input);
  if (name !== "approve" && name !== "deny") {
    if (!(input.card?.actions ?? []).includes(name)) return undeclared();
    noValues();
    return { staged_id: input.view.staged_id, decision: name };
  }
  const extra = Object.keys(context).filter((key) => !Object.hasOwn(record.spec.answers, key));
  if (extra.length > 0) throw new InvalidInput(extra.map((key) => ({ path: `context.${key}`, code: "not_asked", message: "This act shows no such field." })));
  if (name === "approve") {
    const created = (record.spec.surface[0] as { createSurface?: { dataModel?: { answer?: Record<string, unknown> } } }).createSurface;
    const composed = created?.dataModel?.answer ?? {};
    const unapplied = Object.keys(record.spec.answers).some((key) => !Object.hasOwn(context, key) || canonicalize(context[key] ?? null) !== canonicalize(composed[key] ?? null));
    if (unapplied) throw new Conflict("edits_not_applied", "Apply the changes first, then confirm the new version. Nothing was done.");
  }
  return { staged_id: input.view.staged_id, decision: name };
}
