/**
 * The unit of work: the domain-bound handle (`DATA-05`), one transaction
 * (`DATA-14`) and the outbox that commits the audit row with the write
 * (`AUD-10`). ORDER and ATOMICITY are asserted: a row staged after commit
 * would satisfy "the row exists" while letting a retry mutate twice.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker } from "../src/index.js";
import { AuditEnvelopeRefused, createKernelAuditEmitter, createOutboxDrain, isAuditEnvelopeRefusal } from "../src/audit-client.js";
import type { AuditEnvelope, AuditEmitter } from "../src/index.js";
import type { StagedAuditRow } from "../src/audit-client.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const CANARY = "canary-7c1e-credential";

const define = (o: Parameters<typeof descriptor>[0] = {}) =>
  new Registry().define(descriptor(o));

/** A read, which gets the read-only handle. */
const reading = (o: Parameters<typeof descriptor>[0] = {}) =>
  define({
    name: "get_firm",
    audit_action: "crm.get_firm",
    side_effects: ["read"],
    input: z.strictObject({ name: z.string().max(200) }),
    output: z.object({ firm: z.object({ id: z.string(), name: z.string() }) }),
    ...o,
  });

describe("a schema that throws instead of reporting issues", () => {
  const throwing = z.string().max(200).transform(() => {
    throw new Error("transform blew up");
  });
  // A pipe out of a transform is not representable in an output's JSON Schema
  // projection (`define()` refuses it), so the output case throws from a
  // refinement: a throw from either propagates out of the parse the same way.
  const throwingRefinement = z.string().max(200).refine(() => {
    throw new Error("refinement blew up");
  });

  it("rolls the unit back and writes the error row when the output schema throws", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      output: z.object({ firm: z.object({ id: z.string(), name: throwingRefinement }) }),
    });
    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toThrow(
      "refinement blew up",
    );
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(rec.rows.map((r) => r.result)).toEqual(["error"]);
  });

  it("writes the error row when the input schema throws", async () => {
    const { ports, rec } = testPorts();
    const cap = define({ input: z.strictObject({ name: throwing }) });
    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toThrow(
      "transform blew up",
    );
    expect(rec.units).toHaveLength(0);
    expect(rec.rows.map((r) => r.result)).toEqual(["error"]);
  });
});

describe("DATA-05, the handle is selected per invocation", () => {
  it("opens exactly one unit per invocation and closes it", async () => {
    const { ports, rec } = testPorts();
    const invoke = createInvoker(ports);

    await invoke(define(), { name: "N" }, testContext(), meta);
    await invoke(define(), { name: "N" }, testContext(), meta);

    // `ARCH-21` forbids holding one unit open across invocations.
    expect(rec.units).toHaveLength(2);
    expect(rec.units.map((u) => u.ended)).toEqual(["commit", "commit"]);
  });

  it("binds the handle to the capability's DOMAIN, never to the app", async () => {
    const { ports, rec } = testPorts();
    // One app serves many domains (`ARCH-02`), so the handle follows the descriptor, not `app`.
    const cap = define({
      name: "approve_invoice",
      audit_action: "billing.approve_invoice",
      resource_type: "billing.invoice",
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);

    expect(ports.app).toBe("crm");
    expect(rec.units[0]?.domain).toBe("billing");
  });

  it("asks for the writable role for a write and for a destructive operation", async () => {
    // Destructive needs fresh claims (`AUTHZ-08`); `testContext()` already says `"fresh"`.
    const { ports, rec } = testPorts();
    const invoke = createInvoker(ports);

    await invoke(define(), { name: "N" }, testContext(), meta);
    await invoke(
      define({
        name: "delete_firm",
        audit_action: "crm.delete_firm",
        side_effects: ["destructive"],
        rate_limit: { per_principal: "5/minute" },
      }),
      { name: "N" },
      testContext(),
      meta,
    );

    expect(rec.units.map((u) => u.read_only)).toEqual([false, false]);
  });

  it("hands the handler that handle and no other", async () => {
    const { ports, rec } = testPorts();
    let seen: unknown;
    const cap = define({
      handler: async (_input: unknown, ctx: unknown) => {
        seen = (ctx as { db: unknown }).db;
        return { firm: { id: "frm_01", name: "N" } };
      },
    });
    await createInvoker(ports)(cap, { name: "N" }, testContext(), meta);
    expect(seen).toBe(rec.units[0]?.handle);
  });

  it("refuses a write when no handle provider is wired", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ handles: undefined, logger: log });

    // An unwired port is not "one role is fine", as an absent relation store is not "everyone is related".
    await expect(
      createInvoker(ports)(define(), { name: CANARY }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error", status: 500 });

    log.expectEvent("write_without_domain_handle");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("gives back a key the refusal claimed, rather than holding it for the lease", async () => {
    // This refusal is after step 4a, so it must release the claimed key for a retry within the lease.
    const { ports, rec } = testPorts({ handles: undefined });

    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), {
        ...meta,
        idempotency_key: "key_unwired",
      }),
    ).rejects.toMatchObject({ code: "internal_error", status: 500 });

    expect(rec.keys).toEqual([
      expect.objectContaining({ op: "claim", key: "key_unwired" }),
      expect.objectContaining({ op: "release", key: "key_unwired" }),
    ]);
  });

  it("still serves a read with no handle provider wired", async () => {
    const { ports, rec } = testPorts({ handles: undefined });
    await expect(
      createInvoker(ports)(reading(), { name: "N" }, testContext(), meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });
    expect(rec.units).toHaveLength(0);
  });

  it("refuses a write handed a handle the provider itself calls read-only", async () => {
    const log = captureLogger();
    const { ports } = testPorts({ logger: log });
    ports.handles = {
      begin: async ({ domain }) => ({
        domain,
        read_only: true,
        handle: { uow: "wrong" },
        commit: async () => {},
        rollback: async () => {},
      }),
    };

    await expect(
      createInvoker(ports)(define(), { name: CANARY }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error" });
    log.expectEvent("read_only_handle_for_write");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });
});

describe("AUD-10, the audit row commits with the business write", () => {
  it("stages the success row INSIDE the unit and commits after", async () => {
    const order: string[] = [];
    const { ports, rec } = testPorts();
    const outbox = ports.outbox;
    ports.outbox = {
      stage: async (args) => {
        order.push(args.unit === undefined ? "stage_unattached" : "stage_in_unit");
        await outbox?.stage(args);
      },
    };
    const handles = ports.handles;
    ports.handles = {
      begin: async (args) => {
        const unit = await handles!.begin(args);
        return {
          ...unit,
          commit: async () => {
            order.push("commit");
            await unit.commit();
          },
          rollback: async () => {
            order.push("rollback");
            await unit.rollback();
          },
        };
      },
    };

    await createInvoker(ports)(define(), { name: "N" }, testContext(), meta);

    // Staged then committed: reversed, a failed stage leaves a write with no evidence.
    expect(order).toEqual(["stage_in_unit", "commit"]);
    expect(rec.staged).toHaveLength(1);
    expect(rec.staged[0]?.atomic).toBe(true);
  });

  it("stages a READ's row unattached, because there is no write beside it", async () => {
    const { ports, rec } = testPorts();
    await createInvoker(ports)(reading(), { name: "N" }, testContext(), meta);
    expect(rec.units[0]?.read_only).toBe(true);
    expect(rec.staged[0]?.atomic).toBe(false);
  });

  it("stages a DENIAL unattached and opens no unit at all", async () => {
    const { ports, rec } = testPorts();
    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext({ scopes: [] }), meta),
    ).rejects.toMatchObject({ code: "forbidden" });

    expect(rec.units).toHaveLength(0);
    expect(rec.staged).toHaveLength(1);
    expect(rec.staged[0]?.atomic).toBe(false);
    expect(rec.staged[0]?.envelope.result).toBe("denied");
  });

  it("rolls the write back when the audit row cannot be staged", async () => {
    const { ports, rec } = testPorts();
    let staged = 0;
    ports.outbox = {
      stage: async ({ envelope, unit }) => {
        staged += 1;
        rec.staged.push({ envelope, atomic: unit !== undefined });
        if (unit !== undefined) throw new Error("outbox table is gone");
        rec.rows.push(envelope);
      },
    };

    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/outbox table is gone/);

    // The write does not survive a lost audit row, so a retry has nothing to duplicate.
    expect(rec.units[0]?.ended).toBe("rollback");
    // The failed in-unit stage, plus the error row that cannot ride the failed transaction.
    expect(staged).toBe(2);
    expect(rec.rows.at(-1)).toMatchObject({ result: "error" });
  });

  it("rolls back and audits when the commit itself fails", async () => {
    const { ports, rec } = testPorts();
    const handles = ports.handles;
    ports.handles = {
      begin: async (args) => {
        const unit = await handles!.begin(args);
        return {
          ...unit,
          commit: async () => {
            throw new Error("serialization failure");
          },
        };
      },
    };

    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/serialization failure/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("rolls back on a handler throw and audits the mapped code", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => Promise.reject(new Error("the domain said no")),
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toThrow(/said no/);
    expect(rec.units[0]?.ended).toBe("rollback");
    expect(rec.staged[0]?.atomic).toBe(false);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });

  it("rolls back when the handler's own output fails its schema", async () => {
    const { ports, rec } = testPorts();
    const cap = define({
      handler: async () => ({ firm: { id: 7, name: "wrong type" } }) as never,
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error" });

    // A response the platform will not return is not a state it should keep.
    expect(rec.units[0]?.ended).toBe("rollback");
  });

  it("does not let a failing rollback replace the error the caller needs", async () => {
    const log = captureLogger();
    const { ports } = testPorts({ logger: log });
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
      createInvoker(ports)(cap, { name: CANARY }, testContext(), meta),
    ).rejects.toThrow(/said no/);
    log.expectEvent("unit_rollback_failed");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("refuses a write with no outbox rather than emitting after the commit", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ outbox: undefined, logger: log });

    await expect(
      createInvoker(ports)(define(), { name: CANARY }, testContext(), meta),
    ).rejects.toMatchObject({ code: "internal_error" });
    log.expectEvent("write_without_audit_outbox");
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);

    // The refusal's own row lands synchronously: a refused invocation is an invocation (`AUD-03`).
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "internal_error" });
  });
});

describe("the scheduled drain", () => {
  const row = (id: string, staged_at: string): StagedAuditRow => ({
    id,
    staged_at,
    envelope: { id, action: "crm.create_firm", request: { correlation_id: "cor_01" }, input: { secret: CANARY } } as
      unknown as AuditEnvelope,
  });

  /** Rows staged one second apart from 18:50:00, oldest first. */
  const staged = (count: number): StagedAuditRow[] =>
    Array.from({ length: count }, (_, i) =>
      row(`aud_${String(i + 1).padStart(3, "0")}`, new Date(Date.parse("2026-05-08T18:50:00.000Z") + i * 1000).toISOString()),
    );

  /**
   * An outbox that keeps the reader's contract: `pending` serves the
   * undelivered, unquarantined rows oldest first, so a marked row leaves it.
   */
  function drainPorts(
    rows: StagedAuditRow[],
    emitter?: AuditEmitter,
    options: { batch?: number; runBudgetMs?: number; now?: () => Date } = {},
  ) {
    const sent: string[] = [];
    const marked: string[] = [];
    const quarantined: Array<{ id: string; status: number }> = [];
    const reads: number[] = [];
    const log = captureLogger();
    const out = (id: string): boolean => marked.includes(id) || quarantined.some((q) => q.id === id);
    const drain = createOutboxDrain({
      outbox: {
        pending: async (limit) => {
          reads.push(limit);
          return rows.filter((r) => !out(r.id)).slice(0, limit);
        },
        markDelivered: async (id) => {
          marked.push(id);
        },
        markQuarantined: async (id, status) => {
          quarantined.push({ id, status });
        },
        quarantineBacklog: async () => {
          const set = rows.filter((r) => quarantined.some((q) => q.id === r.id));
          return { count: set.length, oldest_staged_at: set[0]?.staged_at ?? null };
        },
      },
      emitter: emitter ?? {
        emit: async (envelope) => {
          sent.push(envelope.id);
        },
      },
      logger: log,
      now: options.now ?? (() => new Date("2026-05-08T18:55:00.000Z")),
      ...(options.batch === undefined ? {} : { batch: options.batch }),
      ...(options.runBudgetMs === undefined ? {} : { runBudgetMs: options.runBudgetMs }),
    });
    return { drain, sent, marked, quarantined, reads, log };
  }

  /** A clock at 18:55:00 that each emit moves on by `step` seconds. */
  function steppingClock(step: number) {
    let at = Date.parse("2026-05-08T18:55:00.000Z");
    const sent: string[] = [];
    return {
      sent,
      now: () => new Date(at),
      emitter: {
        emit: async (envelope: AuditEnvelope) => {
          sent.push(envelope.id);
          at += step * 1000;
        },
      } satisfies AuditEmitter,
    };
  }

  it("delivers in order and marks each row only after the kernel took it", async () => {
    const order: string[] = [];
    const rows = [
      row("aud_001", "2026-05-08T18:54:00.000Z"),
      row("aud_002", "2026-05-08T18:54:30.000Z"),
    ];
    const drain = createOutboxDrain({
      outbox: {
        pending: async () => rows,
        markDelivered: async (id) => {
          order.push(`mark ${id}`);
        },
        markQuarantined: async () => {},
        quarantineBacklog: async () => ({ count: 0, oldest_staged_at: null }),
      },
      emitter: {
        emit: async (envelope) => {
          order.push(`emit ${envelope.id}`);
        },
      },
      logger: { internal: () => {} },
      now: () => new Date("2026-05-08T18:55:00.000Z"),
    });

    const report = await drain();

    // Mark-then-emit would be at-most-once; `AUD-10` prefers repeating a row to losing one.
    expect(order).toEqual(["emit aud_001", "mark aud_001", "emit aud_002", "mark aud_002"]);
    expect(report.delivered).toBe(2);
  });

  it("reports the age of the oldest row still waiting when the run ends, not of the first row it read", async () => {
    const clock = steppingClock(1);
    const { drain, log } = drainPorts(
      [row("aud_001", "2026-05-08T18:50:00.000Z"), row("aud_002", "2026-05-08T18:54:00.000Z")],
      clock.emitter,
      { now: clock.now, runBudgetMs: 1000 },
    );
    const report = await drain();
    expect(report).toMatchObject({ delivered: 1, oldest_lag_seconds: 61 });
    log.expectEvent("audit_outbox_drained", { delivered: 1, oldest_lag_seconds: 61 });
  });

  it("keeps taking batches while one comes back full, in staging order, until the outbox is empty", async () => {
    const rows = staged(250);
    const { drain, sent, marked, log } = drainPorts(rows);

    const report = await drain();

    expect(sent).toEqual(rows.map((r) => r.id));
    expect(marked).toEqual(rows.map((r) => r.id));
    expect(report).toEqual({
      delivered: 250,
      oldest_lag_seconds: 0,
      quarantined: 0,
      quarantine_backlog: 0,
      quarantine_oldest_seconds: 0,
    });
    log.expectEvent("audit_outbox_drained", { delivered: 250, pending: 250, oldest_lag_seconds: 0 });
  });

  it("moves on past a batch that is full only because of rows it quarantined, offering each refused row once", async () => {
    const rows = staged(5);
    const offered: string[] = [];
    const { drain, marked, quarantined } = drainPorts(
      rows,
      {
        emit: async (envelope) => {
          offered.push(envelope.id);
          if (envelope.id === "aud_001" || envelope.id === "aud_002") throw new AuditEnvelopeRefused(422, "action crm.create_firm");
        },
      },
      { batch: 2 },
    );

    const report = await drain();

    expect(offered).toEqual(["aud_001", "aud_002", "aud_003", "aud_004", "aud_005"]);
    expect(quarantined).toEqual([
      { id: "aud_001", status: 422 },
      { id: "aud_002", status: 422 },
    ]);
    expect(marked).toEqual(["aud_003", "aud_004", "aud_005"]);
    expect(report).toMatchObject({ delivered: 3, quarantined: 2, quarantine_backlog: 2, oldest_lag_seconds: 0 });
  });

  it("ends the whole run at the first failure about the path, in a later batch, and logs the failed row's age", async () => {
    const rows = staged(5);
    const offered: string[] = [];
    const { drain, marked, log } = drainPorts(
      rows,
      {
        emit: async (envelope) => {
          offered.push(envelope.id);
          if (envelope.id === "aud_003") throw new Error("kernel audit endpoint unreachable");
        },
      },
      { batch: 2 },
    );

    await expect(drain()).rejects.toThrow(/unreachable/);
    expect(offered).toEqual(["aud_001", "aud_002", "aud_003"]);
    expect(marked).toEqual(["aud_001", "aud_002"]);
    expect(log.lines).toHaveLength(1);
    // aud_003 was staged at 18:50:02 and is the oldest row left.
    log.expectEvent("audit_outbox_drain_failed", { delivered: 2, quarantined: 0, pending: 4, oldest_lag_seconds: 298 });
  });

  it("starts no row past the default run budget of 30 s, so a run ends inside a one-minute schedule", async () => {
    const rows = staged(250);
    const clock = steppingClock(1);
    const { drain, marked } = drainPorts(rows, clock.emitter, { now: clock.now });

    const report = await drain();

    // One emit a second: rows started at 0 s to 29 s; the 31st would start at 30 s.
    expect(clock.sent).toHaveLength(30);
    expect(marked).toEqual(rows.slice(0, 30).map((r) => r.id));
    // aud_031, staged 18:50:30, is the oldest row left when the run ends at 18:55:30.
    expect(report).toMatchObject({ delivered: 30, oldest_lag_seconds: 300 });
  });

  it("takes a run budget as an override", async () => {
    const clock = steppingClock(1);
    const { drain } = drainPorts(staged(250), clock.emitter, { now: clock.now, runBudgetMs: 5000 });
    expect(await drain()).toMatchObject({ delivered: 5 });
    expect(clock.sent).toHaveLength(5);
  });

  it("ends the run when a read offers a row it already handled, so a reader that serves marked rows cannot loop it", async () => {
    const rows = staged(2);
    const offered: string[] = [];
    const drain = createOutboxDrain({
      outbox: {
        // Breaks the reader's contract: delivered rows are served again.
        pending: async (limit) => rows.slice(0, limit),
        markDelivered: async () => {},
        markQuarantined: async () => {},
        quarantineBacklog: async () => ({ count: 0, oldest_staged_at: null }),
      },
      emitter: {
        emit: async (envelope) => {
          offered.push(envelope.id);
        },
      },
      logger: { internal: () => {} },
      now: () => new Date("2026-05-08T18:55:00.000Z"),
      batch: 2,
    });

    expect(await drain()).toMatchObject({ delivered: 2 });
    expect(offered).toEqual(["aud_001", "aud_002"]);
  });

  it("reports zero lag and delivers nothing when the outbox is empty", async () => {
    const { drain, sent } = drainPorts([]);
    expect(await drain()).toEqual({
      delivered: 0,
      oldest_lag_seconds: 0,
      quarantined: 0,
      quarantine_backlog: 0,
      quarantine_oldest_seconds: 0,
    });
    expect(sent).toEqual([]);
  });

  it("stops at the first failure and leaves the rest for the next run", async () => {
    const { drain, marked } = drainPorts(
      [
        row("aud_001", "2026-05-08T18:54:00.000Z"),
        row("aud_002", "2026-05-08T18:54:10.000Z"),
        row("aud_003", "2026-05-08T18:54:20.000Z"),
      ],
      {
        emit: async (envelope) => {
          if (envelope.id === "aud_002") throw new Error("kernel audit endpoint unreachable");
        },
      },
    );

    // Continuing past a failure fills gaps out of order and misreports lag.
    await expect(drain()).rejects.toThrow(/unreachable/);
    expect(marked).toEqual(["aud_001"]);
  });

  it("logs the lag on a run that failed halfway, which is the run that matters", async () => {
    const { drain, log } = drainPorts([row("aud_001", "2026-05-08T18:54:00.000Z")], {
      emit: async () => Promise.reject(new Error("kernel audit endpoint unreachable")),
    });

    await expect(drain()).rejects.toThrow(/unreachable/);
    // Its own event, so an alert on it never fires on a short clean run (`OBS-05h`).
    expect(log.lines).toHaveLength(1);
    log.expectEvent("audit_outbox_drain_failed", {
      delivered: 0,
      quarantined: 0,
      pending: 1,
      oldest_lag_seconds: 60,
      error_name: "Error",
      error_message: "kernel audit endpoint unreachable",
    });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("logs a clean run as drained, with its counts", async () => {
    const { drain, log } = drainPorts([row("aud_001", "2026-05-08T18:54:00.000Z")]);
    await drain();
    expect(log.lines.map((l) => ({ event: l.event, fields: l.fields }))).toEqual([
      {
        event: "audit_outbox_drained",
        fields: {
          delivered: 1,
          quarantined: 0,
          pending: 1,
          oldest_lag_seconds: 0,
          quarantine_backlog: 0,
          quarantine_oldest_seconds: 0,
        },
      },
    ]);
  });

  it("quarantines a row the kernel refuses for its content and delivers the rows behind it", async () => {
    const { drain, marked, quarantined, log } = drainPorts(
      [
        row("aud_001", "2026-05-08T18:54:00.000Z"),
        row("aud_002", "2026-05-08T18:54:10.000Z"),
        row("aud_003", "2026-05-08T18:54:20.000Z"),
      ],
      {
        emit: async (envelope) => {
          if (envelope.id === "aud_002") throw new AuditEnvelopeRefused(422, "action crm.create_firm");
        },
      },
    );

    const report = await drain();

    expect(marked).toEqual(["aud_001", "aud_003"]);
    expect(quarantined).toEqual([{ id: "aud_002", status: 422 }]);
    expect(report).toEqual({
      delivered: 2,
      oldest_lag_seconds: 0,
      quarantined: 1,
      quarantine_backlog: 1,
      quarantine_oldest_seconds: 50,
    });
    // Error level, identifiers only: each quarantined row is a gap in the kernel log.
    expect(log.lines[0]?.fields).toEqual({
      audit_id: "aud_002",
      action: "crm.create_firm",
      status: 422,
      correlation_id: "cor_01",
      staged_at: "2026-05-08T18:54:10.000Z",
    });
    log.expectEvent("audit_outbox_quarantined", { audit_id: "aud_002", status: 422 });
    expect(log.lines[0]?.level).toBe("error");
    expect(log.lines[1]?.event).toBe("audit_outbox_drained");
    log.expectEvent("audit_outbox_drained", { quarantine_backlog: 1 });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("reports a quarantine backlog left by earlier runs on a clean one", async () => {
    const logs: Array<{ event: string; fields: Record<string, string | number | boolean> }> = [];
    const drain = createOutboxDrain({
      outbox: {
        pending: async () => [],
        markDelivered: async () => {},
        markQuarantined: async () => {},
        quarantineBacklog: async () => ({ count: 2, oldest_staged_at: "2026-05-08T18:45:00.000Z" }),
      },
      emitter: { emit: async () => {} },
      logger: { internal: (event, fields) => logs.push({ event, fields }) },
      now: () => new Date("2026-05-08T18:55:00.000Z"),
    });
    expect(await drain()).toMatchObject({ quarantine_backlog: 2, quarantine_oldest_seconds: 600 });
    expect(logs[0]).toMatchObject({ fields: { quarantine_backlog: 2, quarantine_oldest_seconds: 600 } });
  });

  it("logs a failed outbox read as a drain failure and rethrows it", async () => {
    const logs: Array<{ event: string; fields: Record<string, string | number | boolean> }> = [];
    const drain = createOutboxDrain({
      outbox: {
        pending: async () => Promise.reject(new Error("connection refused")),
        markDelivered: async () => {},
        markQuarantined: async () => {},
        quarantineBacklog: async () => ({ count: 0, oldest_staged_at: null }),
      },
      emitter: { emit: async () => {} },
      logger: { internal: (event, fields) => logs.push({ event, fields }) },
      now: () => new Date("2026-05-08T18:55:00.000Z"),
    });
    await expect(drain()).rejects.toThrow(/connection refused/);
    expect(logs).toEqual([
      {
        event: "audit_outbox_drain_failed",
        fields: {
          delivered: 0,
          quarantined: 0,
          pending: 0,
          oldest_lag_seconds: 0,
          error_name: "Error",
          error_message: "connection refused",
        },
      },
    ]);
  });
});

describe("the kernel audit emitter's refusals", () => {
  // A whole envelope: the emitter refuses one the shared ingest schema refuses before sending it.
  const envelope: AuditEnvelope = {
    id: "aud_001",
    ts: "2026-05-08T18:54:00.123Z",
    app: "crm",
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    action: "crm.create_firm",
    result: "success",
    surface: "rest",
    principal: { sub: "usr_alice", type: "user", jti: "tok_real_01" },
    acting_for: { sub: "usr_alice", type: "user" },
    resource: { type: "crm.firm", id: "frm_01" },
    request: { id: "req_1", correlation_id: "cor_01" },
  };

  const emitterAnswering = (status: number) =>
    createKernelAuditEmitter({
      endpoint: "https://kernel.example/v1/audit",
      serviceToken: async () => "tok",
      logger: captureLogger(),
      fetch: async () => new Response("{}", { status }),
    });

  it("names a refusal of the envelope's own content, which the drain quarantines", async () => {
    for (const status of [400, 413, 422]) {
      const err = await emitterAnswering(status).emit(envelope).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(AuditEnvelopeRefused);
      expect((err as AuditEnvelopeRefused).status).toBe(status);
      expect(isAuditEnvelopeRefusal(status)).toBe(true);
    }
  });

  it("keeps every failure about the path a plain error, which stops the drain in order", async () => {
    for (const status of [401, 403, 404, 409, 429, 500, 503]) {
      const err = await emitterAnswering(status).emit(envelope).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(Error);
      expect(err, String(status)).not.toBeInstanceOf(AuditEnvelopeRefused);
      expect(isAuditEnvelopeRefusal(status)).toBe(false);
    }
  });

  it("resolves on success", async () => {
    await expect(emitterAnswering(201).emit(envelope)).resolves.toBeUndefined();
  });

  it("fails as a plain error when the kernel never answers: the deadline waits it out (AUTHZ-08)", async () => {
    // A fetch that settles only on abort: without the deadline this emit would hang the call behind it.
    const never: typeof globalThis.fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject((init?.signal as AbortSignal).reason));
      });
    const log = captureLogger();
    const err = await createKernelAuditEmitter({
      endpoint: "https://kernel.example/v1/audit",
      serviceToken: async () => "tok",
      timeoutMs: 20,
      logger: log,
      fetch: never,
    }).emit(envelope).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AuditEnvelopeRefused);
    expect(err).toMatchObject({ name: "OutboundCallFailed", reason: "timeout" });
    // The required logger is where the failed attempt shows (`ARCH-21b`).
    log.expectEvent("outbound_call_failed", { method: "POST", target: "kernel_audit", reason: "timeout" });
  });
});
