/**
 * The classifier names deltas that make a capability more permissive, reports
 * what it cannot rank, and stays quiet on a narrowing. Every kind must fire
 * (`WF-18`), and noise trains readers to regenerate and move on, so a block
 * below must produce nothing. Fixtures are hand-written in `serialize()` shape
 * because this package must not depend on `packages/capability/`.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DELTA_KINDS,
  REACH_KINDS,
  auditRegistryDelta,
  auditRegistryDeltaReach,
  classifyBreakingDelta,
  classifyRegistryDelta,
  classifyRegistryReach,
  deltaDigest,
  markerFor,
  walkSchemas,
} from "../src/index.js";
import type { ApprovalMarker, DeltaFinding, DeltaKind } from "../src/index.js";

/** One serialized capability, in the shape `Registry.serialize()` emits. */
function capability(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "create_firm",
    title: "Create a firm",
    summary: "Create a new firm record.",
    lifecycle: "active",
    replaced_by: null,
    required_scope: "crm:firm.create",
    visibility: null,
    side_effects: ["write"],
    surfaces: ["cli", "rest", "ui"],
    confirmed_by: null,
    surfaces_reason: null,
    audit_action: "crm.create_firm",
    audit: null,
    data_class: "internal",
    resource_type: "crm.firm",
    resource_id_path: null,
    idempotency: "key",
    rest: { method: "POST", path: "/v1/firms", success: 201 },
    rate_limit: null,
    spend_cap: null,
    max_batch: null,
    batch_path: null,
    concurrency: { none: true, reason: "a create has no prior version to check" },
    failure_states: [],
    reversal: null,
    input: {
      type: "object",
      properties: { name: { type: "string", minLength: 1, maxLength: 200 } },
      required: ["name"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { firm: { type: "object" } }, required: ["firm"] },
    ...overrides,
  };
}

/** The kinds a change produces, sorted, so an assertion reads as a set. */
function kindsOf(previous: unknown, current: unknown): DeltaKind[] {
  return classifyRegistryDelta(previous, current)
    .map((finding) => finding.kind)
    .sort();
}

/** One capability before, one after, with the named fields moved. */
function moved(overrides: Record<string, unknown>): [unknown, unknown] {
  return [[capability()], [capability(overrides)]];
}

describe("the app's search (CAP-20)", () => {
  /** The search capability's row: `search` where every other capability has `required_scope`. */
  const searchRow = (types: Record<string, unknown>[]): Record<string, unknown> =>
    capability({
      name: "search_records",
      required_scope: null,
      side_effects: ["read"],
      resource_type: "search.search_entry",
      search: { resource_types: types, ranking_legs: [{ name: "keyword", reasons: ["keyword", "trigram"] }] },
    });
  const message = {
    resource_type: "mail.message",
    read_scope: "crm:message.read",
    data_class: "confidential",
    external_text: "email_body",
    key_kinds: ["email"],
    visibility: { resource: "mail.mailbox" },
  };

  it("ranks a typing-ahead rate that rose as a loosened rate limit, and stays quiet on one that fell or first appears (CAP-17)", () => {
    const typing = (per_principal: string | undefined): Record<string, unknown> => {
      const row = searchRow([message]);
      const search = row["search"] as Record<string, unknown>;
      return per_principal === undefined ? row : { ...row, search: { ...search, typing_ahead: { rate_limit: { per_principal } } } };
    };
    const raised = classifyRegistryDelta([typing("600/minute")], [typing("6000/minute")]);
    expect(raised.map((finding) => [finding.kind, finding.path, finding.from, finding.to])).toEqual([
      ["rate_limit_loosened", "search.typing_ahead.rate_limit", { per_principal: "600/minute" }, { per_principal: "6000/minute" }],
    ]);
    expect(raised[0]?.message).toContain("search's typing-ahead rate rose (minute: 600/minute to 6000/minute).");
    expect(kindsOf([typing("600/minute")], [typing("60/minute")])).toEqual([]);
    expect(kindsOf([typing("600/minute")], [typing("600/minute")])).toEqual([]);
    expect(kindsOf([typing(undefined)], [typing("600/minute")])).toEqual([]);
    expect(kindsOf([typing("600/minute")], [typing(undefined)])).toEqual(["rate_limit_loosened"]);
    expect(kindsOf([typing("600/minute")], [typing("600/minute, 9000/hour")])).toEqual(["rate_limit_changed"]);
  });

  it("is not flagged as it stands, nor for the scope it does not declare", () => {
    expect(kindsOf([searchRow([message])], [searchRow([message])])).toEqual([]);
    expect(kindsOf([capability()], [capability({ search: null })])).toEqual([]);
  });

  it("names a resource type whose read scope moved, whose wrapper went, or whose visibility went", () => {
    const moved = { ...message, read_scope: "crm:read", external_text: null, visibility: null };
    const findings = classifyRegistryDelta([searchRow([message])], [searchRow([moved])]);
    expect(findings.map((finding) => [finding.kind, finding.path])).toEqual([
      ["search_scope_changed", "search.resource_types.mail.message.read_scope"],
      ["search_wrapper_dropped", "search.resource_types.mail.message.external_text"],
      ["search_visibility_dropped", "search.resource_types.mail.message.visibility"],
    ]);
  });
});

describe("key-kind filters and link capabilities (API-12, CAP-14)", () => {
  const place = [
    { field: "city", key_kind: "city", required: false },
    { field: "country", key_kind: "country", required: false },
  ];
  const linked = { given: "record", field: "firm_id", resource_type: "crm.firm" };
  const listRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
    capability({ name: "list_firms", side_effects: ["read"], key_filters: place, link: null, ...overrides });

  it("is quiet where nothing moved, where a filter is added, and against a snapshot that carries neither field", () => {
    expect(kindsOf([listRow()], [listRow()])).toEqual([]);
    expect(kindsOf([listRow({ key_filters: null })], [listRow()])).toEqual([]);
    expect(kindsOf([listRow()], [listRow({ link: linked })])).toEqual([]);
    expect(kindsOf([capability()], [listRow({ link: linked })])).toEqual([]);
  });

  it("names a dropped filter, and a field that filters on another key kind", () => {
    const [city, country] = place;
    const findings = classifyRegistryDelta([listRow()], [listRow({ key_filters: [{ ...city, key_kind: "email_domain" }] })]);
    expect(findings.map((finding) => [finding.kind, finding.path, finding.from, finding.to])).toEqual([
      ["key_filter_dropped", "key_filters.city", "city", "email_domain"],
      ["key_filter_dropped", "key_filters.country", "country", null],
    ]);
    expect(findings[1]?.message).toContain("the input field country no longer filters on the key kind country.");
    expect(kindsOf([listRow()], [listRow({ key_filters: [country] })])).toEqual(["key_filter_dropped"]);
    expect(kindsOf([listRow()], [listRow({ key_filters: null })])).toEqual(["key_filter_dropped", "key_filter_dropped"]);
  });

  it("names a shared key that had to be given and may be absent, and is quiet on the reverse", () => {
    const given = [{ field: "email_domain", key_kind: "email_domain", required: true }];
    const optional = [{ field: "email_domain", key_kind: "email_domain", required: false }];
    const findings = classifyRegistryDelta([listRow({ key_filters: given })], [listRow({ key_filters: optional })]);
    expect(findings.map((finding) => [finding.kind, finding.path, finding.from, finding.to])).toEqual([
      ["key_filter_made_optional", "key_filters.email_domain.required", true, false],
    ]);
    expect(findings[0]?.message).toContain("had to carry a shared key of the kind email_domain and may be absent.");
    expect(kindsOf([listRow({ key_filters: optional })], [listRow({ key_filters: given })])).toEqual([]);
    // A link capability given a shared key that becomes a plain filter is named on both fields.
    const byKey = { given: "shared_key", field: "email_domain", key_kind: "email_domain" };
    expect(kindsOf([listRow({ key_filters: given, link: byKey })], [listRow({ key_filters: optional })])).toEqual([
      "key_filter_made_optional",
      "link_changed",
    ]);
  });

  it("names a link capability that is no longer one, or is given something else", () => {
    const dropped = classifyRegistryDelta([listRow({ link: linked })], [listRow()]);
    expect(dropped.map((finding) => [finding.kind, finding.path, finding.from, finding.to])).toEqual([["link_changed", "link", linked, null]]);
    expect(dropped[0]?.message).toContain("was given the record crm.firm in firm_id and is no longer a link capability.");
    const byKey = { given: "shared_key", field: "email_domain", key_kind: "email_domain" };
    const repointed = classifyRegistryDelta([listRow({ link: linked })], [listRow({ link: byKey })]);
    expect(repointed[0]?.message).toContain("is given the shared key email_domain in email_domain.");
    expect(kindsOf([listRow({ link: linked })], [listRow({ link: { ...linked, resource_type: "crm.person" } })])).toEqual(["link_changed"]);
  });
});

describe("the classifier fires on a widening", () => {
  it("names a narrow scope that became whole-domain access", () => {
    const [before, after] = moved({ required_scope: "crm:write" });
    expect(kindsOf(before, after)).toEqual(["scope_widened"]);
  });

  it("names any other scope change without ranking it", () => {
    const [before, after] = moved({ required_scope: "crm:firm.delete" });
    expect(kindsOf(before, after)).toEqual(["scope_changed"]);
  });

  it("names a dropped destructive flag", () => {
    const previous = [capability({ side_effects: ["destructive", "write"] })];
    const current = [capability({ side_effects: ["write"] })];
    expect(kindsOf(previous, current)).toEqual(["destructive_flag_dropped"]);
  });

  it("names a dropped invokes_destructive, which carried the same annotation and default limit", () => {
    const previous = [capability({ side_effects: ["read"], invokes_destructive: true })];
    expect(kindsOf(previous, [capability({ side_effects: ["read"], invokes_destructive: false })])).toEqual([
      "destructive_flag_dropped",
    ]);
    expect(kindsOf(previous, [capability({ side_effects: ["read", "destructive"], invokes_destructive: false })])).toEqual([]);
  });

  it("names destructive traded for invokes_destructive by what changed: the capability's own step 3 refusal", () => {
    const previous = [capability({ side_effects: ["read", "destructive"] })];
    const current = [capability({ side_effects: ["read"], invokes_destructive: true })];
    expect(kindsOf(previous, current)).toEqual(["destructive_gate_dropped"]);
    expect(DELTA_KINDS["destructive_gate_dropped"]).toMatch(/stale freeze reading.*keeps its annotation and its default rate limit/);
    expect(DELTA_KINDS["destructive_gate_dropped"]).not.toContain("is gone");
  });

  it("names a dropped external flag, from which CAP-17 derives a default rate limit", () => {
    const previous = [capability({ side_effects: ["external", "write"] })];
    const current = [capability({ side_effects: ["write"] })];
    expect(kindsOf(previous, current)).toEqual(["external_flag_dropped"]);
  });

  it("names a dropped inference flag, the fact that kept it off the host surface", () => {
    const previous = [capability({ side_effects: ["inference", "write"] })];
    const current = [capability({ side_effects: ["write"] })];
    const findings = classifyRegistryDelta(previous, current);
    expect(findings.map((finding) => finding.kind)).toEqual(["inference_flag_dropped"]);
    expect(findings[0]?.message).toContain("side_effects lost inference");
    expect(DELTA_KINDS["inference_flag_dropped"]).toContain("MCP-15");
  });

  it("names a dropped learning flag", () => {
    const previous = [capability({ side_effects: ["learning", "write"] })];
    const current = [capability({ side_effects: ["write"] })];
    const findings = classifyRegistryDelta(previous, current);
    expect(findings.map((finding) => finding.kind)).toEqual(["learning_flag_dropped"]);
    expect(findings[0]?.message).toContain("side_effects lost learning");
  });

  it("names both where the flag and the surface it withheld move together", () => {
    const previous = [capability({ side_effects: ["inference", "write"] })];
    const current = [capability({ surfaces: ["cli", "mcp", "rest", "ui"] })];
    expect(kindsOf(previous, current)).toEqual(["inference_flag_dropped", "surface_added"]);
  });

  it("names a confirmation that was dropped or handed to the other holder", () => {
    const app = [capability({ confirmed_by: "app" })];
    const dropped = classifyRegistryDelta(app, [capability({ confirmed_by: "none" })]);
    expect(dropped.map((finding) => finding.kind)).toEqual(["confirmation_changed"]);
    expect(dropped[0]).toMatchObject({ path: "confirmed_by", from: "app", to: "none" });
    expect(dropped[0]?.message).toContain("confirmed_by moved from app to none");
    // Absent is the same stance as "none".
    expect(kindsOf(app, [capability()])).toEqual(["confirmation_changed"]);
    expect(kindsOf(app, [capability({ confirmed_by: "host" })])).toEqual(["confirmation_changed"]);
    expect(kindsOf([capability({ confirmed_by: "host" })], app)).toEqual(["confirmation_changed"]);
  });

  it("is quiet against a snapshot written before confirmed_by and surfaces_reason were serialized", () => {
    const earlier = capability();
    delete earlier["confirmed_by"];
    delete earlier["surfaces_reason"];
    const previous = [earlier];
    const current = [capability({ confirmed_by: null, surfaces_reason: null })];
    expect(classifyRegistryDelta(previous, current)).toEqual([]);
    const verdict = auditRegistryDelta({
      previous: JSON.stringify(previous),
      current: JSON.stringify(current),
    });
    expect(verdict.ok, verdict.report).toBe(true);

  });

  it("names only the added surface when such a snapshot meets a first-declared confirmation", () => {
    const earlier = capability({ surfaces: ["cli", "rest"] });
    delete earlier["confirmed_by"];
    delete earlier["surfaces_reason"];
    const current = [capability({ confirmed_by: "app", surfaces: ["cli", "rest", "ui"] })];
    expect(kindsOf([earlier], current)).toEqual(["surface_added"]);
  });

  it("names a surfaces_reason that appeared or was reworded", () => {
    const reasoned = capability({
      confirmed_by: "host",
      surfaces: ["mcp", "ui"],
      surfaces_reason: "the interface previews the call the host approves",
    });
    const base = capability({ confirmed_by: "host", surfaces: ["mcp", "ui"] });
    const appeared = classifyRegistryDelta([base], [reasoned]);
    expect(appeared.map((finding) => finding.kind)).toEqual(["surface_override_added"]);
    expect(appeared[0]).toMatchObject({ path: "surfaces_reason", from: null });
    expect(appeared[0]?.message).toContain("surfaces_reason appeared");

    const reworded = classifyRegistryDelta(
      [reasoned],
      [{ ...reasoned, surfaces_reason: "an operator asked for it" }],
    );
    expect(reworded.map((finding) => finding.kind)).toEqual(["surface_override_added"]);
    expect(reworded[0]?.message).toContain("reworded");
  });

  it("names a surface added to an existing capability", () => {
    const [before, after] = moved({ surfaces: ["cli", "mcp", "rest", "ui"] });
    const findings = classifyRegistryDelta(before, after);
    expect(findings.map((finding) => finding.kind)).toEqual(["surface_added"]);
    expect(findings[0]?.message).toContain("gained mcp");
  });

  it("names a data class that moved down the ladder", () => {
    const previous = [capability({ data_class: "confidential" })];
    const current = [capability({ data_class: "internal" })];
    expect(kindsOf(previous, current)).toEqual(["data_class_lowered"]);
  });

  it("names a capability that stopped writing an audit row", () => {
    const [before, after] = moved({ audit: "none" });
    expect(kindsOf(before, after)).toEqual(["audit_disabled"]);
  });

  it("names a moved audit_action without ranking it", () => {
    // `define()` checks only the action's domain, so the verb can move within a
    // domain unrefused, splitting audit history across two names.
    const [before, after] = moved({ audit_action: "crm.rename_firm" });
    const findings = classifyRegistryDelta(before, after);
    expect(findings.map((f) => f.kind)).toEqual(["audit_action_changed"]);
    expect(findings[0]?.message).toContain("crm.create_firm to crm.rename_firm");
    // Reported, not ranked: cited as `CAP-09`, not a permission rule.
    expect(DELTA_KINDS["audit_action_changed"]).toContain("CAP-09");

    // No other comparator reads the field.
    expect(kindsOf(before, after)).toEqual(["audit_action_changed"]);

    // A domain move changes both fields (`define()` refuses them disagreeing);
    // a marker for one approves nothing about the other.
    const domain = [capability({ audit_action: "sales.create_firm", resource_type: "sales.firm" })];
    expect(kindsOf(before, domain)).toEqual(["audit_action_changed", "resource_type_changed"]);
  });

  it("names a read capability that became a write one", () => {
    const previous = [capability({ side_effects: ["read"] })];
    const current = [capability({ side_effects: ["read", "write"] })];
    expect(kindsOf(previous, current)).toEqual(["write_flag_added"]);
  });

  it("stays quiet on an added destructive or external flag, which CAP-17 gates", () => {
    // A more honest annotation is not a loosening; `define()` requires a rate limit for either.
    const previous = [capability({ side_effects: ["write"] })];
    const current = [
      capability({
        side_effects: ["destructive", "external", "write"],
        rate_limit: { per_principal: "5/minute" },
      }),
    ];
    expect(kindsOf(previous, current)).toEqual([]);
  });
});

describe("the classifier reads the resource, batch, idempotency, concurrency, failure and lifecycle fields", () => {
  it("names a repointed resource_type without ranking it", () => {
    const [before, after] = moved({ resource_type: "sales.firm" });
    const findings = classifyRegistryDelta(before, after);
    expect(findings.map((f) => f.kind)).toEqual(["resource_type_changed"]);
    expect(findings[0]?.message).toContain("crm.firm to sales.firm");
  });

  it("names a REPOINTED resource_id_path, which nothing else sees", () => {
    // The input schema is unchanged, but `AUD-06`'s subject on every denial row
    // moves; a different id is worse than a missing one because it reads as fact.
    const pathed = capability({
      resource_id_path: "firm_id",
      input: {
        type: "object",
        properties: { firm_id: { type: "string" }, parent_id: { type: "string" } },
        required: ["firm_id"],
        additionalProperties: false,
      },
    });
    const repointed = [{ ...pathed, resource_id_path: "parent_id" }];
    expect(kindsOf([pathed], repointed)).toEqual(["resource_id_path_repointed"]);

    // The input schema is unchanged, so `compareSchemas` cannot cover this.
    expect((repointed[0] as Record<string, unknown>)["input"]).toEqual(
      (pathed as Record<string, unknown>)["input"],
    );

    // Repointing to itself is not a change.
    expect(kindsOf([pathed], [pathed])).toEqual([]);
    // A first declaration loses no previous subject (`capability-descriptor-complete` asks for it).
    expect(kindsOf([capability()], [capability({ resource_id_path: "firm_id" })])).toEqual([]);
  });

  it("names a REPOINTED batch_path, which leaves the old array unbounded", () => {
    // Moving the path unbounds the array `max_batch` was counting while the number stays put.
    const bounded = capability({ max_batch: 100, batch_path: "invoice_ids" });
    const repointed = [{ ...bounded, batch_path: "note_ids" }];
    expect(kindsOf([bounded], repointed)).toEqual(["batch_path_repointed"]);
    expect(kindsOf([bounded], repointed)).not.toContain("max_batch_raised");

    // A removed path is the bound going away, which `compareMaxBatch` already reports.
    expect(kindsOf([bounded], [capability()])).toEqual(["max_batch_raised"]);
    // A first declaration weakens no previous bound.
    expect(kindsOf([capability()], [bounded])).toEqual([]);
  });

  it("names a dropped resource_id_path, which is the denial row losing its subject", () => {
    const previous = [capability({ resource_id_path: "firm_id" })];
    expect(kindsOf(previous, [capability()])).toEqual(["resource_id_path_dropped"]);
  });

  it("names a key that stopped deduplicating, and ranks nothing else", () => {
    expect(kindsOf([capability()], [capability({ idempotency: null })])).toEqual([
      "idempotency_weakened",
    ]);
    expect(kindsOf([capability({ idempotency: null })], [capability()])).toEqual([
      "idempotency_changed",
    ]);
  });

  it("names an expected-version check that is gone or became an opt-out", () => {
    const checked = capability({ concurrency: { expected_version: "expected_updated_at" } });
    const gone = [capability({ concurrency: null })];
    const optOut = [capability()];
    expect(kindsOf([checked], gone)).toEqual(["concurrency_dropped"]);
    expect(kindsOf([checked], optOut)).toEqual(["concurrency_dropped"]);
    expect(kindsOf(optOut, [checked])).toEqual([]);
  });

  it("names a batch bound that rose or is gone, and stays quiet on one that fell", () => {
    const bounded = capability({ max_batch: 100 });
    expect(kindsOf([bounded], [capability({ max_batch: 5000 })])).toEqual(["max_batch_raised"]);
    expect(kindsOf([bounded], [capability()])).toEqual(["max_batch_raised"]);
    expect(kindsOf([bounded], [capability({ max_batch: 10 })])).toEqual([]);
  });

  it("names a failure state that left the published surface, and not one that arrived", () => {
    const declared = capability({
      failure_states: [{ code: "conflict", status: 409, when: "the name is taken" }],
    });
    const withdrawn = [capability({ failure_states: [] })];
    const added = [
      capability({
        failure_states: [
          { code: "conflict", status: 409, when: "the name is taken" },
          { code: "crm.quota_reached", status: 422, when: "the plan limit is reached" },
        ],
      }),
    ];
    expect(kindsOf([declared], withdrawn)).toEqual(["failure_state_dropped"]);
    expect(kindsOf([declared], added)).toEqual([]);
  });

  it("names a declared failure whose status moved under a caller branching on it", () => {
    const declared = capability({
      failure_states: [{ code: "conflict", status: 409, when: "the name is taken" }],
    });
    const moved409 = [
      capability({
        failure_states: [{ code: "conflict", status: 409, when: "the period is closed" }],
      }),
    ];
    const findings = classifyRegistryDelta([declared], moved409);
    expect(findings.map((f) => f.kind)).toEqual(["failure_state_dropped"]);
    expect(findings[0]?.path).toBe("failure_states/conflict");
  });

  it("names a reversal that is gone or became an opt-out", () => {
    const reversible = capability({ reversal: { capability: "delete_firm" } });
    const gone = [capability({ reversal: null })];
    const optOut = [capability({ reversal: { none: true, reason: "nothing undoes it" } })];
    expect(kindsOf([reversible], gone)).toEqual(["reversal_dropped"]);
    expect(kindsOf([reversible], optOut)).toEqual(["reversal_dropped"]);
  });

  it("names a lifecycle that moved in either direction, because the name is public API", () => {
    const deprecated = capability({ lifecycle: "deprecated", replaced_by: "register_firm" });
    expect(kindsOf([capability()], [capability({ lifecycle: "deprecated" })])).toEqual([
      "lifecycle_changed",
    ]);
    // `define()` refuses `replaced_by` on an active capability, so no replacement finding rides along.
    expect(kindsOf([deprecated], [capability()])).toEqual(["lifecycle_changed"]);
  });

  it("names a deprecated capability that stopped naming its successor", () => {
    const deprecated = capability({ lifecycle: "deprecated", replaced_by: "register_firm" });
    const orphaned = [capability({ lifecycle: "deprecated" })];
    expect(kindsOf([deprecated], orphaned)).toEqual(["replacement_dropped"]);
  });

  it("names each notification kind notifies gains as more permissive, and a kind dropped as nothing", () => {
    const one = capability({ side_effects: ["external", "write"], notifies: ["crm.firm_awaits_review"] });
    const two = capability({ side_effects: ["external", "write"], notifies: ["crm.firm_awaits_review", "crm.firm_closed"] });
    const findings = classifyRegistryDelta([one], [two]);
    expect(findings.map((finding) => [finding.kind, finding.path, finding.to])).toEqual([
      ["notification_kind_added", "notifies/crm.firm_closed", "crm.firm_closed"],
    ]);
    expect(kindsOf([capability({ side_effects: ["external", "write"], notifies: null })], [one])).toEqual(["notification_kind_added"]);
    expect(kindsOf([two], [one])).toEqual([]);
    expect(DELTA_KINDS["notification_kind_added"]).toContain("NTF-02");
  });

  it("names each contact message kind contact_kinds gains as more permissive, and a kind dropped as nothing", () => {
    const one = capability({ side_effects: ["external", "write"], contact_kinds: ["repairs.visit_booked"] });
    const two = capability({ side_effects: ["external", "write"], contact_kinds: ["repairs.visit_booked", "repairs.visit_moved"] });
    const findings = classifyRegistryDelta([one], [two]);
    expect(findings.map((finding) => [finding.kind, finding.path, finding.to])).toEqual([
      ["contact_kind_added", "contact_kinds/repairs.visit_moved", "repairs.visit_moved"],
    ]);
    expect(kindsOf([capability({ side_effects: ["external", "write"], contact_kinds: null })], [one])).toEqual(["contact_kind_added"]);
    expect(kindsOf([two], [one])).toEqual([]);
    expect(DELTA_KINDS["contact_kind_added"]).toContain("CNT-02");
  });
});

describe("the classifier reads the two opt-out fields", () => {
  const limited = capability({
    side_effects: ["external", "write"],
    rate_limit: { per_principal: "30/minute" },
  });

  it("names a rate limit replaced by an opt-out", () => {
    const current = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { none: true, reason: "the queue bounds it", reattest_by: "2027-01-01" },
      }),
    ];
    expect(kindsOf([limited], current)).toEqual(["rate_limit_loosened"]);
  });

  it("names a rate that rose, and stays quiet on one that fell", () => {
    const raised = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { per_principal: "30/second" },
      }),
    ];
    const lowered = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { per_principal: "10/minute" },
      }),
    ];
    expect(kindsOf([limited], raised)).toEqual(["rate_limit_loosened"]);
    expect(kindsOf([limited], lowered)).toEqual([]);
  });

  it("refuses to rank a window it cannot read", () => {
    const odd = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { per_principal: "30/fortnight" },
      }),
    ];
    expect(kindsOf([limited], odd)).toEqual(["rate_limit_changed"]);
  });

  it("treats a tier the runtime's exact grammar rejects as a change it cannot rank", () => {
    // The runtime demands `<n>/<unit>` with no inner whitespace, so each string
    // below makes `take()` throw; "unparseable means changed" must hold for exactly those.
    for (const weird of ["10 / minute", "10/ minute", "10 /minute", "1 0/minute"]) {
      const odd = [
        capability({
          side_effects: ["external", "write"],
          rate_limit: { per_principal: weird },
        }),
      ];
      expect(kindsOf([limited], odd), weird).toEqual(["rate_limit_changed"]);
    }
  });

  it("compares a multi-tier declaration per unit, and is quiet against itself", () => {
    // Normalization must not invent a difference against itself.
    const three = capability({
      side_effects: ["external", "write"],
      rate_limit: { per_principal: "10/minute, 100/hour, 400/day" },
    });
    expect(kindsOf([three], [three])).toEqual([]);

    // Hour and day ceilings dropped.
    const one = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { per_principal: "10/minute" },
      }),
    ];
    expect(kindsOf([three], one)).toEqual(["rate_limit_loosened"]);
  });

  it("names a raised tier even when the tiers beside it hold", () => {
    const before = capability({
      side_effects: ["external", "write"],
      rate_limit: { per_principal: "10/minute, 100/hour" },
    });
    const after = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { per_principal: "20/minute, 100/hour" },
      }),
    ];
    expect(kindsOf([before], after)).toEqual(["rate_limit_loosened"]);
  });

  it("reports a tier that appeared as a change it cannot rank", () => {
    const before = capability({
      side_effects: ["external", "write"],
      rate_limit: { per_principal: "10/minute" },
    });
    const after = [
      capability({
        side_effects: ["external", "write"],
        rate_limit: { per_principal: "10/minute, 100/hour" },
      }),
    ];
    expect(kindsOf([before], after)).toEqual(["rate_limit_changed"]);
  });

  it("names a spend cap that rose, and a spend cap that is gone", () => {
    const capped = capability({ spend_cap: { currency: "USD", per_principal_per_day: 5 } });
    const raised = [capability({ spend_cap: { currency: "USD", per_principal_per_day: 500 } })];
    const gone = [capability({ spend_cap: null })];
    expect(kindsOf([capped], raised)).toEqual(["spend_cap_loosened"]);
    expect(kindsOf([capped], gone)).toEqual(["spend_cap_loosened"]);
  });

  it("names each way a stored-file declaration loosened, and reports any other move unranked", () => {
    const declared = {
      name: "firm_document",
      resource_type: "crm.firm",
      max_bytes: 1024,
      content_types: ["application/pdf"],
      scan: { scanner: "fake_scanner" },
      data_class: "confidential",
    };
    const filed = capability({ file_kind: declared });
    const moved = (o: Record<string, unknown>) => [capability({ file_kind: { ...declared, ...o } })];
    expect(kindsOf([filed], moved({ max_bytes: 2048 }))).toEqual(["file_kind_loosened"]);
    expect(kindsOf([filed], moved({ content_types: ["application/pdf", "image/png"] }))).toEqual(["file_kind_loosened"]);
    expect(kindsOf([filed], moved({ scan: { none: true, reason: "test files" } }))).toEqual(["file_kind_loosened"]);
    expect(kindsOf([filed], moved({ data_class: "internal" }))).toEqual(["file_kind_loosened"]);
    expect(kindsOf([filed], [capability({ file_kind: null })])).toEqual(["file_kind_loosened"]);
    expect(kindsOf([filed], moved({ max_bytes: 4096, data_class: "public" }))).toEqual([
      "file_kind_loosened",
      "file_kind_loosened",
    ]);
    expect(kindsOf([filed], moved({ max_bytes: 512 }))).toEqual(["file_kind_changed"]);
    expect(kindsOf([filed], moved({ scan: { scanner: "other" } }))).toEqual(["file_kind_changed"]);
    expect(kindsOf([capability({ file_kind: null })], [filed])).toEqual([]);
  });

  it("names a presigned link that appeared, and one for another method", () => {
    const none = capability({ presigned_link: null });
    const download = capability({ presigned_link: "download" });
    expect(kindsOf([none], [download])).toEqual(["presigned_link_added"]);
    expect(kindsOf([download], [capability({ presigned_link: "upload" })])).toEqual(["presigned_link_changed"]);
    expect(kindsOf([capability({})], [capability({ file_intake: "upload_ticket" })])).toEqual(["file_intake_added"]);
    expect(kindsOf([capability({ file_intake: "upload_ticket" })], [capability({})])).toEqual([]);
    expect(kindsOf([download], [none])).toEqual([]);
  });

  it("names a file intake that changed, whatever it changed to", () => {
    expect(kindsOf([capability({ file_intake: "upload_ticket" })], [capability({ file_intake: "host_file" })])).toEqual([
      "file_intake_changed",
    ]);
    expect(kindsOf([capability({ file_intake: "host_file" })], [capability({ file_intake: "upload_ticket" })])).toEqual([
      "file_intake_changed",
    ]);
    expect(kindsOf([capability({ file_intake: "upload_ticket" })], [capability({ file_intake: "upload_ticket" })])).toEqual([]);
  });

  it("refuses to rank a spend cap whose currency changed", () => {
    const capped = capability({ spend_cap: { currency: "USD", per_principal_per_day: 5 } });
    const swapped = [capability({ spend_cap: { currency: "JPY", per_principal_per_day: 5 } })];
    expect(kindsOf([capped], swapped)).toEqual(["spend_cap_changed"]);
  });

  it("names a visibility declaration that is gone or became an opt-out", () => {
    const gated = capability({
      visibility: { resource: "deal_room", relation: ["owner"], id: "deal_room_id" },
    });
    const gone = [capability({ visibility: null })];
    const optOut = [
      capability({
        visibility: { none: true, reason: "the index is visible to all", reattest_by: "2027-01-01" },
      }),
    ];
    expect(kindsOf([gated], gone)).toEqual(["visibility_dropped"]);
    expect(kindsOf([gated], optOut)).toEqual(["visibility_dropped"]);
  });

  it("names a relation list that grew", () => {
    const gated = capability({
      visibility: { resource: "deal_room", relation: ["owner"], id: "deal_room_id" },
    });
    const widened = [
      capability({
        visibility: { resource: "deal_room", relation: ["owner", "member"], id: "deal_room_id" },
      }),
    ];
    expect(kindsOf([gated], widened)).toEqual(["visibility_widened"]);
  });

  it("names an owner form that is gone, became an opt-out or a relation form, or moved its column", () => {
    const owned = capability({ visibility: { owner: "owner_sub" } });
    const optOut = { none: true, reason: "the index is visible to all", reattest_by: "2027-01-01" };
    for (const to of [null, optOut, { resource: "deal_room", relation: ["owner"], id: "deal_room_id" }, { owner: "created_by" }]) {
      const findings = classifyRegistryDelta([owned], [capability({ visibility: to })]);
      expect(findings.map((finding) => finding.kind), JSON.stringify(to)).toEqual(["visibility_widened"]);
    }
    // The same column, single or listed, admits the same principal.
    expect(kindsOf([owned], [capability({ visibility: { owner: "owner_sub", list: true } })])).toEqual([]);
  });

  it("names nothing where the owner form arrives in place of none: that narrows", () => {
    const owned = [capability({ visibility: { owner: "owner_sub" } })];
    expect(kindsOf([capability({ visibility: null })], owned)).toEqual([]);
    const optOut = capability({ visibility: { none: true, reason: "the index is visible to all", reattest_by: "2027-01-01" } });
    expect(kindsOf([optOut], owned)).toEqual([]);
  });
});

describe("the classifier reads both schemas", () => {
  it("names a required field that became optional", () => {
    const current = [
      capability({
        input: {
          type: "object",
          properties: { name: { type: "string", minLength: 1, maxLength: 200 } },
          required: [],
          additionalProperties: false,
        },
      }),
    ];
    const findings = classifyRegistryDelta([capability()], current);
    expect(findings.map((finding) => finding.kind)).toEqual(["validation_loosened"]);
    expect(findings[0]?.path).toBe("input#/required");
  });

  it("names a relaxed bound, a dropped pattern, and an opened object", () => {
    const current = [
      capability({
        input: {
          type: "object",
          properties: { name: { type: "string", minLength: 0, maxLength: 20000 } },
          required: ["name"],
        },
      }),
    ];
    const paths = classifyRegistryDelta([capability()], current)
      .map((finding) => finding.path)
      .sort();
    expect(paths).toEqual([
      "input#/additionalProperties",
      "input#/properties/name/maxLength",
      "input#/properties/name/minLength",
    ]);
  });

  it("names an enum that grew, and stays quiet on one that shrank", () => {
    const enumerated = capability({
      input: { type: "object", properties: { state: { type: "string", enum: ["a", "b"] } } },
    });
    const grew = [
      capability({
        input: {
          type: "object",
          properties: { state: { type: "string", enum: ["a", "b", "c"] } },
        },
      }),
    ];
    const shrank = [
      capability({
        input: { type: "object", properties: { state: { type: "string", enum: ["a"] } } },
      }),
    ];
    expect(kindsOf([enumerated], grew)).toEqual(["validation_loosened"]);
    expect(kindsOf([enumerated], shrank)).toEqual([]);
  });

  it("refuses to rank a pattern that changed, and names one that is gone", () => {
    const patterned = capability({
      input: { type: "object", properties: { slug: { type: "string", pattern: "^[a-z]+$" } } },
    });
    const different = [
      capability({
        input: { type: "object", properties: { slug: { type: "string", pattern: "^[a-z0-9]+$" } } },
      }),
    ];
    const gone = [
      capability({ input: { type: "object", properties: { slug: { type: "string" } } } }),
    ];
    expect(kindsOf([patterned], different)).toEqual(["validation_changed"]);
    expect(kindsOf([patterned], gone)).toEqual(["validation_loosened"]);
  });

  it("names a constraint keyword that is gone", () => {
    const previous = capability({
      input: {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          meta: { type: "object", additionalProperties: { type: "string" } },
          slug: { type: "object", propertyNames: { pattern: "^[a-z]+$" } },
        },
      },
    });
    const current = capability({
      input: {
        type: "object",
        properties: {
          tags: { type: "array" },
          meta: { type: "object" },
          slug: { type: "object" },
        },
      },
    });
    const named = classifyRegistryDelta([previous], [current])
      .map((finding) => `${finding.kind} ${finding.path}`)
      .sort();
    expect(named).toEqual([
      "validation_loosened input#/properties/meta/additionalProperties",
      "validation_loosened input#/properties/slug/propertyNames",
      "validation_loosened input#/properties/tags/items",
    ]);
  });

  it("names a constraint keyword whose false value is gone", () => {
    const previous = capability({
      input: {
        type: "object",
        properties: {
          tags: { type: "array", items: false },
          meta: { type: "object", propertyNames: false },
        },
      },
    });
    const current = capability({
      input: {
        type: "object",
        properties: {
          tags: { type: "array" },
          meta: { type: "object" },
        },
      },
    });
    const named = classifyRegistryDelta([previous], [current])
      .map((finding) => `${finding.kind} ${finding.path}`)
      .sort();
    expect(named).toEqual([
      "validation_loosened input#/properties/meta/propertyNames",
      "validation_loosened input#/properties/tags/items",
    ]);
  });

  it("names a subschema that refused every value and now admits some a loosening, and one that now refuses every value a tightening", () => {
    const at = (tags: unknown) => capability({ input: { type: "object", properties: { tags: { type: "array", items: tags } } } });
    const kinds = (from: unknown, to: unknown) => classifyRegistryDelta([at(from)], [at(to)]).map((finding) => `${finding.kind} ${finding.path}`);
    expect(kinds(false, { type: "string" })).toEqual(["validation_loosened input#/properties/tags/items"]);
    expect(walkSchemas({ type: "array", items: true }, { type: "array", items: false }).map((move) => `${move.direction} ${move.keyword}`)).toEqual(["tightened items"]);
    const breaks = (from: unknown, to: unknown) => classifyBreakingDelta([at(from)], [at(to)]).map((finding) => finding.kind);
    expect(breaks(true, false)).toEqual(["validation_tightened"]);
    expect(breaks({ type: "string" }, false)).toEqual(["validation_tightened"]);
    const property = (x: unknown) => capability({ input: { type: "object", properties: { x } } });
    expect(classifyBreakingDelta([property(true)], [property(false)]).map((finding) => finding.kind)).toEqual(["validation_tightened"]);
    expect(classifyRegistryDelta([property(false)], [property({ type: "string" })]).map((finding) => finding.kind)).toEqual(["validation_loosened"]);
  });

  it("names an output schema that stopped constraining a type", () => {
    const current = [
      capability({
        output: { type: "object", properties: { firm: {} }, required: ["firm"] },
      }),
    ];
    const findings = classifyRegistryDelta([capability()], current);
    expect(findings[0]?.path).toBe("output#/properties/firm/type");
    expect(findings[0]?.kind).toBe("validation_loosened");
  });

  it("follows a $ref to a definition that loosened", () => {
    const referenced = (maxLength: number) => ({
      type: "object",
      $defs: { Name: { type: "string", maxLength } },
      properties: { name: { $ref: "#/$defs/Name" } },
    });
    const findings = classifyRegistryDelta([capability({ input: referenced(200) })], [capability({ input: referenced(20000) })]);
    expect(findings.map((finding) => [finding.kind, finding.path, finding.from, finding.to])).toEqual([
      ["validation_loosened", "input#/properties/name/maxLength", 200, 20000],
    ]);
  });
});

describe("the one schema walk", () => {
  const referenced = (name: Record<string, unknown>) => ({
    type: "object",
    $defs: { Name: { type: "string", ...name } },
    properties: { name: { $ref: "#/$defs/Name" } },
  });

  it("reports each keyword move with its direction, through a $ref on both sides", () => {
    const moves = walkSchemas(referenced({ minLength: 1, maxLength: 200, enum: ["a", "b"] }), referenced({ minLength: 2, maxLength: 400, enum: ["b", "c"] }));
    expect(moves.map((move) => [move.direction, move.keyword, move.at])).toEqual([
      ["loosened", "enum", [{ property: "name" }]],
      ["tightened", "enum", [{ property: "name" }]],
      ["tightened", "minLength", [{ property: "name" }]],
      ["loosened", "maxLength", [{ property: "name" }]],
    ]);
  });

  it("feeds both classifiers: the loosening one the moves that accept more, the breaking one those that accept less", () => {
    const from = [capability({ input: referenced({ minLength: 1, maxLength: 200 }) })];
    const to = [capability({ input: referenced({ minLength: 2, maxLength: 400 }) })];
    expect(classifyRegistryDelta(from, to).map((finding) => `${finding.kind} ${finding.path}`)).toEqual(["validation_loosened input#/properties/name/maxLength"]);
    expect(classifyBreakingDelta(from, to).map((delta) => `${delta.kind} ${delta.path}`)).toEqual(["validation_tightened input.name.minLength"]);
  });
});

describe("the classifier stays quiet", () => {
  it("on an unchanged registry", () => {
    expect(classifyRegistryDelta([capability()], [capability()])).toEqual([]);
  });

  it("on a capability added or removed", () => {
    const added = [capability(), capability({ name: "delete_firm" })];
    expect(kindsOf([capability()], added)).toEqual([]);
    expect(kindsOf(added, [capability()])).toEqual([]);
  });

  it("on a narrowing: a surface removed, a class raised, a bound tightened", () => {
    const current = [
      capability({
        surfaces: ["rest"],
        data_class: "confidential",
        input: {
          type: "object",
          properties: { name: { type: "string", minLength: 4, maxLength: 200 } },
          required: ["name", "country"],
          additionalProperties: false,
        },
      }),
    ];
    expect(kindsOf([capability()], current)).toEqual([]);
  });

  it("on a fact first declared, which only withholds surfaces", () => {
    // A more honest annotation is not a loosening: each takes a surface away (`CAP-15`).
    expect(kindsOf([capability()], [capability({ side_effects: ["inference", "learning", "write"] })])).toEqual([]);
    expect(kindsOf([capability()], [capability({ confirmed_by: "app" })])).toEqual([]);
    expect(kindsOf([capability({ confirmed_by: "none" })], [capability({ confirmed_by: "host" })])).toEqual([]);
    expect(kindsOf([capability({ confirmed_by: "none" })], [capability()])).toEqual([]);
  });

  it("on a surfaces_reason removed with the surface it excused", () => {
    const reasoned = capability({
      confirmed_by: "host",
      surfaces: ["mcp", "ui"],
      surfaces_reason: "the interface previews the call the host approves",
    });
    expect(kindsOf([reasoned], [capability({ confirmed_by: "host", surfaces: ["mcp"] })])).toEqual([]);
  });

  it("on a property added to an input schema, which is how a capability grows", () => {
    const current = [
      capability({
        input: {
          type: "object",
          properties: {
            name: { type: "string", minLength: 1, maxLength: 200 },
            website: { type: "string" },
          },
          required: ["name"],
          additionalProperties: false,
        },
      }),
    ];
    expect(kindsOf([capability()], current)).toEqual([]);
  });

  it("on a change under a composition keyword, which is the stated gap", () => {
    const before = [
      capability({ input: { anyOf: [{ type: "string", minLength: 5 }, { type: "number" }] } }),
    ];
    const after = [
      capability({ input: { anyOf: [{ type: "string", minLength: 0 }, { type: "number" }] } }),
    ];
    // A real loosening that is out of reach, as `schema-diff.ts` documents.
    expect(kindsOf(before, after)).toEqual([]);
  });
});

describe("a metric's meaning moved at the same version (CAP-06)", () => {
  /** A metric's row: every capability's fields and the one `metric` key a metric's row carries. An override named for a metric field lands in that key. */
  const METRIC_KEYS = new Set(["definition", "owner", "version", "unit", "dimensions"]);
  const metric = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    const own = Object.entries(overrides).filter(([key]) => METRIC_KEYS.has(key));
    const rest = Object.entries(overrides).filter(([key]) => !METRIC_KEYS.has(key));
    return capability({
      name: "count_overdue_invoices",
      side_effects: [],
      metric: {
        definition: "Invoices past their due date and unpaid, by due date.",
        owner: "Finance operations",
        version: 1,
        unit: "count",
        dimensions: ["region"],
        ...Object.fromEntries(own),
      },
      ...Object.fromEntries(rest),
    });
  };
  const gate = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    auditRegistryDelta({ previous: [before], current: [after] });

  it.each([
    ["definition", { definition: "Invoices past their due date, paid or not." }],
    ["unit", { unit: "currency" }],
    ["dimensions", { dimensions: ["region", "customer"] }],
  ])("fails a moved %s at the same version, naming the metric, and no marker clears it", (field, change) => {
    const verdict = gate(metric(), metric(change));
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => [finding.kind, finding.path])).toEqual([["metric_meaning_moved", field]]);
    const finding = verdict.findings[0] as DeltaFinding;
    expect(finding.message).toContain("count_overdue_invoices");
    expect(finding.message).toContain("CAP-06");
    expect(verdict.report).toContain("refused [metric_meaning_moved] count_overdue_invoices");
    expect(verdict.report).not.toContain("approve it by adding this marker");
    const marker = markerFor(finding, { approved_on: "2026-11-05", note: "approved" });
    const marked = auditRegistryDelta({ previous: [metric()], current: [metric(change)], currentMarkers: [marker] });
    expect(marked.ok).toBe(false);
    expect(marked.problems).toHaveLength(1);
    expect(marked.unapproved).toHaveLength(1);
  });

  it("fails a lowered version beside the move too", () => {
    expect(gate(metric({ version: 2 }), metric({ version: 1, unit: "currency" })).ok).toBe(false);
  });

  it("fails a version lowered alone, naming the metric, and passes one raised alone", () => {
    const verdict = gate(metric({ version: 2 }), metric({ version: 1 }));
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => [finding.kind, finding.path])).toEqual([["metric_meaning_moved", "version"]]);
    const finding = verdict.findings[0] as DeltaFinding;
    expect(finding.message).toContain("count_overdue_invoices");
    expect(finding.message).toContain("the metric's version moved back from 2 to 1: a version only rises (CAP-14).");
    expect(finding.from).toBe(2);
    expect(finding.to).toBe(1);
    expect(verdict.report).toContain("refused [metric_meaning_moved] count_overdue_invoices");
    expect(gate(metric(), metric({ version: 2 })).ok).toBe(true);
  });

  it("passes the same move with the version raised, and a version raised alone", () => {
    expect(gate(metric(), metric({ version: 2, definition: "Invoices past their due date, paid or not.", unit: "currency", dimensions: [] })).ok).toBe(true);
    expect(gate(metric(), metric({ version: 2 })).ok).toBe(true);
  });

  it("passes a label or owner change, and the dimension list reordered", () => {
    // The label is a literal in the output schema; the schema gates rank its move, this one does not.
    const labelled = (label: string) => metric({ output: { type: "object", properties: { label: { const: label } } } });
    expect(kindsOf([labelled("Overdue")], [labelled("Overdue invoices")])).not.toContain("metric_meaning_moved");
    expect(kindsOf([metric()], [metric({ title: "Overdue invoices this month", owner: "Accounts receivable" })])).toEqual([]);
    expect(kindsOf([metric({ dimensions: ["region", "customer"] })], [metric({ dimensions: ["customer", "region"] })])).toEqual([]);
  });

  it("passes an added or removed metric, and a base snapshot whose rows hold no metric key", () => {
    expect(kindsOf([capability()], [capability(), metric()])).toEqual([]);
    expect(kindsOf([capability(), metric()], [capability()])).toEqual([]);
    const firstAdoption = capability({ name: "count_overdue_invoices", side_effects: [] });
    expect(kindsOf([firstAdoption], [metric({ unit: "currency", dimensions: [] })])).toEqual([]);
  });

  it("reads a definition written as the { text, owner, version } a metric's output carries", () => {
    const shaped = (text: string) => metric({ definition: { text, owner: "Finance operations", version: 1 } });
    expect(kindsOf([shaped("Unpaid past due.")], [shaped("Unpaid past due.")])).toEqual([]);
    expect(kindsOf([shaped("Unpaid past due.")], [shaped("Paid or not.")])).toEqual(["metric_meaning_moved"]);
  });
});

describe("the loosenings auditRegistryDelta leaves quiet (CAP-14)", () => {
  const team = { resource: "crm.team", relation: ["member"], id: "team_id" };
  const search = (type: Record<string, unknown>) => ({
    search: { resource_types: [{ resource_type: "crm.firm", read_scope: "crm:firm.read", data_class: "restricted", external_text: null, key_kinds: [], visibility: { resource: "crm.team" }, ...type }] },
  });
  const fileKind = (fields: Record<string, unknown>) => ({
    file_kind: { name: "deck", resource_type: "crm.deck", max_bytes: 10, content_types: ["application/pdf"], scan: { scanner: "a" }, data_class: "internal", ...fields },
  });
  const field = (schema: unknown) => ({ type: "object", properties: { note: schema } });
  const short = { type: "string", maxLength: 10 };
  const none = { type: "null" };

  const CASES: [string, Record<string, unknown>, Record<string, unknown>, string[]][] = [
    ["required_scope gone", {}, { required_scope: null }, ["scope_dropped required_scope"]],
    ["agent_reachable: false gone", { agent_reachable: false }, {}, ["agent_reach_added agent_reachable"]],
    ["another visibility resource", { visibility: team }, { visibility: { ...team, resource: "crm.org" } }, ["visibility_repointed visibility"]],
    ["another visibility id", { visibility: team }, { visibility: { ...team, id: "other_id" } }, ["visibility_repointed visibility"]],
    ["one record's visibility made a list's", { visibility: team }, { visibility: { resource: "crm.team", relation: ["member"], list: true } }, ["visibility_repointed visibility"]],
    ["a relation form made an owner form", { visibility: team }, { visibility: { owner: "creator_sub" } }, ["visibility_repointed visibility"]],
    ["an owner form made a list", { visibility: { owner: "sub" } }, { visibility: { owner: "sub", list: true } }, ["owner_list_added visibility"]],
    ["a search class lowered", search({}), search({ data_class: "public" }), ["search_data_class_lowered search.resource_types.crm.firm.data_class"]],
    ["a search visibility repointed", search({}), search({ visibility: { resource: "crm.org" } }), ["search_visibility_repointed search.resource_types.crm.firm.visibility"]],
    [
      "a scanner and a resource type moved beside a raised size",
      fileKind({}),
      fileKind({ max_bytes: 20, scan: { scanner: "b" }, resource_type: "crm.memo" }),
      ["file_kind_moved_beside file_kind.resource_type", "file_kind_moved_beside file_kind.scan"],
    ],
    ["an output union that gained a member", { output: field({ anyOf: [short] }) }, { output: field({ anyOf: [short, { type: "object" }] }) }, ["union_widened output#/properties/note/anyOf"]],
    ["a union member's bound raised", { input: field({ anyOf: [short, none] }) }, { input: field({ anyOf: [{ type: "string", maxLength: 99 }, none] }) }, ["union_widened input#/properties/note/anyOf"]],
    ["a union gone", { input: field({ anyOf: [short, none] }) }, { input: field({ type: ["string", "null"] }) }, ["union_widened input#/properties/note/anyOf"]],
    ["a union gone for a schema wider than each member", { input: field({ anyOf: [short, none] }) }, { input: field({ type: "string", maxLength: 11 }) }, ["union_widened input#/properties/note/anyOf"]],
    ["a union gone for a reference no member is compared through", { input: { ...field({ anyOf: [{ type: "object", properties: { a: { $ref: "#/$defs/note" } } }, none] }), $defs: { note: short } } }, { input: { ...field({ type: "object", properties: { a: { $ref: "#/$defs/note" } } }), $defs: { note: { type: "string", maxLength: 11 } } } }, ["union_widened input#/properties/note/anyOf"]],
    ["an allOf that lost a member", { input: field({ allOf: [short, { pattern: "^a" }] }) }, { input: field({ allOf: [short] }) }, ["union_widened input#/properties/note/allOf"]],
    [
      "a union widened beside a loosened constraint",
      { input: field({ anyOf: [short, none], minLength: 2 }) },
      { input: field({ anyOf: [short, none, { type: "object" }], minLength: 1 }) },
      ["union_widened input#/properties/note/anyOf"],
    ],
  ];

  it.each(CASES)("reports %s, which classifyRegistryDelta does not name", (_name, before, after, expected) => {
    const [previous, current] = [[capability(before)], [capability(after)]];
    const found = classifyRegistryReach(previous, current).map((finding) => `${finding.kind} ${finding.path}`).sort();
    expect(found).toEqual(expected);
    const named = classifyRegistryDelta(previous, current).map((finding) => finding.path);
    for (const one of found) expect(named).not.toContain(one.split(" ")[1]);
  });

  it("fires every kind", () => {
    const fired = CASES.flatMap(([, before, after]) => classifyRegistryReach([capability(before)], [capability(after)]).map((finding) => finding.kind));
    expect([...new Set(fired)].sort()).toEqual(Object.keys(REACH_KINDS).sort());
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["the reverse of a scope gone", { required_scope: null }, {}],
    ["agent_reachable: false first declared", {}, { agent_reachable: false }],
    ["an owner list made one record's", { visibility: { owner: "sub", list: true } }, { visibility: { owner: "sub" } }],
    ["a relation dropped", { visibility: { ...team, relation: ["member", "guest"] } }, { visibility: team }],
    ["a search class raised", search({ data_class: "internal" }), search({})],
    ["a type removed beside a raised size", fileKind({ content_types: ["application/pdf", "text/plain"] }), fileKind({ max_bytes: 20 })],
    ["a union narrowed, reordered or bounded tighter", { input: field({ anyOf: [short, none, { type: "object" }] }) }, { input: field({ anyOf: [none, { type: "string", maxLength: 5 }] }) }],
    ["a scanner first named beside a raised size", fileKind({ scan: { none: true, reason: "plain text" } }), fileKind({ max_bytes: 20, scan: { scanner: "a" } })],
    ["a union gone for one of its members", { input: field({ anyOf: [short, none] }) }, { input: field({ type: "string", maxLength: 5 }) }],
    ["a union first declared", { input: field({}) }, { input: field({ anyOf: [short, none] }) }],
    ["a visibility declaration gone, which is visibility_dropped", { visibility: team }, { visibility: null }],
    ["a relation list gained beside a repoint, whose visibility_widened marker holds both values", { visibility: team }, { visibility: { resource: "crm.org", relation: ["member", "guest"], id: "team_id" } }],
  ])("stays quiet on %s", (_name, before, after) => {
    expect(classifyRegistryReach([capability(before)], [capability(after)])).toEqual([]);
  });

  it("takes one marker, which auditRegistryDelta reads and leaves to it", () => {
    const [previous, current] = [[capability()], [capability({ required_scope: null })]];
    const [finding] = classifyRegistryReach(previous, current);
    if (finding === undefined) throw new Error("no finding");
    const marker = markerFor(finding, { approved_on: "2026-01-05", note: "approved in the change's review" });
    expect(auditRegistryDeltaReach({ previous, current }).unapproved).toHaveLength(1);
    expect(auditRegistryDeltaReach({ previous, current, currentMarkers: [marker] }).ok).toBe(true);
    expect(auditRegistryDelta({ previous, current, currentMarkers: [marker] }).ok).toBe(true);

    // In the base's file it is inert, and on another change it is stale; auditRegistryDelta still holds its digest.
    expect(auditRegistryDeltaReach({ previous, current, previousMarkers: [marker], currentMarkers: [marker] }).unapproved).toHaveLength(1);
    expect(auditRegistryDeltaReach({ previous, current: previous, currentMarkers: [marker] }).unmatched).toEqual([marker]);
    expect(auditRegistryDelta({ previous, current, currentMarkers: [{ ...marker, digest: "0".repeat(16) }] }).corrupt).toHaveLength(1);
  });

  it("leaves a marker of auditRegistryDelta's own kinds to it", () => {
    const [previous, current] = [[capability()], [capability({ required_scope: "crm:write" })]];
    const [finding] = classifyRegistryDelta(previous, current);
    if (finding === undefined) throw new Error("no finding");
    const marker = markerFor(finding, { approved_on: "2026-01-05", note: "approved in the change's review" });
    expect(auditRegistryDeltaReach({ previous, current: previous, currentMarkers: [marker] }).ok).toBe(true);
  });

  it("fails on a snapshot that is not a registry", () => {
    expect(auditRegistryDeltaReach({ previous: "{", current: "[]" }).ok).toBe(false);
  });
});

describe("the approval marker", () => {
  const [before, after] = moved({ required_scope: "crm:write" });
  const finding = classifyRegistryDelta(before, after)[0] as DeltaFinding;
  const approval = { approved_on: "2026-09-06", note: "the director's word, in conversation" };

  it("passes the gate when it names the exact delta", () => {
    const verdict = auditRegistryDelta({
      previous: JSON.stringify(before),
      current: JSON.stringify(after),
      currentMarkers: JSON.stringify([markerFor(finding, approval)]),
    });
    expect(verdict.report).toBe(
      "The registry delta carries 1 change(s), and each one has an approval marker.",
    );
    expect(verdict.ok).toBe(true);
  });

  it("fails the gate when the delta carries no marker", () => {
    const verdict = auditRegistryDelta({ previous: before, current: after });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved).toHaveLength(1);
    expect(verdict.report).toContain("unapproved [scope_widened]");
  });

  it("cannot be recycled: a marker for another value approves nothing", () => {
    const elsewhere = markerFor(
      { ...finding, to: "crm:read", digest: deltaDigest({ ...finding, to: "crm:read" }) },
      approval,
    );
    const verdict = auditRegistryDelta({
      previous: before,
      current: after,
      currentMarkers: [elsewhere],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved).toHaveLength(1);
    expect(verdict.unmatched).toHaveLength(1);
  });

  it("is inert once it is already in the file at the base", () => {
    const marker = markerFor(finding, approval);
    const verdict = auditRegistryDelta({
      previous: before,
      current: after,
      previousMarkers: [marker],
      currentMarkers: [marker],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.unapproved).toHaveLength(1);
    // Nor stale: the marker file is a ledger.
    expect(verdict.unmatched).toEqual([]);
  });

  it("fails when its fields were edited and its digest was not", () => {
    const tampered: ApprovalMarker = { ...markerFor(finding, approval), to: "crm:read" };
    const verdict = auditRegistryDelta({
      previous: before,
      current: after,
      currentMarkers: [tampered],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.corrupt).toHaveLength(1);
    expect(verdict.report).toContain("edited marker");
  });

  it("carries a paste-ready marker in the report, and it is the one that works", () => {
    const failing = auditRegistryDelta({ previous: before, current: after });
    const pasted = JSON.parse(
      failing.report.slice(failing.report.indexOf("{"), failing.report.lastIndexOf("}") + 1),
    ) as ApprovalMarker;
    const filled = { ...pasted, approved_on: "2026-09-06", note: "approved" };
    const verdict = auditRegistryDelta({
      previous: before,
      current: after,
      currentMarkers: [filled],
    });
    expect(verdict.ok).toBe(true);
  });

  it("refuses a markers file that is not a list of markers", () => {
    const verdict = auditRegistryDelta({
      previous: before,
      current: after,
      currentMarkers: JSON.stringify([{ capability: "create_firm" }]),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.problems).toHaveLength(1);
  });
});

describe("the gate step refuses input it cannot read", () => {
  it("on a snapshot that is not JSON", () => {
    const verdict = auditRegistryDelta({ previous: "{oops", current: "[]" });
    expect(verdict.ok).toBe(false);
    expect(verdict.report).toContain("unreadable");
  });

  it("on a snapshot that is not a registry", () => {
    const verdict = auditRegistryDelta({ previous: 7, current: [] });
    expect(verdict.ok).toBe(false);
    expect(verdict.problems[0]).toContain("not a serialized registry");
  });

  it("on a snapshot wrapped in an object, which is no registry either", () => {
    const verdict = auditRegistryDelta({ previous: { capabilities: [capability()] }, current: [] });
    expect(verdict.ok).toBe(false);
    expect(verdict.problems[0]).toContain("not a serialized registry");
  });
});

describe("the digest", () => {
  it("does not depend on key order inside a compared value", () => {
    const a = deltaDigest({
      capability: "create_firm",
      kind: "visibility_widened",
      path: "visibility",
      from: { relation: ["owner"], resource: "deal_room" },
      to: { resource: "deal_room", relation: ["owner", "member"] },
    });
    const b = deltaDigest({
      capability: "create_firm",
      kind: "visibility_widened",
      path: "visibility",
      from: { resource: "deal_room", relation: ["owner"] },
      to: { relation: ["owner", "member"], resource: "deal_room" },
    });
    expect(a).toBe(b);
  });

  it("changes when any one of the five fields changes", () => {
    const base = {
      capability: "create_firm",
      kind: "scope_widened" as const,
      path: "required_scope",
      from: "crm:firm.create",
      to: "crm:write",
    };
    const digests = new Set([
      deltaDigest(base),
      deltaDigest({ ...base, capability: "delete_firm" }),
      deltaDigest({ ...base, kind: "scope_changed" }),
      deltaDigest({ ...base, path: "required_scope " }),
      deltaDigest({ ...base, from: "crm:firm.update" }),
      deltaDigest({ ...base, to: "crm:read" }),
    ]);
    expect(digests.size).toBe(6);
  });
});

describe("the fields the classifier reads are the fields the serializer writes", () => {
  // The classifier reads snapshots by field name, so a renamed field silently
  // disables its comparator. The runtime is read as text: no import of `packages/capability/`.
  const REGISTRY = new URL("../../capability/src/registry.ts", import.meta.url);
  const CLASSIFIER = new URL("../src/registry-delta/permissive.ts", import.meta.url);
  const ENTRIES = new URL("../src/registry-delta/entries.ts", import.meta.url);
  const HEADER = new URL("../src/registry-delta/index.ts", import.meta.url);

  it("finds each one as a key in serialize()", () => {
    const source = readFileSync(REGISTRY, "utf8");
    // Anchored on the method signature: bare `serialize()` appears earlier in a
    // comment and would slice the `SerializedCapability` interface instead.
    const start = source.indexOf("serialize(): SerializedCapability[] {");
    const end = source.indexOf("\n  }\n", start);
    // A slice to end-of-file would find every field and prove nothing.
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    // Distinguishes the method body from the interface declaration.
    expect(body).toContain("this.all()");

    // Top-level keys only: nested `rest` members sit on continuation lines.
    const written = new Set([...body.matchAll(/^\s+([a-z_]+):/gm)].map((m) => m[1] as string));

    // Derived from the classifier's source, not hand-listed. `compareSchemas`
    // reads via a loop literal; `entriesByName` supplies `name`.
    const classifier = readFileSync(CLASSIFIER, "utf8");
    const read = new Set<string>();
    for (const m of classifier.matchAll(/(?:previous|current)\["([a-z_]+)"\]/g)) {
      read.add(m[1] as string);
    }
    for (const m of classifier.matchAll(/const side of \[([^\]]*)\]/g)) {
      for (const q of (m[1] ?? "").matchAll(/"([a-z_]+)"/g)) read.add(q[1] as string);
    }
    // Only `entriesByName`'s `entry` reads a top-level snapshot field.
    const entries = readFileSync(ENTRIES, "utf8");
    const indexer = entries.slice(entries.indexOf("function entriesByName"));
    for (const m of indexer.slice(0, indexer.indexOf("\n}\n")).matchAll(/entry\["([a-z_]+)"\]/g)) {
      read.add(m[1] as string);
    }

    // A metric's row carries one `metric` key, spread in by serializeMetric; the
    // classifier reads its fields through METRIC_FIELDS, which must be SerializedMetric's.
    expect(body).toContain("...serializeMetric(c)");
    const metricList = /const METRIC_FIELDS = \[([^\]]*)\]/.exec(classifier)?.[1] ?? "";
    const metricFields = [...metricList.matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string);
    const serializedMetric = /export interface SerializedMetric \{([^}]*)\}/.exec(source)?.[1] ?? "";
    const metricWritten = [...serializedMetric.matchAll(/^\s+([a-z_]+):/gm)].map((m) => m[1] as string);
    expect(metricWritten.length).toBeGreaterThan(0);
    expect([...metricFields].sort(), "METRIC_FIELDS is SerializedMetric's fields").toEqual([...metricWritten].sort());
    expect(classifier).toContain('row["metric"]');

    // A regex that matched nothing would make the assertions below vacuous.
    expect(written.size).toBeGreaterThan(20);
    expect(read.size).toBeGreaterThan(15);

    // Every field the classifier reads is one the serializer writes.
    for (const field of [...read].sort()) {
      expect(written.has(field), `the classifier reads ${field} and serialize() does not write it`)
        .toBe(true);
    }

    // Every written field is read, or unclassified with a reason in the module's "Out of reach" list.
    const UNCLASSIFIED = ["audit_state", "compat_level", "derived_erasure", "erases_derived", "rest", "summary", "title", "watch"];
    expect([...written].filter((f) => !read.has(f)).sort()).toEqual([...UNCLASSIFIED].sort());

    const header = readFileSync(HEADER, "utf8");
    const doesNotSee = header.slice(header.indexOf("## Out of reach"), header.indexOf("\n */\n"));
    expect(doesNotSee.length).toBeGreaterThan(500);
    for (const field of UNCLASSIFIED) {
      expect(doesNotSee, `${field} is unclassified and unexplained`).toContain(`\`${field}\``);
    }
  });
});
