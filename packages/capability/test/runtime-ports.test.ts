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
