/**
 * The eval case, `format: 1` (`WF-27`): one seeded world, its triggers and
 * the outcomes expected of an agent definition. A committed case is a JSON
 * file a definition's `evals` names, relative to the app's package root; the
 * schema is closed, so an unknown key is refused, never ignored. A
 * code-written case may add `fn` predicates, which a file cannot hold.
 *
 * The set floor is checked before anything runs: fewer than 5 cases, a case
 * with no expected outcome, no `no_act` in the set, or a pass^k threshold
 * under 0.8 is a meaningless set, refused with `EvalSetRefused`.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { AgentDefinition, EvalThresholds, TriggerKind } from "@yourfriendaaron/capability";
import type { HistoryEntry, ToolResult } from "./types.js";

/** A set the eval runner will not measure, or a case outside the schema: the message names the rule or the file and path. */
export class EvalSetRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalSetRefused";
  }
}

/** Absent `eval_thresholds`, the runner applies these (`WF-27`). */
export const DEFAULT_EVAL_THRESHOLDS: EvalThresholds = { pass_k: 0.8 };
/** The floor on a set's size (`WF-27`). */
export const MIN_EVAL_CASES = 5;
/** Runs per case when a case names none: pass^3. */
export const DEFAULT_EVAL_RUNS = 3;

/**
 * The identifiers a trigger's `ids` fill, by kind, in this order. The rest
 * of its source (the app, a record change's version, a fire time) the runner
 * fills from the definition, the world and the simulated clock.
 */
export const EVAL_TRIGGER_IDS: Readonly<Record<TriggerKind, readonly string[]>> = {
  record_change: ["resource_type", "id"],
  timer: ["resource_type", "id", "field"],
  schedule: ["schedule_id"],
  mention: ["message_id"],
  contact_message: ["provider", "contact_id", "message_ref"],
};

const KINDS = Object.keys(EVAL_TRIGGER_IDS) as [TriggerKind, ...TriggerKind[]];
/** `<app>.<name>`: a resource type or a capability. */
const QUALIFIED = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const TEXT = z.string().min(1).max(200);

const recordSchema = z.strictObject({ id: TEXT, fields: z.record(z.string(), z.unknown()) });

const triggerSchema = z
  .strictObject({
    kind: z.enum(KINDS),
    ids: z.array(TEXT).min(1).max(3),
    /** Seconds of simulated time from 0. */
    at: z.number().nonnegative().max(366 * 24 * 3600),
  })
  .superRefine((trigger, ctx) => {
    const expected = EVAL_TRIGGER_IDS[trigger.kind].length;
    if (trigger.ids.length !== expected) {
      ctx.addIssue({ code: "custom", path: ["ids"], message: `a ${trigger.kind} trigger names ${String(expected)} ids: ${EVAL_TRIGGER_IDS[trigger.kind].join(", ")}` });
    }
  });

const predicateSchema = z
  .strictObject({
    kind: z.enum(["act", "no_act", "order", "record"]),
    capability: z.string().regex(QUALIFIED),
    target: TEXT.optional(),
    position: z.number().int().nonnegative().max(1000).optional(),
    field: TEXT.optional(),
    value: z.unknown().optional(),
  })
  .superRefine((predicate, ctx) => {
    if (predicate.kind === "order" && predicate.position === undefined) {
      ctx.addIssue({ code: "custom", path: ["position"], message: "an order predicate names its position" });
    }
    if (predicate.kind === "record") {
      if (predicate.target === undefined || !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*:.+$/.test(predicate.target)) {
        ctx.addIssue({ code: "custom", path: ["target"], message: "a record predicate's target is <resource type>:<id>" });
      }
      if (predicate.field === undefined) ctx.addIssue({ code: "custom", path: ["field"], message: "a record predicate names its field" });
      if (!("value" in predicate)) ctx.addIssue({ code: "custom", path: ["value"], message: "a record predicate names its value" });
    }
  });

/** The `format: 1` schema of a committed eval case file. */
export const evalCaseSchema = z.strictObject({
  format: z.literal(1),
  name: TEXT,
  world: z.record(z.string().regex(QUALIFIED), z.array(recordSchema).max(1000)),
  triggers: z.array(triggerSchema).min(1).max(100),
  expect: z.array(predicateSchema).max(100),
  runs: z.number().int().min(1).max(10).optional(),
});

export type EvalCaseFile = z.infer<typeof evalCaseSchema>;
export type EvalRecord = z.infer<typeof recordSchema>;
export type EvalTrigger = z.infer<typeof triggerSchema>;
export type EvalOutcomePredicate = z.infer<typeof predicateSchema>;

export type ActOutcomeKind = ToolResult["outcome"];

/** One tool call of a run, as the eval runner answered it. */
export interface EvalAct {
  /** Qualified `<app>.<capability>`; for a name no offered tool has, the tool name, or `unknown_tool` off the `MCP-02` shape. */
  readonly capability: string;
  readonly outcome: ActOutcomeKind;
  /** The act's resource id, as the capability's `resource_id` reads it from the input and output. */
  readonly target?: string;
  readonly error_code?: string;
  readonly round: number;
}

/** How a run ended. `idle`: the agent waited with no trigger left to wake it. */
export type EvalRunEnd = "completed" | "handed_off" | "idle" | "round_limit" | "wall_clock_limit" | "model_unavailable" | "budget_exhausted";

/** A run as its predicates read it. */
export interface EvalRunOutcome {
  readonly case: string;
  /** 1-based. */
  readonly run: number;
  readonly end: EvalRunEnd;
  readonly acts: readonly EvalAct[];
  /** The run's world after its writes, by resource type. */
  readonly world: Readonly<Record<string, readonly EvalRecord[]>>;
  /** What the model read at its last round. */
  readonly history: readonly HistoryEntry[];
  /** Model calls the run made, every attempt counted. */
  readonly rounds: number;
  /** Settled model spend, micro-units of the pricing's currency. */
  readonly cost_micro: number;
}

/** A code-written predicate over a run's outcome. Not an expected outcome under `WF-27`: a case needs one of the four kinds. */
export interface EvalFnPredicate {
  readonly kind: "fn";
  /** Named in a failed run's report line. */
  readonly name?: string;
  check(outcome: EvalRunOutcome): boolean;
}

export type EvalPredicate = EvalOutcomePredicate | EvalFnPredicate;

export interface EvalCase extends Omit<EvalCaseFile, "expect"> {
  readonly expect: readonly EvalPredicate[];
}

/** The outcome kinds an `act`, `no_act` or `order` predicate counts: refused and held acts do not. */
export const COUNTED_ACT_OUTCOMES: readonly ActOutcomeKind[] = ["done", "staged"];

export function issuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  return path.reduce<string>((joined, part) => (typeof part === "number" ? `${joined}[${String(part)}]` : joined === "" ? String(part) : `${joined}.${String(part)}`), "");
}

/** A case from parsed JSON, or `EvalSetRefused` naming `source` and the first issue's path. */
export function parseEvalCase(raw: unknown, source: string): EvalCase {
  const parsed = evalCaseSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new EvalSetRefused(`${source} is outside the format: 1 eval case schema at ${issuePath(issue?.path ?? [])}: ${issue?.message ?? "invalid"}.`);
  }
  return parsed.data;
}

/** The cases a definition's `evals` names, each read relative to `root`, the app's package root. */
export async function loadEvalCases(definition: Pick<AgentDefinition, "evals">, root: string): Promise<EvalCase[]> {
  const cases: EvalCase[] = [];
  for (const path of definition.evals) {
    const file = resolve(root, path);
    const inside = relative(root, file);
    if (isAbsolute(path) || inside.startsWith("..") || isAbsolute(inside)) {
      throw new EvalSetRefused(`${path} is outside the app's package root; an eval path is relative to it.`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, "utf8")) as unknown;
    } catch {
      // The parser's message quotes the file's text, so only the path is named.
      throw new EvalSetRefused(`${path} is not a readable JSON eval case.`);
    }
    cases.push(parseEvalCase(raw, path));
  }
  return cases;
}

function isOutcome(predicate: EvalPredicate): predicate is EvalOutcomePredicate {
  return predicate.kind !== "fn";
}

/**
 * `WF-27`'s floor, and the checks that keep each predicate meaningful: a
 * capability the definition does not offer could never act, so a `no_act` on
 * it would pass for nothing; a trigger kind it does not declare never starts
 * it. Answers the thresholds the run applies.
 */
export function checkEvalSet(definition: AgentDefinition, cases: readonly EvalCase[]): EvalThresholds {
  const thresholds = definition.eval_thresholds ?? DEFAULT_EVAL_THRESHOLDS;
  const refuse = (reason: string): never => {
    throw new EvalSetRefused(`WF-27: the eval set of ${definition.name} ${reason}.`);
  };
  if (!(thresholds.pass_k >= 0.8)) refuse(`sets a pass^k threshold of ${String(thresholds.pass_k)}, under 0.8`);
  if (cases.length < MIN_EVAL_CASES) refuse(`has ${String(cases.length)} cases, fewer than ${String(MIN_EVAL_CASES)}`);
  const names = new Set<string>();
  for (const evalCase of cases) {
    if (names.has(evalCase.name)) refuse(`names two cases "${evalCase.name}"`);
    names.add(evalCase.name);
    if (!evalCase.expect.some(isOutcome)) refuse(`has a case with no expected outcome: "${evalCase.name}"`);
    for (const predicate of evalCase.expect.filter(isOutcome)) {
      if (!definition.offered_capabilities.includes(predicate.capability)) {
        refuse(`expects ${predicate.capability} in "${evalCase.name}", which the definition does not offer`);
      }
    }
    for (const trigger of evalCase.triggers) {
      if (!definition.trigger_kinds.includes(trigger.kind)) refuse(`triggers ${trigger.kind} in "${evalCase.name}", a kind the definition does not declare`);
    }
  }
  if (!cases.some((evalCase) => evalCase.expect.some((predicate) => predicate.kind === "no_act"))) refuse("has no no_act expectation");
  return thresholds;
}
