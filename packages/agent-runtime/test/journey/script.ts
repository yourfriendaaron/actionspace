/**
 * Journey J1's script: what happens on each simulated day, and what the
 * grant watcher does each time a purchase request wakes it. The native run
 * turns the agent's part into the scripted model's rounds; the external run
 * replays the same tool calls from a scripted MCP client. No real model is
 * called.
 */
import type { HandoffRecord } from "@yourfriendaaron/capability";
import type { ToolCall } from "../../src/index.js";
import type { ScriptedLine } from "../../src/testing.js";
import { FUNDING_NAMES as N } from "../../../kernel-fixture/src/capabilities/funding-grant/names.js";
import { J1_GRANT, J1_PURCHASE_REQUESTS } from "../../../kernel-fixture/src/capabilities/funding-grant/seed.js";

export type JourneyEvent =
  | { readonly kind: "purchase_request"; readonly reference: string; readonly amount_minor: number }
  | { readonly kind: "confirm_hold"; readonly purchase_request: string }
  /** The native run's worker dies during the PR-2 hold, after the capability committed and before the engine heard. */
  | { readonly kind: "worker_crash" }
  | { readonly kind: "demote_finance_officer" }
  /** The native run's worker is replaced by one running the next workflow code. */
  | { readonly kind: "deploy" }
  /** Nothing but the kernel's tick. */
  | { readonly kind: "tick" };

/** Hours after the journey's start, and what happens then, in order. The kernel's inbox drain runs at every step. */
export const DAY_SCRIPT: readonly { readonly at_hours: number; readonly event: JourneyEvent }[] = [
  ...J1_PURCHASE_REQUESTS.map((request) => ({
    at_hours: request.day * 24,
    event: { kind: "purchase_request", reference: request.reference, amount_minor: request.amount_minor } as const,
  })),
  // Inside the hold's 24-hour challenge.
  { at_hours: 2 * 24 + 6, event: { kind: "confirm_hold", purchase_request: "pur_1" } as const },
  { at_hours: 5 * 24, event: { kind: "worker_crash" } as const },
  // No one confirms PR-2's hold: it lapses 24 hours after its post, and the drain hands it to the requester.
  { at_hours: 7 * 24, event: { kind: "tick" } as const },
  { at_hours: 12 * 24, event: { kind: "demote_finance_officer" } as const },
  { at_hours: 20 * 24, event: { kind: "deploy" } as const },
  // The grant closes.
  { at_hours: 30 * 24 + 1, event: { kind: "tick" } as const },
].sort((a, b) => a.at_hours - b.at_hours);

const tool = (capability: string) => `${N.app}_${capability}`;
const readGrant: ToolCall = { name: tool(N.read_funding_grant), input: { funding_grant_id: J1_GRANT.id } };
const readRequest = (id: string): ToolCall => ({ name: tool(N.read_purchase_request), input: { funding_grant_id: J1_GRANT.id, purchase_request_id: id } });
const stageHold = (id: string): ToolCall => ({ name: tool(N.stage_hold), input: { funding_grant_id: J1_GRANT.id, purchase_request_id: id } });

/** The purchase request ids the app assigns, in arrival order. */
export const PURCHASE_REQUEST_IDS = J1_PURCHASE_REQUESTS.map((_, index) => `pur_${String(index + 1)}`);

/**
 * The agent's rounds on each wake: each inner list is one round's tool calls.
 * PR-4 never wakes it: the task ended on PR-3.
 */
export const AGENT_WAKES: readonly (readonly (readonly ToolCall[])[])[] = [
  [[readGrant, readRequest("pur_1")], [stageHold("pur_1")]],
  [[readGrant, readRequest("pur_2")], [stageHold("pur_2")]],
  [[readRequest("pur_3"), stageHold("pur_3")]],
];

/** What the agent hands its requester when its acts are refused (after the demotion). */
export const AGENT_HANDOFF: HandoffRecord = {
  ask: `Watch ${J1_GRANT.reference} until it closes and hold any purchase request it cannot cover.`,
  collected: "PR-3 arrived and asks for more than the grant can cover.",
  found: "Reading PR-3 and staging its hold were refused: the authority behind this watch no longer reaches the grant.",
  why_stopped: "The agent's acts are refused under the finance officer's request.",
  recommended_step: "Review PR-3 yourself, or ask someone who holds the finance officer role to start a new watch.",
};

/** Longer than the watch: the agent waits on triggers, never on its timer. */
const WAIT_SECONDS = 31 * 24 * 3600;

/** The scripted model's rounds: each wake's rounds, then a wait; the last wake ends in the handoff. */
export function scriptedRounds(): ScriptedLine[] {
  const rounds: ScriptedLine[] = [];
  AGENT_WAKES.forEach((wake, index) => {
    for (const calls of wake) rounds.push({ output: { tool_calls: calls.map((call) => ({ name: call.name, input: call.input })) } });
    rounds.push(index === AGENT_WAKES.length - 1 ? { output: { handoff: AGENT_HANDOFF } } : { output: { wait_seconds: WAIT_SECONDS } });
  });
  return rounds;
}
