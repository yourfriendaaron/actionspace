/**
 * `briefingTypesVerdict` and `playbookCallsVerdict` over declarations and
 * snapshots written here; the example app is held to both in
 * `cross-domain-briefing.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { CHECKS } from "../src/checks.js";
import { briefingTypesVerdict, playbookCallsVerdict } from "../src/playbooks.js";
import type { PlaybookDeclarationRow } from "../src/playbooks.js";

const enquiry: PlaybookDeclarationRow = {
  briefing_type: "investor_enquiry",
  starts_from: ["city", "email_domain"],
  domains: ["crm", "sites"],
};

const row = (name: string, resource_type: string, more: Record<string, unknown> = {}) => ({
  name,
  resource_type,
  side_effects: ["read"],
  search: null,
  key_filters: null,
  link: null,
  input: { type: "object", properties: {}, additionalProperties: false },
  ...more,
});
const filter = (field: string, key_kind = field, required = false) => ({ field, key_kind, required });

const SNAPSHOT = [
  row("list_firms", "crm.firm", { key_filters: [filter("city"), filter("email_domain")] }),
  row("list_sites", "sites.site", { key_filters: [filter("city")] }),
  row("list_linked_firms", "crm.firm", {
    link: { given: "record", field: "firm_id", resource_type: "crm.firm" },
    input: { type: "object", required: ["firm_id"] },
  }),
];

const kinds = (verdict: { findings: { briefing_type: string; kind: string }[] }) =>
  verdict.findings.map((finding) => `${finding.briefing_type}: ${finding.kind}`);

describe("briefingTypesVerdict", () => {
  it("passes a list whose every type has one playbook", () => {
    const verdict = briefingTypesVerdict({ briefing_types: ["investor_enquiry"], playbooks: [enquiry] });
    expect(verdict.ok).toBe(true);
    expect(verdict.report).toBe("Every briefing type (1) has its one playbook.");
  });

  it("fails a briefing type with no playbook, and says what to do", () => {
    const verdict = briefingTypesVerdict({ briefing_types: ["investor_enquiry", "first_contact"], playbooks: [enquiry] });
    expect(verdict.ok).toBe(false);
    expect(kinds(verdict)).toEqual(["first_contact: no_playbook"]);
    expect(verdict.report).toContain("first_contact: the briefing type has no playbook");
    expect(verdict.table).toEqual([
      { briefing_type: "investor_enquiry", playbooks: 1 },
      { briefing_type: "first_contact", playbooks: 0 },
    ]);
  });

  it("fails a type with two playbooks, a playbook outside the list, a type declared twice and an empty list", () => {
    expect(kinds(briefingTypesVerdict({ briefing_types: ["investor_enquiry"], playbooks: [enquiry, enquiry] }))).toEqual(["investor_enquiry: two_playbooks"]);
    expect(kinds(briefingTypesVerdict({ briefing_types: ["investor_enquiry"], playbooks: [enquiry, { ...enquiry, briefing_type: "press" }] }))).toEqual([
      "press: outside_the_list",
    ]);
    expect(kinds(briefingTypesVerdict({ briefing_types: ["investor_enquiry", "investor_enquiry"], playbooks: [enquiry] }))).toEqual([
      "investor_enquiry: declared_twice",
    ]);
    expect(kinds(briefingTypesVerdict({ briefing_types: [], playbooks: [] }))).toEqual(["(none): no_briefing_types"]);
  });
});

describe("playbookCallsVerdict", () => {
  it("passes a playbook whose every key kind a capability in its domains filters on, and lists which", () => {
    const verdict = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [enquiry] });
    expect(verdict.findings).toEqual([]);
    expect(verdict.calls).toEqual([
      { briefing_type: "investor_enquiry", key_kind: "city", capabilities: ["list_firms", "list_sites"] },
      { briefing_type: "investor_enquiry", key_kind: "email_domain", capabilities: ["list_firms"] },
    ]);
    expect(playbookCallsVerdict({ snapshot: JSON.stringify(SNAPSHOT), playbooks: [enquiry] }).ok).toBe(true);
  });

  it("fails a playbook naming a key kind no capability in its domains filters on", () => {
    const verdict = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...enquiry, starts_from: ["city", "registry_id"] }] });
    expect(kinds(verdict)).toEqual(["investor_enquiry: key_kind_unfiltered"]);
    expect(verdict.report).toContain('starts from the key kind "registry_id"');
    // The filter exists, in a domain the playbook leaves out.
    expect(kinds(playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...enquiry, domains: ["sites"] }] }))).toEqual(["investor_enquiry: key_kind_unfiltered"]);
  });

  it("fails a playbook naming a domain the registry lacks", () => {
    const verdict = playbookCallsVerdict({ snapshot: SNAPSHOT, playbooks: [{ ...enquiry, domains: ["crm", "sites", "billing"] }] });
    expect(kinds(verdict)).toEqual(["investor_enquiry: unknown_domain"]);
    expect(verdict.report).toContain('names the domain "billing"');
  });

  it("counts a capability as the runner does: a read, by a filter alone, never a link given a record or the search", () => {
    const only = (entry: Record<string, unknown>) =>
      kinds(playbookCallsVerdict({ snapshot: [entry], playbooks: [{ ...enquiry, starts_from: ["city"], domains: ["crm"] }] }));
    expect(only(row("list_firms", "crm.firm", { key_filters: [filter("city")] }))).toEqual([]);
    expect(only(row("retire_firms", "crm.firm", { key_filters: [filter("city")], side_effects: ["write"] }))).toEqual(["investor_enquiry: key_kind_unfiltered"]);
    expect(only(row("list_firms", "crm.firm", { key_filters: [filter("city")], side_effects: ["read", "external"] }))).toEqual([
      "investor_enquiry: key_kind_unfiltered",
    ]);
    expect(only(row("list_firms", "crm.firm", { key_filters: [filter("city")], input: { type: "object", required: ["fund_id"] } }))).toEqual([
      "investor_enquiry: key_kind_unfiltered",
    ]);
    // A link capability given a shared key is called by that key.
    expect(
      only(
        row("list_firms_at", "crm.firm", {
          key_filters: [filter("city", "city", true)],
          link: { given: "shared_key", field: "city", key_kind: "city" },
          input: { type: "object", required: ["city"] },
        }),
      ),
    ).toEqual([]);
    expect(
      only(
        row("list_linked_firms", "crm.firm", {
          key_filters: [filter("city")],
          link: { given: "record", field: "firm_id", resource_type: "crm.firm" },
          input: { type: "object", required: ["firm_id"] },
        }),
      ),
    ).toEqual(["investor_enquiry: key_kind_unfiltered"]);
    // The pipeline refuses the nested call of a capability that can cause a destructive one.
    expect(only(row("list_firms", "crm.firm", { key_filters: [filter("city")], invokes_destructive: true }))).toEqual(["investor_enquiry: key_kind_unfiltered"]);
    expect(only(row("list_firms", "crm.firm", { key_filters: [filter("city")], invokes_destructive: null }))).toEqual([]);
    expect(only(row("search_records", "crm.firm", { key_filters: [filter("city")], search: { resource_types: [] } }))).toEqual([
      "investor_enquiry: key_kind_unfiltered",
    ]);
  });

  it("fails a playbook with a type of ingested external text in scope and no ingested budget", () => {
    const search = row("search_records", "search.search_entry", {
      search: {
        resource_types: [
          { resource_type: "crm.firm", external_text: null },
          { resource_type: "crm.enquiry", external_text: "email_body" },
          { resource_type: "mail.message", external_text: "email_body" },
        ],
      },
    });
    const snapshot = [...SNAPSHOT, search];
    const bare = playbookCallsVerdict({ snapshot, playbooks: [enquiry] });
    expect(kinds(bare)).toEqual(["investor_enquiry: no_ingested_budget"]);
    expect(bare.report).toContain("crm.enquiry in scope, built from ingested external text, and declares no ingested_budget");
    // The mail domain is out of this playbook's scope, so its type asks nothing of it.
    expect(bare.report).not.toContain("mail.message");
    expect(kinds(playbookCallsVerdict({ snapshot, playbooks: [{ ...enquiry, ingested_budget: null }] }))).toEqual(["investor_enquiry: no_ingested_budget"]);
    expect(playbookCallsVerdict({ snapshot, playbooks: [{ ...enquiry, ingested_budget: 800 }] }).ok).toBe(true);
    expect(playbookCallsVerdict({ snapshot, playbooks: [{ ...enquiry, domains: ["sites"], starts_from: ["city"] }] }).ok).toBe(true);
  });

  it("fails a snapshot that is no serialized registry", () => {
    expect(kinds(playbookCallsVerdict({ snapshot: "not json", playbooks: [enquiry] }))).toEqual(["(none): not_a_registry"]);
  });

  it("is run from an app's tests and is no entry of CHECKS, like the golden-set runner", () => {
    const names = CHECKS.map((check) => check.name);
    expect(names).not.toContain(briefingTypesVerdict.name);
    expect(names).not.toContain(playbookCallsVerdict.name);
    expect(names).not.toContain("runGoldenSet");
  });
});
