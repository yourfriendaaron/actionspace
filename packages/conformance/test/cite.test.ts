/** `cite` and `docPath` resolve against this repository's contracts. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cite, docPath } from "../src/cite.js";
import {
  AuditRowSchema,
  AutomaticGrantSchema,
  DELTA_KINDS,
  InvokedBySchema,
  KernelJwtClaimsSchema,
  ProblemDetailsSchema,
} from "../src/index.js";
import { expectCites } from "./corpus.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const INSTALLED = "node_modules/@yourfriendaaron/contracts/";

/** The parsed ```json fences of a file under `contracts/`, in document order. */
function examples(file: string): Record<string, unknown>[] {
  const text = readFileSync(`${REPO}contracts/${file}`, "utf8");
  return [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(
    (m) => JSON.parse(m[1] ?? "") as Record<string, unknown>,
  );
}

describe("cite", () => {
  it("gives a rule its ID and the adopter path of the contract that defines it", () => {
    const m = cite("SEC-01").match(/^SEC-01 \((.+)\)$/);
    expect(m?.[1]).toMatch(/^node_modules\/@yourfriendaaron\/contracts\/contracts\/[^/]+\.md$/);
    const file = (m?.[1] ?? "").slice(INSTALLED.length);
    expect(readFileSync(`${REPO}${file}`, "utf8")).toContain("`SEC-01` ·");
  });

  it("throws on an ID no contract defines", () => {
    expect(() => cite("SEC-00")).toThrow("no rule SEC-00");
    expect(() => cite("toString")).toThrow();
  });

  it("gives a contracts-relative file its adopter path", () => {
    expect(docPath("contracts/guides/enforcement.md")).toBe(`${INSTALLED}contracts/guides/enforcement.md`);
  });
});

describe("check messages outside the lint and boundary catalogs", () => {
  it("cites a rule in every registry-delta reason", () => {
    for (const [kind, text] of Object.entries(DELTA_KINDS)) expectCites(text, kind);
  });

  it("cites a rule in every wire-shape refusal that names one", () => {
    const [row, indeterminate] = examples("guides/audit.md");
    const { external: _dropped, ...unasked } = indeterminate ?? {};
    const grant = examples("authz.md")[1];
    const [claims] = examples("jwt-claims.md");
    const refusals: [string, { safeParse: (v: unknown) => { success: boolean; error?: { issues: { message: string }[] } } }, unknown][] = [
      ["ERR-03", ProblemDetailsSchema, { ...examples("errors.md")[0], status: 599 }],
      ["AUTHZ-14", AutomaticGrantSchema, { ...grant, role: "billing.user" }],
      ["AUTHZ-14", AutomaticGrantSchema, { ...grant, role: "crm.admin" }],
      ["AUD-06c", AuditRowSchema, { ...row, build_stamp: "3.4.1" }],
      ["AUD-08", AuditRowSchema, { ...row, result: "denied", denied_reason: null }],
      ["AUD-08", AuditRowSchema, { ...row, result: "error", error_code: null }],
      ["AUD-08", AuditRowSchema, { ...indeterminate, error_code: null }],
      ["AUD-08", AuditRowSchema, unasked],
      ["JWT-04", KernelJwtClaimsSchema, { ...claims, principal_type: "service" }],
      ["CAP-12", InvokedBySchema, { kind: "capability", name: "Bad Name" }],
    ];
    for (const [id, schema, value] of refusals) {
      const messages = (schema.safeParse(value).error?.issues ?? []).map((issue) => issue.message);
      const cited = messages.filter((message) => message.includes(id));
      expect(cited.length, `${id} refusal: ${messages.join(" | ")}`).toBeGreaterThan(0);
      for (const message of cited) expectCites(message, id);
    }
  });
});
