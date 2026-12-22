/**
 * `DATA-14`: the after-commit dispatch port. A handler stages a durable intent
 * atomic with the business write; the pipeline makes the external call once,
 * outside the transaction, and records the outcome. Pinned: the call follows
 * the commit; a failed call never rolls back the write (unknown outcomes are
 * `indeterminate` with `AUD-08`'s ref); rollback dispatches nothing; a
 * `dispatch` with no port or unit is a loud `InternalError`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DomainError,
  EFFECT_RESULT_TAG,
  Indeterminate,
  Registry,
  createInvoker,
  createReconciliationDrain,
  wrapExternal,
} from "../src/index.js";
import type {
  CapabilityRuntimePorts,
  EffectContext,
  EffectIntent,
  EffectOutcome,
  EffectResult,
  EffectResults,
  EffectsPort,
  ExternalEffect,
  InvocationContext,
  UnitOfWork,
} from "../src/index.js";
import { captureLogger, createMemoryEffects } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

/** The one effect every case stages. Identifiers only, no body (`SEC-05`). */
const EFFECT: ExternalEffect = {
  provider: "stripe",
  target: "pi_0099",
  idempotency_key: "firm_frm_01",
};

interface EffectsCall {
  op: "stage" | "send" | "record";
  effect: ExternalEffect;
  outcome?: EffectOutcome;
  atomic?: boolean;
  /** What `record` was handed, when the call produced business data. */
  result?: EffectResult;
  /** Whether `result` was a key at all: `DATA-14` turns on absent-versus-empty. */
  carriedResult?: boolean;
}

/** An `EffectsPort` that records every call and optionally faults `send`. */
function recordingEffects(
  overrides: { send?: (effect: ExternalEffect) => Promise<EffectResult | void> } = {},
): { port: EffectsPort; calls: EffectsCall[] } {
  const calls: EffectsCall[] = [];
  const port: EffectsPort = {
    stage: async ({ effect, unit }: { effect: ExternalEffect; unit?: UnitOfWork }) => {
      calls.push({ op: "stage", effect, atomic: unit !== undefined });
    },
    send: async (effect: ExternalEffect) => {
      calls.push({ op: "send", effect });
      if (overrides.send !== undefined) return await overrides.send(effect);
      return undefined;
    },
    record: async (args: {
      effect: ExternalEffect;
      outcome: EffectOutcome;
      result?: EffectResult;
    }) => {
      calls.push({
        op: "record",
        effect: args.effect,
        outcome: args.outcome,
        carriedResult: "result" in args,
        ...(args.result === undefined ? {} : { result: args.result }),
      });
    },
  };
  return { port, calls };
}

/** Stands for anything a credential carries: it must reach no line. */
const CANARY = "canary-7c1e-credential";

const stages = (ctx: InvocationContext) => ctx.dispatch(EFFECT);

describe("the after-commit dispatch port (DATA-14)", () => {
  it("stages in the unit, dispatches after commit, records sent, and returns the output", async () => {
    const { port, calls } = recordingEffects();
    const { ports, rec } = testPorts({ effects: port });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    const out = await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    // Stage (inside the unit), send and record (after the commit), in order.
    expect(calls.map((c) => c.op)).toEqual(["stage", "send", "record"]);
    expect(calls[0]).toMatchObject({ op: "stage", atomic: true });
    expect(calls[1]).toMatchObject({ op: "send", effect: EFFECT });
    expect(calls[2]).toMatchObject({ op: "record", outcome: "sent" });
    expect(rec.units[0]?.ended).toBe("commit");
  });

  it("hands send the invoking request's correlation id", async () => {
    let seen: string | undefined;
    const { ports } = testPorts({
      effects: {
        ...recordingEffects().port,
        send: async (_effect, ctx) => {
          seen = ctx.correlation_id;
        },
      },
    });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(seen).toBe(meta.correlation_id);
  });

  it("leaves the committed write in place when send throws after commit", async () => {
    const { port, calls } = recordingEffects({
      send: async () => {
        throw new Error("provider timed out after the request went out");
      },
    });
    const { ports, rec } = testPorts({ effects: port });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/provider timed out/);

    expect(rec.units[0]?.ended).toBe("commit");
    // An ordinary failure is `failed`, with no invented `external` ref.
    expect(calls.find((c) => c.op === "record")).toMatchObject({ outcome: "failed" });
    expect(rec.rows.at(-1)).toMatchObject({ result: "error" });
    expect(rec.rows.at(-1)?.external).toBeUndefined();
  });

  it("files an indeterminate outcome with AUD-08's external ref when send throws one", async () => {
    const { port, calls } = recordingEffects({
      send: async (effect) => {
        const { Indeterminate } = await import("../src/errors.js");
        throw new Indeterminate({
          provider: effect.provider,
          idempotency_key: effect.idempotency_key,
        });
      },
    });
    const { ports, rec } = testPorts({ effects: port });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/returned no outcome/);

    expect(rec.units[0]?.ended).toBe("commit");
    expect(calls.find((c) => c.op === "record")).toMatchObject({ outcome: "indeterminate" });
    expect(rec.rows.at(-1)).toMatchObject({ result: "indeterminate", error_code: "indeterminate" });
    expect(rec.rows.at(-1)?.external).toEqual({
      provider: EFFECT.provider,
      idempotency_key: EFFECT.idempotency_key,
    });
  });

  it("discards staged intents and dispatches nothing when the handler throws", async () => {
    const { port, calls } = recordingEffects();
    const { ports, rec } = testPorts({ effects: port });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        throw new Error("the domain said no");
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/the domain said no/);

    expect(calls.map((c) => c.op)).toEqual(["stage"]);
    expect(calls.some((c) => c.op === "send")).toBe(false);
    expect(rec.units[0]?.ended).toBe("rollback");
  });

  it("refuses dispatch loudly when no effects port is configured", async () => {
    // No `effects` port: must never be a silent no-op.
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: CANARY }, testContext(), meta),
    ).rejects.toThrow(/no effects port or no unit/);

    log.expectEvent("dispatch_without_effects_port");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.units[0]?.ended).toBe("rollback");
  });

  it("refuses dispatch loudly when there is no unit to commit the intent with", async () => {
    const { port } = recordingEffects();
    const log = captureLogger();
    const { ports } = testPorts({ effects: port, logger: log });
    // A read opens no writing unit, so there is nowhere to commit an intent.
    const cap = define({
      side_effects: ["read"],
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await expect(
      createInvoker(ports)(cap, { name: CANARY }, testContext(), meta),
    ).rejects.toThrow(/no effects port or no unit/);

    log.expectEvent("dispatch_without_effects_port");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("logs effect_outcome_record_failed when recording the outcome fails", async () => {
    const { port } = recordingEffects();
    const log = captureLogger();
    const { ports } = testPorts({
      effects: {
        ...port,
        record: async () => {
          throw new Error(`record down ${CANARY}`);
        },
      },
      logger: log,
    });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: CANARY }, testContext(), meta);

    log.expectEvent("effect_outcome_record_failed", { provider: "stripe", outcome: "sent" });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("requires a stable idempotency key on the effect type", () => {
    const keyed: ExternalEffect = {
      provider: "stripe",
      target: "pi_0099",
      idempotency_key: "firm_frm_01",
    };
    expect(keyed.idempotency_key).toBe("firm_frm_01");

    // @ts-expect-error - DATA-14: an effect with no stable key is not an effect.
    const missing: ExternalEffect = { provider: "stripe", target: "pi_0099" };
    void missing;
  });
});

/**
 * `DATA-14`, the result half: when the call's output is business data (e.g. a
 * drafted text). A result must never ride an outcome nobody observed.
 */
describe("the dispatched result (DATA-14)", () => {
  const DRAFTS: EffectResult = {
    a: "Tuesday works",
    b: "Tuesday suits",
  };

  it("carries what send produced to record, on the sent path", async () => {
    const { port, calls } = recordingEffects({ send: async () => DRAFTS });
    const { ports } = testPorts({ effects: port });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(calls.find((c) => c.op === "record")).toMatchObject({
      outcome: "sent",
      result: DRAFTS,
    });
  });

  // A mail send returns nothing, and an unobserved call's payload is a guess that must not be stored as
  // domain data: in each, `record` gets no `result` key at all, not an empty one.
  it.each([
    ["the call is fire-and-forget", undefined, "sent", undefined],
    [
      "the call failed",
      async () => {
        throw new Error("provider refused");
      },
      "failed",
      /provider refused/,
    ],
    [
      "the outcome is indeterminate",
      async () => {
        const { Indeterminate } = await import("../src/errors.js");
        throw new Indeterminate({ provider: EFFECT.provider, idempotency_key: EFFECT.idempotency_key });
      },
      "indeterminate",
      /./,
    ],
  ] as const)("passes no result at all when %s", async (_name, send, outcome, refusal) => {
    const { port, calls } = recordingEffects(send === undefined ? {} : { send });
    const { ports } = testPorts({ effects: port });
    const cap = define({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await stages(ctx);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    });

    const run = createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    if (refusal === undefined) await run;
    else await expect(run).rejects.toThrow(refusal);

    const recorded = calls.find((c) => c.op === "record");
    expect(recorded).toMatchObject({ outcome });
    expect(recorded?.carriedResult).toBe(false);
  });
});

/**
 * `CAP-35`: a capability declaring `respond` returns an awaited effect's
 * result to its caller after commit. Each fault runs as a first call and as a
 * same-key retry. Across all of them: the vendor is called at most once per
 * key, the handler runs once, no success answers without the result, and the
 * result reaches no audit row or log line (`SEC-05`).
 */
describe("an awaited effect's result (CAP-35)", () => {
  const MAIL: ExternalEffect = {
    provider: "mailer",
    target: "msg_to_frm_01",
    idempotency_key: "firm_frm_01_welcome",
    payload: { template: "welcome", firm_name: "Northwind" },
  };
  /** The vendor's answer; it stands for content that must reach the caller and no row or line. */
  const MESSAGE_ID = "msg-canary-5b2e";
  const keyed = { ...meta, idempotency_key: "idem_welcome_01" };
  /** `wrapExternal`'s form (`SEC-08a`), written out so the test does not borrow the code's wrapper. */
  const wrapped = (text: string) => `<effect_result source="external" provider="mailer">\n${text}\n</effect_result>`;
  const FIRM = { id: "frm_01", name: "Northwind" };
  const OUTPUT = z.object({
    firm: z.object({ id: z.string(), name: z.string() }),
    message_id: z.string().optional(),
    template: z.string().optional(),
  });
  /** The refusal the capability declares (`CAP-21`), which a sender may end a not-sent effect with. */
  const REFUSAL = { code: "invalid_input", status: 422, when: "the mail provider rejects the firm's address" };

  type Respond = (output: z.infer<typeof OUTPUT>, results: EffectResults) => unknown;
  /** The capability wraps what it returns of the vendor's result (`SEC-08a`). */
  const answerWithId: Respond = (output, results) => {
    const mail = results["mailer"] as { result: { message_id: string }; payload?: { template: string } } | undefined;
    return {
      ...output,
      ...(mail === undefined
        ? {}
        : {
            message_id: wrapExternal(EFFECT_RESULT_TAG, mail.result.message_id, { vocabulary: [EFFECT_RESULT_TAG], attrs: { provider: "mailer" } }),
            ...(mail.payload === undefined ? {} : { template: mail.payload.template }),
          }),
    };
  };

  function setup(
    options: {
      send?: (effect: ExternalEffect, ctx: EffectContext) => Promise<EffectResult | void>;
      reconcile?: EffectsPort["reconcile"];
      respond?: Respond;
      ports?: (ports: CapabilityRuntimePorts) => void;
    } = {},
  ) {
    const effects = createMemoryEffects({
      send: options.send ?? (async () => ({ message_id: MESSAGE_ID })),
      ...(options.reconcile === undefined ? {} : { reconcile: options.reconcile }),
    });
    const logger = captureLogger();
    const { ports, rec } = testPorts({ effects, logger });
    options.ports?.(ports);
    let handlerRuns = 0;
    const capOf = (respond: Respond) =>
      new Registry().define(
        descriptor({
          output: OUTPUT,
          failure_states: [REFUSAL],
          effect_results: { mailer: z.object({ message_id: z.string() }) },
          respond: respond as never,
          handler: async (_input: unknown, ctx: InvocationContext) => {
            handlerRuns += 1;
            await ctx.dispatch(MAIL);
            return { firm: FIRM };
          },
        }),
      );
    const cap = capOf(options.respond ?? answerWithId);
    const call = (target = cap) => createInvoker(ports)(target, { name: "Northwind" }, testContext(), keyed);
    const leaked = () => JSON.stringify(rec.rows).includes(MESSAGE_ID) || JSON.stringify(logger.lines).includes(MESSAGE_ID);
    return { effects, logger, ports, rec, call, cap, capOf, runs: () => handlerRuns, leaked, after: (seconds: number) => new Date(ports.now().getTime() + seconds * 1000) };
  }

  const answered = { firm: FIRM, message_id: wrapped(MESSAGE_ID), template: "welcome" };

  it("answers what respond built on the first call and on a same-key retry, sending once", async () => {
    const { effects, rec, call, runs, leaked } = setup();

    expect(await call()).toEqual(answered);
    expect(await call()).toEqual(answered);

    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
    expect(rec.rows.map((row) => row.result)).toEqual(["success", "success"]);
    expect(leaked()).toBe(false);
  });

  // Catches: the pipeline wrapping the result before respond reads it, so respond's own checks and wrapping see markup.
  it("hands respond the raw validated result and the staged payload, first call and replay alike", async () => {
    const seen: unknown[] = [];
    const { call } = setup({
      respond: (output, results) => {
        seen.push(results["mailer"]);
        return output;
      },
    });

    await call();
    await call();

    const expected = { result: { message_id: MESSAGE_ID }, payload: { template: "welcome", firm_name: "Northwind" } };
    expect(seen).toEqual([expected, expected]);
  });

  // Catches: a handler's change to its payload object after dispatch reaching the send and the row.
  it("stages a copy of the payload, so a later change by the handler reaches neither the send nor respond", async () => {
    const effects = createMemoryEffects({ send: async () => ({ message_id: MESSAGE_ID }) });
    const { ports } = testPorts({ effects });
    const cap = new Registry().define(
      descriptor({
        output: OUTPUT,
        effect_results: { mailer: z.object({ message_id: z.string() }) },
        respond: answerWithId as never,
        handler: async (_input: unknown, ctx: InvocationContext) => {
          const payload = { template: "welcome" };
          await ctx.dispatch({ ...MAIL, payload });
          payload.template = "changed";
          return { firm: FIRM };
        },
      }),
    );

    expect(await createInvoker(ports)(cap, { name: "Northwind" }, testContext(), keyed)).toMatchObject({ template: "welcome" });
    expect(effects.sent[0]?.payload).toEqual({ template: "welcome" });
  });

  it("refuses a payload that is no plain JSON object, and rolls the write back", async () => {
    const effects = createMemoryEffects();
    const { ports, rec } = testPorts({ effects });
    const cap = new Registry().define(
      descriptor({
        output: OUTPUT,
        effect_results: { mailer: z.object({ message_id: z.string() }) },
        respond: answerWithId as never,
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch({ ...MAIL, payload: [1, 2] as never });
          return { firm: FIRM };
        },
      }),
    );

    await expect(createInvoker(ports)(cap, { name: "Northwind" }, testContext(), keyed)).rejects.toThrow(/plain JSON object/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(effects.sent).toEqual([]);
  });

  // Catches: a sender with no way to tell whom it sends for, or a row that keeps the token's email.
  it("gives the sender the acting principal and the effect's key, and keeps sub and type alone on the intent row", async () => {
    const contexts: EffectContext[] = [];
    const keys: string[] = [];
    const { effects, call } = setup({
      send: async (effect, ctx) => {
        contexts.push(ctx);
        keys.push(effect.idempotency_key);
        return { message_id: MESSAGE_ID };
      },
    });

    await call();

    expect(contexts[0]?.principal).toEqual({ sub: "usr_alice", type: "user", email: "alice@acme.com" });
    expect(keys).toEqual([MAIL.idempotency_key]);
    expect(await effects.read!(MAIL)).toMatchObject({ actor: { sub: "usr_alice", type: "user" } });
    expect(JSON.stringify(await effects.read!(MAIL))).not.toContain("alice@acme.com");
    expect(JSON.stringify(await effects.read!(MAIL))).not.toContain("tok_real_01");
  });

  // Catches: the stored pre-effect output replayed as success when the send never ran.
  it("answers no success when the run stopped after commit and before the send, first call or retry", async () => {
    const { effects, call, runs, leaked } = setup({
      ports: (ports) => {
        const handles = ports.handles!;
        ports.handles = {
          begin: async (args) => {
            const unit = await handles.begin(args);
            const commit = unit.commit.bind(unit);
            // The commit lands, then the process stops before 7b.
            (unit as { commit: () => Promise<void> }).commit = async () => {
              await commit();
              throw new Error("process stopped after commit");
            };
            return unit;
          },
        };
      },
    });

    await expect(call()).rejects.toThrow(/process stopped after commit/);
    const retry: unknown = await call().catch((err: unknown) => err);
    expect(retry).toBeInstanceOf(Indeterminate);
    expect(retry).toMatchObject({ status: 504, provider: "mailer", idempotency_key: MAIL.idempotency_key });

    expect(effects.sent).toEqual([]);
    expect(runs()).toBe(1);
    expect(leaked()).toBe(false);
  });

  // Catches: a retry answering success without the result, from an intent with no recorded outcome.
  it("answers the in-hand result when its record fails, and indeterminate on the retry, which never sends", async () => {
    const { effects, call, runs, leaked } = setup({
      ports: (ports) => {
        ports.effects = {
          ...ports.effects!,
          record: async () => {
            throw new Error("intent table down");
          },
        };
      },
    });

    expect(await call()).toEqual(answered);
    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate", provider: "mailer" });

    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
    expect(leaked()).toBe(false);
  });

  it("answers indeterminate when the send's outcome is unknown, first call and retry", async () => {
    const { effects, call, runs } = setup({
      send: async (effect) => {
        throw new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key });
      },
    });

    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate" });
    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate", provider: "mailer" });

    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
  });

  // Catches: an indeterminate intent of a waiting caller that no drain ever asks, so its replay is 504 for good.
  it("answers a same-key retry once the reconciliation drain records the provider's sent answer, and 504 until then", async () => {
    let answer: Awaited<ReturnType<NonNullable<EffectsPort["reconcile"]>>> = "unknown";
    const { effects, logger, call, runs, leaked, after } = setup({
      send: async (effect) => {
        throw new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key });
      },
      reconcile: async () => answer,
    });
    const drain = createReconciliationDrain({ effects, logger, now: () => after(0) });

    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate" });
    expect(await drain({ correlation_id: "corr_drain_01" })).toMatchObject({ claimed: 1, unknown: 1 });
    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate" });

    answer = { outcome: "sent", result: { message_id: MESSAGE_ID } };
    // The next ask is an hour on.
    const later = createReconciliationDrain({ effects, logger, now: () => after(3601) });
    expect(await later({ correlation_id: "corr_drain_02" })).toMatchObject({ claimed: 1, sent: 1 });

    expect(await call()).toEqual(answered);
    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
    expect(leaked()).toBe(false);
  });

  it("ends a kept intent the provider cannot answer past its window, and the retry stays indeterminate", async () => {
    const { effects, logger, call, after } = setup({
      send: async (effect) => {
        throw new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key });
      },
      reconcile: async () => "unknown",
    });
    await expect(call()).rejects.toMatchObject({ status: 504 });

    // A store that fails leaves the intent kept, and its log line names the error without its message (`OBS-09`).
    const down = async (): Promise<never> => Promise.reject(Object.assign(new Error("Failed query: canary-row"), { code: "40001" }));
    const failing = createReconciliationDrain({ effects: { ...effects, record: down }, logger, now: () => after(25 * 3600) });
    expect(await failing({ correlation_id: "corr_drain_down" })).toMatchObject({ claimed: 1, unrecorded: 1 });
    logger.expectEvent("effect_outcome_record_failed", { outcome: "indeterminate", error_name: "Error", error_code: "40001" });
    expect(JSON.stringify(logger.lines)).not.toContain("canary-row");

    const past = createReconciliationDrain({ effects, logger, now: () => after(27 * 3600) });
    expect(await past({ correlation_id: "corr_drain_03" })).toMatchObject({ claimed: 1, unresolved: 1 });
    logger.expectEvent("effect_reconcile_unresolved", { provider: "mailer" });
    expect(effects.kept.size).toBe(0);
    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate" });
    expect(effects.sent).toEqual([MAIL]);
  });

  // Catches: the stored output replayed as success after the vendor refused the call, the vendor's text reaching the caller, or the cause logged nowhere.
  it("answers 502 on the first call and the retry of a send that failed undeclared, logging the cause once", async () => {
    const { effects, rec, call, runs, logger } = setup({
      send: async () => {
        throw new Error("provider refused the message for alice@acme.com");
      },
    });

    await expect(call()).rejects.toMatchObject({ status: 502, code: "bad_gateway_upstream" });
    await expect(call()).rejects.toMatchObject({ status: 502, code: "bad_gateway_upstream" });

    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
    expect(rec.units[0]?.ended).toBe("commit");
    expect(JSON.stringify(rec.rows)).not.toContain("provider refused");
    expect(logger.events("effect_send_failed")).toHaveLength(1);
    logger.expectEvent("effect_send_failed", { provider: "mailer", error_name: "Error" });
    expect(logger.events("effect_send_failed")[0]?.fields).toMatchObject({ capability: expect.any(String), correlation_id: expect.any(String), error_message: expect.stringContaining("provider refused") });
  });

  it("answers 502 for a sender's refusal the capability does not declare", async () => {
    const { call } = setup({
      send: async () => {
        throw new DomainError({ code: "crm.mailbox_full", status: 409, detail: "The mailbox is full." });
      },
    });

    await expect(call()).rejects.toMatchObject({ status: 502, code: "bad_gateway_upstream" });
    await expect(call()).rejects.toMatchObject({ status: 502, code: "bad_gateway_upstream" });
  });

  // Catches: a sender's declared refusal answered as 502, or replayed as success, or lost on the retry.
  it("answers a sender's declared refusal with its status on the first call and the retry, keeping the handler's write", async () => {
    const { effects, rec, call, runs, leaked, logger } = setup({
      send: async () => {
        throw new DomainError({ code: "invalid_input", detail: "The firm's address was rejected.", cause: new Error(`vendor said ${MESSAGE_ID}`) });
      },
    });
    const refusal = { status: 422, code: "invalid_input", detail: "The firm's address was rejected." };

    await expect(call()).rejects.toMatchObject(refusal);
    await expect(call()).rejects.toMatchObject(refusal);
    // A declared refusal is the caller's answer, not a failure to explain.
    expect(logger.events("effect_send_failed")).toEqual([]);

    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
    expect(rec.units[0]?.ended).toBe("commit");
    expect(effects.outcomes).toEqual([{ effect: MAIL, outcome: "failed", refusal: { code: "invalid_input", detail: "The firm's address was rejected." } }]);
    expect(leaked()).toBe(false);
  });

  it.each([
    [
      "respond throws",
      { respond: (() => {
        throw new Error(`respond broke on ${MESSAGE_ID}`);
      }) as Respond },
      "respond_threw",
    ],
    ["respond's answer fails the output schema", { respond: (() => ({ firm: FIRM, message_id: 7 })) as Respond }, "output_invalid"],
    ["the result fails its provider's schema", { send: async () => ({ message_id: 42 }) }, "result_invalid"],
  ] as const)("answers indeterminate, never 500, when %s after the send, and a same-key retry never sends", async (_name, fault, reason) => {
    const { effects, logger, rec, call, runs, leaked } = setup(fault);

    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate", provider: "mailer", idempotency_key: MAIL.idempotency_key });
    await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate" });

    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
    logger.expectEvent("effect_response_failed", { provider: "mailer", reason });
    // The write's own row, then the failure's; the retry's failure row, and no replay success.
    expect(rec.rows.map((row) => row.result)).toEqual(["success", "indeterminate", "indeterminate"]);
    expect(leaked()).toBe(false);
  });

  it("answers a same-key retry once respond is fixed, from the recorded result, without sending", async () => {
    const broken: Respond = () => {
      throw new Error("respond broke");
    };
    const { effects, call, capOf, runs } = setup({ respond: broken });
    await expect(call()).rejects.toMatchObject({ status: 504 });

    expect(await call(capOf(answerWithId))).toEqual(answered);
    expect(effects.sent).toEqual([MAIL]);
    expect(runs()).toBe(1);
  });

  it("stores the effect's identifiers with the output for the replay, never its result or payload", async () => {
    const { rec, call } = setup();
    await call();
    const stored = JSON.stringify([...rec.held.values()].map((held) => held.output));
    expect(stored).toContain(MAIL.idempotency_key);
    expect(stored).not.toContain(MESSAGE_ID);
    expect(stored).not.toContain("firm_name");
  });

  it("refuses a second effect of a provider respond reads, and rolls the write back", async () => {
    const { effects, rec, ports } = setup();
    const cap = new Registry().define(
      descriptor({
        output: OUTPUT,
        effect_results: { mailer: z.object({ message_id: z.string() }) },
        respond: answerWithId as never,
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch(MAIL);
          await ctx.dispatch({ ...MAIL, idempotency_key: "firm_frm_01_notice" });
          return { firm: FIRM };
        },
      }),
    );

    await expect(createInvoker(ports)(cap, { name: "Northwind" }, testContext(), keyed)).rejects.toThrow(/one result per provider/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(effects.sent).toEqual([]);
  });

  it.each([
    ["respond without effect_results", { respond: answerWithId }, /declared together/],
    ["effect_results without respond", { effect_results: { mailer: z.object({}) } }, /declared together/],
    ["no provider", { respond: answerWithId, effect_results: {} }, /at least one provider/],
    ["a provider with no schema", { respond: answerWithId, effect_results: { mailer: "message_id" } }, /Zod schema/],
    ["a read", { respond: answerWithId, effect_results: { mailer: z.object({}) }, side_effects: ["read"] }, /writes nothing/],
  ] as const)("refuses to register %s", (_name, fields, refusal) => {
    expect(() => new Registry().define(descriptor({ output: OUTPUT, ...(fields as object) }))).toThrow(refusal);
  });

  // Catches: a replay with no way to read the intent answering success from the stored output.
  it("refuses a same-key replay loudly when the effects port cannot read, and never sends", async () => {
    const { effects, logger, ports, call, leaked } = setup();
    await call();
    const { read: _read, ...unreadable } = effects;
    ports.effects = unreadable;

    await expect(call()).rejects.toMatchObject({ status: 500, code: "internal_error" });
    logger.expectEvent("respond_declared_without_effects_read");
    expect(leaked()).toBe(false);
    expect(effects.sent).toEqual([MAIL]);
  });

  // Catches: a second principal's claim, under the same caller key, staging onto the first's intent row and replaying its result and payload.
  it("refuses a stage onto another principal's intent row with 409 and rolls it back, first call and retry, sending once", async () => {
    const { effects, rec, ports, call, cap, runs, leaked } = setup();
    expect(await call()).toEqual(answered);
    const bob = testContext({ principal: { sub: "usr_bob", type: "user" }, acting_for: { sub: "usr_bob", type: "user" } });
    const asBob = () => createInvoker(ports)(cap, { name: "Northwind" }, bob, keyed);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await asBob().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(refused).toMatchObject({ status: 409, code: "conflict", detail: expect.stringMatching(/^idempotency_key_reused: /) });
      expect(JSON.stringify(refused)).not.toContain(MESSAGE_ID);
      expect(rec.units.at(-1)?.ended).toBe("rollback");
    }
    expect(effects.sent).toEqual([MAIL]);
    expect(await effects.read!(MAIL)).toMatchObject({ actor: { sub: "usr_alice", type: "user" } });
    expect(runs()).toBe(3);
    expect(leaked()).toBe(false);
  });

  // Catches: a replay answering through respond from a row another capability or principal staged, where the port could not refuse the stage.
  it("answers indeterminate on a replay whose intent row names another principal or capability, never its result", async () => {
    const { effects, logger, ports, call, leaked } = setup();
    await call();
    const foreignRows = [
      { actor: { sub: "usr_mallory", type: "user" as const } },
      // The same sub under another principal type is another principal, as a stage compares it.
      { actor: { sub: "usr_alice", type: "agent" as const } },
      { capability: "another_capability" },
      // A row that names no capability is not shown to be this claim's.
      { capability: undefined },
      // Nor is a row that names no actor.
      { actor: undefined },
    ];
    for (const foreign of foreignRows) {
      ports.effects = {
        ...effects,
        read: async (effect) => {
          const merged: Record<string, unknown> = { ...(await effects.read!(effect)), ...foreign };
          // A key set to undefined stands for a row that names no such column.
          return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as unknown as EffectIntent;
        },
      };
      await expect(call()).rejects.toMatchObject({ status: 504, code: "indeterminate" });
    }
    const unsent = logger.events("idempotent_replay_effect_unsent");
    expect(unsent.map((line) => line.fields)).toEqual(foreignRows.map(() => expect.objectContaining({ provider: "mailer", outcome: "foreign" })));
    expect(effects.sent).toEqual([MAIL]);
    expect(leaked()).toBe(false);
  });

  // Catches: a stored output that merely has an `effects` array read as a respond envelope.
  it("reads only the tagged envelope it stored as a respond replay, and an untagged value as a schema violation", async () => {
    const { rec, logger, call } = setup();
    await call();
    for (const held of rec.held.values()) {
      const { output, effects } = held.output as { output: unknown; effects: unknown };
      held.output = { output, effects };
    }

    await expect(call()).rejects.toMatchObject({ status: 500, code: "internal_error" });
    logger.expectEvent("idempotent_replay_schema_violation");
  });

  it("refuses at boot a registry with a keyed respond capability and an effects port that cannot read", () => {
    const { ports } = setup();
    const registry = new Registry();
    registry.define(
      descriptor({
        output: OUTPUT,
        effect_results: { mailer: z.object({ message_id: z.string() }) },
        respond: answerWithId as never,
      }),
    );
    const { read: _read, ...unreadable } = createMemoryEffects();
    expect(() => createInvoker({ ...ports, effects: unreadable }, { registry })).toThrow(/ports\.effects\.read/);
  });
});

describe("the memory effects port keeps its intent rows as runtime-pg's table does (CAP-35)", () => {
  const MAIL: ExternalEffect = { provider: "mailer", target: "msg_01", idempotency_key: "firm_frm_01_welcome", payload: { template: "welcome" } };
  const ALICE = { sub: "usr_alice", type: "user" as const };

  // Catches: a second stage of one key replacing the first row's payload, which pg keeps.
  it("keeps the first staged row of a provider and key, and reports another's row only to an exclusive stage", async () => {
    const effects = createMemoryEffects();
    expect(await effects.stage({ effect: MAIL, actor: ALICE, capability: "send_welcome", exclusive: true })).toBeUndefined();
    expect(await effects.stage({ effect: { ...MAIL, payload: { template: "second" } }, actor: ALICE, capability: "send_welcome", exclusive: true })).toBeUndefined();
    expect(await effects.stage({ effect: MAIL, actor: { sub: "usr_bob", type: "user" }, capability: "send_welcome" })).toBeUndefined();
    expect(await effects.stage({ effect: MAIL, actor: { sub: "usr_bob", type: "user" }, capability: "send_welcome", exclusive: true })).toBe("foreign");
    expect(await effects.stage({ effect: MAIL, actor: ALICE, capability: "other", exclusive: true })).toBe("foreign");
    expect(await effects.read!(MAIL)).toEqual({ payload: { template: "welcome" }, actor: ALICE, capability: "send_welcome" });
  });

  // Catches: a settled row rewritten by a later record, or a result or refusal read beside an outcome it does not belong to.
  it("never rewrites a sent or failed row, and reads a result only with sent and a refusal only with failed", async () => {
    const effects = createMemoryEffects();
    await effects.stage({ effect: MAIL });
    await effects.record({ effect: MAIL, outcome: "sent", result: { message_id: "m" }, refusal: { code: "invalid_input", detail: "No." } });
    await effects.record({ effect: MAIL, outcome: "failed", refusal: { code: "invalid_input", detail: "No." } });
    expect(await effects.read!(MAIL)).toEqual({ outcome: "sent", result: { message_id: "m" }, payload: { template: "welcome" } });

    const other = { ...MAIL, idempotency_key: "firm_frm_02_welcome" };
    await effects.stage({ effect: other });
    await effects.record({ effect: other, outcome: "failed", result: { message_id: "m" }, refusal: { code: "invalid_input", detail: "No." } });
    expect(await effects.read!(other)).toEqual({ outcome: "failed", refusal: { code: "invalid_input", detail: "No." }, payload: { template: "welcome" } });

    // No staged row: a record matches nothing, as pg's UPDATE does.
    const unstaged = { ...MAIL, idempotency_key: "firm_frm_03_welcome" };
    await effects.record({ effect: unstaged, outcome: "sent", result: { message_id: "m" } });
    expect(await effects.read!(unstaged)).toBeUndefined();
  });

  // Catches: a sent or unrecorded row kept for the reconciliation drain, which would ask a provider about a settled effect.
  it("keeps only an indeterminate row", async () => {
    const effects = createMemoryEffects();
    const keep = (effect: ExternalEffect) =>
      effects.keep!({ effect, capability: "send_welcome", correlation_id: "cor_01", at: new Date("2026-05-08T18:00:00.000Z"), reconcile_until: new Date("2026-05-09T18:00:00.000Z") });
    await effects.stage({ effect: MAIL });
    expect(await keep(MAIL)).toBe(false);
    await effects.record({ effect: MAIL, outcome: "sent" });
    expect(await keep(MAIL)).toBe(false);
    const unknown = { ...MAIL, idempotency_key: "firm_frm_02_welcome" };
    await effects.stage({ effect: unknown });
    await effects.record({ effect: unknown, outcome: "indeterminate" });
    expect(await keep(unknown)).toBe(true);
  });
});
