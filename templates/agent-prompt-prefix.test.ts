/**
 * TEMPLATE — an app's own agent caches its prompt prefix in segments
 * (`contracts/guides/agent.md` "One cache breakpoint per run of change") and
 * carries the clock in each turn's opening user message (`contracts/mcp.md`
 * `MCP-29`). Copy to `apps/<app>/test/agent-prompt-prefix.test.ts` and fill
 * in the imports and the fixture below.
 *
 * It builds the turn's assembled request from a fixture and fails when the
 * request carries more cache breakpoints than the provider allows, which the
 * provider refuses, or when the bytes up to the last breakpoint move between
 * builds: again at the same clock (a counter), at another clock (the clock
 * belongs in the opening user message), or from the same rows in another
 * order (rows rendered unsorted). A prefix that moves one byte reads nothing
 * from the cache. It fails, too, when a turn's messages do not carry now as
 * `nowLine` states it (weekday, date, local time and IANA zone) in the user's
 * zone: an agent without it asks the person for today's date.
 */
import { describe, expect, it } from "vitest";
import { nowLine } from "@yourfriendaaron/capability";
import { cacheBreakpointFindings, prefixDeterminismFindings } from "@yourfriendaaron/conformance";
// FILL IN: the function that assembles a turn's model request from its
// context and the clock, and the context type it takes.
import { buildAgentRequest, type AgentContext } from "../src/agent.js";

/** FILL IN: the provider's breakpoint maximum (`contracts/guides/platform-adapters.md`). */
const MAX_BREAKPOINTS = 4;

/** FILL IN: a context that fills every segment (standing facts, the open page, the index), its rows in shuffled order. */
const CONTEXT: AgentContext = {} as AgentContext;
/** FILL IN: the same context with its rows in another order. */
const REORDERED: AgentContext = CONTEXT;
/** FILL IN: the user's stored IANA zone, as `CONTEXT` carries it. */
const TIME_ZONE = "America/Toronto";

const CLOCKS = [new Date("2026-03-02T09:00:00Z"), new Date("2026-03-02T17:30:00Z")] as const;

/** Every message's text, block by block, as the provider reads it. */
function messageText(request: ReturnType<typeof buildAgentRequest>): string {
  return (request.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))).join("\n");
}

describe("the agent's cached prefix", () => {
  it("carries no more breakpoints than the provider allows", () => {
    expect(cacheBreakpointFindings(buildAgentRequest(CONTEXT, CLOCKS[0]), { max: MAX_BREAKPOINTS })).toEqual([]);
  });

  it("is byte-identical across builds, clocks and row orders", () => {
    expect(prefixDeterminismFindings(buildAgentRequest, CONTEXT, { clocks: CLOCKS, equivalents: [REORDERED] })).toEqual([]);
  });

  it("carries now in the turn's messages, from the turn's own clock (MCP-29)", () => {
    for (const clock of CLOCKS) expect(messageText(buildAgentRequest(CONTEXT, clock))).toContain(nowLine({ now: clock, timeZone: TIME_ZONE }));
  });
});
