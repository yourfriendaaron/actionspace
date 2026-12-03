/**
 * A model round under a mandate past its `not_after` (`IDN-15`): the round
 * reads the envelope fresh and ends the task, though the mandate's state
 * still reads `active` because the kernel tick has not run, and spends no
 * round on the harness. No Temporal: the activity alone.
 */
import { describe, expect, it } from "vitest";
import { Registry } from "@yourfriendaaron/capability";
import type { EnvelopeIntrospection, Logger } from "@yourfriendaaron/capability";
import { createAgentTaskActivities } from "../src/index.js";
import { createMemoryAgentTaskStore } from "../src/testing.js";
import type { AgentTaskSpec, Harness } from "../src/index.js";

const NOW = new Date("2026-11-03T12:00:00.000Z");
const S = Math.floor(NOW.getTime() / 1000);

const SPEC: AgentTaskSpec = {
  task_id: "tsk_lapsed",
  app: "crm",
  agent: { sub: "agt_lapsed", name: "keeper", version: "1.0.0", definition_hash: "0".repeat(64) },
  mode: "mandated",
  envelope_id: "env_lapsed",
  request_id: "mdt_lapsed",
  requester_sub: "usr_grantor",
  authority_id: "mdt_lapsed",
  accountable_sub: "usr_grantor",
  correlation_id: "cor_lapsed",
  plan: "Hold what the mandate allows.",
  limits: { max_rounds: 5, wall_clock_seconds: 600 },
  model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 2 },
  execution_profile: { native_tools: [], network: [], credential_destinations: [], storage: [], retention_days: 0 },
};

function envelope(not_after: number, paused = false): EnvelopeIntrospection {
  return {
    active: true,
    envelope_id: SPEC.envelope_id,
    agent_sub: SPEC.agent.sub,
    mode: "mandated",
    request_id: "mdt_lapsed",
    requester_sub: "usr_grantor",
    authority_id: "mdt_lapsed",
    accountable_sub: "usr_grantor",
    accountable_roles: [],
    tenant: "default",
    capabilities: [],
    read_set: { resource_types: [], data_classes: [] },
    exp: S + 3600,
    paused,
    requester_roles: [],
    required_roles: [],
    entries: [],
    mandate: { id: "mdt_lapsed", state: "active", not_before: S - 3600, not_after },
  };
}

function roundFor(not_after: number, paused = false) {
  const rounds: number[] = [];
  const store = createMemoryAgentTaskStore();
  const unused = async (): Promise<never> => {
    throw new Error("not used by this suite");
  };
  const activities = createAgentTaskActivities({
    registry: (() => {
      const registry = new Registry();
      registry.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [] } }]);
      return registry;
    })(),
    invoke: unused,
    verifier: { verify: unused },
    authority: {
      envelope: { introspect: async () => envelope(not_after, paused), revoke: unused },
      inbox: { post: unused },
      token: { exchange: unused },
    },
    store,
    harness: {
      provider: "none",
      round: async (args: { round: number }) => {
        rounds.push(args.round);
        return { kind: "turn", turn: { kind: "final", text: "done" } };
      },
    } as unknown as Harness,
    logger: { internal: () => undefined } as unknown as Logger,
    now: () => NOW,
  });
  const round = async () => {
    await store.create({ task_id: SPEC.task_id, agent_sub: SPEC.agent.sub, definition_hash: SPEC.agent.definition_hash, mode: "mandated", envelope_id: SPEC.envelope_id, requester_sub: "usr_grantor", trigger_id: "trg", plan: SPEC.plan, execution_profile: SPEC.execution_profile });
    return activities.modelRound({ spec: SPEC, round: 1, attempt: 1, step: 1, history: [] });
  };
  return { round, rounds };
}

describe("a model round under a mandate past not_after (IDN-15)", () => {
  const ended = { outcome: { kind: "envelope_inactive" }, offered: [] };
  const kind = (outcome: string) => expect.objectContaining({ outcome: expect.objectContaining({ kind: outcome }) });
  it.each([
    ["ends the task one second past not_after, its state still active, spending no round", S - 1, false, ended, []],
    ["ends a paused agent's task envelope_inactive once its mandate has also ended: standing is read before the pause (CAP-30)", S - 1, true, ended, []],
    ["ends a paused agent's task agent_paused while its mandate stands", S + 3600, true, kind("agent_paused"), []],
    ["runs the round while the mandate stands", S + 3600, false, kind("turn"), [1]],
  ])("%s", async (_label, notAfter, paused, answer, ran) => {
    const { round, rounds } = roundFor(notAfter, paused);
    expect(await round()).toEqual(answer);
    expect(rounds).toEqual(ran);
  });
});
