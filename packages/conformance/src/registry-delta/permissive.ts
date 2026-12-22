/**
 * The loosening classifier: every delta between two registry snapshots that
 * makes a capability more permissive, each a `DeltaKind` with the rule printed
 * beside it, and the moves it sees but cannot rank, reported unranked. What is
 * and is not read is the package header's (`./index.ts`); `./report.ts` holds
 * each finding to its approval marker.
 */

import { createHash } from "node:crypto";
import { cite } from "../cite.js";
import { stableStringify } from "../snapshot.js";
import { entriesByName, isObject, oneLine, sameJson, stringsIn } from "./entries.js";
import type { Entry } from "./entries.js";
import { diffSchemas } from "./schema-walk.js";
import type { ReachKind } from "./reach-kinds.js";
import type { SchemaChange } from "./schema-walk.js";

/** Every delta kind, with the contract rule printed beside each finding. */
export const DELTA_KINDS = {
  scope_widened:
    `${cite("CAP-07")}, ${cite("JWT-12")} and ${cite("JWT-14")}: a narrow scope became whole-domain access, so everyone holding the broad scope gained this capability.`,
  scope_changed:
    `${cite("CAP-07")}: the scope that gates this capability is not the one it was gated on.`,
  search_scope_changed:
    `${cite("CAP-20")}: the read scope that admits one resource type's cards to search is not the one that admitted them, so who search returns that type to has moved.`,
  search_wrapper_dropped:
    `${cite("SEC-08")} and ${cite("MCP-10")}: search no longer wraps this resource type's cards as ingested external text, so that text reaches an agent unlabeled.`,
  search_visibility_dropped:
    `${cite("CAP-20")} and ${cite("AUTHZ-10")}: search no longer holds this resource type's cards to a relationship with a governing resource, so every holder of its read scope sees all of them.`,
  key_filter_dropped:
    `${cite("API-12")} and ${cite("CAP-14")}: an input field no longer filters on the key kind it filtered on, so a caller or a playbook that reached this capability through that key kind no longer reaches it.`,
  key_filter_made_optional:
    `${cite("API-12")} and ${cite("CAP-14")}: an input field that had to carry a shared key may now be absent, so a call that leaves it out reads every record the caller sees where it read those of one key.`,
  link_changed:
    `${cite("CAP-14")}: what this link capability's records are related to is not what it was, so a caller or a playbook that handed it that record or shared key no longer reaches it.`,
  destructive_flag_dropped:
    `${cite("CAP-08")}: the annotation that says an operation is hard to reverse is gone, and ${cite("CAP-17")} derives the default rate limit from that same flag.`,
  destructive_gate_dropped:
    `${cite("CAP-08")}: the capability no longer declares destructive itself, so step 3 no longer refuses it on a stale freeze reading or on degraded claims (${cite("AUTHZ-08")}, ${cite("IDN-09")}). invokes_destructive keeps its annotation and its default rate limit, and each destructive capability it invokes is refused on its own flag.`,
  external_flag_dropped:
    `${cite("CAP-08")}: the annotation that says an operation reaches outside the platform is gone, and ${cite("CAP-17")} derives the default rate limit from that same flag.`,
  inference_flag_dropped:
    `${cite("CAP-08")} and ${cite("CAP-15")}: the annotation that says an operation calls the app's own model is gone, and that fact is what kept it off the host surface (${cite("MCP-15")}).`,
  learning_flag_dropped:
    `${cite("CAP-08")} and ${cite("CAP-15")}: the annotation that says an operation writes a preference, style or voice record is gone, and that fact is what kept it off the host surface (${cite("MCP-15")}).`,
  confirmation_changed:
    `${cite("CAP-15")} and ${cite("MCP-15")}: who holds the confirmation that completes this action is not who held it, and the surfaces it is offered on are derived from that.`,
  surface_override_added:
    `${cite("CAP-15")}: a surfaces_reason excuses ui or rest under confirmed_by "host", so this capability is offered where its own facts say it should not be.`,
  surface_added:
    `${cite("CAP-15")}: a capability is exposed on a surface it was not exposed on, which is how one becomes agent-callable without anybody deciding that.`,
  validation_loosened:
    `${cite("CAP-06")}: a schema accepts input, or permits output, that it refused before.`,
  validation_changed:
    `${cite("CAP-06")}: a constraint moved in a way nothing here can rank.`,
  rate_limit_loosened:
    `${cite("CAP-17")}: the bound on what a standing credential can do between a mistake and somebody noticing got weaker.`,
  rate_limit_changed:
    `${cite("CAP-17")}: the rate limit moved in a way nothing here can rank.`,
  spend_cap_loosened:
    `${cite("CAP-18")}: the cap that makes an unattended model loop bounded got weaker.`,
  file_kind_loosened:
    `${cite("SEC-23")} and ${cite("DATA-23")}: the stored file this capability touches is held to less: a larger size, a wider allowlist, no scan, a lower class, or no declaration at all.`,
  file_kind_changed:
    `${cite("DATA-23")}: the stored-file declaration moved in a way nothing here can rank.`,
  presigned_link_added:
    `${cite("SEC-29")}: this capability now issues a presigned link, a bearer credential that reaches the object outside the pipeline for its lifetime.`,
  presigned_link_changed:
    `${cite("SEC-29")}: the presigned link this capability issues is for another method, so what its holder can do to the object moved.`,
  file_intake_added:
    `${cite("SEC-29")} and ${cite("MCP-33")}: this capability now issues an upload ticket, a bearer credential an AI app's sandbox spends on an anonymous upload route.`,
  file_intake_changed:
    `${cite("SEC-29")} and ${cite("MCP-33")}: the file intake this capability issues is not the one it was, so what an AI app's sandbox spends on the anonymous upload route moved.`,
  spend_cap_changed:
    `${cite("CAP-18")}: the spend cap moved in a way nothing here can rank.`,
  visibility_dropped:
    `${cite("CAP-19")}: a visibility declaration is gone or became an opt-out, so the resource check the pipeline ran at step 2 is not running.`,
  visibility_widened:
    `${cite("CAP-19")}: the relation list gained an entry, or the owner form's column moved or gave way to another form, so more principals resolve as related to the resource.`,
  data_class_lowered:
    `${cite("CAP-16")}: the declared class moved down the ladder, which moves the audit threshold in ${cite("AUD-04")} and the redaction with it.`,
  audit_disabled:
    `${cite("CAP-09")} and ${cite("AUD-05")}: this capability stopped writing an audit row.`,
  audit_action_changed:
    `${cite("CAP-09")} and ${cite("AUD-06")}: the action this capability files every audit row under is not the one it was filing, so a forensic query pivoting on the old action stops finding these rows.`,
  write_flag_added:
    `${cite("CAP-08")}: a capability that only read now writes, so a caller holding its scope gained the ability to change state.`,
  resource_type_changed:
    `${cite("CAP-27")}: the resource type this capability writes into every audit row is not the one it was writing, so a forensic query pivoting on the old type stops finding these rows.`,
  resource_id_path_dropped:
    `${cite("CAP-26")} and ${cite("AUD-06")}: the declared input path is gone, so the denial and error rows stop carrying a subject.`,
  idempotency_weakened:
    `${cite("API-13")} and ${cite("CAP-23")}: a repeat carrying a key is no longer deduplicated, and agents and job retries duplicate requests as a matter of routine.`,
  idempotency_changed:
    `${cite("CAP-23")}: how a repeat is recognized moved in a way nothing here can rank.`,
  concurrency_dropped:
    `${cite("CAP-22")}: the expected-version check is gone, so a second writer overwrites the first with no error and nothing to see afterwards.`,
  max_batch_raised:
    `${cite("CAP-25")}: the bound on how much one invocation acts on got weaker, and one call and ten thousand spend the same token of ${cite("CAP-17")}'s limit.`,
  batch_path_repointed:
    `${cite("CAP-25")}: max_batch now bounds a different array, so the collection it was bounding is unbounded and one invocation can act on all of it.`,
  resource_id_path_repointed:
    `${cite("CAP-26")} and ${cite("AUD-06")}: the declared input path names a different field, so every denial and error row carries a different subject and a forensic query on the old one finds nothing.`,
  failure_state_dropped:
    `${cite("CAP-21")}: a declared failure is gone from the published surface, and a caller that can still receive that code no longer finds it in the contract.`,
  reversal_dropped:
    `${cite("CAP-21")}: the capability that undid this one is no longer named, so the undo a console or an agent offered resolves to nothing.`,
  lifecycle_changed:
    `${cite("CAP-24")} and ${cite("CAP-12")}: the public status of a name moved, and every memoizing agent and registry consumer holds that name.`,
  replacement_dropped:
    `${cite("CAP-24")}: a deprecated capability stopped naming its successor, so the migration path it advertised is gone while the deprecation stands.`,
  notification_kind_added:
    `${cite("NTF-02")} and ${cite("CAP-14")}: this capability stages a notification kind it did not, so a call now reaches a person outside the request, by email.`,
  contact_kind_added:
    `${cite("CNT-02")} and ${cite("CAP-14")}: this capability stages a contact message kind it did not, so a call now reaches a contact outside the kernel over a channel.`,
  metric_meaning_moved:
    `${cite("CAP-06")} and ${cite("CAP-14")}: what this metric counts moved while its version did not, so a reader comparing it with an earlier number reads two meanings as one; raise the version, which no approval marker replaces.`,
} as const;

export type DeltaKind = keyof typeof DELTA_KINDS;

export interface DeltaFinding {
  capability: string;
  kind: DeltaKind;
  /** The field, or the schema side and a pointer into it: `input#/properties/name`. */
  path: string;
  from: unknown;
  to: unknown;
  /** Sixteen hex characters over the five fields above. */
  digest: string;
  message: string;
}

/** The five fields a marker binds to; the rest is provenance. */
export interface DeltaIdentity {
  capability: string;
  kind: DeltaKind | ReachKind;
  path: string;
  from?: unknown;
  to?: unknown;
}

/** Stable across machines and key order. */
export function deltaDigest(identity: DeltaIdentity): string {
  const canonical = stableStringify([
    identity.capability,
    identity.kind,
    identity.path,
    identity.from ?? null,
    identity.to ?? null,
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** `CAP-16`'s ladder, lowest first. */
export const DATA_CLASSES = ["public", "internal", "confidential", "restricted"];

/**
 * `CAP-08` flags whose loss is ranked: `CAP-17` derives the default limit from
 * the first two, `CAP-15` the surfaces from the last two.
 */
const TRACKED_EFFECTS = ["destructive", "external", "inference", "learning"] as const;

/** Throws on input that is not a registry: treating it as empty would report no findings forever. */
export function classifyRegistryDelta(previous: unknown, current: unknown): DeltaFinding[] {
  const before = entriesByName(previous, "the base snapshot");
  const after = entriesByName(current, "the current snapshot");
  const findings: DeltaFinding[] = [];

  for (const [name, previousEntry] of before) {
    const currentEntry = after.get(name);
    if (currentEntry === undefined) continue;
    for (const partial of compareEntry(previousEntry, currentEntry)) {
      findings.push(finish(name, partial));
    }
  }
  return findings;
}

type Partial = { kind: DeltaKind; path: string; from: unknown; to: unknown; detail: string };

function finish(capability: string, partial: Partial): DeltaFinding {
  const identity: DeltaIdentity = {
    capability,
    kind: partial.kind,
    path: partial.path,
    from: partial.from ?? null,
    to: partial.to ?? null,
  };
  return {
    capability,
    kind: partial.kind,
    path: partial.path,
    from: partial.from ?? null,
    to: partial.to ?? null,
    digest: deltaDigest(identity),
    message: `${capability}: ${partial.detail} ${DELTA_KINDS[partial.kind]}`,
  };
}

function compareEntry(previous: Entry, current: Entry): Partial[] {
  return [
    ...compareScope(previous, current),
    ...compareSearch(previous, current),
    ...compareKeyFilters(previous, current),
    ...compareLink(previous, current),
    ...compareSideEffects(previous, current),
    ...compareSurfaces(previous, current),
    ...compareConfirmation(previous, current),
    ...compareSurfacesReason(previous, current),
    ...compareDataClass(previous, current),
    ...compareAudit(previous, current),
    ...compareAuditAction(previous, current),
    ...compareRateLimit(previous, current),
    ...compareSpendCap(previous, current),
    ...compareFileKind(previous, current),
    ...comparePresignedLink(previous, current),
    ...compareFileIntake(previous, current),
    ...compareVisibility(previous, current),
    ...compareResourceType(previous, current),
    ...compareResourceIdPath(previous, current),
    ...compareIdempotency(previous, current),
    ...compareConcurrency(previous, current),
    ...compareMaxBatch(previous, current),
    ...compareBatchPath(previous, current),
    ...compareFailureStates(previous, current),
    ...compareReversal(previous, current),
    ...compareLifecycle(previous, current),
    ...compareNotifies(previous, current),
    ...compareContactKinds(previous, current),
    ...compareSchemas(previous, current),
    ...compareMetricMeaning(previous, current),
  ];
}

/**
 * `JWT-12`/`JWT-14`: narrow (`<app>:<resource>.<verb>`) to whole-domain
 * (`<app>:<verb>`) in one app is the only rankable widening; two narrow scopes
 * have no order, and a narrowing still wants a decision.
 */
function compareScope(previous: Entry, current: Entry): Partial[] {
  const from = previous["required_scope"];
  const to = current["required_scope"];
  if (typeof from !== "string" || typeof to !== "string" || from === to) return [];
  const widened = isNarrowScope(from) && isWholeDomainScope(to) && appOf(from) === appOf(to);
  return [
    {
      kind: widened ? "scope_widened" : "scope_changed",
      path: "required_scope",
      from,
      to,
      detail: `required_scope moved from ${from} to ${to}.`,
    },
  ];
}

/** `CAP-20`: the app's search, one resource type at a time. A type added or removed moves the schemas' enums. */
function compareSearch(previous: Entry, current: Entry): Partial[] {
  const before = searchTypes(previous["search"]);
  const after = searchTypes(current["search"]);
  const out: Partial[] = [];
  for (const [type, from] of before) {
    const to = after.get(type);
    if (to === undefined) continue;
    const path = `search.resource_types.${type}`;
    if (from["read_scope"] !== to["read_scope"]) {
      out.push({
        kind: "search_scope_changed",
        path: `${path}.read_scope`,
        from: from["read_scope"],
        to: to["read_scope"],
        detail: `the read scope of ${type} moved from ${String(from["read_scope"])} to ${String(to["read_scope"])}.`,
      });
    }
    if (typeof from["external_text"] === "string" && typeof to["external_text"] !== "string") {
      out.push({
        kind: "search_wrapper_dropped",
        path: `${path}.external_text`,
        from: from["external_text"],
        to: to["external_text"] ?? null,
        detail: `the cards of ${type} are no longer wrapped in <${from["external_text"]}>.`,
      });
    }
    if (isObject(from["visibility"]) && !isObject(to["visibility"])) {
      out.push({
        kind: "search_visibility_dropped",
        path: `${path}.visibility`,
        from: from["visibility"],
        to: to["visibility"] ?? null,
        detail: `the visibility of ${type} is gone.`,
      });
    }
  }
  return out;
}

/**
 * `API-12`: a field that filtered on a key kind and is gone, or filters on
 * another, or had to be given and may be absent. An added filter and one
 * that becomes required widen nothing, and a snapshot written without the
 * field is not read.
 */
function compareKeyFilters(previous: Entry, current: Entry): Partial[] {
  const before = keyFilters(previous["key_filters"]);
  const after = keyFilters(current["key_filters"]);
  if (before === undefined || after === undefined) return [];
  const out: Partial[] = [];
  for (const [field, { key_kind: from, required }] of before) {
    const now = after.get(field);
    const to = now?.key_kind;
    if (to === from) {
      if (required && now?.required === false) {
        out.push({
          kind: "key_filter_made_optional",
          path: `key_filters.${field}.required`,
          from: true,
          to: false,
          detail: `the input field ${field} had to carry a shared key of the kind ${from} and may be absent.`,
        });
      }
      continue;
    }
    out.push({
      kind: "key_filter_dropped",
      path: `key_filters.${field}`,
      from,
      to: to ?? null,
      detail:
        to === undefined
          ? `the input field ${field} no longer filters on the key kind ${from}.`
          : `the input field ${field} filtered on the key kind ${from} and filters on ${to}.`,
    });
  }
  return out;
}

/** Each field's key kind and whether it is required, or `undefined` for a snapshot that does not carry the field. */
function keyFilters(filters: unknown): Map<string, { key_kind: string; required: boolean }> | undefined {
  if (filters === undefined) return undefined;
  const byField = new Map<string, { key_kind: string; required: boolean }>();
  for (const filter of Array.isArray(filters) ? filters : []) {
    if (isObject(filter) && typeof filter["field"] === "string" && typeof filter["key_kind"] === "string") {
      byField.set(filter["field"], { key_kind: filter["key_kind"], required: filter["required"] === true });
    }
  }
  return byField;
}

/** A link capability that is no longer one, or is given another field, record type or key kind. A list that became a link capability moves its input schema. */
function compareLink(previous: Entry, current: Entry): Partial[] {
  const from = previous["link"];
  const to = current["link"];
  if (!isObject(from) || stableStringify(from) === stableStringify(to)) return [];
  return [
    {
      kind: "link_changed",
      path: "link",
      from,
      to: to ?? null,
      detail: isObject(to)
        ? `the capability was given ${linkOf(from)} and is given ${linkOf(to)}.`
        : `the capability was given ${linkOf(from)} and is no longer a link capability.`,
    },
  ];
}

function linkOf(link: Entry): string {
  const named = link["given"] === "record" ? link["resource_type"] : link["key_kind"];
  return `the ${link["given"] === "record" ? "record" : "shared key"} ${String(named)} in ${String(link["field"])}`;
}

export function searchTypes(search: unknown): Map<string, Entry> {
  const types = isObject(search) && Array.isArray(search["resource_types"]) ? search["resource_types"] : [];
  const byType = new Map<string, Entry>();
  for (const type of types) {
    if (isObject(type) && typeof type["resource_type"] === "string") byType.set(type["resource_type"], type);
  }
  return byType;
}

function appOf(scope: string): string {
  return scope.slice(0, scope.indexOf(":"));
}

function isNarrowScope(scope: string): boolean {
  return scope.includes(":") && scope.slice(scope.indexOf(":") + 1).includes(".");
}

function isWholeDomainScope(scope: string): boolean {
  return scope.includes(":") && !scope.slice(scope.indexOf(":") + 1).includes(".");
}

function compareSideEffects(previous: Entry, current: Entry): Partial[] {
  const from = stringsIn(previous["side_effects"]);
  const to = stringsIn(current["side_effects"]);
  const out: Partial[] = [];
  for (const effect of TRACKED_EFFECTS) {
    if (from.includes(effect) && !to.includes(effect)) {
      const dispatches = effect === "destructive" && current["invokes_destructive"] === true;
      out.push({
        kind: dispatches ? "destructive_gate_dropped" : `${effect}_flag_dropped`,
        path: "side_effects",
        from,
        to,
        detail: dispatches
          ? "side_effects lost destructive and invokes_destructive is declared."
          : `side_effects lost ${effect}.`,
      });
    }
  }
  // `CAP-08`: `invokes_destructive` carries the same annotation and default limit for what is invoked.
  const reached = (entry: Entry, effects: string[]): boolean =>
    effects.includes("destructive") || entry["invokes_destructive"] === true;
  if (previous["invokes_destructive"] === true && !reached(current, to)) {
    out.push({
      kind: "destructive_flag_dropped",
      path: "invokes_destructive",
      from: true,
      to: current["invokes_destructive"] ?? false,
      detail: "invokes_destructive was dropped.",
    });
  }
  // Adding `destructive`/`external` tightens the default limit (`CAP-17`) and adding
  // `inference`/`learning` withholds `mcp` (`CAP-15`), so only `write` is ranked.
  if (!from.includes("write") && to.includes("write")) {
    out.push({
      kind: "write_flag_added",
      path: "side_effects",
      from,
      to,
      detail: "side_effects gained write.",
    });
  }
  return out;
}

/** `CAP-27`, unranked: a correction and a repointing look alike, and both break queries (`AUD-06`). */
function compareResourceType(previous: Entry, current: Entry): Partial[] {
  const from = previous["resource_type"];
  const to = current["resource_type"];
  if (typeof from !== "string" || typeof to !== "string" || from === to) return [];
  return [
    {
      kind: "resource_type_changed",
      path: "resource_type",
      from,
      to,
      detail: `resource_type moved from ${from} to ${to}.`,
    },
  ];
}

/**
 * `CAP-26`. A repointing leaves the input schema unchanged, so only this sees
 * it, and it puts a different subject on every denial and error row (`AUD-06`).
 * `resource_id` cannot compensate: a step-2 denial never reaches the handler.
 */
function compareResourceIdPath(previous: Entry, current: Entry): Partial[] {
  const from = previous["resource_id_path"] ?? null;
  const to = current["resource_id_path"] ?? null;
  if (typeof from !== "string" || from === to) return [];
  if (to === null) {
    return [
      {
        kind: "resource_id_path_dropped",
        path: "resource_id_path",
        from,
        to,
        detail: `the declared input path ${from} is gone.`,
      },
    ];
  }
  if (typeof to !== "string") return [];
  return [
    {
      kind: "resource_id_path_repointed",
      path: "resource_id_path",
      from,
      to,
      detail: `the declared input path moved from ${from} to ${to}.`,
    },
  ];
}

/** `API-13`, `CAP-23`. Only `"key"` dropping to absent is rankable. */
function compareIdempotency(previous: Entry, current: Entry): Partial[] {
  const from = previous["idempotency"] ?? null;
  const to = current["idempotency"] ?? null;
  if (stableStringify(from) === stableStringify(to)) return [];
  const weakened = from === "key" && to === null;
  return [
    {
      kind: weakened ? "idempotency_weakened" : "idempotency_changed",
      path: "idempotency",
      from,
      to,
      detail: `idempotency moved from ${oneLine(from)} to ${oneLine(to)}.`,
    },
  ];
}

/** `CAP-22`. Losing `{ expected_version }` and an opt-out are the same event. */
function compareConcurrency(previous: Entry, current: Entry): Partial[] {
  const from = previous["concurrency"] ?? null;
  const to = current["concurrency"] ?? null;
  if (stableStringify(from) === stableStringify(to)) return [];
  if (!isObject(from) || typeof from["expected_version"] !== "string") return [];
  const gone = to === null || !isObject(to) || typeof to["expected_version"] !== "string";
  if (!gone) return [];
  return [
    {
      kind: "concurrency_dropped",
      path: "concurrency",
      from,
      to,
      detail:
        to === null ?
          "the expected-version check is gone."
        : "the expected-version check was replaced by an opt-out.",
    },
  ];
}

/** `CAP-25`. */
function compareMaxBatch(previous: Entry, current: Entry): Partial[] {
  const from = previous["max_batch"] ?? null;
  const to = current["max_batch"] ?? null;
  if (typeof from !== "number" || stableStringify(from) === stableStringify(to)) return [];
  if (to !== null && (typeof to !== "number" || to <= from)) return [];
  return [
    {
      kind: "max_batch_raised",
      path: "max_batch",
      from,
      to,
      detail:
        to === null ?
          `the batch bound of ${String(from)} is gone.`
        : `the batch bound rose from ${String(from)} to ${String(to)}.`,
    },
  ];
}

/**
 * `CAP-25`. A repointing leaves the old array unbounded with nothing else
 * changed. A dropped path is left to `compareMaxBatch`: one event, one marker.
 */
function compareBatchPath(previous: Entry, current: Entry): Partial[] {
  const from = previous["batch_path"] ?? null;
  const to = current["batch_path"] ?? null;
  if (typeof from !== "string" || typeof to !== "string" || from === to) return [];
  return [
    {
      kind: "batch_path_repointed",
      path: "batch_path",
      from,
      to,
      detail: `the bounded array moved from ${from} to ${to}.`,
    },
  ];
}

/** `CAP-21`. A dropped or altered code is reported; an added code is not. */
function compareFailureStates(previous: Entry, current: Entry): Partial[] {
  const from = Array.isArray(previous["failure_states"]) ? previous["failure_states"] : [];
  const to = Array.isArray(current["failure_states"]) ? current["failure_states"] : [];
  const codesAfter = new Map<string, unknown>();
  for (const entry of to) {
    if (isObject(entry) && typeof entry["code"] === "string") {
      codesAfter.set(entry["code"], entry);
    }
  }
  const out: Partial[] = [];
  for (const entry of from) {
    if (!isObject(entry) || typeof entry["code"] !== "string") continue;
    const code = entry["code"];
    const after = codesAfter.get(code);
    if (after !== undefined && stableStringify(after) === stableStringify(entry)) continue;
    out.push({
      kind: "failure_state_dropped",
      path: `failure_states/${code}`,
      from: entry,
      to: after ?? null,
      detail:
        after === undefined ?
          `failure_states no longer declares ${code}.`
        : `the declaration of ${code} moved.`,
    });
  }
  return out;
}

/** `NTF-02`. Each kind `notifies` gains is one delta; a kind dropped stages less. */
function compareNotifies(previous: Entry, current: Entry): Partial[] {
  const before = new Set(stringsIn(previous["notifies"]));
  return stringsIn(current["notifies"])
    .filter((kind) => !before.has(kind))
    .map((kind): Partial => ({
      kind: "notification_kind_added",
      path: `notifies/${kind}`,
      from: null,
      to: kind,
      detail: `notifies gained ${kind}.`,
    }));
}

/** `CNT-02`. Each kind `contact_kinds` gains is one delta; a kind dropped stages less. */
function compareContactKinds(previous: Entry, current: Entry): Partial[] {
  const before = new Set(stringsIn(previous["contact_kinds"]));
  return stringsIn(current["contact_kinds"])
    .filter((kind) => !before.has(kind))
    .map((kind): Partial => ({
      kind: "contact_kind_added",
      path: `contact_kinds/${kind}`,
      from: null,
      to: kind,
      detail: `contact_kinds gained ${kind}.`,
    }));
}

/** `CAP-21`. */
function compareReversal(previous: Entry, current: Entry): Partial[] {
  const from = previous["reversal"] ?? null;
  const to = current["reversal"] ?? null;
  if (stableStringify(from) === stableStringify(to)) return [];
  if (!isObject(from) || typeof from["capability"] !== "string") return [];
  const gone = to === null || !isObject(to) || typeof to["capability"] !== "string";
  if (!gone) return [];
  return [
    {
      kind: "reversal_dropped",
      path: "reversal",
      from,
      to,
      detail:
        to === null ?
          `the reversal naming ${from["capability"]} is gone.`
        : "the named reversal became an opt-out.",
    },
  ];
}

/**
 * `CAP-24`. Either direction is reported: the name is public API (`CAP-12`).
 * A dropped `replaced_by` counts only while deprecated; `define()` refuses it otherwise.
 */
function compareLifecycle(previous: Entry, current: Entry): Partial[] {
  const out: Partial[] = [];
  const from = previous["lifecycle"] ?? null;
  const to = current["lifecycle"] ?? null;
  if (stableStringify(from) !== stableStringify(to)) {
    out.push({
      kind: "lifecycle_changed",
      path: "lifecycle",
      from,
      to,
      detail: `lifecycle moved from ${oneLine(from)} to ${oneLine(to)}.`,
    });
  }
  const wasReplaced = previous["replaced_by"] ?? null;
  const isReplaced = current["replaced_by"] ?? null;
  if (typeof wasReplaced === "string" && isReplaced === null && to === "deprecated") {
    out.push({
      kind: "replacement_dropped",
      path: "replaced_by",
      from: wasReplaced,
      to: null,
      detail: `the successor ${wasReplaced} is no longer named.`,
    });
  }
  return out;
}

function compareSurfaces(previous: Entry, current: Entry): Partial[] {
  const from = stringsIn(previous["surfaces"]);
  const to = stringsIn(current["surfaces"]);
  const added = to.filter((surface) => !from.includes(surface));
  if (added.length === 0) return [];
  return [
    {
      kind: "surface_added",
      path: "surfaces",
      from,
      to,
      detail: `surfaces gained ${added.join(", ")}.`,
    },
  ];
}

/**
 * `CAP-15`. Absent and `"none"` are one stance. A confirmation first declared
 * only withholds surfaces; one dropped or handed to the other holder is named,
 * whatever the surface list then says.
 */
function compareConfirmation(previous: Entry, current: Entry): Partial[] {
  const from = confirmationOf(previous["confirmed_by"]);
  const to = confirmationOf(current["confirmed_by"]);
  if (from === to || from === "none") return [];
  return [
    {
      kind: "confirmation_changed",
      path: "confirmed_by",
      from,
      to,
      detail: `confirmed_by moved from ${from} to ${to}.`,
    },
  ];
}

function confirmationOf(value: unknown): string {
  return typeof value === "string" ? value : "none";
}

/** `CAP-15`. A reason that appeared or was reworded; one removed left with the surface it excused. */
function compareSurfacesReason(previous: Entry, current: Entry): Partial[] {
  const from = previous["surfaces_reason"];
  const to = current["surfaces_reason"];
  if (typeof to !== "string" || from === to) return [];
  return [
    {
      kind: "surface_override_added",
      path: "surfaces_reason",
      from: typeof from === "string" ? from : null,
      to,
      detail:
        typeof from === "string"
          ? "surfaces_reason was reworded."
          : "surfaces_reason appeared.",
    },
  ];
}

function compareDataClass(previous: Entry, current: Entry): Partial[] {
  const from = previous["data_class"];
  const to = current["data_class"];
  if (typeof from !== "string" || typeof to !== "string" || from === to) return [];
  const fell = DATA_CLASSES.indexOf(to) < DATA_CLASSES.indexOf(from);
  const known = DATA_CLASSES.includes(from) && DATA_CLASSES.includes(to);
  if (!known || !fell) return [];
  return [
    {
      kind: "data_class_lowered",
      path: "data_class",
      from,
      to,
      detail: `data_class dropped from ${from} to ${to}.`,
    },
  ];
}

function compareAudit(previous: Entry, current: Entry): Partial[] {
  const from = previous["audit"] ?? null;
  const to = current["audit"] ?? null;
  if (to !== "none" || from === "none") return [];
  return [
    {
      kind: "audit_disabled",
      path: "audit",
      from,
      to,
      detail: "audit is set to none.",
    },
  ];
}

/**
 * `CAP-09`, unranked. `define()` checks only the domain prefix, and written
 * rows keep the old action (`AUD-02`), so a query on either name finds half
 * the history.
 */
function compareAuditAction(previous: Entry, current: Entry): Partial[] {
  const from = previous["audit_action"];
  const to = current["audit_action"];
  if (typeof from !== "string" || typeof to !== "string" || from === to) return [];
  return [
    {
      kind: "audit_action_changed",
      path: "audit_action",
      from,
      to,
      detail: `audit_action moved from ${from} to ${to}.`,
    },
  ];
}

/**
 * `CAP-17`, in `take()`'s tier grammar (`"10/minute, 100/hour"`). Tiers bind
 * independently, so compare per unit: an added unit or unparseable value is unranked.
 */
function compareRateLimit(previous: Entry, current: Entry): Partial[] {
  return [
    ...compareRate(previous["rate_limit"] ?? null, current["rate_limit"] ?? null, "rate_limit", "the"),
    ...compareRate(typingAheadRate(previous["search"]), typingAheadRate(current["search"]), "search.typing_ahead.rate_limit", "search's typing-ahead"),
  ];
}

/** `CAP-17`: what search's typing-ahead calls are held to, or `null` on a capability that is no search or a snapshot that names none. */
function typingAheadRate(search: unknown): unknown {
  const typing = isObject(search) ? search["typing_ahead"] : undefined;
  return (isObject(typing) ? typing["rate_limit"] : undefined) ?? null;
}

/** One rate limit against the one before it: `path` is where it stands in the entry, `which` how a detail names it. */
function compareRate(from: unknown, to: unknown, path: string, which: string): Partial[] {
  if (stableStringify(from) === stableStringify(to)) return [];

  if (!isObject(from) || typeof from["per_principal"] !== "string") return [];

  const detail = (text: string): Partial => ({
    kind: "rate_limit_loosened",
    path,
    from,
    to,
    detail: text,
  });

  if (to === null) return [detail(`${which} per-principal rate limit is gone.`)];
  if (isObject(to) && to["none"] === true) {
    return [detail(`${which} rate limit was replaced by an opt-out.`)];
  }
  const previousValue = String(from["per_principal"]);
  const nextValue = isObject(to) ? to["per_principal"] : undefined;
  if (typeof nextValue !== "string") {
    return [detail(`${which} rate limit is no longer a per-principal rate.`)];
  }

  const before = tiersOf(previousValue);
  const after = tiersOf(nextValue);
  if (before === undefined || after === undefined) {
    return [
      {
        kind: "rate_limit_changed",
        path,
        from,
        to,
        detail: `${which} rate limit changed and one of the two declarations is not one this can read.`,
      },
    ];
  }

  const raised = [...before].filter(([unit, count]) => (after.get(unit) ?? 0) > count);
  const removed = [...before.keys()].filter((unit) => !after.has(unit));
  if (raised.length > 0 || removed.length > 0) {
    const parts: string[] = [];
    if (raised.length > 0) {
      parts.push(
        raised
          .map(([unit]) => `${unit}: ${before.get(unit)}/${unit} to ${after.get(unit)}/${unit}`)
          .join(", "),
      );
    }
    if (removed.length > 0) {
      parts.push(`the ${removed.join(", ")} window is no longer declared`);
    }
    return [detail(`${which} rate rose (${parts.join("; ")}).`)];
  }

  const added = [...after.keys()].filter((unit) => !before.has(unit));
  if (added.length > 0) {
    return [
      {
        kind: "rate_limit_changed",
        path,
        from,
        to,
        detail: `${which} rate limit gained the ${added.join(", ")} tier, which this cannot rank.`,
      },
    ];
  }
  return [];
}

/** Undefined when any segment is not `<n>/<unit>` or a unit repeats. */
function tiersOf(value: string): Map<string, number> | undefined {
  const tiers = new Map<string, number>();
  for (const segment of value.split(",")) {
    // Exactly `take()`'s grammar: what it refuses must read as unparseable here.
    const match = /^(\d+)\/(second|minute|hour|day)$/.exec(segment.trim());
    const count = match?.[1];
    const unit = match?.[2];
    if (count === undefined || unit === undefined) return undefined;
    if (tiers.has(unit)) return undefined;
    tiers.set(unit, Number(count));
  }
  return tiers.size === 0 ? undefined : tiers;
}

/** `SEC-23`, `DATA-23`. One finding per field that loosened; any other move is unranked. */
function compareFileKind(previous: Entry, current: Entry): Partial[] {
  const from = previous["file_kind"] ?? null;
  const to = current["file_kind"] ?? null;
  if (!isObject(from) || stableStringify(from) === stableStringify(to)) return [];
  if (!isObject(to)) {
    return [{ kind: "file_kind_loosened", path: "file_kind", from, to, detail: "the stored-file declaration is gone." }];
  }
  const loosened: Partial[] = [];
  const at = (field: string, detail: string): void => {
    loosened.push({ kind: "file_kind_loosened", path: `file_kind.${field}`, from: from[field], to: to[field], detail });
  };
  const [maxBefore, maxAfter] = [from["max_bytes"], to["max_bytes"]];
  if (typeof maxBefore === "number" && typeof maxAfter === "number" && maxAfter > maxBefore) {
    at("max_bytes", `the maximum size rose from ${maxBefore} to ${maxAfter} bytes.`);
  }
  const typesBefore = Array.isArray(from["content_types"]) ? (from["content_types"] as unknown[]) : [];
  const added = (Array.isArray(to["content_types"]) ? (to["content_types"] as unknown[]) : []).filter(
    (type) => !typesBefore.includes(type),
  );
  if (added.length > 0) at("content_types", `the allowlist gained ${added.map(String).join(", ")}.`);
  const [scanBefore, scanAfter] = [from["scan"], to["scan"]];
  if (isObject(scanBefore) && "scanner" in scanBefore && isObject(scanAfter) && !("scanner" in scanAfter)) {
    at("scan", "the file kind no longer scans.");
  }
  const [classBefore, classAfter] = [String(from["data_class"]), String(to["data_class"])];
  if (
    DATA_CLASSES.includes(classBefore) &&
    DATA_CLASSES.includes(classAfter) &&
    DATA_CLASSES.indexOf(classAfter) < DATA_CLASSES.indexOf(classBefore)
  ) {
    at("data_class", `the file kind's class fell from ${classBefore} to ${classAfter}.`);
  }
  if (loosened.length > 0) return loosened;
  return [
    {
      kind: "file_kind_changed",
      path: "file_kind",
      from,
      to,
      detail: "the stored-file declaration changed in a way this cannot rank.",
    },
  ];
}

/** `SEC-29`. A link that appeared is ranked; one for another method is reported unranked. */
function comparePresignedLink(previous: Entry, current: Entry): Partial[] {
  const from = previous["presigned_link"] ?? null;
  const to = current["presigned_link"] ?? null;
  if (from === to || to === null) return [];
  if (from === null) {
    return [{ kind: "presigned_link_added", path: "presigned_link", from, to, detail: `it now issues ${String(to)} links.` }];
  }
  return [
    {
      kind: "presigned_link_changed",
      path: "presigned_link",
      from,
      to,
      detail: `its links moved from ${String(from)} to ${String(to)}.`,
    },
  ];
}

/** `SEC-29`, `MCP-33`. An issuer that appeared or changed is ranked; a removal is not, as a presigned link's is not. */
function compareFileIntake(previous: Entry, current: Entry): Partial[] {
  const from = previous["file_intake"] ?? null;
  const to = current["file_intake"] ?? null;
  if (from === to || to === null) return [];
  if (from === null) {
    return [{ kind: "file_intake_added", path: "file_intake", from, to, detail: "it now issues upload tickets." }];
  }
  return [{ kind: "file_intake_changed", path: "file_intake", from, to, detail: `its file intake moved from ${String(from)} to ${String(to)}.` }];
}

function compareSpendCap(previous: Entry, current: Entry): Partial[] {
  const from = previous["spend_cap"] ?? null;
  const to = current["spend_cap"] ?? null;
  if (!isObject(from) || stableStringify(from) === stableStringify(to)) return [];
  if (to === null) {
    return [
      {
        kind: "spend_cap_loosened",
        path: "spend_cap",
        from,
        to,
        detail: "the spend cap is gone.",
      },
    ];
  }
  if (!isObject(to)) return [];
  const before = from["per_principal_per_day"];
  const after = to["per_principal_per_day"];
  const sameCurrency = from["currency"] === to["currency"];
  if (sameCurrency && typeof before === "number" && typeof after === "number") {
    if (after <= before) return [];
    return [
      {
        kind: "spend_cap_loosened",
        path: "spend_cap",
        from,
        to,
        detail: `the daily cap rose from ${before} to ${after}.`,
      },
    ];
  }
  return [
    {
      kind: "spend_cap_changed",
      path: "spend_cap",
      from,
      to,
      detail: "the spend cap changed in a way this cannot rank, currency included.",
    },
  ];
}

/** `CAP-19`. A gone declaration and an opt-out are the same event: step 2 stops checking. */
function compareVisibility(previous: Entry, current: Entry): Partial[] {
  const from = previous["visibility"] ?? null;
  const to = current["visibility"] ?? null;
  if (stableStringify(from) === stableStringify(to)) return [];
  if (!isObject(from) || from["none"] === true) return [];

  // `AUTHZ-10`: the owner form admits one principal per row; any other form, or another column, admits more.
  if (typeof from["owner"] === "string") {
    const owner = isObject(to) && typeof to["owner"] === "string" ? to["owner"] : undefined;
    if (owner === from["owner"]) return [];
    const detail =
      owner !== undefined ? `the owner column moved from ${from["owner"]} to ${owner}.`
      : to === null ? "the owner visibility declaration is gone."
      : isObject(to) && to["none"] === true ? "the owner visibility declaration became an opt-out."
      : "the owner visibility form became a relation form.";
    return [{ kind: "visibility_widened", path: "visibility", from, to, detail }];
  }

  const gone = to === null || (isObject(to) && to["none"] === true);
  if (gone) {
    return [
      {
        kind: "visibility_dropped",
        path: "visibility",
        from,
        to,
        detail:
          to === null ?
            "the visibility declaration is gone."
          : "the visibility declaration became an opt-out.",
      },
    ];
  }
  if (!isObject(to)) return [];
  const before = stringsIn(from["relation"]);
  const after = stringsIn(to["relation"]);
  const added = after.filter((relation) => !before.includes(relation));
  if (added.length === 0) return [];
  return [
    {
      kind: "visibility_widened",
      path: "visibility",
      from,
      to,
      detail: `the relation list gained ${added.join(", ")}.`,
    },
  ];
}

function compareSchemas(previous: Entry, current: Entry): Partial[] {
  const out: Partial[] = [];
  for (const side of ["input", "output"]) {
    const changes: SchemaChange[] = diffSchemas(previous[side], current[side], side);
    for (const change of changes) {
      out.push({
        kind: change.kind,
        path: change.path,
        from: change.from,
        to: change.to,
        detail: `${change.path}: ${change.detail}`,
      });
    }
  }
  return out;
}

/**
 * The fields of the one `metric` key a metric's snapshot row carries
 * (`CAP-14`). The field-name test holds them against `SerializedMetric` as one
 * set, and `owner` among them is unranked.
 */
const METRIC_FIELDS = ["definition", "owner", "version", "unit", "dimensions"] as const;

/**
 * `CAP-06`: a metric row's meaning is its definition text, unit and dimension
 * list; its version names that meaning. A row is a metric's when its `metric`
 * key carries a numeric `version`, and both sides must, so first adoption
 * compares nothing. A version only rises (`CAP-14`): one moved back frees a
 * number a later meaning can reuse, so the move is a finding beside any
 * field's. The dimension list is compared as a set: its order means
 * nothing.
 */
function compareMetricMeaning(previous: Entry, current: Entry): Partial[] {
  const metric = (row: Entry, field: (typeof METRIC_FIELDS)[number]): unknown => {
    const declared = row["metric"];
    return isObject(declared) ? declared[field] : undefined;
  };
  const before = metric(previous, "version");
  const after = metric(current, "version");
  if (typeof before !== "number" || typeof after !== "number" || after > before) return [];
  const meaning: [string, (row: Entry) => unknown][] = [
    ["definition", (row) => definitionText(metric(row, "definition"))],
    ["unit", (row) => metric(row, "unit") ?? null],
    ["dimensions", (row) => [...stringsIn(metric(row, "dimensions"))].sort()],
  ];
  const out: Partial[] = [];
  if (after < before) {
    out.push({
      kind: "metric_meaning_moved",
      path: "version",
      from: before,
      to: after,
      detail: `the metric's version moved back from ${String(before)} to ${String(after)}: a version only rises (CAP-14).`,
    });
  }
  for (const [field, read] of meaning) {
    const from = read(previous);
    const to = read(current);
    if (sameJson(from, to)) continue;
    out.push({
      kind: "metric_meaning_moved",
      path: field,
      from,
      to,
      detail: `the metric's ${field} moved at version ${String(after)}.`,
    });
  }
  return out;
}

/** The definition text, written bare or as the `{ text, owner, version }` a metric's output carries. */
function definitionText(value: unknown): unknown {
  return isObject(value) ? (value["text"] ?? null) : (value ?? null);
}
