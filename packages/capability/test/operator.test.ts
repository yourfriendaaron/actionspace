/**
 * The operator entry point, for the composition root that runs as the
 * administrator before any kernel token exists (`apps/kernel/src/cold-start.ts`).
 * The bootstrap mint is reachable via `./operator`; the package root exports
 * no mint (the `AuthzContext` brand's containment; `src/surfaces/` must not
 * import this subpath); and the bootstrap carries `token: null`, never a
 * fabricated `tok_…` (`AUD-06a`, `AUD-06d`). A forwarding surface (`rest`,
 * `mcp`, `ui`), and every surface of an app that is not the kernel, refuses
 * the `operator:` namespace: only the kernel's in-process caller on `cli` or
 * `job` writes those rows.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import * as pkg from "../src/index.js";
import * as testingSubpath from "../src/testing.js";
import { Registry, createInvoker } from "../src/index.js";
import { operatorContext, operatorResultLine, runInOneUnit, writeSealedSecret } from "../src/operator.js";
import type { OperatorContext, OperatorFields, OperatorSession } from "../src/operator.js";
import { buildAuthzContext, captureLogger } from "../src/testing.js";
import type { AuthzContext, AuthzFields, Surface } from "../src/index.js";
import { InvalidToken } from "../src/errors.js";
import { mountRest } from "../src/surfaces/rest.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

/** Off by default: when set, the next sealed write's handle fails at that step. */
const failing = vi.hoisted(() => ({ step: undefined as "writeFile" | "sync" | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      const step = failing.step;
      if (step === undefined) return handle;
      failing.step = undefined;
      return new Proxy(handle, {
        get(target, key) {
          if (key === step) return async () => { throw Object.assign(new Error(`injected ${step} failure`), { code: "EIO" }); };
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
});

/** The bootstrap runs in process, from the composition root's command line. */
const cli = { ...meta, surface: "cli" as const };

function fields(): OperatorFields {
  return {
    // A reserved operator identity: no kernel subject or token exists yet.
    principal: { sub: "operator:test-bootstrap", type: "service" },
    acting_for: { sub: "operator:test-bootstrap", type: "service" },
    roles: ["kernel.admin"],
    scopes: ["kernel:bootstrap.run"],
    claims: "fresh",
    // `null` says no kernel token exists yet (`AUD-06d`).
    token: null,
  };
}

describe("operatorContext", () => {
  it("brands the fields it is handed, as a pass-through with nothing added", () => {
    const input = fields();
    const ctx: OperatorContext = operatorContext(input);
    expect(ctx).toBe(input);
    expect(Object.keys(ctx).sort()).toEqual(Object.keys(input).sort());
    // Present and `null`, not omitted: an audit row needs the field.
    expect(ctx.token).toBeNull();
  });

  it("freezes the structures the pipeline reads later", () => {
    // Read off the fields object: reading `roles` off a context is what `no-role-gate` stops (`AUTHZ-03`).
    const input = fields();
    operatorContext(input);
    expect(Object.isFrozen(input.principal)).toBe(true);
    expect(Object.isFrozen(input.acting_for)).toBe(true);
    expect(Object.isFrozen(input.roles)).toBe(true);
    expect(Object.isFrozen(input.scopes)).toBe(true);
  });

  it("reaches the pipeline's audit row as a null token id, not a placeholder", async () => {
    const { ports, rec } = testPorts({ app: "kernel" });
    const cap = new Registry().define(
      descriptor({
        required_scope: "kernel:bootstrap.run",
        audit_action: "kernel.register_client",
        resource_type: "kernel.client",
      }),
    );

    await createInvoker(ports)(
      cap,
      { name: "first-client" },
      operatorContext(fields()),
      cli,
    );

    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]?.result).toBe("success");
    expect(rec.rows[0]?.principal).toEqual({
      sub: "operator:test-bootstrap",
      type: "service",
      jti: null,
    });
  });

  it("is reachable from ./operator and not from the package root", () => {
    expect(typeof operatorContext).toBe("function");
    expect(Object.keys(pkg)).not.toContain("operatorContext");
    expect(Object.keys(pkg)).not.toContain("buildAuthzContext");
    expect(Object.keys(pkg)).not.toContain("buildOperatorContext");
    // The test-only subpath keeps its own authenticated mint.
    expect(Object.keys(testingSubpath)).toContain("buildAuthzContext");
  });

  it("keeps the authenticated shape refusing a null token id (AUD-06a)", () => {
    // A type error: the `@ts-expect-error` is the assertion, checked by `tsconfig.test.json`.
    const forged: AuthzFields = {
      principal: { sub: "usr_alice", type: "user" },
      acting_for: { sub: "usr_alice", type: "user" },
      roles: [],
      scopes: [],
      claims: "fresh",
      // @ts-expect-error — a null jti belongs to the bootstrap, not the verified path.
      token: { jti: null, iss: "i", aud: "a", exp: 1 },
    };
    // Never called: building the rejected object would need the cast the signature prevents.
    expect(typeof buildAuthzContext).toBe("function");
    void forged;
  });
});

describe("a forwarding surface refuses the operator namespace (AUD-06d)", () => {
  const bootstrap = () =>
    new Registry().define(
      descriptor({
        required_scope: "kernel:bootstrap.run",
        audit_action: "kernel.register_client",
        resource_type: "kernel.client",
      }),
    );
  /** A verified token whose subject claims the reserved namespace. */
  const forgedSubject = (): AuthzContext =>
    testContext({
      principal: { sub: "operator:audit-ops", type: "service" },
      acting_for: { sub: "operator:audit-ops", type: "service" },
      scopes: ["kernel:bootstrap.run"],
    });

  // In the kernel, so the forwarding-surface refusal is proven on its own, apart from an app's.
  it.each(["rest", "mcp", "ui"] as const)("the pipeline refuses an operator context on %s and writes no row", async (surface) => {
    const { ports, rec } = testPorts({ app: "kernel" });
    const refusal = createInvoker(ports)(bootstrap(), { name: "x" }, operatorContext(fields()), { ...meta, surface });
    await expect(refusal).rejects.toMatchObject({ code: "invalid_token", reason: "operator_namespace" });
    await expect(refusal).rejects.toBeInstanceOf(InvalidToken);
    expect(rec.rows).toEqual([]);
  });

  it.each(["rest", "mcp", "ui"] as const)("the pipeline refuses a token-bearing operator: subject on %s", async (surface) => {
    const { ports, rec } = testPorts({ app: "kernel" });
    await expect(
      createInvoker(ports)(bootstrap(), { name: "x" }, forgedSubject(), { ...meta, surface }),
    ).rejects.toMatchObject({ code: "invalid_token", reason: "operator_namespace" });
    expect(rec.rows).toEqual([]);
  });

  it("refuses an operator: effective subject under delegation", async () => {
    const { ports, rec } = testPorts({ app: "kernel" });
    const ctx = testContext({
      acting_for: { sub: "operator:cold-start", type: "service" },
      scopes: ["kernel:bootstrap.run"],
    });
    await expect(createInvoker(ports)(bootstrap(), { name: "x" }, ctx, meta)).rejects.toMatchObject({
      reason: "operator_namespace",
    });
    expect(rec.rows).toEqual([]);
  });

  it.each(["cli", "job"] as const satisfies readonly Surface[])("leaves the kernel's in-process %s surface to the operator", async (surface) => {
    const { ports, rec } = testPorts({ app: "kernel" });
    await createInvoker(ports)(bootstrap(), { name: "x" }, operatorContext(fields()), { ...meta, surface });
    expect(rec.rows.map((row) => [row.surface, row.principal.sub, row.principal.jti])).toEqual([
      [surface, "operator:test-bootstrap", null],
    ]);
  });

  // The bug: an app's tokenless cli or job call committed its write and staged
  // a row with a null `jti`, which the kernel refuses, so it quarantined forever.
  describe("an app that is not the kernel refuses it on every surface, before the handler runs", () => {
    const write = () => {
      const ran: string[] = [];
      const cap = new Registry().define(
        descriptor({
          handler: async (input: unknown) => {
            ran.push((input as { name: string }).name);
            return { firm: { id: "frm_01", name: "x" } };
          },
        }),
      );
      return { cap, ran };
    };
    const appOperator = (): OperatorContext =>
      operatorContext({ ...fields(), principal: { sub: "operator:crm-ops", type: "service" }, acting_for: { sub: "operator:crm-ops", type: "service" }, scopes: ["crm:firm.create"] });

    it.each(["cli", "job", "rest", "mcp", "ui"] as const satisfies readonly Surface[])("a tokenless context on %s", async (surface) => {
      const { ports, rec } = testPorts();
      const { cap, ran } = write();
      await expect(createInvoker(ports)(cap, { name: "x" }, appOperator(), { ...meta, surface })).rejects.toMatchObject({
        code: "invalid_token",
        reason: "operator_namespace",
      });
      expect(ran).toEqual([]);
      expect(rec.rows).toEqual([]);
      expect(rec.staged).toEqual([]);
    });

    it("a tokenless context under a subject outside the operator: namespace", async () => {
      const { ports, rec } = testPorts();
      const { cap, ran } = write();
      const ctx = operatorContext({ ...fields(), principal: { sub: "usr_alice", type: "user" }, acting_for: { sub: "usr_alice", type: "user" }, scopes: ["crm:firm.create"] });
      await expect(createInvoker(ports)(cap, { name: "x" }, ctx, { ...meta, surface: "job" })).rejects.toMatchObject({ reason: "operator_namespace" });
      expect(ran).toEqual([]);
      expect(rec.rows).toEqual([]);
    });

    it.each(["cli", "job"] as const satisfies readonly Surface[])("a token-bearing operator: subject on %s", async (surface) => {
      const { ports, rec } = testPorts();
      const { cap, ran } = write();
      const ctx = testContext({ principal: { sub: "operator:crm-ops", type: "service" }, acting_for: { sub: "operator:crm-ops", type: "service" } });
      await expect(createInvoker(ports)(cap, { name: "x" }, ctx, { ...meta, surface })).rejects.toMatchObject({ reason: "operator_namespace" });
      expect(ran).toEqual([]);
      expect(rec.rows).toEqual([]);
    });

    it("a tokenless read that writes no audit row", async () => {
      const { ports, rec } = testPorts();
      let ran = false;
      const read = new Registry().define(
        descriptor({
          side_effects: ["read"],
          data_class: "internal",
          audit: "none",
          handler: async () => {
            ran = true;
            return { firm: { id: "frm_01", name: "x" } };
          },
        }),
      );
      const ctx = operatorContext({ ...fields(), scopes: ["crm:firm.create"] });
      await expect(createInvoker(ports)(read, { name: "x" }, ctx, { ...meta, surface: "cli" })).rejects.toMatchObject({ reason: "operator_namespace" });
      expect(ran).toBe(false);
      expect(rec.rows).toEqual([]);
    });
  });

  // The bug: an app's capability under a `kernel.` action staged rows the kernel's ingest refuses with 422, quarantined forever.
  describe("an app that is not the kernel refuses a capability whose audit action is in the kernel. namespace", () => {
    // CAP-27 already refuses a `kernel.` action over another domain's resource type, so the gap is a `kernel.` resource type.
    const kernelActioned = (fields: { audit_action?: string }) => {
      const ran: string[] = [];
      const registry = new Registry();
      const cap = registry.define(
        descriptor({
          resource_type: "kernel.firm",
          // An undefined audit_action clears the helper's `crm.` default, so the action derives from resource_type.
          ...({ audit_action: fields.audit_action } as { audit_action?: string }),
          handler: async (input: unknown) => {
            ran.push((input as { name: string }).name);
            return { firm: { id: "frm_01", name: "x" } };
          },
        }),
      );
      return { registry, cap, ran };
    };

    it.each([
      ["an explicit kernel. action", { audit_action: "kernel.create_firm" }],
      ["an action derived from a kernel. resource type", {}],
    ] as const)("%s, before the handler runs and with no row", async (_label, fields) => {
      const { ports, rec } = testPorts();
      const { cap, ran } = kernelActioned(fields);
      expect(cap.audit_action).toBe("kernel.create_firm");
      await expect(createInvoker(ports)(cap, { name: "x" }, testContext(), { ...meta, surface: "rest" })).rejects.toMatchObject({
        code: "internal_error",
      });
      expect(ran).toEqual([]);
      expect(rec.rows).toEqual([]);
      expect(rec.staged).toEqual([]);
      expect(rec.logs).toContainEqual(expect.objectContaining({ event: "reserved_action_declared" }));
    });

    it("and refuses to build an invoker over a registry that declares one", () => {
      const { ports } = testPorts();
      const { registry } = kernelActioned({ audit_action: "kernel.create_firm" });
      expect(() => createInvoker(ports, { registry })).toThrow(/create_firm.*kernel\./);
    });

    it("while the kernel runs it", async () => {
      const { ports } = testPorts({ app: "kernel" });
      const { registry, cap, ran } = kernelActioned({ audit_action: "kernel.create_firm" });
      expect(() => createInvoker(ports, { registry })).not.toThrow();
      await createInvoker(ports)(cap, { name: "x" }, testContext(), { ...meta, surface: "rest" });
      expect(ran).toEqual(["x"]);
    });
  });

  it("REST answers 401 to an operator: principal, logs auth_failed and stages no row", async () => {
    const { ports, rec } = testPorts();
    const registry = new Registry();
    registry.define(descriptor({ required_scope: "kernel:bootstrap.run" }));
    const log = captureLogger();
    const app = new Hono();
    mountRest(app, {
      typeBaseUri: "https://acme.com/errors",
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      build: { stamp: "test_build" },
      registry,
      invoke: createInvoker(ports),
      logger: log,
      authenticate: async () => forgedSubject(),
    });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k-operator-1" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_token");
    log.expectEvent("auth_failed", { surface: "rest", reason: "operator_namespace" });
    expect(rec.rows).toEqual([]);
  });
});

describe("operator command helpers", () => {
  it("the sealed secret writer creates 0600 with wx and refuses an existing file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "operator-secret-"));
    try {
      const fresh = join(dir, "client-secret");
      await writeSealedSecret(fresh, "sealed-test-value");
      expect((await stat(fresh)).mode & 0o777).toBe(0o600);
      expect(await readFile(fresh, "utf8")).toBe("sealed-test-value");

      // A second run, or a file someone else left, is refused and left untouched.
      await expect(writeSealedSecret(fresh, "other-value")).rejects.toMatchObject({ code: "EEXIST" });
      expect(await readFile(fresh, "utf8")).toBe("sealed-test-value");

      const existing = join(dir, "existing");
      await writeFile(existing, "kept", { mode: 0o644 });
      await expect(writeSealedSecret(existing, "new")).rejects.toMatchObject({ code: "EEXIST" });
      expect(await readFile(existing, "utf8")).toBe("kept");

      await expect(writeSealedSecret(join(dir, "empty"), "")).rejects.toBeInstanceOf(TypeError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["writeFile", "sync"] as const)("a failed %s removes the file, so a retry is not refused with EEXIST", async (step) => {
    const dir = await mkdtemp(join(tmpdir(), "operator-secret-"));
    try {
      const target = join(dir, "client-secret");
      failing.step = step;
      await expect(writeSealedSecret(target, "sealed-test-value")).rejects.toThrow(`injected ${step} failure`);
      await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });

      await writeSealedSecret(target, "sealed-test-value");
      expect(await readFile(target, "utf8")).toBe("sealed-test-value");
      expect((await stat(target)).mode & 0o777).toBe(0o600);
    } finally {
      failing.step = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * A session recording each statement, failing the statement `failOn` names.
   * After a failed statement the transaction is aborted, as PostgreSQL holds
   * it: every later statement fails with `25P02` until it ends, and `COMMIT`
   * answers with the tag `ROLLBACK` and no error.
   */
  function recordingSession(failOn?: string, options: { abortedStatementsFail?: boolean } = {}): { db: OperatorSession; log: string[] } {
    const log: string[] = [];
    let aborted = false;
    return {
      log,
      db: {
        query: async (text) => {
          log.push(text);
          if (text === "BEGIN") aborted = false;
          if (text === "ROLLBACK") {
            aborted = false;
            return { command: "ROLLBACK" };
          }
          if (text === "COMMIT") {
            const tag = aborted ? "ROLLBACK" : "COMMIT";
            aborted = false;
            return { command: tag };
          }
          if (aborted && options.abortedStatementsFail !== false) {
            throw Object.assign(new Error("current transaction is aborted"), { code: "25P02" });
          }
          if (failOn !== undefined && text.startsWith(failOn)) {
            aborted = true;
            throw new Error(`failed: ${text}`);
          }
          return { command: "SELECT" };
        },
      },
    };
  }

  it("runInOneUnit holds the advisory lock for the whole run", async () => {
    const { db, log } = recordingSession();
    const result = await runInOneUnit(db, "kernel:grant-first-admin", async (tx) => {
      await tx.query("SELECT count(*) FROM user_app_role");
      await tx.query("INSERT INTO user_app_role VALUES ($1)", ["usr_1"]);
      return "granted";
    });
    expect(result).toBe("granted");
    // The lock is the unit's first statement and is released only by the commit.
    expect(log).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      "SELECT count(*) FROM user_app_role",
      "INSERT INTO user_app_role VALUES ($1)",
      "SELECT 1",
      "COMMIT",
    ]);

    const failing = recordingSession("INSERT");
    const refusal = runInOneUnit(failing.db, "kernel:grant-first-admin", async (tx) => {
      await tx.query("INSERT INTO user_app_role VALUES ($1)", ["usr_1"]);
    });
    await expect(refusal).rejects.toThrow("failed: INSERT");
    expect(failing.log.at(-1)).toBe("ROLLBACK");
    expect(failing.log).not.toContain("COMMIT");
    expect(failing.log.filter((text) => text.includes("pg_advisory_unlock"))).toEqual([]);

    await expect(runInOneUnit(db, " ", async () => undefined)).rejects.toBeInstanceOf(TypeError);
  });

  it("runInOneUnit refuses a run whose work swallowed a failed statement, rather than report it done", async () => {
    const swallowed = recordingSession("INSERT");
    const run = runInOneUnit(swallowed.db, "kernel:grant-first-admin", async (tx) => {
      await tx.query("INSERT INTO user_app_role VALUES ($1)", ["usr_1"]).catch(() => undefined);
      return "granted";
    });
    await expect(run).rejects.toThrow(/rolled back/);
    expect(swallowed.log.at(-1)).toBe("ROLLBACK");
    expect(swallowed.log).not.toContain("COMMIT");
  });

  it("runInOneUnit refuses a COMMIT the server answers with ROLLBACK", async () => {
    // A session where only the commit's tag tells: no statement before it fails.
    const silent = recordingSession("INSERT", { abortedStatementsFail: false });
    const run = runInOneUnit(silent.db, "kernel:grant-first-admin", async (tx) => {
      await tx.query("INSERT INTO user_app_role VALUES ($1)", ["usr_1"]).catch(() => undefined);
      return "granted";
    });
    await expect(run).rejects.toThrow(/rolled back/);
    expect(silent.log.at(-1)).toBe("COMMIT");
  });

  it("the result line is one JSON line", () => {
    const line = operatorResultLine({
      command: "grant-first-admin",
      outcome: "refused",
      correlation_id: "cor_1",
      reason: "an admin exists\nalready",
    });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      command: "grant-first-admin",
      outcome: "refused",
      correlation_id: "cor_1",
      reason: "an admin exists\nalready",
    });
  });
});
