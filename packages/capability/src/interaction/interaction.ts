/**
 * An interaction: one thing an app's own agent asks the person mid-turn,
 * answered through an interaction surface the server composed (`MCP-34`).
 * This file is the seam the action path and the store ports share: the
 * record the server stores for each issued surface, and the store.
 *
 * The record is the trust boundary (`MCP-35`). It holds what was asked (the
 * tool's checked input), the surface composed for it, every key the
 * surface binds with the option keys each may take, and the record id each
 * option key stands for. An answer is checked against those and the
 * interaction's own answer schema, never against what the client sends back.
 */
import { z } from "zod";
import type { UnitHandle } from "../ports.js";
import { ANSWER_KEY_PATTERN, OPTION_KEY_PATTERN } from "./catalog.js";

/** An interaction's id: `isf_` and 128 random bits, hex. */
export const INTERACTION_ID_PATTERN = /^isf_[0-9a-f]{32}$/;
export const InteractionId = z.string().regex(INTERACTION_ID_PATTERN);

/** How long an issued interaction can be answered, where the app names no other. */
export const INTERACTION_TTL_SECONDS = 30 * 60;

/** An interaction's name: its tool's capability name. */
export const INTERACTION_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** A record id as the pipeline sees it: the turn expanded the model's ref already (`MCP-28`). */
export const RecordId = z.string().min(1).max(200);

/** What an interaction tool answers the model: the person was asked, and the turn ends waiting. */
export const InteractionToolOutput = z.object({
  interaction_id: InteractionId,
  status: z.literal("waiting"),
});
export type InteractionToolOutput = z.infer<typeof InteractionToolOutput>;

/** What the stored record allows: the schema every answer is validated against. */
export const InteractionSpec = z.strictObject({
  /** The tool's input as it was checked, ids already expanded from refs. */
  input: z.record(z.string(), z.json()),
  /** The composed surface: the messages the app shows, unchanged. */
  surface: z.array(z.record(z.string(), z.json())).min(1),
  /** Every key the surface binds, with the option keys it may take, or `null` for a free value. */
  answers: z.record(z.string().regex(ANSWER_KEY_PATTERN), z.array(z.string().regex(OPTION_KEY_PATTERN)).nullable()),
  /** The record id each option key stands for. */
  options: z.record(z.string().regex(OPTION_KEY_PATTERN), RecordId),
});
export type InteractionSpec = z.infer<typeof InteractionSpec>;

export const INTERACTION_STATUSES = ["issued", "answered", "superseded"] as const;
export type InteractionStatus = (typeof INTERACTION_STATUSES)[number];

/** A typed result an answered interaction resumes the turn with: the interaction's own, as JSON. */
export const InteractionResult = z.record(z.string(), z.json());
export type InteractionResult = z.infer<typeof InteractionResult>;

/**
 * The record the server stores for each issued interaction surface. An
 * `issued` record past `expires_at` is expired: it refuses as a superseded
 * one does, and the prune removes it.
 */
export const InteractionRecord = z.strictObject({
  id: InteractionId,
  /** The person it was issued to: the subject the turn acted for. */
  subject: z.string().min(1).max(255),
  /** What a newer ask supersedes it within: the app's conversation id, or its own. */
  context_id: z.string().min(1).max(200),
  /** The interaction that issued it, by its tool's name. */
  tool: z.string().regex(INTERACTION_NAME_PATTERN),
  spec: InteractionSpec,
  status: z.enum(INTERACTION_STATUSES),
  issued_at: z.date(),
  expires_at: z.date(),
  answered_at: z.date().nullable(),
  answer: InteractionResult.nullable(),
});
export type InteractionRecord = z.infer<typeof InteractionRecord>;

/**
 * The interaction store: one record per issued surface, beside the app's
 * other rows in its own unit of work. Every state move is one conditional
 * write, so two answers racing on one record leave one winner.
 */
export interface InteractionStore {
  insert(unit: UnitHandle, record: InteractionRecord): Promise<void>;
  get(unit: UnitHandle, id: string): Promise<InteractionRecord | undefined>;
  /** Every record of the subject in `context_id` still `issued` and unexpired at `now`. */
  issued(unit: UnitHandle, args: { subject: string; context_id: string; now: Date }): Promise<InteractionRecord[]>;
  /**
   * `issued`, unexpired at `now` and the subject's, to `answered` with
   * `answer`; `false` when the record was not all four.
   */
  answer(unit: UnitHandle, args: { id: string; subject: string; now: Date; answer: InteractionResult }): Promise<boolean>;
  /** Every `issued` record of the subject in `context_id`, but `except`, to `superseded`; answers how many moved. */
  supersede(unit: UnitHandle, args: { subject: string; context_id: string; except?: string }): Promise<number>;
  /**
   * Deletes up to `limit` records whose expiry is at or before `before`,
   * whatever their state: an answered one is kept until then so a repeated
   * answer replays. Answers how many.
   */
  prune(unit: UnitHandle, args: { before: Date; limit: number }): Promise<number>;
}
