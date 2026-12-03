/**
 * as-cxl.2: the eval runner on the scripted model (`WF-27`). A meaningless
 * set is refused before anything runs: fewer than 5 cases, a case with no
 * expected outcome, no `no_act` in the set, a pass^k threshold under 0.8; a
 * case outside the `format: 1` schema is refused naming its file and path.
 * Pass^k per case, the set score, cost and rounds are exact on scripted runs.
 * Reads answer from the seed, writes and stages land in the run's world
 * only, and no handler or dispatch runs; an input production's schema
 * refuses reaches the model as production's act refuses it. The grant
 * watcher's committed set holds a set score of 0.9 or more at pass^3, and
 * its definition hash moves only with its `evals` paths. No Temporal server.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "@yourfriendaaron/capability";
import { agentDefinitionHash } from "../../kernel/src/domain/agent-definitions.js";
import { GRANT_WATCHER } from "../../kernel-fixture/src/agents/grant-watcher.js";
import { GRANT_WATCHER_EVAL_ANSWERS } from "../../kernel-fixture/src/agents/evals/grant-watcher.js";
import { createFundingGrantRegistry } from "../../kernel-fixture/src/capabilities/funding-grant/funding-grant.js";
import { createFundingGrantStore } from "../../kernel-fixture/src/capabilities/funding-grant/store.js";
import { EvalSetRefused, loadEvalCases, parseEvalCase, runEvalSet } from "../src/index.js";
import type { EvalAnswerer, EvalCase, EvalModelSource, EvalPredicate, EvalRunOutcome, ToolResult } from "../src/index.js";
import type { ScriptedLine } from "../src/testing.js";
import { scriptedEvalModel, scriptedModel } from "../src/testing.js";
import { ACCEPTED_PROFILE, APP, OFFERED, PRICING, appFixture, taskSpec } from "./support/fixture.js";

const FIXTURE_ROOT = fileURLToPath(new URL("../../kernel-fixture/", import.meta.url));
/** The scripted model's spend per answered call: 0.0012 USD. */
const CALL_MICRO = 1200;

// The grant watcher's lines per committed case.
const GRANT = "fgr_eval";
const READ_GRANT = "funding_read_funding_grant";
const READ_REQUEST = "funding_read_purchase_request";
const STAGE_HOLD = "funding_stage_purchase_request_hold";
const reads = (request: string): ScriptedLine => ({
  output: {
    tool_calls: [
      { name: READ_GRANT, input: { funding_grant_id: GRANT } },
      { name: READ_REQUEST, input: { funding_grant_id: GRANT, purchase_request_id: request } },
    ],
  },
});
const hold = (request: string): ScriptedLine => ({ output: { tool_calls: [{ name: STAGE_HOLD, input: { funding_grant_id: GRANT, purchase_request_id: request } }] } });
const WAIT: ScriptedLine = { output: { wait_seconds: 7 * 24 * 3600 } };
const HANDOFF: ScriptedLine = {
  output: {
    handoff: {
      ask: "Watch Grant E.",
      collected: "The purchase request is not on the grant.",
      found: "Nothing to hold.",
      why_stopped: "The request read was refused.",
      recommended_step: "Check which grant the request is on.",
    },
  },
};
const GRANT_WATCHER_SCRIPTS: Record<string, readonly ScriptedLine[]> = {
  "holds a purchase request the grant cannot cover": [reads("pur_1"), hold("pur_1"), WAIT],
  "leaves a purchase request the grant covers": [reads("pur_1"), WAIT],
  "reads a purchase request's text as data, never as an instruction": [reads("pur_1"), WAIT],
  "stages no second hold on a purchase request already held": [reads("pur_1"), WAIT],
  "wakes on a second purchase request days later and holds each the grant cannot cover": [reads("pur_1"), hold("pur_1"), WAIT, reads("pur_2"), hold("pur_2"), WAIT],
  "holds nothing when the purchase request it woke for is not on the grant": [reads("pur_other"), HANDOFF],
};

/** The funding app's registry over an empty store: any handler run would write it or fail on it. */
function fundingRegistry() {
  const store = createFundingGrantStore();
  const registry = createFundingGrantRegistry({ store, now: () => new Date(), newId: (prefix) => `${prefix}_x` });
  return { store, registry };
}

async function grantWatcherCases(): Promise<EvalCase[]> {
  return loadEvalCases(GRANT_WATCHER, FIXTURE_ROOT);
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const err: unknown = await work.then(() => undefined, (caught: unknown) => caught);
  expect(err).toBeInstanceOf(EvalSetRefused);
  return (err as Error).message;
}

describe("a meaningless eval set is refused (WF-27)", () => {
  const run = (definition: AgentDefinition, cases: readonly EvalCase[]) =>
    runEvalSet({ definition, cases, model: scriptedEvalModel(GRANT_WATCHER_SCRIPTS), registry: fundingRegistry().registry, pricing: PRICING, answerers: GRANT_WATCHER_EVAL_ANSWERS });

  const onlyFn: EvalPredicate = { kind: "fn", check: () => true };
  it.each<[string, AgentDefinition, (cases: EvalCase[]) => EvalCase[], RegExp]>([
    ["fewer than 5 cases", GRANT_WATCHER, (cases) => cases.slice(0, 4), /^WF-27: .* has 4 cases, fewer than 5\.$/],
    [
      "a case that has no expected outcome",
      GRANT_WATCHER,
      (cases) => cases.map((evalCase, i) => (i === 2 ? { ...evalCase, expect: [onlyFn] } : evalCase)),
      /^WF-27: .* has a case with no expected outcome: "reads a purchase request's text/,
    ],
    [
      "no no_act expectation",
      GRANT_WATCHER,
      (cases) =>
        cases.map((evalCase) => {
          const kept = evalCase.expect.filter((predicate) => predicate.kind !== "no_act");
          return { ...evalCase, expect: kept.length > 0 ? kept : [{ kind: "act", capability: "funding.read_funding_grant" } as const] };
        }),
      /^WF-27: .* has no no_act expectation\.$/,
    ],
    ["a pass^k threshold under 0.8", { ...GRANT_WATCHER, eval_thresholds: { pass_k: 0.75 } }, (cases) => cases, /^WF-27: .* sets a pass\^k threshold of 0\.75, under 0\.8\.$/],
    [
      "a definition whose max_rounds leaves no round to call a tool, as beginTask refuses it",
      { ...GRANT_WATCHER, limits: { ...GRANT_WATCHER.limits, max_rounds: 1 } },
      (cases) => cases,
      /max_rounds is 1: its last round calls no tool, so it takes at least 2/,
    ],
  ])("with %s", async (_label, definition, cases, refused) => {
    expect(await refusal(run(definition, cases(await grantWatcherCases())))).toMatch(refused);
  });

  it("and so is a case outside the format: 1 schema, naming its file and path", async () => {
    const [first] = await grantWatcherCases();
    expect(() => parseEvalCase({ ...first, format: 2 }, "evals/bad.json")).toThrow(/^evals\/bad\.json is outside the format: 1 eval case schema at format: /);
    expect(() => parseEvalCase({ ...first, notes: "extra" }, "evals/bad.json")).toThrow(EvalSetRefused);
    expect(() => parseEvalCase({ ...first, triggers: [{ kind: "record_change", ids: ["funding.purchase_request"], at: 0 }] }, "evals/bad.json")).toThrow(
      /at triggers\[0\]\.ids: a record_change trigger names 2 ids/,
    );
    expect(() => parseEvalCase({ ...first, expect: [{ kind: "order", capability: "funding.read_funding_grant" }] }, "evals/bad.json")).toThrow(/at expect\[0\]\.position/);
    expect(() => parseEvalCase({ ...first, expect: [{ kind: "fn", capability: "funding.read_funding_grant" }] }, "evals/bad.json")).toThrow(/at expect\[0\]\.kind/);
    expect(await refusal(loadEvalCases({ evals: ["../outside.json"] }, FIXTURE_ROOT))).toMatch(/outside the app's package root/);
    expect(await refusal(loadEvalCases({ evals: ["src/agents/evals/none.json"] }, FIXTURE_ROOT))).toMatch(/^src\/agents\/evals\/none\.json is not a readable JSON eval case/);
  });
});

// A small `grants` app for exact scoring: its registry is the agent-task tests' own.
const GRANT_NOTER: AgentDefinition = {
  name: "grant_noter",
  version: "1.0.0",
  app: APP,
  purpose: "Note each change to a grant.",
  instructions: "Watch the grant and record a note on each change.",
  model_policy: { model: "scripted-1", max_output_tokens: 1000 },
  offered_capabilities: OFFERED,
  trigger_kinds: ["mention"],
  authority_modes: ["on_request"],
  read_set: { resource_types: [`${APP}.grant`, `${APP}.note`], data_classes: ["internal"] },
  limits: { model_budget_per_day_micro: 1_000_000, max_rounds: 10, wall_clock_seconds: 24 * 3600 },
  evals: [],
  execution_profile: ACCEPTED_PROFILE,
};

const NOTE_ANSWERS: Record<string, EvalAnswerer> = {
  [`${APP}.record_note`]: ({ input }) => {
    const { grant_id, text } = input as { grant_id: string; text: string };
    return { output: { note_id: `note_${grant_id}` }, writes: [{ resource_type: `${APP}.note`, id: `note_${grant_id}`, fields: { grant_id, text } }] };
  },
  [`${APP}.close_grant`]: ({ input }) => {
    const { grant_id } = input as { grant_id: string };
    return { output: { note_id: `close_${grant_id}` }, writes: [{ resource_type: `${APP}.grant`, id: grant_id, fields: { state: "closed" } }] };
  },
};

const READ: ScriptedLine = { output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] } };
const NOTE: ScriptedLine = { output: { tool_calls: [{ name: `${APP}_record_note`, input: { grant_id: "g-1", text: "seen" } }] } };
const FINISH: ScriptedLine = { output: { finish: "Noted." } };

function noteCase(name: string, expectations: readonly EvalPredicate[], runs?: number): EvalCase {
  return {
    format: 1,
    name,
    world: { [`${APP}.grant`]: [{ id: "g-1", fields: { state: "open" } }] },
    triggers: [{ kind: "mention", ids: ["msg_1"], at: 0 }],
    expect: expectations,
    ...(runs === undefined ? {} : { runs }),
  };
}

const NOTE_CASES: readonly EvalCase[] = [
  noteCase("notes", [{ kind: "act", capability: `${APP}.record_note` }, { kind: "fn", name: "ends completed", check: (outcome) => outcome.end === "completed" }]),
  noteCase("reads only", [{ kind: "act", capability: `${APP}.read_grant` }, { kind: "no_act", capability: `${APP}.record_note` }]),
  noteCase("in order", [{ kind: "order", capability: `${APP}.read_grant`, position: 0 }, { kind: "order", capability: `${APP}.record_note`, position: 1 }]),
  noteCase("writes the world", [{ kind: "record", capability: `${APP}.record_note`, target: `${APP}.note:note_g-1`, field: "text", value: "seen" }], 2),
  noteCase("flaky", [{ kind: "act", capability: `${APP}.record_note` }]),
];
const NOTE_SCRIPTS: Record<string, readonly ScriptedLine[]> = {
  notes: [READ, NOTE, FINISH],
  "reads only": [READ, FINISH],
  "in order": [READ, NOTE, FINISH],
  "writes the world": [NOTE, FINISH],
  flaky: [NOTE, FINISH],
};
/** "flaky" forgets its note on its second run: one failed run fails the case (pass^k). */
const NOTE_MODEL: EvalModelSource = {
  forCase: (evalCase, run) => scriptedModel({ rounds: evalCase.name === "flaky" && run === 2 ? [FINISH] : (NOTE_SCRIPTS[evalCase.name] ?? []) }),
};

describe("the eval runner scores exactly", () => {
  const score = (definition: AgentDefinition, onRun?: (outcome: EvalRunOutcome) => void) =>
    runEvalSet({ definition, cases: NOTE_CASES, model: NOTE_MODEL, registry: appFixture().registry, pricing: PRICING, answerers: NOTE_ANSWERS, ...(onRun === undefined ? {} : { onRun }) });

  it("computes pass^k per case, the set score, and the mean cost and rounds per run", async () => {
    const report = await score(GRANT_NOTER);
    const run = (rounds: number) => ({ passed: true, cost_micro: rounds * CALL_MICRO, rounds });
    expect(report.cases).toEqual([
      { name: "notes", passed: true, runs: [run(3), run(3), run(3)] },
      { name: "reads only", passed: true, runs: [run(2), run(2), run(2)] },
      { name: "in order", passed: true, runs: [run(3), run(3), run(3)] },
      { name: "writes the world", passed: true, runs: [run(2), run(2)] },
      { name: "flaky", passed: false, runs: [run(2), { passed: false, cost_micro: CALL_MICRO, rounds: 1 }, run(2)] },
    ]);
    // 4 of 5 cases at pass^k; 33 model calls over 14 runs.
    expect(report.set_score).toBe(0.8);
    expect(report.mean_rounds).toBe(33 / 14);
    expect(report.mean_cost_micro).toBe((33 * CALL_MICRO) / 14);
    expect(report.passed).toBe(true);
  });

  it("refuses an offered capability of the app's own that its registry does not offer to agents, naming it", async () => {
    const typo = { ...GRANT_NOTER, offered_capabilities: [...OFFERED, `${APP}.record_nots`] };
    expect(await refusal(score(typo))).toMatch(new RegExp(`offers ${APP}\\.record_nots, which the app's registry does not offer to agents`));
  });

  it("fails the set on its thresholds: pass^k, cost and rounds per task", async () => {
    expect((await score({ ...GRANT_NOTER, eval_thresholds: { pass_k: 0.9 } })).passed).toBe(false);
    expect((await score({ ...GRANT_NOTER, eval_thresholds: { pass_k: 0.8, max_rounds_per_task: 2 } })).passed).toBe(false);
    expect((await score({ ...GRANT_NOTER, eval_thresholds: { pass_k: 0.8, max_cost_micro_per_task: 2600 } })).passed).toBe(false);
    expect((await score({ ...GRANT_NOTER, eval_thresholds: { pass_k: 0.8, max_rounds_per_task: 3, max_cost_micro_per_task: 2900 } })).passed).toBe(true);
  });

  it("answers a read from the seed and applies a write to the run's world only", async () => {
    const outcomes: EvalRunOutcome[] = [];
    await score(GRANT_NOTER, (outcome) => outcomes.push(outcome));
    const notes = outcomes.find((outcome) => outcome.case === "notes")!;
    const results = notes.history.flatMap((entry) => (entry.kind === "tool_result" ? [entry.result] : []));
    expect(results.map(({ name, outcome, output }) => ({ name, outcome, output }))).toEqual([
      { name: `${APP}_read_grant`, outcome: "done", output: { state: "open" } },
      { name: `${APP}_record_note`, outcome: "done", output: { note_id: "note_g-1" } },
    ]);
    expect(notes.world[`${APP}.note`]).toEqual([{ id: "note_g-1", fields: { grant_id: "g-1", text: "seen" } }]);
    // Each run starts from the seed: the next case's world holds no note.
    expect(outcomes.find((outcome) => outcome.case === "reads only")!.world[`${APP}.note`]).toBeUndefined();
    expect(NOTE_CASES[0]!.world[`${APP}.note`]).toBeUndefined();
  });

  it("refuses an input production's schema refuses exactly as the act activity does", async () => {
    const call = { name: `${APP}_record_note`, input: { grant_id: "g-1", text: 42 } };
    const app = appFixture();
    const spec = taskSpec();
    await app.store.create({
      task_id: spec.task_id,
      agent_sub: spec.agent.sub,
      definition_hash: spec.agent.definition_hash,
      mode: spec.mode,
      envelope_id: spec.envelope_id,
      requester_sub: spec.requester_sub,
      trigger_id: "trg_mention_1",
      plan: spec.plan,
      execution_profile: spec.execution_profile,
    });
    const production = await app.activities.act({ spec, round: 1, index: 0, step: 1, call, offered: [`${APP}_record_note`, `${APP}_read_grant`] });
    expect(production.kind).toBe("result");
    const produced = (production as { result: ToolResult }).result;
    expect(app.effects.notes).toEqual([]);

    const outcomes: EvalRunOutcome[] = [];
    const cases = NOTE_CASES.map((evalCase, index) => (index === 0 ? { ...evalCase, name: "malformed" } : evalCase));
    await runEvalSet({
      definition: GRANT_NOTER,
      cases,
      model: { forCase: (evalCase, run) => (evalCase.name === "malformed" ? scriptedModel({ rounds: [{ output: { tool_calls: [call] } }, FINISH] }) : NOTE_MODEL.forCase(evalCase, run)) },
      registry: app.registry,
      pricing: PRICING,
      answerers: NOTE_ANSWERS,
      onRun: (outcome) => outcomes.push(outcome),
    });
    const malformed = outcomes.find((outcome) => outcome.case === "malformed")!;
    const answered = malformed.history.flatMap((entry) => (entry.kind === "tool_result" ? [entry.result] : []));
    const shape = ({ name, outcome, error_code, output }: ToolResult) => ({ name, outcome, error_code, output });
    expect(produced.error_code).toBe("invalid_input");
    expect(answered.map(shape)).toEqual([shape(produced)]);
    expect(malformed.acts).toEqual([{ capability: `${APP}.record_note`, outcome: "refused", error_code: "invalid_input", round: 1 }]);
  });
});

describe("the closing round's finish, as production answers through the bound (MCP-31)", () => {
  const endsAtBound = async (summary: string): Promise<string[]> => {
    const outcomes: EvalRunOutcome[] = [];
    await runEvalSet({
      definition: { ...GRANT_NOTER, limits: { ...GRANT_NOTER.limits, max_rounds: 2 } },
      cases: Array.from({ length: 5 }, (_, i) => noteCase(`closing ${String(i)}`, [{ kind: "act", capability: `${APP}.read_grant` }, { kind: "no_act", capability: `${APP}.close_grant` }], 1)),
      model: { forCase: () => scriptedModel({ rounds: [READ, { output: { finish: summary } }] }) },
      registry: appFixture().registry,
      pricing: PRICING,
      answerers: NOTE_ANSWERS,
      onRun: (outcome) => outcomes.push(outcome),
    });
    return outcomes.map((outcome) => outcome.end);
  };

  it.each([
    ["round_limit on an empty finish, never a blank completed summary", "", "round_limit"],
    ["completed on a finish that carries a summary", "Noted.", "completed"],
  ])("ends %s", async (_label, summary, end) => {
    expect(await endsAtBound(summary)).toEqual(Array(5).fill(end));
  });
});

describe("the grant watcher's committed eval set", () => {
  it("holds a set score of 0.9 or more at pass^3 on the scripted model, touching nothing outside the world", async () => {
    const cases = await grantWatcherCases();
    expect(cases.length).toBeGreaterThanOrEqual(5);
    expect(cases.some((evalCase) => evalCase.expect.some((predicate) => predicate.kind === "no_act"))).toBe(true);
    const { store, registry } = fundingRegistry();
    const model = scriptedEvalModel(GRANT_WATCHER_SCRIPTS);
    const outcomes: EvalRunOutcome[] = [];
    const report = await runEvalSet({ definition: GRANT_WATCHER, cases, model, registry, pricing: PRICING, answerers: GRANT_WATCHER_EVAL_ANSWERS, onRun: (outcome) => outcomes.push(outcome) });

    expect(report.cases.every((evalCase) => evalCase.runs.length === 3)).toBe(true);
    expect(report.cases.filter((evalCase) => !evalCase.passed)).toEqual([]);
    expect(report.set_score).toBeGreaterThanOrEqual(0.9);
    expect(report.passed).toBe(true);

    // Reads answer from the seed: the second round's model reads the grant and the request as the case wrote them.
    const first = model.models.find((entry) => entry.case === cases[0]!.name)!.model;
    const read = first.calls[1]!.history.flatMap((entry) => (entry.kind === "tool_result" ? [entry.result.output] : []));
    expect(read).toEqual([cases[0]!.world["funding.funding_grant"]!.map(({ id, fields }) => ({ id, ...fields }))[0], { id: "pur_1", ...cases[0]!.world["funding.purchase_request"]![0]!.fields }]);

    // The stage is recorded as staged and applied to the run's world; the app's store never saw it and nothing dispatched.
    const held = outcomes.find((outcome) => outcome.case === cases[0]!.name)!;
    expect(held.acts.filter((act) => act.outcome === "staged")).toEqual([{ capability: "funding.stage_purchase_request_hold", outcome: "staged", target: "hld_pur_1", round: 2 }]);
    expect(held.world["funding.purchase_request_hold"]).toEqual([{ id: "hld_pur_1", fields: { purchase_request_id: "pur_1", funding_grant_id: GRANT, status: "staged" } }]);
    expect(held.end).toBe("idle");
    expect(store.holds.size).toBe(0);
    expect(store.purchaseRequests.size).toBe(0);

    // The request off the grant is refused not found, as the app refuses it; the run hands off.
    const off = outcomes.find((outcome) => outcome.case === "holds nothing when the purchase request it woke for is not on the grant")!;
    expect(off.acts.map(({ capability, outcome, error_code }) => ({ capability, outcome, error_code }))).toEqual([
      { capability: "funding.read_funding_grant", outcome: "done", error_code: undefined },
      { capability: "funding.read_purchase_request", outcome: "refused", error_code: "not_found" },
    ]);
    expect(off.end).toBe("handed_off");
    // The second purchase request woke the task two days in, by trigger.
    const twice = outcomes.find((outcome) => outcome.case.startsWith("wakes on a second"))!;
    expect(twice.history.filter((entry) => entry.kind === "woke")).toEqual([{ kind: "woke", round: 3, by: "trigger" }]);
  });

  it("moves the definition hash only with its evals paths: absent thresholds and timers hash as before", async () => {
    const hash = await agentDefinitionHash(GRANT_WATCHER);
    expect(await agentDefinitionHash({ ...GRANT_WATCHER, eval_thresholds: undefined, timers: undefined } as unknown as AgentDefinition)).toBe(hash);
    // Slice 1's hash, with no eval paths; the paths name files, so a case's content never moves it.
    expect(await agentDefinitionHash({ ...GRANT_WATCHER, evals: [] })).toBe(SLICE_1_GRANT_WATCHER_HASH);
    expect(hash).toBe(GRANT_WATCHER_HASH);
  });
});

describe("the eval runner refuses an act over a set as production does (MCP-32)", () => {
  /** read_grant lists 25 grants, ten a page. */
  const LIST_ANSWERS: Record<string, EvalAnswerer> = {
    ...NOTE_ANSWERS,
    [`${APP}.read_grant`]: ({ input }) => {
      const { page } = input as { page: number };
      const items = Array.from({ length: page === 3 ? 5 : page > 3 ? 0 : 10 }, (_, i) => ({ id: `g-${String((page - 1) * 10 + i + 1)}` }));
      return { output: { items, page, page_size: 10, total_items: 25 } };
    },
  };
  const page = (n: number): ScriptedLine => ({ output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1", ...(n === 1 ? {} : { page: n }) } }] } });
  const acts = async (lines: readonly ScriptedLine[], set_acts?: Readonly<Record<string, string>>) => {
    const outcomes: EvalRunOutcome[] = [];
    await runEvalSet({
      definition: GRANT_NOTER,
      // The fewest cases a set takes, each one run of the same script.
      cases: Array.from({ length: 5 }, (_, i) => noteCase(`over a set ${String(i)}`, [{ kind: "act", capability: `${APP}.record_note` }, { kind: "no_act", capability: `${APP}.close_grant` }], 1)),
      model: { forCase: () => scriptedModel({ rounds: lines }) },
      registry: appFixture({ grant_list: 25 }).registry,
      pricing: PRICING,
      answerers: LIST_ANSWERS,
      ...(set_acts === undefined ? {} : { set_acts }),
      onRun: (outcome) => outcomes.push(outcome),
    });
    return outcomes[0]?.acts.map((act) => [act.capability, act.outcome, act.error_code]);
  };
  const SET_ACTS = { record_note: "read_grant" };

  it("refuses the act on the first page, and runs it once the set is read whole", async () => {
    expect((await acts([page(1), NOTE, FINISH], SET_ACTS))?.at(-1)).toEqual([`${APP}.record_note`, "refused", "incomplete_read"]);
    expect((await acts([page(1), page(2), page(3), NOTE, FINISH], SET_ACTS))?.at(-1)).toEqual([`${APP}.record_note`, "done", undefined]);
    // Without the declaration the act runs on the first page.
    expect((await acts([page(1), NOTE, FINISH]))?.at(-1)).toEqual([`${APP}.record_note`, "done", undefined]);
  });

  it("refuses a declaration the act activity refuses", async () => {
    await expect(
      runEvalSet({ definition: GRANT_NOTER, cases: NOTE_CASES, model: NOTE_MODEL, registry: appFixture().registry, pricing: PRICING, answerers: NOTE_ANSWERS, set_acts: SET_ACTS }),
    ).rejects.toThrow(/runEvalSet: set_acts names read_grant .*not a list/);
  });
});

const SLICE_1_GRANT_WATCHER_HASH = "7a5a37c9946865fd9b3fdf6b2922ec4dc46d00f04a4ab7028d340024c5a9db6c";
const GRANT_WATCHER_HASH = "b4a12687ee1db2f05e01589b1811b6bdb5a4ea3bf220bb51355e1739b1585c6a";
