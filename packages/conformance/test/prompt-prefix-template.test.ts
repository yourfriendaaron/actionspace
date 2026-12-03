/**
 * `templates/agent-prompt-prefix.test.ts` asserts two calls over an app's own
 * builder. Its example module (`template-app/src/agent.ts`) is the prefix an
 * adopter's copy starts from: the same two calls, with the template's options,
 * pass over it and fail once a counter or the clock enters its prefix, and
 * its turn carries now as `nowLine` states it in the user's zone (`MCP-29`).
 */
import { describe, expect, it } from "vitest";
import { nowLine } from "@yourfriendaaron/capability";
import { cacheBreakpointFindings, prefixDeterminismFindings, type PromptRequest } from "../src/index.js";
import { buildAgentRequest, type AgentContext } from "./template-app/src/agent.js";

const MAX_BREAKPOINTS = 4;
const TIME_ZONE = "America/Toronto";
const CONTEXT: AgentContext = {
  timeZone: TIME_ZONE,
  rows: [
    { id: "evt-b", start: "2026-03-03T10:00Z" },
    { id: "evt-a", start: "2026-03-02T09:00Z" },
    { id: "evt-c", start: "2026-03-04T15:30Z" },
  ],
};
const REORDERED: AgentContext = { ...CONTEXT, rows: [CONTEXT.rows[2]!, CONTEXT.rows[0]!, CONTEXT.rows[1]!] };
const CLOCKS = [new Date("2026-03-02T09:00:00Z"), new Date("2026-03-02T17:30:00Z")] as const;

/** The template's second assertion, over any builder. */
const determinism = (build: (context: AgentContext, clock: Date) => PromptRequest) =>
  prefixDeterminismFindings(build, CONTEXT, { clocks: CLOCKS, equivalents: [REORDERED] });

/** The example builder with `text` prepended to its cached system block. */
const prefixed = (request: PromptRequest, text: string): PromptRequest => {
  const [block, ...rest] = request.system as { type: string; text: string }[];
  return { ...request, system: [{ ...block!, text: `${text}\n${block!.text}` }, ...rest] };
};

describe("the prompt prefix template over its example builder", () => {
  it("passes both assertions on the example prefix", () => {
    expect(cacheBreakpointFindings(buildAgentRequest(CONTEXT, CLOCKS[0]), { max: MAX_BREAKPOINTS })).toEqual([]);
    expect(determinism(buildAgentRequest)).toEqual([]);
  });

  it("carries now as nowLine states it in the user's zone, from the turn's own clock", () => {
    for (const clock of CLOCKS) {
      const text = (buildAgentRequest(CONTEXT, clock).messages ?? []).map((message) => String(message.content)).join("\n");
      expect(text).toContain(nowLine({ now: clock, timeZone: TIME_ZONE }));
    }
  });

  it("fails when a counter enters the prefix", () => {
    let turn = 0;
    const counting = (context: AgentContext, clock: Date) => prefixed(buildAgentRequest(context, clock), `turn ${(turn += 1)}`);
    expect(determinism(counting).map((finding) => finding.run)).toContain("repeat");
  });

  it("fails when the clock enters the prefix", () => {
    const clocked = (context: AgentContext, clock: Date) => prefixed(buildAgentRequest(context, clock), `as of ${clock.toISOString()}`);
    expect(determinism(clocked)).toMatchObject([{ kind: "prefix-moves", run: "clock" }]);
  });

  it("fails when the request carries a fifth breakpoint", () => {
    const marked = { type: "text", text: "segment", cache_control: { type: "ephemeral" } };
    const request = buildAgentRequest(CONTEXT, CLOCKS[0]);
    const five = { ...request, system: [...(request.system as object[]), marked, marked, marked, marked] };
    expect(cacheBreakpointFindings(five, { max: MAX_BREAKPOINTS })).toMatchObject([{ kind: "too-many-breakpoints", count: 5 }]);
  });
});
