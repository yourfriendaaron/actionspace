import { describe, expect, it } from "vitest";
import { cacheBreakpointFindings, prefixDeterminismFindings, type PromptRequest } from "../src/index.js";

const mark = { cache_control: { type: "ephemeral", ttl: "1h" } };
const text = (body: string, breakpoint = false) => ({ type: "text", text: body, ...(breakpoint ? mark : {}) });
const tool = (name: string, breakpoint = false) => ({ name, description: `Does ${name}.`, input_schema: { type: "object" }, ...(breakpoint ? mark : {}) });

/** Four breakpoints: the tools, the standing facts, the open page, the index. */
function fourSegments(extra: Partial<PromptRequest> = {}): PromptRequest {
  return {
    tools: [tool("read_event"), tool("stage_removal", true)],
    system: [text("Fixed instructions."), text("Standing facts.", true), text("Open page.", true)],
    messages: [{ content: [text("Index rows.", true), text("now: 2026-10-17T09:00Z")] }],
    ...extra,
  };
}

describe("cacheBreakpointFindings", () => {
  it("returns none for four breakpoints across tools, system and messages", () => {
    expect(cacheBreakpointFindings(fourSegments(), { max: 4 })).toEqual([]);
  });

  it("returns one finding naming the count for five", () => {
    const request = fourSegments({ tools: [tool("read_event", true), tool("stage_removal", true)] });
    const findings = cacheBreakpointFindings(request, { max: 4 });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: "too-many-breakpoints", count: 5 });
    expect(findings[0]?.message).toContain("5 cache breakpoints");
    expect(findings[0]?.message).toContain("allows 4");
  });

  it("reads another provider's marker key when passed one", () => {
    const request = { system: [{ type: "text", text: "a", cache: true }, { type: "text", text: "b", cache: true }] };
    expect(cacheBreakpointFindings(request, { max: 4 })).toEqual([]);
    expect(cacheBreakpointFindings(request, { max: 1, marker: "cache" })).toMatchObject([{ count: 2 }]);
  });
});

interface Row {
  id: string;
  start: string;
}
interface Input {
  rows: readonly Row[];
}
const INPUT: Input = {
  rows: [
    { id: "evt-b", start: "2026-10-18T10:00Z" },
    { id: "evt-a", start: "2026-10-17T09:00Z" },
    { id: "evt-c", start: "2026-10-19T15:30Z" },
  ],
};
const SHUFFLED: Input = { rows: [INPUT.rows[2]!, INPUT.rows[0]!, INPUT.rows[1]!] };
const CLOCKS = [new Date("2026-10-17T09:00:00Z"), new Date("2026-10-17T13:45:00Z")] as const;

const line = (row: Row) => `${row.id} ${row.start}`;
const sorted = (rows: readonly Row[]) => [...rows].sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : 0));

/** The clock rides the opening user message, after the last breakpoint. */
function deterministic(input: Input, clock: Date): PromptRequest {
  return {
    tools: [tool("read_event", true)],
    system: [text("Fixed instructions.", true), { ...text(sorted(input.rows).map(line).join("\n"), true), label: "event_index" }],
    messages: [{ content: [text(`now: ${clock.toISOString()}`), text("Remove the dentist.")] }],
  };
}

describe("prefixDeterminismFindings", () => {
  it("returns none for a deterministic builder, across clocks and orderings", () => {
    expect(prefixDeterminismFindings(deterministic, INPUT, { clocks: CLOCKS, equivalents: [SHUFFLED] })).toEqual([]);
  });

  it("finds a counter in the prefix on the repeat build", () => {
    let turn = 0;
    const counting = (input: Input, clock: Date): PromptRequest => {
      turn += 1;
      const request = deterministic(input, clock);
      return { ...request, system: [text(`Turn ${turn}.`, true)] };
    };
    const findings = prefixDeterminismFindings(counting, INPUT, { clocks: CLOCKS });
    expect(findings.map((f) => f.run)).toEqual(["repeat", "clock"]);
    expect(findings[0]).toMatchObject({ kind: "prefix-moves", block: "system[0]" });
    expect(findings[0]?.message).toContain("counter");
  });

  it("finds the clock in the prefix, naming the offset and the block's label", () => {
    const clocked = (input: Input, clock: Date): PromptRequest => {
      const request = deterministic(input, clock);
      const index = { ...text(`as of ${clock.toISOString()}\n${sorted(input.rows).map(line).join("\n")}`, true), label: "event_index" };
      return { ...request, system: [text("Fixed instructions.", true), index] };
    };
    const findings = prefixDeterminismFindings(clocked, INPUT, { clocks: CLOCKS });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: "prefix-moves", run: "clock", block: "system[1] (event_index)" });
    const reference = new TextEncoder().encode(
      [clocked(INPUT, CLOCKS[0]).tools![0], text("Fixed instructions.", true)].map((b) => `${JSON.stringify(b)}\n`).join(""),
    );
    expect(findings[0]!.offset).toBeGreaterThan(reference.length);
    expect(findings[0]?.message).toContain(`byte ${findings[0]!.offset}`);
  });

  it("finds rows left in arrival order, given two orderings of the same rows", () => {
    const unsorted = (input: Input, clock: Date): PromptRequest => {
      const request = deterministic(input, clock);
      return { ...request, system: [text("Fixed instructions.", true), text(input.rows.map(line).join("\n"), true)] };
    };
    const findings = prefixDeterminismFindings(unsorted, INPUT, { clocks: CLOCKS, equivalents: [SHUFFLED] });
    expect(findings).toEqual([expect.objectContaining({ kind: "prefix-moves", run: "ordering", equivalent: 0, block: "system[1]" })]);
    expect(findings[0]?.message).toContain("does not sort");
  });

  it("finds a request with no breakpoint", () => {
    const bare = (input: Input, clock: Date): PromptRequest => ({ system: sorted(input.rows).map(line).join("\n"), messages: [{ content: clock.toISOString() }] });
    expect(prefixDeterminismFindings(bare, INPUT, { clocks: CLOCKS })).toMatchObject([{ kind: "no-breakpoint" }]);
  });
});
