/**
 * A turn at a bound answers (`MCP-31`). The round at `max_rounds` is sent
 * with no tools to call (`tool_choice: none`) and the closing note, so the
 * model's last word is a reply, and a tool it proposes there never runs.
 * Every other bound the task hands off at (its time, its budget, a failing
 * provider and the rest) answers through `boundReply`: one plain account of
 * what the task did and what remains, never an error state.
 *
 * `boundReply` runs inside the workflow, so it is deterministic: it reads
 * the task's history (tool names and outcomes, never text) and fixed text.
 * `boundReplyFindings` is the check an app's own agent's test runs over a
 * turn driven to its bound (`templates/agent-bound-reply.test.ts`).
 */
import type { HandoffRecord } from "@yourfriendaaron/capability";
import { TOOL_NAME_SHAPE, toolNameOf } from "./harness.js";
import type { AgentTaskSpec, HandoffReason, TaskHistoryEntry, ToolResult, TriggerRef } from "./types.js";

/** What the model reads on the round at its bound, after the history. */
export const CLOSING_ROUND_NOTE =
  "This is the last round of this task: no tools are left to call. Answer now, in plain words for the person: say what you did and what remains.";

const WHY: Record<HandoffReason, string> = {
  round_limit: "The agent task used every round it is allowed.",
  wall_clock_limit: "The agent task reached its time limit.",
  model_unavailable: "The model provider kept failing, and the retries ran out inside the task's limits.",
  budget_exhausted: "The model budget for this agent task is spent.",
  envelope_inactive: "The authority this agent task acted under has ended.",
  agent_paused: "The agent was paused.",
  agent_asked: "The agent asked a person to take over.",
  act_failed: "An act kept failing after its retries.",
  outward_refused: "An act in the agent's own account tried to send something outward, which its own account never does.",
  target_leased: "Another agent task is writing the record this one was about to change.",
  subject_erased: "The record this agent task was started for no longer exists.",
  learning_refused: "A learning write was refused: the agent task had read a record it may not store derived text from.",
  no_consent: "A message to a contact was refused: the contact has not agreed to messages of that kind on that channel.",
  payee_mismatch: "A payout was refused before it was sent: its payee's details no longer match what the mandate signed or the payout recorded.",
  act_over_cap: "An act was refused before it ran: it is outside a cap or bound its mandate or budget sets. Nothing was sent.",
};

const NEXT: Record<HandoffReason, string> = {
  round_limit: "The rest of the ask remains: finish it from the steps above, by hand or in a new request.",
  wall_clock_limit: "The rest of the ask remains: finish it from the steps above, by hand or in a new request.",
  model_unavailable: "The rest of the ask remains: finish it by hand, or in a new request once the model provider is back.",
  budget_exhausted: "The rest of the ask remains: finish it by hand, or raise the budget and make a new request.",
  envelope_inactive: "The rest of the ask remains: make a new request if the work is still wanted.",
  agent_paused: "The rest of the ask remains: resume the agent and make a new request, or finish it by hand.",
  agent_asked: "Read what the agent found and take the next step.",
  act_failed: "The failed act and the rest of the ask remain: check its capability, then finish the work by hand.",
  outward_refused: "The message remains unsent: send it yourself, or ask the agent on request or under a mandate.",
  target_leased: "The change remains: check the record once the other task ends, then finish it by hand or in a new request.",
  subject_erased: "Nothing is left to do on it; make a new request if other work is wanted.",
  learning_refused: "Check the named source, then record what is wanted by hand, or make a new request that does not read it.",
  no_consent: "Reach the contact another way they agreed to, or record their consent first if they have given it.",
  payee_mismatch: "Check the payee's recorded details, then pay by hand or sign a mandate naming the payee as it now stands.",
  act_over_cap: "Check the act against the mandate's caps, then do it by hand or sign a mandate that covers it.",
};

/** The fixed reason a task stopped, as its handoff states it. */
export function whyStopped(reason: HandoffReason): string {
  return WHY[reason];
}

/** What remains after a task stopped for `reason`, as its handoff states it. */
export function whatRemains(reason: HandoffReason): string {
  return NEXT[reason];
}

/** A tool's name as a person reads it: the app prefix dropped, words spaced. */
function plainTool(app: string, name: string): string {
  const prefix = toolNameOf(app, "");
  const bare = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  return bare.replaceAll("_", " ");
}

const GROUPS: readonly { readonly label: string; readonly outcomes: readonly ToolResult["outcome"][] }[] = [
  { label: "Done", outcomes: ["done"] },
  { label: "Staged for a person to confirm", outcomes: ["staged"] },
  { label: "Held before it left", outcomes: ["held"] },
  { label: "Did not run", outcomes: ["refused", "not_run"] },
];

/** The most tools a group names; the rest are counted, so the handoff's `collected` stays well inside the kernel's cap. */
const WHAT_WAS_DONE_MAX_TOOLS = 8;

/** The code of a call to a tool that does not exist (`MCP-26`): its name is model text, so it is counted, never named. */
const UNKNOWN_TOOL = "unknown_tool";

/**
 * What the task did, from its history: each tool by its plain name and how
 * often, grouped by outcome, in the order the task first called it, at most
 * `WHAT_WAS_DONE_MAX_TOOLS` named a group. A call to a tool that does not
 * exist is counted, never named.
 */
export function whatWasDone(spec: Pick<AgentTaskSpec, "app">, history: readonly TaskHistoryEntry[]): string {
  const names = new Map<string, string>();
  for (const entry of history) {
    if (entry.kind === "turn" && "calls" in entry) for (const call of entry.calls) names.set(call.operation_id, call.name);
  }
  const counts = new Map<ToolResult["outcome"], Map<string, number>>();
  let unknown = 0;
  for (const entry of history) {
    if (entry.kind !== "tool_result") continue;
    const outcome = "result" in entry ? entry.result.outcome : entry.outcome;
    const code = "result" in entry ? entry.result.error_code : entry.error_code;
    const name = "result" in entry ? entry.result.name : names.get(entry.operation_id) ?? UNKNOWN_TOOL;
    if (code === UNKNOWN_TOOL || !TOOL_NAME_SHAPE.test(name)) {
      unknown += 1;
      continue;
    }
    const tool = plainTool(spec.app, name);
    const byTool = counts.get(outcome) ?? new Map<string, number>();
    byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
    counts.set(outcome, byTool);
  }
  const lines = GROUPS.flatMap(({ label, outcomes }) => {
    const tools = new Map<string, number>();
    for (const outcome of outcomes) for (const [tool, n] of counts.get(outcome) ?? []) tools.set(tool, (tools.get(tool) ?? 0) + n);
    const missing = outcomes.includes("not_run") ? unknown : 0;
    if (tools.size === 0 && missing === 0) return [];
    const listed = [...tools].slice(0, WHAT_WAS_DONE_MAX_TOOLS).map(([tool, n]) => (n === 1 ? tool : `${tool} (${String(n)} times)`));
    if (tools.size > WHAT_WAS_DONE_MAX_TOOLS) listed.push(`and ${String(tools.size - WHAT_WAS_DONE_MAX_TOOLS)} more`);
    if (missing > 0) listed.push(missing === 1 ? "1 call to a tool that does not exist" : `${String(missing)} calls to tools that do not exist`);
    return [`${label}: ${listed.join(", ")}.`];
  });
  return lines.length === 0 ? "Nothing was done before it stopped." : lines.join(" ");
}

/**
 * The one reply of a task the workflow hands off at a bound or a refusal:
 * the ask, what it did, why it stopped and what remains. Fixed text, the
 * plan and tool names only.
 */
export function boundReply(spec: Pick<AgentTaskSpec, "app" | "plan">, reason: HandoffReason, history: readonly TaskHistoryEntry[]): HandoffRecord {
  return {
    ask: spec.plan,
    collected: whatWasDone(spec, history),
    found: "What each step found is in the agent task's steps.",
    why_stopped: WHY[reason],
    recommended_step: NEXT[reason],
  };
}

/** The most unread triggers a handoff names; the rest are counted. */
const UNREAD_MAX_NAMED = 8;

/** `handoff` with the triggers that reached the task too late for it to read, by ids only, so the person does not lose them. */
export function withUnreadTriggers(handoff: HandoffRecord, unread: readonly TriggerRef[]): HandoffRecord {
  if (unread.length === 0) return handoff;
  const named = unread
    .slice(0, UNREAD_MAX_NAMED)
    .map(({ trigger_id, source }) => ("resource_type" in source ? `${source.resource_type} ${source.id}` : `trigger ${trigger_id}`));
  if (unread.length > UNREAD_MAX_NAMED) named.push(`${String(unread.length - UNREAD_MAX_NAMED)} more`);
  return {
    ...handoff,
    // First, so a long reason is what the post's cap cuts.
    why_stopped: `News that arrived while it worked was not read: ${named.join(", ")}. ${handoff.why_stopped}`,
    recommended_step: `Check the unread news first. ${handoff.recommended_step}`,
  };
}

// --- The check an app's own agent's test runs ------------------------------

/** A turn of an app's own agent, driven by a scripted model until it reached its round bound. */
export interface BoundTurn {
  /** The rounds the turn may take. */
  readonly max_rounds: number;
  /** Each model request the turn sent, in order: what it let the model call. */
  readonly requests: readonly { readonly tool_choice: string }[];
  /** Each tool the turn ran, with the round whose model call proposed it. */
  readonly ran: readonly { readonly round: number; readonly tool: string }[];
  /** How the turn ended, as the app records it: its state or outcome name. */
  readonly outcome: string;
  /** The text the person reads at the end of the turn. */
  readonly reply: string;
  /** Phrases the reply must carry: what the turn did and what remains, as the fixture's scripted turn left them. */
  readonly mentions: readonly string[];
}

export interface BoundReplyFinding {
  readonly kind: "bound-round-offered-tools" | "bound-round-ran-tool" | "error-state" | "no-reply" | "reply-misses" | "reply-defers";
  readonly message: string;
}

/** Outcome names that read as an error state to the person. */
const ERROR_STATES = /^(failed|failure|error|errored|aborted)$/i;

/** A reply that hands the person work the agent could finish, or speaks in mechanics. */
const DEFERS = /\b(ask (me )?again|try again|round limit|max_rounds|tool_choice|internal error)\b/i;

/** What is wrong with a turn at its bound (`MCP-31`); empty when it answered. */
export function boundReplyFindings(turn: BoundTurn): BoundReplyFinding[] {
  const findings: BoundReplyFinding[] = [];
  const last = turn.requests[turn.max_rounds - 1];
  if (last === undefined) {
    findings.push({ kind: "bound-round-offered-tools", message: `The turn sent ${String(turn.requests.length)} model requests; driven to its bound it sends ${String(turn.max_rounds)}.` });
  } else if (last.tool_choice !== "none") {
    findings.push({ kind: "bound-round-offered-tools", message: `The round at the bound (${String(turn.max_rounds)}) let the model call tools (tool_choice ${last.tool_choice}); it is sent with none.` });
  }
  for (const ran of turn.ran.filter((r) => r.round >= turn.max_rounds)) {
    findings.push({ kind: "bound-round-ran-tool", message: `${ran.tool}, proposed on the round at the bound, ran.` });
  }
  if (ERROR_STATES.test(turn.outcome)) findings.push({ kind: "error-state", message: `The turn ended in the error state "${turn.outcome}".` });
  if (turn.reply.trim() === "") findings.push({ kind: "no-reply", message: "The turn ended with no reply." });
  const lower = turn.reply.toLowerCase();
  for (const phrase of turn.mentions) {
    if (!lower.includes(phrase.toLowerCase())) findings.push({ kind: "reply-misses", message: `The reply does not say "${phrase}".` });
  }
  const deferred = DEFERS.exec(turn.reply);
  if (deferred !== null) findings.push({ kind: "reply-defers", message: `The reply says "${deferred[0]}": it states what was done and what remains instead.` });
  return findings;
}
