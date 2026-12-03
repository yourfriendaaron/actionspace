/**
 * The A2UI 1.0 messages an app's agent interactions travel in
 * (a2ui-project/a2ui `specification/v1_0`, Apache-2.0). The server's
 * `createSurface`, `updateComponents` and `deleteSurface` are read by the
 * catalog (`catalog.ts`), whose components are the core's base ones and
 * whatever the adopter defined. This file holds the one message the action
 * path accepts, the renderer's `action`, and the answer values it carries.
 * The model never writes any of them (`MCP-34`).
 */
import { z } from "zod";
import { ANSWER_KEY_PATTERN, APP_ACTION_PATTERN, A2UI_VERSION, answerValueRefusal, COMPONENT_ID_PATTERN, ITEM_CEILING, LIST_CEILING, SURFACE_ID_PATTERN, TEXT_CEILING, VALUE_CEILING } from "./catalog.js";
import type { AnswerValue } from "./catalog.js";


/** Every C0 control but tab and newline, and DEL. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** Plain text of at most `max` characters: rendered as a text node, never as markup. */
export function plainText(max: number): z.ZodString {
  return z.string().min(1).max(max).refine((text) => !CONTROL.test(text), "Control characters are refused.") as unknown as z.ZodString;
}

/** An ISO calendar date. */
export const IsoDate = z.iso.date();

/**
 * A value the answer holds: what the catalog's inputs write, or any JSON an
 * app's own input writes, within the hard ceilings (`answerValueRefusal`). A
 * value past one is refused with zod's `too_big`, naming the ceiling.
 */
// The JSON shape, every string and list bounded (`SEC-23`): what the ceilings' walk admits is read with it.
const NestedValue: z.ZodType<AnswerValue> = z.lazy(() => z.union([
  z.string().max(ITEM_CEILING),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(NestedValue).max(LIST_CEILING),
  z.record(z.string().max(ITEM_CEILING), NestedValue),
]));
const AnswerValueShape = z.union([
  z.string().max(TEXT_CEILING),
  z.array(z.string().max(ITEM_CEILING)).max(LIST_CEILING),
  NestedValue,
]);
// The ceilings are walked first, so a value past one is refused with its code and never reaches the recursive shape.
export const AnswerValueSchema = z.preprocess((value, ctx) => {
  const refused = answerValueRefusal(value);
  if (refused === undefined) return value;
  if (refused.code === "too_big") ctx.addIssue({ code: "too_big", origin: "value", maximum: VALUE_CEILING, message: refused.message, input: value });
  else ctx.addIssue({ code: "custom", message: refused.message, params: { code: refused.code }, input: value });
  return z.NEVER;
}, AnswerValueShape) as unknown as z.ZodType<AnswerValue>;

/**
 * The renderer's `action` message (`renderer_to_agent.json`), the one
 * message the action path accepts. `context` is the answer the person gave,
 * keyed as the surface's bindings name it; the server validates it against
 * the record it stored, never against anything the client echoes.
 */
export const A2uiActionMessage = z.strictObject({
  version: z.literal(A2UI_VERSION),
  action: z.strictObject({
    /** A built-in action or an app's own; what a surface admits is read against its record or card, never here. */
    name: z.string().max(32).regex(APP_ACTION_PATTERN),
    surfaceId: z.string().max(68).regex(SURFACE_ID_PATTERN),
    sourceComponentId: z.string().max(64).regex(COMPONENT_ID_PATTERN),
    timestamp: z.iso.datetime({ offset: true }).max(64),
    context: z.record(z.string().max(32).regex(ANSWER_KEY_PATTERN), AnswerValueSchema),
  }),
});
export type A2uiActionMessage = z.infer<typeof A2uiActionMessage>;
