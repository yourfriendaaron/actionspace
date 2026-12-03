/**
 * The adopter's module `templates/agent-prompt-prefix.test.ts` and
 * `templates/agent-tool-names.test.ts` import as `../src/agent.js`, so the
 * type checker holds the templates against the pack's real signatures.
 * `tsconfig.test.json` merges this directory with the repository root through
 * `rootDirs`. Vitest collects no file here;
 * `prompt-prefix-template.test.ts` runs the prompt-prefix template's
 * assertions over it.
 */
import { nowLine } from "@yourfriendaaron/capability";
import type { PromptRequest } from "../../../src/index.js";

export interface AgentContext {
  rows: readonly { id: string; start: string }[];
  /** The user's stored IANA zone, the one now is stated in. */
  timeZone: string;
}

export function buildAgentRequest(context: AgentContext, clock: Date): PromptRequest {
  const rows = [...context.rows].sort((a, b) => a.start.localeCompare(b.start));
  return {
    system: [{ type: "text", text: rows.map((row) => `${row.id} ${row.start}`).join("\n"), cache_control: { type: "ephemeral" } }],
    messages: [{ content: nowLine({ now: clock, timeZone: context.timeZone }) }],
  };
}

/** One tool of a turn's offered set, as `templates/agent-tool-names.test.ts` reads it. */
export interface OfferedTool {
  readonly name: string;
  readonly description: string;
  readonly input_schema: unknown;
}

/** The tools a turn offers under `scopes` (the full set when empty). */
export function offeredTools(_scopes: readonly string[]): OfferedTool[] {
  return [];
}

/** The text the model reads on a turn run under `scopes`. */
export function agentPromptText(_scopes: readonly string[]): string {
  return "";
}
