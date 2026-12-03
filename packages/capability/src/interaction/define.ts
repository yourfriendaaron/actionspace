/**
 * `defineInteraction`: how an app gives its agent a way to ask the person
 * something (`MCP-34`). The core's four built-ins (`builtins.ts`) are written
 * with it, and an adopter writes its own the same way, in its own
 * repository, over its own catalog.
 *
 * An interaction names:
 *
 * - `input`: the tool's input, a strict zod object. The model writes it;
 *   records appear in it only as ids the turn expanded from refs (`MCP-28`).
 * - `refs`: the record ids the input names. The app must hold a record of
 *   each for the caller before anything is stored, so only records the turn
 *   showed can be offered (`SEC-21a`).
 * - `compose`: the surface, from the input and the app's own records. The
 *   kit's `option(id)` is the only way a record reaches the surface: a
 *   surface-local key and the record's own label. The composed messages are
 *   read against the catalog before they are stored or sent.
 * - `answer`: the zod schema the person's values meet, with each option key
 *   already mapped back to the record id it stands for.
 * - `resume`: the typed result the turn resumes with.
 */
import type { z } from "zod";
import { InternalError } from "../errors.js";
import type { AnswerValue, SurfaceComponent, SurfaceOption } from "./catalog.js";
import { ANSWER_KEY_PATTERN } from "./catalog.js";
import type { InteractionResult } from "./interaction.js";
import { INTERACTION_NAME_PATTERN } from "./interaction.js";

/** A record as the app shows it on a surface: its own label, and any plain values its components read. */
export type RecordView = { readonly label: string } & Readonly<Record<string, string | number | boolean | null>>;

/** The records an interaction names, by id: the app's own view of each (`DSN-07`). A bare string is a label. */
export type RecordLabels = ReadonlyMap<string, string | RecordView>;

/** The words on an interaction's buttons: the app's, never the model's. */
export const INTERACTION_BUTTONS = {
  submit: "Continue",
  cancel: "Not now",
  yes: "Yes",
  no: "No",
} as const;

const LABEL_LIMIT = 300;

/** What `compose` builds a surface with. */
export interface ComposeKit {
  /** The record behind `id`, as the app views it. Only ids the input's `refs` named are held. */
  record(id: string): RecordView;
  /** The record's own label, cut to fit an option. */
  label(id: string): string;
  /** The record as an option: a surface-local key the stored record maps back to `id`, and its label. */
  option(id: string): SurfaceOption;
  /** A binding into the answer, at `key`. */
  bind(key: string): { "@path": string };
  /**
   * The standard layout: a `Card` holding `question` as a `Heading`, the
   * `body` components, and a row of a primary submit and a secondary cancel
   * button labelled with `buttons` (the app's words).
   */
  card(args: { question: string; body: readonly SurfaceComponent[]; buttons?: { submit: string; cancel: string } }): SurfaceComponent[];
}

/** What `compose` answers: the components (one with id `root`) and the answer's starting values. */
export interface ComposedSurface {
  components: readonly SurfaceComponent[];
  answer?: Readonly<Record<string, AnswerValue>>;
}

/** The result a person's cancel resumes the turn with, where the interaction names no other. */
export const DECLINED = Object.freeze({ kind: "declined" }) as { readonly kind: "declined" };

// The definition's own types are erased behind `unknown` once defined, so a list of interactions with different inputs is one type.
export interface InteractionDefinition<Input extends z.ZodObject = z.ZodObject, Answer = unknown> {
  /** The tool's name, as the model calls it: `snake_case`. */
  readonly name: string;
  /** The tool's title, for people. */
  readonly title: string;
  /** What the model reads to decide when to call it (`MCP-` tool description). */
  readonly description: string;
  readonly input: Input;
  readonly refs?: (input: z.output<Input>) => readonly string[];
  readonly compose: (input: z.output<Input>, kit: ComposeKit) => ComposedSurface;
  readonly answer: (input: z.output<Input>) => z.ZodType<Answer>;
  readonly resume: (answer: Answer, input: z.output<Input>) => InteractionResult;
  /** The result of the person's cancel; `{ kind: "declined" }` where this is left out. */
  readonly cancel?: (input: z.output<Input>) => InteractionResult;
}

/** An interaction, defined: what `defineInteractionTools` registers and `answerInteraction` reads an answer with. */
export type Interaction = InteractionDefinition<z.ZodObject, unknown>;

/** Defines an interaction. Its name and input are checked here, when the app's module loads. */
export function defineInteraction<Input extends z.ZodObject, Answer>(definition: InteractionDefinition<Input, Answer>): Interaction {
  if (!INTERACTION_NAME_PATTERN.test(definition.name)) throw new InternalError(`An interaction's name is snake_case; "${definition.name}" is not.`);
  if (definition.description.trim().length === 0) throw new InternalError(`Interaction ${definition.name} says what it is for.`);
  if ("context_id" in definition.input.shape) throw new InternalError(`Interaction ${definition.name} may not take context_id: the turn sets it.`);
  return Object.freeze({ ...definition }) as unknown as Interaction;
}

/** The kit for one compose, and what it issued. */
export function composeKit(records: RecordLabels): { kit: ComposeKit; options: Record<string, string> } {
  const options: Record<string, string> = {};
  const view = (id: string): RecordView => {
    const held = records.get(id);
    if (held === undefined) throw new InternalError("An interaction names a record its refs did not.");
    const record = typeof held === "string" ? { label: held } : held;
    if (record.label.trim() === "") throw new InternalError("An interaction names a record the app holds no label for.");
    return record;
  };
  const label = (id: string): string => {
    const text = view(id).label;
    return text.length > LABEL_LIMIT ? `${text.slice(0, LABEL_LIMIT - 1)}…` : text;
  };
  const kit: ComposeKit = {
    record: view,
    label,
    option: (id) => {
      const value = `option_${String(Object.keys(options).length)}`;
      options[value] = id;
      return { value, label: label(id) };
    },
    bind: (key) => {
      if (!ANSWER_KEY_PATTERN.test(key)) throw new InternalError(`"${key}" is not an answer key.`);
      return { "@path": `/answer/${key}` };
    },
    card: ({ question, body, buttons = { submit: INTERACTION_BUTTONS.submit, cancel: INTERACTION_BUTTONS.cancel } }) => [
      { id: "root", component: "Card", children: ["question", ...body.map((component) => component.id), "actions"] },
      { id: "question", component: "Heading", text: question },
      ...body,
      { id: "actions", component: "Row", children: ["submit", "cancel"] },
      { id: "submit", component: "Button", label: buttons.submit, kind: "primary", action: { event: { name: "submit" } } },
      { id: "cancel", component: "Button", label: buttons.cancel, kind: "secondary", action: { event: { name: "cancel" } } },
    ],
  };
  return { kit, options };
}
