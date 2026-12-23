/**
 * The core's four interactions, `ask_choice`, `ask_date`, `ask_fields` and
 * `ask_confirm`, written with the public `defineInteraction` over the base
 * catalog: the reference an adopter copies for its own. The descriptions
 * are the wording the model probe ran with. The model writes one short
 * question and names records by id; every label beside it is the app's.
 */
import { z } from "zod";
import { IsoDate, plainText } from "./a2ui.js";
import type { SurfaceComponent } from "./catalog.js";
import { ANSWER_KEY_PATTERN, OPTIONS_MAX } from "./catalog.js";
import { defineInteraction, INTERACTION_BUTTONS } from "./define.js";
import { RecordId } from "./interaction.js";

export const QUESTION_DESCRIPTION = "One short plain-text question, shown above the control. No markup, no list of the options.";

/** The longest question the model may write: one short plain sentence. */
export const QUESTION_MAX = 200;
/** The most fields one `ask_fields` asks for. */
export const FIELDS_MAX = 6;
/** The longest text a text field takes. */
export const TEXT_FIELD_MAX = 500;
/** The kinds of field `ask_fields` takes: a closed set. */
export const FIELD_KINDS = ["text", "number", "date", "select", "boolean"] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export const INTERACTION_TOOL_DESCRIPTIONS = {
  ask_choice:
    "Ask the person to pick among records this turn showed you, when you cannot tell which one they mean. " +
    "Pass the candidates' refs as options; the app shows each record's own name and details, so do not describe them in the question. " +
    "Set multiple to true when they may pick more than one. The turn ends here and their pick comes back as this tool's result.",
  ask_date:
    "Ask the person for a date or a date range you cannot work out yourself. mode is date or range; " +
    "earliest and latest (YYYY-MM-DD) bound what they can pick. The app shows a date picker. " +
    "The turn ends here and their answer comes back as this tool's result.",
  ask_fields:
    "Ask the person for a few values at once (at most 6) that an act needs and only they know. " +
    "Each field has a key, a short label and a kind: text, number, date, boolean, or select with options that are refs this turn showed. " +
    "The app shows a small form. The turn ends here and their answers come back as this tool's result.",
  ask_confirm:
    "Ask the person a yes or no question before you go on. Not for a staged act: the app already asks the person to confirm each one. " +
    "The turn ends here and their answer comes back as this tool's result.",
} as const;

const Question = plainText(QUESTION_MAX).describe(QUESTION_DESCRIPTION);
const RecordIds = z
  .array(RecordId)
  .min(2)
  .max(OPTIONS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, "Each option is named once.");

/** A refinement that fails with a fixed code, the one `answerInteraction` refuses with. */
const check = (code: string, message: string) => ({ message, params: { code }, abort: true });
const required = check("required", "This value is needed.");
const blank = (each: unknown) => each === undefined || each === null || each === "" || (Array.isArray(each) && each.length === 0);
const isDate = (each: unknown): each is string => typeof each === "string" && IsoDate.safeParse(each).success;

/** `ask_choice`: one or many among records the turn showed. */
export const AskChoiceInput = z.strictObject({ question: Question, options: RecordIds, multiple: z.boolean().default(false) });
export type AskChoiceInput = z.infer<typeof AskChoiceInput>;

export const askChoice = defineInteraction({
  name: "ask_choice",
  title: "Ask the person to choose",
  description: INTERACTION_TOOL_DESCRIPTIONS.ask_choice,
  input: AskChoiceInput,
  refs: (input) => input.options,
  compose: (input, kit) => ({
    components: kit.card({
      question: input.question,
      body: [{ id: "choice", component: "Choice", label: "Options", options: input.options.map(kit.option), multiple: input.multiple, value: kit.bind("choice") }],
    }),
    answer: { choice: input.multiple ? [] : null },
  }),
  answer: (input) =>
    z.strictObject({
      choice: z
        .any()
        .refine((each) => !blank(each), required)
        .refine((each) => (input.multiple ? Array.isArray(each) : typeof each === "string"), check("wrong_pick_count", input.multiple ? "Pick from the list." : "Pick one.")),
    }),
  resume: ({ choice }) => ({ kind: "choice", chosen: Array.isArray(choice) ? (choice as string[]) : [choice as string] }),
});

/** `ask_date`: a date, or a range, within optional bounds. */
export const AskDateInput = z
  .strictObject({
    question: Question,
    mode: z.enum(["date", "range"]).default("date"),
    earliest: IsoDate.optional(),
    latest: IsoDate.optional(),
  })
  .refine((input) => input.earliest === undefined || input.latest === undefined || input.earliest <= input.latest, {
    message: "earliest is on or before latest.",
    path: ["latest"],
  });
export type AskDateInput = z.infer<typeof AskDateInput>;

const within = (input: AskDateInput) => (date: string) =>
  (input.earliest === undefined || date >= input.earliest) && (input.latest === undefined || date <= input.latest);
const NOT_A_DATE = check("not_a_date", "A date is YYYY-MM-DD.");
const OUT_OF_BOUNDS = check("date_out_of_bounds", "That date is outside the dates offered.");

export const askDate = defineInteraction({
  name: "ask_date",
  title: "Ask the person for a date",
  description: INTERACTION_TOOL_DESCRIPTIONS.ask_date,
  input: AskDateInput,
  compose: (input, kit) => {
    const range = input.mode === "range";
    return {
      components: kit.card({
        question: input.question,
        body: [{
          id: "date",
          component: "DatePicker",
          label: range ? "Dates" : "Date",
          mode: range ? "range" : "single",
          ...(input.earliest === undefined ? {} : { min: input.earliest }),
          ...(input.latest === undefined ? {} : { max: input.latest }),
          value: kit.bind(range ? "range" : "date"),
        }],
      }),
      answer: range ? { range: [] } : { date: null },
    };
  },
  answer: (input): z.ZodType<{ date?: string; range?: [string, string] }> =>
    input.mode === "range"
      ? z.strictObject({
          range: z
            .any()
            .refine((each) => Array.isArray(each) && each.length === 2, check("not_a_range", "A start date and an end date."))
            .refine((each: unknown[]) => each.every(isDate), NOT_A_DATE)
            .refine((each: string[]) => each.every(within(input)), OUT_OF_BOUNDS)
            .refine((each: string[]) => each[0]! <= each[1]!, check("range_reversed", "The start is on or before the end.")),
        })
      : z.strictObject({ date: z.any().refine(isDate, NOT_A_DATE).refine((each: string) => within(input)(each), OUT_OF_BOUNDS) }),
  resume: (answer) => {
    const value = answer as { date?: string; range?: [string, string] };
    return value.range === undefined ? { kind: "date", date: value.date! } : { kind: "range", start: value.range[0], end: value.range[1] };
  },
});

export const AskField = z
  .strictObject({
    key: z.string().regex(ANSWER_KEY_PATTERN),
    /** What the field is, in two or three words: model text, rendered as plain text. */
    label: plainText(80),
    kind: z.enum(FIELD_KINDS),
    required: z.boolean().default(true),
    /** A `select`'s records: ids the turn showed; no other kind takes any. */
    options: RecordIds.optional(),
  })
  .refine((field) => (field.kind === "select") === (field.options !== undefined), {
    message: "A select names its options, and no other kind does.",
    path: ["options"],
  });
export type AskField = z.infer<typeof AskField>;

/** `ask_fields`: a few typed fields from the closed set of kinds. */
export const AskFieldsInput = z.strictObject({
  question: Question,
  fields: z
    .array(AskField)
    .min(1)
    .max(FIELDS_MAX)
    .refine((fields) => new Set(fields.map((field) => field.key)).size === fields.length, "Each key is named once."),
});
export type AskFieldsInput = z.infer<typeof AskFieldsInput>;

const FIELD_CHECKS: Record<FieldKind, [(each: unknown) => boolean, ReturnType<typeof check>]> = {
  text: [(each) => typeof each === "string" && each.length <= TEXT_FIELD_MAX, check("not_text", `Text of at most ${String(TEXT_FIELD_MAX)} characters.`)],
  number: [(each) => typeof each === "number" && Number.isFinite(each), check("not_a_number", "A number.")],
  date: [isDate, NOT_A_DATE],
  boolean: [(each) => typeof each === "boolean", check("not_a_boolean", "Yes or no.")],
  // A select's value is already the record id its option key stood for.
  select: [(each) => typeof each === "string", required],
};

const fieldSchema = (field: AskField): z.ZodType => {
  const [valid, refusal] = FIELD_CHECKS[field.kind];
  // A boolean is always answered: the toggle starts at false.
  const needed = field.kind === "boolean" || field.required;
  return z.any().refine((each) => !needed || !blank(each), required).refine((each) => blank(each) || valid(each), refusal);
};

export const askFields = defineInteraction({
  name: "ask_fields",
  title: "Ask the person for a few values",
  description: INTERACTION_TOOL_DESCRIPTIONS.ask_fields,
  input: AskFieldsInput,
  refs: (input) => input.fields.flatMap((field) => field.options ?? []),
  compose: (input, kit) => ({
    components: kit.card({
      question: input.question,
      body: input.fields.map((field): SurfaceComponent => {
        const id = `field_${field.key}`;
        const value = kit.bind(field.key);
        switch (field.kind) {
          case "text":
            return { id, component: "TextField", label: field.label, value, maxLength: TEXT_FIELD_MAX, required: field.required };
          case "number":
            return { id, component: "NumberField", label: field.label, value, required: field.required };
          case "date":
            return { id, component: "DatePicker", label: field.label, mode: "single", value };
          case "boolean":
            return { id, component: "Toggle", label: field.label, value };
          case "select":
            return { id, component: "Select", label: field.label, options: (field.options ?? []).map(kit.option), value, required: field.required };
        }
      }),
    }),
    answer: Object.fromEntries(input.fields.map((field) => [field.key, field.kind === "boolean" ? false : null])),
  }),
  // A field the action leaves out was left blank. Read by own key: one keyed "constructor" is absent too.
  answer: (input) => z.preprocess(
    (given) => ({ ...Object.fromEntries(input.fields.map((field) => [field.key, null])), ...(given as Record<string, unknown>) }),
    z.strictObject(Object.fromEntries(input.fields.map((field) => [field.key, fieldSchema(field)]))),
  ),
  resume: (values, input) => {
    const given = values as Record<string, string | number | boolean | null | undefined>;
    return { kind: "fields", values: Object.fromEntries(input.fields.map((field) => [field.key, given[field.key] ?? null])) };
  },
});

/** `ask_confirm`: yes or no on a stated question. */
export const AskConfirmInput = z.strictObject({ question: Question });
export type AskConfirmInput = z.infer<typeof AskConfirmInput>;

export const askConfirm = defineInteraction({
  name: "ask_confirm",
  title: "Ask the person yes or no",
  description: INTERACTION_TOOL_DESCRIPTIONS.ask_confirm,
  input: AskConfirmInput,
  compose: (input, kit) => ({
    components: kit.card({ question: input.question, body: [], buttons: { submit: INTERACTION_BUTTONS.yes, cancel: INTERACTION_BUTTONS.no } }),
  }),
  answer: () => z.strictObject({}),
  resume: () => ({ kind: "confirm", confirmed: true }),
  cancel: () => ({ kind: "confirm", confirmed: false }),
});

/** The core's four interactions, in the order the guide lists them. */
export const BUILTIN_INTERACTIONS = [askChoice, askDate, askFields, askConfirm] as const;
