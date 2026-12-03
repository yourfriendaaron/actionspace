/**
 * The harness interface (as-fsy "Harness"): one round of an agent task's
 * model loop. The agent-task workflow drives the loop and its limits; a
 * harness answers what the next step is. The native harness
 * (`native-harness.ts`) is the default; an app's own agent loop, or an
 * external one, plugs in by implementing `Harness`.
 *
 * A harness never acts: a tool call it returns is run by the act activity,
 * through the capability pipeline under a token for that act, and only when
 * the round offered that tool (`MCP-26`). A harness that calls a model itself
 * reserves the round through the `ModelSpendLedger` (CONTRACT-NOTES 6).
 */
import type { EnvelopeIntrospection, ExecutionProfile, RegisteredCapability, Registry } from "@yourfriendaaron/capability";
import type { AgentTaskSpec, HarnessTurn, HistoryEntry } from "./types.js";

/** `MCP-02`: what agent hosts accept. A name off this shape never rides a log line (`MCP-26`, `OBS-09`). */
export const TOOL_NAME_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * `MCP-02`: the tool name of an app's capability, `<app>_<capability>`, with
 * the app part in the tool-name shape (`-` becomes `_`): `lab-desk`'s
 * `read_paper` is `lab_desk_read_paper`. A call resolves back to its
 * capability through the tools offered, never by parsing the name. The
 * same mapping as capability's `mcpToolName`, held equal by the test: the
 * workflow bundle imports this module, and that one brings the MCP server.
 */
export function toolNameOf(app: string, capability: string): string {
  return `${app.replaceAll("-", "_")}_${capability}`;
}

/**
 * Refuses, naming `where`, a set of qualified capabilities (`<app>.<capability>`)
 * whose tool names leave the shape or collide once the app part is mapped:
 * the model could not tell two such tools apart.
 */
export function checkToolNames(qualified: readonly string[], where: string): void {
  const seen = new Map<string, string>();
  for (const name of qualified) {
    const dot = name.indexOf(".");
    if (dot < 0) continue;
    const tool = toolNameOf(name.slice(0, dot), name.slice(dot + 1));
    if (!TOOL_NAME_SHAPE.test(tool)) throw new Error(`${where}: ${name} is offered as the tool ${tool}, outside ${String(TOOL_NAME_SHAPE)} (MCP-02).`);
    const other = seen.get(tool);
    if (other !== undefined && other !== name) throw new Error(`${where}: ${other} and ${name} are both offered as the tool ${tool} (MCP-02).`);
    seen.set(tool, name);
  }
}

/** One tool a round offers: an app capability inside the envelope. */
export interface OfferedTool {
  /** `MCP-02`: `toolNameOf(app, capability)`, the only name the model reads (`MCP-25`). */
  readonly name: string;
  readonly capability: RegisteredCapability;
}

/** The surface an agent task's act arrives through: a background caller of capabilities (`ARCH-23`). */
export const AGENT_ACT_SURFACE = "job" as const;

/**
 * The tools a round offers: the app's capabilities on the act surface whose
 * qualified name `<app>.<capability>` is in the envelope's set, and nothing
 * else (`MCP-25`). The envelope is read fresh every round, so a narrowed one
 * offers less at once.
 */
export function offeredTools(registry: Registry, app: string, envelope: EnvelopeIntrospection): OfferedTool[] {
  const granted = new Set(envelope.capabilities);
  return registry
    .offeredOn(AGENT_ACT_SURFACE)
    .filter((cap) => granted.has(`${app}.${cap.name}`))
    .map((cap) => ({ name: toolNameOf(app, cap.name), capability: cap }));
}

export interface HarnessRoundArgs {
  readonly spec: AgentTaskSpec;
  readonly round: number;
  /** The attempt at this round: 0, then 1 after a failed model call, and so on. */
  readonly attempt: number;
  readonly tools: readonly OfferedTool[];
  /** The task so far: triggers, turns, tool results and wakes. Every entry is data (`SEC-08`). */
  readonly history: readonly HistoryEntry[];
  /**
   * The round at `max_rounds` (`MCP-31`): the harness sends it with
   * `tool_choice: none` and `CLOSING_ROUND_NOTE`, so the model answers; a
   * tool it proposes anyway never runs.
   */
  readonly closing?: true;
}

/** A model round's spend, settled to reported usage. */
export interface RoundCost {
  readonly reservation_id: string;
  readonly amount_micro: number;
  readonly currency: string;
}

export type HarnessRoundResult =
  | { readonly kind: "turn"; readonly turn: HarnessTurn; readonly cost?: RoundCost }
  /** The model provider failed or answered outside the closed shape: the task backs off, then hands off. */
  | { readonly kind: "model_failed"; readonly cost?: RoundCost }
  /** The ledger refused the round's reservation. */
  | { readonly kind: "budget_refused" };

export interface Harness {
  /** The model provider's name, `gen_ai.provider.name` on the task's spans. */
  readonly provider: string;
  /**
   * What it reaches while it runs a task (`SEC-31b`). A task starts only when
   * this is within its definition's `execution_profile` (`profileWithin`).
   */
  readonly execution_profile: ExecutionProfile;
  /** Never throws for a model failure: that is `model_failed`. Throws only what the activity should retry (`KernelUnreachable`). */
  round(args: HarnessRoundArgs): Promise<HarnessRoundResult>;
}
