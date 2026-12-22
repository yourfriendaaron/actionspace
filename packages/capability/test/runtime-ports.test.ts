/**
 * The test kit's in-memory runtime ports held to the port contract the
 * runtime-pg adapters also meet (`test/live/runtime-ports.test.ts`), and the
 * one-line ports bag an adopter tests with.
 */
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import {
  createMemoryAuditOutbox,
  createMemoryBudgetLedger,
  createMemoryDomainHandles,
  createMemoryEffects,
  createMemoryIdempotencyStore,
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
