/**
 * The interactions template and grants render for the named domain schema
 * alone (`MCP-35`); the live file runs them on a real server.
 */
import { describe, expect, it } from "vitest";
import { interactionsTable, interactionsTableGrants, renderInteractionsMigration, splitOnSemicolons } from "../src/index.js";

describe("interactions migration (MCP-35)", () => {
  it("renders the table into the named schema", () => {
    const sql = renderInteractionsMigration({ schema: "mail" });
    expect(sql).toContain("CREATE TABLE mail.interactions");
    expect(sql).not.toContain("__SCHEMA__");
    expect(splitOnSemicolons(sql).length).toBeGreaterThan(1);
  });

  it("refuses a schema that is not an identifier", () => {
    expect(() => renderInteractionsMigration({ schema: "mail; drop" })).toThrow();
    expect(() => interactionsTable("Mail")).toThrow();
  });

  it("grants the runtime role whole-row inserts and the answer's columns only", () => {
    expect(interactionsTableGrants({ runtime: "mail_runtime" }, interactionsTable("mail"))).toEqual([
      "GRANT USAGE ON SCHEMA mail TO mail_runtime",
      "GRANT SELECT, DELETE ON TABLE mail.interactions TO mail_runtime",
      "GRANT INSERT (id, subject, context_id, tool, spec, state, issued_at, expires_at, answered_at, answer) ON TABLE mail.interactions TO mail_runtime",
      "GRANT UPDATE (state, answered_at, answer) ON TABLE mail.interactions TO mail_runtime",
    ]);
  });
});
