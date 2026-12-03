/** A check that reads the snapshot's described rows fails closed on a row it cannot read, never skipping it. */

import { describe, expect, it } from "vitest";
import { notAgentReachableCheck } from "../src/agent-authority.js";
import { consentNotAgentReachableCheck, contactKindsListedCheck, disclosureLabelCheck } from "../src/contact-checks.js";
import { moneyMovementCheck } from "../src/money-movement.js";
import { expectCites } from "./corpus.js";

const rows = [
  { name: "draft_mandate", resource_type: "kernel.mandate" },
  { name: "list_firms", resource_type: "desk.firm", side_effects: ["read"], surfaces: [], visibility: null },
];

describe("a snapshot row that names no capability, resource type or side effects", () => {
  it.each([
    ["checkNotAgentReachable", notAgentReachableCheck, "IDN-15"],
    ["checkMoneyMovement", moneyMovementCheck, "CAP-34"],
    ["checkContactKindsListed", contactKindsListedCheck, "CNT-02"],
    ["checkDisclosureLabel", disclosureLabelCheck, "CNT-10"],
    ["checkConsentNotAgentReachable", consentNotAgentReachableCheck, "CNT-04"],
  ] as const)("is a finding of %s", async (_name, check, rule) => {
    const findings = await check.run!({ name: "desk", path: "apps/desk", rows, own: {}, options: {} } as never);
    const [finding] = findings.filter((found) => found.message.includes("draft_mandate"));
    expect(finding?.rules).toEqual([rule]);
    expectCites(finding?.message ?? "", `${rule} undescribed row`);
  });
});
