/**
 * `ARCH-21c`'s history check: every committed agent-task history passes, the
 * ones recorded before `transcript-store-v1` unchecked and the ones after it
 * (J3's `contact_message` triggers and J8's payouts among them) holding the listed fields only; the same history with an entry holding
 * another field, text or a slice-1 entry fails, citing `ARCH-21c`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TRANSCRIPT_STORE_PATCH_ID, checkHistoryShape } from "../src/index.js";

const dir = fileURLToPath(new URL("../../agent-runtime/test/histories/", import.meta.url));
const histories = readdirSync(dir)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ name, history: JSON.parse(readFileSync(`${dir}${name}`, "utf8")) as { events: Record<string, unknown>[] } }));
const PATCHED = `${TRANSCRIPT_STORE_PATCH_ID}.json`;
/** Every history recorded after the patch: slice 1's, the closing round's two, the list read's, J3's and J8's. */
const RECORDED_AFTER = [PATCHED, "closing-round.json", "list-read.json", "round-limit-before-closing.json", "purchase-cumulative-cap.json", "purchase-killed-mid-payout.json", "purchase-over-cap-confirmed.json", "purchase-payee-mismatch.json", "repair-no-consent.json", "repair-waited-resumed.json"];

const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64");
const unb64 = (value: string): string => Buffer.from(value, "base64").toString("utf8");

/** The recorded history with each modelRound input's `history` rewritten by `edit`. */
function rewritten(edit: (history: Record<string, unknown>[]) => Record<string, unknown>[]): unknown {
  const copy = structuredClone(histories.find((h) => h.name === PATCHED)?.history) as { events: Record<string, unknown>[] };
  for (const event of copy.events) {
    const scheduled = event["activityTaskScheduledEventAttributes"] as { activityType: { name: string }; input: { payloads: { data: string }[] } } | undefined;
    if (scheduled?.activityType.name !== "modelRound") continue;
    const payload = scheduled.input.payloads[0]!;
    const args = JSON.parse(unb64(payload.data)) as { history: Record<string, unknown>[] };
    payload.data = b64(JSON.stringify({ ...args, history: edit(args.history) }));
  }
  return copy;
}

/** The list read's history with each act answer's `set` rewritten by `edit`. */
function withSet(edit: (set: Record<string, unknown>) => unknown): unknown {
  const copy = structuredClone(histories.find((h) => h.name === "list-read.json")?.history) as { events: Record<string, unknown>[] };
  for (const event of copy.events) {
    const completed = event["activityTaskCompletedEventAttributes"] as { result?: { payloads?: { data: string }[] } } | undefined;
    const payload = completed?.result?.payloads?.[0] as { data?: string } | undefined;
    if (payload?.data === undefined) continue;
    const answer = JSON.parse(unb64(payload.data)) as { result?: { set?: Record<string, unknown> } };
    if (answer.result?.set === undefined) continue;
    payload.data = b64(JSON.stringify({ ...answer, result: { ...answer.result, set: edit(answer.result.set) } }));
  }
  return copy;
}

describe("checkHistoryShape", () => {
  it("passes every committed history, and checks the one recorded after the patch", () => {
    for (const { name, history } of histories) {
      const verdict = checkHistoryShape({ name, history });
      expect(verdict.report).toBe(`${name}: history shape ok.`);
      expect(verdict.patched).toBe(RECORDED_AFTER.includes(name));
    }
  });

  it("passes a list read's keyed set, and fails one holding the list input or an unlisted field (MCP-32)", () => {
    expect(checkHistoryShape({ name: "list-read.json", history: withSet((set) => set) }).ok).toBe(true);
    const raw = checkHistoryShape({ name: "list-read.json", history: withSet((set) => ({ ...set, set_id: '{"grant_id":"g-1"}' })) });
    expect(raw.ok).toBe(false);
    expect(raw.findings[0]?.path).toMatch(/set\.set_id$/);
    expect(raw.findings[0]?.message).toMatch(/ARCH-21c/);
    const extra = checkHistoryShape({ name: "list-read.json", history: withSet((set) => ({ ...set, filters: { grant_id: "g-1" } })) });
    expect(extra.findings.map((finding) => finding.path)).toContainEqual(expect.stringMatching(/set\.filters$/));
  });

  it("fails a post-patch history whose turn holds the model's text, citing ARCH-21c", () => {
    const history = rewritten((entries) =>
      entries.map((entry) => (entry["kind"] === "turn" ? { ...entry, turn: { kind: "finish", summary: "text the history must not hold" } } : entry)),
    );
    const verdict = checkHistoryShape({ name: PATCHED, history });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.path).toBe("history[1].turn");
    expect(verdict.findings[0]?.message).toMatch(/ARCH-21c \(.*architecture\.md\)/);
  });

  it("fails a tool result holding its output, a call holding its input, and a slice-1 entry after the patch", () => {
    const history = rewritten((entries) =>
      entries.map((entry) => {
        if (entry["kind"] === "tool_result") return { ...entry, output: { state: "open" } };
        if (entry["kind"] === "turn") return { ...entry, calls: (entry["calls"] as object[]).map((call) => ({ ...call, input: { grant_id: "g-1" } })) };
        return entry;
      }),
    );
    const paths = new Set(checkHistoryShape({ name: PATCHED, history }).findings.map((finding) => finding.path.replace(/^history\[\d+\]\./, "")));
    expect(paths).toEqual(new Set(["output", "calls[0].input"]));

    const legacy = rewritten((entries) => [...entries, { kind: "tool_result", round: 9, result: { name: "grants_read_grant", output: {} } }]);
    expect(checkHistoryShape({ name: PATCHED, history: legacy }).findings.map((finding) => finding.path)).toContainEqual(expect.stringMatching(/\.result$/));
  });

  it("fails a post-patch worker start holding a plan the model wrote, an act handed a call's input, and an answer holding text", () => {
    const json = (value: unknown) => ({ metadata: { encoding: b64("json/plain") }, data: b64(JSON.stringify(value)) });
    const history = (events: Record<string, unknown>[]) => ({
      events: [
        { eventId: "1", workflowExecutionStartedEventAttributes: { input: { payloads: [json({ task_id: "tsk_o", plan: "The requester's plan." })] } } },
        { eventId: "2", markerRecordedEventAttributes: { markerName: "core_patch", details: { "patch-data": { payloads: [json({ id: TRANSCRIPT_STORE_PATCH_ID })] } } } },
        ...events,
      ],
    });
    const child = (spec: unknown) => ({ eventId: "3", startChildWorkflowExecutionInitiatedEventAttributes: { input: { payloads: [json(spec)] } } });
    const paths = (events: Record<string, unknown>[]) => checkHistoryShape({ name: "fixture.json", history: history(events) }).findings.map((finding) => finding.path);

    expect(paths([child({ task_id: "tsk_w", plan: "A plan the model wrote." })])).toEqual(["child.plan"]);
    // Named by reference, or the orchestrator's own plan: ids and the requester's text only.
    expect(paths([child({ task_id: "tsk_w", plan: "", plan_ref: { task_id: "tsk_o", transcript_id: "tsk_o:s1", index: 0 } }), child({ plan: "The requester's plan." })])).toEqual([]);
    expect(paths([{ eventId: "4", activityTaskScheduledEventAttributes: { activityType: { name: "act" }, input: { payloads: [json({ call: { name: "x", input: {} } })] } } }])).toEqual(["input.call"]);
    expect(paths([{ eventId: "5", activityTaskCompletedEventAttributes: { result: { payloads: [json({ kind: "result", worker: { plan: "text" } })] } } }])).toEqual(["result.worker.plan"]);
    const message = checkHistoryShape({ name: "fixture.json", history: history([child({ plan: "A plan the model wrote." })]) }).findings[0]?.message;
    expect(message).toMatch(/ARCH-21c \(.*architecture\.md\)/);
  });

  it("passes a contact message trigger holding ids, and fails one holding the message's text (CNT-08)", () => {
    const source = { kind: "contact_message", provider: "scripted-channel", contact_id: "ct_1", message_ref: "sci_1" };
    const withTrigger = (extra: Record<string, unknown>) =>
      rewritten((entries) => [...entries, { kind: "trigger", trigger: { trigger_id: "trg_1", kind: "contact_message", dedupe_key: "contact_message:x", source: { ...source, ...extra } } }]);
    expect(checkHistoryShape({ name: PATCHED, history: withTrigger({}) }).ok).toBe(true);
    const paths = checkHistoryShape({ name: PATCHED, history: withTrigger({ text: "no heating" }) }).findings.map((finding) => finding.path.replace(/^history\[\d+\]\./, ""));
    expect(new Set(paths)).toEqual(new Set(["trigger.source.text"]));
  });

  it("checks nothing in a history with no patch marker", () => {
    const before = histories.find((h) => h.name === "completed-after-wait.json")?.history;
    expect(checkHistoryShape({ name: "completed-after-wait.json", history: before })).toMatchObject({ ok: true, patched: false });
  });
});
