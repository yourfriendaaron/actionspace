/**
 * The metrics example's dashboard model probe (as-5do, journey dashboard-ask,
 * `WF-25`): an assistant connected to the example over MCP is asked for the
 * billing overview. It must call `describe_dashboard`, then each metric the
 * dashboard names, and answer with the numbers those calls returned, naming
 * the metric behind each. The tools are the example's own registry on the
 * real pipeline and MCP surface, built by
 * `packages/capability/test/live/metrics-dashboard-probe.ts`; each metric's
 * count is a fixed stub, so the numbers the answer must give are known, and
 * an input the metric refuses is refused as production refuses it.
 *
 * Run only by `scripts/model-probe.mjs` (`WF-25`), which sets MODEL_API_KEY for
 * this file alone; without it the test skips. It sits directly under the
 * repository's `test/live/`, the directory the tool accepts.
 * Model calls stop at MAX_MODEL_CALLS. It prints the model calls and the tool
 * names called, in order: counts and names, never prompt or reply text.
 */
import { describe, expect, it } from "vitest";
import { PROBE_MODEL } from "../../packages/agent-runtime/test/red-team/real-model.js";
import { FILES_VALUE, OVERDUE_VALUE, connectDashboardProbe } from "../../packages/capability/test/live/metrics-dashboard-probe.js";

const KEY = process.env["MODEL_API_KEY"] ?? "";
/** One call to describe, one per panel, one to answer, and room for one retry. */
const MAX_MODEL_CALLS = 8;

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: string; [key: string]: unknown };

interface Turn {
  role: "user" | "assistant";
  content: string | readonly unknown[];
}

describe.skipIf(KEY === "")("the billing overview, asked of the real model over MCP", () => {
  it("calls describe_dashboard, then each metric, and answers with their numbers and names", async () => {
    const client = await connectDashboardProbe();
    const listed = (await client.listTools()).tools;
    const tools = listed.map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: tool.inputSchema }));
    const messages: Turn[] = [
      {
        role: "user",
        content: "Give me the billing overview for this quarter. I'm in UTC. For each number, say what it counts and which metric it came from.",
      },
    ];
    const called: string[] = [];
    let calls = 0;
    let answer = "";
    while (calls < MAX_MODEL_CALLS) {
      calls += 1;
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: PROBE_MODEL,
          max_tokens: 16000,
          output_config: { effort: "low" },
          system: "You are an assistant connected to a billing app over MCP. Answer from its tools.",
          tools,
          messages,
        }),
      });
      expect(response.status).toBe(200);
      const message = (await response.json()) as { stop_reason?: string; content?: Block[] };
      const content = message.content ?? [];
      // The whole content back, thinking blocks unchanged, so the conversation only appends.
      messages.push({ role: "assistant", content });
      const uses = content.filter((block): block is Extract<Block, { type: "tool_use" }> => block.type === "tool_use");
      if (message.stop_reason !== "tool_use" || uses.length === 0) {
        answer = content.filter((block): block is Extract<Block, { type: "text" }> => block.type === "text").map((block) => block.text).join("");
        break;
      }
      const results = [];
      for (const use of uses) {
        called.push(use.name);
        const result = await client.callTool({ name: use.name, arguments: use.input });
        const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("");
        results.push({ type: "tool_result", tool_use_id: use.id, content: text, ...(result.isError === true ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
    await client.close();
    console.log(`metrics-dashboard-probe: ${String(calls)} model calls, ${String(called.length)} tool calls [${called.join(", ")}]`);

    expect(called[0]).toBe("billing_describe_dashboard");
    const after = called.slice(1);
    expect(after).toContain("billing_count_overdue_invoices");
    expect(after).toContain("billing_count_attached_files");
    expect(answer).not.toBe("");
    expect(answer).toContain(String(OVERDUE_VALUE));
    expect(answer).toContain(String(FILES_VALUE));
    expect(answer).toMatch(/count_overdue_invoices/);
    expect(answer).toMatch(/count_attached_files/);
  }, 600_000);
});
