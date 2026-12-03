/**
 * The context brand. Its negative case (a surface assembling an
 * `AuthzContext` by hand) is a type error, held by `tsc`. Checked at run time:
 * the brand adds no property that would reach handlers, audit envelopes or
 * logs; and the mint is unreachable from the package root but reachable via
 * `./testing`, asserted side by side.
 */
import { describe, expect, it } from "vitest";
import * as pkg from "../src/index.js";
import * as testingSubpath from "../src/testing.js";
import * as pkgOperator from "../src/operator.js";
import { buildAuthzContext } from "../src/testing.js";
import { claimsAreDegraded, isDelegated } from "../src/index.js";
import { testContext } from "./helpers.js";

const FIELDS = ["principal", "acting_for", "roles", "scopes", "claims", "token"];

describe("the context brand costs nothing at run time", () => {
  it("hands back the same object, with no property added", () => {
    const fields = {
      principal: { sub: "usr_alice", type: "user" as const },
      acting_for: { sub: "usr_alice", type: "user" as const },
      roles: [],
      scopes: [],
      claims: "fresh" as const,
      token: { jti: "tok_01", iss: "https://os.acme.com", aud: "https://crm.acme.com", exp: 1 },
    };
    const ctx = buildAuthzContext(fields);
    expect(ctx).toBe(fields);
    expect(Object.keys(ctx)).toEqual(FIELDS);
    expect(Object.getOwnPropertySymbols(ctx)).toEqual([]);
  });

  it("serializes as its declared fields, so the wire shape holds no surprise", () => {
    const ctx = testContext();
    expect(Object.keys(JSON.parse(JSON.stringify(ctx)))).toEqual(FIELDS);
  });
});

describe("a built context cannot be rewritten (AUTHZ-01)", () => {
  it("throws on a write to a field, and on a write inside one", () => {
    const ctx = testContext({ scopes: ["crm:read"] });
    const open = ctx as unknown as Record<string, unknown> & { scopes: string[]; principal: { sub: string } };
    expect(() => { open.scopes = ["crm:admin"]; }).toThrow(TypeError);
    expect(() => { open["claims"] = "fresh"; }).toThrow(TypeError);
    expect(() => { open["token"] = null; }).toThrow(TypeError);
    expect(() => { open.scopes.push("crm:admin"); }).toThrow(TypeError);
    expect(() => { open.principal.sub = "usr_mallory"; }).toThrow(TypeError);
    expect(() => { open["extra"] = 1; }).toThrow(TypeError);
    expect(ctx.scopes).toEqual(["crm:read"]);
  });

  it("holds for the operator context too", () => {
    const ctx = pkgOperator.operatorContext({
      principal: { sub: "operator:dev-boot", type: "service" },
      acting_for: { sub: "operator:dev-boot", type: "service" },
      roles: [],
      scopes: ["crm:write"],
      claims: "fresh",
      token: null,
    });
    expect(() => { (ctx as unknown as { scopes: string[] }).scopes = ["crm:admin"]; }).toThrow(TypeError);
  });
});

/** `claimsAreDegraded` is the fail-closed reading of `claims` (pipeline step 3). */
describe("claimsAreDegraded fails closed", () => {
  it("is false for the one value that positively says the claims are fresh", () => {
    expect(claimsAreDegraded(testContext())).toBe(false);
    expect(claimsAreDegraded(testContext({ claims: "fresh" }))).toBe(false);
  });

  it("is true for a context that says its claims are degraded", () => {
    expect(claimsAreDegraded(testContext({ claims: "degraded" }))).toBe(true);
  });

  it("is true for a context carrying no answer at all", () => {
    // What a cast or a serializer round trip produces.
    const { claims: _claims, ...silent } = testContext();
    expect(claimsAreDegraded(silent as unknown as Parameters<typeof claimsAreDegraded>[0])).toBe(true);
  });

  it("is true for every value the type does not admit", () => {
    // `=== "degraded"` would agree with `!== "fresh"` on both typed values and disagree on these.
    for (const value of ["degrade", "FRESH", "", "unknown", "true", "0"]) {
      expect(claimsAreDegraded(testContext({ claims: value as never }))).toBe(true);
    }
    for (const value of [null, undefined, 0, 1, true, false, {}, []]) {
      expect(claimsAreDegraded(testContext({ claims: value as never }))).toBe(true);
    }
  });
});

describe("the mint is not reachable from the package root", () => {
  it("sees the entry point at all, before asserting what is absent from it", () => {
    // Assert the subject first: a broken entry point would empty the namespace.
    expect(Object.keys(pkg)).toContain("isDelegated");
    expect(Object.keys(pkg)).toContain("resourceTypes");
  });

  it("does not export buildAuthzContext", () => {
    expect(Object.keys(pkg)).not.toContain("buildAuthzContext");
  });

  it("exports it from the ./testing subpath, which is where a test gets one", () => {
    // Without this, a test principal could only be built with a cast (`contracts/guides/security.md` "Forbidden patterns").
    expect(Object.keys(testingSubpath)).toContain("buildAuthzContext");
    expect(typeof testingSubpath.buildAuthzContext).toBe("function");
  });

  it("does not export handlerOf from the testing subpath either", () => {
    // Calling a handler directly proves nothing about the eight steps (`CAP-02`).
    expect(Object.keys(testingSubpath)).not.toContain("handlerOf");
    expect(Object.keys(testingSubpath)).not.toContain("conceal");
  });

  it("exports nothing else that mints a context either", () => {
    // A renamed mint would walk past the assertion above.
    const mints = Object.keys(pkg).filter((name) => /authzcontext$/i.test(name));
    expect(mints).toEqual([]);
  });
});

describe("isDelegated reads the split the brand does not touch", () => {
  it("is false when the acting and effective principals are the same", () => {
    expect(isDelegated(testContext())).toBe(false);
  });

  it("is true when a service principal acts for a user", () => {
    const delegated = testContext({
      principal: { sub: "svc_agent", type: "service" },
      acting_for: { sub: "usr_alice", type: "user" },
    });
    expect(isDelegated(delegated)).toBe(true);
  });
});
