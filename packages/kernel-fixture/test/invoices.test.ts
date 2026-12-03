/**
 * The fixture app's list reads (`AUD-05`, `CAP-09`): a visible page polls them,
 * so neither stages an audit row. The writes keep theirs.
 */

import { describe, expect, it } from "vitest";
import type { ChangeMarkReader } from "@yourfriendaaron/capability";
import { createInvoicesRegistry } from "../src/capabilities/invoices/invoices.js";

const reader: ChangeMarkReader = {
  read: async () => ({ cursor: "0", changed: [] }),
};

describe("the fixture app's audit declarations", () => {
  it("answers both list reads without an audit row, and keeps the writes audited", () => {
    const rows = createInvoicesRegistry(reader).serialize();
    const auditOf = (name: string): unknown => rows.find((row) => row.name === name)?.audit;
    expect(auditOf("list_invoices")).toBe("none");
    expect(auditOf("list_invoice_audit")).toBe("none");
    expect(auditOf("create_invoice")).toBeNull();
    expect(auditOf("record_invoice_audit")).toBeNull();
  });
});
