/**
 * The step order in `contracts/capability.md` "The pipeline", held against a
 * runtime's recorded behaviour; the caller wires the evidence.
 *
 * The parse throws on any shape it does not recognise: a loosened parse is
 * how such a check goes quiet.
 *
 * Out of reach: order inside one step, absence-evidenced steps (declared as
 * `preconditions`), and whether the caller's probes are the right evidence.
 */

import { cite, docPath } from "./cite.js";
import type { Check } from "./check.js";

export interface PipelineStep {
  /** `1`, `4a`. */
  ordinal: string;
  /** Trailing period removed: `Authenticate`. */
  title: string;
  /** Zero-based; the order enforced. */
  index: number;
  /** One-based. */
  line: number;
}

export interface PlatformSplit {
  platform: string[];
  author: string;
}

export interface ParseOptions {
  minimum?: number;
}

const SECTION_HEADING = "## The pipeline";

/** `4. **Validate input.** Parse against…` */
const TITLED_ITEM = /^(\d+[a-z]?)\. \*\*(.+?)\.\*\*(?:\s|$)/;

const ITEM_START = /^(\d+[a-z]?)\.\s/;

/** Matched over whitespace-normalised text, since the sentence wraps. */
const SPLIT_SENTENCE =
  /Steps ([\d, a-z]+?) are written once, in `packages\/capability\/`\. Step (\d+[a-z]?) is the only thing an app author writes\./;

function fail(message: string): never {
  throw new Error(
    `${docPath("contracts/capability.md")} "The pipeline": ${message} ` +
      `The parse refuses a shape it does not recognise rather than skipping it, ` +
      `because a parse that finds fewer steps reports a shorter pipeline as a ` +
      `clean one. Fix the contract or teach this parser the new shape ` +
      `deliberately; do not widen it to make a build green.`,
  );
}

function section(markdown: string): Array<{ line: number; text: string }> {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === SECTION_HEADING);
  if (start === -1) fail(`no "${SECTION_HEADING}" heading is present.`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{2,3} /.test(l));
  const body = end === -1 ? rest : rest.slice(0, end);
  if (body.length === 0) fail("the section is empty.");
  return body.map((text, i) => ({ line: start + 2 + i, text }));
}

export function parsePipelineSteps(
  markdown: string,
  options: ParseOptions = {},
): PipelineStep[] {
  const steps: PipelineStep[] = [];
  for (const { line, text } of section(markdown)) {
    if (!ITEM_START.test(text)) continue;
    const titled = TITLED_ITEM.exec(text);
    if (titled === null) {
      fail(
        `line ${String(line)} opens an ordered-list item and carries no ` +
          `**Bold title.**: ${JSON.stringify(text.slice(0, 72))}.`,
      );
    }
    steps.push({
      ordinal: titled[1] ?? "",
      title: titled[2] ?? "",
      index: steps.length,
      line,
    });
  }

  if (steps.length === 0) {
    fail("no numbered steps were found at all.");
  }
  const minimum = options.minimum ?? 1;
  if (steps.length < minimum) {
    fail(
      `${String(steps.length)} steps were found and the caller declared a ` +
        `floor of ${String(minimum)}.`,
    );
  }

  const seen = new Set<string>();
  let previousNumber = 0;
  for (const step of steps) {
    if (seen.has(step.ordinal)) {
      fail(`ordinal ${step.ordinal} appears more than once.`);
    }
    seen.add(step.ordinal);
    const number = Number.parseInt(step.ordinal, 10);
    const lettered = /[a-z]$/.test(step.ordinal);
    if (lettered ? number !== previousNumber : number !== previousNumber + 1) {
      fail(
        `ordinal ${step.ordinal} does not follow ${String(previousNumber)}. ` +
          `A whole number continues the sequence and a lettered one qualifies ` +
          `the number before it.`,
      );
    }
    previousNumber = number;
  }
  return steps;
}

/** Throws unless runtime and author steps together account for every step exactly once. */
export function parsePlatformSplit(markdown: string): PlatformSplit {
  const steps = parsePipelineSteps(markdown);
  const flat = section(markdown)
    .map((l) => l.text)
    .join(" ")
    .replace(/\s+/g, " ");
  const found = SPLIT_SENTENCE.exec(flat);
  if (found === null) {
    fail(
      "the sentence naming which steps are written once in " +
        "`packages/capability/` and which one an app author writes is absent " +
        "or reworded.",
    );
  }
  const platform = (found[1] ?? "")
    .split(/,|\band\b/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const author = found[2] ?? "";

  const ordinals = new Set(steps.map((s) => s.ordinal));
  for (const ordinal of [...platform, author]) {
    if (!ordinals.has(ordinal)) {
      fail(`the sentence names step ${ordinal}, which the list does not have.`);
    }
  }
  const claimed = [...platform, author];
  if (new Set(claimed).size !== claimed.length) {
    fail("the sentence claims one step twice.");
  }
  if (claimed.length !== steps.length) {
    const missing = steps.map((s) => s.ordinal).filter((o) => !claimed.includes(o));
    fail(
      `the sentence accounts for ${String(claimed.length)} of ` +
        `${String(steps.length)} steps, leaving ${JSON.stringify(missing)} with ` +
        `nobody named as writing them.`,
    );
  }
  return { platform, author };
}

export interface ObservedStep {
  step: string;
  event: string;
}

export type OrderFindingKind =
  /** An event ran after an event belonging to a later step. */
  | "out_of_order"
  /** A step with no recorded event and no declared precondition. */
  | "no_evidence"
  /** An event naming a step the contract does not have. */
  | "unknown_step"
  /** A declared precondition that is not a step, or that has evidence anyway. */
  | "stale_precondition";

export interface OrderFinding {
  kind: OrderFindingKind;
  step: string;
  event?: string;
  message: string;
}

export interface OrderInput {
  steps: readonly PipelineStep[];
  /** In the order it happened. */
  observed: readonly ObservedStep[];
  /** Steps whose evidence is an absence (step 1). One with recorded evidence is reported. */
  preconditions?: readonly string[];
}

export interface OrderVerdict {
  findings: OrderFinding[];
  sequence: string[];
}

/** The step index never decreases; events inside one step are unordered. */
export function checkPipelineOrder(input: OrderInput): OrderVerdict {
  const byOrdinal = new Map(input.steps.map((s) => [s.ordinal, s]));
  const preconditions = input.preconditions ?? [];
  const findings: OrderFinding[] = [];
  const sequence: string[] = [];
  const withEvidence = new Set<string>();

  let highest = -1;
  let highestStep = "";
  for (const { step, event } of input.observed) {
    const known = byOrdinal.get(step);
    if (known === undefined) {
      findings.push({
        kind: "unknown_step",
        step,
        event,
        message:
          `"${event}" is recorded as evidence for step ${step}, and the ` +
          `contract's list has no step ${step}.`,
      });
      continue;
    }
    sequence.push(step);
    withEvidence.add(step);
    if (known.index < highest) {
      findings.push({
        kind: "out_of_order",
        step,
        event,
        message:
          `"${event}" belongs to step ${step} (${known.title}) and ran after ` +
          `step ${highestStep}. The contract fixes the order and surfaces may ` +
          `not reorder or skip.`,
      });
      continue;
    }
    highest = known.index;
    highestStep = step;
  }

  for (const step of input.steps) {
    if (withEvidence.has(step.ordinal)) continue;
    if (preconditions.includes(step.ordinal)) continue;
    findings.push({
      kind: "no_evidence",
      step: step.ordinal,
      message:
        `step ${step.ordinal} (${step.title}) has no recorded evidence. A step ` +
        `the contract states and nothing exercises is a step this check does ` +
        `not cover, so it is a finding rather than a pass.`,
    });
  }

  for (const ordinal of preconditions) {
    const known = byOrdinal.get(ordinal);
    if (known === undefined) {
      findings.push({
        kind: "stale_precondition",
        step: ordinal,
        message:
          `step ${ordinal} is declared a precondition and the contract's list ` +
          `has no such step.`,
      });
      continue;
    }
    if (withEvidence.has(ordinal)) {
      findings.push({
        kind: "stale_precondition",
        step: ordinal,
        message:
          `step ${ordinal} (${known.title}) is declared a precondition, whose ` +
          `evidence is an absence, and it has recorded evidence. Drop the ` +
          `declaration and order it with the rest.`,
      });
    }
  }

  const rule = cite("SEC-09");
  return { findings: findings.map((f) => ({ ...f, message: `${f.message} ${rule}.` })), sequence };
}

export const pipelineOrderCheck: Check = {
  name: "checkPipelineOrder",
  enforces: ["SEC-09", "AUTHZ-02"],
  gates: ["packages/conformance/test/pipeline-order.test.ts"],
  description: "A runtime's recorded step order is the order the capability contract lists.",
};
