import { describe, expect, it } from "vitest";
import { baselineEnvelope, checkAuditCaps, FREE_FORM_FIELDS } from "../src/audit-caps.js";
import { AuditEnvelopeSchema } from "../src/schemas/index.js";
import { expectCites } from "./corpus.js";

const schemaAccepts = (e: unknown) => AuditEnvelopeSchema.safeParse(e).success;

describe("checkAuditCaps (AUD-09)", () => {
  it("passes AuditEnvelopeSchema", () => {
    const verdict = checkAuditCaps(schemaAccepts);
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("the baseline is a valid envelope", () => {
    expect(AuditEnvelopeSchema.safeParse(baselineEnvelope()).success).toBe(true);
  });

  it("fails an uncapped validator on every field, citing AUD-09", () => {
    const verdict = checkAuditCaps(() => true);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => f.field)).toEqual([...FREE_FORM_FIELDS]);
    for (const finding of verdict.findings) expectCites(finding.message, finding.field);
    expect(verdict.report).toContain("AUD-09");
  });

  it("names only the field left uncapped", () => {
    const uncappedReason = (e: unknown) => {
      const copy = structuredClone(e) as { reason?: string };
      copy.reason = "ok";
      return schemaAccepts(copy);
    };
    const verdict = checkAuditCaps(uncappedReason);
    expect(verdict.findings.map((f) => f.field)).toEqual(["reason"]);
  });

  it("fails a validator that refuses the valid baseline", () => {
    const verdict = checkAuditCaps(() => false);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings[0]?.field).toBe("(baseline)");
    expectCites(verdict.findings[0]?.message ?? "", "baseline");
  });
});
