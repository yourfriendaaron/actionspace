/**
 * The effect intent store's statements with no server (`DATA-14`, `CAP-35`):
 * where `stage` writes, what `read` hands back from a row, what the grants
 * render and what is refused before a client is taken. The table on a real
 * PostgreSQL server is the live tier.
 */
import { describe, expect, it } from "vitest";
import type { UnitOfWork } from "@yourfriendaaron/capability";
import { createPgEffectIntents, effectIntentGrants, pruneEffectIntents } from "../src/index.js";
import type { Queryable } from "../src/index.js";

const EFFECT = { provider: "mailer", target: "msg_01", idempotency_key: "firm_frm_01_welcome", payload: { template: "welcome" } };

function makeIntents(rows: Record<string, unknown>[] = []) {
  const sent: { on: "client" | "unit"; text: string; values?: readonly unknown[] }[] = [];
  let taken = 0;
  const on = (where: "client" | "unit"): Queryable => ({
    query: async (text, values) => {
      sent.push(values === undefined ? { on: where, text } : { on: where, text, values });
      return { rows };
    },
  });
  const intents = createPgEffectIntents({
    client: async () => {
      taken += 1;
      return on("client");
    },
    handleOf: () => on("unit"),
    now: () => new Date("2026-05-08T18:00:00.000Z"),
  });
  return { intents, sent, clients: () => taken };
}

describe("createPgEffectIntents", () => {
  // Catches: an intent staged outside the business write's transaction, which survives its rollback.
  it("stages on the unit's handle, with the payload as JSON, the actor's sub and type alone and the staging capability", async () => {
    const { intents, sent, clients } = makeIntents();
    const unit = {} as UnitOfWork;
    await intents.stage({ effect: EFFECT, unit, actor: { sub: "usr_alice", type: "user" }, capability: "send_welcome" });
    expect(clients()).toBe(0);
    expect(sent[0]?.on).toBe("unit");
    expect(sent[0]?.values).toEqual([
      "mailer",
      "firm_frm_01_welcome",
      "msg_01",
      '{"template":"welcome"}',
      "usr_alice",
      "user",
      new Date("2026-05-08T18:00:00.000Z"),
      "send_welcome",
    ]);
  });

  // Catches: a result or refusal read back beside an outcome it does not belong to.
  it("reads a row's outcome, payload and actor, a result only with sent and a refusal only with failed", async () => {
    const row = { outcome: "failed", result: { message_id: "m" }, refusal: { code: "invalid_input", detail: "No." }, payload: { template: "welcome" }, actor_sub: "usr_alice", actor_type: "user" };
    expect(await makeIntents([row]).intents.read(EFFECT)).toEqual({
      outcome: "failed",
      refusal: { code: "invalid_input", detail: "No." },
      payload: { template: "welcome" },
      actor: { sub: "usr_alice", type: "user" },
    });
    expect(await makeIntents([{ ...row, outcome: "sent" }]).intents.read(EFFECT)).toMatchObject({ outcome: "sent", result: { message_id: "m" } });
    expect(await makeIntents([{ ...row, outcome: null, actor_sub: null }]).intents.read(EFFECT)).toEqual({ payload: { template: "welcome" } });
    expect(await makeIntents([]).intents.read(EFFECT)).toBeUndefined();
  });

  it("writes the result only with sent and the refusal only with failed", async () => {
    const { intents, sent } = makeIntents();
    await intents.record({ effect: EFFECT, outcome: "failed", result: { message_id: "m" }, refusal: { code: "invalid_input", detail: "No." } });
    expect(sent[0]?.values?.slice(2, 5)).toEqual(["failed", null, '{"code":"invalid_input","detail":"No."}']);
  });

  it("refuses a reconcile retry that is no positive whole number of seconds, and claims nothing for an empty batch", async () => {
    const { intents, clients } = makeIntents();
    const now = new Date("2026-05-08T18:00:00.000Z");
    await expect(intents.dueReconcile({ now, limit: 5, retry_seconds: 0 })).rejects.toThrow(/positive whole number/);
    expect(await intents.dueReconcile({ now, limit: 0, retry_seconds: 3600 })).toEqual([]);
    expect(clients()).toBe(0);
  });
});

describe("effectIntentGrants", () => {
  // Catches: a domain role that can read another request's payload or result, an erasure role that cannot delete, or a prune role that reads content.
  it("lets a domain role insert and read identity columns alone, an erasure role delete, the invocation role write outcome and keep columns, and the prune role read what it filters on", () => {
    expect(
      effectIntentGrants({ invocation: "app_invocation", domains: ["billing_runtime", "crm_runtime"], prune: "runtime_prune", erasure: ["crm_runtime"] }),
    ).toEqual([
      "GRANT USAGE ON SCHEMA runtime TO app_invocation",
      "GRANT USAGE ON SCHEMA runtime TO billing_runtime",
      "GRANT USAGE ON SCHEMA runtime TO crm_runtime",
      "GRANT USAGE ON SCHEMA runtime TO runtime_prune",
      "GRANT SELECT, INSERT ON TABLE runtime.effect_intent TO app_invocation",
      "GRANT UPDATE (outcome, result, refusal, recorded_at, capability, correlation_id, kept_at, reconcile_until, next_ask_at) ON TABLE runtime.effect_intent TO app_invocation",
      "GRANT INSERT ON TABLE runtime.effect_intent TO billing_runtime",
      "GRANT SELECT (provider, idempotency_key, capability, actor_sub, actor_type) ON TABLE runtime.effect_intent TO billing_runtime",
      "GRANT INSERT ON TABLE runtime.effect_intent TO crm_runtime",
      "GRANT SELECT (provider, idempotency_key, capability, actor_sub, actor_type) ON TABLE runtime.effect_intent TO crm_runtime",
      "GRANT DELETE ON TABLE runtime.effect_intent TO crm_runtime",
      "GRANT SELECT (ctid, outcome, recorded_at, staged_at, next_ask_at) ON TABLE runtime.effect_intent TO runtime_prune",
      "GRANT DELETE ON TABLE runtime.effect_intent TO runtime_prune",
    ]);
  });

  it("refuses one role in two places", () => {
    expect(() => effectIntentGrants({ invocation: "app", domains: ["app"], prune: "runtime_prune" })).toThrow(/distinct/);
  });

  // Catches: an erasure role outside the domains, which would delete from no erasure capability's unit.
  it("refuses an erasure role that is none of the domain roles", () => {
    expect(() => effectIntentGrants({ invocation: "app", domains: ["billing_runtime"], prune: "runtime_prune", erasure: ["app"] })).toThrow(/none of the domain roles/);
  });
});

describe("pruneEffectIntents", () => {
  it("refuses a negative or non-finite window before it takes a client", async () => {
    let taken = 0;
    const client = async (): Promise<Queryable> => {
      taken += 1;
      return { query: async () => ({ rows: [] }) };
    };
    for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(pruneEffectIntents({ client }, seconds)).rejects.toThrow(/olderThanSeconds/);
    }
    expect(taken).toBe(0);
  });
});
