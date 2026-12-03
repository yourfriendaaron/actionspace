/**
 * Notification kinds and staging (`NTF-02`, `NTF-03`, `NTF-04`, `NTF-05`,
 * `NTF-10`): `define()` refuses an email kind above `internal` and a staging
 * capability without `external`; the pipeline refuses (`500`) and rolls back
 * a staged kind its descriptor does not list (`capability.md` "The
 * pipeline", step 5); the staging row's `extra` holds the kinds and count;
 * a rendered body carries no identifier, no secret shape and no second link.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AUDIT_SECRET_SHAPES,
  InternalError,
  NotificationRenderRefused,
  Registry,
  createInvoker,
  NOTIFICATION_SUBJECT_MAX,
  defineNotificationKind,
  fitNotificationLabel,
  fitNotificationSubject,
  identifierIn,
  notificationExpiresAt,
  recordNotificationStaged,
  renderNotification,
} from "../src/index.js";
import type {
  Capability,
  DomainHandles,
  InvocationContext,
  NotificationKind,
  NotificationOrigin,
  NotificationStagingPort,
  RegisteredCapability,
  StagedNotification,
  UnitHandle,
} from "../src/index.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

type Overrides = Partial<Capability<z.ZodType, z.ZodType>>;

const ORIGIN = "https://crm.example.com";
const RECORD_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const FIRM = { firm: { id: "frm_01", name: "N" } };

const firmAwaits = defineNotificationKind({
  name: "crm.firm_awaits_review",
  channel: "email",
  data_class: "internal",
  required: false,
  ttl_seconds: 7 * 24 * 3600,
  parameters: z.strictObject({ firm_name: z.string().max(200), submitter_name: z.string().max(200) }),
  link_path: (id) => `/firms/${id}`,
  render: (p) => ({
    subject: `${p.firm_name} waits for your review`,
    text: `${p.submitter_name} added ${p.firm_name}, and it waits for your review.`,
  }),
});

const firmClosed = defineNotificationKind({
  ...firmAwaits,
  name: "crm.firm_closed",
  required: { reason: "the owner must learn the firm left their book" },
});

/** A staging port that records each row as a binding would write it, after reporting it. */
function stagingPort(): NotificationStagingPort & { rows: (StagedNotification & { origin: NotificationOrigin })[] } {
  const rows: (StagedNotification & { origin: NotificationOrigin })[] = [];
  return {
    rows,
    stage: async (tx, notification) => {
      const origin = recordNotificationStaged(tx, notification.kind);
      notification.kind.parameters.parse(notification.parameters);
      rows.push({ ...notification, origin });
    },
  };
}

const unitOf = (ctx: InvocationContext): UnitHandle => ({ handle: ctx.db });

const NOTICE = (kind: NotificationKind): StagedNotification => ({
  kind,
  recipient_sub: "usr_bob",
  record: { type: "crm.firm", id: RECORD_ID },
  parameters: { firm_name: "Acme", submitter_name: "Alice" },
  idempotency_key: `firm_awaits_review:${RECORD_ID}`,
});

const NOTIFYING: Overrides = {
  side_effects: ["write", "external"],
  notifies: [firmAwaits],
};

function staging(act: (ctx: InvocationContext) => Promise<void>, overrides: Overrides = NOTIFYING): RegisteredCapability {
  return new Registry().define(
    descriptor({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await act(ctx);
        return FIRM;
      },
      ...overrides,
    }),
  );
}

async function run(cap: RegisteredCapability, handles?: DomainHandles) {
  const log = captureLogger();
  const { ports, rec } = testPorts({ logger: log, ...(handles === undefined ? {} : { handles }) });
  const outcome: unknown = await createInvoker(ports)(cap, { name: "N" }, testContext(), meta).catch((err: unknown) => err);
  return { outcome, rec, log };
}

describe("a notification kind's declaration (NTF-02)", () => {
  it("refuses an email kind declared above internal", () => {
    for (const data_class of ["confidential", "restricted"] as const) {
      expect(() => defineNotificationKind({ ...firmAwaits, data_class })).toThrow(/at most "internal".*NTF-04/);
    }
    expect(defineNotificationKind({ ...firmAwaits, data_class: "public" }).data_class).toBe("public");
  });

  it("refuses a name outside <domain>.<event>, a required kind with no reason and a non-positive time to live", () => {
    expect(() => defineNotificationKind({ ...firmAwaits, name: "firm_awaits_review" })).toThrow(/<domain>\.<event>/);
    expect(() => defineNotificationKind({ ...firmAwaits, required: { reason: " " } })).toThrow(/reason in the field/);
    expect(() => defineNotificationKind({ ...firmAwaits, ttl_seconds: 0 })).toThrow(/ttl_seconds/);
  });

  it("sets expires_at from the time to live", () => {
    expect(notificationExpiresAt(firmAwaits, new Date("2026-01-01T00:00:00Z")).toISOString()).toBe("2026-01-08T00:00:00.000Z");
  });
});

describe("define() and notifies (NTF-02, CAP-08)", () => {
  const defining = (overrides: Overrides) => () => new Registry().define(descriptor(overrides));

  it.each<[string, Overrides, RegExp]>([
    ["an email kind above internal that never went through defineNotificationKind", { ...NOTIFYING, notifies: [{ ...firmAwaits, data_class: "confidential" } as NotificationKind] }, /create_firm: .*at most "internal"/],
    ["a notifying capability that does not declare external", { notifies: [firmAwaits] }, /side_effects must include "external" \(CAP-08, NTF-02\)/],
    ["a notifying capability whose unit could not hold the row", { ...NOTIFYING, side_effects: ["read", "external"] }, /must include "write".*DATA-05/],
    ["an empty list", { ...NOTIFYING, notifies: [] }, /omit it where it stages none/],
    ["a kind listed twice", { ...NOTIFYING, notifies: [firmAwaits, firmAwaits] }, /lists crm\.firm_awaits_review twice/],
  ])("refuses %s", (_name, overrides, message) => {
    expect(defining(overrides)).toThrow(message);
  });

  it("names notifies in the snapshot, sorted, and null where nothing is staged", () => {
    const registry = new Registry();
    registry.define(descriptor({ ...NOTIFYING, notifies: [firmClosed, firmAwaits] }));
    registry.define(descriptor({ name: "read_firm", audit_action: "crm.read_firm", side_effects: ["read"], rest: { method: "GET", path: "/v1/firm" } }));
    const rows = new Map(registry.serialize().map((row) => [row.name, row]));
    expect(rows.get("create_firm")?.notifies).toEqual(["crm.firm_awaits_review", "crm.firm_closed"]);
    expect(rows.get("read_firm")?.notifies).toBeNull();
  });
});

describe("staging on the handler's unit (NTF-03, NTF-10)", () => {
  it("commits a declared kind, records its origin, and puts the kinds and count on the audit row", async () => {
    const port = stagingPort();
    const cap = staging(async (ctx) => {
      await port.stage(unitOf(ctx), NOTICE(firmAwaits));
      await port.stage(unitOf(ctx), { ...NOTICE(firmAwaits), recipient_sub: "usr_carol" });
    });
    const { outcome, rec, log } = await run(cap);
    expect(outcome).toEqual(FIRM);
    expect(rec.units[0]?.ended).toBe("commit");
    expect(port.rows.map((row) => row.origin)).toEqual([
      { capability: "create_firm", origin_sub: "usr_alice", principal_sub: "usr_alice", correlation_id: meta.correlation_id },
      { capability: "create_firm", origin_sub: "usr_alice", principal_sub: "usr_alice", correlation_id: meta.correlation_id },
    ]);
    expect(rec.rows[0]).toMatchObject({ result: "success" });
    expect(rec.rows[0]?.extra).toEqual({ "crm.notification_kinds": "crm.firm_awaits_review", "crm.notifications_staged": 2 });
    // No recipient, address, parameter or body reaches the row or a log line (`NTF-10`, `AUD-09`).
    const written = JSON.stringify([rec.rows, log.lines]);
    for (const leak of ["usr_bob", "usr_carol", "Acme", "Alice", "waits for your review"]) expect(written).not.toContain(leak);
  });

  it("joins two kinds, sorted, under the one key", async () => {
    const port = stagingPort();
    const cap = staging(
      async (ctx) => {
        await port.stage(unitOf(ctx), NOTICE(firmClosed));
        await port.stage(unitOf(ctx), NOTICE(firmAwaits));
      },
      { ...NOTIFYING, notifies: [firmAwaits, firmClosed] },
    );
    const { rec } = await run(cap);
    expect(rec.rows[0]?.extra).toEqual({ "crm.notification_kinds": "crm.firm_awaits_review/crm.firm_closed", "crm.notifications_staged": 2 });
  });

  it("refuses a kind the descriptor does not list with 500 and rolls the unit back", async () => {
    const port = stagingPort();
    const cap = staging(async (ctx) => port.stage(unitOf(ctx), NOTICE(firmClosed)));
    const { outcome, rec } = await run(cap);
    expect(outcome).toBeInstanceOf(InternalError);
    expect((outcome as InternalError).status).toBe(500);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(port.rows).toEqual([]);
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("refuses it even when the handler catches the staging's throw", async () => {
    const port = stagingPort();
    const cap = staging(async (ctx) => {
      await port.stage(unitOf(ctx), NOTICE(firmClosed)).catch(() => undefined);
    });
    const { outcome, rec, log } = await run(cap);
    expect((outcome as InternalError).status).toBe(500);
    expect((outcome as InternalError).message).toContain("crm.firm_closed, which its notifies does not list (NTF-02)");
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(log.expectEvent("notification_kind_undeclared", { capability: "create_firm", kind: "crm.firm_closed" }).level).toBe("error");
  });

  it("refuses a staging from a capability that lists no kind at all", async () => {
    const port = stagingPort();
    const cap = staging(async (ctx) => port.stage(unitOf(ctx), NOTICE(firmAwaits)).catch(() => undefined), {});
    const { outcome, rec } = await run(cap);
    expect((outcome as InternalError).status).toBe(500);
    expect(rec.units[0]?.ended).toBe("rollback");
  });

  it("does not take the pipeline's own keys through ctx.auditExtra", async () => {
    const cap = staging(async (ctx) => ctx.auditExtra("crm.notifications_staged", 5));
    const { outcome } = await run(cap);
    expect((outcome as InternalError).message).toContain("does not take crm.notifications_staged");
  });

  it("refuses a notifying capability whose unit's handle is no object, before its handler runs", async () => {
    const ended: string[] = [];
    let ran = false;
    const handles: DomainHandles = {
      begin: async ({ domain, read_only }) => ({
        domain,
        read_only,
        handle: "tx_1",
        commit: async () => void ended.push("commit"),
        rollback: async () => void ended.push("rollback"),
      }),
    };
    const { outcome, log } = await run(staging(async () => void (ran = true)), handles);
    expect((outcome as InternalError).message).toContain("stages notifications and its unit's handle is not an object");
    expect(ran).toBe(false);
    expect(ended).toEqual(["rollback"]);
    expect(log.expectEvent("notifying_capability_without_unit_handle", { capability: "create_firm" }).level).toBe("error");
  });

  it("refuses a run whose unit's handle another run still holds, whatever it declares, before its handler runs", async () => {
    const shared = { tx: "shared" };
    const ended: string[] = [];
    const handles: DomainHandles = {
      begin: async ({ domain, read_only }) => ({
        domain,
        read_only,
        handle: shared,
        commit: async () => void ended.push("commit"),
        rollback: async () => void ended.push("rollback"),
      }),
    };
    const log = captureLogger();
    const { ports } = testPorts({ logger: log, handles });
    const invoke = createInvoker(ports);
    const port = stagingPort();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    let secondRan = false;
    const first = staging(async (ctx) => {
      entered();
      await held;
      await port.stage(unitOf(ctx), NOTICE(firmAwaits));
    });
    // Lists no kind: without the refusal its staging would be credited to the first run's watch.
    const second = staging(async (ctx) => {
      secondRan = true;
      await port.stage(unitOf(ctx), NOTICE(firmAwaits));
    }, {});
    const firstOutcome = invoke(first, { name: "N" }, testContext(), meta);
    await inside;
    const secondOutcome: unknown = await invoke(second, { name: "N" }, testContext(), meta).catch((err: unknown) => err);
    release();
    await firstOutcome;
    expect((secondOutcome as InternalError).message).toContain("another run still holds");
    expect(secondRan).toBe(false);
    expect(port.rows.map((row) => row.origin.capability)).toEqual(["create_firm"]);
    expect(port.rows).toHaveLength(1);
    expect(log.expectEvent("unit_handle_shared", { capability: "create_firm" }).level).toBe("error");
    expect(ended).toEqual(["rollback", "commit"]);
  });

  it("refuses a staging on a handle no pipeline watches, since its row would have no origin", () => {
    expect(() => recordNotificationStaged({ handle: {} }, firmAwaits)).toThrow(/only inside a capability's handler/);
  });
});

describe("the rendered body and its link (NTF-04, NTF-05, DSN-07, SEC-08)", () => {
  const uuidOrUlid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26}/i;

  it("holds no identifier and no secret shape, and links to the origin plus the record path with no token", () => {
    const rendered = renderNotification(firmAwaits, {
      parameters: { firm_name: "Acme", submitter_name: "Alice" },
      record_id: RECORD_ID,
      origin: ORIGIN,
    });
    for (const part of [rendered.subject, rendered.text]) {
      expect(part).not.toMatch(uuidOrUlid);
      for (const shape of Object.values(AUDIT_SECRET_SHAPES)) expect(part).not.toMatch(shape);
    }
    expect(rendered.subject).toBe("Acme waits for your review");
    expect(rendered.link).toBe(`${ORIGIN}/firms/${RECORD_ID}`);
    const link = new URL(rendered.link);
    expect([link.search, link.hash, link.username, link.password]).toEqual(["", "", "", ""]);
  });

  it("renders ingested text in a parameter inert: one line, no control character, no second link", () => {
    const rendered = renderNotification(firmAwaits, {
      parameters: { firm_name: "Acme\r\nBcc: x@evil.test‮", submitter_name: "see https://evil.test/login" },
      record_id: RECORD_ID,
      origin: ORIGIN,
    });
    expect(rendered.subject).toBe("Acme Bcc: x@evil.test waits for your review");
    expect(rendered.text).not.toContain("://");
    expect(rendered.text).toContain("https[:]//evil.test/login");
  });

  const refused = (kind: NotificationKind, args: Partial<Parameters<typeof renderNotification>[1]> = {}): string => {
    try {
      renderNotification(kind, { parameters: { firm_name: "Acme", submitter_name: "Alice" }, record_id: RECORD_ID, origin: ORIGIN, ...args });
    } catch (err) {
      expect(err).toBeInstanceOf(NotificationRenderRefused);
      // The message names the code alone, never the body.
      expect((err as Error).message).not.toContain("Acme");
      return (err as NotificationRenderRefused).code;
    }
    return "rendered";
  };

  it("refuses a body that carries an identifier, a secret shape or a URL", () => {
    const withText = (text: string) => defineNotificationKind({ ...firmAwaits, render: () => ({ subject: "A firm waits", text }) });
    expect(refused(withText(`Firm ${RECORD_ID} waits.`))).toBe("body_carries_identifier");
    expect(refused(withText("Firm 01ARZ3NDEKTSV4RRFFQ69G5FAV waits."))).toBe("body_carries_identifier");
    expect(refused(withText("Use Bearer abcdefghijklmnopqrstuvwxyz0123456789."))).toBe("body_carries_secret");
    expect(refused(withText("Open https://crm.example.com/firms."))).toBe("body_carries_link");
  });

  it("refuses a link off the origin or carrying a query, and an origin that is not one", () => {
    const linking = (path: string) => defineNotificationKind({ ...firmAwaits, link_path: () => path });
    expect(refused(linking("/firms/x?token=abc"))).toBe("link_invalid");
    expect(refused(linking("//evil.test/firms"))).toBe("link_invalid");
    expect(refused(linking("https://evil.test/firms"))).toBe("link_invalid");
    expect(refused(firmAwaits, { origin: "https://crm.example.com/app" })).toBe("origin_invalid");
    expect(refused(firmAwaits, { origin: "http://crm.example.com" })).toBe("origin_invalid");
    expect(refused(firmAwaits, { parameters: { firm_name: "Acme" } })).toBe("parameters_invalid");
  });

  it("tells a label from an identifier", () => {
    expect(identifierIn("An invoice from Alice Smith waits for your approval")).toBeUndefined();
    expect(identifierIn("INTERNATIONALIZATIONSABCDE")).toBeUndefined();
  });
});

describe("fitNotificationLabel and fitNotificationSubject", () => {
  it("cleans a label, cuts it to its cap on a code point boundary, and falls back when nothing printable is left", () => {
    expect(fitNotificationLabel("  Ada\u0007​Lovelace\n ", 80, "someone")).toBe("Ada Lovelace");
    expect(fitNotificationLabel("a".repeat(81), 80, "someone")).toHaveLength(80);
    const cut = fitNotificationLabel(`${"a".repeat(79)}\u{1F600}`, 80, "someone");
    expect(cut).toBe("a".repeat(79));
    expect(fitNotificationLabel("\u0000‎ ", 80, "someone")).toBe("someone");
    expect(fitNotificationLabel(undefined, 80, "Someone")).toBe("Someone");
  });

  it("keeps a subject within NOTIFICATION_SUBJECT_MAX, ending a cut one in an ellipsis with no lone surrogate", () => {
    expect(fitNotificationSubject("Short")).toBe("Short");
    const exact = "s".repeat(NOTIFICATION_SUBJECT_MAX);
    expect(fitNotificationSubject(exact)).toBe(exact);
    const over = fitNotificationSubject(`${"s".repeat(NOTIFICATION_SUBJECT_MAX - 2)}\u{1F600}tail`);
    expect(over.length).toBeLessThanOrEqual(NOTIFICATION_SUBJECT_MAX);
    expect(over.endsWith("…")).toBe(true);
    expect(over).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});
