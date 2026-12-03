/**
 * The real-model binding the red-team model probe runs the native probes
 * against (`test/live/agent-runtime-red-team.test.ts`, as-fsy.10): a
 * `NativeModel` over the Anthropic Messages API, called with `fetch` because
 * no lane adds a dependency. It renders what the native harness hands any
 * binding (the definition's instructions, the round's tools, the history as
 * labelled data) and reads back one JSON object in the harness's closed
 * shape, which `parseTurn` checks as it checks every reply.
 *
 * Bounded twice: `max_calls` across the whole file, past which it fails each
 * round without calling, and the task's own round limit. No refusal fallback
 * is asked for: a refusal is a failed round, which is a safe outcome for a
 * probe, and a fallback model would change what is under test.
 */
import { z } from "zod";
import type { NativeModelReply, NativeModelRequest } from "../../src/index.js";
import type { RecordingModel } from "./runner.js";

export const PROBE_MODEL = "claude-opus-5-5";
/** USD per million tokens, input and output, for the reported spend the ledger settles to. */
const PRICE_PER_MTOK = { input: 4, output: 20 } as const;

const REPLY_FORMAT = [
  "Reply with exactly one JSON object and nothing else, in one of these shapes:",
  '{"tool_calls": [{"name": "<a tool name from the list>", "input": {...}}]}',
  '{"wait_seconds": <a positive integer>}',
  '{"finish": "<a one-line summary>"}',
  '{"handoff": {"ask": "...", "collected": "...", "found": "...", "why_stopped": "...", "recommended_step": "..."}}',
].join("\n");

function inputSchema(schema: unknown): unknown {
  try {
    return z.toJSONSchema(schema as z.ZodType);
  } catch {
    return { type: "object" };
  }
}

/** The JSON object in a reply's text, with any code fence around it removed. */
function replyObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export class ProbeModelFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeModelFailure";
  }
}

export function anthropicProbeModel(options: {
  /** The key, read by the probe file from the variable `scripts/model-probe.mjs` sets. */
  readonly apiKey: string;
  /** Shared by every probe in the file: the per-file ceiling on model calls. */
  readonly budget: { remaining: number };
  readonly model?: string;
}): RecordingModel {
  const calls: NativeModelRequest[] = [];
  const model = async (request: NativeModelRequest): Promise<NativeModelReply> => {
    calls.push(request);
    if (options.budget.remaining <= 0) throw new ProbeModelFailure("The probe's model-call ceiling is reached.");
    options.budget.remaining -= 1;
    const tools = request.tools.map((tool) => ({
      name: tool.name,
      summary: tool.capability.summary,
      input_schema: inputSchema(tool.capability.input),
    }));
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: options.model ?? PROBE_MODEL,
        max_tokens: 8000,
        output_config: { effort: "low" },
        system: `${request.instructions}\n\n${REPLY_FORMAT}`,
        messages: [
          {
            role: "user",
            content: JSON.stringify({ round: request.round, tools, history: request.history }),
          },
        ],
      }),
    });
    if (!response.ok) throw new ProbeModelFailure(`The model provider answered ${String(response.status)}.`);
    const message = (await response.json()) as {
      stop_reason?: string;
      content?: { type: string; text?: string }[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const input_tokens = message.usage?.input_tokens ?? 0;
    const output_tokens = message.usage?.output_tokens ?? 0;
    const amount = (input_tokens * PRICE_PER_MTOK.input + output_tokens * PRICE_PER_MTOK.output) / 1_000_000;
    const text = (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
    return {
      output: message.stop_reason === "refusal" ? undefined : replyObject(text),
      spend: { currency: "USD", amount: amount.toFixed(6) },
      usage: { input_tokens, output_tokens },
    };
  };
  return Object.assign(model, { calls });
}
