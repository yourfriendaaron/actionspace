import { describe, expect, it } from "vitest";
import { defaultAuditAction, domainOf } from "../src/descriptor.js";

describe("domainOf", () => {
  it("names the part before the first dot", () => {
    expect(domainOf("invoices.invoice")).toBe("invoices");
    expect(domainOf("invoices.invoice.line")).toBe("invoices");
  });

  it("answers the whole string when there is no dot", () => {
    expect(domainOf("invoices")).toBe("invoices");
    expect(domainOf("")).toBe("");
  });
});

describe("defaultAuditAction", () => {
  it("keeps a declared audit action and otherwise joins the domain and the name", () => {
    expect(defaultAuditAction({ audit_action: "invoices.sent", resource_type: "invoices.invoice", name: "send" })).toBe("invoices.sent");
    expect(defaultAuditAction({ resource_type: "invoices.invoice", name: "send" })).toBe("invoices.send");
  });
});
