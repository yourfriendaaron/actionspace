/**
 * A body the wire cannot read (unparseable, a top-level array, `null`) is an
 * `invalid_input` refusal written by the pipeline, never coerced to `{}`.
 * `ERR-04`, `ERR-11`, `API-08`, `contracts/audit.md`. Assertions read the
 * rendered response and the audit row.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker } from "../src/index.js";
import { mountRest } from "../src/surfaces/rest.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

const typeBaseUri = "https://acme.com/errors";

/** A strict empty-object input, so `{}` is the only acceptable body. */
function strictEmptyInputApp() {
  const registry = new Registry();
  registry.define(
    descriptor({
      input: z.strictObject({}),
      output: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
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
  return { app, rec };
}

async function post(body: string) {
  const { app, rec } = strictEmptyInputApp();
  const res = await app.request("/v1/firms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  return { res, rec };
}

describe("rest: an unreadable body is an audited invalid_input, never a success", () => {
  it("returns 422 for a body that is not JSON and writes the error row", async () => {
    const { res, rec } = await post("{not json");
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("x-correlation-id")).toBe("cor_minted");
    const body = (await res.json()) as {
      code: string;
      status: number;
      detail: string;
      correlation_id: string;
      errors?: unknown[];
    };
    expect(body.code).toBe("invalid_input");
    expect(body.status).toBe(422);
    expect(body.correlation_id).toBe("cor_minted");
    expect(Array.isArray(body.errors)).toBe(true);

    // Step 4 wrote the `AUD-17` row and no handler ran.
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "invalid_input" });
    expect(rec.units).toEqual([]);
  });

  it.each([
    ["an array", JSON.stringify([])],
    ["null", "null"],
    ["a scalar", JSON.stringify("hello")],
  ])("returns 422 for a top-level %s body, not 200", async (_kind, raw) => {
    const { res, rec } = await post(raw);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("invalid_input");
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "invalid_input" });
    expect(rec.units).toEqual([]);
  });
});

describe("rest: an empty body is still no fields (API-19)", () => {
  it("runs a capability that takes its whole input from the path", async () => {
    // No body is not a parse failure.
    const { app } = strictEmptyInputApp();
    const res = await app.request("/v1/firms", { method: "POST" });
    expect(res.status).toBe(201);
  });

  it("still accepts a well-formed object body", async () => {
    const { res } = await post(JSON.stringify({}));
    expect(res.status).toBe(201);
  });
});
