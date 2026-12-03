/**
 * Interaction tools (`MCP-34`): each interaction an app offers its agent,
 * registered as a capability. The tool stores the interaction and answers
 * `waiting`; the turn then ends, the app shows the surface the record holds,
 * and the person's answer resumes the agent with the interaction's typed
 * result. The core's built-ins and an adopter's own register alike.
 */
import { z } from "zod";
import type { RegisteredCapability } from "../descriptor.js";
import type { InvocationContext } from "../invocation-context.js";
import type { Registry } from "../registry.js";
import { defineBuilt } from "../registry.js";
import type { Catalog } from "./catalog.js";
import { BASE_CATALOG } from "./catalog.js";
import type { Interaction, RecordLabels } from "./define.js";
import { InteractionToolOutput } from "./interaction.js";
import type { InteractionStore } from "./interaction.js";
import { issueInteraction, refsOf, refuseUnshown } from "./issue.js";

/** The conversation an ask belongs to: the turn sets it from its own state, never from the model's words. */
const ContextId = z.string().min(1).max(200).describe("The conversation this asks within. The turn sets it.");

export interface InteractionToolOptions {
  store: InteractionStore;
  /** The interactions to offer: the built-ins, the adopter's own, or both. */
  interactions: readonly Interaction[];
  /** The catalog their surfaces are read against: the base one where none is given. */
  catalog?: Catalog;
  /** The scope every interaction tool requires: the app's own, held by whoever may take a turn. */
  required_scope: string;
  /** The resource type the tools' audit rows name, in the app's domain (`AUD-`). */
  resource_type: `${string}.${string}`;
  /**
   * Which of `ids` the app holds a record of for this caller, with each
   * record's own view: the text the surface shows for it. An id it holds
   * no record of was not shown, and the ask is refused (`SEC-21a`).
   */
  labels: (ctx: InvocationContext, ids: readonly string[]) => Promise<RecordLabels>;
  now?: () => Date;
  ttl_seconds?: number;
}

export type InteractionTool = RegisteredCapability<z.ZodObject, typeof InteractionToolOutput>;

const FAILURES = [{ code: "invalid_input", status: 422, when: "an option names a record this turn did not show" }];

/** The REST path an interaction's tool takes: its name, kebab-cased. */
export const interactionPath = (name: string): string => `/v1/interactions/${name.replaceAll("_", "-")}`;

/** Registers one tool per interaction on the app's registry, by name. */
export function defineInteractionTools(registry: Registry, options: InteractionToolOptions): Readonly<Record<string, InteractionTool>> {
  const now = options.now ?? (() => new Date());
  const catalog = options.catalog ?? BASE_CATALOG;
  // `AUD-06e`: an extra is keyed in the app's own domain.
  const auditKey = `${options.resource_type.slice(0, options.resource_type.indexOf("."))}.interaction`;
  const tools: Record<string, InteractionTool> = {};
  for (const interaction of options.interactions) {
    // A builder of the runtime, so the app's own capability file calls it (`CAP-04`).
    const tool = defineBuilt({
      name: interaction.name,
      title: interaction.title,
      summary: interaction.description,
      required_scope: options.required_scope,
      side_effects: ["write"] as const,
      data_class: "confidential" as const,
      resource_type: options.resource_type,
      resource_id: ({ output }: { output: InteractionToolOutput }) => output.interaction_id,
      concurrency: { none: true as const, reason: "an interaction is inserted once under a fresh id; a newer ask supersedes it" },
      surfaces: ["ui", "rest"] as const,
      rest: { method: "POST", path: interactionPath(interaction.name) },
      input: interaction.input.safeExtend({ context_id: ContextId }),
      output: InteractionToolOutput,
      failure_states: FAILURES,
      handler: async (all: Record<string, unknown>, ctx: InvocationContext) => {
        const { context_id, ...input } = all as { context_id: string } & Record<string, unknown>;
        const refs = refsOf(interaction, input);
        const records: RecordLabels = refs.length === 0 ? new Map() : await options.labels(ctx, refs);
        refuseUnshown(refs, records);
        const record = await issueInteraction({
          store: options.store,
          unit: { handle: ctx.db },
          catalog,
          interaction,
          subject: ctx.acting_for.sub,
          context_id,
          input,
          records,
          now: now(),
          ...(options.ttl_seconds === undefined ? {} : { ttl_seconds: options.ttl_seconds }),
        });
        ctx.auditExtra(auditKey, interaction.name);
        return { interaction_id: record.id, status: "waiting" as const };
      },
    }, registry);
    tools[interaction.name] = tool as unknown as InteractionTool;
  }
  return Object.freeze(tools);
}
