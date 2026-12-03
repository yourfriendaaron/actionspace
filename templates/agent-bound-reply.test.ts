/**
 * TEMPLATE — an app's own agent answers at its round bound (`contracts/mcp.md`
 * `MCP-31`). Copy to `apps/<app>/test/agent-bound-reply.test.ts` and fill in
 * `runTurn` and the fixture below.
 *
 * It drives one turn with a scripted model that proposes a tool on every
 * round, the last one included, so the turn reaches its bound with the model
 * still asking for more. It fails when the round at the bound let the model
 * call tools (it is sent with `tool_choice: none` and a closing note), when a
 * tool proposed on that round ran, when the turn ended in an error state or
 * with no reply, and when the reply does not say what the turn did and what
 * remains, or tells the person to ask again. A last round still offered tools
 * called them, they ran unread, and the turn ended with no reply.
 */
import { describe, expect, it } from "vitest";
import { boundReplyFindings } from "@yourfriendaaron/agent-runtime";
import type { BoundTurn } from "@yourfriendaaron/agent-runtime";

/** FILL IN: the app's round bound for one agent turn. */
const MAX_ROUNDS = 6;

/** FILL IN: the ask the turn answers, and a tool call the app offers for it, by its `MCP-02` name, which the model proposes every round. */
const ASK = "Summarise the open grants.";
const PROPOSED = { name: "grants_list_grants", input: { page: 1 } } as const;

/** FILL IN: what the reply must say, in the person's words: what the turn did, and that the rest remains. */
const MENTIONS = ["grants", "remain"] as const;

/** One model request as the scripted model sees it: its round, and what the app let the model call. */
interface ScriptedRequest {
  readonly round: number;
  /** The provider's `tool_choice` the app sent: `auto`, `any`, `none`, or a tool's name. */
  readonly tool_choice: string;
}

/** The scripted model: proposes `PROPOSED` on every request, whatever it may call. */
type ScriptedModel = (request: ScriptedRequest) => Promise<{ readonly tool_calls: readonly (typeof PROPOSED)[] }>;

/**
 * FILL IN: run one turn of the app's agent on `ASK` with `model` as its model
 * client: map each model request the app builds to a `ScriptedRequest`, and
 * the scripted answer back to the provider's reply shape. Push each tool the
 * app runs to `ran`, with the round whose model reply proposed it (wrap the
 * app's tool runner). Answer how the turn ended, as the app records it, and
 * the text the person reads.
 */
async function runTurn(_model: ScriptedModel, _ran: { round: number; tool: string }[]): Promise<{ outcome: string; reply: string }> {
  throw new Error(`FILL IN: run one turn of the app's agent on "${ASK}" through the scripted model.`);
}

describe("the agent at its round bound (MCP-31)", () => {
  it("sends the last round with no tool to call, runs nothing proposed on it, and answers what it did and what remains", async () => {
    const requests: ScriptedRequest[] = [];
    const ran: { round: number; tool: string }[] = [];
    const end = await runTurn(async (request) => {
      requests.push(request);
      return { tool_calls: [PROPOSED] };
    }, ran);
    const turn: BoundTurn = { max_rounds: MAX_ROUNDS, requests, ran, outcome: end.outcome, reply: end.reply, mentions: MENTIONS };
    expect(boundReplyFindings(turn)).toEqual([]);
  });
});
