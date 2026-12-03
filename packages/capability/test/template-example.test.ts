/**
 * `templates/capability-example.ts` is the file an adopter copies, so it has
 * to be one `define()` accepts. Importing it runs `define()`; the assertions
 * pin the defaults its comments promise.
 */
import { describe, expect, it } from "vitest";
import { createFirm, getEmailThread } from "../../../templates/capability-example.js";
import { registry } from "../src/index.js";

describe("the copy-ready capability template", () => {
  it("registers both descriptors, which means define() accepted them", () => {
    expect(registry.get("create_firm")).toBe(createFirm);
    expect(registry.get("get_email_thread")).toBe(getEmailThread);
  });

  it("gets the create defaults its comment names", () => {
    expect(createFirm.audit_action).toBe("crm.create_firm");
    expect([...createFirm.surfaces].sort()).toEqual(["cli", "job", "mcp", "rest"]);
    expect(createFirm.rate_limit).toEqual({ per_principal: "120/minute" });
    expect(createFirm.rest?.success).toBe(201);
    expect(createFirm.concurrency).toMatchObject({ none: true });
  });

  it("gets the read defaults", () => {
    expect(getEmailThread.audit_action).toBe("crm.get_email_thread");
    expect(getEmailThread.rate_limit).toEqual({ per_principal: "600/minute" });
    expect(getEmailThread.rest?.success).toBe(200);
    expect(getEmailThread.concurrency).toBeUndefined();
  });
});
