/**
 * A verified context does not outlive its token (`JWT-06` step 5, `MCP-06`):
 * connection-scoped surfaces hold one context for the connection's life, so
 * the pipeline checks it with its one audit path. `now >= exp`, so `exp`
 * equal to now is expired.
 */
import { describe, expect, it } from "vitest";
import { InvalidToken, Registry, createInvoker } from "../src/index.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const NOW_SECONDS = Math.floor(Date.parse("2026-05-08T18:54:00.123Z") / 1000);

/** The default `testContext` token with only `exp` moved. */
function contextExpiringAt(exp: number) {
  return testContext({
    token: {
      jti: "tok_expiry_case",
      iss: "https://os.acme.com",
      aud: "https://crm.acme.com",
      exp,
    },
  });
}

describe("a verified context does not outlive its token", () => {
  it.each([
    ["one second past exp", NOW_SECONDS - 1],
    ["at exp, the boundary the check names", NOW_SECONDS],
  ])("refuses a context %s: audited refusal, no handler, no unit", async (_label, exp) => {
    const { ports, rec } = testPorts();
    let handlerRan = false;
    const cap = new Registry().define(
      descriptor({
        handler: async () => {
          handlerRan = true;
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      }),
    );

    await expect(createInvoker(ports)(cap, { name: "Northwind" }, contextExpiringAt(exp), meta)).rejects.toBeInstanceOf(
      InvalidToken,
    );

    // One row, the pipeline's own, shaped like every other refusal it writes.
    expect(rec.rows).toHaveLength(1);
    expect(rec.rows[0]).toMatchObject({ result: "error", error_code: "invalid_token" });
    // Refused before execution: no handler, no unit.
    expect(handlerRan).toBe(false);
    expect(rec.units).toHaveLength(0);
  });

  it("executes normally while the token is unexpired", async () => {
    const { ports, rec } = testPorts();
    const cap = new Registry().define(descriptor());

    const out = await createInvoker(ports)(cap, { name: "Northwind" }, contextExpiringAt(NOW_SECONDS + 60), meta);

    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(rec.rows.at(-1)).toMatchObject({ result: "success" });
  });
});
