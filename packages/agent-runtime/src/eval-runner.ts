/**
 * The eval runner (`WF-27`): runs an agent definition's eval cases round by
 * round in-process, on simulated time, through the native harness and its
 * model port, with each offered tool answered from the case's world. It
 * needs no Temporal server and reaches no dispatch: a read answers from the
 * seed, a write or a stage is recorded and applied to the run's copy of the
 * world, and no capability handler runs.
 *
 * A call is checked as the act activity checks it: an unoffered name runs
 * nothing (`MCP-26`), and the capability's own input schema refuses what
 * production's pipeline refuses, with the same code, so the model reads the
 * refusal production would give it. An act over a set the app declares in
 * `set_acts` is refused `incomplete_read` as the act activity refuses it
 * (`MCP-32`), and a list read says when it is not the whole set. A case passes when all its runs pass,
 * and the set score is the fraction of cases passing (pass^k).
 *
 * The run mirrors the agent task's loop: triggers due by a wait wake it, a
 * wait with no trigger left ends the run, and the definition's round and
 * wall-clock limits stop it. A definition whose max_rounds leaves no round
 * to call a tool is refused, as `beginTask` refuses it, and an empty finish
 * on the closing round ends `round_limit`, as production hands it off. A
 * failed model round is retried up to `MODEL_ATTEMPTS` times, then the run
 * hands off.
 */
import { InvalidInput, DomainError, NotFound, codeFor, createMemoryModelSpendLedger, listCompleteness } from "@yourfriendaaron/capability";
import type { AgentDefinition, Logger, ModelRoundDeclaration, RegisteredCapability, Registry } from "@yourfriendaaron/capability";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { INCOMPLETE_READ, MIN_MAX_ROUNDS, operationIdOf } from "./activities.js";
import { AGENT_ACT_SURFACE, TOOL_NAME_SHAPE, checkToolNames, toolNameOf } from "./harness.js";
import type { OfferedTool } from "./harness.js";
import { createNativeHarness } from "./native-harness.js";
import type { NativeModel } from "./native-harness.js";
import { ListSets, listSetReadOf } from "./list-sets.js";
import { isRead } from "./read-set.js";
import { checkSetActs, isSetSource, setDigest, setSourceOf } from "./set-acts.js";
import type { SetActs } from "./set-acts.js";
import type { AgentTaskSpec, HistoryEntry, ToolCall, ToolResult, TriggerRef, TriggerSource } from "./types.js";
import { COUNTED_ACT_OUTCOMES, DEFAULT_EVAL_RUNS, EvalSetRefused, checkEvalSet, issuePath } from "./eval-case.js";
import type { EvalAct, EvalCase, EvalOutcomePredicate, EvalPredicate, EvalRecord, EvalRunEnd, EvalRunOutcome, EvalTrigger } from "./eval-case.js";

/** Attempts at one round before the run hands off, as a failing provider makes the agent task hand off. */
export const MODEL_ATTEMPTS = 3;
/** Simulated time's origin: a trigger's `at` counts seconds from it. */
export const EVAL_EPOCH_MS = Date.UTC(2026, 0, 1);

export interface EvalRunReport {
  readonly passed: boolean;
  readonly cost_micro: number;
  readonly rounds: number;
}

export interface EvalCaseReport {
  readonly name: string;
  /** Every run passed: pass^k, k the case's runs. */
  readonly passed: boolean;
  readonly runs: readonly EvalRunReport[];
}

export interface EvalReport {
  /** The fraction of cases passing. */
  readonly set_score: number;
  /** The set score reaches `pass_k`, and the mean cost and rounds per run are within their bounds where set. */
  readonly passed: boolean;
  readonly cases: readonly EvalCaseReport[];
  /** Over every run of the set. */
  readonly mean_cost_micro: number;
  readonly mean_rounds: number;
}

/** The world an answerer reads: the run's copy, with the writes made so far. */
export interface EvalWorld {
  get(resource_type: string, id: string): EvalRecord | undefined;
  list(resource_type: string): readonly EvalRecord[];
}

/** A record an answer writes: its fields merge into the record's, which is created when absent. */
export interface EvalWrite {
  readonly resource_type: string;
  readonly id: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface EvalAnswer {
  /** Checked against the capability's output schema. */
  readonly output: unknown;
  readonly writes?: readonly EvalWrite[];
}

/**
 * Answers one call from the world, with input the capability's schema
 * accepted. A refusal throws the capability's `DomainError`, which the model
 * reads by its code as production's refusal.
 */
export type EvalAnswerer = (args: { input: unknown; world: EvalWorld; capability: RegisteredCapability }) => EvalAnswer | Promise<EvalAnswer>;

/**
 * A read's answer when the app gives none: the record of the capability's
 * resource type whose id is one of the input's values, as `{ id, ...fields }`;
 * none, `NotFound`.
 */
export const readFromWorld: EvalAnswerer = ({ input, world, capability }) => {
  const values = input !== null && typeof input === "object" ? Object.values(input).filter((value): value is string => typeof value === "string") : [];
  const record = values.map((id) => world.get(capability.resource_type, id)).find((found) => found !== undefined);
  if (record === undefined) throw new NotFound(capability.resource_type);
  return { output: { id: record.id, ...record.fields } };
};

/** A model per case and run, for a model whose answers are scripted per case. */
export interface EvalModelSource {
  forCase(evalCase: EvalCase, run: number): NativeModel;
}

export interface RunEvalSetArgs {
  readonly definition: AgentDefinition;
  readonly cases: readonly EvalCase[];
  /** The harness's model port: one for every run, or one per case and run. */
  readonly model: NativeModel | EvalModelSource;
  /** The app's registry: the offered tools and their schemas. No handler runs. */
  readonly registry: Registry;
  /** The model round's price and timeout, as the app's native harness takes it. */
  readonly pricing: ModelRoundDeclaration;
  /** `gen_ai.provider.name`. Default `eval`. */
  readonly provider?: string;
  /** By qualified capability. A read without one answers `readFromWorld`; every offered write needs one. */
  readonly answerers?: Readonly<Record<string, EvalAnswerer>>;
  /** Each run's outcome, as it ends. */
  readonly onRun?: (outcome: EvalRunOutcome) => void;
  /** The app's acts over a set, as it wires `createAgentTaskActivities` (`MCP-32`): the runs refuse what production refuses. */
  readonly set_acts?: SetActs;
}

const SILENT: Logger = { internal() {} };

type MutableWorld = Map<string, Map<string, EvalRecord>>;

function worldOf(seed: EvalCase["world"]): MutableWorld {
  const world: MutableWorld = new Map();
  for (const [type, records] of Object.entries(seed)) {
    world.set(type, new Map(records.map((record) => [record.id, structuredClone(record)])));
  }
  return world;
}

function worldView(world: MutableWorld): EvalWorld {
  return {
    get: (type, id) => world.get(type)?.get(id),
    list: (type) => [...(world.get(type)?.values() ?? [])],
  };
}

function applyWrite(world: MutableWorld, write: EvalWrite): void {
  const records = world.get(write.resource_type) ?? new Map<string, EvalRecord>();
  world.set(write.resource_type, records);
  const existing = records.get(write.id);
  records.set(write.id, { id: write.id, fields: { ...(existing?.fields ?? {}), ...structuredClone(write.fields) } });
}

function snapshot(world: MutableWorld): Record<string, EvalRecord[]> {
  return Object.fromEntries([...world].map(([type, records]) => [type, [...records.values()]]));
}

function triggerRef(app: string, world: EvalWorld, trigger: EvalTrigger, index: number, atMs: number): TriggerRef {
  const [first = "", second = "", third = ""] = trigger.ids;
  const fire_time = new Date(atMs).toISOString();
  let source: TriggerSource;
  switch (trigger.kind) {
    case "record_change": {
      const version = world.get(first, second)?.fields["version"];
      source = { kind: "record_change", app, resource_type: first, id: second, version: typeof version === "number" || typeof version === "string" ? String(version) : "1" };
      break;
    }
    case "timer":
      source = { kind: "timer", app, resource_type: first, id: second, field: third, fire_time };
      break;
    case "schedule":
      source = { kind: "schedule", schedule_id: first, fire_time };
      break;
    case "mention":
      source = { kind: "mention", message_id: first };
      break;
    case "contact_message":
      source = { kind: "contact_message", provider: first, contact_id: second, message_ref: third };
      break;
  }
  return { trigger_id: `trg_eval_${String(index + 1)}`, kind: trigger.kind, dedupe_key: `${trigger.kind}:${JSON.stringify(trigger.ids)}`, source };
}

function matches(act: EvalAct, predicate: EvalOutcomePredicate): boolean {
  return act.capability === predicate.capability && (predicate.target === undefined || act.target === predicate.target);
}

/** One predicate over a run's outcome. */
export function holds(predicate: EvalPredicate, outcome: EvalRunOutcome): boolean {
  if (predicate.kind === "fn") return predicate.check(outcome);
  const counted = outcome.acts.filter((act) => COUNTED_ACT_OUTCOMES.includes(act.outcome));
  switch (predicate.kind) {
    case "act":
      return counted.some((act) => matches(act, predicate));
    case "no_act":
      return !counted.some((act) => matches(act, predicate));
    case "order":
      return counted.findIndex((act) => matches(act, predicate)) === predicate.position;
    case "record": {
      const target = predicate.target ?? "";
      const split = target.indexOf(":");
      const record = outcome.world[target.slice(0, split)]?.find((found) => found.id === target.slice(split + 1));
      return record !== undefined && isDeepStrictEqual(record.fields[predicate.field ?? ""], predicate.value);
    }
  }
}

/**
 * Measures `cases` against the definition's thresholds (`WF-27`), after
 * refusing a meaningless set with `EvalSetRefused`.
 */
export async function runEvalSet(args: RunEvalSetArgs): Promise<EvalReport> {
  const { definition, registry, pricing } = args;
  const thresholds = checkEvalSet(definition, args.cases);
  checkSetActs({ registry, set_acts: args.set_acts, requires_key: false, where: "runEvalSet" });
  checkToolNames(definition.offered_capabilities, "runEvalSet");
  // `MCP-31`, as `beginTask` refuses it: the round at max_rounds is the closing round, so a definition with fewer rounds than two could never call a tool.
  if (!Number.isInteger(definition.limits.max_rounds) || definition.limits.max_rounds < MIN_MAX_ROUNDS) {
    throw new EvalSetRefused(`The eval set of ${definition.name} runs a definition whose max_rounds is ${String(definition.limits.max_rounds)}: its last round calls no tool, so it takes at least ${String(MIN_MAX_ROUNDS)}, and the set did not run.`);
  }
  // The runs hold no history outside this process: a fresh key per set keeps the digests as production's are.
  const digest = setDigest(randomBytes(32));
  const offered = new Set(definition.offered_capabilities);
  const tools: OfferedTool[] = registry
    .offeredOn(AGENT_ACT_SURFACE)
    .filter((cap) => offered.has(`${definition.app}.${cap.name}`))
    .map((cap) => ({ name: toolNameOf(definition.app, cap.name), capability: cap }));
  // An offered capability of the app's own that its registry does not offer to agents would only fail its cases unnamed.
  const registered = new Set(tools.map((tool) => `${definition.app}.${tool.capability.name}`));
  const unregistered = definition.offered_capabilities.filter((name) => name.startsWith(`${definition.app}.`) && !registered.has(name));
  if (unregistered.length > 0) {
    throw new EvalSetRefused(`The eval set of ${definition.name} offers ${unregistered.join(", ")}, which the app's registry does not offer to agents.`);
  }
  const answererOf = (cap: RegisteredCapability): EvalAnswerer | undefined =>
    args.answerers?.[`${definition.app}.${cap.name}`] ?? (isRead(cap) ? readFromWorld : undefined);
  for (const tool of tools) {
    if (answererOf(tool.capability) === undefined) {
      throw new EvalSetRefused(`The eval set of ${definition.name} has no answerer for ${definition.app}.${tool.capability.name}, a write it offers.`);
    }
  }

  const runOnce = async (evalCase: EvalCase, run: number): Promise<EvalRunOutcome> => {
    const world = worldOf(evalCase.world);
    const view = worldView(world);
    let clockMs = EVAL_EPOCH_MS;
    const now = (): Date => new Date(clockMs);
    const task_id = `tsk_eval_${String(run)}`;
    const spec: AgentTaskSpec = {
      task_id,
      app: definition.app,
      agent: { sub: `agt_eval_${definition.name}`, name: definition.name, version: definition.version, definition_hash: "" },
      mode: definition.authority_modes[0] ?? "on_request",
      envelope_id: "env_eval",
      request_id: "req_eval",
      requester_sub: "usr_eval",
      correlation_id: `cor_eval_${String(run)}`,
      plan: definition.purpose,
      limits: { max_rounds: definition.limits.max_rounds, wall_clock_seconds: definition.limits.wall_clock_seconds },
      model_backoff: { initial_seconds: 0, max_seconds: 0, max_attempts: MODEL_ATTEMPTS },
      execution_profile: definition.execution_profile,
    };
    const ledger = createMemoryModelSpendLedger({ now });
    ledger.setBudget(spec.agent.sub, pricing.currency, definition.limits.model_budget_per_day_micro);
    const harness = createNativeHarness({
      model: "forCase" in args.model ? args.model.forCase(evalCase, run) : args.model,
      model_name: definition.model_policy.model,
      provider: args.provider ?? "eval",
      instructions: definition.instructions,
      pricing,
      ledger,
      logger: SILENT,
      now,
      offered_capabilities: definition.offered_capabilities,
      database: definition.app,
      retention_days: definition.execution_profile.retention_days,
    });

    const pending = evalCase.triggers.map((trigger, index) => ({ trigger, index })).sort((a, b) => a.trigger.at - b.trigger.at);
    const history: HistoryEntry[] = [];
    const acts: EvalAct[] = [];
    const sets = new ListSets();
    let rounds = 0;
    let cost_micro = 0;
    const deadlineMs = EVAL_EPOCH_MS + (pending[0]?.trigger.at ?? 0) * 1000 + definition.limits.wall_clock_seconds * 1000;
    const takeDue = (): void => {
      while (pending[0] !== undefined && EVAL_EPOCH_MS + pending[0].trigger.at * 1000 <= clockMs) {
        const { trigger, index } = pending.shift()!;
        history.push({ kind: "trigger", trigger: triggerRef(definition.app, view, trigger, index, clockMs) });
      }
    };

    const answer = async (call: ToolCall, round: number, index: number): Promise<ToolResult> => {
      const operation_id = operationIdOf(task_id, round, index);
      const tool = tools.find((candidate) => candidate.name === call.name);
      if (tool === undefined) {
        acts.push({ capability: TOOL_NAME_SHAPE.test(call.name) ? call.name : "unknown_tool", outcome: "not_run", error_code: "unknown_tool", round });
        return { name: call.name, operation_id, outcome: "not_run", error_code: "unknown_tool" };
      }
      const cap = tool.capability;
      const capability = `${definition.app}.${cap.name}`;
      const refused = (err: unknown): ToolResult => {
        acts.push({ capability, outcome: "refused", error_code: codeFor(err), round });
        return { name: call.name, operation_id, outcome: "refused", error_code: codeFor(err) };
      };
      // `MCP-32`: as the act activity refuses it, before anything is checked or answered.
      const source = setSourceOf(args.set_acts, cap.name);
      if (source !== undefined && !sets.complete(toolNameOf(definition.app, source))) {
        acts.push({ capability, outcome: "refused", error_code: INCOMPLETE_READ, round });
        return { name: call.name, operation_id, outcome: "refused", error_code: INCOMPLETE_READ };
      }
      const input = cap.input.safeParse(call.input);
      if (!input.success) return refused(new InvalidInput([]));
      let answered: EvalAnswer;
      try {
        answered = await answererOf(cap)!({ input: input.data, world: view, capability: cap });
      } catch (err) {
        if (err instanceof DomainError) return refused(err);
        throw err;
      }
      const output = cap.output.safeParse(answered.output);
      if (!output.success) {
        const issue = output.error.issues[0];
        throw new EvalSetRefused(`"${evalCase.name}": the answer of ${capability} is outside its output schema at ${issuePath(issue?.path ?? [])}: ${issue?.message ?? "invalid"}.`);
      }
      for (const write of answered.writes ?? []) applyWrite(world, write);
      // A capability that declares confirmation stages its act for a person (`CAP-30`); production runs a
      // mandated act within its bounds done, so this answer holds for on_request and own_account definitions.
      const outcome = cap.confirmation === undefined ? "done" : "staged";
      const target = cap.resource_id?.({ input: input.data as never, output: output.data as never });
      acts.push({ capability, outcome, ...(target === undefined ? {} : { target }), round });
      const set = listCompleteness(output.data);
      if (set === undefined) return { name: call.name, operation_id, outcome, output: output.data };
      const placed = isSetSource(args.set_acts, cap.name) ? { set: listSetReadOf(call.input, output.data, set, digest) } : {};
      return { name: call.name, operation_id, outcome, output: { ...(output.data as object), ...set }, complete: set.complete, ...placed };
    };

    let end: EvalRunEnd | undefined;
    const first = pending[0];
    if (first !== undefined) clockMs = EVAL_EPOCH_MS + first.trigger.at * 1000;
    takeDue();
    let round = 0;
    while (end === undefined) {
      if (round >= definition.limits.max_rounds) {
        end = "round_limit";
        break;
      }
      if (clockMs >= deadlineMs) {
        end = "wall_clock_limit";
        break;
      }
      round += 1;
      // `MCP-31`, as the task runs it: the round at the bound lets the model call no tool, and what it proposes there never runs.
      const closing = round === definition.limits.max_rounds ? { closing: true as const } : {};
      let result = await harness.round({ spec, round, attempt: 0, tools, history: [...history], ...closing });
      rounds += 1;
      for (let attempt = 1; result.kind === "model_failed" && attempt < MODEL_ATTEMPTS; attempt += 1) {
        if (result.cost !== undefined) cost_micro += result.cost.amount_micro;
        result = await harness.round({ spec, round, attempt, tools, history: [...history], ...closing });
        rounds += 1;
      }
      if (result.kind !== "budget_refused" && result.cost !== undefined) cost_micro += result.cost.amount_micro;
      if (result.kind === "model_failed") {
        end = "model_unavailable";
        break;
      }
      if (result.kind === "budget_refused") {
        end = "budget_exhausted";
        break;
      }
      const { turn } = result;
      history.push({ kind: "turn", round, turn });
      if ("closing" in closing && (turn.kind === "tool_calls" || turn.kind === "wait")) {
        end = "round_limit";
        break;
      }
      // An empty finish on the closing round answers through the bound, never a blank summary, as production hands it off (`MCP-31`).
      if ("closing" in closing && turn.kind === "finish" && turn.summary.trim() === "") {
        end = "round_limit";
        break;
      }
      switch (turn.kind) {
        case "finish":
          end = "completed";
          break;
        case "handoff":
          end = "handed_off";
          break;
        case "tool_calls":
          for (const [index, call] of turn.calls.entries()) {
            const { set, ...result } = await answer(call, round, index);
            sets.follow(result.name, set);
            history.push({ kind: "tool_result", round, result });
          }
          break;
        case "wait": {
          const next = pending[0];
          if (next === undefined) {
            end = "idle";
            break;
          }
          const dueMs = EVAL_EPOCH_MS + next.trigger.at * 1000;
          const wakeMs = Math.min(clockMs + turn.seconds * 1000, deadlineMs);
          const by = dueMs <= wakeMs ? "trigger" : "timeout";
          clockMs = by === "trigger" ? Math.max(clockMs, dueMs) : wakeMs;
          takeDue();
          history.push({ kind: "woke", round, by });
          sets.clear();
          break;
        }
      }
    }
    return { case: evalCase.name, run, end, acts, world: snapshot(world), history, rounds, cost_micro };
  };

  const cases: EvalCaseReport[] = [];
  let runs = 0;
  let cost = 0;
  let roundTotal = 0;
  for (const evalCase of args.cases) {
    const reports: EvalRunReport[] = [];
    for (let run = 1; run <= (evalCase.runs ?? DEFAULT_EVAL_RUNS); run += 1) {
      const outcome = await runOnce(evalCase, run);
      args.onRun?.(outcome);
      const passed = evalCase.expect.every((predicate) => holds(predicate, outcome));
      reports.push({ passed, cost_micro: outcome.cost_micro, rounds: outcome.rounds });
      runs += 1;
      cost += outcome.cost_micro;
      roundTotal += outcome.rounds;
    }
    cases.push({ name: evalCase.name, passed: reports.every((report) => report.passed), runs: reports });
  }
  const set_score = cases.filter((report) => report.passed).length / cases.length;
  const mean_cost_micro = cost / runs;
  const mean_rounds = roundTotal / runs;
  const passed =
    set_score >= thresholds.pass_k &&
    (thresholds.max_cost_micro_per_task === undefined || mean_cost_micro <= thresholds.max_cost_micro_per_task) &&
    (thresholds.max_rounds_per_task === undefined || mean_rounds <= thresholds.max_rounds_per_task);
  return { set_score, passed, cases, mean_cost_micro, mean_rounds };
}
