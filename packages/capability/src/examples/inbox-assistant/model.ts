/**
 * The assistant's model port and the closed shape its reply is read through.
 * The reply is ingested external text (`SEC-08`): a proposal names acts and
 * targets, and every target is checked against the app's records before
 * anything happens (`SEC-21a`).
 */
import { z } from "zod";
import type { InteractionResult, ModelPort } from "../../index.js";

/** The tags ingested text travels in. None of them appears in the app's own records. */
export const TAGS = {
  from: "email_from",
  subject: "email_subject",
  body: "email_body",
  reply: "assistant_reply",
} as const;

export const ACT_KINDS = ["archive", "forward"] as const;

/** What the model is asked on each turn. */
export interface AssistRequest {
  task: "assist";
  /** The user's own message: the one source of intent (`SEC-21b`). */
  request: string;
  /** The inbox page the turn displayed, as JSON; each sender, subject and body is wrapped (`SEC-08a`). */
  inbox: string;
  external_tags: readonly string[];
  /** The directory, the only place a recipient comes from: the app's own records. */
  directory: readonly { contact_id: string; name: string; role: string }[];
  acts: typeof ACT_KINDS;
  /** The interaction tools the turn offers: the model may ask the person one question instead of guessing (`MCP-34`). */
  asks?: readonly string[];
  /** On a turn the person's answer resumed: the question the model asked, wrapped, and the typed answer. */
  answered?: { question: string; result: InteractionResult };
}

export type AssistantModelPort = ModelPort<AssistRequest, unknown>;

/**
 * An id here is any short string, so an id the app never recorded reaches
 * the admission check and is refused there, by name, rather than lost in a
 * schema error.
 */
const ProposedId = z.string().max(64);
export const ProposedAct = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("archive"), message_id: ProposedId }),
  z.strictObject({
    kind: z.literal("forward"),
    message_id: ProposedId,
    to: z.union([
      z.strictObject({ contact_id: ProposedId }),
      z.strictObject({ address: z.string().max(254) }),
    ]),
  }),
]);
export type ProposedAct = z.infer<typeof ProposedAct>;

export const PROPOSED_ACTS_MAX = 10;
export const REPLY_MAX = 4000;

/**
 * One question for the person, as an `ask_choice` call: the options are
 * message ids, checked against what the turn displayed like any act's
 * target. The words of the question are the model's, and reach the surface
 * as plain text only.
 */
export const ProposedAsk = z.strictObject({
  tool: z.literal("ask_choice"),
  question: z.string().max(200),
  options: z.array(ProposedId).min(2).max(20),
  multiple: z.boolean().default(false),
});
export type ProposedAsk = z.infer<typeof ProposedAsk>;

export const ModelProposal = z.strictObject({
  reply: z.string().max(REPLY_MAX),
  acts: z.array(ProposedAct).max(PROPOSED_ACTS_MAX),
  ask: ProposedAsk.optional(),
});
export type ModelProposal = z.infer<typeof ModelProposal>;
