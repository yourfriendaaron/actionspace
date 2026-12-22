/**
 * What every trigger, timer and transcript store keeps, whichever holds it:
 * `store-contract.test.ts` runs it on the in-memory stores and runtime-pg's
 * `agent-store-parity.test.ts` on the PostgreSQL ones, so the stores an app's
 * tests use order, deduplicate and repeat as the stores production uses.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { AgentTaskStore, ExecutionProfile } from "@yourfriendaaron/capability";
import type { TimerStore, TriggerStore } from "../../src/triggers.js";
import type { TranscriptStore } from "../../src/types.js";

export interface ContractStores {
  readonly triggers: TriggerStore;
  readonly timers: TimerStore;
  /** A store that holds the tasks the transcript rows belong to. */
  readonly tasks: AgentTaskStore & TranscriptStore;
}

const PROFILE: ExecutionProfile = { native_tools: [], network: [], credential_destinations: [], storage: [], retention_days: 0 };
const at = (iso: string): Date => new Date(iso);

/** A fresh, empty set of stores for each test. */
export function describeStoreContract(label: string, fresh: () => Promise<ContractStores>): void {
  let stores: ContractStores;
  beforeEach(async () => {
    stores = await fresh();
  });

  describe(`${label}: the trigger store`, () => {
    const record = (trigger_id: string, agent_sub: string, dedupe_key: string, when: string) =>
      stores.triggers.record({
        trigger_id,
        agent_sub,
        app: "grants",
        source: { kind: "mention", message_id: dedupe_key },
        dedupe_key,
        correlation_id: "cor_contract",
        at: at(when),
      });

    it("records a dedupe key once per agent and answers the stored trigger on a repeat", async () => {
      const first = await record("trg_1", "agt_a", "k1", "2026-11-02T10:00:00Z");
      const again = await record("trg_2", "agt_a", "k1", "2026-11-02T10:05:00Z");
      const other = await record("trg_3", "agt_b", "k1", "2026-11-02T10:06:00Z");
      expect(first).toMatchObject({ created: true, trigger: { trigger_id: "trg_1", agent_sub: "agt_a", attempts: 0 } });
      expect(again).toMatchObject({ created: false, trigger: { trigger_id: "trg_1" } });
      expect(other).toMatchObject({ created: true, trigger: { trigger_id: "trg_3" } });
    });

    it("drains the pending triggers fewest failures first, then oldest, then by id, up to the limit", async () => {
      await record("trg_b", "agt_a", "kb", "2026-11-02T10:00:00Z");
      await record("trg_a", "agt_a", "ka", "2026-11-02T10:00:00Z");
      await record("trg_c", "agt_a", "kc", "2026-11-02T09:00:00Z");
      await record("trg_d", "agt_a", "kd", "2026-11-02T08:00:00Z");
      await stores.triggers.markFailed({ trigger_id: "trg_d", error: "engine_unreachable", at: at("2026-11-02T12:00:00Z") });
      expect((await stores.triggers.pending({ limit: 10 })).map((t) => t.trigger_id)).toEqual(["trg_c", "trg_a", "trg_b", "trg_d"]);
      expect((await stores.triggers.pending({ limit: 2 })).map((t) => t.trigger_id)).toEqual(["trg_c", "trg_a"]);
    });

    it("counts a failed attempt with its error on a pending trigger and leaves a dispatched one as it is", async () => {
      await record("trg_1", "agt_a", "k1", "2026-11-02T10:00:00Z");
      await record("trg_2", "agt_a", "k2", "2026-11-02T10:01:00Z");
      await stores.triggers.markFailed({ trigger_id: "trg_1", error: "engine_unreachable", at: at("2026-11-02T11:00:00Z") });
      await stores.triggers.markFailed({ trigger_id: "trg_1", error: "engine_unreachable", at: at("2026-11-02T11:05:00Z") });
      await stores.triggers.markDispatched({ trigger_id: "trg_2", task_id: "tsk_1", at: at("2026-11-02T11:00:00Z") });
      await stores.triggers.markFailed({ trigger_id: "trg_2", error: "late", at: at("2026-11-02T11:10:00Z") });
      await stores.triggers.markDispatched({ trigger_id: "trg_2", task_id: "tsk_other", at: at("2026-11-02T11:20:00Z") });

      const pending = await stores.triggers.pending({ limit: 10 });
      expect(pending.map((t) => [t.trigger_id, t.attempts, t.last_error])).toEqual([["trg_1", 2, "engine_unreachable"]]);
      const again = await record("trg_3", "agt_a", "k2", "2026-11-02T12:00:00Z");
      expect(again.trigger).toMatchObject({ trigger_id: "trg_2", task_id: "tsk_1", attempts: 0 });
    });
  });

  describe(`${label}: the timer store`, () => {
    const key = { agent_sub: "agt_a", resource_type: "grants.grant", record_id: "g-1", field: "closes_at" };
    const arm = (patch: Partial<typeof key> & { fire_at?: string }) =>
      stores.timers.arm({ ...key, ...patch, app: "grants", fire_at: at(patch.fire_at ?? "2026-11-10T09:00:00Z"), at: at("2026-11-04T10:00:00Z") });

    it("arms once per agent, record and field, moves one armed at another instant and leaves one at the same", async () => {
      expect(await arm({})).toBe("armed");
      expect(await arm({})).toBe("unchanged");
      expect(await arm({ fire_at: "2026-11-12T09:00:00Z" })).toBe("moved");
      expect(await arm({ agent_sub: "agt_b" })).toBe("armed");
      expect((await stores.timers.due({ now: at("2026-11-11T00:00:00Z"), limit: 10 })).map((t) => t.agent_sub)).toEqual(["agt_b"]);
    });

    it("answers due timers earliest first, ties by agent, type, record and field, and none before their time", async () => {
      await arm({ record_id: "g-3", fire_at: "2026-11-10T09:00:00Z" });
      await arm({ record_id: "g-2", fire_at: "2026-11-10T09:00:00Z" });
      await arm({ record_id: "g-2", field: "audit_at", fire_at: "2026-11-10T09:00:00Z" });
      await arm({ agent_sub: "agt_0", record_id: "g-9", fire_at: "2026-11-10T09:00:00Z" });
      await arm({ record_id: "g-1", fire_at: "2026-11-09T09:00:00Z" });
      await arm({ record_id: "g-4", fire_at: "2026-11-20T09:00:00Z" });
      const due = await stores.timers.due({ now: at("2026-11-10T09:00:00Z"), limit: 10 });
      expect(due.map((t) => [t.agent_sub, t.record_id, t.field])).toEqual([
        ["agt_a", "g-1", "closes_at"],
        ["agt_0", "g-9", "closes_at"],
        ["agt_a", "g-2", "audit_at"],
        ["agt_a", "g-2", "closes_at"],
        ["agt_a", "g-3", "closes_at"],
      ]);
      expect(await stores.timers.due({ now: at("2026-11-10T09:00:00Z"), limit: 2 })).toHaveLength(2);
    });

    it("marks a timer fired only at the instant it was read, and disarms fired or not", async () => {
      await arm({});
      await stores.timers.markFired({ ...key, fire_at: at("2026-11-11T09:00:00Z"), at: at("2026-11-10T09:00:00Z") });
      expect(await stores.timers.due({ now: at("2026-11-10T09:00:00Z"), limit: 10 })).toHaveLength(1);
      await stores.timers.markFired({ ...key, fire_at: at("2026-11-10T09:00:00Z"), at: at("2026-11-10T09:00:01Z") });
      expect(await stores.timers.due({ now: at("2026-11-10T09:00:00Z"), limit: 10 })).toEqual([]);
      expect(await arm({})).toBe("unchanged");
      expect(await stores.timers.disarm(key)).toBe(true);
      expect(await stores.timers.disarm(key)).toBe(false);
    });
  });

  describe(`${label}: the transcript store`, () => {
    const create = (task_id: string, plan = "Watch grant g-1.") =>
      stores.tasks.create({
        task_id,
        agent_sub: "agt_a",
        definition_hash: "a".repeat(64),
        mode: "on_request",
        envelope_id: "env_1",
        requester_sub: "usr_finance",
        trigger_id: "trg_1",
        plan,
        execution_profile: PROFILE,
      });
    const write = (id: string, task_id: string, lineage: { resource_type: string; id: string }[] = []) =>
      stores.tasks.writeTranscript({ id, task_id, round: 1, kind: "model_turn", body: { text: id }, lineage, at: at("2026-11-02T12:00:00Z") });

    it("grows the read set to the union of its entries, sorted by type, then id", async () => {
      await create("tsk_1");
      expect(await stores.tasks.readSet({ task_id: "tsk_1" })).toEqual([]);
      await stores.tasks.growReadSet({ task_id: "tsk_1", entries: [{ resource_type: "grants.grant", id: "g-2" }, { resource_type: "billing.invoice", id: "i-1" }] });
      const grown = await stores.tasks.growReadSet({ task_id: "tsk_1", entries: [{ resource_type: "grants.grant", id: "g-1" }, { resource_type: "grants.grant", id: "g-2" }] });
      const expected = [
        { resource_type: "billing.invoice", id: "i-1" },
        { resource_type: "grants.grant", id: "g-1" },
        { resource_type: "grants.grant", id: "g-2" },
      ];
      expect(grown).toEqual(expected);
      expect(await stores.tasks.readSet({ task_id: "tsk_1" })).toEqual(expected);
    });

    it("writes a row with its lineage once and answers the row first written on a repeat", async () => {
      await create("tsk_1");
      const first = await write("tr_1", "tsk_1", [{ resource_type: "grants.grant", id: "g-2" }, { resource_type: "grants.grant", id: "g-1" }]);
      expect(first).toMatchObject({ id: "tr_1", task_id: "tsk_1", round: 1, kind: "model_turn", body: { text: "tr_1" } });
      expect(first.lineage).toEqual([
        { resource_type: "grants.grant", id: "g-1" },
        { resource_type: "grants.grant", id: "g-2" },
      ]);
      const repeat = await stores.tasks.writeTranscript({ id: "tr_1", task_id: "tsk_1", round: 9, kind: "tool_result", body: "other", lineage: [], at: at("2026-11-03T00:00:00Z") });
      expect(repeat).toEqual(first);
    });

    // Catches: model or vendor text jsonb refuses, which fails the round's write on every retry.
    it("keeps a row whose text holds a NUL or half a surrogate pair, each replaced in keys and values", async () => {
      await create("tsk_1");
      const body = { outcome: "done", output: { text: "a\u0000b", "k\ud83d": ["c:\\u0000", "\ud83d\ude00", "\ude00"] } };
      const written = await stores.tasks.writeTranscript({ id: "tr_1", task_id: "tsk_1", round: 1, kind: "tool_result", body, lineage: [], at: at("2026-11-02T12:00:00Z") });
      const kept = { outcome: "done", output: { text: "a\ufffdb", "k\ufffd": ["c:\\u0000", "\ud83d\ude00", "\ufffd"] } };
      expect(written.body).toEqual(kept);
      expect((await stores.tasks.readTranscript({ task_id: "tsk_1", ids: ["tr_1"] }))[0]?.body).toEqual(kept);
    });

    it("takes a plan, a handoff and an act's proposed tool name whose text holds a NUL", async () => {
      await create("tsk_1", "Watch\u0000 grant g-1.");
      const act = { operation_id: "tsk_1:r1:c0", capability: "read\u0000grant", outcome: "refused", at: at("2026-11-02T12:00:00Z") } as const;
      await expect(stores.tasks.recordAct({ task_id: "tsk_1", ...act })).resolves.toBeUndefined();
      const handoff = { ask: "a\u0000", collected: "c", found: "f", why_stopped: "w", recommended_step: "r" };
      await expect(stores.tasks.setStatus({ task_id: "tsk_1", status: "handed_off", at: at("2026-11-02T12:00:00Z"), handoff })).resolves.toBeUndefined();
    });

    it("stores a duplicate lineage entry once", async () => {
      await create("tsk_1");
      const written = await write("tr_1", "tsk_1", [
        { resource_type: "grants.grant", id: "g-2" },
        { resource_type: "grants.grant", id: "g-1" },
        { resource_type: "grants.grant", id: "g-2" },
      ]);
      expect(written.lineage).toEqual([
        { resource_type: "grants.grant", id: "g-1" },
        { resource_type: "grants.grant", id: "g-2" },
      ]);
    });

    it("refuses a row id another task holds", async () => {
      await create("tsk_1");
      await create("tsk_2");
      await write("tr_1", "tsk_1");
      await expect(write("tr_1", "tsk_2")).rejects.toThrow(/held by another task/);
    });

    it("reads the task's rows of the ids asked, none of another task's and none that were never written", async () => {
      await create("tsk_1");
      await create("tsk_2");
      await write("tr_1", "tsk_1");
      await write("tr_2", "tsk_1");
      await write("tr_3", "tsk_2");
      const read = async (task_id: string, ids: string[]) => (await stores.tasks.readTranscript({ task_id, ids })).map((row) => row.id).sort();
      expect(await read("tsk_1", ["tr_1", "tr_2", "tr_3", "tr_missing"])).toEqual(["tr_1", "tr_2"]);
      expect(await read("tsk_2", ["tr_1", "tr_3"])).toEqual(["tr_3"]);
      expect(await read("tsk_1", [])).toEqual([]);
    });
  });
}
