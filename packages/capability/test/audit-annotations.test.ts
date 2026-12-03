/**
 * The invocation record (`src/invocation-record.ts`): every audit row an
 * invocation writes, fitted where it forms, and what a handler adds to its own
 * row through `ctx`: `extra` entries (`AUD-06e`) and the mark for an outcome
 * it did not observe (`AUD-08`, `AUD-17`). The record's own rules are tested
 * on the module; the last blocks hold the pipeline to writing its rows on the
 * right invocation and at the right step.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AUDIT_EXTRA_KEY_MAX,
  AUDIT_EXTRA_MAX_KEYS,
  AUDIT_EXTRA_VALUE_MAX,
  AUDIT_REQUEST_IP_MAX,
  AUDIT_REQUEST_USER_AGENT_MAX,
  Conflict,
  Indeterminate,
  InternalError,
  Registry,
  createInvoker,
  secretShapeIn,
} from "../src/index.js";
import type { Capability, ExternalEffect, InvocationContext, InvocationMeta } from "../src/index.js";
import { createInvocationRecord } from "../src/invocation-record.js";
import type { InvocationRecordInit } from "../src/invocation-record.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, keyOf, meta, testContext, testPorts } from "./helpers.js";

type Overrides = Partial<Capability<z.ZodType, z.ZodType>>;
type Handler = (ctx: InvocationContext) => void | Promise<void>;

const FIRM = { firm: { id: "frm_01", name: "N" } };
/** Built at run time, so the source holds nothing shaped like a token. */
const CANARY_JWT = [{ alg: "HS256" }, { sub: "canary" }, "signature_canary"]
  .map((part) => Buffer.from(typeof part === "string" ? part : JSON.stringify(part)).toString("base64url"))
  .join(".");
const STRIPE = { provider: "stripe", idempotency_key: "msg_07:move:1" };

/**
 * A record for `create_firm` in the `crm` domain, its handler window open
 * unless `open` is false. `life` settles it; `log` holds its lines.
 */
function recordFor(init: Partial<InvocationRecordInit> = {}, open = true) {
  const log = captureLogger();
  const life = { settled: false };
  const { ports } = testPorts({ logger: log });
  const record = createInvocationRecord({
    ports,
    cap: { name: "create_firm", audit_action: "crm.create_firm", resource_type: "crm.firm" },
    domain: "crm",
    ctx: testContext(),
    meta,
    life,
    ...init,
  });
  if (open) record.open();
  return { record, annotate: record.annotate, log, life };
}

/** What `annotate` throws, or `undefined`. */
function thrownBy(act: () => void): unknown {
  try {
    act();
    return undefined;
  } catch (err) {
    return err;
  }
}

/** A capability whose handler does `act` with its context and returns `FIRM`. */
function acting(act: Handler, overrides: Overrides = {}, registry = new Registry()) {
  return registry.define(
    descriptor({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await act(ctx);
        return FIRM;
      },
      ...overrides,
    }),
  );
}

async function run(act: Handler, overrides: Overrides = {}) {
  const { ports, rec } = testPorts();
  const output = await createInvoker(ports)(acting(act, overrides), { name: "N" }, testContext(), meta);
  return { output, rec };
}

async function refused(act: Handler, overrides: Overrides = {}) {
  const { ports, rec } = testPorts();
  const error: unknown = await createInvoker(ports)(
    acting(act, overrides),
    { name: "N" },
    testContext(),
    meta,
  ).catch((err: unknown) => err);
  return { error, rec };
}

describe("ctx.auditExtra puts the handler's account on its own row (AUD-06e)", () => {
  it("carries namespaced scalar entries on the own row, the last value for a key standing", () => {
    const { record, annotate } = recordFor();
    annotate.auditExtra("crm.act", "archive");
    annotate.auditExtra("crm.listed_count", 5);
    annotate.auditExtra("crm.moved_count", 1);
    annotate.auditExtra("crm.moved_count", 4);
    annotate.auditExtra("crm.complete", false);
    annotate.auditExtra("crm.cursor", null);

    expect(record.ownRow()).toMatchObject({ result: "success", action: "crm.create_firm" });
    expect(record.ownRow().extra).toEqual({
      "crm.act": "archive",
      "crm.listed_count": 5,
      "crm.moved_count": 4,
      "crm.complete": false,
      "crm.cursor": null,
    });
    // A row about the invocation that is not the handler's own carries none of it.
    expect(record.row("denied", { denied_reason: "rate_limited" })).not.toHaveProperty("extra");
    expect(record.errorRow(new Error("x"), false)).not.toHaveProperty("extra");
  });

  it("records a secret-shaped value as its shape, never the value (AUD-09)", () => {
    const { record, annotate } = recordFor();
    annotate.auditExtra("crm.note", `sent with ${CANARY_JWT}`);
    // Judged before its length, so an overlong secret is fitted, not echoed in a refusal.
    annotate.auditExtra("crm.blob", `${"x".repeat(AUDIT_EXTRA_VALUE_MAX)} ${CANARY_JWT}`);

    expect(record.ownRow().extra).toEqual({ "crm.note": "redacted:jwt", "crm.blob": "redacted:jwt" });
    expect(JSON.stringify(record.ownRow())).not.toContain(CANARY_JWT);
  });

  it.each([
    ["an unqualified key", "moved_count"],
    ["another domain's key", "billing.moved_count"],
    ["a key that only starts like the domain", "crmx.moved_count"],
    ["a key with no name after the domain", "crm."],
    ["a key outside lower snake case", "crm.movedCount"],
    ["a nested key", "crm.moved.count"],
    ["a key longer than the bound", `crm.${"k".repeat(AUDIT_EXTRA_KEY_MAX + 1)}`],
  ])("refuses %s as a wiring defect", (_label, key) => {
    const { record, annotate } = recordFor();
    const error = thrownBy(() => annotate.auditExtra(key, 1));

    expect(error).toBeInstanceOf(InternalError);
    expect((error as InternalError).message).toMatch(/crm\.<key>.*AUD-06/);
    expect(record.errorRow(error, true)).toMatchObject({ result: "error", error_code: "internal_error" });
    expect(record.errorRow(error, true)).not.toHaveProperty("extra");
  });

  it("takes a key and a value at their bounds and refuses a value one character over", () => {
    const longest = "v".repeat(AUDIT_EXTRA_VALUE_MAX);
    const { record, annotate } = recordFor();
    annotate.auditExtra(`crm.${"k".repeat(AUDIT_EXTRA_KEY_MAX)}`, longest);
    expect(Object.values(record.ownRow().extra ?? {})).toEqual([longest]);

    expect(thrownBy(() => annotate.auditExtra("crm.note", `${longest}v`))).toBeInstanceOf(InternalError);
    expect(Object.keys(record.ownRow().extra ?? {})).toHaveLength(1);
  });

  it("takes the ids and codes an app generates", () => {
    const values = ["frm_01HQX9K3M2N4P5R6S7T8V9W0X1", "archive", "v2.1", "crm:firm/frm_01", "2026-05-08T18:54:00.123Z", "7"];
    const { record, annotate } = recordFor();
    values.forEach((value, n) => annotate.auditExtra(`crm.k_${String(n)}`, value));
    expect(Object.values(record.ownRow().extra ?? {})).toEqual(values);
  });

  it.each([
    ["an email address", "alice@example.com"],
    ["a name and street address", "Alice Example, 12 High Street, Leeds"],
    ["a clinical sentence", "Patient reports chest pain since Tuesday"],
    ["a value with newlines that reads as other fields", 'ok\nresult: "success"\nprincipal: admin'],
    ["a bidi override", "frm_01‮gnp.exe"],
    ["a NUL", "frm_01\u0000"],
    ["the pipeline's own redaction form", "redacted:jwt"],
    ["a key=value credential", "password=hunter2"],
    ["a credential behind a label", "token: letmein-please"],
    ["a cookie", "session=9f8a7b6c5d4e3f2a; HttpOnly"],
    ["a chunk of base64", `${"TG9yZW0gaXBzdW0gZG9sb3Igc2l0IGFtZXQ+".repeat(3)}==`],
    ["a quoted value", '"frm_01"'],
    ["the empty string", ""],
    ["a value that opens with punctuation", "-frm_01"],
  ])("refuses %s as a string value (AUD-06e)", (_label, value) => {
    const { record, annotate, log } = recordFor();

    expect(thrownBy(() => annotate.auditExtra("crm.note", value))).toBeInstanceOf(InternalError);
    log.expectEvent("audit_annotation_refused", { member: "auditExtra", reason: "value_not_identifier" });
    expect(record.ownRow()).not.toHaveProperty("extra");
    expect(JSON.stringify(log.lines)).not.toContain(value === "" ? "\u0000never" : value);
  });

  it("refuses a letter carried as base64url across the keys, each chunk over the length bound", () => {
    const chunk = Buffer.from("x".repeat(192)).toString("base64url");
    expect(chunk).toHaveLength(256);
    expect(thrownBy(() => recordFor().annotate.auditExtra("crm.part_0", chunk))).toBeInstanceOf(InternalError);
  });

  it("forms no row that a validator judging it as one string would refuse (AUD-09)", () => {
    // Values at the edge of the character set: each harmless alone, and the
    // pieces of every secret shape between them.
    const [header = "", payload = "", signature = ""] = CANARY_JWT.split(".");
    const edge = [
      "https://example.com",
      "postgres://app",
      "user:pass",
      "tenant.example.com/db",
      "Bearer",
      "Basic",
      "a1b2c3d4e5f6a7b8c9d0e1f2",
      `${header}.`,
      `${payload}.`,
      signature,
      "x-----BEGIN",
      "PRIVATE",
      "KEY-----",
    ];
    const { record, annotate } = recordFor();
    edge.forEach((value, n) => annotate.auditExtra(`crm.k_${String(n)}`, value));

    expect(Object.values(record.ownRow().extra ?? {})).toEqual(edge);
    expect(secretShapeIn(JSON.stringify(record.ownRow().extra))).toBeUndefined();
    expect(secretShapeIn(JSON.stringify(record.ownRow()))).toBeUndefined();
    // The pair that joins into a URL password needs an "@", which no value carries.
    const joined = recordFor().annotate;
    joined.auditExtra("crm.source", "https://example.com");
    expect(thrownBy(() => joined.auditExtra("crm.owner", "u_17@tenant"))).toBeInstanceOf(InternalError);
  });

  it.each([
    ["an object", { count: 1 }],
    ["an array", [1, 2]],
    ["a number that is not finite", Number.NaN],
    ["undefined", undefined],
  ])("refuses %s as a value", (_label, value) => {
    const { record, annotate } = recordFor();
    expect(thrownBy(() => annotate.auditExtra("crm.moved_count", value as never))).toBeInstanceOf(InternalError);
    expect(record.ownRow()).not.toHaveProperty("extra");
  });

  it("refuses a key past the count bound and keeps the entries it took", () => {
    const { record, annotate } = recordFor();
    for (let n = 0; n < AUDIT_EXTRA_MAX_KEYS; n += 1) annotate.auditExtra(`crm.k_${String(n)}`, n);
    // A held key is replaced at the bound; a new one is refused.
    annotate.auditExtra("crm.k_0", 100);
    const error = thrownBy(() => annotate.auditExtra("crm.one_more", 1));

    expect(error).toBeInstanceOf(InternalError);
    expect((error as InternalError).message).toMatch(/at most 16 keys/);
    const extra = record.errorRow(error, true).extra ?? {};
    expect(Object.keys(extra)).toHaveLength(AUDIT_EXTRA_MAX_KEYS);
    expect(extra).toMatchObject({ "crm.k_0": 100 });
    expect(extra).not.toHaveProperty(["crm.one_more"]);
  });

  it("refuses the keys the pipeline and ctx.searchWriteNotOwed write", () => {
    const { annotate, log } = recordFor();
    for (const key of ["crm.search_write_not_owed", "crm.notification_kinds", "crm.notifications_staged"]) {
      expect(thrownBy(() => annotate.auditExtra(key, "x"))).toBeInstanceOf(InternalError);
    }
    expect(log.events("audit_annotation_refused").map((line) => line.fields["reason"])).toEqual([
      "key_reserved",
      "key_reserved",
      "key_reserved",
    ]);
  });

  it("logs a refusal the handler swallowed, with its reason and neither the key nor the value", () => {
    const { record, annotate, log } = recordFor();
    const swallowed = [
      thrownBy(() => annotate.auditExtra(`billing.${CANARY_JWT}`, CANARY_JWT)),
      thrownBy(() => annotate.auditExtra("crm.blob", "x".repeat(AUDIT_EXTRA_VALUE_MAX + 1))),
    ];

    log.expectEvent("audit_annotation_refused", {
      capability: "create_firm",
      correlation_id: meta.correlation_id,
      member: "auditExtra",
      reason: "key_not_namespaced",
    });
    log.expectEvent("audit_annotation_refused", { member: "auditExtra", reason: "value_too_long" });
    expect(swallowed.every((err) => err instanceof InternalError)).toBe(true);
    expect(swallowed.map((err) => (err as Error).message).join("\n")).not.toContain(CANARY_JWT);
    expect(JSON.stringify(log.lines)).not.toContain(CANARY_JWT);
    expect(record.ownRow()).toMatchObject({ result: "success" });
    expect(record.ownRow()).not.toHaveProperty("extra");
  });
});

describe("the annotation window is the handler's run", () => {
  it("refuses every member before the handler opens it and after it closes, and logs each", () => {
    const { record, annotate, log } = recordFor({}, false);
    for (const add of [
      () => annotate.auditExtra("crm.moved_count", 1),
      () => annotate.markIndeterminate(STRIPE),
      () => annotate.searchWriteNotOwed("no_search_fields"),
    ]) {
      expect((thrownBy(add) as Error).message).toMatch(/callable only while the handler runs/);
    }
    record.open();
    annotate.auditExtra("crm.moved_count", 1);
    record.close();
    expect((thrownBy(() => annotate.auditExtra("crm.moved_count", 2)) as Error).message).toMatch(
      /callable only while the handler runs/,
    );
    expect(log.events("audit_annotation_refused").map((line) => line.fields["reason"])).toEqual([
      "outside_handler",
      "outside_handler",
      "outside_handler",
      "outside_handler",
    ]);
    expect(record.ownRow().extra).toEqual({ "crm.moved_count": 1 });
    expect(record.unobserved).toBeUndefined();
    expect(record.searchWriteNotOwed).toBe(false);
  });

  it("refuses a member once the invocation settled, as ctx.invoke is refused", () => {
    const life = { settled: false };
    const { annotate, log } = recordFor({ life });
    life.settled = true;
    expect(() => annotate.markIndeterminate(STRIPE)).toThrow(
      /create_firm: ctx\.markIndeterminate was called after its invocation settled/,
    );
    log.expectEvent("audit_annotation_refused", { member: "markIndeterminate", reason: "after_settlement" });
  });

  it("records a search write declared not owed under its own key", () => {
    const { record, annotate } = recordFor();
    annotate.searchWriteNotOwed("no_search_fields");
    expect(record.searchWriteNotOwed).toBe(true);
    expect(record.ownRow().extra).toEqual({ "crm.search_write_not_owed": "no_search_fields" });
    expect(thrownBy(() => annotate.searchWriteNotOwed(7 as never))).toBeInstanceOf(InternalError);
  });
});

describe("ctx.markIndeterminate records an outcome the call did not observe (AUD-08, AUD-17)", () => {
  it("makes the own row indeterminate, the row a thrown Indeterminate writes", () => {
    const { record, annotate } = recordFor();
    annotate.auditExtra("crm.moved_count", 4);
    annotate.markIndeterminate(STRIPE);

    expect(record.unobserved).toEqual(STRIPE);
    expect(record.ownRow()).toMatchObject({
      result: "indeterminate",
      error_code: "indeterminate",
      external: STRIPE,
      extra: { "crm.moved_count": 4 },
    });
    const thrown = recordFor().record.errorRow(new Indeterminate(STRIPE), true);
    const { id: _markedId, extra: _extra, ...markedRow } = record.ownRow();
    const { id: _thrownId, ...thrownRow } = thrown;
    expect(markedRow).toEqual(thrownRow);
  });

  it("is one-way: a second mark changes nothing, and a later failure's own row stays indeterminate", () => {
    const { record, annotate } = recordFor();
    annotate.markIndeterminate(STRIPE);
    annotate.markIndeterminate({ provider: "mailbox", idempotency_key: "msg_09:move:1" });
    expect(record.ownRow()).toMatchObject({ result: "indeterminate", external: STRIPE });
    expect(record.errorRow(new Conflict("firm_changed", "The firm changed."), true)).toMatchObject({
      result: "indeterminate",
      external: STRIPE,
    });
    // A row that is not the invocation's own carries the error it is about.
    expect(record.errorRow(new Error("send failed"), false)).toMatchObject({
      result: "error",
      error_code: "internal_error",
    });
    expect(record.errorRow(new Error("send failed"), false)).not.toHaveProperty("external");
  });

  it("takes an external effect as it was staged, and records a secret-shaped part as its shape", () => {
    const { record, annotate } = recordFor();
    annotate.markIndeterminate({ provider: "mailbox", target: "msg_07", idempotency_key: CANARY_JWT } as ExternalEffect);
    expect(record.ownRow().external).toEqual({ provider: "mailbox", idempotency_key: "redacted:jwt" });
    expect(JSON.stringify(record.ownRow())).not.toContain(CANARY_JWT);
  });

  it("records the key as sent, any key API-13 takes, so reconciliation can match on it", () => {
    // `DATA-14` lets a call go out under the caller's key, which is any printable ASCII.
    const sent = ["dGVuYW50+a2V5/MQ==", "order=17&attempt=2", "u_17@tenant", "~!$%^*()[]{}|;',<>?", "k".repeat(255)];
    for (const idempotency_key of sent) {
      const { record, annotate } = recordFor();
      annotate.markIndeterminate({ provider: "stripe", idempotency_key });
      expect(record.ownRow()).toMatchObject({
        result: "indeterminate",
        external: { provider: "stripe", idempotency_key },
      });
    }
  });

  it("forms no marked row that a validator judging it as one string would refuse (AUD-09)", () => {
    const caller = "dGVuYW50+a2V5/MQ==@tenant";
    // With the handler's extra at the edge of its character set: nothing joins.
    const plain = recordFor();
    plain.annotate.auditExtra("crm.source", "https://example.com");
    plain.annotate.auditExtra("crm.scheme", "postgres://app");
    plain.annotate.markIndeterminate({ provider: "stripe", idempotency_key: caller });
    expect(plain.record.ownRow().external).toEqual({ provider: "stripe", idempotency_key: caller });
    expect(secretShapeIn(JSON.stringify(plain.record.ownRow()))).toBeUndefined();

    // A URL earlier in the row and the key's "@" read together as a URL password:
    // the key is recorded as that shape, and the row can be delivered.
    const { record, annotate } = recordFor({ meta: { ...meta, user_agent: "probe/1.0 (https://example.com)" } });
    annotate.markIndeterminate({ provider: "stripe", idempotency_key: "u_17@tenant" });
    expect(record.ownRow()).toMatchObject({
      result: "indeterminate",
      external: { provider: "stripe", idempotency_key: "redacted:url_password" },
    });
    expect(record.ownRow().request.user_agent).toBe("probe/1.0 (https://example.com)");
    expect(secretShapeIn(JSON.stringify(record.ownRow()))).toBeUndefined();
  });

  it.each([
    ["no provider", { provider: "", idempotency_key: "k" }],
    ["no key", { provider: "stripe" }],
    ["a key longer than the kernel takes", { provider: "stripe", idempotency_key: "k".repeat(257) }],
    ["a provider that is not a lower-case name", { provider: "Stripe Inc", idempotency_key: "k" }],
    ["a provider that is a sentence", { provider: "the mailbox of alice@example.com", idempotency_key: "k" }],
    ["a key with a space", { provider: "stripe", idempotency_key: "retry the move for Alice" }],
    ["a key with a newline", { provider: "stripe", idempotency_key: "msg_07\nresult:success" }],
    ["a key with a control character", { provider: "stripe", idempotency_key: "msg_07\u0000" }],
    ["a key outside ASCII", { provider: "stripe", idempotency_key: "msg_07‮" }],
    ["an empty key", { provider: "stripe", idempotency_key: "" }],
    ["a key longer than API-13 takes", { provider: "stripe", idempotency_key: "k".repeat(256) }],
    ["a key that forges a redaction", { provider: "stripe", idempotency_key: "redacted:jwt" }],
    ["nothing", null],
  ])("refuses a mark with %s, and logs it", (_label, external) => {
    const { record, annotate, log } = recordFor();
    const error = thrownBy(() => annotate.markIndeterminate(external as never));

    expect(error).toBeInstanceOf(InternalError);
    log.expectEvent("audit_annotation_refused", {
      capability: "create_firm",
      member: "markIndeterminate",
      reason: "external_malformed",
    });
    expect(record.unobserved).toBeUndefined();
    expect(record.errorRow(error, true)).toMatchObject({ result: "error", error_code: "internal_error" });
  });
});

describe("a thrown Indeterminate's external is fitted as a marked one is (AUD-08, AUD-09)", () => {
  it("records a secret-shaped part as its shape and cuts an overlong one to the kernel's cap", () => {
    const { record } = recordFor();
    const row = record.errorRow(
      new Indeterminate({ provider: "p".repeat(300), idempotency_key: `key ${CANARY_JWT}` }),
      true,
    );
    expect(row).toMatchObject({
      result: "indeterminate",
      error_code: "indeterminate",
      external: { provider: "p".repeat(128), idempotency_key: "redacted:jwt" },
    });
    expect(JSON.stringify(row)).not.toContain(CANARY_JWT);

    const long = record.errorRow(new Indeterminate({ provider: "stripe", idempotency_key: "k".repeat(300) }), true);
    expect(long.external).toEqual({ provider: "stripe", idempotency_key: "k".repeat(256) });
  });
});

describe("the record fits the request metadata of every surface (AUD-06, AUD-09, AUD-10)", () => {
  const oversized = {
    ip: "x".repeat(AUDIT_REQUEST_IP_MAX + 1),
    user_agent: "a".repeat(AUDIT_REQUEST_USER_AGENT_MAX + 50),
  };

  it.each(["mcp", "ui", "cli", "job"] as const)(
    "bounds an oversized address and user agent from %s on every row it forms",
    (surface) => {
      const { record } = recordFor({ meta: { ...meta, surface, ...oversized } });
      for (const row of [record.ownRow(), record.row("denied", { denied_reason: "missing_scope" }), record.errorRow(new Error("x"), true)]) {
        // An address longer than any IP literal is not an address: left out, not cut.
        expect(row.request).not.toHaveProperty("ip");
        expect(row.request.user_agent).toBe("a".repeat(AUDIT_REQUEST_USER_AGENT_MAX));
        expect(row.surface).toBe(surface);
      }
    },
  );

  it("records a secret-shaped user agent as its shape, and keeps an address that fits", () => {
    const { record } = recordFor({ meta: { ...meta, surface: "mcp", ip: "10.0.0.9", user_agent: `bot ${CANARY_JWT}` } });
    expect(record.ownRow().request).toEqual({
      id: meta.request_id,
      correlation_id: meta.correlation_id,
      ip: "10.0.0.9",
      user_agent: "redacted:jwt",
    });
  });

  it("bounds them on the row the pipeline writes for a call from a non-rest surface", async () => {
    const { ports, rec } = testPorts();
    const mcpMeta: InvocationMeta = { ...meta, surface: "mcp", ...oversized };
    await expect(
      createInvoker(ports)(acting(() => undefined), { name: "N" }, testContext(), mcpMeta),
    ).resolves.toEqual(FIRM);
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.request).not.toHaveProperty("ip");
    expect(rec.rows[0]?.request.user_agent).toBe("a".repeat(AUDIT_REQUEST_USER_AGENT_MAX));
  });
});

describe("the record's subject and notification entries", () => {
  it("names the output-derived id, else the input's, and omits one whose extractor throws (AUD-10, CAP-26)", () => {
    const { record, log } = recordFor({
      cap: {
        name: "create_firm",
        audit_action: "crm.create_firm",
        resource_type: "crm.firm",
        resource_id: (({ output }: { output: { id?: string } }) => {
          if (output.id === undefined) throw new Error("no id");
          return output.id;
        }) as never,
      },
      input_resource_id: "frm_in",
    });
    expect(record.resourceId({ input: {}, output: { id: "frm_out" } })).toBe("frm_out");
    expect(record.resourceId({ input: {}, output: {} })).toBeUndefined();
    log.expectEvent("resource_id_extractor_threw", { capability: "create_firm" });
    expect(record.ownRow({ resource_id: "frm_out" }).resource).toEqual({ type: "crm.firm", id: "frm_out" });
    expect(record.row("denied", { denied_reason: "out_of_scope" }).resource).toEqual({ type: "crm.firm", id: "frm_in" });
  });

  it("puts the staged kinds and their count on the own row, and refuses them when the row is full (NTF-10)", () => {
    const { record, log } = recordFor();
    expect(record.noteNotifications([])).toBeUndefined();
    expect(record.ownRow()).not.toHaveProperty("extra");
    expect(record.noteNotifications(["crm.firm_created", "crm.firm_created"])).toBeUndefined();
    expect(record.ownRow().extra).toMatchObject({ "crm.notifications_staged": 2 });

    const full = recordFor();
    for (let n = 0; n < AUDIT_EXTRA_MAX_KEYS - 1; n += 1) full.annotate.auditExtra(`crm.k_${String(n)}`, n);
    expect(full.record.noteNotifications(["crm.firm_created"])).toBeInstanceOf(InternalError);
    full.log.expectEvent("audit_annotation_refused", { member: "notifications", reason: "too_many_keys" });
    expect(log.events("audit_annotation_refused")).toHaveLength(0);
  });

  it("refuses kinds whose joined names are not one value the row holds (AUD-06e)", () => {
    // Each name is a fit identifier; joined they outrun the row's one value, which
    // define()'s check on the declared kinds does not stand in for at run time.
    const { record, log } = recordFor();
    const kinds = Array.from({ length: 12 }, (_unused, n) => `crm.firm_${"k".repeat(10)}${String(n)}`);
    expect(kinds.join("/").length).toBeGreaterThan(AUDIT_EXTRA_VALUE_MAX);

    expect(record.noteNotifications(kinds)).toBeInstanceOf(InternalError);
    log.expectEvent("audit_annotation_refused", { member: "notifications", reason: "value_too_long" });
    expect(record.ownRow()).not.toHaveProperty("extra");
  });
});

describe("the pipeline writes the record's rows on the invocation they belong to (AUD-03, AUD-06e, AUD-17)", () => {
  it("carries the entries on the error row of a handler that then throws", async () => {
    const { error, rec } = await refused((ctx) => {
      ctx.auditExtra("crm.moved_count", 3);
      throw new Error("the fourth move failed");
    });

    expect(error).toBeInstanceOf(Error);
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({
      result: "error",
      error_code: "internal_error",
      extra: { "crm.moved_count": 3 },
    });
  });


  it('holds entries under audit "none" and writes them only if a row is written', async () => {
    const quiet: Overrides = { side_effects: ["read"], audit: "none" };

    const unmarked = await run((ctx) => ctx.auditExtra("crm.listed_count", 5), quiet);
    expect(unmarked.rec.rows).toHaveLength(0);

    const marked = await run((ctx) => {
      ctx.auditExtra("crm.listed_count", 5);
      ctx.markIndeterminate(STRIPE);
      ctx.auditExtra("crm.moved_count", 4);
    }, quiet);
    expect(marked.rec.rows).toHaveLength(1);
    expect(marked.rec.rows[0]).toMatchObject({
      result: "indeterminate",
      extra: { "crm.listed_count": 5, "crm.moved_count": 4 },
    });

    const thrown = await refused((ctx) => {
      ctx.auditExtra("crm.listed_count", 5);
      throw new Error("the listing failed");
    }, quiet);
    expect(thrown.rec.rows[0]).toMatchObject({ result: "error", extra: { "crm.listed_count": 5 } });
  });


  it("writes indeterminate, never success, on one committed row, and returns the handler's output", async () => {
    const { output, rec } = await run((ctx) => {
      ctx.auditExtra("crm.listed_count", 5);
      ctx.auditExtra("crm.moved_count", 4);
      ctx.markIndeterminate(STRIPE);
    });

    expect(output).toEqual(FIRM);
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({
      result: "indeterminate",
      error_code: "indeterminate",
      external: STRIPE,
      extra: { "crm.listed_count": 5, "crm.moved_count": 4 },
    });
    // The row rides the handler's unit, which commits: the record of what did move is kept.
    expect(rec.staged).toEqual([{ envelope: rec.rows[0], atomic: true }]);
    expect(rec.units.map((unit) => unit.ended)).toEqual(["commit"]);
  });


  it("is one-way: a second mark changes nothing, and a later throw does not turn the row into an error", async () => {
    const twice = await run((ctx) => {
      ctx.markIndeterminate(STRIPE);
      ctx.markIndeterminate({ provider: "mailbox", idempotency_key: "msg_09:move:1" });
    });
    expect(twice.rec.rows[0]).toMatchObject({ result: "indeterminate", external: STRIPE });

    const thrown = await refused((ctx) => {
      ctx.markIndeterminate(STRIPE);
      ctx.auditExtra("crm.moved_count", 2);
      throw new Error("a later step failed");
    });
    expect(thrown.rec.rows).toHaveLength(1);
    expect(thrown.rec.rows[0]).toMatchObject({
      result: "indeterminate",
      error_code: "indeterminate",
      external: STRIPE,
      extra: { "crm.moved_count": 2 },
    });
    expect(thrown.rec.units.map((unit) => unit.ended)).toEqual(["rollback"]);
  });


  it.each<[string, Handler, Overrides, string]>([
    [
      "throws a refusal with its own code",
      () => {
        throw new Conflict("firm_changed", "The firm changed.");
      },
      {},
      "Conflict",
    ],
    [
      "throws Indeterminate naming another call",
      () => {
        throw new Indeterminate({ provider: "mailbox", idempotency_key: "msg_09:move:1" });
      },
      {},
      "Indeterminate",
    ],
    [
      "returns an output that fails its schema",
      () => undefined,
      { output: z.object({ firm: z.object({ id: z.number() }) }) },
      "InternalError",
    ],
  ])(
    "answers indeterminate naming the mark when a marked handler then %s (ERR-03a)",
    async (_label, after, overrides, original) => {
      const log = captureLogger();
      const { ports, rec } = testPorts({ logger: log });
      const cap = acting(async (ctx) => {
        ctx.markIndeterminate(STRIPE);
        await after(ctx);
      }, overrides);

      const error: unknown = await createInvoker(ports)(cap, { name: "N" }, testContext(), meta).catch(
        (err: unknown) => err,
      );

      // Never a code that says the request took no effect, and never one the row does not carry.
      expect(error).toBeInstanceOf(Indeterminate);
      expect(error).toMatchObject({ code: "indeterminate", status: 504, ...STRIPE });
      expect(rec.rows).toHaveLength(1);
      expect(rec.rows[0]).toMatchObject({
        result: "indeterminate",
        error_code: (error as Indeterminate).code,
        external: STRIPE,
      });
      // The error the caller does not receive is kept, once.
      expect(log.events("handler_error")).toHaveLength(1);
      log.expectEvent("handler_error", { capability: "create_firm", error_name: original });
    },
  );


  it("logs each marked invocation once, whether it returns or fails, and no unmarked one (OBS-05i)", async () => {
    const log = captureLogger();
    const { ports } = testPorts({ logger: log });
    const invoke = createInvoker(ports);

    await invoke(acting(() => undefined), { name: "N" }, testContext(), meta);
    expect(log.events("outcome_unobserved")).toHaveLength(0);

    await invoke(acting((ctx) => ctx.markIndeterminate(STRIPE)), { name: "N" }, testContext(), meta);
    expect(log.events("outcome_unobserved")).toHaveLength(1);
    const line = log.expectEvent("outcome_unobserved", {
      capability: "create_firm",
      correlation_id: meta.correlation_id,
      provider: "stripe",
    });
    expect(line.level).toBe("warn");
    // The key the call was sent under stays on the row.
    expect(JSON.stringify(log.lines)).not.toContain(STRIPE.idempotency_key);

    await invoke(
      acting((ctx) => {
        ctx.markIndeterminate(STRIPE);
        throw new Error("a later step failed");
      }),
      { name: "N" },
      testContext(),
      meta,
    ).catch(() => undefined);
    expect(log.events("outcome_unobserved")).toHaveLength(2);
  });


  it("keeps the handler's extra and mark off the second row a failed effect writes", async () => {
    const effect: ExternalEffect = { provider: "mailbox", target: "msg_07", idempotency_key: "msg_07:send:1" };
    const { ports, rec } = testPorts({
      effects: {
        stage: async () => undefined,
        send: async () => {
          throw new Error("the provider refused the send");
        },
        record: async () => undefined,
      },
    });
    const cap = acting(async (ctx) => {
      ctx.auditExtra("crm.moved_count", 4);
      ctx.markIndeterminate(STRIPE);
      await ctx.dispatch(effect);
    });

    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toBeInstanceOf(Error);

    expect(rec.rows.map((row) => row.result)).toEqual(["indeterminate", "error"]);
    expect(rec.rows[0]).toMatchObject({ external: STRIPE, extra: { "crm.moved_count": 4 } });
    expect(rec.rows[1]).toMatchObject({ error_code: "internal_error" });
    expect(rec.rows[1]).not.toHaveProperty("extra");
    expect(rec.rows[1]).not.toHaveProperty("external");
  });


  it("offers no member that clears the mark", async () => {
    await run((ctx) => {
      expect(Object.keys(ctx).filter((name) => /indeterminate/i.test(name))).toEqual([
        "markIndeterminate",
      ]);
    });
  });


  it("fits the external of an effect whose send was not observed", async () => {
    const effect: ExternalEffect = { provider: "mailbox", target: "msg_07", idempotency_key: CANARY_JWT };
    const { ports, rec } = testPorts({
      effects: {
        stage: async () => undefined,
        send: async () => {
          throw new Error("timed out", { cause: new Indeterminate(effect) });
        },
        record: async () => undefined,
      },
    });
    const cap = acting((ctx) => ctx.dispatch(effect));

    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toBeInstanceOf(Error);
    expect(rec.rows.map((row) => row.result)).toEqual(["success", "indeterminate"]);
    expect(rec.rows[1]?.external).toEqual({ provider: "mailbox", idempotency_key: "redacted:jwt" });
    expect(JSON.stringify(rec.rows)).not.toContain(CANARY_JWT);
  });
});

describe("the pipeline closes the row once the handler returns", () => {
  it("refuses both members from a settled invocation, as ctx.invoke is refused", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    let kept: InvocationContext | undefined;
    const cap = acting((ctx) => {
      kept = ctx;
      ctx.auditExtra("crm.moved_count", 1);
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(() => kept?.auditExtra("crm.moved_count", 2)).toThrow(
      /create_firm: ctx\.auditExtra was called after its invocation settled/,
    );
    expect(() => kept?.markIndeterminate(STRIPE)).toThrow(
      /create_firm: ctx\.markIndeterminate was called after its invocation settled/,
    );
    await expect(kept?.invoke(cap, { name: "N" })).rejects.toThrow(/after its invocation settled/);
    log.expectEvent("audit_annotation_refused", { member: "auditExtra", reason: "after_settlement" });
    log.expectEvent("audit_annotation_refused", {
      member: "markIndeterminate",
      reason: "after_settlement",
    });
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "success", extra: { "crm.moved_count": 1 } });
  });

  it("refuses both members while the row is being written, and the row is unchanged", async () => {
    let kept: InvocationContext | undefined;
    const late: unknown[] = [];
    const { ports, rec } = testPorts();
    const outbox = ports.outbox;
    if (outbox === undefined) throw new Error("the fixture wires an outbox");
    ports.outbox = {
      ...outbox,
      stage: async (args) => {
        for (const call of [
          () => kept?.auditExtra("crm.late", 1),
          () => kept?.markIndeterminate(STRIPE),
        ]) {
          try {
            call();
          } catch (err) {
            late.push(err);
          }
        }
        await outbox.stage(args);
      },
    };
    const cap = acting((ctx) => {
      kept = ctx;
      ctx.auditExtra("crm.moved_count", 1);
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(late).toHaveLength(2);
    for (const err of late) {
      expect(err).toBeInstanceOf(InternalError);
      expect((err as InternalError).message).toMatch(/callable only while the handler runs/);
    }
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "success", extra: { "crm.moved_count": 1 } });
  });
});

describe("a nested invocation's additions land on its own row (AUD-03 3b)", () => {
  it("keeps the callee's mark and extra off its caller's row, and the caller's off the callee's", async () => {
    const registry = new Registry();
    const inner = acting(
      (ctx) => {
        ctx.auditExtra("billing.moved_count", 2);
        ctx.markIndeterminate(STRIPE);
      },
      {
        name: "move_messages",
        audit_action: "billing.move_messages",
        resource_type: "billing.message",
        rest: { method: "POST", path: "/v1/move_messages", success: 200 },
      },
      registry,
    );
    const outer = acting(
      async (ctx) => {
        ctx.auditExtra("crm.before_count", 1);
        await ctx.invoke(inner, { name: "N" });
        ctx.auditExtra("crm.after_count", 1);
        // The callee's domain is not the caller's.
        expect(() => ctx.auditExtra("billing.moved_count", 9)).toThrow(InternalError);
      },
      {},
      registry,
    );
    const { ports, rec } = testPorts();

    await expect(createInvoker(ports)(outer, { name: "N" }, testContext(), meta)).resolves.toEqual(FIRM);

    expect(rec.rows.map((row) => [row.action, row.result])).toEqual([
      ["billing.move_messages", "indeterminate"],
      ["crm.create_firm", "success"],
    ]);
    expect(rec.rows[0]).toMatchObject({ external: STRIPE, extra: { "billing.moved_count": 2 } });
    expect(rec.rows[1]?.extra).toEqual({ "crm.before_count": 1, "crm.after_count": 1 });
    expect(rec.rows[1]).not.toHaveProperty("external");
    expect(rec.rows[1]).not.toHaveProperty("error_code");
  });
});

describe("a replay never records success for an outcome nobody observed (API-13, AUD-17)", () => {
  const keyed = { ...meta, idempotency_key: "idem_01" };

  it("writes indeterminate again for a replay of a marked call, and returns the stored output", async () => {
    const { ports, rec } = testPorts();
    let runs = 0;
    const cap = acting((ctx) => {
      runs += 1;
      ctx.auditExtra("crm.moved_count", 4);
      ctx.markIndeterminate(STRIPE);
    });
    const invoke = createInvoker(ports);

    await expect(invoke(cap, { name: "N" }, testContext(), keyed)).resolves.toEqual(FIRM);
    await expect(invoke(cap, { name: "N" }, testContext(), keyed)).resolves.toEqual(FIRM);

    expect(runs).toBe(1);
    expect(rec.rows).toHaveLength(2);
    expect(rec.rows[1]).toMatchObject({
      result: "indeterminate",
      error_code: "indeterminate",
      external: STRIPE,
    });
    expect(rec.rows[1]?.external).toEqual(rec.rows[0]?.external);
    // The handler's account is of the first run; the replay ran nothing.
    expect(rec.rows[1]).not.toHaveProperty("extra");
  });

  it("replays a mark whose key the first run recorded as its shape", async () => {
    const { ports, rec } = testPorts();
    const cap = acting((ctx) => ctx.markIndeterminate({ provider: "mailbox", idempotency_key: CANARY_JWT }));
    const invoke = createInvoker(ports);
    await invoke(cap, { name: "N" }, testContext(), keyed);
    await expect(invoke(cap, { name: "N" }, testContext(), keyed)).resolves.toEqual(FIRM);

    const external = { provider: "mailbox", idempotency_key: "redacted:jwt" };
    expect(rec.rows.map((row) => row.external)).toEqual([external, external]);
    expect(JSON.stringify([...rec.held.values()])).not.toContain(CANARY_JWT);
  });

  it('writes the replay\'s row even where audit "none" suppresses a success row', async () => {
    const { ports, rec } = testPorts();
    const cap = acting((ctx) => ctx.markIndeterminate(STRIPE), { side_effects: ["read"], audit: "none" });
    const invoke = createInvoker(ports);
    await invoke(cap, { name: "N" }, testContext(), keyed);
    await invoke(cap, { name: "N" }, testContext(), keyed);
    expect(rec.rows.map((row) => row.result)).toEqual(["indeterminate", "indeterminate"]);
  });

  it("leaves a replay of an unmarked call a success row", async () => {
    const { ports, rec } = testPorts();
    const cap = acting(() => undefined);
    const invoke = createInvoker(ports);
    await invoke(cap, { name: "N" }, testContext(), keyed);
    await expect(invoke(cap, { name: "N" }, testContext(), keyed)).resolves.toEqual(FIRM);

    expect(rec.rows.map((row) => row.result)).toEqual(["success", "success"]);
    expect(rec.rows[1]).not.toHaveProperty("external");
    expect(rec.rows[1]).not.toHaveProperty("error_code");
    expect(rec.held.get(keyOf("create_firm", "usr_alice", "idem_01"))).not.toHaveProperty("unobserved");
  });

  it.each([
    ["without the field", {}],
    ["with the field null", { unobserved: null }],
  ])("replays a record stored %s as a call with no unobserved outcome", async (_label, stored) => {
    const { ports, rec } = testPorts();
    const cap = acting(() => {
      throw new Error("a replay runs no handler");
    });
    const invoke = createInvoker(ports);
    // Claim once to learn the intent hash the pipeline computes, then seed the record a store already held.
    await invoke(cap, { name: "N" }, testContext(), keyed).catch(() => undefined);
    const claimed = rec.keys.find((call) => call.op === "claim");
    rec.rows.length = 0;
    rec.held.set(keyOf("create_firm", "usr_alice", "idem_01"), {
      intent_hash: claimed?.intent_hash ?? "",
      status: "completed",
      output: FIRM,
      ...stored,
    });

    await expect(invoke(cap, { name: "N" }, testContext(), keyed)).resolves.toEqual(FIRM);
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "success" });
    expect(rec.rows[0]).not.toHaveProperty("external");
  });

  it("refuses a replay whose stored mark is malformed, rather than recording success", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const cap = acting((ctx) => ctx.markIndeterminate(STRIPE));
    const invoke = createInvoker(ports);
    await invoke(cap, { name: "N" }, testContext(), keyed);
    const id = keyOf("create_firm", "usr_alice", "idem_01");
    const held = rec.held.get(id);
    if (held === undefined) throw new Error("the first run completes its key");
    rec.held.set(id, { ...held, unobserved: { provider: "" } as never });

    await expect(invoke(cap, { name: "N" }, testContext(), keyed)).rejects.toBeInstanceOf(InternalError);
    log.expectEvent("idempotent_replay_schema_violation", { capability: "create_firm" });
    expect(rec.rows[1]).toMatchObject({ result: "error", error_code: "internal_error" });
  });
});
