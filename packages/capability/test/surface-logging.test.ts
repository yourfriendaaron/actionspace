/**
 * The surfaces' must-log paths (`OBS-05a`, `OBS-05b`, `OBS-05g`; `OBS-10`): 5xx by class,
 * redacted message and correlation id (`ERR-09`); 401 as `auth_failed` with a
 * fixed reason; unmatched route at `debug`; job lifecycle with `run_id`. No
 * canary may reach a line. MCP 5xx is in `mcp-protocol.test.ts`.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { InvalidToken, NotFound, RateLimited, problemDetails } from "../src/errors.js";
import { JobStepsFailed, Registry, logAuthFailure, runCli, runJob, runSteps } from "../src/index.js";
import type { Invoke } from "../src/index.js";
import { mountRest } from "../src/surfaces/rest.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, testContext, testPorts } from "./helpers.js";
import { createInvoker } from "../src/pipeline.js";

const SECRET = ["postgres://app:", "pw-not-real", "@db/crm"].join("");
/** Stands for anything a credential carries: it must reach no line. */
const CANARY = "canary-7c1e-credential";

function setup(err: unknown) {
  const registry = new Registry();
  registry.define(descriptor());
  const log = captureLogger();
  const invoke = (async () => {
    throw err;
  }) as Invoke;
  return { registry, log, invoke };
}

const common = {
  typeBaseUri: "https://acme.com/errors",
  newCorrelationId: () => "cor_1",
  newRequestId: () => "req_1",
  build: { stamp: "test_build" },
};

async function viaRest(
  err: unknown,
  args: { authenticate?: () => Promise<never>; path?: string; method?: string } = {},
) {
  const s = setup(err);
  const app = new Hono();
  mountRest(app, {
    ...common,
    registry: s.registry,
    invoke: s.invoke,
    logger: s.log,
    authenticate: args.authenticate ?? (async () => testContext()),
  });
  const res = await app.request(args.path ?? "/v1/firms", {
    method: args.method ?? "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "x" }),
  });
  return { status: res.status, body: await res.text(), log: s.log };
}

async function viaCli(err: unknown) {
  const s = setup(err);
  const errors: string[] = [];
  const result = await runCli(["create_firm", "--name", "x"], {
    ...common,
    registry: s.registry,
    invoke: s.invoke,
    logger: s.log,
    authenticate: async () => testContext(),
    write: () => {},
    writeError: (line) => errors.push(line),
  });
  return { exitCode: result.exitCode, body: errors.join("\n"), log: s.log };
}

const expected500 = (surface: string) => ({
  surface,
  correlation_id: "cor_1",
  status: 500,
  error_code: "internal_error",
  error_name: "Error",
  error_message: "pool failed postgres://app:[REDACTED]@db/crm",
});

describe("surfaces log every 5xx (OBS-05a)", () => {
  it("REST: a 500 is logged; the response stays generic", async () => {
    const out = await viaRest(new Error(`pool failed ${SECRET}`));
    expect(out.status).toBe(500);
    expect(out.body).not.toContain("pool failed");
    expect(out.log.lines.map((l) => [l.event, l.level, l.fields])).toEqual([
      ["surface_error", "error", expected500("rest")],
    ]);
  });

  it("CLI: a 500 is logged; the envelope stays generic", async () => {
    const out = await viaCli(new Error(`pool failed ${SECRET}`));
    expect(out.exitCode).toBe(70);
    expect(out.body).not.toContain("pool failed");
    expect(out.log.lines.map((l) => l.fields)).toEqual([expected500("cli")]);
  });

  it("logs a 503 as well as a 500", async () => {
    const { ServiceUnavailable } = await import("../src/errors.js");
    const out = await viaRest(new ServiceUnavailable());
    expect(out.status).toBe(503);
    out.log.expectEvent("surface_error", { status: 503, error_code: "service_unavailable" });
  });

  it("an expected refusal is not logged by the surface", async () => {
    expect((await viaRest(new NotFound("firm"))).log.lines).toEqual([]);
    expect((await viaCli(new NotFound("firm"))).log.lines).toEqual([]);
  });
});

describe("surfaces log every authentication failure (OBS-05b)", () => {
  it("REST: a refused token is auth_failed with its reason, and the envelope says only invalid_token", async () => {
    const out = await viaRest(undefined, {
      authenticate: async () => {
        throw new InvalidToken(`token ${CANARY} expired`, "expired");
      },
    });
    expect(out.status).toBe(401);
    const line = out.log.expectEvent("auth_failed", {
      surface: "rest",
      correlation_id: "cor_1",
      reason: "expired",
    });
    expect(line.level).toBe("warn");
    // One line per refused request: the alert counts auth_failed alone (`OBS-11`).
    expect(out.log.events("auth_failed")).toHaveLength(1);
    // The line reads the reason, never the error's message.
    expect(JSON.stringify(out.log.lines)).not.toContain(CANARY);
    expect(JSON.parse(out.body)).not.toHaveProperty("reason");
  });

  it("an InvalidToken with no reason is logged as unverified", async () => {
    const out = await viaRest(undefined, {
      authenticate: async () => {
        throw new InvalidToken();
      },
    });
    out.log.expectEvent("auth_failed", { reason: "unverified" });
  });

  it("a route that catches a refusal itself writes the same one line through logAuthFailure", () => {
    const log = captureLogger();
    logAuthFailure(log, { surface: "job", correlation_id: "cor_9", err: new InvalidToken(`token ${CANARY} expired`, "expired") });
    logAuthFailure(log, { surface: "rest", correlation_id: "cor_10", err: InvalidToken.signIn("session_invalid", "session_unknown") });
    logAuthFailure(log, { surface: "rest", correlation_id: "cor_11", err: new Error(CANARY) });
    expect(log.events("auth_failed").map((l) => [l.level, l.fields])).toEqual([
      ["warn", { surface: "job", correlation_id: "cor_9", reason: "expired" }],
      ["warn", { surface: "rest", correlation_id: "cor_10", reason: "session_invalid", detail: "session_unknown" }],
      ["warn", { surface: "rest", correlation_id: "cor_11", reason: "unverified" }],
    ]);
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("CLI: a refused token is auth_failed too", async () => {
    const out = await viaCli(new InvalidToken(undefined, "retained_token_expired"));
    out.log.expectEvent("auth_failed", { surface: "cli", reason: "retained_token_expired" });
  });

  it("never puts the reason in the envelope", () => {
    const env = problemDetails({
      err: new InvalidToken(undefined, "signature_invalid"),
      correlation_id: "cor_1",
      typeBaseUri: "https://acme.com/errors",
    });
    expect(JSON.stringify(env)).not.toContain("signature_invalid");
    expect(Object.keys(env)).not.toContain("reason");
  });
});

describe("REST logs an unmatched route at debug", () => {
  it("logs a 404 as route_not_found with the method only", async () => {
    const out = await viaRest(undefined, { path: `/v1/nowhere/${CANARY}` });
    expect(out.status).toBe(404);
    const line = out.log.expectEvent("route_not_found", { surface: "rest", method: "POST" });
    expect(line.level).toBe("debug");
    expect(JSON.stringify(out.log.lines)).not.toContain(CANARY);
  });

  it("logs a 405 as method_not_allowed with the route template", async () => {
    const out = await viaRest(undefined, { method: "DELETE" });
    expect(out.status).toBe(405);
    const line = out.log.expectEvent("method_not_allowed", { method: "DELETE", route: "/v1/firms" });
    expect(line.level).toBe("debug");
  });
});

describe("jobs log their lifecycle (OBS-05g)", () => {
  function jobDeps(invoke: Invoke) {
    const registry = new Registry();
    registry.define(descriptor({ surfaces: ["job"] }));
    const log = captureLogger();
    let t = Date.parse("2026-10-01T00:00:00.000Z");
    const now = () => new Date((t += 250));
    return { log, deps: { registry, invoke, logger: log, now, newCorrelationId: () => "cor_job", newRequestId: () => "run_1" } };
  }

  it("logs start and finish with run_id and duration_ms", async () => {
    const { ports } = testPorts();
    const { log, deps } = jobDeps(createInvoker(ports));
    await runJob({ capability: "create_firm", input: { name: "N" }, ctx: testContext(), correlation_id: "cor_job" }, deps);
    log.expectEvent("job_started", { job: "create_firm", run_id: "run_1", correlation_id: "cor_job" });
    const finished = log.expectEvent("job_finished", { run_id: "run_1", duration_ms: 250 });
    expect(finished.level).toBe("info");
  });

  it("logs a failure as job_failed, redacted, and rethrows it", async () => {
    const { log, deps } = jobDeps((async () => {
      throw new Error(`sync failed ${SECRET}`);
    }) as Invoke);
    await expect(
      runJob({ capability: "create_firm", input: { name: "N" }, ctx: testContext(), correlation_id: "cor_job" }, deps),
    ).rejects.toThrow(/sync failed/);
    const line = log.expectEvent("job_failed", { run_id: "run_1", status: 500, error_code: "internal_error" });
    expect(line.level).toBe("error");
    expect(JSON.stringify(log.lines)).not.toContain("pw-not-real");
  });

  it("logs a refusal by the job's own limit as job_deferred at warn, no error line (ARCH-22c)", async () => {
    const { log, deps } = jobDeps((async () => {
      throw new RateLimited("Over the limit of 1/minute.", 42, true);
    }) as Invoke);
    await expect(
      runJob({ capability: "create_firm", input: { name: "N" }, ctx: testContext(), correlation_id: "cor_job" }, deps),
    ).rejects.toBeInstanceOf(RateLimited);
    const line = log.expectEvent("job_deferred", {
      run_id: "run_1",
      status: 429,
      error_code: "rate_limited",
      retry_after_seconds: 42,
    });
    expect(line.level).toBe("warn");
    expect(log.events("job_failed")).toEqual([]);
    expect(log.lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("logs a shared or upstream rate_limited refusal as job_failed at error", async () => {
    const { log, deps } = jobDeps((async () => {
      throw new RateLimited("Upstream quota spent.", 30);
    }) as Invoke);
    await expect(
      runJob({ capability: "create_firm", input: { name: "N" }, ctx: testContext(), correlation_id: "cor_job" }, deps),
    ).rejects.toBeInstanceOf(RateLimited);
    const line = log.expectEvent("job_failed", { error_code: "rate_limited" });
    expect(line.level).toBe("error");
    expect(log.events("job_deferred")).toEqual([]);
  });

  it("logs an unknown job capability as a failure, not silence", async () => {
    const { log, deps } = jobDeps((async () => ({})) as Invoke);
    await expect(
      runJob({ capability: "nope", input: {}, ctx: testContext(), correlation_id: "cor_job" }, deps),
    ).rejects.toThrow(NotFound);
    log.expectEvent("job_failed", { error_code: "not_found" });
  });
});

describe("runSteps deferral (ARCH-22c)", () => {
  const steps = (err: unknown) => [
    {
      name: "pull",
      run: async (): Promise<Record<string, number>> => {
        throw err;
      },
    },
    { name: "push", run: async () => ({ sent: 1 }) },
  ];
  const stepsDeps = (log: ReturnType<typeof captureLogger>) => ({
    logger: log,
    newRunId: () => "run_9",
    now: () => new Date("2026-10-01T00:00:00.000Z"),
  });

  it("an own-limit refusal logs job_step_deferred and job_deferred at warn, no error line", async () => {
    const log = captureLogger();
    const own = new RateLimited("Over the limit.", 15, true);
    await expect(runSteps("nightly_sync", steps(own), stepsDeps(log))).rejects.toBe(own);
    expect(log.expectEvent("job_step_deferred", { step: "pull", retry_after_seconds: 15 }).level).toBe("warn");
    expect(log.expectEvent("job_deferred", { run_id: "run_9", failed: 0, retry_after_seconds: 15 }).level).toBe("warn");
    log.expectEvent("job_step_finished", { step: "push" });
    expect(log.lines.filter((l) => l.level === "error")).toEqual([]);
    expect(log.events("job_failed")).toEqual([]);
  });

  it("a shared-quota refusal is still job_step_failed and job_failed", async () => {
    const log = captureLogger();
    await expect(
      runSteps("nightly_sync", steps(new RateLimited("Upstream quota.", 15)), stepsDeps(log)),
    ).rejects.toBeInstanceOf(JobStepsFailed);
    expect(log.expectEvent("job_step_failed", { step: "pull" }).level).toBe("error");
    log.expectEvent("job_failed", { failed: 1 });
    expect(log.events("job_deferred")).toEqual([]);
  });

  it("a deferred stopOnFailure step skips the rest and the run still ends deferred", async () => {
    const log = captureLogger();
    const own = new RateLimited("Over the limit.", 15, true);
    const [pull, push] = steps(own);
    await expect(
      runSteps("nightly_sync", [{ ...pull!, stopOnFailure: true }, push!], stepsDeps(log)),
    ).rejects.toBe(own);
    log.expectEvent("job_step_deferred", { step: "pull" });
    expect(log.expectEvent("job_step_skipped", { step: "push" }).level).toBe("warn");
    log.expectEvent("job_deferred", { failed: 0, skipped: 1 });
    expect(log.events("job_step_finished")).toEqual([]);
    expect(log.lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("a run with a failed and a deferred step ends in job_failed", async () => {
    const log = captureLogger();
    const own = new RateLimited("Over the limit.", 15, true);
    const [pull] = steps(own);
    const [broken] = steps(new Error("boom"));
    await expect(
      runSteps("nightly_sync", [pull!, { ...broken!, name: "push" }], stepsDeps(log)),
    ).rejects.toBeInstanceOf(JobStepsFailed);
    log.expectEvent("job_step_deferred", { step: "pull" });
    log.expectEvent("job_step_failed", { step: "push" });
    log.expectEvent("job_failed", { failed: 1 });
    expect(log.events("job_deferred")).toEqual([]);
  });
});

describe("runSteps", () => {
  function stepDeps() {
    const log = captureLogger();
    let t = 0;
    return { log, deps: { logger: log, newRunId: () => "run_7", now: () => new Date((t += 10)) } };
  }

  it("logs each step's counts and the run's finish", async () => {
    const { log, deps } = stepDeps();
    const result = await runSteps(
      "nightly_sync",
      [
        { name: "pull", run: async () => ({ fetched: 12 }) },
        { name: "push", run: async () => ({ sent: 3, skipped_items: 1 }) },
      ],
      deps,
    );
    expect(result).toEqual({ steps: 2, results: {} });
    log.expectEvent("job_started", { job: "nightly_sync", run_id: "run_7", steps: 2 });
    log.expectEvent("job_step_finished", { step: "pull", fetched: 12, duration_ms: 10 });
    log.expectEvent("job_step_finished", { step: "push", sent: 3, skipped_items: 1 });
    log.expectEvent("job_finished", { run_id: "run_7", failed: 0, skipped: 0 });
    expect(log.events("job_failed")).toEqual([]);
  });

  it("returns a step's reported outcome under its name, kept out of the finish line", async () => {
    const { log, deps } = stepDeps();
    const rotation = { rotated: true, retiredKeyIds: [] };
    const result = await runSteps(
      "kernel_tick",
      [
        {
          name: "signing_key_rotation",
          run: async (report) => {
            report(rotation);
            return {};
          },
        },
        { name: "token_retention", run: async () => ({ deleted: 4 }) },
      ],
      deps,
    );
    expect(result).toEqual({ steps: 2, results: { signing_key_rotation: rotation } });
    log.expectEvent("job_step_finished", { step: "signing_key_rotation" });
    log.expectEvent("job_step_finished", { step: "token_retention", deleted: 4 });
    expect(JSON.stringify(log.lines)).not.toContain("retiredKeyIds");
  });

  it("runs every step past a failure by default, then rejects with the count", async () => {
    const { log, deps } = stepDeps();
    const ran: string[] = [];
    const run = runSteps(
      "nightly_sync",
      [
        {
          name: "pull",
          run: async () => {
            throw new Error(`provider down ${SECRET}`);
          },
        },
        {
          name: "push",
          run: async () => {
            ran.push("push");
            return { sent: 1 };
          },
        },
      ],
      deps,
    );
    await expect(run).rejects.toBeInstanceOf(JobStepsFailed);
    expect(ran).toEqual(["push"]);
    const failed = log.expectEvent("job_step_failed", { step: "pull", error_name: "Error" });
    expect(failed.level).toBe("error");
    log.expectEvent("job_failed", { failed: 1, skipped: 0 });
    expect(log.events("job_finished")).toEqual([]);
    expect(JSON.stringify(log.lines)).not.toContain("pw-not-real");
  });

  it("skips the remaining steps after a failed step marked stopOnFailure", async () => {
    const { log, deps } = stepDeps();
    const run = runSteps(
      "nightly_sync",
      [
        {
          name: "pull",
          stopOnFailure: true,
          run: async () => {
            throw new Error("provider down");
          },
        },
        { name: "push", run: async () => ({ sent: 1 }) },
      ],
      deps,
    );
    await expect(run).rejects.toMatchObject({ failed: 1, skipped: 1 });
    log.expectEvent("job_step_skipped", { step: "push" });
    log.expectEvent("job_failed", { failed: 1, skipped: 1 });
  });
});

describe("the handler context carries the request's correlation id (OBS-03)", () => {
  it("is the id the surface minted, read-only to the handler", async () => {
    const registry = new Registry();
    let seen: string | undefined;
    const cap = registry.define(
      descriptor({
        handler: async (input: unknown, ctx) => {
          seen = ctx.correlation_id;
          return { firm: { id: "frm_01", name: (input as { name: string }).name } };
        },
      }),
    );
    const { ports } = testPorts();
    await createInvoker(ports)(cap, { name: "N" }, testContext(), {
      correlation_id: "cor_handler",
      request_id: "req_1",
      surface: "rest",
    });
    expect(seen).toBe("cor_handler");
  });
});
