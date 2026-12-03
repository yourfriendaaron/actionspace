/**
 * A collaborator that rejects must not escape terminal cleanup and auditing
 * (`DATA-05`, `DATA-14`, `AUD-10`). Each case faults one port and asserts: the
 * caller sees the real error; every begun unit finished; a claimed key was
 * released; a failure row reached storage. A full pool is the error runtime-pg
 * and the kernel throw for it, `ServiceUnavailable`, and answers `503` with
 * `Retry-After` (`ARCH-21d`). The last case fails the failure row's own write,
 * and the original error must still surface.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, ServiceUnavailable, createInvoker, problemDetails } from "../src/index.js";
import type { IdempotencyStore, InvocationMeta } from "../src/index.js";
import { SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS } from "../src/errors.js";
import { captureLogger } from "../src/testing.js";
import { openConnection, POOL_WAIT_TIMEOUT_MESSAGE } from "../../runtime-pg/src/pool.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const CANARY = "canary-7c1e-credential";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

const KEYED_META: InvocationMeta = { ...meta, idempotency_key: "idem_1" };

const ROOM_ID = "0199a5c8-1c2f-7a3b-9d4e-5f6071829300";

/** A single-resource visibility capability, which consults `relations`. */
const room = (extra: Parameters<typeof descriptor>[0] = {}) =>
  define({
    name: "get_deal_room",
    audit_action: "crm.get_deal_room",
    required_scope: "crm:read",
    side_effects: ["read"],
    resource_type: "crm.deal_room",
    visibility: { resource: "deal_room", relation: ["owner"], id: "deal_room_id" },
    input: z.strictObject({ deal_room_id: z.uuid() }),
    output: z.object({ id: z.string() }),
    handler: async () => ({ id: ROOM_ID }),
    ...extra,
  });

const noopSession = { begin: async () => {} };

/** A model-calling capability; `spend_cap`, `external` and a rate limit travel together (`CAP-08`, `CAP-17`, `CAP-18`). */
const spending = (extra: Parameters<typeof descriptor>[0] = {}) =>
  define({
    side_effects: ["write", "external"],
    rate_limit: { per_principal: "30/minute" },
    spend_cap: { currency: "USD", per_principal_per_day: 5 },
    ...extra,
  });

/** The failure row the pipeline should have written, whichever path took it. */
function lastFailureRow(rows: Array<{ result: string; error_code?: string }>) {
  return rows.at(-1);
}

describe("Finding 2: collaborator rejections are unwound and audited", () => {
  it("relation store: audits the failure and opens no unit", async () => {
    const { ports, rec } = testPorts({
      relations: {
        isRelated: async () => {
          throw new Error("relation store is unreachable");
        },
      },
      visibilitySession: noopSession,
    });

    await expect(
      createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, testContext(), meta),
    ).rejects.toThrow(/relation store is unreachable/);

    expect(rec.units).toHaveLength(0);
    expect(lastFailureRow(rec.rows)).toMatchObject({
      result: "error",
      error_code: "internal_error",
    });
  });

  it("rate limiter: audits the failure", async () => {
    const { ports, rec } = testPorts({
      limiter: {
        take: async () => {
          throw new Error("limiter is unreachable");
        },
      },
    });
    const cap = define({ rate_limit: { per_principal: "5/minute" } });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/limiter is unreachable/);
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
    expect(rec.units).toHaveLength(0);
  });

  it("budget admission (capability key): audits the failure", async () => {
    const { ports, rec } = testPorts();
    ports.budget = {
      ...ports.budget,
      hasRoom: async () => {
        throw new Error("budget store is unreachable");
      },
    };
    await expect(
      createInvoker(ports)(spending(), { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/budget store is unreachable/);
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("budget admission (principal-wide key): audits the failure", async () => {
    const { ports, rec } = testPorts();
    ports.principal_spend_cap = { currency: "USD", per_principal_per_day: 100 };
    ports.budget = {
      ...ports.budget,
      hasRoom: async ({ key }) => {
        if ("principal_wide" in key) throw new Error("aggregate budget is unreachable");
        return true;
      },
    };
    const cap = spending();

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/aggregate budget is unreachable/);
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("idempotency claim: audits the failure and claims nothing to release", async () => {
    const { ports, rec } = testPorts();
    ports.idempotency = {
      ...(ports.idempotency as IdempotencyStore),
      claim: async () => {
        throw new Error("idempotency store is unreachable");
      },
    };

    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), KEYED_META),
    ).rejects.toThrow(/idempotency store is unreachable/);

    // The claim never landed, so nothing to release.
    expect(rec.keys.map((k) => k.op)).not.toContain("release");
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("handle acquisition on a full pool: answers 503 with Retry-After, audits the failure and releases the claimed key (ARCH-21d)", async () => {
    const { ports, rec } = testPorts({
      handles: {
        // What runtime-pg's units and the kernel's pool throw when no connection came free in time.
        begin: () => openConnection(() => Promise.reject(new Error(POOL_WAIT_TIMEOUT_MESSAGE))),
      },
    });

    const refused = await createInvoker(ports)(define(), { name: "N" }, testContext(), KEYED_META).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ServiceUnavailable);
    expect(problemDetails({ err: refused, correlation_id: "cor_1", typeBaseUri: "https://crm.example/errors" })).toMatchObject({
      status: 503,
      code: "service_unavailable",
      retry_after_seconds: SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
    });

    // Claimed at 4a, no unit opened: the "rollback" is known, so the key is released.
    expect(rec.keys.map((k) => k.op)).toContain("release");
    expect(rec.units).toHaveLength(0);
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("budget record after handler success: rolls back, releases, and audits", async () => {
    const { ports, rec } = testPorts();
    ports.budget = {
      ...ports.budget,
      record: async () => {
        throw new Error("the spend ledger is unreachable");
      },
    };
    const cap = spending({
      handler: async (_input: unknown, ctx: unknown) => {
        (ctx as { reportSpend: (s: { currency: string; amount: number }) => void }).reportSpend({
          currency: "USD",
          amount: 0.5,
        });
        return { firm: { id: "frm_01", name: "N" } };
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), KEYED_META),
    ).rejects.toThrow(/spend ledger is unreachable/);

    // A throw from `finally` still finishes the unit through the ordinary unwind.
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(rec.keys.map((k) => k.op)).toContain("release");
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("idempotency complete: rolls back, releases, and audits", async () => {
    const { ports, rec } = testPorts();
    ports.idempotency = {
      ...(ports.idempotency as IdempotencyStore),
      complete: async () => {
        throw new Error("the idempotency record would not write");
      },
    };

    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), KEYED_META),
    ).rejects.toThrow(/idempotency record would not write/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(rec.keys.map((k) => k.op)).toContain("release");
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("commit: rolls back and audits", async () => {
    const { ports, rec } = testPorts();
    const handles = ports.handles;
    ports.handles = {
      begin: async (args) => {
        const unit = await handles!.begin(args);
        return {
          ...unit,
          commit: async () => {
            throw new Error("the commit hit a serialization failure");
          },
        };
      },
    };

    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), KEYED_META),
    ).rejects.toThrow(/serialization failure/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("visibility session: rolls back and audits", async () => {
    const { ports, rec } = testPorts({
      relations: { isRelated: async () => true },
      visibilitySession: {
        begin: async () => {
          throw new Error("SET LOCAL failed");
        },
      },
    });

    await expect(
      createInvoker(ports)(room(), { deal_room_id: ROOM_ID }, testContext(), meta),
    ).rejects.toThrow(/SET LOCAL failed/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("prefers the handler error when spend accounting also throws", async () => {
    const { ports, rec } = testPorts();
    ports.budget = {
      ...ports.budget,
      record: async () => {
        throw new Error("the spend ledger is unreachable");
      },
    };
    const cap = spending({
      handler: async (_input: unknown, ctx: unknown) => {
        (ctx as { reportSpend: (s: { currency: string; amount: number }) => void }).reportSpend({
          currency: "USD",
          amount: 0.5,
        });
        throw new Error("the domain said no");
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), KEYED_META),
    ).rejects.toThrow(/the domain said no/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(lastFailureRow(rec.rows)).toMatchObject({ result: "error" });
  });

  it("does not let a failing failure-audit mask the original error", async () => {
    const log = captureLogger();
    const { ports } = testPorts({
      logger: log,
      outbox: {
        stage: async () => {
          throw new Error("the outbox is gone");
        },
      },
    });
    const cap = define({
      handler: async () => {
        throw new Error("the domain said no");
      },
    });

    // The caller gets the original error; the audit failure goes to the app log, identifiers only (`SEC-05`).
    await expect(
      createInvoker(ports)(cap, { name: CANARY }, testContext(), meta),
    ).rejects.toThrow(/the domain said no/);
    log.expectEvent("failure_audit_write_failed");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });
});
