/**
 * The upload tickets template and grants render for the named domain schema
 * alone (`SEC-29`, `MCP-33`); the live file runs them on a real server.
 */
import { describe, expect, it } from "vitest";
import { renderUploadTicketsMigration, splitOnSemicolons, uploadTicketsTable, uploadTicketsTableGrants } from "../src/index.js";

describe("upload tickets migration (SEC-29)", () => {
  it("renders the table into the named schema, with the ticket stored as a hash alone", () => {
    const sql = renderUploadTicketsMigration({ schema: "crm" });
    expect(sql).toContain("CREATE TABLE crm.upload_tickets");
    expect(sql).toContain("ticket_hash text");
    expect(sql).not.toMatch(/\bticket text\b/);
    expect(sql).not.toContain("__SCHEMA__");
    expect(splitOnSemicolons(sql).length).toBeGreaterThan(1);
  });

  it("refuses a schema that is not an identifier", () => {
    expect(() => renderUploadTicketsMigration({ schema: "crm; drop" })).toThrow();
    expect(() => uploadTicketsTable("Crm")).toThrow();
  });

  it("grants the runtime role whole-row inserts and state moves only", () => {
    expect(uploadTicketsTableGrants({ runtime: "crm_runtime" }, uploadTicketsTable("crm"))).toEqual([
      "GRANT USAGE ON SCHEMA crm TO crm_runtime",
      "GRANT SELECT, DELETE ON TABLE crm.upload_tickets TO crm_runtime",
      "GRANT INSERT (id, ticket_hash, principal, owner, kind, file_name, media_type, size_bytes, sha256, state, expires_at, stored_id, content_type, uploaded_at, attached_at) ON TABLE crm.upload_tickets TO crm_runtime",
      "GRANT UPDATE (state, stored_id, content_type, uploaded_at, attached_at) ON TABLE crm.upload_tickets TO crm_runtime",
    ]);
  });
});
