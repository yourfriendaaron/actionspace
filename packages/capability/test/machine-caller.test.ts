/** `requireMachineCaller`: only the app's own undelegated service runs a machine capability. */
import { describe, expect, it } from "vitest";
import { isMachineCaller, requireMachineCaller } from "../src/index.js";
import type { MachineCaller } from "../src/index.js";

const person = { sub: "usr_pat", type: "user" } as const;
const service = (sub: string): MachineCaller =>
  ({ principal: { sub, type: "service" }, acting_for: { sub } }) as unknown as MachineCaller;
const asUser = { principal: person, acting_for: { sub: person.sub } } as unknown as MachineCaller;
const delegated = { principal: { sub: "cli_agent", type: "service" }, acting_for: { sub: person.sub } } as unknown as MachineCaller;

describe("requireMachineCaller", () => {
  it("refuses another service principal where the app's registration is known", () => {
    expect(isMachineCaller(service("svc_acme"), "svc_acme")).toBe(true);
    expect(isMachineCaller(service("svc_other"), "svc_acme")).toBe(false);
    expect(() => requireMachineCaller(service("svc_other"), { serviceSub: "svc_acme", appLabel: "acme" })).toThrow(
      expect.objectContaining({ code: "forbidden" }) as Error,
    );
  });

  it("refuses every service when no own principal is configured", () => {
    expect(isMachineCaller(service("svc_any"), undefined)).toBe(false);
    expect(() => requireMachineCaller(service("svc_any"), { serviceSub: undefined, appLabel: "acme" })).toThrow(
      expect.objectContaining({ code: "forbidden" }) as Error,
    );
  });

  it("refuses a person and a client acting for a person", () => {
    expect(isMachineCaller(asUser, "usr_pat")).toBe(false);
    expect(isMachineCaller(delegated, "cli_agent")).toBe(false);
  });

  it("names the app in the refusal and the business_rule reason", () => {
    expect(() => requireMachineCaller(asUser, { serviceSub: "svc_acme", appLabel: "acme orders" })).toThrow(
      expect.objectContaining({ code: "forbidden", reason: "business_rule", detail: "Only acme orders's own service runs this." }) as Error,
    );
  });
});
