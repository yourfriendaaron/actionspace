/**
 * The loosenings `classifyRegistryDelta` leaves quiet, each a `ReachKind`,
 * held to an approval marker as its own are: the marker file, its shape and
 * its inert base markers are the same.
 *
 * `checkRepository` runs it against the merge base's snapshot and marker file,
 * which `readRepository` reads from git (`RepositoryTree.bases`). With no base
 * there is nothing to compare, and `auditBaseRegistryDelta` is what fails a CI
 * run without one.
 *
 * A delta `classifyRegistryDelta` names at the same path is left to it, so one
 * move never owes two markers. An edited digest is left to `auditRegistryDelta`.
 *
 * Out of reach: a `money_movement` declaration dropped or repointed, the field
 * an expected-version check reads, a `reversal` that names another capability,
 * a composition keyword other than `anyOf`, `oneOf` and `allOf`, and a `$ref`
 * that does not resolve. A union respelled as a plain schema is reported,
 * because the two are not compared.
 */

import type { Check } from "../check.js";
import { cite } from "../cite.js";
import { stableStringify } from "../snapshot.js";
import { entriesByName, isObject, oneLine, parseJson, sameJson } from "./entries.js";
import type { Entry } from "./entries.js";
import { markerFor, markerMatches, readMarkers } from "./markers.js";
import type { ApprovalMarker } from "./markers.js";
import { DATA_CLASSES, classifyRegistryDelta, deltaDigest, searchTypes } from "./permissive.js";
import { REACH_KINDS, isReachKind } from "./reach-kinds.js";
import type { ReachKind, RegistryReachFinding } from "./reach-kinds.js";
import type { RegistryDeltaInput } from "./report.js";
import { pointerOf, walkSchemas } from "./schema-walk.js";
import type { SchemaStep } from "./schema-walk.js";

export interface RegistryReachVerdict {
  ok: boolean;
  findings: RegistryReachFinding[];
  unapproved: RegistryReachFinding[];
  /** Markers of a `ReachKind` this change introduces that approve nothing. */
  unmatched: ApprovalMarker[];
  problems: string[];
  report: string;
}

interface Move {
  kind: ReachKind;
  path: string;
  from: unknown;
  to: unknown;
  detail: string;
}

/** Throws on input that is not a registry, as `classifyRegistryDelta` does. */
export function classifyRegistryReach(previous: unknown, current: unknown): RegistryReachFinding[] {
  const before = entriesByName(previous, "the base snapshot");
  const after = entriesByName(current, "the current snapshot");
  const named = new Set(classifyRegistryDelta(previous, current).map((finding) => stableStringify([finding.capability, finding.path])));
  return [...before].flatMap(([capability, from]) => {
    const to = after.get(capability);
    if (to === undefined) return [];
    const reported = (path: string): boolean => named.has(stableStringify([capability, path]));
    const moves = [
      ...compareAccess(from, to),
      ...compareVisibility(from, to),
      ...compareSearch(from, to),
      ...(reported("file_kind") ? [] : compareFileKind(from, to)),
      ...compareUnions(from, to),
    ];
    return moves
      .filter((move) => !reported(move.path))
      .map(({ kind, path, detail, ...values }) => {
        const identity = { capability, kind, path, from: values.from ?? null, to: values.to ?? null };
        return { ...identity, digest: deltaDigest(identity), message: `${capability}: ${detail} ${REACH_KINDS[kind]}` };
      });
  });
}

function compareAccess(previous: Entry, current: Entry): Move[] {
  const out: Move[] = [];
  const [from, to] = [previous["required_scope"], current["required_scope"]];
  if (typeof from === "string" && typeof to !== "string") {
    out.push({ kind: "scope_dropped", path: "required_scope", from, to, detail: `required_scope ${from} is gone.` });
  }
  // `serialize()` writes the field only where it is false.
  if (previous["agent_reachable"] === false && current["agent_reachable"] !== false) {
    out.push({ kind: "agent_reach_added", path: "agent_reachable", from: false, to: current["agent_reachable"], detail: "agent_reachable: false is gone." });
  }
  return out;
}

/** `CAP-19`: a declaration that still stands and checks something else. One gone or opted out is `visibility_dropped`. */
function compareVisibility(previous: Entry, current: Entry): Move[] {
  const [from, to] = [previous["visibility"], current["visibility"]];
  if (!isObject(from) || !isObject(to) || from["none"] === true || to["none"] === true) return [];
  if (typeof from["owner"] === "string") {
    if (from["list"] === true || to["list"] !== true) return [];
    return [{ kind: "owner_list_added", path: "visibility", from, to, detail: `the owner form on ${from["owner"]} became a list.` }];
  }
  const moved = ["resource", "id", "list", "owner"].filter((field) => !sameJson(from[field], to[field]));
  if (moved.length === 0) return [];
  return [{ kind: "visibility_repointed", path: "visibility", from, to, detail: `the visibility declaration's ${moved.join(", ")} moved.` }];
}

function compareSearch(previous: Entry, current: Entry): Move[] {
  const after = searchTypes(current["search"]);
  return [...searchTypes(previous["search"])].flatMap(([type, from]): Move[] => {
    const to = after.get(type);
    if (to === undefined) return [];
    const path = `search.resource_types.${type}`;
    const out: Move[] = [];
    if (classFell(from["data_class"], to["data_class"])) {
      out.push({ kind: "search_data_class_lowered", path: `${path}.data_class`, from: from["data_class"], to: to["data_class"], detail: `the class of ${type} in search fell from ${String(from["data_class"])} to ${String(to["data_class"])}.` });
    }
    if (isObject(from["visibility"]) && isObject(to["visibility"]) && !sameJson(from["visibility"], to["visibility"])) {
      out.push({ kind: "search_visibility_repointed", path: `${path}.visibility`, from: from["visibility"], to: to["visibility"], detail: `the visibility of ${type} in search moved.` });
    }
    return out;
  });
}

function classFell(from: unknown, to: unknown): boolean {
  const [before, after] = [DATA_CLASSES.indexOf(String(from)), DATA_CLASSES.indexOf(String(to))];
  return after !== -1 && after < before;
}

/** `DATA-23`: with one field loosened `classifyRegistryDelta` names that field alone. A field that only tightened owes nothing. */
function compareFileKind(previous: Entry, current: Entry): Move[] {
  const [from, to] = [previous["file_kind"], current["file_kind"]];
  if (!isObject(from) || !isObject(to)) return [];
  const tightened = (field: string): boolean => {
    const [before, after] = [from[field], to[field]];
    if (field === "max_bytes") return typeof before === "number" && typeof after === "number" && after < before;
    if (field === "content_types") return Array.isArray(before) && Array.isArray(after) && after.every((type) => before.includes(type));
    if (field === "scan") return isObject(before) && before["none"] === true && isObject(after) && typeof after["scanner"] === "string";
    return field === "data_class" && classFell(after, before);
  };
  return [...new Set([...Object.keys(from), ...Object.keys(to)])]
    .filter((field) => !sameJson(from[field], to[field]) && !tightened(field))
    .map((field) => ({ kind: "file_kind_moved_beside", path: `file_kind.${field}`, from: from[field], to: to[field], detail: `the stored-file declaration's ${field} moved beside a loosened field.` }));
}

/** Whether the schema at `at`, its union gone, accepts nothing one of the union's `members` refused; false where a `$ref` stands on either side, as neither is read outside its document. */
function keepsAMember(members: readonly unknown[], root: unknown, at: readonly SchemaStep[]): boolean {
  let schema = root;
  for (const step of at) {
    const within = isObject(schema) ? (typeof step === "string" ? schema[step] : schema["properties"]) : undefined;
    schema = typeof step === "string" ? within : isObject(within) ? within[step.property] : undefined;
  }
  const readable = (one: unknown): boolean => isObject(one) && !JSON.stringify(one).includes('"$ref"');
  return readable(schema) && members.some((member) => readable(member) && covers(member, schema));
}

/** `CAP-06`: a union with a member no earlier member covers, an `allOf` that lost one, or either gone with nothing as narrow in its place. */
function compareUnions(previous: Entry, current: Entry): Move[] {
  return ["input", "output"].flatMap((side) =>
    walkSchemas(previous[side], current[side]).flatMap((move): Move[] => {
      if (move.direction !== "uncompared" || !["anyOf", "oneOf", "allOf"].includes(move.keyword) || !Array.isArray(move.from)) return [];
      const from: unknown[] = move.from;
      const to: unknown[] = Array.isArray(move.to) ? move.to : [];
      const all = move.keyword === "allOf";
      const wider =
        (to.length === 0 && (all || !keepsAMember(from, current[side], move.at))) ||
        (all ? from.some((member) => !to.some((held) => covers(member, held))) : to.some((member) => !from.some((held) => covers(held, member))));
      if (!wider) return [];
      const path = pointerOf(side, move);
      const how = to.length === 0 ? "is gone" : all ? "lost a member or widened one" : "gained a member or widened one";
      return [{ kind: "union_widened", path, from: move.from, to: move.to, detail: `${path}: the ${move.keyword} ${how}.` }];
    }),
  );
}

/** Every move from `wide` to `narrow` refuses more, so `narrow` accepts nothing `wide` refuses. */
function covers(wide: unknown, narrow: unknown): boolean {
  return walkSchemas(wide, narrow).every((move) => move.direction === "tightened");
}

/** Never throws; `ok` is false on unreadable input too. */
export function auditRegistryDeltaReach(input: RegistryDeltaInput): RegistryReachVerdict {
  const problems: string[] = [];
  let findings: RegistryReachFinding[] = [];
  try {
    findings = classifyRegistryReach(
      parseJson(input.previous, "the base snapshot", problems),
      parseJson(input.current, "the current snapshot", problems),
    );
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  const carried = new Set(readMarkers(input.previousMarkers, "the base markers", problems).map((marker) => deltaDigest(marker)));
  const introduced = readMarkers(input.currentMarkers, "the current markers", problems).filter(
    (marker) => isReachKind(marker.kind) && !carried.has(deltaDigest(marker)),
  );
  const unapproved = findings.filter((finding) => !introduced.some((marker) => markerMatches(marker, finding)));
  const unmatched = introduced.filter((marker) => !findings.some((finding) => markerMatches(marker, finding)));
  const messages = reachMessages(unapproved, unmatched, problems);
  return {
    ok: messages.length === 0,
    findings,
    unapproved,
    unmatched,
    problems,
    report: messages.length === 0 ? "No unapproved loosening beyond the registry delta's own." : messages.join("\n"),
  };
}

function reachMessages(unapproved: readonly RegistryReachFinding[], unmatched: readonly ApprovalMarker[], problems: readonly string[]): string[] {
  return [
    ...problems.map((problem) => `unreadable: ${problem} (${cite("CAP-14")})`),
    ...unapproved.map(
      (finding) =>
        `unapproved [${finding.kind}] ${finding.message} At ${finding.path}, from ${oneLine(finding.from)} to ${oneLine(finding.to)}. Approve it by adding this marker to capability-approvals.json, with the director's word in the note (${cite("CAP-14")}): ${JSON.stringify(markerFor(finding, { approved_on: "YYYY-MM-DD", note: "who approved it, and why" }))}`,
    ),
    ...unmatched.map((marker) => `stale marker [${marker.kind}] on ${marker.capability} at ${marker.path}: it approves no delta in this change (${cite("CAP-14")}).`),
  ];
}

export const auditRegistryDeltaReachCheck: Check = {
  name: "auditRegistryDeltaReach",
  enforces: ["CAP-14"],
  description:
    "A loosening since the merge base that classifyRegistryDelta leaves quiet carries a matching approval marker: a required_scope or an agent_reachable: false gone, a visibility declaration repointed or its owner form made a list, a search type's class lowered or its visibility repointed, a file-kind field moved beside a loosened one, and a schema union that admits more.",
  run: (app) => {
    const base = app.tree.bases?.get(app.path);
    if (base === undefined || app.snapshot === undefined) return [];
    const { unapproved, unmatched, problems } = auditRegistryDeltaReach({
      previous: base.entries,
      current: app.snapshot,
      previousMarkers: base.markers,
      currentMarkers: app.file("capability-approvals.json"),
    });
    return reachMessages(unapproved, unmatched, problems).map((message) => ({ rules: ["CAP-14"], message: `${app.path}/capability-snapshot.json: ${message}` }));
  },
};
