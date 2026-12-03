/**
 * Two verdicts over an app's briefing types and playbooks, as
 * `definePlaybooks()` serializes them (`briefing_types`, `serialize()`).
 * Neither is in `CHECKS`, which lists a check beside the rule it holds: no
 * rule of the contracts states what these hold, so an app runs them from its
 * own tests, as it runs its golden set.
 *
 * `briefingTypesVerdict` holds the type-to-playbook table whole: every
 * briefing type of the closed list has exactly one playbook, and every
 * playbook names a type of the list.
 *
 * Judged: an empty list, a type declared twice, a type with no playbook, a
 * type with two, and a playbook naming a type the list does not hold.
 *
 * Cannot see: whether the list is the kinds of request the app's users send,
 * whether a playbook's calls answer its type, and whether what is handed in
 * is what the running app declares.
 *
 * `playbookCallsVerdict` holds each playbook to the registry snapshot
 * (`CAP-14`) its calls are derived from: every domain it names is one the
 * registry holds, and every key kind it starts from is filtered on by a
 * capability a run can call there. A playbook whose domains hold a
 * searchable resource type of ingested external text declares the budget
 * those cards spend.
 *
 * Judged: a snapshot that is no serialized registry, a playbook naming a
 * domain no capability of the snapshot is in, a key kind no capability in
 * the playbook's domains filters on, and a playbook with no
 * `ingested_budget` while the snapshot's search names a type with
 * `external_text` in one of its domains. A capability counts as the runner
 * counts it: its side effects are `read` alone or with `idempotent`, it
 * declares no `invokes_destructive`, the filter is one of its
 * `key_filters`, it is no link capability given a record, and its input
 * requires no field but that filter.
 *
 * Cannot see: whether a derived call returns anything on real data, whether
 * the column a filter compares holds the key kind's normalised value,
 * whether a resource type a call returns has a `packCards()` to render it,
 * a section whose budget fits no card, and whether the snapshot is the
 * registry the running app derives from.
 */

import { registryEntries } from "./attestations.js";

/** One playbook as `Playbooks.serialize()` writes it. */
export interface PlaybookDeclarationRow {
  briefing_type: string;
  starts_from: readonly string[];
  domains: readonly string[];
  section_budgets?: Readonly<Record<string, number>>;
  ingested_budget?: number | null;
}

export interface BriefingTypesInput {
  /** The app's closed list. */
  briefing_types: readonly string[];
  playbooks: readonly PlaybookDeclarationRow[];
}

export type BriefingTypesFindingKind = "no_briefing_types" | "declared_twice" | "no_playbook" | "two_playbooks" | "outside_the_list";

export interface BriefingTypesFinding {
  briefing_type: string;
  kind: BriefingTypesFindingKind;
  message: string;
}

export interface BriefingTypesVerdict {
  ok: boolean;
  /** The type-to-playbook table: each briefing type, and whether it has its one playbook. */
  table: { briefing_type: string; playbooks: number }[];
  findings: BriefingTypesFinding[];
  report: string;
}

export function briefingTypesVerdict(input: BriefingTypesInput): BriefingTypesVerdict {
  const findings: BriefingTypesFinding[] = [];
  const add = (briefing_type: string, kind: BriefingTypesFindingKind, message: string): void => {
    findings.push({ briefing_type, kind, message });
  };
  const types = input.briefing_types.map(String);
  const playbooks = input.playbooks.map((playbook) => String(playbook?.briefing_type));
  if (types.length === 0) {
    add("(none)", "no_briefing_types", "the app declares no briefing type: an app with playbooks declares its closed list of request kinds.");
  }
  for (const type of new Set(types)) {
    if (types.filter((name) => name === type).length > 1) {
      add(type, "declared_twice", `${type}: the list of briefing types holds it more than once; a briefing type is declared once.`);
    }
  }
  const table = [...new Set(types)].map((type) => ({ briefing_type: type, playbooks: playbooks.filter((name) => name === type).length }));
  for (const row of table) {
    if (row.playbooks === 0) {
      add(
        row.briefing_type,
        "no_playbook",
        `${row.briefing_type}: the briefing type has no playbook, so a request of this kind has no declared plan. Declare its playbook in definePlaybooks(), or take the type out of the list.`,
      );
    }
    if (row.playbooks > 1) {
      add(row.briefing_type, "two_playbooks", `${row.briefing_type}: ${String(row.playbooks)} playbooks name the briefing type; it has one.`);
    }
  }
  for (const name of new Set(playbooks)) {
    if (!types.includes(name)) {
      add(name, "outside_the_list", `${name}: a playbook names this briefing type and the app's list does not hold it.`);
    }
  }
  return {
    ok: findings.length === 0,
    table,
    findings,
    report:
      findings.length === 0
        ? `Every briefing type (${String(table.length)}) has its one playbook.`
        : findings.map((finding) => finding.message).join("\n"),
  };
}

export interface PlaybookCallsInput {
  /** The committed registry snapshot, as text or parsed. */
  snapshot: string | unknown;
  playbooks: readonly PlaybookDeclarationRow[];
}

export type PlaybookCallsFindingKind = "not_a_registry" | "unknown_domain" | "key_kind_unfiltered" | "no_ingested_budget";

export interface PlaybookCallsFinding {
  briefing_type: string;
  kind: PlaybookCallsFindingKind;
  message: string;
}

export interface PlaybookCallsVerdict {
  ok: boolean;
  /** Per playbook, the capabilities that filter on each of its key kinds in its domains. */
  calls: { briefing_type: string; key_kind: string; capabilities: string[] }[];
  findings: PlaybookCallsFinding[];
  report: string;
}

const READ_ONLY = ["read", "idempotent"];

interface Filtering {
  capability: string;
  domain: string;
  key_kind: string;
}

/** Every (capability, key kind) a run can call by that key alone, from the snapshot's rows. */
function filtering(entries: readonly Record<string, unknown>[]): Filtering[] {
  const out: Filtering[] = [];
  for (const entry of entries) {
    if (typeof entry["search"] === "object" && entry["search"] !== null) continue;
    const effects = Array.isArray(entry["side_effects"]) ? entry["side_effects"].map(String) : [];
    if (effects.length === 0 || !effects.every((effect) => READ_ONLY.includes(effect))) continue;
    // The pipeline refuses the nested call of a capability that can cause a destructive one.
    if (entry["invokes_destructive"] === true) continue;
    if ((entry["link"] as { given?: unknown } | null | undefined)?.given === "record") continue;
    const required = (entry["input"] as { required?: unknown } | null | undefined)?.required;
    const needs = Array.isArray(required) ? required.map(String) : [];
    const filters = Array.isArray(entry["key_filters"]) ? (entry["key_filters"] as { field?: unknown; key_kind?: unknown }[]) : [];
    for (const filter of filters) {
      if (!needs.every((name) => name === filter?.field)) continue;
      out.push({
        capability: String(entry["name"]),
        domain: String(entry["resource_type"]).split(".")[0] ?? "",
        key_kind: String(filter?.key_kind),
      });
    }
  }
  return out;
}

export function playbookCallsVerdict(input: PlaybookCallsInput): PlaybookCallsVerdict {
  const findings: PlaybookCallsFinding[] = [];
  const calls: PlaybookCallsVerdict["calls"] = [];
  const entries = registryEntries(input.snapshot);
  if (entries === undefined) {
    findings.push({
      briefing_type: "(none)",
      kind: "not_a_registry",
      message: "the snapshot is not a serialized registry: expected a list of capabilities.",
    });
  }
  const domains = new Set((entries ?? []).map((entry) => String(entry["resource_type"]).split(".")[0] ?? ""));
  const filters = filtering(entries ?? []);
  const ingested = (entries ?? []).flatMap((entry) => {
    const types = (entry["search"] as { resource_types?: unknown } | null | undefined)?.resource_types;
    return Array.isArray(types)
      ? (types as { resource_type?: unknown; external_text?: unknown }[])
          .filter((type) => typeof type?.external_text === "string")
          .map((type) => String(type.resource_type))
      : [];
  });
  for (const playbook of entries === undefined ? [] : input.playbooks) {
    const type = String(playbook?.briefing_type);
    const scope = (playbook.domains ?? []).map(String);
    for (const domain of scope) {
      if (domains.has(domain)) continue;
      findings.push({
        briefing_type: type,
        kind: "unknown_domain",
        message: `${type}: its playbook names the domain "${domain}", and no capability of the registry is in it, so the section stays empty. Name a domain the app has, or regenerate the snapshot.`,
      });
    }
    const reached = ingested.filter((name) => scope.includes(name.split(".")[0] ?? "")).sort();
    if (reached.length > 0 && typeof playbook.ingested_budget !== "number") {
      findings.push({
        briefing_type: type,
        kind: "no_ingested_budget",
        message: `${type}: its playbook has ${reached.join(", ")} in scope, built from ingested external text, and declares no ingested_budget, so those cards would spend a domain's section. Declare ingested_budget on the playbook.`,
      });
    }
    for (const kind of (playbook.starts_from ?? []).map(String)) {
      const capabilities = filters
        .filter((filter) => filter.key_kind === kind && scope.includes(filter.domain))
        .map((filter) => filter.capability)
        .sort();
      calls.push({ briefing_type: type, key_kind: kind, capabilities });
      if (capabilities.length > 0) continue;
      findings.push({
        briefing_type: type,
        kind: "key_kind_unfiltered",
        message: `${type}: its playbook starts from the key kind "${kind}", and no read capability in its domains (${scope.join(", ")}) filters on it with keyFilter() or givenKey(), so the key starts no call. Add the filter to a list capability of one of those domains, or take the key kind out of the playbook.`,
      });
    }
  }
  return {
    ok: findings.length === 0,
    calls,
    findings,
    report:
      findings.length === 0
        ? `Every key kind of every playbook (${String(input.playbooks.length)}) is filtered on by a capability in its domains.`
        : findings.map((finding) => finding.message).join("\n"),
  };
}
