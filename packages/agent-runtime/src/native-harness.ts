/**
 * The native harness: one model call per round, offered only the round's
 * tools (`MCP-25`), its reply checked against a closed shape before anything
 * reads it (`SEC-08`). It reserves each call it makes through the
 * `ModelSpendLedger` at the declared ceiling, on an operation id stable
 * across activity retries, and settles to the provider's reported spend or
 * releases (`CAP-18a`: the harness reserves only the model calls it makes
 * itself, never a capability's round). A model call has a deadline inside
 * the round's timeout (`ARCH-21b`); the retry and backoff are the agent
 * task's, between rounds.
 */
import { Conflict, modelRoundCeilingMicro, ModelCallFailed, reportedMicroUnits } from "@yourfriendaaron/capability";
import type {
  ExecutionProfile,
  HandoffRecord,
  Logger,
  ModelReply,
  ModelRoundDeclaration,
  ModelRoundReserve,
  ModelSpendLedger,
  ReportedSpend,
  ReserveVerdict,
} from "@yourfriendaaron/capability";
import type { Tracer } from "@opentelemetry/api";
import { CLOSING_ROUND_NOTE } from "./bound-reply.js";
import { checkToolNames } from "./harness.js";
import type { Harness, HarnessRoundArgs, HarnessRoundResult, OfferedTool, RoundCost } from "./harness.js";
import { chatSpan, defaultTracer, recordUsage } from "./spans.js";
import type { HarnessTurn, HistoryEntry, ToolCall } from "./types.js";

/** What the native harness sends the model binding. The binding renders it for its provider. */
export interface NativeModelRequest {
  readonly model: string;
  readonly max_output_tokens: number;
  /** The agent definition's instructions: the only text the app wrote into the prompt. */
  readonly instructions: string;
  readonly tools: readonly OfferedTool[];
  /**
   * `none` on the round at `max_rounds` (`MCP-31`): the tools stay listed, so
   * the cached prefix holds, and the model may call none of them. The binding
   * passes it to the provider's own `tool_choice`.
   */
  readonly tool_choice: "auto" | "none";
  /** Data the model reads, each piece labelled by kind (`SEC-08`). */
  readonly history: readonly HistoryEntry[];
  /** On the round at `max_rounds`: `CLOSING_ROUND_NOTE`, which the binding sends as the last user message, after the history. */
  readonly closing_note?: string;
  readonly round: number;
  readonly attempt: number;
}

/** A model reply, with the token counts the provider reported when it did. */
export type NativeModelReply = ModelReply<unknown> & {
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number };
};

/** The model binding: one call. Throws on failure, `ModelCallFailed` when the provider charged. */
export type NativeModel = (request: NativeModelRequest) => Promise<NativeModelReply>;

export interface NativeHarnessOptions {
  readonly model: NativeModel;
  /** `gen_ai.request.model`, and what the binding is asked for. */
  readonly model_name: string;
  /** `gen_ai.provider.name`. */
  readonly provider: string;
  readonly instructions: string;
  /** The round's price and timeout: the reservation is its ceiling. */
  readonly pricing: ModelRoundDeclaration;
  readonly ledger: ModelSpendLedger;
  readonly logger: Logger;
  readonly tracer?: Tracer;
  readonly now?: () => Date;
  /** The agent definition's offered capabilities: the only tools the harness has (`MCP-25`). */
  readonly offered_capabilities: readonly string[];
  /** The app's database, where the task's record is kept. */
  readonly database: string;
  /** How long the app keeps the task's data: its data class's retention, in days. */
  readonly retention_days: number;
}

/**
 * The native harness's execution profile (`SEC-31b`): the definition's
 * offered capabilities and nothing else, the model provider alone on the
 * network, no credential destination, the app's database, and the data
 * class's retention.
 */
export function nativeExecutionProfile(args: {
  provider: string;
  offered_capabilities: readonly string[];
  database: string;
  retention_days: number;
}): ExecutionProfile {
  return {
    native_tools: [...args.offered_capabilities],
    network: [args.provider],
    credential_destinations: [],
    storage: [args.database],
    retention_days: args.retention_days,
  };
}

/**
 * The ledger's `Conflict` codes for a reserve whose operation an earlier run
 * already booked: it settled, or it was booked at another ceiling, which a
 * rerun asks for when its history or tools changed in between (an erased
 * transcript row renders as the marker, `ARCH-21c`).
 */
const SPENT_OPERATION: ReadonlySet<string> = new Set(["operation_settled", "operation_reused"]);

/** The code of a reserve's refusal when this operation id can never reserve again. `Conflict` carries its code as the head of `detail`, before the colon. */
function spentOperationCode(err: unknown): string | undefined {
  const code = err instanceof Conflict ? err.detail.split(":", 1)[0] : undefined;
  return code !== undefined && SPENT_OPERATION.has(code) ? code : undefined;
}

/** A closed check of the model's reply: anything else is a failed round, never a guess. */
export function parseTurn(output: unknown): HarnessTurn | undefined {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const reply = output as Record<string, unknown>;
  const keys = Object.keys(reply);
  if (keys.length !== 1) return undefined;
  if (Array.isArray(reply["tool_calls"]) && reply["tool_calls"].length > 0) {
    const calls: ToolCall[] = [];
    for (const raw of reply["tool_calls"] as unknown[]) {
      if (raw === null || typeof raw !== "object") return undefined;
      const call = raw as Record<string, unknown>;
      if (typeof call["name"] !== "string") return undefined;
      // An unoffered name is kept: the act refuses and logs it (`MCP-26`), and the model reads that it did not run.
      calls.push({ name: call["name"], input: call["input"] ?? {} });
    }
    return { kind: "tool_calls", calls };
  }
  const seconds = reply["wait_seconds"];
  if (typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0) return { kind: "wait", seconds };
  if (typeof reply["finish"] === "string") return { kind: "finish", summary: reply["finish"] };
  const handoff = reply["handoff"];
  if (handoff !== null && typeof handoff === "object") {
    const fields = ["ask", "collected", "found", "why_stopped", "recommended_step"] as const;
    const record = handoff as Record<string, unknown>;
    if (fields.every((field) => typeof record[field] === "string")) {
      return { kind: "handoff", handoff: Object.fromEntries(fields.map((f) => [f, record[f]])) as unknown as HandoffRecord };
    }
  }
  return undefined;
}

/** Reported spend in the round's currency, in micro-units (`DATA-12`); any other currency settles nothing. */
function spentMicro(spend: ReportedSpend | undefined, currency: string): number {
  if (spend === undefined || spend.currency !== currency) return 0;
  const micro = reportedMicroUnits(spend.amount);
  return micro === undefined ? 0 : Number(micro);
}

class ModelDeadline extends Error {
  constructor() {
    super("The model call passed its deadline.");
    this.name = "ModelDeadline";
  }
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ModelDeadline()), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function createNativeHarness(options: NativeHarnessOptions): Harness {
  const tracer = options.tracer ?? defaultTracer();
  const now = options.now ?? (() => new Date());
  const pricing = options.pricing;
  const execution_profile = nativeExecutionProfile(options);
  // `MCP-02`: two offered capabilities one tool name would make the model's call ambiguous.
  checkToolNames(options.offered_capabilities, "createNativeHarness");

  return {
    provider: options.provider,
    execution_profile,
    async round(args: HarnessRoundArgs): Promise<HarnessRoundResult> {
      const { spec } = args;
      const request: NativeModelRequest = {
        model: options.model_name,
        max_output_tokens: pricing.max_output_tokens,
        instructions: options.instructions,
        tools: args.tools,
        tool_choice: args.closing === true ? "none" : "auto",
        history: args.history,
        ...(args.closing === true ? { closing_note: CLOSING_ROUND_NOTE } : {}),
        round: args.round,
        attempt: args.attempt,
      };
      const chars = options.instructions.length + JSON.stringify(args.history).length +
        args.tools.reduce((sum, tool) => sum + tool.name.length + tool.capability.summary.length, 0);
      const ids = { correlation_id: spec.correlation_id, capability: "agent_task_round", run_id: spec.task_id };
      // A model round as the agent ledger books it.
      const round: ModelRoundReserve = {
        operation_id: `${spec.task_id}:round:${String(args.round)}:${String(args.attempt)}`,
        agent_sub: spec.agent.sub,
        envelope_id: spec.envelope_id,
        app: spec.app,
        amount_micro: modelRoundCeilingMicro(pricing, { chars }),
        currency: pricing.currency,
        round_deadline: new Date(now().getTime() + pricing.round_timeout_seconds * 1000),
        correlation_id: spec.correlation_id,
        // A worker's round also books its orchestrator's task bucket (`CAP-18b`).
        ...(spec.parent_task_id === undefined ? {} : { parent_task_id: spec.parent_task_id }),
        // The ledger records the task the round spends for, so spend reads per task (`CAP-18b`).
        task_id: spec.task_id,
      };
      // KernelUnreachable propagates: the activity retries, on the same operation id.
      let verdict: ReserveVerdict;
      try {
        verdict = await options.ledger.reserve(round);
      } catch (err) {
        const spent = spentOperationCode(err);
        if (spent === undefined) throw err;
        // An earlier run of this activity booked the attempt and died before its turn was kept. What it booked stays:
        // a settled spend for good, a hold until the kernel's recovery releases it. The next attempt books a new operation.
        options.logger.internal("agent_model_call_failed", { ...ids, round: args.round, attempt: args.attempt, error_name: spent });
        return { kind: "model_failed" };
      }
      if (!verdict.ok) {
        options.logger.internal("agent_model_budget_refused", ids);
        return { kind: "budget_refused" };
      }
      const reservation_id = verdict.reservation_id;
      const finish = async (spend: ReportedSpend | undefined): Promise<RoundCost | undefined> => {
        const amount_micro = spentMicro(spend, pricing.currency);
        if (spend !== undefined && (spend.currency !== pricing.currency || reportedMicroUnits(spend.amount) === undefined)) {
          options.logger.internal("agent_model_spend_unsettled", ids);
        }
        if (spend === undefined) {
          await options.ledger.release({ reservation_id, correlation_id: spec.correlation_id });
          return undefined;
        }
        await options.ledger.settle({ reservation_id, amount_micro, correlation_id: spec.correlation_id });
        return { reservation_id, amount_micro, currency: pricing.currency };
      };

      return chatSpan(tracer, { spec, round: args.round, provider: options.provider, model: options.model_name, execution_profile }, async (span) => {
        let reply: NativeModelReply;
        try {
          reply = await withDeadline(options.model(request), pricing.round_timeout_seconds * 1000);
        } catch (err) {
          const spend = err instanceof ModelCallFailed ? err.spend : undefined;
          options.logger.internal("agent_model_call_failed", {
            ...ids,
            round: args.round,
            attempt: args.attempt,
            error_name: err instanceof Error ? err.name : "unknown",
          });
          const cost = await finish(spend);
          return cost === undefined ? { kind: "model_failed" } : { kind: "model_failed", cost };
        }
        if (reply.usage !== undefined) recordUsage(span, reply.usage);
        const cost = await finish(reply.spend);
        const turn = parseTurn(reply.output);
        if (turn === undefined) {
          options.logger.internal("agent_model_output_refused", { ...ids, round: args.round, attempt: args.attempt });
          return cost === undefined ? { kind: "model_failed" } : { kind: "model_failed", cost };
        }
        return cost === undefined ? { kind: "turn", turn } : { kind: "turn", turn, cost };
      });
    },
  };
}
