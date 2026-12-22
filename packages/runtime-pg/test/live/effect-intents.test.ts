/**
 * The effect intent store on a real server (`DATA-14`, `CAP-35`, `CONN-19`),
 * under the live split's grants: a domain role stages in its unit and reads
 * nothing, the invocation role records, reads, keeps and claims, a recorded
 * `sent` or `failed` is never rewritten, a kept intent is claimed once per
 * retry, and the prune role removes only recorded rows no drain still owes.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { UnitOfWork } from "@yourfriendaaron/capability";
import { createPgEffectIntents, eraseEffectIntents, pruneEffectIntents, RUNTIME_PG_TABLES } from "../../src/index.js";
import type { Queryable } from "../../src/index.js";
import { closeLocalDb, createLocalDb, testClock } from "./support.js";
import { LIVE_ROLES } from "./template.js";

afterAll(() => closeLocalDb());

const DENIED = /permission denied/;
const NOW = "2026-05-08T18:54:00.000Z";
const MAIL = { provider: "mailer", target: "msg_01", idempotency_key: "firm_frm_01_welcome", payload: { template: "welcome", firm_name: "Northwind" } };
const ACTOR = { sub: "usr_alice", type: "user" } as const;

function intentsOn(client: Queryable, unitClient: Queryable = client) {
  const clock = testClock(NOW);
  return {
    clock,
    intents: createPgEffectIntents({ client: async () => client, handleOf: () => unitClient, now: clock.now }),
  };
}

describe("DATA-14, staging an intent", () => {
  // Catches: an intent that outlives the rollback of the write it was staged with, or a domain role that reads intents.
  it("commits or rolls back with the domain's unit, and the domain role reads nothing", async () => {
    const db = createLocalDb();
    const domain = db.as(LIVE_ROLES.domain);
    const { intents: staging } = intentsOn(db.runtime.client, domain.client);
    const { intents } = intentsOn(db.runtime.client);
    const unit = {} as UnitOfWork;

    await domain.raw("BEGIN");
    await staging.stage({ effect: MAIL, unit, actor: ACTOR });
    await domain.raw("ROLLBACK");
    expect(await intents.read(MAIL)).toBeUndefined();

    await domain.raw("BEGIN");
    await staging.stage({ effect: MAIL, unit, actor: ACTOR });
    await domain.raw("COMMIT");
    expect(await intents.read(MAIL)).toEqual({ payload: MAIL.payload, actor: ACTOR });

    await expect(domain.raw(`SELECT payload FROM ${RUNTIME_PG_TABLES.effect_intent}`)).rejects.toThrow(DENIED);
  });

  it("keeps the first row when the same provider and key are staged again", async () => {
    const db = createLocalDb();
    const { intents } = intentsOn(db.runtime.client);
    await intents.stage({ effect: MAIL, actor: ACTOR });
    await intents.stage({ effect: { ...MAIL, payload: { template: "other" } }, actor: { sub: "usr_bob", type: "user" } });
    expect(await intents.read(MAIL)).toEqual({ payload: MAIL.payload, actor: ACTOR });
  });

  // Catches: a second claim's stage dropped silently onto another principal's or capability's row, whose result its replay would then answer with.
  it("reports another capability's or actor's row to an exclusive stage on the domain's unit, and none for its own", async () => {
    const db = createLocalDb();
    const domain = db.as(LIVE_ROLES.domain);
    const { intents: staging } = intentsOn(db.runtime.client, domain.client);
    const { intents } = intentsOn(db.runtime.client);
    const unit = {} as UnitOfWork;
    const stage = async (args: Omit<Parameters<typeof staging.stage>[0], "unit">) => {
      await domain.raw("BEGIN");
      try {
        return await staging.stage({ ...args, unit });
      } finally {
        await domain.raw("COMMIT");
      }
    };

    expect(await stage({ effect: MAIL, actor: ACTOR, capability: "send_welcome", exclusive: true })).toBeUndefined();
    expect(await stage({ effect: MAIL, actor: ACTOR, capability: "send_welcome", exclusive: true })).toBeUndefined();
    expect(await stage({ effect: MAIL, actor: { sub: "usr_bob", type: "user" }, capability: "send_welcome", exclusive: true })).toBe("foreign");
    expect(await stage({ effect: MAIL, actor: ACTOR, capability: "other_capability", exclusive: true })).toBe("foreign");
    expect(await stage({ effect: MAIL, actor: { sub: "usr_bob", type: "user" }, capability: "send_welcome" })).toBeUndefined();
    expect(await intents.read(MAIL)).toEqual({ payload: MAIL.payload, actor: ACTOR, capability: "send_welcome" });
  });
});

describe("CAP-35, recording and reading an outcome", () => {
  // Catches: a late record rewriting a settled outcome, so a replay answers what the vendor never did.
  it("records sent with its result once, and a later record never rewrites it", async () => {
    const db = createLocalDb();
    const { intents } = intentsOn(db.runtime.client);
    await intents.stage({ effect: MAIL, actor: ACTOR });
    await intents.record({ effect: MAIL, outcome: "sent", result: { message_id: "msg-canary" } });
    await intents.record({ effect: MAIL, outcome: "failed", refusal: { code: "invalid_input", detail: "No." } });
    expect(await intents.read(MAIL)).toEqual({ outcome: "sent", result: { message_id: "msg-canary" }, payload: MAIL.payload, actor: ACTOR });
  });

  // Catches: a provider answer jsonb refuses, which leaves a sent effect with no outcome and its next run sending again.
  it("records a sent effect whose payload or result holds a NUL or half a surrogate pair", async () => {
    const db = createLocalDb();
    const { intents } = intentsOn(db.runtime.client);
    const effect = { ...MAIL, payload: { note: "a\u0000b" } };
    await intents.stage({ effect, actor: ACTOR });
    await intents.record({ effect, outcome: "sent", result: { message_id: "msg-canary", "k\ud83d": "c:\\u0000 \ud83d\ude00 \ude00" } });
    expect(await intents.read(effect)).toEqual({
      outcome: "sent",
      // A written-out backslash-u0000 and a whole pair stay as they came.
      result: { message_id: "msg-canary", "k\ufffd": "c:\\u0000 \ud83d\ude00 \ufffd" },
      payload: { note: "a\ufffdb" },
      actor: ACTOR,
    });
  });

  it("records a held effect's send over held, and a refusal with failed", async () => {
    const db = createLocalDb();
    const { intents } = intentsOn(db.runtime.client);
    await intents.stage({ effect: MAIL, actor: ACTOR });
    await intents.record({ effect: MAIL, outcome: "held" });
    expect(await intents.read(MAIL)).toMatchObject({ outcome: "held" });
    await intents.record({ effect: MAIL, outcome: "failed", refusal: { code: "invalid_input", detail: "The address was rejected." } });
    expect(await intents.read(MAIL)).toMatchObject({ outcome: "failed", refusal: { code: "invalid_input", detail: "The address was rejected." } });
  });
});

describe("CONN-19, a kept intent", () => {
  // Catches: an indeterminate intent asked twice by overlapping runs, or asked again after a record settled it.
  it("is claimed once per retry until a record ends the keep", async () => {
    const db = createLocalDb();
    const { intents, clock } = intentsOn(db.runtime.client);
    await intents.stage({ effect: MAIL, actor: ACTOR });
    // Nothing recorded yet: there is nothing indeterminate to keep.
    expect(await intents.keep({ effect: MAIL, capability: "create_firm", correlation_id: "cor_01", at: clock.now(), reconcile_until: clock.now() })).toBe(false);
    await intents.record({ effect: MAIL, outcome: "indeterminate" });
    const until = new Date(clock.now().getTime() + 24 * 3600 * 1000);
    expect(await intents.keep({ effect: MAIL, capability: "create_firm", correlation_id: "cor_01", at: clock.now(), reconcile_until: until })).toBe(true);

    const claim = () => intents.dueReconcile({ now: clock.now(), limit: 10, retry_seconds: 3600 });
    expect(await claim()).toEqual([
      { capability: "create_firm", effect: { provider: "mailer", target: "msg_01", idempotency_key: MAIL.idempotency_key }, correlation_id: "cor_01", kept_at: new Date(NOW), reconcile_until: until },
    ]);
    expect(await claim()).toEqual([]);
    clock.advance(3600);
    expect(await claim()).toHaveLength(1);

    await intents.record({ effect: MAIL, outcome: "sent", result: { message_id: "msg-canary" } });
    clock.advance(3600);
    expect(await claim()).toEqual([]);
    expect(await intents.read(MAIL)).toMatchObject({ outcome: "sent", result: { message_id: "msg-canary" } });
  });

  // Catches: one person's bulk action filling every run while another person's one unknown effect waits out its window.
  it("is claimed in turns by the actor it was staged for, oldest first within each (ARCH-22k)", async () => {
    const db = createLocalDb();
    const { intents, clock } = intentsOn(db.runtime.client);
    const keep = async (key: string, sub: string) => {
      const effect = { provider: "mailer", target: key, idempotency_key: key };
      await intents.stage({ effect, actor: { sub, type: "user" } });
      await intents.record({ effect, outcome: "indeterminate" });
      const at = clock.now();
      await intents.keep({ effect, capability: "create_firm", correlation_id: "cor_01", at, reconcile_until: new Date(at.getTime() + 24 * 3600 * 1000) });
      clock.advance(1);
    };
    for (const key of ["alice_1", "alice_2", "alice_3"]) await keep(key, "usr_alice");
    await keep("bob_1", "usr_bob");

    const claim = async () => (await intents.dueReconcile({ now: clock.now(), limit: 2, retry_seconds: 3600 })).map((row) => row.effect.idempotency_key);
    expect(await claim()).toEqual(["alice_1", "bob_1"]);
    expect(await claim()).toEqual(["alice_2", "alice_3"]);
    expect(await claim()).toEqual([]);
  });
});

describe("DATA-20, pruneEffectIntents", () => {
  // Catches: a prune that deletes the payload a held effect or a kept reconcile still needs, or keeps forever a row whose record never landed.
  it("removes recorded rows and rows staged with no record past the age under the prune role, and keeps held, kept and recent rows", async () => {
    const db = createLocalDb();
    const { intents, clock } = intentsOn(db.runtime.client);
    const effect = (key: string) => ({ ...MAIL, idempotency_key: key });
    for (const key of ["sent", "held", "unrecorded", "kept", "recent"]) await intents.stage({ effect: effect(key), actor: ACTOR });
    await intents.record({ effect: effect("sent"), outcome: "sent", result: { message_id: "m" } });
    await intents.record({ effect: effect("held"), outcome: "held" });
    await intents.record({ effect: effect("kept"), outcome: "indeterminate" });
    await intents.keep({ effect: effect("kept"), capability: "create_firm", correlation_id: "cor_01", at: clock.now(), reconcile_until: clock.now() });
    clock.advance(2 * 24 * 3600);
    await intents.stage({ effect: effect("recent_unrecorded"), actor: ACTOR });
    await intents.record({ effect: effect("recent"), outcome: "sent" });

    const prune = { client: async () => db.as(LIVE_ROLES.prune).client, now: clock.now };
    expect(await pruneEffectIntents(prune, 24 * 3600)).toBe(2);
    const left = await db.raw(`SELECT idempotency_key FROM ${RUNTIME_PG_TABLES.effect_intent} ORDER BY 1`);
    expect(left.rows.map((row) => row["idempotency_key"])).toEqual(["held", "kept", "recent", "recent_unrecorded"]);
    await expect(db.as(LIVE_ROLES.prune).raw(`SELECT payload FROM ${RUNTIME_PG_TABLES.effect_intent}`)).rejects.toThrow(DENIED);
  });
});

describe("DATA-20, eraseEffectIntents", () => {
  // Catches: an erased person's or record's payload left on intent rows no shipped role can reach.
  it("deletes on the erasure's unit every row the erased actor staged and every row of the erased record's keys, and nothing else", async () => {
    const db = createLocalDb();
    const { intents } = intentsOn(db.runtime.client);
    const effect = (key: string) => ({ ...MAIL, idempotency_key: key });
    await intents.stage({ effect: effect("alice_1"), actor: ACTOR });
    await intents.stage({ effect: effect("alice_2"), actor: ACTOR });
    await intents.stage({ effect: effect("record_key"), actor: { sub: "usr_bob", type: "user" } });
    await intents.stage({ effect: effect("bob_other"), actor: { sub: "usr_bob", type: "user" } });
    const domain = db.as(LIVE_ROLES.domain);
    const unit = {} as UnitOfWork;

    await domain.raw("BEGIN");
    const removed = await eraseEffectIntents({ handleOf: () => domain.client }, unit, {
      actor_sub: ACTOR.sub,
      effects: [{ provider: "mailer", idempotency_key: "record_key" }],
    });
    await domain.raw("ROLLBACK");
    expect(removed).toBe(3);
    expect((await db.raw(`SELECT count(*)::int AS n FROM ${RUNTIME_PG_TABLES.effect_intent}`)).rows[0]?.["n"]).toBe(4);

    await domain.raw("BEGIN");
    await eraseEffectIntents({ handleOf: () => domain.client }, unit, { actor_sub: ACTOR.sub, effects: [{ provider: "mailer", idempotency_key: "record_key" }] });
    await domain.raw("COMMIT");
    const left = await db.raw(`SELECT idempotency_key FROM ${RUNTIME_PG_TABLES.effect_intent} ORDER BY 1`);
    expect(left.rows.map((row) => row["idempotency_key"])).toEqual(["bob_other"]);
  });
});
