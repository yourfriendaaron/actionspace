/**
 * The test kit's in-memory runtime ports held to the port contract the
 * runtime-pg adapters also meet (`test/live/runtime-ports.test.ts`), and the
 * one-line ports bag an adopter tests with.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BASE_CATALOG, Registry, askChoice, createInvoker, createMemoryInteractionStore, defineNotificationKind, issueInteraction } from "../src/index.js";
import {
  createMemoryAuditOutbox,
  createMemoryBudgetLedger,
  createMemoryDomainHandles,
  createMemoryEffects,
  createMemoryIdempotencyStore,
  createMemoryNotificationDrainStore,
  createMemoryRateLimiter,
  memoryRuntimePorts,
} from "../src/testing.js";
import { descriptor, meta, testContext } from "./helpers.js";
import { runtimePortContract } from "./runtime-port-contract.js";

runtimePortContract("in memory", (clock) => {
  const audit = createMemoryAuditOutbox({ now: clock });
  return {
    limiter: createMemoryRateLimiter({ now: clock }),
    budget: createMemoryBudgetLedger({ now: clock }),
    idempotency: createMemoryIdempotencyStore({ now: clock }),
    handles: createMemoryDomainHandles(),
    outbox: audit.outbox,
    drain: audit.drain,
  };
});

it("claims unsettled effects in turns by the actor each was staged for, oldest first within one", async () => {
  const effects = createMemoryEffects();
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 3, 12, minute));
  const owed = [["usr_busy", "a1"], ["usr_busy", "a2"], ["usr_busy", "a3"], ["usr_quiet", "b1"]] as const;
  for (const [minute, [sub, key]] of owed.entries()) {
    const effect = { provider: "crm", target: "t", idempotency_key: key };
    await effects.stage({ effect, actor: { sub, type: "user" }, capability: "crm.send" });
    await effects.record({ effect, outcome: "indeterminate" });
    await effects.keep!({ effect, capability: "crm.send", correlation_id: "cor_1", at: at(minute), reconcile_until: at(59) });
  }
  const claim = async () => (await effects.dueReconcile!({ now: at(10), limit: 2, retry_seconds: 3600 })).map((intent) => intent.effect.idempotency_key);
  expect(await claim()).toEqual(["a1", "b1"]);
  expect(await claim()).toEqual(["a2", "a3"]);
});

describe("the in-memory stores keep text as PostgreSQL's jsonb does", () => {
  // U+0000 and a lone surrogate are what jsonb refuses; a real pair stays.
  const given = { "ke\u0000y": ["a\u0000b", { half: "\ud83d", pair: "\ud83d\ude00" }] };
  const kept = { "ke\ufffdy": ["a\ufffdb", { half: "\ufffd", pair: "\ud83d\ude00" }] };

  it("in a stored response", async () => {
    const store = createMemoryIdempotencyStore();
    const args = { capability: "crm.add", principalSub: "usr_a", key: "k" };
    const claimed = await store.claim({ ...args, intent_hash: "h" });
    if (claimed.status !== "claimed") throw new Error("not claimed");
    await store.complete({ ...args, claim_token: claimed.claim_token, output: given });
    expect(await store.claim({ ...args, intent_hash: "h" })).toMatchObject({ status: "completed", output: kept });
  });

  it("in an effect's payload, result and refusal", async () => {
    const effects = createMemoryEffects();
    const sent = { provider: "crm", target: "t", idempotency_key: "k1", payload: given };
    const failed = { provider: "crm", target: "t", idempotency_key: "k2" };
    await effects.stage({ effect: sent });
    await effects.record({ effect: sent, outcome: "sent", result: given });
    await effects.stage({ effect: failed });
    await effects.record({ effect: failed, outcome: "failed", refusal: { code: "vendor_refused", detail: "no\u0000" } });
    expect(await effects.read!(sent)).toMatchObject({ payload: kept, result: kept });
    expect(await effects.read!(failed)).toMatchObject({ refusal: { detail: "no\ufffd" } });
  });

  it("in an interaction's spec and answer", async () => {
    const store = createMemoryInteractionStore();
    const unit = { handle: {} };
    const at = new Date("2026-11-03T12:00:00.000Z");
    const record = await issueInteraction({
      store, unit, subject: "usr_a", context_id: "cnv_1", catalog: BASE_CATALOG, interaction: askChoice,
      input: { question: "Which message?", options: ["msg_1", "msg_2"], multiple: false },
      records: new Map([["msg_1", "Q3 \ud83d"], ["msg_2", "Payroll"]]), now: at,
    });
    expect(JSON.stringify((await store.get(unit, record.id))?.spec)).toContain("Q3 \ufffd");
    await store.answer(unit, { id: record.id, subject: "usr_a", now: at, answer: given as never });
    expect((await store.get(unit, record.id))?.answer).toEqual(kept);
  });

  it("in a notification's parameters", () => {
    const store = createMemoryNotificationDrainStore();
    const kind = defineNotificationKind({
      name: "crm.note_added",
      channel: "email",
      data_class: "internal",
      required: false,
      ttl_seconds: 3600,
      parameters: z.looseObject({}),
      link_path: (id) => `/notes/${id}`,
      render: () => ({ subject: "A note", text: "A note was added." }),
    });
    const id = store.stage({ kind, recipient_sub: "usr_a", record_id: "n_1", parameters: given, idempotency_key: "n_1", staged_at: new Date("2026-11-22T10:00:00Z") });
    expect(store.row(id).parameters).toEqual(kept);
  });
});

describe("memoryRuntimePorts wires a complete ports bag", () => {
  it("runs a keyed write end to end: the row commits with the unit and a retry replays", async () => {
    const { ports, memory } = memoryRuntimePorts({ app: "crm" });
    const invoke = createInvoker(ports);
    const cap = new Registry().define(descriptor());
    const keyed = { ...meta, idempotency_key: "idem_01" };

    const first = await invoke(cap, { name: "N" }, testContext(), keyed);
    expect(await invoke(cap, { name: "N" }, testContext(), keyed)).toEqual(first);
    expect(memory.rows.map((row) => row.result)).toEqual(["success", "success"]);
    expect(memory.units.map((unit) => unit.ended)).toEqual(["commit"]);
    expect((await memory.drain.pending(10)).map((row) => row.id)).toEqual(memory.rows.map((row) => row.id));
  });

  it("refuses a capability once its name is frozen", async () => {
    const { ports, memory } = memoryRuntimePorts({ app: "crm" });
    const cap = new Registry().define(descriptor());
    memory.frozen.add(cap.name);
    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toMatchObject({ status: 423 });
    expect(memory.rows[0]).toMatchObject({ result: "denied", denied_reason: "frozen" });
  });
});
