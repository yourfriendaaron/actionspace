/**
 * An internal error's message never reaches the caller; the correlation id
 * always does. `ERR-09` keys the withhold on the status, not on whether the
 * error is a mapped `DomainError`.
 * Assertions read the rendered body.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DomainError,
  InternalError,
  NotFound,
  Registry,
  ServiceUnavailable,
  createInvoker,
  problemDetails,
} from "../src/index.js";
import { mountMcp } from "../src/surfaces/mcp.js";
import { mountRest } from "../src/surfaces/rest.js";
import { descriptor, envelopeOf, silentLogger, testContext, testPorts } from "./helpers.js";

const typeBaseUri = "https://acme.com/errors";
const GENERIC = "The request could not be completed. Quote the correlation id.";

describe("ERR-09: a 500 withholds the message from the caller", () => {
  it("renders a generic detail and keeps the correlation id", () => {
    const env = problemDetails({
      err: new InternalError("connection postgres://user:hunter2@db/acme failed"),
      correlation_id: "cor_01",
      typeBaseUri,
    });
    expect(env.status).toBe(500);
    expect(env.code).toBe("internal_error");
    expect(env.detail).toBe(GENERIC);
    expect(env.correlation_id).toBe("cor_01");
    const rendered = JSON.stringify(env);
    expect(rendered).not.toContain("hunter2");
    expect(rendered).not.toContain("postgres");
    expect(rendered).not.toContain("connection");
  });

  it("does not require the error to be a domain error to withhold", () => {
    const env = problemDetails({
      err: new Error("raw driver: FATAL: password authentication failed"),
      correlation_id: "cor_02",
      typeBaseUri,
    });
    expect(env.detail).toBe(GENERIC);
    expect(JSON.stringify(env)).not.toContain("password");
  });

  it("keeps a domain error's detail when the status is not 500", () => {
    // `ERR-08`'s per-instance explanation stays on actionable refusals.
    const env = problemDetails({
      err: new NotFound("firm", "frm_01"),
      correlation_id: "cor_03",
      typeBaseUri,
    });
    expect(env.status).toBe(404);
    expect(env.detail).toBe("No firm with id frm_01.");

    const down = problemDetails({
      err: new ServiceUnavailable("Retry."),
      correlation_id: "cor_04",
      typeBaseUri,
    });
    expect(down.status).toBe(503);
    expect(down.detail).toBe("Retry.");
  });
});

describe("ERR-09: the response body is what withholds", () => {
  it("returns the generic detail over REST when a handler throws an internal error", async () => {
    const registry = new Registry();
    registry.define(
      descriptor({
        side_effects: ["read"],
        input: z.strictObject({}),
        output: z.object({ ok: z.boolean() }),
        rest: { method: "POST", path: "/v1/firms", success: 200 },
        handler: async () => {
          throw new InternalError("sensitive: postgres://user:hunter2@db/acme is unreachable");
        },
      }),
    );
    const { ports, rec } = testPorts();
    const app = new Hono();
    mountRest(app, {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_01",
      build: { stamp: "test_build" },
    });

    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { code: string; detail: string; correlation_id: string };
    expect(body.code).toBe("internal_error");
    expect(body.detail).toBe(GENERIC);
    expect(body.correlation_id).toBe("cor_minted");
    const rendered = JSON.stringify(body);
    expect(rendered).not.toContain("hunter2");
    expect(rendered).not.toContain("postgres");

    // The error still audits (`AUD-17`); withholding is not dropping.
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "internal_error" });
  });
});

describe("ERR-13: extension members reach the caller on every surface", () => {
  /** A capability that refuses with a pending send's id, at the given status. */
  function refusing(status: number): Registry {
    const registry = new Registry();
    registry.define(
      descriptor({
        side_effects: ["read"],
        input: z.strictObject({}),
        output: z.object({ ok: z.boolean() }),
        rest: { method: "POST", path: "/v1/firms", success: 200 },
        failure_states: status === 500 ? [] : [{ code: "crm.send_pending", status, when: "a send is pending; `pending_send_id` names it" }],
        handler: async () => {
          throw new DomainError({
            code: "crm.send_pending",
            status,
            detail: "A send is already pending.",
            extensions: { pending_send_id: "pss_1" },
          });
        },
      }),
    );
    return registry;
  }

  async function overRest(status: number): Promise<Record<string, unknown>> {
    const { ports } = testPorts();
    const app = new Hono();
    mountRest(app, {
      logger: silentLogger,
      registry: refusing(status),
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_01",
      build: { stamp: "test_build" },
    });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(status);
    return (await res.json()) as Record<string, unknown>;
  }

  it("carries them in the REST body", async () => {
    const body = await overRest(409);
    expect(body["extensions"]).toEqual({ pending_send_id: "pss_1" });
  });

  it("withholds them from a REST 500 (ERR-09)", async () => {
    const body = await overRest(500);
    expect(body).not.toHaveProperty("extensions");
  });

  it("carries them in an MCP isError result's envelope", async () => {
    const { ports } = testPorts();
    let call: ((request: unknown) => Promise<unknown>) | undefined;
    const low = {
      registerCapabilities: () => {},
      setRequestHandler: (schema: unknown, handler: unknown) => {
        if (schema === CallToolRequestSchema) call = handler as typeof call;
      },
    };
    mountMcp({ server: low } as unknown as McpServer, {
      logger: silentLogger,
      app: "crm",
      registry: refusing(409),
      invoke: createInvoker(ports),
      ctx: testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
    });
    const result = (await call!({ params: { name: "crm_create_firm", arguments: {} } })) as { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(envelopeOf(result)).toMatchObject({ extensions: { pending_send_id: "pss_1" } });
  });
});

