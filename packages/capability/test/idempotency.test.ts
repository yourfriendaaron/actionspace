/**
 * Deduplication as a pipeline stage (`API-13`, `CAP-23`), invoked through
 * `createInvoker` with no surface: a key cache in a surface is business logic
 * there (`CAP-02`) and leaves agent, job and CLI undeduplicated. The
 * canonical-intent hash separates a retry from a different request on a used key.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker } from "../src/index.js";
import type { InvocationContext } from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, keyOf, meta, testContext, testPorts } from "./helpers.js";

/** Stands for anything a credential carries: it must reach no line (`OBS-10`). */
const CANARY = "canary-7c1e-credential";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

const keyed = { ...meta, idempotency_key: "idem_01" };

/** Counts its own runs, so a replay is visible as a run that did not happen. */
function counting(o: Parameters<typeof descriptor>[0] = {}) {
  const state = { runs: 0 };
  const cap = define({
    handler: async (input: unknown) => {
      state.runs += 1;
      return { firm: { id: `frm_${String(state.runs)}`, name: (input as { name: string }).name } };
    },
    ...o,
  });
  return { cap, state };
}

describe("API-13, the key is claimed and completed", () => {
  it("consults nothing when the caller supplied no key", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);
    expect(rec.keys).toEqual([]);
  });

  it("claims the key before the handler and completes it after", async () => {
    const order: string[] = [];
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => {
        order.push("handler");
        return { firm: { id: "frm_01", name: "N" } };
      },
    });
    const store = ports.idempotency;
    ports.idempotency = {
      claim: async (args) => {
        order.push("claim");
        return store!.claim(args);
      },
      complete: async (args) => {
        order.push("complete");
        return store!.complete(args);
      },
      release: async (args) => store!.release(args),
    };

    await createInvoker(ports)(cap, { name: "N" }, testContext(), keyed);

    expect(order).toEqual(["claim", "handler", "complete"]);
    expect(rec.keys.map((k) => k.op)).toEqual(["claim", "complete"]);
  });

  it("records the outcome INSIDE the unit of work", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(define(), { name: "N" }, testContext(), keyed);

    // Outside the business transaction a crash can lose the record, and the retry executes twice.
    expect(rec.keys.find((k) => k.op === "complete")?.atomic).toBe(true);
  });

  it("keys the claim on the ACTING principal, so one key is not shared", async () => {
    const { ports, rec } = testPorts();
    const invoke = createInvoker(ports);
    const alice = counting();
    const bob = counting();

    await invoke(alice.cap, { name: "N" }, testContext(), keyed);
    await invoke(
      bob.cap,
      { name: "N" },
      testContext({
        principal: { sub: "svc_agent", type: "service" },
        acting_for: { sub: "usr_alice", type: "user" },
      }),
      keyed,
    );

    // Without the principal in the key, a guessed key reads someone else's response.
    expect(alice.state.runs).toBe(1);
    expect(bob.state.runs).toBe(1);
    expect(rec.keys.filter((k) => k.op === "claim").map((k) => k.principalSub)).toEqual([
      "usr_alice",
      "svc_agent",
    ]);
  });

  it("gives the key back when the handler throws", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => Promise.reject(new Error("the provider timed out")),
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), keyed),
    ).rejects.toThrow(/timed out/);

    // Otherwise a transient failure holds the key until lease expiry and refuses an honest retry.
    expect(rec.keys.map((k) => k.op)).toEqual(["claim", "release"]);
    expect(rec.held.size).toBe(0);
  });

  it("HOLDS the key when the rollback could not be confirmed", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const handles = ports.handles;
    ports.handles = {
      begin: async (args) => {
        const unit = await handles!.begin(args);
        return {
          ...unit,
          rollback: async () => {
            throw new Error("connection already closed");
          },
        };
      },
    };
    const cap = define({
      handler: async () => Promise.reject(new Error("the domain said no")),
    });

    await expect(
      createInvoker(ports)(cap, { name: CANARY }, testContext(), keyed),
    ).rejects.toThrow(/said no/);

    // An unconfirmed rollback may have left the mutation; holding the key until the lease expires is recoverable, a double mutation is not.
    expect(rec.keys.map((k) => k.op)).toEqual(["claim"]);
    expect(rec.held.size).toBe(1);
    log.expectEvent("invocation_unwound_incompletely");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("does not let a failing release replace the caller's error", async () => {
    const { ports, rec } = testPorts();
    const store = ports.idempotency;
    ports.idempotency = {
      claim: async (args) => store!.claim(args),
      complete: async (args) => store!.complete(args),
      release: async () => Promise.reject(new Error("store unreachable")),
    };
    const cap = define({
      handler: async () => Promise.reject(new Error("the provider timed out")),
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), keyed),
    ).rejects.toThrow(/timed out/);
    expect(rec.logs.map((l) => l.event)).toContain("idempotency_release_failed");
  });

  it("refuses a capability that declares the key with no store wired", async () => {
    const log = captureLogger();
    const { ports } = testPorts({ idempotency: undefined, logger: log });

    await expect(
      createInvoker(ports)(define(), { name: CANARY }, testContext(), keyed),
    ).rejects.toMatchObject({ code: "internal_error", status: 500 });
    log.expectEvent("idempotency_declared_without_store");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("refuses it even when the caller sent no key at all", async () => {
    // Declaring deduplication with nothing wired would mutate twice on the first keyed retry.
    const { ports } = testPorts({ idempotency: undefined });
    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error" });
  });

  it("consults no store for a capability that declares no key", async () => {
    const { ports, rec } = testPorts();
    const invoke = createInvoker(ports);
    const unkeyed = descriptor();
    delete (unkeyed as { idempotency?: unknown }).idempotency;

    await invoke(new Registry().define(unkeyed), { name: "N" }, testContext(), keyed);
    expect(rec.keys).toEqual([]);
  });
});

describe("API-13, a repeat replays and a reused key is refused", () => {
  it("replays the stored response without running the handler again", async () => {
    const { ports, rec } = testPorts();
    const { cap, state } = counting();
    const invoke = createInvoker(ports);

    const first = await invoke(cap, { name: "N" }, testContext(), keyed);
    const second = await invoke(cap, { name: "N" }, testContext(), keyed);

    expect(state.runs).toBe(1);
    expect(second).toEqual(first);
    expect(rec.logs.map((l) => l.event)).toContain("idempotent_replay");
  });

  it("writes the success row for the replay and opens no unit for it", async () => {
    const { ports, rec } = testPorts();
    const { cap } = counting();
    const invoke = createInvoker(ports);

    await invoke(cap, { name: "N" }, testContext(), keyed);
    const unitsAfterFirst = rec.units.length;
    await invoke(cap, { name: "N" }, testContext(), keyed);

    // The caller sees success, so the row lands; no second mutation, so no second transaction.
    expect(rec.rows.filter((r) => r.result === "success")).toHaveLength(2);
    expect(rec.units).toHaveLength(unitsAfterFirst);
  });

  it("treats a reordered body as the same intent", async () => {
    const { ports } = testPorts();
    const state = { runs: 0 };
    const cap = define({
      input: z.strictObject({ alpha: z.number(), beta: z.number() }),
      output: z.object({ ok: z.boolean() }),
      handler: async () => {
        state.runs += 1;
        return { ok: true };
      },
    });
    const invoke = createInvoker(ports);

    await invoke(cap, { alpha: 1, beta: 2 }, testContext(), keyed);
    await invoke(cap, { beta: 2, alpha: 1 }, testContext(), keyed);

    // The schema parse emits the schema's key order whatever the wire had; the canonical sort covers the rest (next test).
    expect(state.runs).toBe(1);
  });

  it("sorts the keys of a MAP input, which no schema order normalizes", async () => {
    const { ports } = testPorts();
    const state = { runs: 0 };
    // `CAP-06` leaves `z.record` open, so the parse keeps caller key order and the canonicalizer must sort it.
    const cap = define({
      input: z.strictObject({ labels: z.record(z.string().max(200), z.string().max(200)) }),
      output: z.object({ ok: z.boolean() }),
      handler: async () => {
        state.runs += 1;
        return { ok: true };
      },
    });
    const invoke = createInvoker(ports);

    await invoke(cap, { labels: { alpha: "1", beta: "2" } }, testContext(), keyed);
    await invoke(cap, { labels: { beta: "2", alpha: "1" } }, testContext(), keyed);
    expect(state.runs).toBe(1);
  });

  it("treats an absent optional field and an explicit undefined as the same intent", async () => {
    const { ports } = testPorts();
    const state = { runs: 0 };
    const cap = define({
      input: z.strictObject({ name: z.string().max(200), note: z.string().max(200).optional() }),
      output: z.object({ ok: z.boolean() }),
      handler: async () => {
        state.runs += 1;
        return { ok: true };
      },
    });
    const invoke = createInvoker(ports);

    await invoke(cap, { name: "N" }, testContext(), keyed);
    await invoke(cap, { name: "N", note: undefined }, testContext(), keyed);
    expect(state.runs).toBe(1);
  });

  it("refuses a key reused for a different request with 409", async () => {
    const { ports, rec } = testPorts();
    const { cap, state } = counting();
    const invoke = createInvoker(ports);

    await invoke(cap, { name: "Northwind" }, testContext(), keyed);
    await expect(
      invoke(cap, { name: "Something else" }, testContext(), keyed),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });

    // Replaying would answer a question the caller did not ask.
    expect(state.runs).toBe(1);
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "conflict" });
  });

  it("refuses a second request while the first is still in flight", async () => {
    const { ports } = testPorts();
    const { cap } = counting();
    // Claimed, not completed, with a matching hash, so only the in-flight branch can refuse it.
    ports.idempotency = {
      ...ports.idempotency!,
      claim: async ({ intent_hash }) => ({ status: "in_flight", intent_hash }),
    };

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), keyed),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });
  });

  it("refuses rather than replays a stored response that fails the current schema", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const { cap } = counting();
    await createInvoker(ports)(cap, { name: CANARY }, testContext(), keyed);

    // The output schema changed under a record stored by an earlier deploy.
    const id = keyOf("create_firm", "usr_alice", "idem_01");
    rec.held.set(id, {
      intent_hash: rec.held.get(id)?.intent_hash ?? "",
      status: "completed",
      output: { firm: { id: 7, name: "wrong type" } },
    });

    await expect(
      createInvoker(ports)(cap, { name: CANARY }, testContext(), keyed),
    ).rejects.toMatchObject({ code: "internal_error" });
    log.expectEvent("idempotent_replay_schema_violation");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("claims nothing for a request that fails validation", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(define(), { name: 7 }, testContext(), keyed),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // After step 4, so a malformed request cannot burn a key the caller will resend fixed.
    expect(rec.keys).toEqual([]);
  });

  it("claims nothing for a request that fails authorization", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext({ scopes: [] }), keyed),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(rec.keys).toEqual([]);
  });
});

describe("CAP-23, the handler reads the key step 4a claimed", () => {
  /** Records the key the handler was given. */
  function seeing(o: Parameters<typeof descriptor>[0] = {}) {
    const seen: { key?: string | undefined; ran: boolean } = { ran: false };
    const cap = define({
      handler: async (input: unknown, ctx: InvocationContext) => {
        seen.ran = true;
        seen.key = ctx.idempotency_key;
        return { firm: { id: "frm_01", name: (input as { name: string }).name } };
      },
      ...o,
    });
    return { cap, seen };
  }

  it.each([
    ["the caller's key", keyed, "idem_01"],
    ["nothing when the caller sent no key", meta, undefined],
  ])("gives a keyed capability %s", async (_name, request, key) => {
    const { ports } = testPorts();
    const { cap, seen } = seeing();
    await createInvoker(ports)(cap, { name: "N" }, testContext(), request);
    expect(seen.ran).toBe(true);
    expect(seen.key).toBe(key);
  });

  it("gives an unkeyed capability nothing even when the request carries a key", async () => {
    const { ports } = testPorts();
    const seen: { key?: string | undefined; ran: boolean } = { ran: false };
    const unkeyed = descriptor({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        seen.ran = true;
        seen.key = ctx.idempotency_key;
        return { firm: { id: "frm_01", name: "N" } };
      },
    });
    delete (unkeyed as { idempotency?: unknown }).idempotency;
    await createInvoker(ports)(new Registry().define(unkeyed), { name: "N" }, testContext(), keyed);
    expect(seen.ran).toBe(true);
    expect(seen.key).toBeUndefined();
  });

  it("refuses a handler's attempt to change it", async () => {
    const { ports } = testPorts();
    let threw = false;
    const cap = define({
      handler: async (input: unknown, ctx: InvocationContext) => {
        try {
          (ctx as { idempotency_key: string | undefined }).idempotency_key = "idem_other";
        } catch {
          threw = true;
        }
        return { firm: { id: "frm_01", name: ctx.idempotency_key ?? (input as { name: string }).name } };
      },
    });
    const out = await createInvoker(ports)(cap, { name: "N" }, testContext(), keyed);
    expect(threw).toBe(true);
    expect(out).toEqual({ firm: { id: "frm_01", name: "idem_01" } });
  });

  it("hands a keyed capability it invokes a key derived from its own, which the callee claims under its own name", async () => {
    const { ports, rec } = testPorts();
    const child = seeing({
      name: "create_contact",
      audit_action: "crm.create_contact",
      resource_type: "crm.contact",
      rest: { method: "POST", path: "/v1/contacts", success: 201 },
    });
    const parent = define({
      handler: async (input: unknown, ctx: InvocationContext) => {
        await ctx.invoke(child.cap, { name: "C" });
        return { firm: { id: "frm_01", name: (input as { name: string }).name } };
      },
    });

    await createInvoker(ports)(parent, { name: "N" }, testContext(), keyed);

    expect(child.seen.key).toMatch(/^nested:[0-9a-f]{64}$/);
    expect(rec.keys.filter((k) => k.op === "claim").map((k) => [k.capability, k.key])).toEqual([
      ["create_firm", "idem_01"],
      ["create_contact", child.seen.key],
    ]);
  });
});
