/**
 * Holds the registry snapshot's searchable resource types (`CAP-14`) to the
 * declarations the app's domains wrote, in the shape `searchResourceType()`
 * accepts: each type the app's search names has one declaration carrying a
 * card renderer and a deep link, and the two agree on every fact the
 * snapshot records. `searchResourceType()` refuses a declaration with no
 * renderer when the module loads; this check is what a hand-edited or stale
 * snapshot, and a type declared outside that builder, meet. A snapshot with
 * a second search fails: an app defines at most one (`CAP-20`).
 *
 * Judged: two capabilities carrying `search`, a snapshot type with no
 * declaration, a declaration the snapshot does not name, a declaration named
 * twice, one whose `card` or `deep_link` is no function, one with no `entry`
 * and `record` (what the builder derives, so a hand-built object has
 * neither), and a `read_scope`, `data_class`, `external_text`, key kind or
 * governing resource that differs between the two. Declarations handed in
 * while the snapshot defines no search fail too.
 *
 * Cannot see: whether a renderer returns a card worth reading or a deep link
 * opens the record (no record is rendered here; `entry()` refuses an empty
 * title, an empty card text and a link that is no path inside the app at the
 * write); a declaration the app never hands in beside a snapshot that does
 * not name it; whether the declarations handed in are the ones the running
 * app binds.
 */

import { registryEntries } from "./attestations.js";
import type { Check } from "./check.js";
import { cite } from "./cite.js";

/** One searchable resource type as the serialized registry carries it. */
export interface SnapshotSearchType {
  resource_type: string;
  read_scope: string;
  data_class: string;
  external_text: string | null;
  key_kinds: string[];
  visibility: { resource: string } | null;
}

export interface SearchDeclarationsInput {
  /** The committed registry snapshot, as text or parsed. */
  snapshot: string | unknown;
  /** Every `searchResourceType()` declaration the app hands `defineSearch`. */
  declarations: readonly unknown[];
}

export type SearchDeclarationsFindingKind =
  | "not_a_registry"
  | "second_search"
  | "no_search"
  | "undeclared"
  | "not_in_snapshot"
  | "declared_twice"
  | "no_card_renderer"
  | "no_deep_link"
  | "outside_the_builder"
  | "fact_differs";

export interface SearchDeclarationsFinding {
  resource_type: string;
  kind: SearchDeclarationsFindingKind;
  /** `CAP-20` for a second search, `CAP-14` for the rest. */
  rules: string[];
  message: string;
}

export interface SearchDeclarationsVerdict {
  ok: boolean;
  /** The searchable resource types the snapshot names, sorted. */
  resource_types: string[];
  findings: SearchDeclarationsFinding[];
  report: string;
}

/**
 * The searchable resource types of a serialized registry: those its one
 * search names. Empty where the app defines no search; `undefined` where the
 * value is no serialized registry.
 */
export function searchableResourceTypes(snapshot: string | unknown): SnapshotSearchType[] | undefined {
  const entries = registryEntries(snapshot);
  if (entries === undefined) return undefined;
  const out: SnapshotSearchType[] = [];
  for (const entry of entries) {
    const types = (entry["search"] as { resource_types?: unknown } | null | undefined)?.resource_types;
    if (!Array.isArray(types)) continue;
    for (const type of types as Partial<SnapshotSearchType>[]) {
      out.push({
        resource_type: String(type.resource_type),
        read_scope: String(type.read_scope),
        data_class: String(type.data_class),
        external_text: typeof type.external_text === "string" ? type.external_text : null,
        key_kinds: Array.isArray(type.key_kinds) ? type.key_kinds.map(String).sort() : [],
        visibility: typeof type.visibility?.resource === "string" ? { resource: type.visibility.resource } : null,
      });
    }
  }
  return out;
}

interface Declared {
  resource_type?: unknown;
  read_scope?: unknown;
  data_class?: unknown;
  external_text?: unknown;
  card?: unknown;
  deep_link?: unknown;
  entry?: unknown;
  record?: unknown;
  shared_keys?: unknown;
  visibility?: { resource?: unknown } | null;
}

function keyKindsOf(declaration: Declared): string[] {
  const keys = Array.isArray(declaration.shared_keys) ? (declaration.shared_keys as { kind?: { name?: unknown } }[]) : [];
  return [...new Set(keys.map((key) => String(key?.kind?.name)))].sort();
}

export function checkSearchDeclarations(input: SearchDeclarationsInput): SearchDeclarationsVerdict {
  const cap20 = cite("CAP-20");
  const cap14 = cite("CAP-14");
  const findings: SearchDeclarationsFinding[] = [];
  const add = (resource_type: string, kind: SearchDeclarationsFindingKind, message: string, rules: string[] = ["CAP-14"]): void => {
    findings.push({ resource_type, kind, rules, message });
  };
  const types = searchableResourceTypes(input.snapshot);
  if (types === undefined) {
    add("(none)", "not_a_registry", `the snapshot is not a serialized registry: expected a list of capabilities (${cap14}).`);
  }
  const searches = (registryEntries(input.snapshot) ?? []).filter((entry) => typeof entry["search"] === "object" && entry["search"] !== null);
  if (searches.length > 1) {
    add(
      "(none)",
      "second_search",
      `the snapshot carries ${String(searches.length)} capabilities that declare search (${searches.map((entry) => String(entry["name"])).join(", ")}); search is the one capability that spans resource types, and an app defines at most one (${cap20}).`,
      ["CAP-20"],
    );
  }
  const declarations = input.declarations.map((value) => (typeof value === "object" && value !== null ? (value as Declared) : {}));
  const byType = new Map<string, Declared[]>();
  for (const declaration of declarations) {
    const name = String(declaration.resource_type);
    byType.set(name, [...(byType.get(name) ?? []), declaration]);
  }

  if (types !== undefined && types.length === 0 && declarations.length > 0) {
    add(
      "(none)",
      "no_search",
      `the app declares ${String(declarations.length)} searchable resource type(s) and the snapshot defines no search: regenerate the snapshot, or define the app's search with defineSearch() (${cap14}).`,
    );
  }

  for (const type of types ?? []) {
    const name = type.resource_type;
    const found = byType.get(name) ?? [];
    if (found.length === 0) {
      add(
        name,
        "undeclared",
        `${name}: the snapshot's search names it and no declaration was handed in for it, so it has no card renderer and no deep link this check can hold. Declare it with searchResourceType() and hand it in (to checkRepository, as apps.<app>.searchDeclarations), or regenerate the snapshot (${cap14}).`,
      );
      continue;
    }
    if (found.length > 1) {
      add(name, "declared_twice", `${name}: ${String(found.length)} declarations name it; the snapshot records each searchable resource type once, from one declaration (${cap14}).`);
    }
    const declaration = found[0] as Declared;
    if (typeof declaration.card !== "function") {
      add(name, "no_card_renderer", `${name}: its declaration has no card renderer, so a search entry of it has no card to index or return (${cap14}).`);
    }
    if (typeof declaration.deep_link !== "function") {
      add(name, "no_deep_link", `${name}: its declaration has no deep link, so a card of it opens nothing (${cap14}).`);
    }
    if (typeof declaration.entry !== "function" || typeof declaration.record !== "function") {
      add(
        name,
        "outside_the_builder",
        `${name}: its declaration carries no entry() and record(), which searchResourceType() derives; a type declared outside that builder is not one defineSearch() takes, so the snapshot does not come from it (${cap14}).`,
      );
    }
    const facts: [string, unknown, unknown][] = [
      ["read_scope", declaration.read_scope, type.read_scope],
      ["data_class", declaration.data_class, type.data_class],
      ["external_text", declaration.external_text ?? null, type.external_text],
      ["key_kinds", keyKindsOf(declaration).join(", "), type.key_kinds.join(", ")],
      ["visibility", declaration.visibility?.resource ?? null, type.visibility?.resource ?? null],
    ];
    for (const [fact, declared, recorded] of facts) {
      if (declared === recorded) continue;
      add(
        name,
        "fact_differs",
        `${name}: its declaration gives ${fact} ${JSON.stringify(declared)} and the snapshot records ${JSON.stringify(recorded)}. The snapshot is stale or edited by hand: regenerate it and read the diff (${cap14}).`,
      );
    }
  }

  const named = new Set((types ?? []).map((type) => type.resource_type));
  if (types !== undefined && types.length > 0) {
    for (const name of byType.keys()) {
      if (named.has(name)) continue;
      add(
        name,
        "not_in_snapshot",
        `${name}: a declaration was handed in for it and the snapshot's search does not name it, so no card of it is ever returned. Hand it to defineSearch() and regenerate the snapshot (${cap14}).`,
      );
    }
  }

  return {
    ok: findings.length === 0,
    resource_types: [...named].sort(),
    findings,
    report:
      findings.length === 0
        ? `Every searchable resource type the snapshot names (${String(named.size)}) has its declaration, with a card renderer and a deep link.`
        : findings.map((finding) => finding.message).join("\n"),
  };
}

export const searchDeclarationsCheck: Check<{ searchDeclarations?: readonly unknown[] }> = {
  name: "checkSearchDeclarations",
  enforces: ["CAP-20", "CAP-14"],
  description:
    "The snapshot carries at most one search (CAP-20). Every searchable resource type that search names has one declaration of the shape searchResourceType() accepts, with a card renderer and a deep link, agreeing with the snapshot on its read scope, data class, external-text tag, key kinds and governing resource; a declaration the snapshot does not name fails (CAP-14).",
  run: (app) => {
    const declarations = app.own.searchDeclarations;
    if (app.snapshot === undefined || (declarations === undefined && (searchableResourceTypes(app.registry) ?? []).length === 0)) return [];
    return checkSearchDeclarations({ snapshot: app.registry, declarations: declarations ?? [] }).findings;
  },
};
