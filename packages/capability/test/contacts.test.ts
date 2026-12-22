/**
 * The contacts domain's outbound path (`CNT-01`, `CNT-03`, `CNT-06`,
 * `CNT-09`, `CAP-23`, `ERR-12`, `SEC-21a`): a staging names a recorded
 * contact id, never an address; one row per business operation id and
 * channel; a send over a rate limit or inside quiet hours waits and is never
 * dropped; an erasure hard-deletes the contact's addresses, consent and
 * messages while audit keeps ids; no address reaches a log line, an audit
 * row, a thrown message or the rendered text; and the send leaves through
 * as-7om's one dispatch path, behind the dispatch check.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CONTACT_TEXT_MAX,
  ContactMessageNotFound,
  Indeterminate,
  InternalError,
  Registry,
  afterRateLimits,
  contactMessageEffect,
  createInvoker,
  defineContactKind,
  dispatchEffect,
} from "../src/index.js";
import type { ContactKind, DomainError, DomainHandles, InvocationContext } from "../src/index.js";
import { ADDRESSES, AGENT, START, contactsWorld, leakSurface, reminder, visitBooked } from "./contacts-world.js";
import type { ContactsWorld } from "./contacts-world.js";
import { descriptor, meta, testContext } from "./helpers.js";
import { captureLogger } from "../src/testing.js";

const HOUR = 3_600_000;

/** Sends the row's effect again, as the contact dispatch drain does: through `dispatchEffect`. */
async function redispatch(world: ContactsWorld, id: string) {
  const row = world.memory.state.messages.get(id)!;
  return dispatchEffect({
    effect: contactMessageEffect(world.provider.name, row),
    ports: { effects: world.ports.effects!, logger: world.ports.logger },
    context: { correlation_id: "cor_drain", reportSpend: () => undefined },
    keep: { kind: "none" },
    capability: "deliver_contact_messages",
    correlation_id: "cor_drain",
  });
}

/** A kind whose renderer speaks its parameter whole: a note over `CONTACT_TEXT_MAX` cannot be shown for confirmation. */
const longNote: ContactKind = defineContactKind({
  name: "repairs.long_note",
  channels: ["sms"],
  purpose: "repair_updates",
  data_class_ceiling: { sms: "internal" },
  ttl_seconds: 24 * 3600,
  parameters: z.strictObject({ note: z.string().max(4000) }),
  fallback_locale: "en",
  renderers: { en: (p) => ({ text: p.note }) },
});

describe("the recipient is a recorded contact id (CNT-03)", () => {
  it("refuses a staging that names an address, and one naming an id no contact holds, and sends nothing", async () => {
    const world = contactsWorld();
    await world.tenant();
    for (const address of [ADDRESSES.sms, ADDRESSES.email]) {
      const refused = (await world.attempt(world.caps.stageContactMessage, {
        contact_id: address,
        kind: "repairs.visit_booked",
        channel: "sms",
        parameters: { visit_time: "14:00" },
      })) as DomainError;
      expect([refused.status, refused.code]).toEqual([422, "invalid_input"]);
    }
    const unrecorded = (await world.attempt(world.caps.stageContactMessage, {
      contact_id: "ct_never_recorded",
      kind: "repairs.visit_booked",
      channel: "sms",
      parameters: { visit_time: "14:00" },
    })) as DomainError;
    expect(unrecorded.status).toBe(404);
    expect(world.memory.state.messages.size).toBe(0);
    expect(world.provider.sends).toEqual([]);
  });

  it("refuses a contact the caller cannot see as 404, and a channel with no address as no_address", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant({ addresses: { sms: ADDRESSES.sms }, consent: ["sms"] });
    const stranger = (await world.attempt(world.caps.stageContactMessage, { contact_id, kind: "repairs.visit_booked", channel: "sms", parameters: { visit_time: "14:00" } }, {
      ctx: world.person({ principal: { sub: "usr_mallory", type: "user" }, acting_for: { sub: "usr_mallory", type: "user" } }),
    })) as DomainError;
    expect(stranger.status).toBe(404);
    const noAddress = (await world.attempt(world.caps.stageContactMessage, { contact_id, kind: "repairs.visit_booked", channel: "email", parameters: { visit_time: "14:00" } })) as DomainError;
    expect([noAddress.status, noAddress.code]).toEqual([422, "crm.no_address"]);
  });

  it("refuses a cloud agent's contact id its task never read, as 404, though the contact is recorded (SEC-21a)", async () => {
    const world = contactsWorld();
    const read = await world.tenant();
    const other = await world.tenant();
    const refused = (await world.attempt(world.caps.stageContactMessage, { contact_id: other, kind: "repairs.visit_booked", channel: "sms", parameters: { visit_time: "14:00" } }, {
      ctx: world.agent(),
      meta: world.agentMeta([read]),
    })) as DomainError;
    expect(refused.status).toBe(404);
    expect(world.memory.state.messages.size).toBe(0);
  });

  it("refuses a parameter above the channel's class as above_class", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const above = (await world.attempt(world.caps.stageContactMessage, {
      contact_id,
      kind: "repairs.visit_booked",
      channel: "sms",
      parameters: { visit_time: "14:00", access_notes: "key under the mat" },
    })) as DomainError;
    expect([above.status, above.code]).toEqual([422, "crm.above_class"]);
    await world.stage(contact_id, { channel: "email", parameters: { visit_time: "14:00", access_notes: "key under the mat" } });
    expect(world.provider.sends.map((send) => send.request.channel)).toEqual(["email"]);
  });
});

describe("a kind's parameters are read by its own schema (CNT-02)", () => {
  const kind = <P extends z.ZodObject>(name: string, parameters: P): ContactKind =>
    defineContactKind({ ...longNote, name, parameters, renderers: { en: () => ({ text: "Your repair is booked." }) } });
  const counted = kind("repairs.counted", z.strictObject({ ref: z.string().max(40), count: z.number().int().default(1) }));
  const plain = kind("repairs.plain", z.strictObject({ ref: z.string().max(40) }));

  for (const [first, second] of [[counted, plain], [plain, counted]] as const) {
    it(`whichever is declared first: ${first.name}, then ${second.name}`, async () => {
      const world = contactsWorld({ kinds: [first, second] });
      const contact_id = await world.tenant();
      await world.stage(contact_id, { kind: plain.name, parameters: { ref: "r1" } });
      await world.stage(contact_id, { kind: counted.name, parameters: { ref: "r1" } });
      expect([...world.memory.state.messages.values()].map((row) => row.parameters)).toEqual([{ ref: "r1" }, { ref: "r1", count: 1 }]);
      const refused = (await world.attempt(world.caps.stageContactMessage, { contact_id, kind: plain.name, channel: "sms", parameters: { ref: "r1", count: 2 } })) as DomainError;
      expect(refused.status).toBe(422);
    });
  }
});

describe("a recorded address (CNT-01)", () => {
  it("refuses an address carrying a bidi override or a control character as invalid input, and records nothing", async () => {
    const world = contactsWorld();
    for (const address of ["+1555000\u202E0001", "+1555000\u00070002"]) {
      const refused = (await world.attempt(world.caps.recordContact, {
        display_name: "Tenant",
        locale: "en",
        time_zone: "Europe/London",
        do_not_contact: false,
        addresses: { sms: address },
      })) as DomainError;
      expect([refused.status, refused.code]).toEqual([422, "invalid_input"]);
    }
    expect(world.memory.state.contacts.size).toBe(0);
    expect(world.memory.state.addresses.size).toBe(0);
  });
});

describe("one row per business operation id and channel (CNT-06, CAP-23)", () => {
  it("adds nothing for the same payload again and refuses another payload under the key as 409", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const first = await world.stage(contact_id, { key: "op_visit_1" });
    const again = await world.stage(contact_id, { key: "op_visit_1" });
    expect(again.contact_message_id).toBe(first.contact_message_id);
    const other = (await world.invoke(world.caps.stageContactMessage, { contact_id, kind: "repairs.visit_booked", channel: "sms", parameters: { visit_time: "16:00" } }, { key: "op_visit_1" }).catch((err: unknown) => err)) as DomainError;
    expect(other.status).toBe(409);
    expect(world.memory.state.messages.size).toBe(1);
    expect(world.provider.sends).toHaveLength(1);
    expect(world.memory.state.messages.get(first.contact_message_id)?.status).toBe("sent");
  });

  it("sends a second channel under another key as its own row, each under its own idempotency key", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    await world.stage(contact_id, { channel: "sms" });
    await world.stage(contact_id, { channel: "email" });
    const rows = [...world.memory.state.messages.values()];
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.idempotency_key)).size).toBe(2);
  });
});

describe("rate limits wait, never drop (CNT-09)", () => {
  it("holds the sixth message of a kind in an hour until the window clears, then sends it", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const staged = [];
    for (let at = 0; at < 6; at += 1) {
      world.clock.now = new Date(START.getTime() + at * 60_000);
      staged.push(await world.stage(contact_id));
    }
    expect(world.provider.sends).toHaveLength(5);
    const waiting = world.memory.state.messages.get(staged[5]!.contact_message_id)!;
    expect(waiting.status).toBe("pending");
    expect(waiting.next_attempt_at.toISOString()).toBe(new Date(START.getTime() + HOUR).toISOString());
    expect(world.logger.events("contact_message_waiting")).toHaveLength(1);

    // Not yet due: nothing is claimed or sent.
    await redispatch(world, waiting.id);
    expect(world.provider.sends).toHaveLength(5);
    world.clock.now = new Date(START.getTime() + HOUR);
    const sent = await redispatch(world, waiting.id);
    expect(sent.outcome).toBe("sent");
    expect(world.memory.state.messages.get(waiting.id)?.status).toBe("sent");
    expect(world.provider.sends).toHaveLength(6);
  });

  it("retries a timed-out send when its backoff ends, its own attempt counted against every message but itself", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    for (let at = 0; at < 4; at += 1) await world.stage(contact_id);
    world.provider.respond("timeout");
    await world.stage(contact_id).catch(() => undefined);
    const timedOut = [...world.memory.state.messages.values()].find((row) => row.status === "indeterminate")!;
    // Five attempts stand: another message waits for the hour to clear.
    const sixth = await world.stage(contact_id);
    expect(world.memory.state.messages.get(sixth.contact_message_id)?.next_attempt_at.toISOString()).toBe(new Date(START.getTime() + HOUR).toISOString());

    world.clock.now = timedOut.next_attempt_at;
    expect((await redispatch(world, timedOut.id)).outcome).toBe("sent");
    expect(world.memory.state.messages.get(timedOut.id)).toMatchObject({ status: "sent", attempt_count: 2 });
    // Four messages and the retried one: both its attempts carry one key, and the sixth message was never sent.
    expect(new Set(world.provider.sends.map((send) => send.idempotency_key)).size).toBe(5);
  });

  it("counts sent and indeterminate attempts in a rolling day, per contact, at twenty", () => {
    const attempts = Array.from({ length: 20 }, (_, at) => ({ kind: `repairs.kind_${String(at % 10)}`, at: new Date(START.getTime() + at * HOUR) }));
    const at = new Date(START.getTime() + 20 * HOUR);
    expect(afterRateLimits(at, "repairs.other", attempts).toISOString()).toBe(new Date(START.getTime() + 24 * HOUR).toISOString());
    expect(afterRateLimits(at, "repairs.other", attempts.slice(1)).toISOString()).toBe(at.toISOString());
  });

  it("holds a kind's message inside its quiet hours in the contact's time zone until they end", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.clock.now = new Date("2026-11-03T22:30:00.000Z");
    const staged = await world.stage(contact_id, { kind: reminder.name });
    const row = world.memory.state.messages.get(staged.contact_message_id)!;
    expect(row.status).toBe("pending");
    expect(row.next_attempt_at.toISOString()).toBe("2026-11-04T08:00:00.000Z");
    expect(world.provider.sends).toHaveLength(0);
  });

  it("expires a waiting message its time to live will not reach, and never sends it late", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    const staged = await world.stage(contact_id);
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("pending");
    world.clock.now = new Date(START.getTime() + 7 * HOUR);
    await redispatch(world, staged.contact_message_id);
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("expired");
    expect(world.provider.accepted).toHaveLength(0);
  });
});

it("keeps a staged message's parameters as PostgreSQL's jsonb does, U+0000 and half a surrogate pair replaced", async () => {
  const world = contactsWorld();
  const staged = await world.stage(await world.tenant(), { parameters: { visit_time: "14:00\u0000 \ud83d" } });
  expect(world.memory.state.messages.get(staged.contact_message_id)?.parameters).toEqual({ visit_time: "14:00\ufffd \ufffd" });
});

describe("erasure (CNT-01a)", () => {
  it("hard-deletes the contact's addresses, consent and messages on one unit, and audit keeps ids only", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const staged = await world.stage(contact_id);
    const erased = await world.invoke(world.caps.eraseContact, { contact_id, expected_version: 1 });
    expect(erased).toEqual({ contact_id, addresses: 4, consent: 4, messages: 1 });
    const { state } = world.memory;
    expect(state.contacts.has(contact_id)).toBe(false);
    expect(state.addresses.has(contact_id)).toBe(false);
    expect(state.consent.filter((row) => row.contact_id === contact_id)).toEqual([]);
    expect(state.messages.size).toBe(0);
    const audit = JSON.stringify(world.rec.rows);
    expect(audit).toContain(contact_id);
    for (const address of Object.values(ADDRESSES)) expect(audit).not.toContain(address);
    // A late send of the erased message finds no row and reaches no provider.
    const late = await world.ports.effects!.send(contactMessageEffect(world.provider.name, { id: staged.contact_message_id, idempotency_key: "cm_gone" }), {
      correlation_id: "cor_late",
      reportSpend: () => undefined,
    }).catch((err: unknown) => err);
    expect(late).toBeInstanceOf(ContactMessageNotFound);
    expect(world.provider.sends).toHaveLength(1);
  });

  it("refuses an erasure at a stale version, and keeps everything", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const stale = (await world.attempt(world.caps.eraseContact, { contact_id, expected_version: 2 })) as DomainError;
    expect(stale.status).toBe(409);
    expect(world.memory.state.addresses.get(contact_id)?.size).toBe(4);
  });
});

describe("no address leaves the contacts domain (CNT-01, OBS-09, AUD-09)", () => {
  it("keeps every address out of log lines, audit rows, thrown messages, inbox items and the rendered text", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const thrown: unknown[] = [];
    await world.stage(contact_id, { channel: "sms" });
    world.provider.respond("refused");
    await world.stage(contact_id, { channel: "email" });
    world.provider.respond("timeout");
    thrown.push(await world.stage(contact_id, { channel: "voice" }).catch((err: unknown) => err));
    thrown.push(await world.attempt(world.caps.stageContactMessage, { contact_id: ADDRESSES.sms, kind: "repairs.visit_booked", channel: "sms", parameters: { visit_time: "1" } }));
    // An agent's staged message reaches the requester's inbox by display name.
    await world.stage(contact_id, { channel: "whatsapp", ctx: world.agent(), meta: world.agentMeta([contact_id]) });
    expect(world.inbox.items).toHaveLength(1);
    expect(thrown[0]).toBeInstanceOf(Indeterminate);
    const surface = leakSurface(world, thrown);
    for (const address of Object.values(ADDRESSES)) expect(surface).not.toContain(address);
    // The vendor's side alone received them.
    expect(world.provider.sends.map((send) => send.address)).toEqual([ADDRESSES.sms, ADDRESSES.email, ADDRESSES.voice]);
  });
});

describe("the send leaves through the one dispatch path (CNT-06, CAP-30b, ERR-12)", () => {
  it("answers a timed-out send indeterminate after commit, and retries it only under its key", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    world.provider.respond("timeout");
    const timedOut = await world.stage(contact_id).catch((err: unknown) => err);
    expect(timedOut).toBeInstanceOf(Indeterminate);
    const [row] = [...world.memory.state.messages.values()];
    expect(row?.status).toBe("indeterminate");
    expect(world.rec.rows.some((envelope) => envelope.result === "indeterminate")).toBe(true);
    world.clock.now = new Date(START.getTime() + 2 * 60_000);
    expect((await redispatch(world, row!.id)).outcome).toBe("sent");
    const keys = world.provider.sends.map((send) => send.idempotency_key);
    expect(keys).toEqual([row!.idempotency_key, row!.idempotency_key]);
    // The vendor took it once, under that key: the retry answers the message it already held.
    expect(world.provider.sends[1]?.result).toEqual({ outcome: "sent", provider_message_id: "scm_000001" });
    expect(world.memory.state.messages.get(row!.id)).toMatchObject({ status: "sent", provider_message_id: "scm_000001", attempt_count: 2 });
  });

  it("holds a cloud agent's staged message when the envelope pauses before dispatch, and sends nothing", async () => {
    const world = contactsWorld();
    const contact_id = await world.tenant();
    const original = world.memory.messages.stage.bind(world.memory.messages);
    world.memory.messages.stage = async (tx, message) => {
      const staged = await original(tx, message);
      world.envelope.pause();
      return staged;
    };
    await world.stage(contact_id, { ctx: world.agent(), meta: world.agentMeta([contact_id]) });
    expect(world.inbox.items).toEqual([]);
    expect(world.provider.sends).toEqual([]);
    expect(world.logger.events("effect_held")).toHaveLength(1);
    expect(world.memory.state.messages.size).toBe(1);
    expect([...world.memory.state.messages.values()][0]?.agent_sub).toBe(AGENT);
  });
});

describe("a staged kind the descriptor does not list (CNT-02a, step 5)", () => {
  const stagingCap = (kinds: readonly ContactKind[], stage: (ctx: InvocationContext, world: ContactsWorld) => Promise<void>, world: ContactsWorld) =>
    new Registry().define(
      descriptor({
        side_effects: ["write", "external"],
        ...(kinds.length === 0 ? {} : { contact_kinds: kinds }),
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await stage(ctx, world);
          return { firm: { id: "frm_01", name: "N" } };
        },
      }),
    );
  const stageReminder = async (ctx: InvocationContext, world: ContactsWorld) => {
    await world.memory.messages.stage({ handle: ctx.db }, {
      kind: reminder,
      contact_id: "ct_any",
      channel: "sms",
      parameters: { visit_time: "9:00" },
      business_operation_id: "op_1",
      payload_hash: "0".repeat(64),
      drafted_by_agent: false,
      status: "pending",
      staged_at: START,
    });
  };

  it("refuses (500) and rolls back a run that staged an unlisted kind, even when the handler caught the throw", async () => {
    const world = contactsWorld({ logger: captureLogger() });
    const cap = stagingCap([visitBooked], async (ctx, w) => stageReminder(ctx, w).catch(() => undefined), world);
    const outcome = (await createInvoker(world.ports)(cap, { name: "N" }, testContext(), meta).catch((err: unknown) => err)) as InternalError;
    expect(outcome).toBeInstanceOf(InternalError);
    expect(outcome.message).toContain("repairs.visit_reminder, which its contact_kinds does not list (CNT-02)");
    expect(world.memory.state.messages.size).toBe(0);
    expect(world.logger.expectEvent("contact_kind_undeclared", { capability: "create_firm", kind: "repairs.visit_reminder" }).level).toBe("error");
    expect(leakSurface(world)).not.toContain(ADDRESSES.sms);
  });

  it("refuses define() of a lister without external, and a staging capability whose unit's handle is no object", async () => {
    expect(() => new Registry().define(descriptor({ contact_kinds: [visitBooked] }))).toThrow(/must include "external".*CNT-02/);
    const world = contactsWorld({ logger: captureLogger() });
    const ended: string[] = [];
    const handles: DomainHandles = {
      begin: async ({ domain, read_only }) => ({
        domain,
        read_only,
        handle: "tx_1",
        commit: async () => void ended.push("commit"),
        rollback: async () => void ended.push("rollback"),
      }),
    };
    world.ports.handles = handles;
    let ran = false;
    const cap = stagingCap([visitBooked], async () => void (ran = true), world);
    const outcome = (await createInvoker(world.ports)(cap, { name: "N" }, testContext(), meta).catch((err: unknown) => err)) as InternalError;
    expect(outcome.message).toContain("stages contact messages and its unit's handle is not an object");
    expect([ran, ended]).toEqual([false, ["rollback"]]);
    expect(world.logger.expectEvent("contact_staging_capability_without_unit_handle", { capability: "create_firm" }).level).toBe("error");
  });
});

describe("a refused send is the row's outcome and its alert (CNT-06)", () => {
  it("ends a content refusal quarantined and any other refusal failed, each logged with ids alone", async () => {
    const world = contactsWorld({ logger: captureLogger() });
    const contact_id = await world.tenant();
    world.provider.respond("refused", "refused_other");
    const quarantined = await world.stage(contact_id, { channel: "sms" });
    const failed = await world.stage(contact_id, { channel: "email" });
    expect(world.memory.state.messages.get(quarantined.contact_message_id)).toMatchObject({ status: "quarantined", refusal_status: 422 });
    expect(world.memory.state.messages.get(failed.contact_message_id)).toMatchObject({ status: "failed", refusal_status: 403 });
    expect(world.logger.expectEvent("contact_message_quarantined", { contact_message_id: quarantined.contact_message_id, reason: "content_refused" }).level).toBe("error");
    expect(world.logger.expectEvent("contact_message_failed", { contact_message_id: failed.contact_message_id, contact_id, reason: "refused" }).level).toBe("error");
    const lines = JSON.stringify(world.logger.lines);
    for (const address of Object.values(ADDRESSES)) expect(lines).not.toContain(address);
  });

  it("ends a send failed when the address is gone by dispatch", async () => {
    const world = contactsWorld({ logger: captureLogger() });
    const contact_id = await world.tenant();
    world.provider.respond("unavailable");
    const staged = await world.stage(contact_id);
    world.memory.state.addresses.get(contact_id)?.delete("sms");
    world.clock.now = new Date(START.getTime() + 60_000);
    await redispatch(world, staged.contact_message_id);
    expect(world.memory.state.messages.get(staged.contact_message_id)?.status).toBe("failed");
    expect(world.logger.expectEvent("contact_message_failed", { reason: "no_address" }).level).toBe("error");
  });
});

describe("a cloud agent's on-request preview (CAP-30c, CNT-01)", () => {
  it("answers a kind whose preview cannot be rendered 422 render_refused with the kind and reason alone, and stages no row", async () => {
    const world = contactsWorld({ kinds: [longNote] });
    const contact_id = await world.tenant();
    const refused = (await world.attempt(
      world.caps.stageContactMessage,
      { contact_id, kind: longNote.name, channel: "sms", parameters: { note: "n".repeat(CONTACT_TEXT_MAX + 1) } },
      { ctx: world.agent(), meta: world.agentMeta([contact_id]) },
    )) as DomainError;
    expect([refused.status, refused.code]).toEqual([422, "crm.render_refused"]);
    expect(refused.extensions).toEqual({ kind: longNote.name, reason: "text_invalid" });
    expect(JSON.stringify(refused)).not.toContain("nnn");
    expect(world.memory.state.messages.size).toBe(0);
    expect(world.inbox.items).toEqual([]);
    expect(world.provider.sends).toEqual([]);
    // The refusal, the conflict and the missing key are declared failure states of the staging.
    const declared = new Map(world.caps.stageContactMessage.failure_states.map((state) => [state.code, state.status]));
    expect(declared.get("crm.render_refused")).toBe(422);
    expect(declared.get("bad_request")).toBe(400);
    expect(declared.get("conflict")).toBe(409);
  });
});

describe("a mandated send (CAP-31)", () => {
  it("makes stage_contact_message mandatable only when the app hands a mandate policy in", () => {
    expect(contactsWorld().caps.stageContactMessage.mandate_policy).toBeUndefined();
    const policy = {
      bounds: { max_messages: 1 },
      evaluate: () => ({ within: true }) as never,
      compare: () => "equal" as never,
    };
    const world = contactsWorld({ stage_mandate_policy: policy });
    expect(world.caps.stageContactMessage.mandate_policy?.bounds).toEqual(policy.bounds);
    expect(world.caps.stageContactMessage.idempotency).toBe("key");
  });
});
