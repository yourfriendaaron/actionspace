/**
 * as-fsy: the cloud-agent hooks in the pipeline. Pinned before any lane wires
 * them: an `agent` principal fails closed (503, audited `other`) until its
 * envelope is introspected, and every other principal passes untouched.
 */
import { describe, expect, it } from "vitest";
import { Registry, createInvoker, modelRoundCeilingMicro } from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const define = () => new Registry().define(descriptor());

describe("the cloud-agent hooks", () => {
  it("refuses an agent principal with 503 until its envelope can be read", async () => {
    const { ports, rec } = testPorts();
    const ctx = testContext({
      principal: { sub: "agt_watcher", type: "agent" },
      acting_for: { sub: "usr_alice", type: "user" },
      envelope_id: "env_01",
    });

    await expect(createInvoker(ports)(define(), { name: "Northwind" }, ctx, meta)).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "other" });
  });

  it("states a model round's ceiling as max output plus counted or bounded input", () => {
    const round = {
      currency: "USD",
      round_timeout_seconds: 120,
      max_output_tokens: 1000,
      input_price_micro_per_token: 2,
      output_price_micro_per_token: 10,
      chars_per_token: 4,
    };
    expect(modelRoundCeilingMicro(round, { tokens: 500, chars: 0 })).toBe(10_000 + 1_000);
    expect(modelRoundCeilingMicro(round, { chars: 401 })).toBe(10_000 + 101 * 2);
  });
});
