/**
 * Holds the registry snapshot to `DATA-20a`'s promise that an erasure
 * reaches everything derived, where the registry can write lineage.
 *
 * Lineage is written in two places alone: a learning write on the agent act
 * surface, which the pipeline admits only on a registry holding agent
 * definitions (`agent_definitions` on every row), and a generated document
 * (`DATA-26`), whose type the snapshot marks `generated_document`. A
 * snapshot showing neither writes no lineage: its erasure paths owe
 * `DATA-20`'s plain hard delete alone, and checks A and B pass it. With
 * agents every derived type is bound; with generated documents alone, their
 * types are.
 *
 * `checkDerivedSources` (check A): every type a bound derived record may be
 * made from has a destructive capability, its erasure path; and every bound
 * derived type sits in exactly one derived erasure's `derived_types`.
 *
 * `checkErasurePaths` (check B): the chain the snapshot shows on each
 * erasure path (`erases_derived`, which the registry computes and the
 * pipeline runs after the handler) is every derived erasure whose
 * `source_types` hold its type, and on a derived type the one whose
 * `derived_types` hold it; a chain that differs is a snapshot not
 * regenerated from the registry, and one naming a capability that is no
 * derived erasure fails.
 *
 * `checkTranscriptErasure` (check C): an app whose snapshot shows agent
 * definitions defines a derived erasure that removes transcript rows, and
 * every destructive capability on a type an agent's read set names chains
 * one.
 *
 * Cannot see: an app that runs agent tasks on a registry other than the one
 * its snapshot is taken from (the agent runtime refuses a registry holding no
 * agent definition, and `checkRepository` fails an app that exports one its
 * snapshot does not show); whether a remover removes the rows it is handed
 * (the walk throws on a zero).
 */

import { registryEntries } from "./attestations.js";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { exportedAgentDefinitions } from "./fault-injection-coverage.js";
import { filesUnder } from "./repository-tree.js";

export type DerivedErasureFindingKind =
  | "not_a_registry"
  | "source_without_erasure_path"
  | "derived_without_erasure"
  | "derived_in_two_erasures"
  | "path_without_erase_derived"
  | "derived_path_without_erase_derived"
  | "path_names_no_derived_erasure"
  | "no_transcript_erasure"
  | "path_without_transcript_erasure";

export interface DerivedErasureFinding {
  /** The capability the finding is about, or the resource type where no capability holds it. */
  subject: string;
  rules: string[];
  kind: DerivedErasureFindingKind;
  message: string;
}

export interface DerivedErasureVerdict {
  ok: boolean;
  findings: DerivedErasureFinding[];
  report: string;
}

interface Erasure {
  name: string;
  source_types: string[];
  derived_types: string[];
  transcripts: boolean;
}

type Row = Record<string, unknown>;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function erasureOf(row: Row): Erasure | undefined {
  const declared = row["derived_erasure"];
  if (typeof declared !== "object" || declared === null || typeof row["name"] !== "string") return undefined;
  const fields = declared as Record<string, unknown>;
  return {
    name: row["name"],
    source_types: strings(fields["source_types"]),
    derived_types: strings(fields["derived_types"]),
    transcripts: fields["transcripts"] === true,
  };
}

function destructive(row: Row): boolean {
  return Array.isArray(row["side_effects"]) && row["side_effects"].includes("destructive");
}

function verdict(findings: DerivedErasureFinding[], clean: string): DerivedErasureVerdict {
  return {
    ok: findings.length === 0,
    findings,
    report: findings.length === 0 ? clean : findings.map((finding) => `- ${finding.message}`).join("\n"),
  };
}

/** A derived type as the snapshot lists it on each row: its resource type, its sources' types, and whether it is a generated document's. */
interface Listed {
  resource_type: string;
  source_types: string[];
  generated_document: boolean;
}

/** An agent definition as the snapshot lists it on each row: its name and read set. */
export interface TranscriptAgent {
  readonly name: string;
  readonly read_set: unknown;
}

function listOf(rows: Row[], field: string): Record<string, unknown>[] {
  const list: unknown[] = rows.map((row) => row[field]).find(Array.isArray) ?? [];
  return list.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null);
}

interface Read {
  rows: Row[];
  erasures: Erasure[];
  listed: Listed[];
  agents: TranscriptAgent[];
  /** The derived types whose records carry lineage: every one with agents, a generated document's alone without. */
  bound: Set<string>;
}

function rowsOf(snapshot: string | unknown): Read | DerivedErasureFinding {
  const rows = registryEntries(snapshot);
  if (rows === undefined) {
    return { subject: "snapshot", rules: ["DATA-20"], kind: "not_a_registry", message: `The snapshot is no serialized registry, so no erasure path is held to its derived records (${cite("DATA-20")}).` };
  }
  const erasures = rows.map(erasureOf).filter((erasure): erasure is Erasure => erasure !== undefined);
  const listed = listOf(rows, "derived_types")
    .filter((entry) => typeof entry["resource_type"] === "string")
    .map((entry) => ({ resource_type: String(entry["resource_type"]), source_types: strings(entry["source_types"]), generated_document: entry["generated_document"] === true }));
  const agents = listOf(rows, "agent_definitions")
    .filter((entry) => typeof entry["name"] === "string")
    .map((entry) => ({ name: String(entry["name"]), read_set: entry["read_set"] }));
  const named = rows
    .map((row) => row["derived"])
    .filter((derived): derived is Record<string, unknown> => typeof derived === "object" && derived !== null)
    .map((derived) => derived["resource_type"])
    .filter((type): type is string => typeof type === "string");
  const every = new Set([...named, ...erasures.flatMap((erasure) => erasure.derived_types), ...listed.map((type) => type.resource_type)]);
  const bound = agents.length > 0 ? every : new Set(listed.filter((type) => type.generated_document).map((type) => type.resource_type));
  return { rows, erasures, listed, agents, bound };
}

const NO_LINEAGE = `The registry holds no agent definition and no generated document, so it writes no lineage and its erasure paths owe the plain hard delete alone (${cite("DATA-20")}).`;

/** The erasure paths: destructive capabilities that are no derived erasure, with the chain the snapshot shows. */
function paths(rows: Row[], erasures: Erasure[]): { name: string; type: string; names: string[] }[] {
  const erasureNames = new Set(erasures.map((erasure) => erasure.name));
  return rows
    .filter((row) => destructive(row) && typeof row["resource_type"] === "string" && !erasureNames.has(String(row["name"])))
    .map((row) => ({ name: String(row["name"]), type: String(row["resource_type"]), names: strings(row["erases_derived"]) }));
}

/**
 * Check A (`DATA-20`, `DATA-20a`): every source type of a bound derived type
 * has an erasure path, and every bound derived type one derived erasure.
 */
export function checkDerivedSources(args: { snapshot: string | unknown }): DerivedErasureVerdict {
  const read = rowsOf(args.snapshot);
  if (!("rows" in read)) return verdict([read], "");
  const { rows, erasures, listed, bound } = read;
  if (bound.size === 0) return verdict([], NO_LINEAGE);
  const findings: DerivedErasureFinding[] = [];
  const erasurePaths = paths(rows, erasures);
  const reaching = erasures.filter((erasure) => erasure.derived_types.some((type) => bound.has(type)));
  const sources = [
    ...new Set([...reaching.flatMap((erasure) => erasure.source_types), ...listed.filter((type) => bound.has(type.resource_type)).flatMap((type) => type.source_types)]),
  ].sort();
  for (const type of sources) {
    if (erasurePaths.some((path) => path.type === type)) continue;
    findings.push({
      subject: type,
      rules: ["DATA-20"],
      kind: "source_without_erasure_path",
      message: `${type} is a type a derived record may be made from, and no destructive capability erases it, so no erasure path chains erase_derived for it (${cite("DATA-20")}).`,
    });
  }
  for (const type of [...bound].sort()) {
    const holders = erasures.filter((erasure) => erasure.derived_types.includes(type)).map((erasure) => erasure.name);
    if (holders.length === 1) continue;
    findings.push(
      holders.length === 0
        ? {
            subject: type,
            rules: ["DATA-20"],
            kind: "derived_without_erasure",
            message: `${type} is a derived type whose records carry lineage, and no derived erasure walks it, so erasing its sources leaves its records; its domain defines erase_derived (${cite("DATA-20")}).`,
          }
        : {
            subject: type,
            rules: ["DATA-20"],
            kind: "derived_in_two_erasures",
            message: `${type} is walked by ${holders.join(" and ")}; a derived type sits in exactly one derived erasure (${cite("DATA-20")}).`,
          },
    );
  }
  return verdict(findings, `Every source type has an erasure path and every derived type one derived erasure (${cite("DATA-20")}).`);
}

/**
 * Check B (`DATA-20`, `DATA-20a`): the chain each erasure path shows is the
 * one its type's derived erasures make, so the snapshot is the registry's.
 */
export function checkErasurePaths(args: { snapshot: string | unknown }): DerivedErasureVerdict {
  const read = rowsOf(args.snapshot);
  if (!("rows" in read)) return verdict([read], "");
  const { rows, erasures, bound } = read;
  if (bound.size === 0) return verdict([], NO_LINEAGE);
  const findings: DerivedErasureFinding[] = [];
  const byName = new Map(erasures.map((erasure) => [erasure.name, erasure]));
  for (const path of paths(rows, erasures)) {
    const unknown = path.names.filter((name) => !byName.has(name));
    if (unknown.length > 0) {
      findings.push({
        subject: path.name,
        rules: ["DATA-20"],
        kind: "path_names_no_derived_erasure",
        message: `${path.name} chains ${unknown.join(", ")} in erases_derived, which is no derived erasure of this registry: regenerate the snapshot from the registry (${cite("DATA-20")}).`,
      });
    }
    const missing = erasures.filter((erasure) => erasure.source_types.includes(path.type) && !path.names.includes(erasure.name)).map((erasure) => erasure.name);
    if (missing.length > 0) {
      findings.push({
        subject: path.name,
        rules: ["DATA-20"],
        kind: "path_without_erase_derived",
        message: `${path.name} erases ${path.type}, a source of derived records, and its erases_derived does not chain ${missing.join(" and ")}, which the registry chains to it: regenerate the snapshot from the registry (${cite("DATA-20")}).`,
      });
    }
    const walking = erasures.filter((erasure) => erasure.derived_types.includes(path.type)).map((erasure) => erasure.name);
    if (bound.has(path.type) && !walking.some((name) => path.names.includes(name))) {
      findings.push({
        subject: path.name,
        rules: ["DATA-20"],
        kind: "derived_path_without_erase_derived",
        message: `${path.name} erases ${path.type}, a derived type, and chains ${walking.length === 0 ? "no derived erasure walking it" : `none of ${walking.join(", ")}`}, so the records derived from it, its search entries and transcript rows stay (${cite("DATA-20")}).`,
      });
    }
  }
  return verdict(findings, `Every erasure path on a source or derived type chains every derived erasure that reaches it (${cite("DATA-20")}).`);
}

/**
 * Check C (`DATA-20`, `DATA-20a`): an app whose snapshot shows agent
 * definitions removes transcript rows on erasure. A derived erasure with
 * `transcripts` exists, and every destructive capability on a type an
 * agent's read set names chains one.
 */
export function checkTranscriptErasure(args: { snapshot: string | unknown }): DerivedErasureVerdict {
  const read = rowsOf(args.snapshot);
  if (!("rows" in read)) return verdict([read], "");
  const { rows, erasures, agents } = read;
  if (agents.length === 0) return verdict([], `The registry holds no agent definition, so the app keeps no transcript row (${cite("DATA-20")}).`);
  const findings: DerivedErasureFinding[] = [];
  const removing = erasures.filter((erasure) => erasure.transcripts).map((erasure) => erasure.name);
  if (removing.length === 0) {
    findings.push({
      subject: "snapshot",
      rules: ["DATA-20"],
      kind: "no_transcript_erasure",
      message: `The app defines ${agents.map((agent) => agent.name).join(", ")} and no derived erasure removes transcript rows, so an erasure leaves the model turns that read the erased record; defineEraseDerived with the transcript store (${cite("DATA-20")}).`,
    });
  }
  const readable = new Set(
    agents.flatMap((agent) => {
      const set = agent.read_set;
      return typeof set === "object" && set !== null ? strings((set as Record<string, unknown>)["resource_types"]) : [];
    }),
  );
  for (const path of paths(rows, erasures)) {
    if (!readable.has(path.type) || path.names.some((name) => removing.includes(name))) continue;
    findings.push({
      subject: path.name,
      rules: ["DATA-20"],
      kind: "path_without_transcript_erasure",
      message: `${path.name} erases ${path.type}, which an agent task may read, and chains no derived erasure that removes transcript rows (${cite("DATA-20")}).`,
    });
  }
  return verdict(findings, `Every erasure path on a type an agent reads removes its transcript rows (${cite("DATA-20")}).`);
}

/** The agent definitions the snapshot shows, each its name and read set; empty for a registry that holds none. */
export function snapshotAgents(snapshot: string | unknown): { name: string; read_set: unknown }[] {
  const read = rowsOf(snapshot);
  return "rows" in read ? read.agents : [];
}

export const derivedSourcesCheck: Check = {
  name: "checkDerivedSources",
  enforces: ["DATA-20"],
  description:
    "Where the snapshot shows the registry writes lineage (agent definitions, or a generated document's type), every type a bound derived record may be made from has a destructive capability, its erasure path, and every bound derived type (every one with agents, a generated document's alone without) sits in exactly one derived erasure's derived_types; a snapshot showing neither passes, owing the plain erasure path alone (packages/conformance/test/derived-erasure-checks.test.ts).",
  run: (app) => (app.snapshot === undefined ? [] : checkDerivedSources({ snapshot: app.registry }).findings),
};

export const erasurePathsCheck: Check = {
  name: "checkErasurePaths",
  enforces: ["DATA-20"],
  description:
    "Where the registry writes lineage, the chain the snapshot shows on each erasure path (erases_derived, which the registry computes and the pipeline runs) holds every derived erasure whose sources hold its type and, on a derived type, the one walking it; a chain that differs or names a capability that is no derived erasure fails (packages/conformance/test/derived-erasure-checks.test.ts).",
  run: (app) => (app.snapshot === undefined ? [] : checkErasurePaths({ snapshot: app.registry }).findings),
};

export const transcriptErasureCheck: Check = {
  name: "checkTranscriptErasure",
  enforces: ["DATA-20"],
  description:
    "An app whose snapshot shows agent definitions defines a derived erasure that removes transcript rows, and every destructive capability on a type an agent's read set names chains one; checkRepository fails an app exporting an agent definition its snapshot does not show (packages/conformance/test/derived-erasure-checks.test.ts, packages/conformance/test/repository.test.ts).",
  run: (app) => {
    if (app.snapshot === undefined) return [];
    // Fails closed: an agent the app exports and its registry does not hold would write transcripts no check sees.
    const shown = new Set(snapshotAgents(app.registry).map((agent) => agent.name));
    const files = new Map([...filesUnder(app.tree, app.path)].filter(([path]) => /\.[cm]?tsx?$/.test(path)));
    const unshown = exportedAgentDefinitions(files, `${app.path}/`)
      .filter((definition) => !shown.has(definition.name))
      .map((definition) => ({
        rules: ["DATA-20"],
        message: `${app.name}: ${definition.file} exports the agent definition ${definition.name}, which the snapshot does not show, so no erasure path is held to the lineage and transcript rows it writes. Register it with registry.registerAgentDefinitions() and regenerate the snapshot (${cite("DATA-20")}).`,
      }));
    return [...unshown, ...checkTranscriptErasure({ snapshot: app.registry }).findings];
  },
};
