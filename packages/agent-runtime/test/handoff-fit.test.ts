/**
 * A handed-off task's post fits the kernel's inbox schema: each handoff
 * field within its cap and never empty, and the rendered text within 4000
 * characters, cut with a fixed pointer to the task's steps. Checked against
 * the kernel's own `post_inbox_item` input schema.
 */
import { describe, expect, it } from "vitest";
import { Registry } from "@yourfriendaaron/capability";
import type { HandoffRecord } from "@yourfriendaaron/capability";
import { declareInboxCapabilities } from "../../kernel/src/capabilities/inbox/inbox.js";
import { fitHandoff } from "../src/activities.js";
import { boundReply } from "../src/index.js";
import type { TaskHistoryEntry, ToolResult } from "../src/index.js";
import { APP, appFixture, taskSpec } from "./support/fixture.js";

const kernel = new Registry();
declareInboxCapabilities({ directory: {} as never }, kernel);
const postSchema = kernel.get("post_inbox_item")!.input;

const post = (handoff: HandoffRecord, rendered: string) => ({
  kind: "handoff",
  app: APP,
  ref_id: "tsk_fit",
  rendered,
  recipient_sub: "usr_finance_officer",
  deadline: new Date(0).toISOString(),
  handoff,
  correlation_id: "cor_fit",
});

/** Forty distinct tools of the longest name in every outcome, and 500 calls to tools that do not exist. */
function worstHistory(): TaskHistoryEntry[] {
  const outcomes: ToolResult["outcome"][] = ["done", "staged", "held", "refused"];
  const named = outcomes.flatMap((outcome, g) =>
    Array.from({ length: 10 }, (_, i): TaskHistoryEntry => ({
      kind: "tool_result",
      round: g * 10 + i,
      result: { name: `${APP}_${`${String.fromCharCode(97 + g)}${String(i)}`.padEnd(64 - APP.length - 1, "x")}`, operation_id: `op_${String(g * 10 + i)}`, outcome },
    })),
  );
  const unknown = Array.from({ length: 500 }, (_, i): TaskHistoryEntry => ({
    kind: "tool_result",
    round: 100 + i,
    result: { name: `bad_${String(i)}`, operation_id: `op_bad_${String(i)}`, outcome: "not_run", error_code: "unknown_tool" },
  }));
  return [...named, ...unknown];
}

describe("the handoff a task posts", () => {
  it("fits a 2000-character plan with the longest bound reply, and a 10000-character model handoff, to the kernel's post", () => {
    const fromBound = boundReply({ app: APP, plan: "p".repeat(2000) }, "round_limit", worstHistory());
    const model: HandoffRecord = { ask: "a".repeat(10_000), collected: "c".repeat(10_000), found: "f".repeat(10_000), why_stopped: "w".repeat(10_000), recommended_step: "r".repeat(10_000) };
    for (const handoff of [fromBound, model]) {
      const fitted = fitHandoff(handoff);
      const rendered = `Asked: ${fitted.ask}\nCollected: ${fitted.collected}\nFound: ${fitted.found}\nWhy it stopped: ${fitted.why_stopped}\nRecommended next step: ${fitted.recommended_step}`;
      expect(rendered.length).toBeLessThanOrEqual(4000);
      expect(postSchema.safeParse(post(fitted, rendered)).success).toBe(true);
    }
    expect(fitHandoff(model).found).toMatch(/… see the agent task's steps\.$/);
    // A bound reply that already fits passes unchanged.
    const small = boundReply({ app: APP, plan: "Watch the grant." }, "round_limit", []);
    expect(fitHandoff(small)).toEqual(small);
  });

  it("gives an empty or missing field fixed text", () => {
    const fitted = fitHandoff({ ask: "Watch.", collected: "", found: "   ", why_stopped: undefined as unknown as string, recommended_step: "Do it." });
    expect([fitted.collected, fitted.found, fitted.why_stopped]).toEqual(Array(3).fill("Nothing was recorded here; see the agent task's steps."));
  });

  it("posts the fitted handoff when the task ends handed off", async () => {
    const app = appFixture();
    const spec = taskSpec({ plan: "p".repeat(2000) });
    await app.activities.beginTask({ spec, trigger_id: "trg_fit" });
    const handoff: HandoffRecord = { ask: "a", collected: "c".repeat(10_000), found: "f".repeat(10_000), why_stopped: "", recommended_step: "r".repeat(3000) };
    await app.activities.endTask({ spec, end: { kind: "handed_off", reason: "agent_asked", handoff }, started_at_ms: 0, rounds: 1 });
    const { inbox_item_id: _id, ...item } = app.authority.inbox.items.at(-1)!;
    expect(postSchema.safeParse({ ...item, deadline: new Date(item.deadline).toISOString() }).error?.issues).toBeUndefined();
  });
});
