/**
 * The runtime ports' observable behaviour, one suite run over the test kit's
 * in-memory ports in the unit tier and over runtime-pg's adapters against a
 * real server in the live tier, so the fakes adopters test with cannot drift
 * from PostgreSQL: the rate limiter (`CAP-17`, `API-17`), the budget ledger
 * (`CAP-18`, `DATA-12`), the idempotency store (`API-13`, `CAP-23`), and the
 * audit outbox on a unit of work (`AUD-10`, `DATA-05`, `DATA-14`). Text
 * jsonb refuses is kept the same way by every store that keeps JSON: the
 * idempotency store, the effect intents and the interactions.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { BASE_CATALOG, askChoice, issueInteraction } from "../src/index.js";
import type {
  AuditEnvelope,
  AuditOutbox,
  AuditOutboxDrain,
  BudgetLedger,
  DomainHandles,
  EffectsPort,
  IdempotencyClaim,
  IdempotencyStore,
  InteractionStore,
  RateLimiter,
} from "../src/index.js";

export interface RuntimePortsUnderTest {
  limiter: RateLimiter;
  budget: BudgetLedger;
  /** With a 60 second lease and 24 hour retention, both adapters' defaults. */
  idempotency: IdempotencyStore;
  handles: DomainHandles;
  outbox: AuditOutbox;
  /** The drain's reader over the outbox's rows. */
  drain: AuditOutboxDrain;
  effects: Required<Pick<EffectsPort, "stage" | "record" | "read">>;
  interactions: InteractionStore;
}

const T0 = Date.parse("2026-05-08T18:54:00.000Z");

/**
 * `setup(clock)` is called once, before the first test; every adapter it
 * builds reads `clock`, which the suite moves. Each test names its own
 * capability, principal and envelope ids, so tests share one store.
 */
export function runtimePortContract(
  name: string,
  setup: (clock: () => Date) => RuntimePortsUnderTest | Promise<RuntimePortsUnderTest>,
): void {
  describe(`${name}: the runtime ports`, () => {
    let offsetMs = 0;
    const clock = (): Date => new Date(T0 + offsetMs);
    const advance = (seconds: number): void => {
      offsetMs += seconds * 1000;
    };
    let built: Promise<RuntimePortsUnderTest> | undefined;
    const ports = (): Promise<RuntimePortsUnderTest> => (built ??= Promise.resolve(setup(clock)));
    let run = "";
    beforeEach(() => {
      offsetMs = 0;
      run = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join("");
    });
    /** A name unique to this test. */
    const unique = (label: string): string => `${label}_${run}`;

    describe("the rate limiter (CAP-17)", () => {
      it("admits up to the limit, then refuses and says when the oldest admit leaves the window", async () => {
        const { limiter } = await ports();
        const take = () => limiter.take({ capability: unique("cap"), principalSub: "usr_a", limit: "2/minute" });
        expect(await take()).toEqual({ allowed: true });
        advance(10);
        expect(await take()).toEqual({ allowed: true });
        advance(5);
        expect(await take()).toEqual({ allowed: false, retry_after_seconds: 45 });
        // A refused take admits nothing: the window frees once the first admit leaves it.
        advance(45);
        expect(await take()).toEqual({ allowed: true });
      });

      it("keeps a bucket per capability and per principal", async () => {
        const { limiter } = await ports();
        const cap = unique("cap");
        expect(await limiter.take({ capability: cap, principalSub: "usr_a", limit: "1/hour" })).toEqual({ allowed: true });
        expect((await limiter.take({ capability: cap, principalSub: "usr_a", limit: "1/hour" })).allowed).toBe(false);
        expect(await limiter.take({ capability: cap, principalSub: "usr_b", limit: "1/hour" })).toEqual({ allowed: true });
        expect(await limiter.take({ capability: unique("other"), principalSub: "usr_a", limit: "1/hour" })).toEqual({
          allowed: true,
        });
      });

      it("holds every tier, answering with the longest wait, at least one second", async () => {
        const { limiter } = await ports();
        const take = () => limiter.take({ capability: unique("cap"), principalSub: "usr_a", limit: "1/second,2/minute" });
        expect((await take()).allowed).toBe(true);
        expect(await take()).toEqual({ allowed: false, retry_after_seconds: 1 });
        advance(1);
        expect((await take()).allowed).toBe(true);
        advance(1);
        expect(await take()).toEqual({ allowed: false, retry_after_seconds: 58 });
      });

      it.each(["5/fortnight", "0/minute", "1/minute,2/minute", "1/second,1/minute,1/hour,1/day"])(
        "refuses %s, outside the grammar",
        async (limit) => {
          const { limiter } = await ports();
          await expect(limiter.take({ capability: unique("cap"), principalSub: "usr_a", limit })).rejects.toThrow();
        },
      );
    });

    describe("the budget ledger (CAP-18)", () => {
      const usd = (per_principal_per_day: number) => ({ currency: "USD", per_principal_per_day });

      it("has room until the day's recorded spend reaches the cap", async () => {
        const { budget } = await ports();
        const capability = unique("cap");
        const room = () => budget.hasRoom({ key: { capability }, principalSub: "usr_a", cap: usd(100) });
        expect(await room()).toBe(true);
        await budget.record({ capability, principalSub: "usr_a", spend: { currency: "USD", amount: 60 } });
        expect(await room()).toBe(true);
        await budget.record({ capability, principalSub: "usr_a", spend: { currency: "USD", amount: "40" } });
        expect(await room()).toBe(false);
      });

      it("sums every capability under the principal-wide key, and only its own under a capability's", async () => {
        const { budget } = await ports();
        const [one, two] = [unique("one"), unique("two")];
        await budget.record({ capability: one, principalSub: "usr_a", spend: { currency: "USD", amount: 50 } });
        await budget.record({ capability: two, principalSub: "usr_a", spend: { currency: "USD", amount: 50 } });
        expect(await budget.hasRoom({ key: { capability: one }, principalSub: "usr_a", cap: usd(100) })).toBe(true);
        expect(await budget.hasRoom({ key: { principal_wide: true }, principalSub: "usr_a", cap: usd(100) })).toBe(false);
      });

      it("counts neither another principal, another currency nor another UTC day", async () => {
        const { budget } = await ports();
        const capability = unique("cap");
        const principal = unique("usr");
        await budget.record({ capability, principalSub: principal, spend: { currency: "EUR", amount: 500 } });
        await budget.record({ capability, principalSub: unique("other"), spend: { currency: "USD", amount: 500 } });
        expect(await budget.hasRoom({ key: { capability }, principalSub: principal, cap: usd(100) })).toBe(true);
        await budget.record({ capability, principalSub: principal, spend: { currency: "USD", amount: 100 } });
        expect(await budget.hasRoom({ key: { capability }, principalSub: principal, cap: usd(100) })).toBe(false);
        // T0 is 18:54 UTC: the next UTC day starts inside six hours.
        advance(6 * 60 * 60);
        expect(await budget.hasRoom({ key: { capability }, principalSub: principal, cap: usd(100) })).toBe(true);
      });

      it("counts a fraction of a minor unit exactly, to six decimal places (DATA-12)", async () => {
        const { budget } = await ports();
        const capability = unique("cap");
        const room = () => budget.hasRoom({ key: { capability }, principalSub: "usr_a", cap: usd(1) });
        await budget.record({ capability, principalSub: "usr_a", spend: { currency: "USD", amount: 0.004 } });
        await budget.record({ capability, principalSub: "usr_a", spend: { currency: "USD", amount: "0.995999" } });
        expect(await room()).toBe(true);
        await budget.record({ capability, principalSub: "usr_a", spend: { currency: "USD", amount: "0.000001" } });
        expect(await room()).toBe(false);
      });

      it("holds one owner bucket apart from another of the same principal, and sums them without a bucket (CAP-17)", async () => {
        const { budget } = await ports();
        const capability = unique("cap");
        const principal = unique("svc");
        await budget.record({ capability, principalSub: principal, bucket: `${principal}|usr_a`, spend: { currency: "USD", amount: 100 } });
        expect(await budget.hasRoom({ key: { capability, bucket: `${principal}|usr_a` }, principalSub: principal, cap: usd(100) })).toBe(false);
        expect(await budget.hasRoom({ key: { capability, bucket: `${principal}|usr_b` }, principalSub: principal, cap: usd(100) })).toBe(true);
        expect(await budget.hasRoom({ key: { principal_wide: true }, principalSub: principal, cap: usd(100) })).toBe(false);
      });

      it("counts a number finer than six decimal places as one whole micro-unit (CAP-18, DATA-12)", async () => {
        const { budget } = await ports();
        const capability = unique("cap");
        const principal = unique("svc");
        await budget.record({ capability, principalSub: principal, spend: { currency: "USD", amount: 1e-7 } });
        await budget.record({ capability, principalSub: principal, spend: { currency: "USD", amount: "0.999998" } });
        expect(await budget.hasRoom({ key: { capability }, principalSub: principal, cap: usd(1) })).toBe(true);
        await budget.record({ capability, principalSub: principal, spend: { currency: "USD", amount: "0.000001" } });
        expect(await budget.hasRoom({ key: { capability }, principalSub: principal, cap: usd(1) })).toBe(false);
      });

      it.each<[string, number | string]>([
        ["a negative number", -1],
        ["a padded string", "007"],
        ["seven decimal places", "1.0000001"],
      ])("refuses %s as an amount (DATA-12)", async (_label, amount) => {
        const { budget } = await ports();
        await expect(
          budget.record({ capability: unique("cap"), principalSub: "usr_a", spend: { currency: "USD", amount } }),
        ).rejects.toThrow();
      });
    });

    describe("the idempotency store (API-13)", () => {
      const tokenOf = (claim: IdempotencyClaim): string => {
        expect(claim.status).toBe("claimed");
        return claim.status === "claimed" ? claim.claim_token : "";
      };

      it("claims a new key, then reports it in flight with the first intent", async () => {
        const { idempotency } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
        expect(await idempotency.claim({ ...args, intent_hash: "h-2" })).toEqual({ status: "in_flight", intent_hash: "h-1" });
        // The key is per capability and principal.
        tokenOf(await idempotency.claim({ ...args, principalSub: "usr_b", intent_hash: "h-1" }));
      });

      it("replays a completed response with its unobserved mark, and without one when none was given", async () => {
        const { idempotency } = await ports();
        const marked = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const token = tokenOf(await idempotency.claim({ ...marked, intent_hash: "h-1" }));
        const unobserved = { provider: "stripe", idempotency_key: "msg_07:move:1" };
        await idempotency.complete({ ...marked, claim_token: token, output: { firm: { id: "frm_01" } }, unobserved });
        expect(await idempotency.claim({ ...marked, intent_hash: "h-1" })).toEqual({
          status: "completed",
          intent_hash: "h-1",
          output: { firm: { id: "frm_01" } },
          unobserved,
        });

        const plain = { ...marked, key: "k-2" };
        const second = tokenOf(await idempotency.claim({ ...plain, intent_hash: "h-2" }));
        await idempotency.complete({ ...plain, claim_token: second, output: { ok: true } });
        expect(await idempotency.claim({ ...plain, intent_hash: "h-2" })).toEqual({
          status: "completed",
          intent_hash: "h-2",
          output: { ok: true },
        });
      });

      it("refuses complete and release without the claim's token, and never releases a completed response", async () => {
        const { idempotency } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const token = tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
        await expect(idempotency.complete({ ...args, claim_token: "not-the-token", output: 1 })).rejects.toThrow();
        await expect(idempotency.release({ ...args, claim_token: "not-the-token" })).rejects.toThrow();
        await idempotency.release({ ...args, claim_token: token });
        // Released: the key is free again.
        const again = tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
        await idempotency.complete({ ...args, claim_token: again, output: 1 });
        await expect(idempotency.release({ ...args, claim_token: again })).rejects.toThrow();
        await expect(idempotency.complete({ ...args, claim_token: again, output: 2 })).rejects.toThrow();
        expect(await idempotency.claim({ ...args, intent_hash: "h-1" })).toMatchObject({ status: "completed", output: 1 });
      });

      it("lets a duplicate take over a lapsed lease and fences the first holder out", async () => {
        const { idempotency } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const first = tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
        advance(59);
        expect((await idempotency.claim({ ...args, intent_hash: "h-1" })).status).toBe("in_flight");
        advance(1);
        const second = tokenOf(await idempotency.claim({ ...args, intent_hash: "h-2" }));
        expect(second).not.toBe(first);
        await expect(idempotency.complete({ ...args, claim_token: first, output: 1 })).rejects.toThrow();
        await idempotency.complete({ ...args, claim_token: second, output: 2 });
        expect(await idempotency.claim({ ...args, intent_hash: "h-2" })).toMatchObject({ status: "completed", output: 2 });
      });

      it("replays a completed response for the retention window and claims afresh after it", async () => {
        const { idempotency } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const token = tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
        await idempotency.complete({ ...args, claim_token: token, output: 1 });
        advance(24 * 60 * 60 - 1);
        expect((await idempotency.claim({ ...args, intent_hash: "h-1" })).status).toBe("completed");
        advance(1);
        tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
      });

      it("completes on a unit with the unit: a rollback leaves the claim in flight, a commit completes it", async () => {
        const { idempotency, handles } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const token = tokenOf(await idempotency.claim({ ...args, intent_hash: "h-1" }));
        const lost = await handles.begin({ domain: "crm", read_only: false });
        await idempotency.complete({ ...args, claim_token: token, output: 1, unit: lost });
        await lost.rollback();
        expect(await idempotency.claim({ ...args, intent_hash: "h-1" })).toEqual({ status: "in_flight", intent_hash: "h-1" });

        const kept = await handles.begin({ domain: "crm", read_only: false });
        await idempotency.complete({ ...args, claim_token: token, output: 2, unit: kept });
        await kept.commit();
        expect(await idempotency.claim({ ...args, intent_hash: "h-1" })).toMatchObject({ status: "completed", output: 2 });
      });
    });

    describe("the audit outbox on a unit of work (AUD-10)", () => {
      const envelope = (id: string): AuditEnvelope => ({
        id,
        ts: clock().toISOString(),
        app: "crm",
        build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
        action: "crm.create_firm",
        result: "success",
        surface: "rest",
        principal: { sub: "usr_a", type: "user", jti: "tok_01" },
        acting_for: { sub: "usr_a", type: "user" },
        resource: { type: "crm.firm" },
        request: { id: "req_01", correlation_id: "cor_01" },
      });
      /** The pending rows among `ids`, in the drain's order. */
      const pendingOf = async (drain: AuditOutboxDrain, ids: readonly string[]): Promise<string[]> =>
        (await drain.pending(10_000)).map((row) => row.id).filter((id) => ids.includes(id));

      it("queues a row staged on a unit only when the unit commits", async () => {
        const { handles, outbox, drain } = await ports();
        const [kept, lost, alone] = [unique("aud_kept"), unique("aud_lost"), unique("aud_alone")];
        const commitUnit = await handles.begin({ domain: "crm", read_only: false });
        const rollbackUnit = await handles.begin({ domain: "crm", read_only: false });
        const keptRow = envelope(kept);
        await outbox.stage({ envelope: keptRow, unit: commitUnit });
        await outbox.stage({ envelope: envelope(lost), unit: rollbackUnit });
        await outbox.stage({ envelope: envelope(alone) });
        const ids = [kept, lost, alone];
        expect(await pendingOf(drain, ids)).toEqual([alone]);
        await rollbackUnit.rollback();
        advance(1);
        await commitUnit.commit();
        expect(await pendingOf(drain, ids)).toEqual([alone, kept]);
        const row = (await drain.pending(10_000)).find((staged) => staged.id === kept);
        expect(row?.envelope).toEqual(keptRow);
      });

      it("serves pending oldest first and drops a delivered or quarantined row, counting the quarantine", async () => {
        const { outbox, drain } = await ports();
        const ids = [unique("aud_a"), unique("aud_b"), unique("aud_c")];
        for (const id of ids) {
          await outbox.stage({ envelope: envelope(id) });
          advance(1);
        }
        expect(await pendingOf(drain, ids)).toEqual(ids);
        const before = (await drain.quarantineBacklog()).count;
        await drain.markDelivered(ids[0] ?? "");
        await drain.markQuarantined(ids[1] ?? "", 422);
        expect(await pendingOf(drain, ids)).toEqual([ids[2]]);
        expect((await drain.quarantineBacklog()).count).toBe(before + 1);
      });

      it("refuses an envelope id already staged (AUD-01)", async () => {
        const { outbox } = await ports();
        const id = unique("aud_dup");
        await outbox.stage({ envelope: envelope(id) });
        await expect(outbox.stage({ envelope: envelope(id) })).rejects.toThrow();
      });

      it("refuses a row or a completion on a unit that has ended (DATA-14)", async () => {
        const { handles, outbox, idempotency, drain } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const claim = await idempotency.claim({ ...args, intent_hash: "h-1" });
        const token = claim.status === "claimed" ? claim.claim_token : "";
        const unit = await handles.begin({ domain: "crm", read_only: false });
        await unit.rollback();
        const id = unique("aud_ended");
        await expect(outbox.stage({ envelope: envelope(id), unit })).rejects.toThrow();
        await expect(idempotency.complete({ ...args, claim_token: token, output: 1, unit })).rejects.toThrow();
        expect(await pendingOf(drain, [id])).toEqual([]);
        expect(await idempotency.claim({ ...args, intent_hash: "h-1" })).toEqual({ status: "in_flight", intent_hash: "h-1" });
      });

      it("hands each unit its own object handle and states a read unit read-only (CAP-20, DATA-05)", async () => {
        const { handles } = await ports();
        const one = await handles.begin({ domain: "crm", read_only: true });
        const two = await handles.begin({ domain: "crm", read_only: false });
        expect(typeof one.handle).toBe("object");
        expect(one.handle).not.toBe(two.handle);
        expect([one.read_only, two.read_only, one.domain]).toEqual([true, false, "crm"]);
        await one.commit();
        await two.rollback();
      });
    });

    describe("text jsonb refuses", () => {
      // U+0000 and a lone surrogate become U+FFFD; a real pair stays.
      const given = { "ke\u0000y": ["a\u0000b", { half: "\ud83d", pair: "\ud83d\ude00" }] };
      const kept = { "ke\ufffdy": ["a\ufffdb", { half: "\ufffd", pair: "\ud83d\ude00" }] };

      it("is replaced in a stored response", async () => {
        const { idempotency } = await ports();
        const args = { capability: unique("cap"), principalSub: "usr_a", key: "k-1" };
        const claimed = await idempotency.claim({ ...args, intent_hash: "h-1" });
        if (claimed.status !== "claimed") throw new Error("not claimed");
        await idempotency.complete({ ...args, claim_token: claimed.claim_token, output: given });
        expect(await idempotency.claim({ ...args, intent_hash: "h-1" })).toMatchObject({ status: "completed", output: kept });
      });

      it("is replaced in an effect's payload, result and refusal", async () => {
        const { effects } = await ports();
        const sent = { provider: "crm", target: "t", idempotency_key: unique("sent"), payload: given };
        const failed = { provider: "crm", target: "t", idempotency_key: unique("failed") };
        await effects.stage({ effect: sent });
        await effects.record({ effect: sent, outcome: "sent", result: given });
        await effects.stage({ effect: failed });
        await effects.record({ effect: failed, outcome: "failed", refusal: { code: "vendor_refused", detail: "no\u0000" } });
        expect(await effects.read(sent)).toMatchObject({ payload: kept, result: kept });
        expect(await effects.read(failed)).toMatchObject({ refusal: { detail: "no\ufffd" } });
      });

      it("is replaced in an interaction's spec and answer", async () => {
        const { interactions, handles } = await ports();
        const unit = await handles.begin({ domain: "crm", read_only: false });
        const record = await issueInteraction({
          store: interactions, unit, subject: "usr_a", context_id: unique("cnv"), catalog: BASE_CATALOG, interaction: askChoice,
          input: { question: "Which message?", options: ["msg_1", "msg_2"], multiple: false },
          records: new Map([["msg_1", "Q3 \ud83d"], ["msg_2", "Payroll"]]), now: clock(),
        });
        await interactions.answer(unit, { id: record.id, subject: "usr_a", now: clock(), answer: given as never });
        const stored = await interactions.get(unit, record.id);
        await unit.commit();
        expect(JSON.stringify(stored?.spec)).toContain("Q3 \ufffd");
        expect(stored?.answer).toEqual(kept);
      });
    });
  });
}
