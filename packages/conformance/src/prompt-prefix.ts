/**
 * Judged (`contracts/guides/agent.md` "One cache breakpoint per run of
 * change"): a model request carries no more cache breakpoints than its
 * provider allows, and every byte of its cached prefix is the same on every
 * build from the same input. A provider refuses a request past its
 * breakpoint maximum, and a prefix that moves one byte reads nothing from the
 * cache: a clock, a counter or rows in arrival order each move it.
 * `cacheBreakpointFindings` counts the breakpoints on an assembled request;
 * `prefixDeterminismFindings` builds the request twice at one clock, once at
 * another, and once from each equivalent input (the same rows in another
 * order), and compares the bytes of the prefix. An adopter's agent test runs
 * both over its own prefix builder (`templates/agent-prompt-prefix.test.ts`),
 * because only the app has one.
 * Left to review: a breakpoint placed somewhere other than the end of a run
 * that changes at its own pace.
 */

import { cite } from "./cite.js";
import type { Check } from "./check.js";

/**
 * The key a block carries to mark a cache breakpoint at the default model
 * provider (`cache_control`); `contracts/guides/platform-adapters.md` names
 * the provider and its breakpoint maximum. Another provider's key is passed as
 * `marker`.
 */
export const DEFAULT_CACHE_MARKER = "cache_control";

/**
 * A request in the order the provider renders it: tools, then system, then
 * messages. A string system prompt or message content is one block.
 */
export interface PromptRequest {
  tools?: readonly unknown[];
  system?: string | readonly unknown[];
  messages?: readonly { content?: string | readonly unknown[] }[];
}

export type PromptPrefixFindingKind = "too-many-breakpoints" | "no-breakpoint" | "prefix-moves";

/** Which build moved the prefix: the same input and clock again, another clock, or an equivalent input. */
export type PrefixRun = "repeat" | "clock" | "ordering";

export interface PromptPrefixFinding {
  kind: PromptPrefixFindingKind;
  message: string;
  /** For `too-many-breakpoints`: how many the request carries. */
  count?: number;
  /** For `prefix-moves`. */
  run?: PrefixRun;
  /** For `prefix-moves` from an equivalent input: its index in `equivalents`. */
  equivalent?: number;
  /** For `prefix-moves`: the first differing byte of the serialized prefix. */
  offset?: number;
  /** For `prefix-moves`: the block that byte falls in, such as `system[1]`, and its `label` when it has one. */
  block?: string;
}

export interface CacheBreakpointOptions {
  /** The provider's breakpoint maximum (`contracts/guides/platform-adapters.md`). */
  max: number;
  marker?: string;
}

export interface PrefixDeterminismOptions<Input, Clock> {
  /** Two different clocks: the prefix is built at the first twice and at the second once. */
  clocks: readonly [Clock, Clock];
  /** Inputs equal to `input` but for order (the same rows shuffled); each is built at the first clock. */
  equivalents?: readonly Input[];
  marker?: string;
}

const GUIDE = cite("MCP-29");

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface Block {
  path: string;
  value: unknown;
}

/** Every block of the request in render order, with its path. */
function blocks(request: PromptRequest): Block[] {
  const out: Block[] = [];
  (request.tools ?? []).forEach((value, i) => out.push({ path: `tools[${i}]`, value }));
  const system = request.system;
  if (typeof system === "string") out.push({ path: "system", value: system });
  else (system ?? []).forEach((value, i) => out.push({ path: `system[${i}]`, value }));
  (request.messages ?? []).forEach((message, m) => {
    const content = message.content;
    if (typeof content === "string" || content === undefined) out.push({ path: `messages[${m}]`, value: message });
    else content.forEach((value, i) => out.push({ path: `messages[${m}].content[${i}]`, value }));
  });
  return out;
}

function marked(block: Block, marker: string): boolean {
  return isObject(block.value) && block.value[marker] !== undefined && block.value[marker] !== null;
}

/** A finding when the request carries more breakpoints than `max`, across tools, system and messages. */
export function cacheBreakpointFindings(request: PromptRequest, options: CacheBreakpointOptions): PromptPrefixFinding[] {
  const marker = options.marker ?? DEFAULT_CACHE_MARKER;
  const count = blocks(request).filter((block) => marked(block, marker)).length;
  if (count <= options.max) return [];
  return [
    {
      kind: "too-many-breakpoints",
      count,
      message: `The request carries ${count} cache breakpoints; the provider allows ${options.max} and refuses the request past that (${GUIDE}).`,
    },
  ];
}

interface Prefix {
  bytes: Uint8Array;
  /** Each block's path and label, and the byte its serialization ends at. */
  ends: { block: string; end: number }[];
}

/** The serialized blocks up to and including the last breakpoint; `undefined` when the request has none. */
function prefixOf(request: PromptRequest, marker: string): Prefix | undefined {
  const all = blocks(request);
  let last = -1;
  all.forEach((block, i) => {
    if (marked(block, marker)) last = i;
  });
  if (last < 0) return undefined;
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const ends: Prefix["ends"] = [];
  let end = 0;
  for (const block of all.slice(0, last + 1)) {
    const part = encoder.encode(`${JSON.stringify(block.value)}\n`);
    parts.push(part);
    end += part.length;
    const label = isObject(block.value) && typeof block.value["label"] === "string" ? ` (${block.value["label"]})` : "";
    ends.push({ block: `${block.path}${label}`, end });
  }
  const bytes = new Uint8Array(end);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return { bytes, ends };
}

/** The first byte where two prefixes differ, or `undefined` when they are identical. */
function firstDifference(a: Uint8Array, b: Uint8Array): number | undefined {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? undefined : n;
}

const CAUSE: Record<PrefixRun, string> = {
  repeat: "a second build from the same input at the same clock differs, so the prefix carries a counter or other per-build state",
  clock: "a build at another clock differs, so the prefix carries the clock; it rides the opening user message",
  ordering: "the same rows in another order render differently, so the prefix does not sort them",
};

/**
 * Findings where the cached prefix (every block up to and including the last
 * breakpoint, in render order) is not byte-identical across builds: again at
 * the first clock, at the second clock, and from each equivalent input.
 */
export function prefixDeterminismFindings<Input, Clock>(
  build: (input: Input, clock: Clock) => PromptRequest,
  input: Input,
  options: PrefixDeterminismOptions<Input, Clock>,
): PromptPrefixFinding[] {
  const marker = options.marker ?? DEFAULT_CACHE_MARKER;
  const [a, b] = options.clocks;
  const reference = prefixOf(build(input, a), marker);
  if (reference === undefined) {
    return [{ kind: "no-breakpoint", message: `The request carries no cache breakpoint, so no prefix is cached (${GUIDE}).` }];
  }
  const runs: { run: PrefixRun; equivalent?: number; request: PromptRequest }[] = [
    { run: "repeat", request: build(input, a) },
    { run: "clock", request: build(input, b) },
    ...(options.equivalents ?? []).map((other, equivalent) => ({ run: "ordering" as const, equivalent, request: build(other, a) })),
  ];
  const findings: PromptPrefixFinding[] = [];
  for (const { run, equivalent, request } of runs) {
    const other = prefixOf(request, marker);
    const offset = firstDifference(reference.bytes, other?.bytes ?? new Uint8Array());
    if (offset === undefined) continue;
    const block = reference.ends.find((e) => offset < e.end)?.block ?? reference.ends[reference.ends.length - 1]?.block;
    const which = equivalent === undefined ? "" : ` (equivalent input ${equivalent})`;
    findings.push({
      kind: "prefix-moves",
      run,
      ...(equivalent === undefined ? {} : { equivalent }),
      offset,
      ...(block === undefined ? {} : { block }),
      message:
        other === undefined
          ? `The ${run} build${which} carries no cache breakpoint, so its request caches no prefix (${GUIDE}).`
          : `The cached prefix moves at byte ${offset}${block === undefined ? "" : `, in ${block}`}${which}: ${CAUSE[run]}. A prefix that moves one byte reads nothing from the cache (${GUIDE}).`,
    });
  }
  return findings;
}

export const cacheBreakpointFindingsCheck: Check = {
  name: "cacheBreakpointFindings",
  enforces: ["MCP-29"],
  gates: ["templates/agent-prompt-prefix.test.ts"],
  description:
    "An assembled model request carries at least one cache breakpoint and no more than the model provider allows; the finding names the count past the maximum.",
};

export const prefixDeterminismFindingsCheck: Check = {
  name: "prefixDeterminismFindings",
  enforces: ["MCP-29"],
  gates: ["templates/agent-prompt-prefix.test.ts"],
  description:
    "An app's prompt prefix builder gives identical cached-prefix bytes when built twice from one input, at a second clock, and from the same rows in another order; the finding names the byte and block where it moves.",
};
