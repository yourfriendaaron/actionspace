// SECURITY: the one path from a capability to the agent sandbox, and the wrapper its output reaches a model through, `contracts/security.md` "Security-sensitive paths".
/**
 * Code a cloud agent writes runs only here (`SEC-31a`): `ctx.sandbox` on a
 * capability declaring `sandbox_run`, through the app's `AgentSandbox` port,
 * bounded by the declaration and never by the handler. An agent's run
 * reserves kind `sandbox` at its declared ceiling (a count of one, plus its
 * cost in micro-units where declared) before it starts, and settles once it
 * returns, whatever the unit then does: the compute was spent (`CAP-18b`).
 * What the run returns is ingested external text (`SEC-08`): every field the
 * code produced is wrapped before a handler, and so a model, reads it.
 */
import type { AuthzContext, OperatorContext } from "./context.js";
import type { RegisteredCapability } from "./descriptor.js";
import type { AgentAdmission } from "./agent-admission.js";
import type { AgentSandboxRequest, AgentSandboxResult, IngestedSandboxResult, SandboxReserve } from "./agent-ports.js";
import { AGENT_SANDBOX_OUTPUT_MAX_BYTES, KernelUnreachable } from "./agent-ports.js";
import { InternalError, ServiceUnavailable, SpendCapReached } from "./errors.js";
import { wrapExternal } from "./external.js";
import type { CapabilityRuntimePorts } from "./ports.js";
import { errorLogFields } from "./redact.js";

/** The tags an agent sandbox run's output is wrapped in, sealed against each other. */
export const AGENT_SANDBOX_TAGS = {
  stdout: "sandbox_stdout",
  stderr: "sandbox_stderr",
  file: "sandbox_file",
  egress_refused: "sandbox_egress_refused",
} as const;

const VOCABULARY: readonly string[] = Object.values(AGENT_SANDBOX_TAGS);

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** The longest prefix of `text` within `budget` UTF-8 bytes, never splitting a character. */
function prefixWithin(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (byteLength(text) <= budget) return text;
  let used = 0;
  let end = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (used + size > budget) break;
    used += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** UTF-8 bytes of a result's output: stdout, stderr, every file's path and content, and every refused host. */
export function agentSandboxOutputBytes(result: Pick<AgentSandboxResult, "stdout" | "stderr" | "files" | "egress_refusals">): number {
  return (
    byteLength(result.stdout) +
    byteLength(result.stderr) +
    result.files.reduce((sum, file) => sum + byteLength(file.path) + byteLength(file.content), 0) +
    result.egress_refusals.reduce((sum, host) => sum + byteLength(host), 0)
  );
}

/**
 * The result cut to `max_bytes` of output, in order: stdout, stderr, each
 * file (a file whose path no longer fits is dropped, else its content cut),
 * then each refused host (dropped once none fits). An adapter caps its own
 * output; this is what a stand-in and the core both cut with, so an over-cap
 * adapter still never reaches a model.
 */
export function capAgentSandboxResult(
  result: AgentSandboxResult,
  max_bytes: number = AGENT_SANDBOX_OUTPUT_MAX_BYTES,
): { result: AgentSandboxResult; truncated: boolean } {
  if (agentSandboxOutputBytes(result) <= max_bytes) return { result, truncated: false };
  let left = max_bytes;
  const take = (text: string): string => {
    const kept = prefixWithin(text, left);
    left -= byteLength(kept);
    return kept;
  };
  const whole = (text: string): boolean => {
    if (byteLength(text) > left) return false;
    left -= byteLength(text);
    return true;
  };
  const stdout = take(result.stdout);
  const stderr = take(result.stderr);
  const files = result.files.flatMap((file) => (whole(file.path) ? [{ path: file.path, content: take(file.content) }] : []));
  const egress_refusals = result.egress_refusals.filter((host) => whole(host));
  return { result: { ...result, stdout, stderr, files, egress_refusals }, truncated: true };
}

/** `SEC-08`: every field the run's code produced, wrapped and sealed; output past the cap is cut first. */
export function ingestSandboxResult(result: AgentSandboxResult): IngestedSandboxResult {
  const { result: capped, truncated } = capAgentSandboxResult(result);
  const wrap = (tag: string, text: string, attrs?: Record<string, string>): string =>
    wrapExternal(tag, text, attrs === undefined ? { vocabulary: VOCABULARY } : { vocabulary: VOCABULARY, attrs });
  return {
    stdout: wrap(AGENT_SANDBOX_TAGS.stdout, capped.stdout),
    stderr: wrap(AGENT_SANDBOX_TAGS.stderr, capped.stderr),
    files: capped.files.map((file) => wrap(AGENT_SANDBOX_TAGS.file, file.content, { path: file.path })),
    // The host the code tried is the code's own text.
    egress_refusals: capped.egress_refusals.map((host) => wrap(AGENT_SANDBOX_TAGS.egress_refused, host)),
    exit: Number.isSafeInteger(capped.exit) ? capped.exit : -1,
    truncated,
  };
}

/**
 * `ctx.sandbox`'s body: refuses a capability with no `sandbox_run` or no
 * port, reserves an agent's run, runs it under the declaration, settles, and
 * returns the result wrapped. A caller who is no agent reserves nothing: the
 * agent ledger books cloud agents' buckets only.
 */
export async function runAgentSandbox(args: {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  ctx: AuthzContext | OperatorContext;
  admission: AgentAdmission;
  /** The run's business operation id: stable across the invocation's retries (`CAP-31a`). */
  operation_id: string;
  correlation_id: string;
  request: AgentSandboxRequest;
  /** A worker task's orchestrator: the run also books that task's bucket (`CAP-18b`, `IDN-14e`). */
  parent_task_id?: string | undefined;
  /** The agent task the run spends for; the ledger records it (`CAP-18b`). */
  task_id?: string | undefined;
}): Promise<IngestedSandboxResult> {
  const { ports, cap, correlation_id } = args;
  const ids = { capability: cap.name, correlation_id };
  const declared = cap.sandbox_run;
  if (declared === undefined) {
    ports.logger.internal("agent_sandbox_undeclared", ids);
    throw new InternalError(`${cap.name}: ctx.sandbox runs only for a capability declaring sandbox_run (SEC-31a).`);
  }
  const sandbox = ports.agent_sandbox;
  if (sandbox === undefined) {
    ports.logger.internal("agent_sandbox_unwired", ids);
    throw new InternalError(`${cap.name}: sandbox_run is declared and no agent sandbox port is wired (SEC-31a).`);
  }
  if (typeof args.request.code !== "string") throw new InternalError(`${cap.name}: ctx.sandbox takes the code as text.`);

  // Keyed on the envelope, as admission is, so a token derived from an agent's is charged to it.
  const agent = args.ctx.principal.type === "agent" || args.ctx.envelope_id !== undefined;
  let reservation_id: string | undefined;
  if (agent) {
    if (args.admission.kind !== "admitted") throw new ServiceUnavailable("The agent sandbox run's budget cannot be read. Retry.");
    const ledger = ports.agent_authority?.ledger;
    if (ledger === undefined) {
      ports.logger.internal("agent_sandbox_reserve_failed", ids);
      throw new ServiceUnavailable("The agent sandbox run's budget cannot be read. Retry.");
    }
    const envelope = args.admission.envelope;
    const reserve: SandboxReserve = {
      kind: "sandbox",
      operation_id: args.operation_id,
      agent_sub: envelope.agent_sub,
      envelope_id: envelope.envelope_id,
      app: ports.app,
      correlation_id,
      ...(args.parent_task_id === undefined ? {} : { parent_task_id: args.parent_task_id }),
      ...(args.task_id === undefined ? {} : { task_id: args.task_id }),
      ceiling_count: 1,
      ...(declared.ceiling.cost_micro === undefined || declared.ceiling.currency === undefined
        ? {}
        : { ceiling_micro: declared.ceiling.cost_micro, currency: declared.ceiling.currency }),
      wall_clock_deadline: new Date(ports.now().getTime() + declared.wall_clock_s * 1000),
    };
    let verdict;
    try {
      verdict = await ledger.reserve(reserve);
    } catch (err) {
      ports.logger.internal("agent_sandbox_reserve_failed", { ...ids, ...errorLogFields(err) });
      throw new ServiceUnavailable(
        err instanceof KernelUnreachable ? "The agent ledger cannot be reached. Retry." : "The agent sandbox run's budget cannot be read. Retry.",
      );
    }
    if (!verdict.ok) {
      ports.logger.internal("agent_model_budget_refused", ids);
      throw new SpendCapReached("The agent sandbox budget is reached.", verdict.retry_after_seconds);
    }
    reservation_id = verdict.reservation_id;
  }

  /** Never throws: false when the ledger failed, which is logged, and recovery releases the reservation past its deadline. */
  const finish = async (outcome: "settle" | "release"): Promise<boolean> => {
    if (reservation_id === undefined) return true;
    const ledger = ports.agent_authority?.ledger;
    try {
      if (ledger === undefined) throw new Error("No agent ledger is wired.");
      if (outcome === "settle") await ledger.settle({ reservation_id, correlation_id });
      else await ledger.release({ reservation_id, correlation_id });
      return true;
    } catch (err) {
      ports.logger.internal("agent_sandbox_finish_failed", { ...ids, outcome, ...errorLogFields(err) });
      return false;
    }
  };

  let result: AgentSandboxResult;
  try {
    result = await sandbox.run({
      code: args.request.code,
      files: args.request.files ?? [],
      ceiling: declared.ceiling,
      wall_clock_s: declared.wall_clock_s,
      egress: declared.egress,
    });
  } catch (err) {
    ports.logger.internal("agent_sandbox_run_failed", { ...ids, error_name: err instanceof Error ? err.name : "unknown" });
    await finish("release");
    throw new ServiceUnavailable("The agent sandbox could not run the code. Retry.");
  }
  await finish("settle");
  const ingested = ingestSandboxResult(result);
  if (ingested.truncated) ports.logger.internal("agent_sandbox_output_over_cap", ids);
  return ingested;
}
