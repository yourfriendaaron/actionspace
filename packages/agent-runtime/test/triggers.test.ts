/**
 * as-fsy.7: triggers are written to the app database deduplicated on their
 * source identity, per cloud agent (record change: app, resource type, id,
 * version; schedule: schedule id, fire time; mention: message id), and the
 * drain starts at most one agent task per trigger. An engine that cannot be
 * reached leaves every trigger recorded, its attempt counted (`ARCH-24`),
 * for the next run.
 */
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "../../capability/src/testing.js";
import {
  AGENT_RUNTIME_LOG_EVENTS,
  EngineUnreachable,
  contactMessageTrigger,
  defineMentionTrigger,
  drainTriggers,
  recordChangeTrigger,
  recordTrigger,
  routeContactMessages,
  scheduleTrigger,
} from "../src/index.js";
import type { AgentTaskSpec, AgentTaskStarter, TriggerRecord, TriggerRef } from "../src/index.js";
import { createMemoryTriggerStore } from "../src/testing.js";
import { AGENT_SUB, APP, appFixture, taskSpec } from "./support/fixture.js";

const silent = { internal: () => undefined };

function recordingStarter(fail?: (n: number) => Error | undefined) {
  const calls: { task_id: string; trigger: TriggerRef }[] = [];
  const starter: AgentTaskStarter = {
    async startOrSignal({ spec, trigger }) {
      const err = fail?.(calls.length);
      calls.push({ task_id: spec.task_id, trigger });
      if (err !== undefined) throw err;
      return "started_or_signalled";
    },
  };
  return { starter, calls };
}

const route = async (trigger: TriggerRecord) => taskSpec({ task_id: `tsk_${trigger.trigger_id}` });

describe("trigger records", () => {
  it("records a record change found through the change marks once per (app, resource type, id, version)", async () => {
    const app = appFixture();
    const { ports } = memoryRuntimePorts({ app: APP });
    const invoke = createInvoker(ports);
    const user = buildAuthzContext({
      principal: { sub: "usr_finance_officer", type: "user" },
      acting_for: { sub: "usr_finance_officer", type: "user" },
      roles: [],
      scopes: [`${APP}:notes.create`],
      claims: "fresh",
      token: { jti: "tok_user", iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
    });
    const changes = ports.changeMarks;
    if (changes === undefined) throw new Error("The memory ports carry change marks.");
    const start = await changes.read({ handle: {} }, { types: [`${APP}.note`] });
    const cap = app.registry.find("job", "record_note");
    if (cap === undefined) throw new Error("record_note is on the job surface.");
    await invoke(cap, { grant_id: "g-1", text: "changed" }, user, { correlation_id: "cor_w1", request_id: "req_w1", surface: "job" });

    const page = await changes.read({ handle: {} }, { cursor: start.cursor, types: [`${APP}.note`] });
    expect(page.changed).toEqual([`${APP}.note`]);
    // The app reads which of its records changed, at which version, and records a trigger for each.
    const store = createMemoryTriggerStore();
    const change = { app: APP, resource_type: `${APP}.note`, id: "note_1", version: "1" };
    const first = await recordTrigger(store, recordChangeTrigger({ agent_sub: AGENT_SUB, change, correlation_id: "cor_w1" }), { logger: silent });
    const again = await recordTrigger(store, recordChangeTrigger({ agent_sub: AGENT_SUB, change, correlation_id: "cor_w2" }), { logger: silent });
    const next = await recordTrigger(
      store,
      recordChangeTrigger({ agent_sub: AGENT_SUB, change: { ...change, version: "2" }, correlation_id: "cor_w3" }),
      { logger: silent },
    );
    const other = await recordTrigger(store, recordChangeTrigger({ agent_sub: "agt_other", change, correlation_id: "cor_w4" }), { logger: silent });

    expect([first.created, again.created, next.created, other.created]).toEqual([true, false, true, true]);
    expect(again.trigger.trigger_id).toBe(first.trigger.trigger_id);
    expect(first.trigger.dedupe_key).toBe(`record_change:["${APP}","${APP}.note","note_1","1"]`);
    expect(store.rows).toHaveLength(3);
  });

  it("records a schedule's fire once per (schedule id, fire time)", async () => {
    const store = createMemoryTriggerStore();
    const fire = (at: string) =>
      recordTrigger(
        store,
        scheduleTrigger({ agent_sub: AGENT_SUB, app: APP, schedule_id: "sch_weekly", fire_time: new Date(at), correlation_id: "cor_s" }),
        { logger: silent },
      );
    const outcomes = [await fire("2026-11-09T09:00:00Z"), await fire("2026-11-09T09:00:00Z"), await fire("2026-11-16T09:00:00Z")];
    expect(outcomes.map((o) => o.created)).toEqual([true, false, true]);
    expect(outcomes[0]?.trigger.source).toEqual({ kind: "schedule", schedule_id: "sch_weekly", fire_time: "2026-11-09T09:00:00.000Z" });
  });

  it("records a mention through the mention trigger capability once per message id", async () => {
    const store = createMemoryTriggerStore();
    const registry = new Registry();
    const mention = registry.define(defineMentionTrigger({ z, app: APP, store, logger: silent }));
    const { ports, memory } = memoryRuntimePorts({ app: APP, events: AGENT_RUNTIME_LOG_EVENTS });
    const invoke = createInvoker(ports);
    const user = buildAuthzContext({
      principal: { sub: "usr_finance_officer", type: "user" },
      acting_for: { sub: "usr_finance_officer", type: "user" },
      roles: [],
      scopes: [`${APP}:agent_mentions.create`],
      claims: "fresh",
      token: { jti: "tok_user", iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
    });
    const call = (key: string) =>
      invoke(mention, { agent_sub: AGENT_SUB, message_id: "msg_42" }, user, {
        correlation_id: "cor_m1",
        request_id: `req_${key}`,
        surface: "job",
        idempotency_key: key,
      });

    const first = await call("key-1");
    const repeat = await call("key-2");
    expect(first.created).toBe(true);
    expect(repeat).toEqual({ trigger_id: first.trigger_id, created: false });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.source).toEqual({ kind: "mention", message_id: "msg_42" });
    expect(memory.rows.map((row) => row.result)).toEqual(["success", "success"]);
  });
});

describe("the trigger drain", () => {
  async function recorded(count: number) {
    const store = createMemoryTriggerStore();
    for (let i = 1; i <= count; i += 1) {
      await recordTrigger(
        store,
        scheduleTrigger({ agent_sub: AGENT_SUB, app: APP, schedule_id: "sch_daily", fire_time: new Date(Date.UTC(2026, 10, i)), correlation_id: `cor_d${String(i)}` }),
        { logger: silent, newId: () => `trg_${String(i)}` },
      );
    }
    return store;
  }

  it("starts one agent task per trigger, oldest first, and a second run starts none", async () => {
    const store = await recorded(3);
    const { starter, calls } = recordingStarter();
    expect(await drainTriggers({ store, starter, route, logger: silent })).toEqual({ dispatched: 3, ignored: 0, deferred: 0, failed: 0 });
    expect(await drainTriggers({ store, starter, route, logger: silent })).toEqual({ dispatched: 0, ignored: 0, deferred: 0, failed: 0 });
    expect(calls.map((c) => c.trigger.trigger_id)).toEqual(["trg_1", "trg_2", "trg_3"]);
    expect(store.rows.map((r) => r.task_id)).toEqual(["tsk_trg_1", "tsk_trg_2", "tsk_trg_3"]);
  });

  it("leaves every trigger recorded while the engine is unreachable, and starts them when it returns", async () => {
    const store = await recorded(3);
    const down = recordingStarter(() => new EngineUnreachable());
    expect(await drainTriggers({ store, starter: down.starter, route, logger: silent })).toEqual({ dispatched: 0, ignored: 0, deferred: 3, failed: 0 });
    // The run stops at the first: the engine is down for the rest too.
    expect(down.calls).toHaveLength(1);
    expect(store.rows.map((r) => [r.dispatched_at, r.attempts, r.last_error])).toEqual([
      [undefined, 1, "engine_unreachable"],
      [undefined, 0, undefined],
      [undefined, 0, undefined],
    ]);

    const up = recordingStarter();
    expect(await drainTriggers({ store, starter: up.starter, route, logger: silent })).toMatchObject({ dispatched: 3, deferred: 0 });
    expect(store.rows.every((r) => r.dispatched_at !== undefined)).toBe(true);
  });

  it("marks a trigger the app routes to no task, and counts a failed start without stopping the run", async () => {
    const store = await recorded(3);
    const { starter } = recordingStarter((n) => (n === 0 ? new Error("refused") : undefined));
    const routeSome = async (t: TriggerRecord) => (t.trigger_id === "trg_3" ? null : route(t));
    expect(await drainTriggers({ store, starter, route: routeSome, logger: silent })).toEqual({ dispatched: 1, ignored: 1, deferred: 0, failed: 1 });
    expect(store.rows.map((r) => [r.trigger_id, r.task_id, r.attempts])).toEqual([
      ["trg_1", undefined, 1],
      ["trg_2", "tsk_trg_2", 0],
      ["trg_3", undefined, 0],
    ]);
    expect(store.rows[2]?.dispatched_at).toBeDefined();
  });

  it("takes a fresh trigger ahead of older ones that keep failing, so a full queue of failures never starves it", async () => {
    const store = await recorded(3);
    const routeFailing = async (t: TriggerRecord) => {
      if (t.trigger_id !== "trg_3") throw new Error("the route keeps failing");
      return route(t);
    };
    const { starter, calls } = recordingStarter();
    // One run fails the two oldest; the next, limited to one, still reaches trg_3.
    expect(await drainTriggers({ store, starter, route: routeFailing, logger: silent, limit: 2 })).toMatchObject({ failed: 2 });
    expect(await drainTriggers({ store, starter, route: routeFailing, logger: silent, limit: 1 })).toMatchObject({ dispatched: 1 });
    expect(calls.map((c) => c.trigger.trigger_id)).toEqual(["trg_3"]);
  });
});

describe("contact message routing (CNT-08)", () => {
  const recordedContactTrigger: TriggerRecord = {
    ...contactMessageTrigger({ agent_sub: AGENT_SUB, app: APP, provider: "scripted-channel", contact_id: "ct_01", message_ref: "sci_1", correlation_id: "cor_cm" }),
    trigger_id: "trg_cm",
    recorded_at: new Date("2026-11-03T10:00:00Z"),
    attempts: 0,
  };

  const spec = taskSpec({ task_id: "tsk_cm" }) as AgentTaskSpec;
  type Route = Parameters<typeof routeContactMessages>[0]["route"];
  it.each<[string, Awaited<ReturnType<Route>>, AgentTaskSpec | null, string[]]>([
    ["awaits unrouted once for a trigger the re-asked route answers none for, and answers null", "none", null, ["trg_cm"]],
    ["does the same when the route names another agent's task", { resume: "tsk_other", agent_sub: "agt_other" }, null, ["trg_cm"]],
    ["answers its spec for a trigger the route still names, calling nothing unrouted", { start: spec.agent.name, agent_sub: AGENT_SUB }, spec, []],
  ])("%s", async (_label, answer, routedTo, unrouted) => {
    const calls: string[] = [];
    const routed = routeContactMessages({
      route: async () => answer,
      unrouted: async (trigger) => {
        calls.push(trigger.trigger_id);
      },
      spec: async () => spec,
    });
    expect(await routed(recordedContactTrigger)).toBe(routedTo);
    expect(calls).toEqual(unrouted);
  });
});
