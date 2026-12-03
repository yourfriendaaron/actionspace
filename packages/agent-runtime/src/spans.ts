/**
 * The one module that names OpenTelemetry GenAI attributes (as-fsy
 * "Tracing"). The GenAI semantic conventions are still at Development
 * stability, so every `gen_ai.*` string lives here and a rename is one edit
 * (spec "Unknowns: OpenTelemetry stability").
 *
 * An agent task outlives any one process, so its spans cannot nest by
 * in-process context. Every span of a task carries one trace id derived from
 * the task id, and hangs off one remote parent derived the same way: the
 * `chat` and `execute_tool` spans of every activity, and the `invoke_agent`
 * span written when the task ends with its start time. Each span carries the
 * principal, the authority mode, the requester and the `correlation_id`, so it
 * joins the audit rows of the same act one to one (`AUD-07`). Attribute values
 * are identifiers and counts only (`OBS-09`): never a prompt, a model reply or
 * a tool's input or output.
 */
import { createHash } from "node:crypto";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, trace } from "@opentelemetry/api";
import type { Attributes, Context, Span, Tracer } from "@opentelemetry/api";
import type { ExecutionProfile } from "@yourfriendaaron/capability";
import type { AgentTaskSpec } from "./types.js";

export const GEN_AI = {
  operation: "gen_ai.operation.name",
  provider: "gen_ai.provider.name",
  agent_id: "gen_ai.agent.id",
  agent_name: "gen_ai.agent.name",
  agent_version: "gen_ai.agent.version",
  conversation_id: "gen_ai.conversation.id",
  request_model: "gen_ai.request.model",
  tool_name: "gen_ai.tool.name",
  tool_call_id: "gen_ai.tool.call.id",
  input_tokens: "gen_ai.usage.input_tokens",
  output_tokens: "gen_ai.usage.output_tokens",
  error_type: "error.type",
} as const;

/** The GenAI operation names, which are also each span name's first word. */
export const GEN_AI_OPERATIONS = {
  invoke_agent: "invoke_agent",
  chat: "chat",
  execute_tool: "execute_tool",
} as const;

/** The task attributes beside the GenAI ones: the audit row's own names. */
export const TASK_ATTRIBUTES = {
  principal: "principal",
  authority_mode: "authority_mode",
  requester: "requester",
  correlation_id: "correlation_id",
  envelope_id: "envelope_id",
  task_id: "agent_task.id",
  round: "agent_task.round",
  outcome: "agent_task.outcome",
  /** `SEC-31b`: the profile of the harness the task runs under, as `executionProfileAttribute` writes it. */
  execution_profile: "actionspace.agent.execution_profile",
} as const;

/**
 * An execution profile as one attribute value: JSON with its keys in a fixed
 * order and each set sorted and deduplicated, so two equal profiles read the
 * same. Its entries are names (tools, hosts, stores), never content (`OBS-09`).
 */
export function executionProfileAttribute(profile: ExecutionProfile): string {
  const set = (values: readonly string[]): string[] => [...new Set(values)].sort();
  return JSON.stringify({
    native_tools: set(profile.native_tools),
    network: set(profile.network),
    credential_destinations: set(profile.credential_destinations),
    storage: set(profile.storage),
    retention_days: profile.retention_days,
  });
}

function profileAttributes(profile: ExecutionProfile | undefined): Attributes {
  return profile === undefined ? {} : { [TASK_ATTRIBUTES.execution_profile]: executionProfileAttribute(profile) };
}

/** The tracer the package writes through: the app's registered provider, or a no-op one. */
export function defaultTracer(): Tracer {
  return trace.getTracer("@yourfriendaaron/agent-runtime");
}

/** The remote parent every span of one agent task hangs off: stable across processes and retries. */
export function taskTraceContext(task_id: string): Context {
  const digest = createHash("sha256").update(`agent-task:${task_id}`).digest("hex");
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: digest.slice(0, 32),
    spanId: digest.slice(32, 48),
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
}

function taskAttributes(spec: AgentTaskSpec): Attributes {
  return {
    [GEN_AI.agent_id]: spec.agent.sub,
    [GEN_AI.agent_name]: spec.agent.name,
    [GEN_AI.agent_version]: spec.agent.version,
    [GEN_AI.conversation_id]: spec.task_id,
    [TASK_ATTRIBUTES.principal]: spec.agent.sub,
    [TASK_ATTRIBUTES.authority_mode]: spec.mode,
    [TASK_ATTRIBUTES.requester]: spec.requester_sub,
    [TASK_ATTRIBUTES.correlation_id]: spec.correlation_id,
    [TASK_ATTRIBUTES.envelope_id]: spec.envelope_id,
    [TASK_ATTRIBUTES.task_id]: spec.task_id,
  };
}

/** Runs `body` inside a span; a throw marks it failed with the error's class name and rethrows. */
async function within<T>(span: Span, body: (span: Span) => Promise<T>): Promise<T> {
  try {
    return await body(span);
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.setAttribute(GEN_AI.error_type, err instanceof Error ? err.name : "unknown");
    throw err;
  } finally {
    span.end();
  }
}

/** `chat {model}`: one model call the harness makes. */
export function chatSpan<T>(
  tracer: Tracer,
  args: { spec: AgentTaskSpec; round: number; provider: string; model: string; execution_profile?: ExecutionProfile },
  body: (span: Span) => Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(
    `${GEN_AI_OPERATIONS.chat} ${args.model}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        ...taskAttributes(args.spec),
        ...profileAttributes(args.execution_profile),
        [GEN_AI.operation]: GEN_AI_OPERATIONS.chat,
        [GEN_AI.provider]: args.provider,
        [GEN_AI.request_model]: args.model,
        [TASK_ATTRIBUTES.round]: args.round,
      },
    },
    taskTraceContext(args.spec.task_id),
  );
  return within(span, body);
}

/** Token usage on a `chat` span, when the provider reported it. */
export function recordUsage(span: Span, usage: { input_tokens?: number; output_tokens?: number }): void {
  if (usage.input_tokens !== undefined) span.setAttribute(GEN_AI.input_tokens, usage.input_tokens);
  if (usage.output_tokens !== undefined) span.setAttribute(GEN_AI.output_tokens, usage.output_tokens);
}

/** `execute_tool {tool}`: one act. */
export function executeToolSpan<T>(
  tracer: Tracer,
  args: { spec: AgentTaskSpec; round: number; tool: string; operation_id: string; execution_profile?: ExecutionProfile },
  body: (span: Span) => Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(
    `${GEN_AI_OPERATIONS.execute_tool} ${args.tool}`,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...taskAttributes(args.spec),
        ...profileAttributes(args.execution_profile),
        [GEN_AI.operation]: GEN_AI_OPERATIONS.execute_tool,
        [GEN_AI.tool_name]: args.tool,
        [GEN_AI.tool_call_id]: args.operation_id,
        [TASK_ATTRIBUTES.round]: args.round,
      },
    },
    taskTraceContext(args.spec.task_id),
  );
  return within(span, body);
}

/** Sets an act's or a task's closed outcome on its span. */
export function recordOutcome(span: Span, outcome: string): void {
  span.setAttribute(TASK_ATTRIBUTES.outcome, outcome);
}

/** `invoke_agent {agent}`: the whole agent task, written once it ends, from its start. */
export function writeInvokeAgentSpan(
  tracer: Tracer,
  args: { spec: AgentTaskSpec; provider: string; started_at: Date; ended_at: Date; outcome: string; rounds: number; execution_profile?: ExecutionProfile },
): void {
  const span = tracer.startSpan(
    `${GEN_AI_OPERATIONS.invoke_agent} ${args.spec.agent.name}`,
    {
      kind: SpanKind.CLIENT,
      startTime: args.started_at,
      attributes: {
        ...taskAttributes(args.spec),
        ...profileAttributes(args.execution_profile),
        [GEN_AI.operation]: GEN_AI_OPERATIONS.invoke_agent,
        [GEN_AI.provider]: args.provider,
        [TASK_ATTRIBUTES.round]: args.rounds,
        [TASK_ATTRIBUTES.outcome]: args.outcome,
      },
    },
    taskTraceContext(args.spec.task_id),
  );
  span.end(args.ended_at);
}
